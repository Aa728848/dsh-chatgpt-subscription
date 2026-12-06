/**
 * V4.1 Flash 入库前的单行自描述观测头，以及官方线路的工具失控提醒。观测头让后续
 * 检索不必只靠静态编码猜测大块工具结果的内容；只处理根级长文本，不改脚本内子调用。
 */
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  createToolRunawayGuard,
  observationFromToolExecution,
  type ToolRunawayGuard,
  type ToolRunawayReminder,
} from '../../common/tool-runaway.ts'
import { DEEPSEEK_OFFICIAL_PROVIDERS, isDeepSeekV41Flash, readScopeRoute } from './match.ts'
import { isRealUserMessage } from './goal-intake.ts'

export const OBSERVATION_HEADER_PREFIX = '[OBS | '

/** 触发观测头的最小文本长度；小结果直接可见，不必占空间。 */
export const OBSERVATION_TAG_MIN_CHARS = 1200

/** 允许加观测头的根级高噪声/长文工具集合。 */
export const OBSERVATION_TAG_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'glob',
  'bash',
  'win_bash',
  'pwsh',
  'run_code',
  'code_run',
  'web_fetch',
  'web_search',
  'job_output',
  'cache_warmup_result',
])

export const DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND = 'deepseek-v41-flash-runaway'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 仅官方第一方 DeepSeek 线路需要补充工具失控提醒。 */
    'deepseek-v41-flash-runaway': { kind: 'deepseek-v41-flash-runaway' } & { form?: 'notice'; summary?: string }
  }
}

interface EventHostLike {
  on?(name: string, listener: (...args: never[]) => unknown, options?: unknown): unknown
  off?(name: string, listener: (...args: never[]) => unknown): unknown
}

export interface ObservationTaggerOptions {
  readonly enabled?: () => boolean
  readonly runawayEnabled?: () => boolean
  readonly minChars?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isEnabled(read: (() => boolean) | undefined): boolean {
  if (read === undefined) return true
  try {
    return read() !== false
  } catch {
    return false
  }
}

function compactSingleLine(value: string, maxChars: number): string {
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return cleaned.slice(0, maxChars - 3).trimEnd() + '...'
}

export function summarizeToolTarget(toolName: string, args: unknown): string | undefined {
  if (!isRecord(args)) return undefined
  for (const key of ['path', 'file_path', 'filePath', 'url', 'query', 'pattern', 'description', 'command', 'refId']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      const normalized = key.toLowerCase().includes('path') ? value.replace(/\\/g, '/') : value
      const limit = key === 'command' || key === 'description' ? 60 : 80
      return compactSingleLine(normalized, limit)
    }
  }
  if (toolName === 'read' && typeof args['offset'] === 'number') {
    return `offset=${args['offset']}`
  }
  return undefined
}

export function buildObservationHeader(toolName: string, args: unknown, isError: boolean): string {
  const target = summarizeToolTarget(toolName, args)
  const parts = [`tool=${toolName}`]
  if (target !== undefined) parts.push(`target=${target}`)
  parts.push(`status=${isError ? 'error' : 'ok'}`)
  return `${OBSERVATION_HEADER_PREFIX}${parts.join(' | ')}]`
}

function totalTextChars(blocks: readonly ContentBlock[]): number {
  let sum = 0
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') sum += block.text.length
  }
  return sum
}

function prependHeaderToBlocks(blocks: readonly ContentBlock[], header: string): ContentBlock[] | undefined {
  const firstTextIdx = blocks.findIndex(block => block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
  if (firstTextIdx < 0) return undefined
  const first = blocks[firstTextIdx] as { type: 'text'; text: string }
  if (first.text.startsWith(OBSERVATION_HEADER_PREFIX)) return undefined
  const next = [...blocks]
  next[firstTextIdx] = { ...first, text: `${header}\n${first.text}` }
  return next
}

function createRunawayReminderMessage(reminder: ToolRunawayReminder): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: reminder.text }],
    source: {
      kind: DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND,
      form: 'notice',
      summary: 'DeepSeek V4.1 Flash runaway reminder',
    },
  })
}

function subscribe(
  host: EventHostLike | undefined,
  event: string,
  listener: (...args: never[]) => unknown,
): (() => void) | undefined {
  if (typeof host?.on !== 'function') return undefined
  const attempts: readonly unknown[] = [{ global: true }, undefined]
  for (const options of attempts) {
    try {
      const handle = options === undefined
        ? host.on(event, listener)
        : host.on(event, listener, options)
      if (typeof handle === 'function') return handle as () => void
      if (handle !== null && typeof handle === 'object' && typeof (handle as { dispose?: unknown }).dispose === 'function') {
        return () => { (handle as { dispose(): void }).dispose() }
      }
      return () => {
        try {
          host.off?.(event, listener)
        } catch {
        }
      }
    } catch {
      continue
    }
  }
  return undefined
}

