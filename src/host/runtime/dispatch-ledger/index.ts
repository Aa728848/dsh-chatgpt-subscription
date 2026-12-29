// 一次性注册只读工具并装执行期守卫；工具声明面与会话设置中途不变，避免破坏前缀缓存。

import { isRecord } from '../../common/json-utils.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  createDispatchLedgerCache,
  installDispatchLedgerGuard,
  policyForSession,
  type DispatchLedgerCache,
  type DispatchLedgerSessionLike,
  type DispatchLedgerSessions,
} from './guard.ts'
import { createDispatchLedgerTool, DISPATCH_LEDGER_TOOL } from './tool.ts'
import type { DispatchPolicyDescriptor } from './policy.ts'
import { liveSubagentModelSelectionPreference } from '../guards/subagent-model-authorization.ts'

export interface DispatchLedgerHostOptions {
  readonly enabled?: () => boolean
  readonly sessions?: () => DispatchLedgerSessions | undefined
  readonly policyFor?: (session: DispatchLedgerSessionLike) => DispatchPolicyDescriptor | undefined
  readonly dispatchTools?: readonly string[]
  readonly cache?: DispatchLedgerCache
  readonly promptRef?: string
}

export function canonicalPromptSourceText(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map(canonicalPromptSourceText).join(',') + ']'
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return '{'
    + keys.map(key => JSON.stringify(key) + ':' + canonicalPromptSourceText(record[key])).join(',')
    + '}'
}

function toolsOf(ctx: unknown): {
  register?: (definition: ToolDefinition) => (() => void) | undefined
  guard?: (guard: (execution: unknown) => string | undefined) => (() => void) | undefined
} | undefined {
  if (!isRecord(ctx)) return undefined
  let tools: unknown
  try {
    tools = ctx['tools']
  } catch {
    tools = undefined
  }
  if (!isRecord(tools)) {
    const reader = (ctx as { get?: (name: string) => unknown }).get
    if (typeof reader !== 'function') return undefined
    try {
      tools = reader.call(ctx, 'tools')
    } catch {
      return undefined
    }
  }
  return isRecord(tools) ? tools as {
    register?: (definition: ToolDefinition) => (() => void) | undefined
    guard?: (guard: (execution: unknown) => string | undefined) => (() => void) | undefined
  } : undefined
}

export function installDispatchLedger(
  ctx: unknown,
  options: DispatchLedgerHostOptions = {},
): () => void {
  const tools = toolsOf(ctx)
  if (tools === undefined) return () => undefined
  const cache = options.cache ?? createDispatchLedgerCache()
  // **统一的 safe resolver**：老宿主的 ctx.get('sessions') 可能抛错。读不到或
  // 抛错一律当成"没有 sessions 服务"——工具、策略与守卫共用同一个它，行为一致。
  const rawSessions = options.sessions
  const sessions = (): DispatchLedgerSessions | undefined => {
    if (rawSessions === undefined) return undefined
    try {
      const resolved = rawSessions()
      return resolved ?? undefined
    } catch {
      return undefined
    }
  }
  const dispatchTools = options.dispatchTools
  const liveRoutes = (session: DispatchLedgerSessionLike) => {
    const options = (session as { readonly options?: { readonly provider?: unknown; readonly model?: unknown } }).options
    const header = typeof (session as { requestHeader?: () => { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined }).requestHeader === 'function'
      ? (session as { requestHeader: () => { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined }).requestHeader()
      : undefined
    const provider = typeof header?.config?.provider === 'string' && header.config.provider.length > 0
      ? header.config.provider
      : (typeof options?.provider === 'string' && options.provider.length > 0 ? options.provider : undefined)
    const model = typeof header?.config?.model === 'string' && header.config.model.length > 0
      ? header.config.model
      : (typeof options?.model === 'string' && options.model.length > 0 ? options.model : undefined)
    const parentRoute = provider !== undefined && model !== undefined ? { provider, model } : undefined
    const pref = liveSubagentModelSelectionPreference(ctx, parentRoute)
    return pref?.enabled === true && pref.allowedModels.length > 0 ? pref.allowedModels : undefined
  }
  const policyFor = options.policyFor
    ?? ((session: DispatchLedgerSessionLike) => policyForSession(session, sessions(), dispatchTools, liveRoutes(session)))

  const tool = createDispatchLedgerTool({
    cache,
    sessions,
    policyFor,
    ...(options.promptRef === undefined ? {} : { promptRef: options.promptRef }),
  })
  const disposeTool = typeof tools.register === 'function'
    ? tools.register(tool)
    : undefined

  const disposeGuard = installDispatchLedgerGuard(ctx, {
    enabled: options.enabled,
    sessions,
    policyFor,
    ...(options.promptRef === undefined ? {} : { promptRef: options.promptRef }),
    ...(dispatchTools === undefined ? {} : { dispatchTools }),
    cache,
  })

  return () => {
    if (typeof disposeTool === 'function') disposeTool()
    if (typeof disposeGuard === 'function') disposeGuard()
  }
}

export { DISPATCH_LEDGER_TOOL }
