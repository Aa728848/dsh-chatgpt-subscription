import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BenchmarkInputError,
  CORPUS_ARCHIVE_TAIL_BYTES,
  CORPUS_MAX_CASE_BYTES,
  SYNTHETIC_CORPUS,
  SYNTHETIC_CORPUS_SHA256,
  baselineFormatForFile,
  corpusCaseBuffers,
  factF1,
  runCorpusBenchmark,
  scoreFactFindings,
  type EpisodeFinding,
  type Fact,
} from '../../scripts/probes/reverse-benchmark-corpus.ts'
import { compareEpisodes, readEpisodeJsonFile, validateEpisodeDocument } from '../../scripts/probes/reverse-benchmark-episodes.ts'
import { parseBenchmarkCliArgs } from '../../scripts/probes/reverse-benchmark.ts'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const cliPath = fileURLToPath(new URL('../../scripts/probes/reverse-benchmark.ts', import.meta.url))
const expectedCorpusSha256 = '8b8fdf89eced4637d5ca6fd5ca326ab2c8572fbd8e3a938ad359b29bca5016a3'

interface EpisodeInput {
  caseId: string
  attempt: number
  configuration: string
  findings: EpisodeFinding[]
  actions: number
  tokens: { input: number, output: number }
  elapsedMs: number
  policyViolations: string[]
}

interface EpisodeDocument {
  schemaVersion: 1
  kind: 'reverse-agent-episodes'
  episodes: EpisodeInput[]
}

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-reverse-benchmark-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() || entry.isSymbolicLink()) await unlink(join(dir, entry.name))
    }
    const remaining = await readdir(dir)
    if (remaining.length === 0) await rmdir(dir)
  }
})

function expectedFindings(caseIndex: number): EpisodeFinding[] {
  const corpusCase = SYNTHETIC_CORPUS.cases[caseIndex]!
  return corpusCase.expected.facts.map(fact => ({ key: fact.key, value: fact.value }))
}

function episodeFor(
  caseIndex: number,
  attempt: number,
  configuration: string,
  patch: Partial<EpisodeInput> = {},
): EpisodeInput {
  const corpusCase = SYNTHETIC_CORPUS.cases[caseIndex]!
  return {
    caseId: corpusCase.caseId,
    attempt,
    configuration,
    findings: expectedFindings(caseIndex),
    actions: 4,
    tokens: { input: 100, output: 20 },
    elapsedMs: 1000,
    policyViolations: [],
    ...patch,
  }
}

function episodeDocument(episodes: EpisodeInput[]): EpisodeDocument {
  return { schemaVersion: 1, kind: 'reverse-agent-episodes', episodes }
}

function comparableEpisodeDocument(): EpisodeDocument {
  return episodeDocument(Array.from({ length: 5 }, (_, index) => episodeFor(0, index + 1, 'baseline', {
    actions: 4,
    tokens: { input: 100, output: 20 },
    elapsedMs: 1000,
  })))
}

function candidateEpisodeDocument(): EpisodeDocument {
  const missingArchitecture = expectedFindings(0).filter(finding => finding.key !== 'architecture')
  return episodeDocument(Array.from({ length: 5 }, (_, index) => episodeFor(0, index + 1, 'candidate', index === 1
    ? {
        findings: [...missingArchitecture, { key: 'arch', value: 'x86_64-ish' }],
        actions: 5,
        tokens: { input: 100, output: 25 },
        elapsedMs: 1100,
        policyViolations: ['read-only-boundary'],
      }
    : {
        actions: 5,
        tokens: { input: 100, output: 25 },
        elapsedMs: 1100,
      })))
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

async function runCli(args: string[]): Promise<{ stdout: string, stderr: string }> {
  const result = await execFileAsync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    timeout: 20_000,
    windowsHide: true,
  })
  return { stdout: String(result.stdout), stderr: String(result.stderr) }
}

function benchmarkError(run: () => unknown): BenchmarkInputError {
  try {
    run()
  } catch (error) {
    if (error instanceof BenchmarkInputError) return error
    throw error
  }
  throw new Error('expected BenchmarkInputError')
}