/** 安装仅对 V4.1 Flash 生效的观测头与官方线路失控提醒。 */
export function installDeepSeekV41FlashObservationTagger(
  ctx: unknown,
  options: ObservationTaggerOptions = {},
): () => void {
  const host = typeof ctx === 'object' && ctx !== null ? (ctx as EventHostLike) : undefined
  const minChars = Math.max(1, options.minChars ?? OBSERVATION_TAG_MIN_CHARS)
  const runawayGuards = new Map<string, ToolRunawayGuard>()
  let disposed = false

  const guardFor = (sessionId: string): ToolRunawayGuard => {
    let guard = runawayGuards.get(sessionId)
    if (guard === undefined) {
      guard = createToolRunawayGuard()
      runawayGuards.set(sessionId, guard)
    }
    return guard
  }

  const onPostExecute = async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    if (disposed || !isEnabled(options.enabled)) return decision
    if (decision.kind !== 'accept') return decision

    // 嵌套在 PTC / Code Mode 脚本里的子调用不改写，保证脚本拿到原始结构化值。
    if ((exec as { parent?: unknown })?.parent !== undefined) return decision

    const route = readScopeRoute(exec.agent)
    if (!isDeepSeekV41Flash(route.model, route.provider)) return decision

    let nextDecision: PostToolDecision = decision

    if (
      OBSERVATION_TAG_TOOLS.has(exec.name)
      && (decision as { value?: unknown }).value === undefined
    ) {
      const blocks = decision.content ?? result.content
      if (Array.isArray(blocks) && blocks.length > 0 && totalTextChars(blocks) >= minChars) {
        const header = buildObservationHeader(exec.name, exec.arguments, result.isError === true)
        const tagged = prependHeaderToBlocks(blocks, header)
        if (tagged !== undefined) {
          nextDecision = {
            kind: 'accept',
            content: tagged,
            ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
          }
        }
      }
    }

    if (
      isEnabled(options.runawayEnabled)
      && route.provider !== undefined
      && DEEPSEEK_OFFICIAL_PROVIDERS.has(route.provider.trim().toLowerCase())
      && route.sessionId !== undefined
    ) {
      const guard = guardFor(route.sessionId)
      const observation = observationFromToolExecution(exec.name, exec.arguments, result)
      const reminder = guard.observe(observation)
      if (reminder !== undefined) {
        const notice = createRunawayReminderMessage(reminder)
        const additionalContexts = nextDecision.additionalContexts === undefined
          ? [notice]
          : [...nextDecision.additionalContexts, notice]
        nextDecision = {
          ...nextDecision,
          additionalContexts,
        } as PostToolDecision
      }
    }

    return nextDecision
  }

  const onPreStep = async (
    payload: { readonly agent?: unknown; readonly messages?: readonly unknown[]; readonly modelSelection?: unknown },
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (disposed) return decision
    const route = readScopeRoute(payload?.agent, payload?.modelSelection)
    if (
      route.sessionId !== undefined
      && route.provider !== undefined
      && DEEPSEEK_OFFICIAL_PROVIDERS.has(route.provider.trim().toLowerCase())
      && isDeepSeekV41Flash(route.model, route.provider)
    ) {
      const messages = Array.isArray(payload?.messages) ? payload.messages : []
      // 用白名单而非只排除 `form === 'notice'`，避免 `todo-reminder` / `runtime-context`
      // 这类 snapshot 误重置计数器。
      if (messages.some(isRealUserMessage)) {
        runawayGuards.get(route.sessionId)?.reset()
      }
    }
    return decision
  }

  const onDisposed = (payload: { readonly agent?: unknown } | undefined): void => {
    const route = readScopeRoute(payload?.agent)
    if (route.sessionId !== undefined) runawayGuards.delete(route.sessionId)
  }

  const offPost = subscribe(host, 'tools/post-execute', onPostExecute as never)
  const offPreStep = subscribe(host, 'agent/pre-step', onPreStep as never)
  const offDisposed = subscribe(host, 'agent/disposed', onDisposed as never)

  return () => {
    if (disposed) return
    disposed = true
    for (const off of [offPost, offPreStep, offDisposed]) {
      try {
        off?.()
      } catch {
      }
    }
    runawayGuards.clear()
  }
}
