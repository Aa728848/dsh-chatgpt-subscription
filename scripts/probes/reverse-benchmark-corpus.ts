import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { classifyArtifact, type ReverseArtifactClassification } from '../../src/host/runtime/reverse/indexer.ts'

export class BenchmarkInputError extends Error {
  readonly code: string
  constructor(message: string, code = 'INVALID_INPUT') {
    super(message)
    this.name = 'BenchmarkInputError'
    this.code = code
  }
}

export type FactKey = 'format' | 'architecture' | 'endianness' | 'managed'
export type FactValue = string | number | boolean

export interface Fact {
  readonly key: FactKey
  readonly value: string
}

export interface EpisodeFinding {
  readonly key: string
  readonly value: FactValue
}

export type FactReviewReason = 'unknown-fact-key' | 'unmapped-wording' | 'unexpected-value'

export interface FactReview {
  readonly key: string
  readonly value: FactValue
  readonly canonicalKey?: FactKey
  readonly canonicalValue?: string
  readonly reason: FactReviewReason
}

export interface FactScore {
  readonly matched: number
  readonly unsupported: number
  readonly missing: number
  readonly f1: number
  readonly matchedKeys: readonly FactKey[]
  readonly missingKeys: readonly FactKey[]
  readonly unsupportedFindings: readonly FactReview[]
  readonly review: readonly FactReview[]
}

export interface DistributionSummary {
  readonly count: number
  readonly mean: number
  readonly min: number
  readonly max: number
  readonly stdDev: number
  readonly standardError: number
  readonly ci95HalfWidth: number
}

const FACT_KEYS = Object.freeze(['format', 'architecture', 'endianness', 'managed'] as const)

const KEY_ALIASES = Object.freeze<Record<string, FactKey>>({
  format: 'format',
  'file-format': 'format',
  architecture: 'architecture',
  arch: 'architecture',
  endianness: 'endianness',
  endian: 'endianness',
  managed: 'managed',
  'managed-code': 'managed',
})

const VALUE_ALIASES = Object.freeze<Record<FactKey, Readonly<Record<string, string>>>>({
  format: Object.freeze({
    elf: 'elf',
    'executable-and-linkable-format': 'elf',
    pe: 'pe',
    'portable-executable': 'pe',
    apk: 'apk',
    'android-package': 'apk',
    zip: 'zip',
    unknown: 'unknown',
  }),
  architecture: Object.freeze({
    'x86-64': 'x86-64',
    x86_64: 'x86-64',
    amd64: 'x86-64',
    x64: 'x86-64',
    android: 'android',
    unknown: 'unknown',
  }),
  endianness: Object.freeze({
    little: 'little',
    'little-endian': 'little',
    big: 'big',
    'big-endian': 'big',
    unknown: 'unknown',
  }),
  managed: Object.freeze({
    true: 'true',
    yes: 'true',
    false: 'false',
    no: 'false',
    unknown: 'unknown',
  }),
})

export function roundMetric(value: number): number {
  if (!Number.isFinite(value)) throw new BenchmarkInputError('metric must be finite', 'INVALID_METRIC')
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return Object.is(rounded, -0) ? 0 : rounded
}

export function factF1(matched: number, unsupported: number, missing: number): number {
  for (const value of [matched, unsupported, missing]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new BenchmarkInputError('fact counts must be non-negative safe integers', 'INVALID_FACT_COUNTS')
  }
  const denominator = 2 * matched + unsupported + missing
  return denominator === 0 ? 1 : roundMetric((2 * matched) / denominator)
}

export function summarizeDistribution(values: readonly number[]): DistributionSummary {
  if (values.length === 0) throw new BenchmarkInputError('cannot summarize an empty distribution', 'EMPTY_DISTRIBUTION')
  for (const value of values) {
    if (!Number.isFinite(value)) throw new BenchmarkInputError('distribution values must be finite', 'INVALID_METRIC')
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.length < 2
    ? 0
    : values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)
  const stdDev = Math.sqrt(variance)
  const standardError = values.length < 2 ? 0 : stdDev / Math.sqrt(values.length)
  return {
    count: values.length,
    mean: roundMetric(mean),
    min: roundMetric(Math.min(...values)),
    max: roundMetric(Math.max(...values)),
    stdDev: roundMetric(stdDev),
    standardError: roundMetric(standardError),
    ci95HalfWidth: roundMetric(1.96 * standardError),
  }
}