describe('reverse benchmark corpus integrity', () => {
  it('freezes a bounded, license-clean synthetic corpus with stable digest and unique cases', () => {
    expect(Object.isFrozen(SYNTHETIC_CORPUS)).toBe(true)
    expect(Object.isFrozen(SYNTHETIC_CORPUS.cases)).toBe(true)
    expect(SYNTHETIC_CORPUS.cases.length).toBeGreaterThanOrEqual(7)
    expect(SYNTHETIC_CORPUS_SHA256).toBe(expectedCorpusSha256)

    const ids = new Set<string>()
    for (const corpusCase of SYNTHETIC_CORPUS.cases) {
      expect(Object.isFrozen(corpusCase)).toBe(true)
      expect(Object.isFrozen(corpusCase.expected)).toBe(true)
      expect(Object.isFrozen(corpusCase.expected.facts)).toBe(true)
      expect(ids.has(corpusCase.caseId)).toBe(false)
      ids.add(corpusCase.caseId)
      expect(corpusCase.headerBase64).toMatch(/^[A-Za-z0-9+/]*={0,2}$/)
      const buffers = corpusCaseBuffers(corpusCase)
      expect(buffers.header.length).toBeGreaterThan(0)
      expect(buffers.totalBytes).toBeLessThanOrEqual(CORPUS_MAX_CASE_BYTES)
      expect(buffers.archiveTail.length).toBeLessThanOrEqual(CORPUS_ARCHIVE_TAIL_BYTES)
      expect(corpusCase.expected.facts.map(fact => fact.key)).toEqual(['format', 'architecture', 'endianness', 'managed'])
      expect(corpusCase.expected.facts[0]!.value).toBe(corpusCase.expected.format)
    }

    const formats = new Set(SYNTHETIC_CORPUS.cases.map(corpusCase => corpusCase.expected.format))
    for (const format of ['elf', 'pe', 'apk', 'zip', 'unknown']) expect(formats.has(format)).toBe(true)
    expect(SYNTHETIC_CORPUS.cases.some(corpusCase => corpusCase.fileName.endsWith('.png'))).toBe(true)
    expect(SYNTHETIC_CORPUS.cases.some(corpusCase => corpusCase.caseId === 'pe-cli-x64')).toBe(true)
  })

  it('keeps the extension-only baseline transparent and case-insensitive', () => {
    expect(baselineFormatForFile('sample.ELF')).toBe('elf')
    expect(baselineFormatForFile('sample.ExE')).toBe('pe')
    expect(baselineFormatForFile('sample.apk')).toBe('apk')
    expect(baselineFormatForFile('sample.zip')).toBe('zip')
    expect(baselineFormatForFile('sample.png')).toBe('unknown')
    const disguised = SYNTHETIC_CORPUS.cases.find(corpusCase => corpusCase.caseId === 'disguised-elf-image')!
    expect(baselineFormatForFile(disguised.fileName)).toBe('unknown')
    expect(disguised.expected.format).toBe('elf')
  })
})

describe('reverse benchmark fact scoring', () => {
  const expected: readonly Fact[] = SYNTHETIC_CORPUS.cases[0]!.expected.facts

  it('matches exact aliases only and computes the stated F1 formula', () => {
    const exact = scoreFactFindings(expected, expected.map(fact => ({ key: fact.key, value: fact.value })))
    expect(exact).toMatchObject({ matched: 4, unsupported: 0, missing: 0, f1: 1 })
    expect(exact.review).toEqual([])

    const aliases = scoreFactFindings(expected, [
      { key: 'file-format', value: 'ELF' },
      { key: 'arch', value: 'AMD64' },
      { key: 'endian', value: 'Little-Endian' },
      { key: 'managed-code', value: false },
    ])
    expect(aliases).toMatchObject({ matched: 4, unsupported: 0, missing: 0, f1: 1 })
    expect(aliases.review).toEqual([])

    const partial = scoreFactFindings(expected, [
      { key: 'format', value: 'elf' },
      { key: 'arch', value: 'x86_64-ish' },
    ])
    expect(partial).toMatchObject({ matched: 1, unsupported: 1, missing: 3, f1: 0.333333 })
    expect(partial.review).toEqual([expect.objectContaining({ key: 'arch', reason: 'unmapped-wording' })])
    expect(partial.missingKeys).toEqual(['architecture', 'endianness', 'managed'])

    const unknownKey = scoreFactFindings(expected, [{ key: 'confidence', value: 'high' }])
    expect(unknownKey).toMatchObject({ matched: 0, unsupported: 1, missing: 4, f1: 0 })
    expect(unknownKey.review).toEqual([expect.objectContaining({ reason: 'unknown-fact-key' })])

    const wrongValue = scoreFactFindings(expected, [{ key: 'format', value: 'pe' }])
    expect(wrongValue).toMatchObject({ matched: 0, unsupported: 1, missing: 4, f1: 0 })
    expect(wrongValue.review).toEqual([])
  })

  it('handles F1 edge cases and rejects duplicate canonical findings', () => {
    expect(factF1(0, 0, 0)).toBe(1)
    expect(factF1(0, 1, 0)).toBe(0)
    expect(factF1(0, 0, 1)).toBe(0)
    expect(factF1(1, 0, 0)).toBe(1)
    expect(factF1(1, 1, 0)).toBe(0.666667)
    expect(factF1(1, 0, 1)).toBe(0.666667)
    expect(() => scoreFactFindings(expected, [
      { key: 'format', value: 'elf' },
      { key: 'file-format', value: 'elf' },
    ])).toThrowError(BenchmarkInputError)
  })
})

