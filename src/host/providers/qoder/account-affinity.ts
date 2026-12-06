import type { AccountSelectionHint } from '../../common/account-pool.ts'

/** 最多记住多少条会话，避免长期运行把 Map 撑大。 */
export const QODER_AFFINITY_MAX_SESSIONS = 128

const lastAccountBySession = new Map<string, string>()

export function qoderAffinityHint(sessionId: string | undefined): AccountSelectionHint | undefined {
  if (sessionId === undefined || sessionId.trim() === '') return undefined
  const accountId = lastAccountBySession.get(sessionId)
  return accountId === undefined ? undefined : { preferAccountIds: [accountId] }
}

export function rememberQoderAffinity(sessionId: string | undefined, accountId: string | null): void {
  if (sessionId === undefined || sessionId.trim() === '' || accountId === null) return
  lastAccountBySession.delete(sessionId)
  lastAccountBySession.set(sessionId, accountId)
  while (lastAccountBySession.size > QODER_AFFINITY_MAX_SESSIONS) {
    const oldest = lastAccountBySession.keys().next().value
    if (oldest === undefined) break
    lastAccountBySession.delete(oldest)
  }
}

export function resetQoderAffinityForTests(): void {
  lastAccountBySession.clear()
}

