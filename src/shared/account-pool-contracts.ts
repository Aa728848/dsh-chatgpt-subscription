
/** sequential drains primary then fails over; round-robin spreads LRU; sticky keeps the previous account while eligible. */
export type AccountRotationStrategy = 'sequential' | 'round-robin' | 'sticky'

/**
 * expired/invalid credentials cannot authenticate and require sign-in. Keep the
 * account: signing in again is what restores it.
 */
export type AccountAuthStatus = 'ok' | 'expired' | 'invalid'

export interface PoolAccountSummaryDto {
  id: string
  alias: string
  isPrimary: boolean
  email?: string
  planLabel?: string
  lastUsedAt?: number
  cooldownUntil?: number
  cooldownReason?: string
  authStatus?: AccountAuthStatus
  authFailedReason?: string
  expiresAt?: number
  /**
   * Newest snapshot for THIS account: quota follows the account, not the line.
   * Absent means never read, not "nothing used"; opening settings triggers no read.
   */
  quota?: PoolAccountQuotaDto
  /** Absent means deletable; adopting providers set false so the card cannot destroy an external file. */
  removable?: boolean
}

/** Normalized window: lines disagree on wire fields but all have a label, consumed share and optional reset. */
export interface PoolAccountQuotaWindowDto {
  label: string
  usedPercent: number
  windowDurationMins?: number | null
  resetsAt?: number | null
}

export interface PoolAccountQuotaDto {
  /** Windows in the line card's order; no code sorts this list. */
  windows: PoolAccountQuotaWindowDto[]
  fetchedAt: number
}

export interface AccountPoolStatusDto {
  accounts: PoolAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
}
