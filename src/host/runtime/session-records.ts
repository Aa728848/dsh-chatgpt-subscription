import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import type { PluginRecordMap } from '@deepseek-ai/dsh-session/types'

type SessionRecordType = Extract<keyof PluginRecordMap, string>

/** 写入一条不影响模型 surface 的插件记录；失败不阻断原会话流程。 */
export function appendSessionRecord(session: unknown, type: SessionRecordType, data: unknown): boolean {
  if (typeof session !== 'object' || session === null) return false
  try {
    appendPluginRecord(session as never, type as never, data as never)
    return true
  } catch {
    return false
  }
}

/** 从事件历史读取某类型最新一条记录的数据。 */
export function latestRecordData(events: readonly unknown[], type: SessionRecordType): unknown {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (typeof event !== 'object' || event === null) continue
    const record = event as { readonly type?: unknown; readonly data?: unknown; readonly ignorable?: unknown }
    if (record.type === type && record.ignorable === true) return record.data
  }
  return undefined
}
