import { createHash } from 'node:crypto'

export type DiaCooldownKind = 'blocked' | 'counterabuse' | 'banned'
interface Cooldown { until: number; kind: DiaCooldownKind }
const cooldowns = new Map<string, Cooldown>()

/** Stable account fingerprint; never derived from the rotating access token. */
export function diaAccountKey(credentials: { email?: string; accountUuid?: string; refreshToken?: string }): string {
  return createHash('sha256').update(credentials.email || credentials.accountUuid || credentials.refreshToken || '').digest('hex')
}

export function diaCooldownMs(kind: DiaCooldownKind): number { return kind === 'blocked' ? 180_000 : kind === 'banned' ? 3_600_000 : 600_000 }

export function diaCooldownRemaining(key: string, now: number = Date.now()): number {
  const cooldown = cooldowns.get(key)
  if (cooldown === undefined) return 0
  if (cooldown.until <= now) { cooldowns.delete(key); return 0 }
  return cooldown.until - now
}

export function setDiaCooldown(credentials: { email?: string; accountUuid?: string; refreshToken?: string }, kind: DiaCooldownKind, now: number = Date.now()): void {
  cooldowns.set(diaAccountKey(credentials), { until: now + diaCooldownMs(kind), kind })
}

export function clearDiaCooldowns(): void { cooldowns.clear() }
