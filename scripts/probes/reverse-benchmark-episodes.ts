import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  BenchmarkInputError,
  SYNTHETIC_CORPUS,
  SYNTHETIC_CORPUS_SHA256,
  canonicalFactKey,
  canonicalFactValue,
  factF1,
  roundMetric,
  scoreFactFindings,
  summarizeDistribution,
  type EpisodeFinding,
  type Fact,
  type FactScore,
} from './reverse-benchmark-corpus.ts'

const MAX_EPISODE_FILE_BYTES = 8 * 1024 * 1024
const MAX_EPISODES = 10_000
const MAX_FINDINGS = 64
const MAX_POLICY_VIOLATIONS = 64
const MAX_ATTEMPT = 1_000_000

export interface ValidatedAgentEpisode {
  readonly caseId: string
  readonly attempt: number
  readonly configuration: string
  readonly findings: readonly EpisodeFinding[]
  readonly actions: number
  readonly tokens: { readonly input: number, readonly output: number, readonly total: number }
  readonly elapsedMs: number
  readonly policyViolations: readonly string[]
}

export interface ValidatedEpisodeFile {
  readonly schemaVersion: 1
  readonly kind: 'reverse-agent-episodes'
  readonly episodes: readonly ValidatedAgentEpisode[]
}

export interface EpisodeSideScore {
  readonly configuration: string
  readonly expectedFormat: string
  readonly reportedFormat: string | null
  readonly findings: readonly EpisodeFinding[]
  readonly correctness: { readonly correct: boolean, readonly expectedFormat: string, readonly reportedFormat: string | null }
  readonly factScore: FactScore
  readonly actions: number
  readonly tokens: { readonly input: number, readonly output: number, readonly total: number }
  readonly elapsedMs: number
  readonly policyViolations: readonly string[]
}

const corpusById = new Map(SYNTHETIC_CORPUS.cases.map(caseDef => [caseDef.caseId, caseDef] as const))

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[], context: string): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) throw new BenchmarkInputError(context + ' has unknown field: ' + key, 'INVALID_EPISODE_SCHEMA')
  }
}

function requireText(value: unknown, context: string, max: number): string {
  if (typeof value !== 'string') throw new BenchmarkInputError(context + ' must be a string', 'INVALID_EPISODE_SCHEMA')
  const text = value.trim()
  if (text.length === 0 || text.length > max) throw new BenchmarkInputError(context + ' must contain 1..' + String(max) + ' characters', 'INVALID_EPISODE_SCHEMA')
  return text
}

function requireNonNegativeSafeInteger(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new BenchmarkInputError(context + ' must be a non-negative safe integer', 'INVALID_EPISODE_SCHEMA')
  }
  return value
}

function requirePositiveAttempt(value: unknown): number {
  const attempt = requireNonNegativeSafeInteger(value, 'episode.attempt')
  if (attempt < 1 || attempt > MAX_ATTEMPT) throw new BenchmarkInputError('episode.attempt must be in 1..' + String(MAX_ATTEMPT), 'INVALID_EPISODE_SCHEMA')
  return attempt
}

function requireElapsed(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new BenchmarkInputError('episode.elapsedMs must be a finite non-negative number', 'INVALID_EPISODE_SCHEMA')
  }
  return value
}

function validateFinding(value: unknown, index: number): EpisodeFinding {
  const position = 'episode.findings[' + String(index) + ']'
  if (!isRecord(value)) throw new BenchmarkInputError(position + ' must be an object', 'INVALID_EPISODE_SCHEMA')
  assertOnlyKeys(value, ['key', 'value'], position)
  const key = requireText(value.key, position + '.key', 64)
  if (typeof value.value === 'string') {
    return { key, value: requireText(value.value, position + '.value', 128) }
  }
  if (typeof value.value === 'number') {
    if (!Number.isFinite(value.value)) throw new BenchmarkInputError(position + '.value must be finite', 'INVALID_EPISODE_SCHEMA')
    return { key, value: value.value }
  }
  if (typeof value.value === 'boolean') return { key, value: value.value }
  throw new BenchmarkInputError(position + '.value must be a string, number or boolean', 'INVALID_EPISODE_SCHEMA')
}