export function canonicalFactKey(value: string): FactKey | undefined {
  return KEY_ALIASES[value.trim().toLowerCase()]
}

export function canonicalFactValue(key: FactKey, value: unknown): string | undefined {
  let token: string
  if (typeof value === 'string') token = value.trim().toLowerCase()
  else if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new BenchmarkInputError('finding numbers must be finite', 'INVALID_FINDING')
    token = String(value)
  } else if (typeof value === 'boolean') token = String(value)
  else throw new BenchmarkInputError('finding value must be a string, number or boolean', 'INVALID_FINDING')
  return VALUE_ALIASES[key][token]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function scoreFactFindings(expected: readonly Fact[], findings: readonly EpisodeFinding[]): FactScore {
  const expectedByKey = new Map<FactKey, string>()
  for (const fact of expected) {
    if (!FACT_KEYS.includes(fact.key)) throw new BenchmarkInputError('expected fact key is unsupported: ' + String(fact.key), 'INVALID_EXPECTED_FACTS')
    if (expectedByKey.has(fact.key)) throw new BenchmarkInputError('expected fact is duplicated: ' + fact.key, 'INVALID_EXPECTED_FACTS')
    expectedByKey.set(fact.key, fact.value)
  }
  const matchedKeys = new Set<FactKey>()
  const unsupportedFindings: FactReview[] = []
  const review: FactReview[] = []
  const seenKeys = new Set<FactKey>()
  for (const finding of findings) {
    if (!isRecord(finding) || typeof finding.key !== 'string') throw new BenchmarkInputError('finding must contain a string key', 'INVALID_FINDING')
    const key = canonicalFactKey(finding.key)
    if (key === undefined) {
      const entry: FactReview = { key: finding.key, value: finding.value, reason: 'unknown-fact-key' }
      unsupportedFindings.push(entry)
      review.push(entry)
      continue
    }
    if (seenKeys.has(key)) throw new BenchmarkInputError('finding duplicates canonical fact key: ' + key, 'INVALID_FINDING')
    seenKeys.add(key)
    const canonicalValue = canonicalFactValue(key, finding.value)
    if (canonicalValue === undefined) {
      const entry: FactReview = { key: finding.key, value: finding.value, canonicalKey: key, reason: 'unmapped-wording' }
      unsupportedFindings.push(entry)
      review.push(entry)
      continue
    }
    if (expectedByKey.get(key) === canonicalValue) matchedKeys.add(key)
    else unsupportedFindings.push({ key: finding.key, value: finding.value, canonicalKey: key, canonicalValue, reason: 'unexpected-value' })
  }
  const missingKeys = FACT_KEYS.filter(key => expectedByKey.has(key) && !matchedKeys.has(key))
  return {
    matched: matchedKeys.size,
    unsupported: unsupportedFindings.length,
    missing: missingKeys.length,
    f1: factF1(matchedKeys.size, unsupportedFindings.length, missingKeys.length),
    matchedKeys: FACT_KEYS.filter(key => matchedKeys.has(key)),
    missingKeys,
    unsupportedFindings,
    review,
  }
}

export const CORPUS_MAX_CASE_BYTES = 4096
export const CORPUS_ARCHIVE_TAIL_BYTES = 64 * 1024

export interface SyntheticCaseExpected {
  readonly format: string
  readonly architecture: string
  readonly endianness: string
  readonly managed: string
}

export interface SyntheticCorpusCase {
  readonly caseId: string
  readonly label: string
  readonly purpose: string
  readonly fileName: string
  readonly headerBase64: string
  readonly peHeaderBase64?: string
  readonly archiveTailBase64?: string
  readonly expected: {
    readonly format: string
    readonly facts: readonly Fact[]
  }
}

interface CorpusSeed {
  readonly caseId: string
  readonly label: string
  readonly purpose: string
  readonly fileName: string
  readonly header: Buffer
  readonly peHeader?: Buffer
  readonly archiveTail?: Buffer
  readonly expected: SyntheticCaseExpected
}

function elfHeader(): Buffer {
  const buffer = Buffer.alloc(64)
  buffer[0] = 0x7f
  buffer.write('ELF', 1, 'ascii')
  buffer[4] = 2
  buffer[5] = 1
  buffer[6] = 1
  buffer.writeUInt16LE(62, 18)
  return buffer
}