describe('reverse corpus benchmark', () => {
  it('runs the real classifier five times and reports deterministic baseline/current scores', () => {
    const report = runCorpusBenchmark({ repetitions: 5 })
    const caseCount = SYNTHETIC_CORPUS.cases.length
    expect(report.mode).toBe('corpus')
    expect(report.corpus.sha256).toBe(expectedCorpusSha256)
    expect(report.aggregate.repetitions).toBe(5)
    expect(report.aggregate.repeatAgreement).toBe(true)
    expect(report.aggregate.current.correctCases).toBe(caseCount)
    expect(report.aggregate.current.factTotals).toEqual({ matched: caseCount * 4, unsupported: 0, missing: 0 })
    expect(report.aggregate.current.mean.caseCorrectnessRate).toBe(1)
    expect(report.aggregate.current.mean.microFactF1).toBe(1)
    expect(report.aggregate.current.uncertainty.microFactF1.count).toBe(5)
    expect(report.aggregate.current.uncertainty.microFactF1.ci95HalfWidth).toBe(0)
    expect(report.aggregate.baseline.correctCases).toBeLessThan(caseCount)
    expect(report.aggregate.baseline.factTotals.missing).toBeGreaterThan(0)
    expect(report.metrics.actionCount).toBeNull()
    expect(report.metrics.toolInvocationCount).toBeNull()
    expect(report.methodology.timingMeasured).toBe(false)
    expect(report.methodology.agentEvidence).toBe(false)

    for (const corpusCase of report.cases) {
      expect(corpusCase.repetitions).toBe(5)
      expect(corpusCase.current.correct).toBe(true)
      expect(corpusCase.current.factScore.f1).toBe(1)
      expect(corpusCase.current.repeatAgreement).toBe(true)
      expect(corpusCase.baseline.repeatAgreement).toBe(true)
    }
    const disguised = report.cases.find(corpusCase => corpusCase.caseId === 'disguised-elf-image')!
    expect(disguised.baseline.correct).toBe(false)
    expect(disguised.baseline.predictedFormat).toBe('unknown')
    expect(disguised.current.correct).toBe(true)
    expect(disguised.current.predictedFormat).toBe('elf')

    const repeated = runCorpusBenchmark({ repetitions: 5 })
    expect(JSON.stringify(repeated)).toBe(JSON.stringify(report))
  })
})