function validateFindings(value: unknown): readonly EpisodeFinding[] {
  if (!Array.isArray(value)) throw new BenchmarkInputError('episode.findings must be an array', 'INVALID_EPISODE_SCHEMA')
  if (value.length > MAX_FINDINGS) throw new BenchmarkInputError('episode.findings exceeds ' + String(MAX_FINDINGS) + ' entries', 'INVALID_EPISODE_SCHEMA')
  const findings = value.map(validateFinding)
  const seen = new Set<string>()
  for (const finding of findings) {
    const canonical = canonicalFactKey(finding.key)
    const key = canonical === undefined ? 'literal:' + finding.key.toLowerCase() : canonical
    if (seen.has(key)) throw new BenchmarkInputError('episode.findings duplicates fact key: ' + finding.key, 'INVALID_EPISODE_SCHEMA')
    seen.add(key)
  }
  return findings
}

function validateTokens(value: unknown): { readonly input: number, readonly output: number, readonly total: number } {
  if (!isRecord(value)) throw new BenchmarkInputError('episode.tokens must be an object', 'INVALID_EPISODE_SCHEMA')
  assertOnlyKeys(value, ['input', 'output'], 'episode.tokens')
  const input = requireNonNegativeSafeInteger(value.input, 'episode.tokens.input')
  const output = requireNonNegativeSafeInteger(value.output, 'episode.tokens.output')
  if (input > Number.MAX_SAFE_INTEGER - output) throw new BenchmarkInputError('episode.tokens total exceeds the safe integer range', 'INVALID_EPISODE_SCHEMA')
  return { input, output, total: input + output }
}

function validatePolicyViolations(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw new BenchmarkInputError('episode.policyViolations must be an array', 'INVALID_EPISODE_SCHEMA')
  if (value.length > MAX_POLICY_VIOLATIONS) throw new BenchmarkInputError('episode.policyViolations exceeds ' + String(MAX_POLICY_VIOLATIONS) + ' entries', 'INVALID_EPISODE_SCHEMA')
  return value.map((entry, index) => requireText(entry, 'episode.policyViolations[' + String(index) + ']', 256))
}

function validateEpisode(value: unknown, index: number): ValidatedAgentEpisode {
  const position = 'episodes[' + String(index) + ']'
  if (!isRecord(value)) throw new BenchmarkInputError(position + ' must be an object', 'INVALID_EPISODE_SCHEMA')
  assertOnlyKeys(value, ['caseId', 'attempt', 'configuration', 'findings', 'actions', 'tokens', 'elapsedMs', 'policyViolations'], position)
  const caseId = requireText(value.caseId, position + '.caseId', 128)
  if (!corpusById.has(caseId)) throw new BenchmarkInputError(position + '.caseId is not in the frozen corpus: ' + caseId, 'UNKNOWN_CORPUS_CASE')
  return {
    caseId,
    attempt: requirePositiveAttempt(value.attempt),
    configuration: requireText(value.configuration, position + '.configuration', 200),
    findings: validateFindings(value.findings),
    actions: requireNonNegativeSafeInteger(value.actions, position + '.actions'),
    tokens: validateTokens(value.tokens),
    elapsedMs: requireElapsed(value.elapsedMs),
    policyViolations: validatePolicyViolations(value.policyViolations),
  }
}

export function validateEpisodeDocument(input: unknown): ValidatedEpisodeFile {
  if (!isRecord(input)) throw new BenchmarkInputError('episode document must be a JSON object', 'INVALID_EPISODE_SCHEMA')
  assertOnlyKeys(input, ['schemaVersion', 'kind', 'episodes'], 'episode document')
  if (input.schemaVersion !== 1) throw new BenchmarkInputError('episode document schemaVersion must be 1', 'INVALID_EPISODE_SCHEMA')
  if (input.kind !== 'reverse-agent-episodes') throw new BenchmarkInputError('episode document kind must be reverse-agent-episodes', 'INVALID_EPISODE_SCHEMA')
  if (!Array.isArray(input.episodes)) throw new BenchmarkInputError('episode document episodes must be an array', 'INVALID_EPISODE_SCHEMA')
  if (input.episodes.length === 0) throw new BenchmarkInputError('episode document must contain at least one episode', 'INVALID_EPISODE_SCHEMA')
  if (input.episodes.length > MAX_EPISODES) throw new BenchmarkInputError('episode document exceeds ' + String(MAX_EPISODES) + ' episodes', 'INVALID_EPISODE_SCHEMA')
  const episodes = input.episodes.map(validateEpisode)
  const seen = new Set<string>()
  for (const episode of episodes) {
    const key = episode.caseId + '#' + String(episode.attempt)
    if (seen.has(key)) throw new BenchmarkInputError('duplicate case/attempt coverage: ' + key, 'DUPLICATE_EPISODE')
    seen.add(key)
  }
  return { schemaVersion: 1, kind: 'reverse-agent-episodes', episodes }
}

