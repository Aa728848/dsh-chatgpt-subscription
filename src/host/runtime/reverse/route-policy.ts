/** Explicit route contracts plus deterministic value/UCB scoring. @module */
import { cellId, shortHash } from './ids.ts'
import { ReverseError, type ReverseNode, type ReverseRouteContract, type ReverseRouteStat, type ReverseState } from './types.ts'

export interface RouteScore {
  readonly island: string
  readonly score: number
  readonly exploration: number
}

const LEGACY_TIMEBOX_SECONDS = 900

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value: unknown, key: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) throw new ReverseError('INVALID_ROUTE', `route.${key} must not be empty`)
  return text
}

function boundedInteger(value: unknown, key: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ReverseError('INVALID_ROUTE', `route.${key} must be an integer between ${minimum} and ${maximum}`)
  }
  return value
}

/** Validate and canonicalize one explicit route contract. */
export function normalizeRouteContract(value: unknown): ReverseRouteContract {
  if (!isRecord(value)) throw new ReverseError('INVALID_ROUTE', 'route must be an object')
  const surface = requiredText(value.surface, 'surface').toLowerCase()
  const method = requiredText(value.method, 'method').toLowerCase()
  const toolFamily = requiredText(value.toolFamily, 'toolFamily').toLowerCase()
  const expectedArtifact = requiredText(value.expectedArtifact, 'expectedArtifact')
  const stopWhen = requiredText(value.stopWhen, 'stopWhen')
  const timeboxSeconds = boundedInteger(value.timeboxSeconds, 'timeboxSeconds', 10, 86_400)
  const maxAttempts = boundedInteger(value.maxAttempts, 'maxAttempts', 0, 100)
  return {
    id: `route:${shortHash(JSON.stringify([surface, method, toolFamily]))}`,
    surface,
    method,
    toolFamily,
    expectedArtifact,
    stopWhen,
    timeboxSeconds,
    maxAttempts,
  }
}

/** Two contracts share an orthogonality tuple only when every enforced field also matches. */
export function routeContractsEqual(left: ReverseRouteContract, right: ReverseRouteContract): boolean {
  return left.id === right.id
    && left.surface === right.surface
    && left.method === right.method
    && left.toolFamily === right.toolFamily
    && left.expectedArtifact === right.expectedArtifact
    && left.stopWhen === right.stopWhen
    && left.timeboxSeconds === right.timeboxSeconds
    && left.maxAttempts === right.maxAttempts
}

/** Read a route contract without throwing; malformed persisted data falls back to legacy routing. */
function readRouteContract(value: unknown): ReverseRouteContract | undefined {
  try { return normalizeRouteContract(value) } catch { return undefined }
}

/** The compatibility route used by v1 nodes that predate explicit contracts. */
function legacyRoute(node: ReverseNode): ReverseRouteContract {
  const island = routeIsland(node)
  return {
    id: `legacy:${island}`,
    surface: island,
    method: 'legacy',
    toolFamily: 'unknown',
    expectedArtifact: '',
    stopWhen: '',
    timeboxSeconds: LEGACY_TIMEBOX_SECONDS,
    maxAttempts: 0,
  }
}

/** Resolve the route for one node: node contract, then owning Cell contract, then legacy island. */
export function routeForNode(node: ReverseNode, state?: ReverseState): ReverseRouteContract {
  const direct = readRouteContract(node.attrs.route)
  if (direct !== undefined) return direct
  if (state !== undefined) {
    try {
      const cell = state.nodes[cellId(String(node.attrs.cell ?? 'root'))]
      const inherited = readRouteContract(cell?.attrs.route)
      if (inherited !== undefined) return inherited
    } catch {
      // A malformed legacy Cell id falls through to the compatibility route.
    }
  }
  return legacyRoute(node)
}

/** A fresh route statistic; every field is explicit so old graphs rebuild deterministically. */
export function emptyRouteStat(): ReverseRouteStat {
  return { attempts: 0, successes: 0, evidence: 0, supported: 0, refuted: 0, inconclusive: 0, elapsedMs: 0 }
}

function numberAttr(node: ReverseNode, key: string, fallback: number): number {
  const value = node.attrs[key]
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback
}

export function routeIsland(node: ReverseNode): string {
  const explicit = readRouteContract(node.attrs.route)
  if (explicit !== undefined) return explicit.surface
  if (typeof node.attrs.island === 'string' && node.attrs.island.length > 0) return node.attrs.island
  const text = `${node.key} ${node.label}`.toLowerCase()
  for (const [island, pattern] of [
    ['crypto', /crypto|cipher|encrypt|decrypt|aes|rsa|key/],
    ['protocol', /protocol|packet|socket|http|tls/],
    ['anti-debug', /debug|trace|ptrace|frida/],
    ['packer', /pack|unpack|oep|section/],
    ['JNI', /jni|java_|nativemethod/],
    ['UI', /activity|view|layout|ui/],
    ['dataflow', /dataflow|xref|taint/],
  ] as const) if (pattern.test(text)) return island
  return node.kind === 'Function' || node.kind === 'Segment' ? 'native' : 'general'
}

export function scoreRoute(node: ReverseNode, stat: ReverseRouteStat | undefined, totalAttempts: number, route?: ReverseRouteContract): RouteScore {
  const attempts = stat?.attempts ?? 0
  const successes = stat?.successes ?? 0
  const exploration = Math.sqrt(2 * Math.log(totalAttempts + 2) / (attempts + 1))
  const value = numberAttr(node, 'goalProximity', 0.5)
    + numberAttr(node, 'evidenceValue', 0.5)
    + numberAttr(node, 'confidence', 0.25)
    + numberAttr(node, 'novelty', attempts === 0 ? 0.5 : 0)
    + Math.log1p(successes) * 0.1
    + Math.log1p(stat?.evidence ?? 0) * 0.08
    + Math.log1p(stat?.supported ?? 0) * 0.05
    + Math.log1p(stat?.refuted ?? 0) * 0.05
    + Math.log1p(stat?.inconclusive ?? 0) * 0.02
    - numberAttr(node, 'cost', 0.1)
    - numberAttr(node, 'risk', 0)
    - numberAttr(node, 'duplication', 0)
  return { island: route?.surface ?? routeIsland(node), score: value + exploration, exploration }
}
