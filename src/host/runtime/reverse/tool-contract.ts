import { isRecord } from '../../common/json-utils.ts'
import { ReverseError } from './types.ts'

export const REVERSE_ADDRESS_SPACES = Object.freeze([
  'va',
  'rva',
  'file-offset',
  'managed-token',
  'dex-offset',
  'symbol',
] as const)

export type ReverseAddressSpace = typeof REVERSE_ADDRESS_SPACES[number]

export interface ReverseLocation {
  /** Lowercase hexadecimal digest without an algorithm prefix. */
  readonly artifactSha256: string
  readonly space: ReverseAddressSpace
  readonly value: string
  readonly size?: number
  readonly module?: string
}

export const REVERSE_EVIDENCE_MODES = Object.freeze(['static', 'dynamic', 'emulation', 'rebuild'] as const)
export type ReverseEvidenceMode = typeof REVERSE_EVIDENCE_MODES[number]

export const REVERSE_EVIDENCE_EFFECTS = Object.freeze(['read-only', 'annotate', 'patch', 'execute', 'external', 'debug-write'] as const)
export type ReverseEvidenceEffect = typeof REVERSE_EVIDENCE_EFFECTS[number]

export const REVERSE_PERMISSIONS = Object.freeze(['target-execute', 'debugger-write', 'analysis-database-write', 'target-patch', 'network-egress'] as const)
export type ReversePermission = typeof REVERSE_PERMISSIONS[number]

export function normalizeReversePermissions(input: unknown): readonly ReversePermission[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) invalid('permissions must be an array')
  if (input.length > 20) invalid('permissions must contain at most 20 entries')
  const result = new Set<ReversePermission>()
  for (const value of input) {
    if (typeof value !== 'string' || !REVERSE_PERMISSIONS.includes(value as ReversePermission)) invalid(`unsupported permission ${String(value)}`)
    result.add(value as ReversePermission)
  }
  return [...result]
}

/** Canonical engine family used by proof gates; MCP aliases do not create engine diversity. */
export function reverseProviderFamily(provider: unknown): string | undefined {
  if (typeof provider !== 'string') return undefined
  const normalized = provider.trim().toLowerCase()
  if (normalized.length === 0) return undefined
  const aliases: Readonly<Record<string, string>> = {
    ghidra: 'ghidra', 'ghidra-mcp': 'ghidra', ghidramcp: 'ghidra', pyghidra: 'ghidra', reva: 'ghidra',
    ida: 'ida', 'ida-pro': 'ida', 'ida-pro-mcp': 'ida', idalib: 'ida',
    'binary-ninja': 'binary-ninja', 'binary-ninja-mcp': 'binary-ninja', binja: 'binary-ninja',
    radare2: 'radare2', r2: 'radare2', r2ai: 'radare2', jadx: 'jadx', 'jadx-ai': 'jadx',
    retdec: 'retdec', angr: 'angr', frida: 'frida',
  }
  return aliases[normalized] ?? normalized
}

export interface ReverseToolCapability {
  readonly provider: string
  readonly engine: string
  readonly available: boolean
  readonly transport: 'cli' | 'install' | 'mcp'
  readonly operations: readonly string[]
  readonly version?: string
  readonly path?: string
  readonly reason?: string
}

export interface ReverseToolingReport {
  readonly tools: readonly ReverseToolCapability[]
  readonly available: number
  readonly notes: readonly string[]
}

function invalid(message: string): never {
  throw new ReverseError('INVALID_INPUT', message)
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') invalid(`${field} must be a string`)
  const text = value.trim()
  if (text.length === 0 || text.length > max) invalid(`${field} must contain 1..${max} characters`)
  return text
}

export function normalizeArtifactSha256(value: unknown): string {
  const text = requiredText(value, 'location.artifactSha256', 71).toLowerCase()
  const digest = text.startsWith('sha256:') ? text.slice(7) : text
  if (!/^[0-9a-f]{64}$/.test(digest)) invalid('location.artifactSha256 must be a SHA-256 digest')
  return digest
}

function normalizeNumericLocation(value: string, field: string): string {
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) invalid(`${field} must be a hexadecimal or non-negative decimal address`)
  try {
    return `0x${BigInt(value).toString(16)}`
  } catch {
    return invalid(`${field} is not a valid address`)
  }
}

export function normalizeReverseLocation(input: unknown): ReverseLocation {
  if (!isRecord(input)) invalid('location must be an object')
  const artifactSha256 = normalizeArtifactSha256(input.artifactSha256)
  const space = requiredText(input.space, 'location.space', 32) as ReverseAddressSpace
  if (!REVERSE_ADDRESS_SPACES.includes(space)) invalid(`unsupported location.space ${space}`)
  const rawValue = requiredText(input.value, 'location.value', 1024)
  const value = space === 'symbol' ? rawValue : normalizeNumericLocation(rawValue, 'location.value')
  const size = input.size
  if (size !== undefined && (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)) {
    invalid('location.size must be a non-negative safe integer')
  }
  const module = input.module === undefined ? undefined : requiredText(input.module, 'location.module', 512)
  return {
    artifactSha256,
    space,
    value,
    ...(size === undefined ? {} : { size }),
    ...(module === undefined ? {} : { module }),
  }
}

/** Size is deliberately excluded: two engines may describe the same location with different extents. */
export function reverseLocationKey(input: unknown): string {
  const location = normalizeReverseLocation(input)
  return [location.artifactSha256, location.space, location.module ?? '', location.value].join('|')
}

export function recommendedSkillForFormat(format: unknown): string {
  if (format === 'pe' || format === 'elf' || format === 'mach-o') return 'native-static'
  if (format === 'apk' || format === 'dex') return 'managed-mobile'
  return 'reverse-triage'
}
