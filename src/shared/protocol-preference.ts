/** Side-effect-free protocol preference contracts shared by host adapters, settings routes, and client cards. */

/** Line-wide default: `auto` keeps the model/catalog/region routing; a concrete protocol locks the line. */
export type ProtocolMode<P extends string> = 'auto' | P
/** Account override: `inherit` follows the line, explicit `auto` restores per-model routing, and a concrete value locks this account. */
export type AccountProtocolMode<P extends string> = 'inherit' | 'auto' | P

export type ProtocolSource = 'model' | 'line' | 'account'

export interface ProtocolResolution<P extends string> {
  protocol: P
  /** True only when a user selected a concrete protocol at line or account level. */
  strict: boolean
  source: ProtocolSource
}

export function isProtocolMode<P extends string>(value: unknown, supported: readonly P[]): value is ProtocolMode<P> {
  return value === 'auto' || (typeof value === 'string' && (supported as readonly string[]).includes(value))
}

export function isAccountProtocolMode<P extends string>(value: unknown, supported: readonly P[]): value is AccountProtocolMode<P> {
  return value === 'inherit' || isProtocolMode(value, supported)
}

/**
 * Resolve one request's effective wire protocol. Account overrides are more specific than the line
 * default; explicit `auto` at either level keeps automatic routing and therefore its compatibility
 * fallback, while a concrete selection is strict and must never silently fall back to another shape.
 */
export function resolveProtocol<P extends string>(
  modelProtocol: P,
  lineMode: ProtocolMode<P> | undefined,
  accountMode?: AccountProtocolMode<P>,
): ProtocolResolution<P> {
  if (accountMode !== undefined && accountMode !== 'inherit') {
    if (accountMode === 'auto') return { protocol: modelProtocol, strict: false, source: 'account' }
    return { protocol: accountMode, strict: true, source: 'account' }
  }
  if (lineMode !== undefined && lineMode !== 'auto') return { protocol: lineMode, strict: true, source: 'line' }
  return { protocol: modelProtocol, strict: false, source: 'model' }
}

/** Stored settings are untrusted input: keep only modes this line implements. */
export function parseProtocolMode<P extends string>(value: unknown, supported: readonly P[]): ProtocolMode<P> | undefined {
  return isProtocolMode(value, supported) ? value : undefined
}

export function parseAccountProtocolOverrides<P extends string>(
  value: unknown,
  supported: readonly P[],
  isKnownAccount?: (accountId: string) => boolean,
): Record<string, AccountProtocolMode<P>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, AccountProtocolMode<P>> = {}
  for (const [accountId, mode] of Object.entries(value as Record<string, unknown>)) {
    if (isKnownAccount !== undefined && !isKnownAccount(accountId)) continue
    if (isAccountProtocolMode(mode, supported)) out[accountId] = mode
  }
  return out
}

/** Merge an already validated patch over current overrides; `inherit` stays explicit so it can clear a legacy account value. */
export function mergeAccountProtocolOverrides<P extends string>(
  current: Readonly<Record<string, AccountProtocolMode<P>>>,
  patch: Readonly<Record<string, AccountProtocolMode<P>>>,
  supported: readonly P[],
): Record<string, AccountProtocolMode<P>> {
  const out = parseAccountProtocolOverrides(current, supported)
  for (const [accountId, mode] of Object.entries(patch)) {
    if (isAccountProtocolMode(mode, supported)) out[accountId] = mode
  }
  return out
}

/** Shared message for a concrete selection that upstream refused; callers preserve their own typed error code/cause. */
export function lockedProtocolMessage(protocol: string, status: number, detail: string): string {
  const reason = detail.trim().slice(0, 400)
  return `API protocol ${protocol} was selected manually and is not supported for this request (upstream ${status}); the protocol was not changed automatically.${reason === '' ? '' : ' Upstream: ' + reason}`
}
