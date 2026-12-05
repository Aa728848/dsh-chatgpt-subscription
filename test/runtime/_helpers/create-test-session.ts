import { createRequire } from 'node:module'
import * as dshSession from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'

const req = createRequire(import.meta.url)

/**
 * 跨代构造测试用内存 `Session`：
 * - DSH >= 0.2.3-alpha.4：`Session.fromData(new ArraySessionData({ header, inheritedEventCount: 0, events: [] }), { mode: 'create' })`
 * - DSH <= 0.2.3-alpha.3：`Session.create(id, undefined, header)`（在 `< 0.2.3` 缺少 `buildSessionHeader` 时从默认 `header` 扩展 `meta`）
 *
 * 使用 `createRequire` 动态读取新包，避免旧代洁净室类型检查因缺少
 * `@deepseek-ai/dsh-session-store` / `@deepseek-ai/dsh-session-data` 而失败。
 */
export function createTestSession(id: string, meta?: Record<string, unknown>): Session {
  const buildHeader = (dshSession as unknown as {
    buildSessionHeader?: (sessionId: unknown, headerMeta?: Record<string, unknown>) => unknown
  }).buildSessionHeader

  const legacyCtor = (dshSession as unknown as {
    Session?: { create?: (sessionId: unknown, seed?: unknown, hdr?: unknown) => Session }
  }).Session
  if (typeof legacyCtor?.create === 'function') {
    if (meta === undefined) return legacyCtor.create(id)
    const resolvedHeader = typeof buildHeader === 'function'
      ? buildHeader(id, meta)
      : { ...(legacyCtor.create(id).header as unknown as Record<string, unknown>), ...meta }
    return legacyCtor.create(id, undefined, resolvedHeader)
  }

  const storeMod = req('@deepseek-ai/dsh-session-store') as {
    Session: { fromData(data: unknown, options: { mode: 'create' }): Session }
  }
  const dataMod = req('@deepseek-ai/dsh-session-data') as {
    ArraySessionData: new (log: { header: unknown; inheritedEventCount: number; events: unknown[] }) => unknown
  }
  const resolvedHeader = meta === undefined ? buildHeader!(id) : buildHeader!(id, meta)
  const data = new dataMod.ArraySessionData({
    header: resolvedHeader,
    inheritedEventCount: 0,
    events: [],
  })
  return storeMod.Session.fromData(data, { mode: 'create' })
}