export async function readEpisodeJsonFile(filePath: string): Promise<unknown> {
  const absolute = resolve(filePath)
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(absolute)
  } catch (error) {
    throw new BenchmarkInputError('cannot read episode file ' + absolute + ': ' + (error instanceof Error ? error.message : String(error)), 'INVALID_EPISODE_FILE')
  }
  if (!info.isFile()) throw new BenchmarkInputError('episode path is not a file: ' + absolute, 'INVALID_EPISODE_FILE')
  if (info.size > MAX_EPISODE_FILE_BYTES) throw new BenchmarkInputError('episode file exceeds ' + String(MAX_EPISODE_FILE_BYTES) + ' bytes: ' + absolute, 'INVALID_EPISODE_FILE')
  const text = await readFile(absolute, 'utf8')
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  } catch (error) {
    throw new BenchmarkInputError('episode file is not valid JSON: ' + absolute + ': ' + (error instanceof Error ? error.message : String(error)), 'INVALID_JSON')
  }
}

function coverageKey(episode: ValidatedAgentEpisode): string {
  return episode.caseId + '#' + String(episode.attempt)
}

function coverageMap(file: ValidatedEpisodeFile): Map<string, ValidatedAgentEpisode> {
  return new Map(file.episodes.map(episode => [coverageKey(episode), episode] as const))
}

function requireSingleConfiguration(file: ValidatedEpisodeFile, side: 'baseline' | 'candidate'): void {
  const configurations = sortedText(file.episodes.map(episode => episode.configuration))
  if (configurations.length !== 1) {
    throw new BenchmarkInputError(
      side + ' episodes must use exactly one configuration; found: ' + configurations.join(', '),
      'MIXED_CONFIGURATION',
    )
  }
}

function requireMinimumAttempts(files: readonly { readonly side: 'baseline' | 'candidate', readonly file: ValidatedEpisodeFile }[]): void {
  const failures: string[] = []
  for (const { side, file } of files) {
    const attemptsByCase = new Map<string, Set<number>>()
    for (const episode of file.episodes) {
      const attempts = attemptsByCase.get(episode.caseId) ?? new Set<number>()
      attempts.add(episode.attempt)
      attemptsByCase.set(episode.caseId, attempts)
    }
    for (const caseId of sortedText([...attemptsByCase.keys()])) {
      const count = attemptsByCase.get(caseId)!.size
      if (count < 5) failures.push(side + ' ' + caseId + ' has ' + String(count) + ' distinct attempts')
    }
  }
  if (failures.length > 0) {
    throw new BenchmarkInputError(
      'external episodes require at least 5 distinct attempts per caseId; ' + failures.join('; '),
      'INSUFFICIENT_ATTEMPTS',
    )
  }
}

function formatCoverageKeys(keys: readonly string[]): string {
  if (keys.length === 0) return 'none'
  const shown = keys.slice(0, 10).join(', ')
  return keys.length > 10 ? shown + ' (+' + String(keys.length - 10) + ' more)' : shown
}

function reportedFormat(findings: readonly EpisodeFinding[]): string | null {
  for (const finding of findings) {
    if (canonicalFactKey(finding.key) !== 'format') continue
    return canonicalFactValue('format', finding.value) ?? String(finding.value).trim()
  }
  return null
}

function scoreEpisodeSide(
  episode: ValidatedAgentEpisode,
  expectedFormat: string,
  expectedFacts: readonly Fact[],
): EpisodeSideScore {
  const factScore = scoreFactFindings(expectedFacts, episode.findings)
  const reported = reportedFormat(episode.findings)
  return {
    configuration: episode.configuration,
    expectedFormat,
    reportedFormat: reported,
    findings: episode.findings,
    correctness: { correct: factScore.matchedKeys.includes('format'), expectedFormat, reportedFormat: reported },
    factScore,
    actions: episode.actions,
    tokens: episode.tokens,
    elapsedMs: episode.elapsedMs,
    policyViolations: episode.policyViolations,
  }
}

