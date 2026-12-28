// ref 是补读原文的唯一入口：执行时重新校验会话归属，存储缺失或引用失效返回 ok:false，不抛出。

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { COMPACT_HANDOFF_NOTES_MAX_CHARS } from '../../../shared/runtime-meter.ts'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import { readCompactedText } from '../compaction/history.ts'
import { pageHistoryText } from './store.ts'
import type { ResultReferenceStore } from './index.ts'
import type { CacheWarmupRoute, ModelRequestCheck } from './install.ts'
import type { CacheWarmupLogEvent } from './logging.ts'

export const CACHE_WARMUP_RESULT_TOOL = 'cache_warmup_result'

export type CacheWarmupResultAction = 'page' | 'release' | 'checkpoint'

type PageRequest = Parameters<NonNullable<ResultReferenceStore['page']>>[0]

type ReleaseRequest = Parameters<NonNullable<ResultReferenceStore['release']>>[0]

export type CacheWarmupCheckpointTiming = 'turn_end' | 'next_safe_step'

export interface CacheWarmupCheckpointInput {
  readonly sessionId: string
  readonly arm: boolean
  readonly handoffNotes?: string
  readonly timing?: CacheWarmupCheckpointTiming
  readonly agent?: unknown
}

export interface CacheWarmupCheckpointResult {
  readonly armed: boolean
  readonly handoffNotes?: string
  readonly reason?: string
}

export interface CacheWarmupResultValue {
  ok: boolean
  action: CacheWarmupResultAction
  refId: string
  sessionId: string
  complete?: boolean
  offset?: number
  nextOffset?: number
  omitted?: number
  chars?: number
  totalChars?: number
  matched?: boolean
  matchOffset?: number
  released?: boolean
  armed?: boolean
  timing?: CacheWarmupCheckpointTiming
  reason?: string
  notesChars?: number
  text?: string
  error?: {
    code: string
    message: string
  }
}

export interface CacheWarmupResultToolDeps {
  readonly provider: string
  readonly allowProvider?: (provider: string) => boolean
  readonly allowRoute?: (route: CacheWarmupRoute) => boolean
  readonly routeOf: (exec: unknown) => CacheWarmupRoute
  readonly store: () => ResultReferenceStore | undefined
  readonly historyEnabled?: () => boolean
  readonly compactOnModelRequest?: ModelRequestCheck | undefined
  readonly onCheckpoint?: (input: CacheWarmupCheckpointInput) => CacheWarmupCheckpointResult | undefined
  readonly log?: (event: CacheWarmupLogEvent) => unknown
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function booleanOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function omittedCharsOf(value: unknown): number | undefined {
  const direct = numberOf(value)
  if (direct !== undefined) return direct
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { chars?: unknown }
  return numberOf(record.chars)
}

function failure(
  action: CacheWarmupResultAction,
  refId: string,
  sessionId: string,
  code: string,
  message: string,
): CacheWarmupResultValue {
  return { ok: false, action, refId, sessionId, error: { code, message } }
}

// 异常只取首行并截断：解析错误可能带被读取正文，工具输出不能成为原文的第二出口。
function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const firstLine = message.split('\n', 1)[0] ?? ''
  return firstLine.length > 160 ? firstLine.slice(0, 157) + '...' : firstLine
}

function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : fallback
}