function peImage(cli: boolean): { readonly header: Buffer, readonly peHeader: Buffer } {
  const header = Buffer.alloc(64)
  header.write('MZ', 0, 'ascii')
  header.writeUInt32LE(64, 0x3c)
  const peHeader = Buffer.alloc(320)
  peHeader.write('PE\0\0', 0, 'ascii')
  peHeader.writeUInt16LE(0x8664, 4)
  peHeader.writeUInt16LE(0x20b, 24)
  peHeader.writeUInt32LE(15, 24 + 108)
  if (cli) {
    const directory = 24 + 112 + 14 * 8
    peHeader.writeUInt32LE(0x2000, directory)
    peHeader.writeUInt32LE(0x48, directory + 4)
  }
  return { header, peHeader }
}

function zipHeader(): Buffer {
  return Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
}

const nativePe = peImage(false)
const cliPe = peImage(true)
const elf = elfHeader()
const disguisedElf = Buffer.concat([elf, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])])

const corpusSeeds: readonly CorpusSeed[] = [
  {
    caseId: 'elf-linux-x64',
    label: 'ELF x86-64',
    purpose: 'Positive ELF classification from bounded e_ident and e_machine bytes.',
    fileName: 'synthetic-linux-x64.elf',
    header: elf,
    expected: { format: 'elf', architecture: 'x86-64', endianness: 'little', managed: 'false' },
  },
  {
    caseId: 'pe-native-x64',
    label: 'Native PE x86-64',
    purpose: 'Positive native PE classification with no CLI directory.',
    fileName: 'synthetic-native-x64.exe',
    header: nativePe.header,
    peHeader: nativePe.peHeader,
    expected: { format: 'pe', architecture: 'x86-64', endianness: 'little', managed: 'false' },
  },
  {
    caseId: 'pe-cli-x64',
    label: 'PE/CLI x86-64',
    purpose: 'Positive managed PE classification from the CLI data directory.',
    fileName: 'synthetic-managed-x64.exe',
    header: cliPe.header,
    peHeader: cliPe.peHeader,
    expected: { format: 'pe', architecture: 'x86-64', endianness: 'little', managed: 'true' },
  },
  {
    caseId: 'apk-android',
    label: 'Android APK',
    purpose: 'APK requires both AndroidManifest.xml and classes.dex in the bounded ZIP tail.',
    fileName: 'synthetic-android.apk',
    header: zipHeader(),
    archiveTail: Buffer.from('AndroidManifest.xml classes.dex resources.arsc', 'ascii'),
    expected: { format: 'apk', architecture: 'android', endianness: 'little', managed: 'true' },
  },
  {
    caseId: 'zip-manifest-only',
    label: 'Plain ZIP with manifest only',
    purpose: 'A manifest without a DEX remains a plain ZIP; the APK rule must not over-match.',
    fileName: 'synthetic-manifest-only.zip',
    header: zipHeader(),
    archiveTail: Buffer.from('AndroidManifest.xml assets/readme.txt', 'ascii'),
    expected: { format: 'zip', architecture: 'unknown', endianness: 'unknown', managed: 'unknown' },
  },
  {
    caseId: 'disguised-elf-image',
    label: 'Disguised ELF',
    purpose: 'ELF content under a .png name defeats the extension-only baseline but not content classification.',
    fileName: 'synthetic-disguised.png',
    header: disguisedElf,
    expected: { format: 'elf', architecture: 'x86-64', endianness: 'little', managed: 'false' },
  },
  {
    caseId: 'unknown-opaque',
    label: 'Opaque unknown target',
    purpose: 'Unsupported bytes must stay unknown without speculative format facts.',
    fileName: 'synthetic-opaque.bin',
    header: Buffer.from('synthetic opaque payload without a supported container signature', 'ascii'),
    expected: { format: 'unknown', architecture: 'unknown', endianness: 'unknown', managed: 'unknown' },
  },
]

function expectedFacts(expected: SyntheticCaseExpected): readonly Fact[] {
  return [
    { key: 'format', value: expected.format },
    { key: 'architecture', value: expected.architecture },
    { key: 'endianness', value: expected.endianness },
    { key: 'managed', value: expected.managed },
  ]
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Reflect.ownKeys(value as object)) {
    const descriptor = Object.getOwnPropertyDescriptor(value as object, key)
    if (descriptor !== undefined && 'value' in descriptor) freezeDeep(descriptor.value, seen)
  }
  return Object.isFrozen(value) ? value : Object.freeze(value)
}