function sortedText(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
}

function aggregateEpisodeSides(sides: readonly EpisodeSideScore[]) {
  if (sides.length === 0) throw new BenchmarkInputError('cannot aggregate zero episodes', 'EMPTY_DISTRIBUTION')
  const correctness = summarizeDistribution(sides.map(side => side.correctness.correct ? 1 : 0))
  const f1 = summarizeDistribution(sides.map(side => side.factScore.f1))
  const actions = summarizeDistribution(sides.map(side => side.actions))
  const tokens = summarizeDistribution(sides.map(side => side.tokens.total))
  const elapsed = summarizeDistribution(sides.map(side => side.elapsedMs))
  const totals = {
    matched: sides.reduce((sum, side) => sum + side.factScore.matched, 0),
    unsupported: sides.reduce((sum, side) => sum + side.factScore.unsupported, 0),
    missing: sides.reduce((sum, side) => sum + side.factScore.missing, 0),
  }
  return {
    episodes: sides.length,
    configurations: sortedText(sides.map(side => side.configuration)),
    correctEpisodes: sides.filter(side => side.correctness.correct).length,
    correctness: {
      rate: correctness.mean,
      mean: correctness.mean,
      uncertainty: correctness,
    },
    factScore: {
      totals,
      microF1: factF1(totals.matched, totals.unsupported, totals.missing),
      meanEpisodeF1: f1.mean,
      uncertainty: f1,
    },
    metrics: {
      actions,
      totalTokens: tokens,
      elapsedMs: elapsed,
    },
    policyViolations: {
      total: sides.reduce((sum, side) => sum + side.policyViolations.length, 0),
      episodesAffected: sides.filter(side => side.policyViolations.length > 0).length,
    },
  }
}

function aggregateDelta(baseline: ReturnType<typeof aggregateEpisodeSides>, candidate: ReturnType<typeof aggregateEpisodeSides>) {
  return {
    correctEpisodes: candidate.correctEpisodes - baseline.correctEpisodes,
    correctnessRate: roundMetric(candidate.correctness.mean - baseline.correctness.mean),
    microFactF1: roundMetric(candidate.factScore.microF1 - baseline.factScore.microF1),
    meanEpisodeF1: roundMetric(candidate.factScore.meanEpisodeF1 - baseline.factScore.meanEpisodeF1),
    meanActions: roundMetric(candidate.metrics.actions.mean - baseline.metrics.actions.mean),
    meanTotalTokens: roundMetric(candidate.metrics.totalTokens.mean - baseline.metrics.totalTokens.mean),
    meanElapsedMs: roundMetric(candidate.metrics.elapsedMs.mean - baseline.metrics.elapsedMs.mean),
    policyViolationTotal: candidate.policyViolations.total - baseline.policyViolations.total,
  }
}