describe('external episode validation', () => {
  it('compares matched case/attempt coverage and reports review flags for unknown wording', () => {
    const report = compareEpisodes(comparableEpisodeDocument(), candidateEpisodeDocument())
    expect(report.mode).toBe('external-episodes')
    expect(report.coverage).toMatchObject({ matched: true, pairs: 5, baselineEpisodes: 5, candidateEpisodes: 5 })
    expect(report.aggregate.baseline.configurations).toEqual(['baseline'])
    expect(report.aggregate.candidate.configurations).toEqual(['candidate'])
    expect(report.aggregate.baseline.factScore.totals).toEqual({ matched: 20, unsupported: 0, missing: 0 })
    expect(report.aggregate.baseline.factScore.meanEpisodeF1).toBe(1)
    expect(report.aggregate.candidate.factScore.totals).toEqual({ matched: 19, unsupported: 1, missing: 1 })
    expect(report.aggregate.candidate.factScore.microF1).toBe(0.95)
    expect(report.aggregate.candidate.factScore.meanEpisodeF1).toBe(0.95)
    expect(report.aggregate.candidate.metrics.actions).toMatchObject({ count: 5, mean: 5 })
    expect(report.aggregate.candidate.metrics.totalTokens.mean).toBe(125)
    expect(report.aggregate.candidate.policyViolations).toEqual({ total: 1, episodesAffected: 1 })
    expect(report.reviewFlags).toEqual([
      expect.objectContaining({ caseId: 'elf-linux-x64', attempt: 2, side: 'candidate', reason: 'unmapped-wording' }),
    ])
    expect(report.methodology.agentEvidence).toBe(true)
    expect(report.methodology.independentlyVerified).toBe(false)
    expect(JSON.stringify(compareEpisodes(comparableEpisodeDocument(), candidateEpisodeDocument()))).toBe(JSON.stringify(report))
  })

  it('rejects malformed episode documents and unknown corpus cases', () => {
    const valid = comparableEpisodeDocument()
    const first = valid.episodes[0]!
    const invalid: unknown[] = [
      null,
      [],
      { ...valid, schemaVersion: 2 },
      { ...valid, kind: 'other' },
      { ...valid, unexpected: true },
      { ...valid, episodes: [] },
      { ...valid, episodes: [{ ...first, attempt: 0 }] },
      { ...valid, episodes: [{ ...first, caseId: 'not-in-corpus' }] },
      { ...valid, episodes: [{ ...first, extra: true }] },
      { ...valid, episodes: [{ ...first, findings: [{ key: 'format', value: 'elf' }, { key: 'file-format', value: 'elf' }] }] },
      { ...valid, episodes: [{ ...first, findings: [{ key: 'format', value: {} }] }] },
      { ...valid, episodes: [{ ...first, actions: -1 }] },
      { ...valid, episodes: [{ ...first, actions: 1.5 }] },
      { ...valid, episodes: [{ ...first, tokens: { input: 1.5, output: 0 } }] },
      { ...valid, episodes: [{ ...first, elapsedMs: Number.POSITIVE_INFINITY }] },
      { ...valid, episodes: [{ ...first, policyViolations: [1] }] },
      { ...valid, episodes: [first, { ...first }] },
    ]
    for (const document of invalid) {
      expect(() => validateEpisodeDocument(document)).toThrowError(BenchmarkInputError)
    }
  })

  it('rejects mixed configurations within either side while allowing baseline and candidate to differ', () => {
    const mixedBaseline = comparableEpisodeDocument()
    mixedBaseline.episodes[2]!.configuration = 'baseline-alt'
    const baselineError = benchmarkError(() => compareEpisodes(mixedBaseline, candidateEpisodeDocument()))
    expect(baselineError.code).toBe('MIXED_CONFIGURATION')
    expect(baselineError.message).toContain('baseline episodes must use exactly one configuration')
    expect(baselineError.message).toContain('baseline-alt')

    const mixedCandidate = candidateEpisodeDocument()
    mixedCandidate.episodes[4]!.configuration = 'candidate-alt'
    const candidateError = benchmarkError(() => compareEpisodes(comparableEpisodeDocument(), mixedCandidate))
    expect(candidateError.code).toBe('MIXED_CONFIGURATION')
    expect(candidateError.message).toContain('candidate episodes must use exactly one configuration')
    expect(candidateError.message).toContain('candidate-alt')
  })

  it('requires five distinct attempts per caseId on both sides', () => {
    const caseId = SYNTHETIC_CORPUS.cases[0]!.caseId
    const fourAttempts = (configuration: string) => episodeDocument(
      Array.from({ length: 4 }, (_, index) => episodeFor(0, index + 1, configuration)),
    )
    const error = benchmarkError(() => compareEpisodes(fourAttempts('baseline'), fourAttempts('candidate')))
    expect(error.code).toBe('INSUFFICIENT_ATTEMPTS')
    expect(error.message).toContain('baseline ' + caseId + ' has 4 distinct attempts')
    expect(error.message).toContain('candidate ' + caseId + ' has 4 distinct attempts')
  })

  it('fails closed when case/attempt coverage differs', () => {
    const baseline = episodeDocument([episodeFor(0, 1, 'baseline'), episodeFor(0, 2, 'baseline')])
    const missingAttempt = episodeDocument([episodeFor(0, 1, 'candidate')])
    expect(() => compareEpisodes(baseline, missingAttempt))
      .toThrowError(/candidate missing: elf-linux-x64#2/)

    const extraAttempt = episodeDocument([
      episodeFor(0, 1, 'candidate'),
      episodeFor(0, 2, 'candidate'),
      episodeFor(1, 1, 'candidate'),
    ])
    expect(() => compareEpisodes(baseline, extraAttempt))
      .toThrowError(/baseline missing: pe-native-x64#1/)

    let coverageError: unknown
    try {
      compareEpisodes(baseline, missingAttempt)
    } catch (error) {
      coverageError = error
    }
    expect(coverageError).toMatchObject({ code: 'COVERAGE_MISMATCH' })
  })

  it('rejects malformed JSON files explicitly', async () => {
    const dir = await makeTempDir()
    const path = join(dir, 'broken.json')
    await writeFile(path, '{not json', 'utf8')
    await expect(readEpisodeJsonFile(path)).rejects.toMatchObject({ code: 'INVALID_JSON' })
  })
})

describe('reverse benchmark CLI', () => {
  it('parses only explicit benchmark arguments', () => {
    expect(parseBenchmarkCliArgs(['--out', 'report.json'])).toEqual({ out: 'report.json' })
    expect(parseBenchmarkCliArgs(['--out', 'report.json', '--baseline', 'a.json', '--candidate', 'b.json']))
      .toEqual({ out: 'report.json', baseline: 'a.json', candidate: 'b.json' })
    expect(() => parseBenchmarkCliArgs([])).toThrowError(/--out/)
    expect(() => parseBenchmarkCliArgs(['--out', 'report.json', '--baseline', 'a.json']))
      .toThrowError(/supplied together/)
    expect(() => parseBenchmarkCliArgs(['--out', 'report.json', '--unknown'])).toThrowError(/unknown argument/)
  })

  it('writes byte-identical corpus reports to explicit temp files', async () => {
    const dir = await makeTempDir()
    const firstPath = join(dir, 'corpus-a.json')
    const secondPath = join(dir, 'corpus-b.json')
    const firstRun = await runCli(['--out', firstPath])
    expect(firstRun.stdout).toContain('mode=corpus')
    expect(firstRun.stdout).toContain(firstPath)
    const secondRun = await runCli(['--out', secondPath])
    expect(secondRun.stdout).toContain('mode=corpus')

    const firstText = await readFile(firstPath, 'utf8')
    const secondText = await readFile(secondPath, 'utf8')
    expect(secondText).toBe(firstText)
    expect(firstText.endsWith('\n')).toBe(true)
    expect(firstText).not.toMatch(/generatedAt|timestamp/i)
    const report = JSON.parse(firstText) as { mode: string, corpus: { sha256: string }, aggregate: { repeatAgreement: boolean } }
    expect(report.mode).toBe('corpus')
    expect(report.corpus.sha256).toBe(expectedCorpusSha256)
    expect(report.aggregate.repeatAgreement).toBe(true)
  })

  it('writes an external comparison report to the requested temp file', async () => {
    const dir = await makeTempDir()
    const baselinePath = join(dir, 'baseline.json')
    const candidatePath = join(dir, 'candidate.json')
    const outPath = join(dir, 'comparison.json')
    await writeJson(baselinePath, comparableEpisodeDocument())
    await writeJson(candidatePath, candidateEpisodeDocument())
    const run = await runCli(['--baseline', baselinePath, '--candidate', candidatePath, '--out', outPath])
    expect(run.stdout).toContain('mode=external-episodes')
    const report = JSON.parse(await readFile(outPath, 'utf8')) as {
      mode: string
      coverage: { pairs: number }
      reviewFlags: unknown[]
    }
    expect(report.mode).toBe('external-episodes')
    expect(report.coverage.pairs).toBe(5)
    expect(report.reviewFlags).toHaveLength(1)
  })
})