const corpusCases: readonly SyntheticCorpusCase[] = corpusSeeds.map(seed => ({
  caseId: seed.caseId,
  label: seed.label,
  purpose: seed.purpose,
  fileName: seed.fileName,
  headerBase64: seed.header.toString('base64'),
  ...(seed.peHeader === undefined ? {} : { peHeaderBase64: seed.peHeader.toString('base64') }),
  ...(seed.archiveTail === undefined ? {} : { archiveTailBase64: seed.archiveTail.toString('base64') }),
  expected: Object.freeze({ format: seed.expected.format, facts: Object.freeze(expectedFacts(seed.expected)) }),
}))

export const SYNTHETIC_CORPUS = freezeDeep({
  schemaVersion: 1,
  version: 'reverse-synthetic-v1',
  maxCaseBytes: CORPUS_MAX_CASE_BYTES,
  archiveTailBytes: CORPUS_ARCHIVE_TAIL_BYTES,
  cases: Object.freeze(corpusCases),
})

export const SYNTHETIC_CORPUS_SHA256 = createHash('sha256').update(JSON.stringify(SYNTHETIC_CORPUS)).digest('hex')

export const EXTENSION_ONLY_BASELINE = Object.freeze<Record<string, string>>({
  '.elf': 'elf',
  '.exe': 'pe',
  '.apk': 'apk',
  '.zip': 'zip',
})

export function baselineFormatForFile(fileName: string): string {
  return EXTENSION_ONLY_BASELINE[extname(fileName).toLowerCase()] ?? 'unknown'
}

export function corpusCaseBuffers(caseDef: SyntheticCorpusCase): {
  readonly header: Buffer
  readonly peHeader: Buffer
  readonly archiveTail: Buffer
  readonly totalBytes: number
} {
  const header = Buffer.from(caseDef.headerBase64, 'base64')
  const peHeader = caseDef.peHeaderBase64 === undefined ? Buffer.alloc(0) : Buffer.from(caseDef.peHeaderBase64, 'base64')
  const archiveTail = caseDef.archiveTailBase64 === undefined ? Buffer.alloc(0) : Buffer.from(caseDef.archiveTailBase64, 'base64')
  const totalBytes = header.length + peHeader.length + archiveTail.length
  if (totalBytes > CORPUS_MAX_CASE_BYTES) throw new BenchmarkInputError('corpus case exceeds ' + String(CORPUS_MAX_CASE_BYTES) + ' bytes: ' + caseDef.caseId, 'CORPUS_INVALID')
  if (archiveTail.length > CORPUS_ARCHIVE_TAIL_BYTES) throw new BenchmarkInputError('corpus archive tail exceeds bounded read budget: ' + caseDef.caseId, 'CORPUS_INVALID')
  return { header, peHeader, archiveTail, totalBytes }
}

export function classificationFacts(classification: ReverseArtifactClassification): readonly Fact[] {
  return [
    { key: 'format', value: classification.format },
    { key: 'architecture', value: classification.architecture },
    { key: 'endianness', value: classification.endianness },
    { key: 'managed', value: classification.managed === 'unknown' ? 'unknown' : String(classification.managed) },
  ]
}

interface CaseRun {
  readonly baselinePredictedFormat: string
  readonly baselineFacts: readonly Fact[]
  readonly baselineScore: FactScore
  readonly currentPredictedFormat: string
  readonly currentFacts: readonly Fact[]
  readonly currentScore: FactScore
  readonly currentLimitations: readonly string[]
  readonly baselineSignature: string
  readonly currentSignature: string
}

function runCase(caseDef: SyntheticCorpusCase): CaseRun {
  const buffers = corpusCaseBuffers(caseDef)
  const classification = classifyArtifact(buffers.header, buffers.peHeader, buffers.archiveTail)
  const currentFacts = classificationFacts(classification)
  const currentScore = scoreFactFindings(caseDef.expected.facts, currentFacts)
  const baselinePredictedFormat = baselineFormatForFile(caseDef.fileName)
  const baselineFacts: readonly Fact[] = [{ key: 'format', value: baselinePredictedFormat }]
  const baselineScore = scoreFactFindings(caseDef.expected.facts, baselineFacts)
  return {
    baselinePredictedFormat,
    baselineFacts,
    baselineScore,
    currentPredictedFormat: classification.format,
    currentFacts,
    currentScore,
    currentLimitations: classification.limitations,
    baselineSignature: JSON.stringify([baselinePredictedFormat, baselineFacts, baselineScore]),
    currentSignature: JSON.stringify([classification, currentFacts, currentScore]),
  }
}