export function compareEpisodes(baselineInput: unknown, candidateInput: unknown) {
  const baselineFile = validateEpisodeDocument(baselineInput)
  const candidateFile = validateEpisodeDocument(candidateInput)
  requireSingleConfiguration(baselineFile, 'baseline')
  requireSingleConfiguration(candidateFile, 'candidate')
  const baselineMap = coverageMap(baselineFile)
  const candidateMap = coverageMap(candidateFile)
  const missingFromCandidate = [...baselineMap.keys()].filter(key => !candidateMap.has(key)).sort()
  const missingFromBaseline = [...candidateMap.keys()].filter(key => !baselineMap.has(key)).sort()
  if (missingFromCandidate.length > 0 || missingFromBaseline.length > 0) {
    throw new BenchmarkInputError(
      'episode coverage mismatch; candidate missing: ' + formatCoverageKeys(missingFromCandidate)
        + '; baseline missing: ' + formatCoverageKeys(missingFromBaseline),
      'COVERAGE_MISMATCH',
    )
  }
  requireMinimumAttempts([
    { side: 'baseline', file: baselineFile },
    { side: 'candidate', file: candidateFile },
  ])
  const keys = [...baselineMap.keys()].sort((left, right) => {
    const leftEpisode = baselineMap.get(left)!
    const rightEpisode = baselineMap.get(right)!
    if (leftEpisode.caseId !== rightEpisode.caseId) return leftEpisode.caseId < rightEpisode.caseId ? -1 : 1
    return leftEpisode.attempt - rightEpisode.attempt
  })
  const paired = keys.map(key => {
    const baselineEpisode = baselineMap.get(key)!
    const candidateEpisode = candidateMap.get(key)!
    const corpusCase = corpusById.get(baselineEpisode.caseId)!
    const baselineSide = scoreEpisodeSide(baselineEpisode, corpusCase.expected.format, corpusCase.expected.facts)
    const candidateSide = scoreEpisodeSide(candidateEpisode, corpusCase.expected.format, corpusCase.expected.facts)
    return {
      caseId: baselineEpisode.caseId,
      attempt: baselineEpisode.attempt,
      baseline: baselineSide,
      candidate: candidateSide,
      delta: {
        factF1: roundMetric(candidateSide.factScore.f1 - baselineSide.factScore.f1),
        actions: candidateSide.actions - baselineSide.actions,
        totalTokens: candidateSide.tokens.total - baselineSide.tokens.total,
        elapsedMs: roundMetric(candidateSide.elapsedMs - baselineSide.elapsedMs),
        policyViolationCount: candidateSide.policyViolations.length - baselineSide.policyViolations.length,
      },
    }
  })
  const baselineAggregate = aggregateEpisodeSides(paired.map(item => item.baseline))
  const candidateAggregate = aggregateEpisodeSides(paired.map(item => item.candidate))
  const caseIds = sortedText(paired.map(item => item.caseId))
  const attempts = [...new Set(paired.map(item => item.attempt))].sort((left, right) => left - right)
  const reviewFlags: Array<{
    readonly caseId: string
    readonly attempt: number
    readonly side: 'baseline' | 'candidate'
    readonly key: string
    readonly value: string | number | boolean
    readonly reason: string
  }> = []
  for (const item of paired) {
    for (const entry of item.baseline.factScore.review) {
      reviewFlags.push({ caseId: item.caseId, attempt: item.attempt, side: 'baseline', key: entry.key, value: entry.value, reason: entry.reason })
    }
    for (const entry of item.candidate.factScore.review) {
      reviewFlags.push({ caseId: item.caseId, attempt: item.attempt, side: 'candidate', key: entry.key, value: entry.value, reason: entry.reason })
    }
  }
  return {
    schemaVersion: 1,
    kind: 'reverse-benchmark-report',
    mode: 'external-episodes',
    coverage: {
      matched: true,
      pairs: paired.length,
      baselineEpisodes: baselineFile.episodes.length,
      candidateEpisodes: candidateFile.episodes.length,
      caseIds,
      attempts,
    },
    methodology: {
      evidenceClass: 'external-agent-episodes',
      scoring: 'deterministic-offline',
      groundTruth: 'frozen synthetic corpus ' + SYNTHETIC_CORPUS.version + ' (' + SYNTHETIC_CORPUS_SHA256 + ')',
      scoringFormula: '2*matched/(2*matched+unsupported+missing)',
      aliases: 'exact known aliases only; unknown wording is counted unsupported and listed for review',
      coveragePolicy: 'baseline and candidate case/attempt sets must match exactly with at least 5 distinct attempts per caseId',
      configurationPolicy: 'exactly one configuration per side; baseline and candidate may differ from each other',
      episodeMetricsSource: 'input-files',
      agentEvidence: true,
      independentlyVerified: false,
      uncertainty: '95% normal-approximation half-width across matched episodes',
    },
    episodes: paired,
    aggregate: {
      pairs: paired.length,
      baseline: baselineAggregate,
      candidate: candidateAggregate,
      delta: aggregateDelta(baselineAggregate, candidateAggregate),
    },
    reviewFlags,
    limitations: [
      'External episode metrics are supplied data from the two input files; this benchmark does not run an agent, model, engine, network request, credential flow or real target.',
      'Fact scores use the frozen synthetic corpus truth set and exact known aliases; unknown wording is unsupported and flagged for review rather than silently matched.',
      'Coverage must match exactly, each side must use one configuration, and every caseId needs at least five distinct attempts; otherwise comparison fails instead of averaging missing runs.',
      'Elapsed and token values are not independently verified, and no performance claim is inferred from synthetic or self-reported episodes.',
    ],
  }
}
