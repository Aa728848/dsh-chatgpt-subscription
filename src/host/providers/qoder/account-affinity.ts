/**
 * 同一条对话优先回到上一轮账号：上游前缀缓存按账号隔离，换号会让整段前缀重新计费。
 *
 * 只在进程内保存最近一次选择；号池的冷却/排除逻辑仍会覆盖它，所以这里不是一个
 * 「强制绑定」——账号不可用时核心会自动落到下一个可用账号。
 */
import type { AccountSelectionHint } from '../../common/account-pool.ts'

/** 最多记住多少条会话，避免长期运行把 Map 撑大。 */
export const QODER_AFFINITY_MAX_SESSIONS = 128

const lastAccountBySession = new Map<string, string>()

/** 给当前会话的账号偏好；没有记录或会话 id 为空时返回 undefined。 */
export function qoderAffinityHint(sessionId: string | undefined): AccountSelectionHint | undefined {
  if (sessionId === undefined || sessionId.trim() === '') return undefined
  const accountId = lastAccountBySession.get(sessionId)
  return accountId === undefined ? undefined : { preferAccountIds: [accountId] }
}

/** 记录这一轮实际选中的账号；accountId 为空时不动。 */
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

/** 测试用：清空进程内记录。 */
export function resetQoderAffinityForTests(): void {
  lastAccountBySession.clear()
}