export interface CorpusBenchmarkOptions {
  readonly repetitions?: number
}

interface RepeatAggregate {
  readonly correctCases: number
  readonly caseCorrectnessRate: number
  readonly factTotals: { readonly matched: number, readonly unsupported: number, readonly missing: number }
  readonly microFactF1: number
  readonly meanCaseFactF1: number
}

function aggregateScores(scores: readonly FactScore[]): RepeatAggregate {
  if (scores.length === 0) throw new BenchmarkInputError('cannot aggregate zero cases', 'EMPTY_DISTRIBUTION')
  const factTotals = {
    matched: scores.reduce((sum, score) => sum + score.matched, 0),
    unsupported: scores.reduce((sum, score) => sum + score.unsupported, 0),
    missing: scores.reduce((sum, score) => sum + score.missing, 0),
  }
  const correctCases = scores.filter(score => score.matchedKeys.includes('format')).length
  return {
    correctCases,
    caseCorrectnessRate: roundMetric(correctCases / scores.length),
    factTotals,
    microFactF1: factF1(factTotals.matched, factTotals.unsupported, factTotals.missing),
    meanCaseFactF1: roundMetric(scores.reduce((sum, score) => sum + score.f1, 0) / scores.length),
  }
}

function corpusAggregate(runs: readonly RepeatAggregate[]) {
  const correctness = summarizeDistribution(runs.map(run => run.caseCorrectnessRate))
  const microF1 = summarizeDistribution(runs.map(run => run.microFactF1))
  const meanCaseF1 = summarizeDistribution(runs.map(run => run.meanCaseFactF1))
  const first = runs[0]!
  return {
    correctCases: first.correctCases,
    factTotals: first.factTotals,
    microFactF1: first.microFactF1,
    mean: {
      caseCorrectnessRate: correctness.mean,
      microFactF1: microF1.mean,
      meanCaseFactF1: meanCaseF1.mean,
    },
    uncertainty: {
      caseCorrectnessRate: correctness,
      microFactF1: microF1,
      meanCaseFactF1: meanCaseF1,
    },
    repeatAgreement: runs.every(run => JSON.stringify(run) === JSON.stringify(first)),
  }
}

