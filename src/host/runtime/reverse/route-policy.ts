import { isRecord } from '../../common/json-utils.ts'
import { cellId, shortHash } from './ids.ts'
import { ReverseError, type ReverseNode, type ReverseRouteContract, type ReverseRouteStat, type ReverseState } from './types.ts'
import { normalizeReversePermissions, type ReversePermission } from './tool-contract.ts'

export interface RouteScore {
  readonly island: string
  readonly score: number
  readonly exploration: number
}

const LEGACY_TIMEBOX_SECONDS = 900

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

function routePermissions(value: unknown): readonly ReversePermission[] {
  try { return normalizeReversePermissions(value) } catch { throw new ReverseError('INVALID_ROUTE', 'route.permissions contains an unsupported permission') }
}

function routeResources(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new ReverseError('INVALID_ROUTE', 'route.resources must be an array')
  if (value.length > 16) throw new ReverseError('INVALID_ROUTE', 'route.resources must contain at most 16 entries')
  const resources = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.trim().length > 256 || item.includes('*')) {
      throw new ReverseError('INVALID_ROUTE', 'route.resources must contain exact non-empty resource keys')
    }
    resources.add(item.trim())
  }
  return [...resources]
}

export function requiredRoutePermissions(route: ReverseRouteContract): readonly ReversePermission[] {
  const required = new Set<ReversePermission>(route.permissions)
  const method = route.method.toLowerCase()
  if (['dynamic', 'emulation', 'execute', 'debug', 'debugger', 'trace', 'runtime'].includes(method)) required.add('target-execute')
  if (['debug-write', 'debugger-write'].includes(method)) required.add('debugger-write')
  if (['annotate', 'database-write'].includes(method)) required.add('analysis-database-write')
  if (['patch', 'rebuild', 'repackage'].includes(method)) required.add('target-patch')
  if (['network', 'network-egress'].includes(method)) required.add('network-egress')
  return [...required]
}

export function normalizeRouteContract(value: unknown): ReverseRouteContract {
  if (!isRecord(value)) throw new ReverseError('INVALID_ROUTE', 'route must be an object')
  const surface = requiredText(value.surface, 'surface').toLowerCase()
  const method = requiredText(value.method, 'method').toLowerCase()
  const toolFamily = requiredText(value.toolFamily, 'toolFamily').toLowerCase()
  const expectedArtifact = requiredText(value.expectedArtifact, 'expectedArtifact')
  const stopWhen = requiredText(value.stopWhen, 'stopWhen')
  const timeboxSeconds = boundedInteger(value.timeboxSeconds, 'timeboxSeconds', 10, 86_400)
  const maxAttempts = boundedInteger(value.maxAttempts, 'maxAttempts', 0, 100)
  const permissions = routePermissions(value.permissions)
  const resources = routeResources(value.resources)
  return {
    id: `route:${shortHash(JSON.stringify([surface, method, toolFamily]))}`,
    surface,
    method,
    toolFamily,
    expectedArtifact,
    stopWhen,
    timeboxSeconds,
    maxAttempts,
    ...(permissions.length === 0 ? {} : { permissions }),
    ...(resources.length === 0 ? {} : { resources }),
  }
}

/** Two contracts share an orthogonality tuple only when every enforced field matches. */
export function routeContractsEqual(left: ReverseRouteContract, right: ReverseRouteContract): boolean {
  return left.id === right.id
    && left.surface === right.surface
    && left.method === right.method
    && left.toolFamily === right.toolFamily
    && left.expectedArtifact === right.expectedArtifact
    && left.stopWhen === right.stopWhen
    && left.timeboxSeconds === right.timeboxSeconds
    && left.maxAttempts === right.maxAttempts
    && JSON.stringify(left.permissions ?? []) === JSON.stringify(right.permissions ?? [])
    && JSON.stringify(left.resources ?? []) === JSON.stringify(right.resources ?? [])
}

/** Read a route contract without throwing; malformed persisted data falls back to legacy routing. */
function readRouteContract(value: unknown): ReverseRouteContract | undefined {
  try { return normalizeRouteContract(value) } catch { return undefined }
}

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

/** Resolve a node's contract, then its owning Cell's contract, then legacy routing. */
export function routeForNode(node: ReverseNode, state?: ReverseState): ReverseRouteContract {
  const direct = readRouteContract(node.attrs.route)
  if (direct !== undefined) return direct
  if (state !== undefined) {
    try {
      const cell = state.nodes[cellId(String(node.attrs.cell ?? 'root'))]
      const inherited = readRouteContract(cell?.attrs.route)
      if (inherited !== undefined) return inherited
    } catch {
    }
  }
  return legacyRoute(node)
}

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