function pageValue(raw: unknown, refId: string, sessionId: string): CacheWarmupResultValue {
  const page = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  // 契约把正文放在 `content`；`text` 是宽松读法，兼容一个只给正文的实现。
  const text = stringOf(page.content) ?? stringOf(page.text)
  const complete = booleanOf(page.complete) === true
  const offset = numberOf(page.offset)
  // 契约用 `null` 表示"没有下一页"：`numberOf(null)` 是 undefined，正好落成"不出现"。
  const nextOffset = complete ? undefined : numberOf(page.nextOffset)
  const omitted = omittedCharsOf(page.omitted)
  const totalChars = numberOf(page.totalChars)
  const matched = booleanOf(page.matched)
  const matchOffset = numberOf(page.matchOffset)
  return {
    ok: true,
    action: 'page',
    refId,
    sessionId,
    complete,
    ...(offset === undefined ? {} : { offset }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(omitted === undefined ? {} : { omitted }),
    ...(totalChars === undefined ? {} : { totalChars }),
    ...(matched === undefined ? {} : { matched }),
    ...(matchOffset === undefined ? {} : { matchOffset }),
    ...(text === undefined ? {} : { text, chars: text.length }),
  }
}

export function createCacheWarmupResultTool(deps: CacheWarmupResultToolDeps): ToolDefinition {
  const log = (event: CacheWarmupLogEvent): void => {
    try {
      deps.log?.(event)
    } catch {
      // 日志失败不该影响一次读取。
    }
  }

  return withToolEnvironment(defineTool({
    name: CACHE_WARMUP_RESULT_TOOL,
    description: [
      'Read back a result that was replaced by a preview, using the `ref://<session>/<sha256>` handle written in that preview, or record a milestone compaction checkpoint.',
      'Use `action: "page"` to read a slice: pass `refId` and `offset` (or `query` to locate a literal substring in text results), and optionally `limit`, `maxBytes`, `fields` and `equals`.',
      'Keep slices small (a page defaults to 64 lines / 16 KB and is capped at 25 KB): every character a page returns is processed again on the next turn, so read only the slice you need.',
      'Every page reports `complete`, `nextOffset`, `omitted` and `totalChars`, so you can see whether more remains instead of assuming a slice is the whole thing.',
      'Use `action: "release"` with `refId` when the stored copy is no longer needed.',
      'Use `action: "checkpoint"` at a clean task milestone (especially after `[METER]` shows high context usage) to pass structured `handoffNotes` and request one-shot compaction: by default at the end of this turn, or with `timing: "next_safe_step"` at the next safe step while busy (a one-time request, not immediate; `armCompaction: false` cancels it).',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'page reads a slice of a stored ref; release drops a stored ref; checkpoint saves milestone handoff notes and arms end-of-turn compaction.',
        enum: ['page', 'release', 'checkpoint'],
      },
      refId: {
        type: 'string',
        description: 'The ref:// handle from a preview or checkpoint. History handles support page only.',
      },
      offset: {
        type: 'integer',
        description: 'Where to start: a UTF-8 byte offset for text results, a row index for structured ones.',
      },
      query: {
        type: 'string',
        description: 'Case-sensitive literal substring to locate in a text result starting from `offset` (default 0); returns a page starting at the matched line, or `matched: false` when absent.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of lines (text) or rows (structured) in this page.',
      },
      maxBytes: {
        type: 'integer',
        description: 'Byte budget for this page; the store returns less when the budget is smaller.',
      },
      fields: {
        type: 'array',
        items: { type: 'string' },
        description: 'Restrict a structured result to these fields.',
      },
      equals: {
        type: 'object',
        additionalProperties: true,
        description: 'Keep only structured rows whose named field equals the given string.',
      },
      handoffNotes: {
        type: 'string',
        description: 'For action "checkpoint": concise structured milestone handoff notes (touched files, decisions, remaining tasks) to preserve during compaction.',
      },
      armCompaction: {
        type: 'boolean',
        description: 'For action "checkpoint": whether to submit the checkpoint request (defaults to true); false cancels a pending request of this type.',
      },
      timing: {
        type: 'string',
        description: 'For action "checkpoint": "turn_end" (default when omitted) targets the end of this turn; "next_safe_step" requests one compaction at the next safe step while busy. A request is one-time and does not run immediately.',
        enum: ['turn_end', 'next_safe_step'],
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'Whether the call succeeded.' },
          action: { type: 'string', enum: ['page', 'release', 'checkpoint'], description: 'The action that ran.' },
          refId: { type: 'string', description: 'The handle this call addressed.' },
          sessionId: { type: 'string', description: 'The session that owns the handle.' },
          complete: { type: 'boolean', description: 'Whether this page reached the end of the stored result.' },
          offset: { type: 'number', description: 'Where this page actually started.' },
          nextOffset: { type: 'number', description: 'Where the next page should start.' },
          omitted: { type: 'number', description: 'Characters still not returned after this page.' },
          chars: { type: 'number', description: 'Characters in this page.' },
          totalChars: { type: 'number', description: 'Characters in the whole stored result.' },
          matched: { type: 'boolean', description: 'Whether `query` matched in a text result.' },
          matchOffset: { type: 'number', description: 'UTF-8 byte offset of the first `query` match.' },
          released: { type: 'boolean', description: 'Whether a stored copy was actually released.' },
          armed: { type: 'boolean', description: 'Whether the checkpoint request is accepted. next_safe_step is a request, not an immediate or end-of-turn compaction.' },
          timing: { type: 'string', enum: ['turn_end', 'next_safe_step'], description: 'The checkpoint timing requested by this call.' },
          reason: { type: 'string', description: 'Short status code returned when a checkpoint request is refused.' },
          notesChars: { type: 'number', description: 'Character length of preserved milestone handoff notes.' },
          text: { type: 'string', description: 'This page of the stored result.' },
          error: {
            type: 'object',
            additionalProperties: false,
            properties: {
              code: { type: 'string', description: 'Stable error code.' },
              message: { type: 'string', description: 'One-line explanation.' },
            },
          },
        },
      },
      render(_args, value): ContentBlock[] {
        if (value.ok !== true) {
          const code = value.error?.code ?? 'FAILED'
          const message = value.error?.message ?? 'the request was refused'
          return [{ type: 'text', text: 'cache_warmup_result ' + value.action + ' refused (' + code + '): ' + message }]
        }
        if (value.action === 'checkpoint') {
          const notesPart = typeof value.notesChars === 'number' && value.notesChars > 0
            ? ' (' + value.notesChars + ' chars of handoff notes saved)'
            : ''
          const reasonPart = typeof value.reason === 'string' && value.reason !== ''
            ? ' (' + value.reason + ')'
            : ''
          if (value.timing === 'next_safe_step') {
            if (value.armed === true) {
              return [{
                type: 'text',
                text: 'Milestone checkpoint request recorded for the next safe step' + notesPart + '. This is a one-time request and does not run immediately; the runtime decides whether to compact at a safe step.',
              }]
            }
            if (value.reason !== undefined) {
              return [{
                type: 'text',
                text: 'Next-safe-step checkpoint request refused' + reasonPart + '. No compaction was scheduled, and the refusal does not fall back to end of turn.',
              }]
            }
            if (_args.armCompaction === false) {
              return [{ type: 'text', text: 'Next-safe-step checkpoint request cancelled; no compaction is scheduled.' }]
            }
            return [{ type: 'text', text: 'Next-safe-step checkpoint request not accepted; no compaction was scheduled and it does not fall back to end of turn.' }]
          }
          if (value.armed === true) {
            return [{
              type: 'text',
              text: 'Milestone checkpoint armed for end-of-turn compaction' + notesPart + '.',
            }]
          }
          return [{ type: 'text', text: 'Milestone checkpoint disarmed; no compaction scheduled for this turn.' + reasonPart }]
        }
        if (value.action === 'release') {
          return [{
            type: 'text',
            text: value.released === true
              ? 'Released ' + value.refId + '. The preview in your history is unchanged; it can no longer be read back.'
              : 'Nothing stored for ' + value.refId + '; nothing to release.',
          }]
        }
        const at = value.offset ?? 0
        const total = typeof value.totalChars === 'number' ? ' of ' + value.totalChars : ''
        if (value.matched === false) {
          return [{ type: 'text', text: value.refId + ' from offset ' + at + ' — no match found' + total + ', complete\n\n(no match)' }]
        }
        const span = typeof value.chars === 'number' ? value.chars + ' chars' : 'no content'
        const matchNote = value.matched === true && typeof value.matchOffset === 'number'
          ? ' (matched at offset ' + value.matchOffset + ')'
          : ''
        const tail = value.complete === true
          ? 'complete'
          : 'more remains'
            + (typeof value.nextOffset === 'number' ? ', continue at offset ' + value.nextOffset : '')
            + (typeof value.omitted === 'number' ? ', ' + value.omitted + ' chars omitted' : '')
        const body = typeof value.text === 'string' && value.text !== '' ? value.text : '(empty page)'
        return [{ type: 'text', text: value.refId + ' from offset ' + at + matchNote + ' — ' + span + total + ', ' + tail + '\n\n' + body }]
      },
    },
    async execute(args, exec): Promise<CacheWarmupResultValue> {
      const route = deps.routeOf(exec)
      const action: CacheWarmupResultAction = args.action
      const refId = typeof args.refId === 'string' ? args.refId : ''

      // Milestone checkpoint is session-scoped and does not depend on ref storage or provider warmup.
      if (action === 'checkpoint') {
        const sessionId = route.sessionId
        if (sessionId === undefined) {
          return failure(action, '', '', 'NO_SESSION', 'the current session could not be resolved, so the checkpoint cannot be stored')
        }
        if (deps.onCheckpoint === undefined) {
          return failure(action, '', sessionId, 'CHECKPOINT_UNAVAILABLE', 'milestone checkpoint compaction is unavailable on this host')
        }
        const rawTiming = args.timing
        if (rawTiming !== undefined && rawTiming !== 'turn_end' && rawTiming !== 'next_safe_step') {
          return failure(action, '', sessionId, 'BAD_ARGUMENT', 'timing must be "turn_end" or "next_safe_step"')
        }
        const nextSafeStep = rawTiming === 'next_safe_step'
        const arm = args.armCompaction !== false
        const agent = (exec as { agent?: unknown } | undefined)?.agent
        if (arm && deps.compactOnModelRequest?.(sessionId, agent) === false) {
          return failure(action, '', sessionId, 'CHECKPOINT_DISABLED', 'compaction requested by the model is turned off in settings; this call scheduled nothing, continue without it')
        }
        const rawNotes = typeof args.handoffNotes === 'string' ? args.handoffNotes.trim() : ''
        const normalizedNotes = rawNotes.length > COMPACT_HANDOFF_NOTES_MAX_CHARS
          ? rawNotes.slice(0, COMPACT_HANDOFF_NOTES_MAX_CHARS)
          : rawNotes
        let result: CacheWarmupCheckpointResult | undefined
        try {
          result = deps.onCheckpoint({
            sessionId,
            arm,
            ...(normalizedNotes.length > 0 ? { handoffNotes: normalizedNotes } : {}),
            ...(nextSafeStep ? {
              timing: 'next_safe_step' as const,
              ...(agent === undefined ? {} : { agent }),
            } : {}),
          })
        } catch (error) {
          return failure(action, '', sessionId, errorCodeOf(error, 'CHECKPOINT_FAILED'), 'recording the milestone checkpoint failed: ' + describe(error))
        }
        const armed = nextSafeStep ? result?.armed === true : result?.armed ?? arm
        const reason = result?.reason !== undefined && result.reason !== '' ? result.reason : undefined
        const notesChars = result?.handoffNotes?.length ?? (armed ? normalizedNotes.length : 0)
        // Log only scalar length, never the handoff text or agent.
        log({ event: 'checkpoint', session: sessionId, armed, notesChars })
        return {
          ok: true,
          action,
          refId: '',
          sessionId,
          armed,
          ...(reason === undefined ? {} : { reason }),
          ...(nextSafeStep ? { timing: 'next_safe_step' as const } : {}),
          notesChars,
        }
      }

      // 1. 路由校验只回答“这是不是一个受支持的宿主线路”。是否产生新预览
      //    由另一份设置决定；已有 ref 不因线路切换或投影开关而失去补读能力。
      const providerAllowed = route.provider !== undefined
        && (
          deps.allowRoute?.(route) === true
          || (deps.allowProvider?.(route.provider) ?? route.provider === deps.provider)
        )
      if (!providerAllowed) {
        return failure(
          action,
          refId,
          route.sessionId ?? '',
          'WRONG_PROVIDER',
          'ref handles are not available on this session route: "' + (route.provider ?? 'unknown') + '"',
        )
      }
      // 2. 会话校验：拿不到会话时**不猜**。refId 里的会话归属是唯一的越权边界，
      //    猜一个空串等于把校验让给了存储。
      const sessionId = route.sessionId
      if (sessionId === undefined) {
        return failure(action, refId, '', 'NO_SESSION', 'the current session could not be resolved, so the handle cannot be checked')
      }
      if (refId === '') {
        return failure(action, refId, sessionId, 'BAD_ARGUMENT', 'refId must be a non-empty ref:// handle')
      }
      const history = /^ref:\/\/[A-Za-z0-9._-]{1,128}\/history\//.test(refId)
      if (history && (action !== 'page' || !deps.historyEnabled?.())) {
        return failure(action, refId, sessionId, 'HISTORY_UNAVAILABLE', 'history handles are read-only and require retrieval to be enabled')
      }
      const store = history ? undefined : deps.store()
      if (!history && store === undefined) {
        return failure(action, refId, sessionId, 'NO_STORE', 'the result store is unavailable on this host')
      }

      if (action === 'release' && store) {
        let released = false
        try {
          const raw: unknown = await store.release({ sessionId, refId } as unknown as ReleaseRequest)
          released = booleanOf(raw)
            ?? booleanOf((raw as { released?: unknown } | null | undefined)?.released)
            ?? false
        } catch (error) {
          return failure(action, refId, sessionId, errorCodeOf(error, 'STORE_FAILED'), 'releasing the stored copy failed: ' + describe(error))
        }
        log({ event: 'ref-release', session: sessionId, refId, released })
        return { ok: true, action, refId, sessionId, released }
      }

      // 3. page：只把调用方真的给了的参数传下去，其余交给共享存储的默认值。
      for (const [name, value] of [['offset', args.offset], ['limit', args.limit], ['maxBytes', args.maxBytes]] as const) {
        if (value !== undefined && !isCount(value)) {
          return failure(action, refId, sessionId, 'BAD_ARGUMENT', name + ' must be a non-negative integer')
        }
      }
      if (args.query !== undefined && (typeof args.query !== 'string' || args.query === '')) {
        return failure(action, refId, sessionId, 'BAD_ARGUMENT', 'query must be a non-empty string')
      }
      const request: Record<string, unknown> = { sessionId, refId }
      if (args.offset !== undefined) request.offset = args.offset
      if (args.query !== undefined) request.query = args.query
      if (args.limit !== undefined) request.limit = args.limit
      if (args.maxBytes !== undefined) request.maxBytes = args.maxBytes
      if (args.fields !== undefined) request.fields = args.fields
      if (args.equals !== undefined) request.equals = args.equals

      let raw: unknown
      try {
        if (store) {
          raw = await store.page(request as unknown as PageRequest)
        } else {
          const text = readCompactedText(exec, sessionId, refId)
          if (text === undefined) return failure(action, refId, sessionId, 'HISTORY_UNAVAILABLE', 'no committed history for this session handle')
          raw = pageHistoryText(request as unknown as PageRequest, text)
        }
      } catch (error) {
        return failure(action, refId, sessionId, errorCodeOf(error, 'STORE_FAILED'), 'reading the stored copy failed: ' + describe(error))
      }
      const value = pageValue(raw, refId, sessionId)
      log({
        event: 'ref-page',
        session: sessionId,
        refId,
        offset: value.offset ?? args.offset ?? 0,
        returnedChars: value.chars ?? 0,
        complete: value.complete === true,
        ...(value.nextOffset === undefined ? {} : { nextOffset: value.nextOffset }),
      })
      return value
    },
  }), 'independent')
}