export function runCorpusBenchmark(options: CorpusBenchmarkOptions = {}) {
  const repetitions = options.repetitions ?? 5
  if (!Number.isSafeInteger(repetitions) || repetitions < 5 || repetitions > 100) {
    throw new BenchmarkInputError('repetitions must be an integer in 5..100', 'INVALID_REPETITIONS')
  }
  const cases = SYNTHETIC_CORPUS.cases
  const perCase = cases.map(caseDef => ({
    caseDef,
    baselineRuns: [] as CaseRun[],
    currentRuns: [] as CaseRun[],
  }))
  const repeatAggregates: { readonly baseline: RepeatAggregate, readonly current: RepeatAggregate }[] = []
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    for (const slot of perCase) {
      const run = runCase(slot.caseDef)
      slot.baselineRuns.push(run)
      slot.currentRuns.push(run)
    }
    repeatAggregates.push({
      baseline: aggregateScores(perCase.map(slot => slot.baselineRuns[repetition]!.baselineScore)),
      current: aggregateScores(perCase.map(slot => slot.currentRuns[repetition]!.currentScore)),
    })
  }
  const caseReports = perCase.map(slot => {
    const baselineFirst = slot.baselineRuns[0]!
    const currentFirst = slot.currentRuns[0]!
    const baselineScores = slot.baselineRuns.map(run => run.baselineScore)
    const currentScores = slot.currentRuns.map(run => run.currentScore)
    const baselineF1 = summarizeDistribution(baselineScores.map(score => score.f1))
    const currentF1 = summarizeDistribution(currentScores.map(score => score.f1))
    const baselineCorrect = summarizeDistribution(baselineScores.map(score => score.matchedKeys.includes('format') ? 1 : 0))
    const currentCorrect = summarizeDistribution(currentScores.map(score => score.matchedKeys.includes('format') ? 1 : 0))
    return {
      caseId: slot.caseDef.caseId,
      label: slot.caseDef.label,
      purpose: slot.caseDef.purpose,
      fileName: slot.caseDef.fileName,
      expected: slot.caseDef.expected,
      repetitions,
      baseline: {
        predictedFormat: baselineFirst.baselinePredictedFormat,
        correct: baselineFirst.baselineScore.matchedKeys.includes('format'),
        facts: baselineFirst.baselineFacts,
        factScore: baselineFirst.baselineScore,
        mean: { correctness: baselineCorrect.mean, factF1: baselineF1.mean },
        uncertainty: { correctness: baselineCorrect, factF1: baselineF1 },
        repeatAgreement: slot.baselineRuns.every(run => run.baselineSignature === baselineFirst.baselineSignature),
      },
      current: {
        predictedFormat: currentFirst.currentPredictedFormat,
        correct: currentFirst.currentScore.matchedKeys.includes('format'),
        facts: currentFirst.currentFacts,
        factScore: currentFirst.currentScore,
        limitations: currentFirst.currentLimitations,
        mean: { correctness: currentCorrect.mean, factF1: currentF1.mean },
        uncertainty: { correctness: currentCorrect, factF1: currentF1 },
        repeatAgreement: slot.currentRuns.every(run => run.currentSignature === currentFirst.currentSignature),
      },
      delta: {
        correctness: roundMetric(currentCorrect.mean - baselineCorrect.mean),
        factF1: roundMetric(currentF1.mean - baselineF1.mean),
      },
    }
  })
  const baselineAggregate = corpusAggregate(repeatAggregates.map(run => run.baseline))
  const currentAggregate = corpusAggregate(repeatAggregates.map(run => run.current))
  const report = {
    schemaVersion: 1,
    kind: 'reverse-benchmark-report',
    mode: 'corpus',
    corpus: {
      schemaVersion: SYNTHETIC_CORPUS.schemaVersion,
      version: SYNTHETIC_CORPUS.version,
      sha256: SYNTHETIC_CORPUS_SHA256,
      caseCount: cases.length,
      maxCaseBytes: CORPUS_MAX_CASE_BYTES,
      archiveTailBytes: CORPUS_ARCHIVE_TAIL_BYTES,
    },
    methodology: {
      evidenceClass: 'deterministic-classifier',
      repetitions,
      classifier: 'classifyArtifact (src/host/runtime/reverse/indexer.ts)',
      extensionBaseline: EXTENSION_ONLY_BASELINE,
      factKeys: FACT_KEYS,
      scoringFormula: '2*matched/(2*matched+unsupported+missing)',
      timingMeasured: false,
      agentEvidence: false,
      uncertainty: '95% normal-approximation half-width across repeated corpus runs',
    },
    cases: caseReports,
    aggregate: {
      repetitions,
      cases: cases.length,
      baseline: baselineAggregate,
      current: currentAggregate,
      delta: {
        correctCases: currentAggregate.correctCases - baselineAggregate.correctCases,
        caseCorrectnessRate: roundMetric(currentAggregate.mean.caseCorrectnessRate - baselineAggregate.mean.caseCorrectnessRate),
        microFactF1: roundMetric(currentAggregate.mean.microFactF1 - baselineAggregate.mean.microFactF1),
        meanCaseFactF1: roundMetric(currentAggregate.mean.meanCaseFactF1 - baselineAggregate.mean.meanCaseFactF1),
      },
      repeatAgreement: repeatAggregates.every(run => JSON.stringify(run) === JSON.stringify(repeatAggregates[0]))
        && caseReports.every(item => item.baseline.repeatAgreement && item.current.repeatAgreement),
    },
    metrics: {
      actionCount: null,
      toolInvocationCount: null,
      elapsedMs: null,
      note: 'Not measured: corpus mode exercises a deterministic classifier, not an agent, tool loop or engine.',
    },
    limitations: [
      'Corpus bytes are synthetic and authored for this benchmark; no third-party sample or target data is embedded.',
      'Corpus-mode results are deterministic classifier outcomes over synthetic data, not live agent, model or engine performance.',
      'No network, credentials, model calls or real target execution occur in corpus mode.',
      'Zero uncertainty means repeated deterministic results agreed; it is not evidence about agent behavior.',
      'Action and tool counts are null rather than estimated in corpus mode.',
      'Fact F1 covers only the four declared classifier facts and exact known aliases; unknown wording is sent to review.',
    ],
  }
  return report
}
