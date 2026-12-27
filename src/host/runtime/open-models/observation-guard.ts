/**
 * 已登记模型画像共享的入库前观测头、只读空转检测、真实 ESC ANSI 清洗与非受控线路
 * 失控提醒。四项能力都经模型画像严格门控，其它模型零改动。
 */
import { allowsModelGuidance, type ModelScaffoldingOptions } from '../scaffolding-policy.ts'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { cacheWarmupNavigationIntentOf } from '../cache-warmup/retrieval-intent.ts'
import { CONTROLLED_PROVIDERS, CONTROLLED_ROUTE_PROVIDERS } from '../../common/model-request-control.ts'
import {
  READ_ONLY_INSPECTION_TOOLS,
  createReadOnlySpinTracker,
  createToolRunawayGuard,
  observationFromToolExecution,
  renderReadOnlySpinReminder,
  type ReadOnlySpinTracker,
  type ToolRunawayGuard,
  type ToolRunawayReminder,
} from '../../common/tool-runaway.ts'
import {
  OBSERVATION_TAG_MIN_CHARS,
  appendAdditionalContext,
  applyObservationHeader,
} from '../deepseek-v41-flash/observation-tagger.ts'
import {
  asRuntimeEventHost,
  disposeRuntimeSubscriptions,
  isRuntimeHookEnabled,
  subscribeRuntimeEvent,
  type RuntimeEventHost,
} from '../event-host.ts'
import { rememberToolEvidence } from '../deepseek-v41-flash/progress-governor.ts'
import { defaultEstimateContextTokens } from '../deepseek-v41-flash/state-anchor.ts'
import { isRealUserMessage } from '../deepseek-v41-flash/goal-intake.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'
import { matchOpenModelProfile, matchOpenModelScope } from './profiles.ts'

export const OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND = 'open-model-guard-notice'

/** 高上下文下收紧 Kimi 只读空转阈值的估算 token 线。 */
export const READ_ONLY_SPIN_HIGH_CONTEXT_TOKENS = 200_000

/** 匹配真实 ESC 引导的 ANSI CSI SGR 序列，不误伤普通文本 `[0m`。 */
const ESC_ANSI_CSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const CONTROLLED_PROVIDER_SET: ReadonlySet<string> = new Set([
  ...CONTROLLED_PROVIDERS,
  ...CONTROLLED_ROUTE_PROVIDERS,
])

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'open-model-guard-notice': { kind: 'open-model-guard-notice' } & { form?: 'notice'; summary?: string }
  }
}

interface StreamChunkLike {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

interface StreamOptionsLike {
  readonly provider?: string
  readonly model?: string
  readonly sessionId?: string
  readonly purpose?: string
}

export interface OpenModelObservationGuardOptions extends ModelScaffoldingOptions {
  readonly enabled?: () => boolean
  readonly runawayEnabled?: () => boolean
  readonly minChars?: number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
}

export function stripEscAnsiSequences(text: string): string {
  if (!text.includes('\u001b')) return text
  return text.replace(ESC_ANSI_CSI_PATTERN, '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function createGuardNotice(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND,
      form: 'notice',
      summary,
    },
  })
}

function resolveStreamProvider(ctx: RuntimeEventHost | undefined, request: StreamOptionsLike): string | undefined {
  if (typeof request.provider === 'string' && request.provider.length > 0) return request.provider
  if (ctx === undefined || request.sessionId === undefined) return undefined
  try {
    const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (isRecord(registry) && typeof registry['get'] === 'function') {
      const agent = (registry['get'] as (id: unknown) => unknown)(request.sessionId)
      const provider = readScopeRoute(agent).provider
      if (provider !== undefined) return provider
    }
  } catch {
  }
  try {
    const agent = ctx.agents?.get?.(request.sessionId)
    return readScopeRoute(agent).provider
  } catch {
    return undefined
  }
}

interface SpinSessionState {
  readonly routeKey: string
  readonly evidence: Map<string, true>
  readonly tracker: ReadOnlySpinTracker
  remindedThisTurn: boolean
}

