/**
 * 连续 24 个带工具调用、期间没有 progress_update 的轮次后追加提醒。计数按会话
 * 维度并归并子会话，避免主代理与子代理各自计数导致用户长期收不到进展。
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { NOTIFY_USER_TOOL } from './tool.ts'

/**
 * 催促正文要同时覆盖直接工具与 Code Mode：PTC 下模型只能经程序里的 `tools.<name>`
 * 调用；只点名直呼形式会产生未派发的 tool_use，破坏后续历史。
 */
export const NUDGE_TEXT = [
  'You have made a run of tool calls without reporting progress to the user.',
  'If you are still in the middle of multi-step work, send one progress update now with the '
    + NOTIFY_USER_TOOL + ' tool:',
  'one short title line and the details in the body — what you have established so far, where things stand, '
    + 'and what you are doing next.',
  'Call it directly when your tool list has it; in Code Mode / PTC, call it from inside the program '
    + 'tool instead (code_run, or run_code on the kernel PTC preset): '
    + 'await tools.' + NOTIFY_USER_TOOL + '({ title, message }).',
  'Skip it when there is genuinely nothing new to report.',
].join(' ')

export const NUDGE_SOURCE_KIND = 'progress-updates-nudge'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'progress-updates-nudge': { kind: 'progress-updates-nudge' } & { form?: 'notice', summary?: string }
  }
}

/** 造一条催促上下文，序号写进摘要便于日志辨认。 */
export function createNudgeContext(sequence: number): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: NUDGE_TEXT }],
    source: {
      kind: NUDGE_SOURCE_KIND,
      form: 'notice',
      summary: `progress update nudge #${sequence}`,
    },
  })
}

export interface NudgeAgent {
  readonly id?: unknown
  readonly session?: NudgeSessionLike
}

export interface NudgeSessionLike {
  readonly header?: {
    readonly id?: unknown
    readonly origin?: unknown
    readonly parentSession?: unknown
  }
}

export interface NudgeSessionLookup {
  get(id: string): { readonly header?: { readonly origin?: unknown, readonly parentSession?: unknown } } | undefined
}

/** 找出工具调用所属的计数会话；子会话归并到最近的顶层祖先。 */
export function counterSessionIdOf(
  agent: NudgeAgent | undefined,
  sessions?: NudgeSessionLookup,
): string | undefined {
  const own = stringOf(agent?.session?.header?.id) ?? stringOf(agent?.id)
  if (own === undefined) return undefined
  if (sessions === undefined) return own
  let current: string | undefined = own
  let header = agent?.session?.header
  // 血缘深度天然有限；上限只防损坏日志造成死循环。
  for (let depth = 0; depth < 16 && current !== undefined; depth += 1) {
    const resolved = header ?? sessions.get(current)?.header
    if (resolved === undefined) return current
    const parentId = stringOf(resolved.parentSession)
    if (parentId === undefined) return current
    const parent = sessions.get(parentId)
    if (parent === undefined) return current
    header = parent.header
    current = parentId
  }
  return current
}

export interface TurnBoundaryLookup {
  stateOf(session: unknown, key: 'turnBoundary'):
    | { readonly lastStepStartSeq?: number | null }
    | undefined
}

/**
 * 读一次工具调用所属的模型步，用于合并同一步的多条工具结果。拿不到时退化为按
 * 工具结果计数：宁可多计，也不要漏掉催促。
 */
export function stepKeyOf(agent: NudgeAgent | undefined, projections?: TurnBoundaryLookup): string | undefined {
  if (projections === undefined) return undefined
  const session = agent?.session
  if (session === undefined) return undefined
  try {
    const boundary = projections.stateOf(session, 'turnBoundary')
    const seq = boundary?.lastStepStartSeq
    return typeof seq === 'number' ? `step:${seq}` : undefined
  } catch {
    return undefined
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}