/** 安装观察头、画像门控的只读空转检测、ANSI 清洗与非受控线路失控提醒。 */
export function installOpenModelObservationGuard(
  ctx: unknown,
  options: OpenModelObservationGuardOptions = {},
): () => void {
  const host = asRuntimeEventHost(ctx)
  const minChars = Math.max(1, options.minChars ?? OBSERVATION_TAG_MIN_CHARS)
  const estimateTokens = options.estimateContextTokens ?? defaultEstimateContextTokens

  const spinStates = new Map<string, SpinSessionState>()
  const runawayGuards = new Map<string, ToolRunawayGuard>()
  let disposed = false

  const spinStateFor = (sessionKey: string, routeKey: string): SpinSessionState => {
    let state = spinStates.get(sessionKey)
    if (state === undefined || state.routeKey !== routeKey) {
      state = { routeKey, evidence: new Map(), tracker: createReadOnlySpinTracker(), remindedThisTurn: false }
      spinStates.set(sessionKey, state)
    }
    return state
  }

  const runawayGuardFor = (sessionKey: string): ToolRunawayGuard => {
    let guard = runawayGuards.get(sessionKey)
    if (guard === undefined) {
      guard = createToolRunawayGuard({ remindOnAbabCycle: true })
      runawayGuards.set(sessionKey, guard)
    }
    return guard
  }

  const onPostExecute = async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    if (disposed || !isRuntimeHookEnabled(options.enabled)) return decision
    if (decision.kind !== 'accept') return decision
    if ((exec as { parent?: unknown })?.parent !== undefined) return decision

    const matched = matchOpenModelScope(exec.agent)
    if (matched === undefined) return decision
    const { route, profile } = matched

    let nextDecision: PostToolDecision = profile.observationHeader
      ? applyObservationHeader(decision, exec, result, minChars)
      : decision

    const sessionKey = route.sessionId ?? (isRecord(exec.agent) && typeof exec.agent['id'] === 'string' ? exec.agent['id'] : undefined)

    if (
      profile.readOnlySpinGuard
      && isRuntimeHookEnabled(options.runawayEnabled)
      && allowsModelGuidance(options, exec.agent, route)
      && sessionKey !== undefined
    ) {
      const spin = spinStateFor(sessionKey, JSON.stringify([route.provider, route.model]))
      if (!spin.remindedThisTurn && !result.isError && READ_ONLY_INSPECTION_TOOLS.has(exec.name)
        && rememberToolEvidence(spin.evidence, exec.name, exec.arguments, result)) {
        spin.tracker.reset()
      }
      const streak = spin.tracker.observe(exec.name)
      if (streak === 0) spin.evidence.clear()
      if (streak > 0 && !spin.remindedThisTurn) {
        const approxTokens = estimateTokens(exec.agent, 0)
        const baseThreshold = profile.readOnlySpinThreshold ?? 8
        const highCtxThreshold = profile.readOnlySpinHighContextThreshold ?? 6
        const activeThreshold = approxTokens >= READ_ONLY_SPIN_HIGH_CONTEXT_TOKENS
          ? Math.min(baseThreshold, highCtxThreshold)
          : baseThreshold
        if (streak >= activeThreshold && !cacheWarmupNavigationIntentOf(exec.agent)) {
          spin.remindedThisTurn = true
          nextDecision = appendAdditionalContext(
            nextDecision,
            createGuardNotice(
              renderReadOnlySpinReminder(streak),
              `${profile.label} read-only spin reminder (x${streak})`,
            ),
          )
        }
      }
    }

    if (
      profile.unmanagedRunawayGuard
      && isRuntimeHookEnabled(options.runawayEnabled)
      && sessionKey !== undefined
      && (route.provider === undefined || !CONTROLLED_PROVIDER_SET.has(route.provider))
    ) {
      const guard = runawayGuardFor(sessionKey)
      const observation = observationFromToolExecution(exec.name, exec.arguments, result)
      const reminder: ToolRunawayReminder | undefined = guard.observe(observation)
      if (reminder !== undefined) {
        nextDecision = appendAdditionalContext(
          nextDecision,
          createGuardNotice(reminder.text, `${profile.label} runaway reminder`),
        )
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
    const sessionKey = route.sessionId
    if (sessionKey === undefined) return decision
    const activeSpin = spinStates.get(sessionKey)
    if (!activeSpin && !runawayGuards.has(sessionKey)) return decision
    if (activeSpin && (!isRuntimeHookEnabled(options.enabled) || !isRuntimeHookEnabled(options.runawayEnabled)
      || !allowsModelGuidance(options, payload?.agent, route)
      || activeSpin.routeKey !== JSON.stringify([route.provider, route.model]))) spinStates.delete(sessionKey)
    const messages = Array.isArray(payload?.messages) ? payload.messages : []
    // 用白名单而非只排除 `form === 'notice'`，避免 `todo-reminder` / `runtime-context`
    // 这类 snapshot 误重置空转与失控计数器。
    if (messages.some(isRealUserMessage)) {
      const spin = spinStates.get(sessionKey)
      if (spin !== undefined) {
        spin.tracker.reset()
        spin.evidence.clear()
        spin.remindedThisTurn = false
      }
      runawayGuards.get(sessionKey)?.reset()
    }
    return decision
  }

  // 仅对声明 `sanitizeEscAnsi` 的模型（Kimi K3/K3.1）无损清洗流式文本。
  const onStream = (
    request: StreamOptionsLike,
    next: () => AsyncIterable<StreamChunkLike>,
  ): AsyncIterable<StreamChunkLike> => {
    const stream = next()
    if (disposed || !isRuntimeHookEnabled(options.enabled)) return stream
    const provider = resolveStreamProvider(host, request)
    const profile = matchOpenModelProfile(request?.model, provider)
    if (profile === undefined || !profile.sanitizeEscAnsi) return stream

    async function* sanitized(): AsyncIterable<StreamChunkLike> {
      for await (const chunk of stream) {
        if (chunk !== null && typeof chunk === 'object') {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.includes('\u001b')) {
            yield { ...chunk, text: stripEscAnsiSequences(chunk.text) }
            continue
          }
          if (
            chunk.type === 'block-end'
            && isRecord(chunk['block'])
            && chunk['block']['type'] === 'text'
            && typeof chunk['block']['text'] === 'string'
            && (chunk['block']['text'] as string).includes('\u001b')
          ) {
            yield {
              ...chunk,
              block: { ...chunk['block'], text: stripEscAnsiSequences(chunk['block']['text'] as string) },
            }
            continue
          }
        }
        yield chunk
      }
    }
    return sanitized()
  }

  const onDisposed = (payload: { readonly agent?: unknown } | undefined): void => {
    const key = readScopeRoute(payload?.agent).sessionId
    if (key !== undefined) {
      spinStates.delete(key)
      runawayGuards.delete(key)
    }
  }

  const offs = [
    subscribeRuntimeEvent(host, 'tools/post-execute', onPostExecute as never),
    subscribeRuntimeEvent(host, 'agent/pre-step', onPreStep as never),
    subscribeRuntimeEvent(host, 'llm/stream', onStream as never),
    subscribeRuntimeEvent(host, 'agent/disposed', onDisposed as never),
  ]

  return () => {
    if (disposed) return
    disposed = true
    disposeRuntimeSubscriptions(offs)
    spinStates.clear()
    runawayGuards.clear()
  }
}
