import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { ADVISOR_OUTPUT_CONTRACT, ADVISOR_SYSTEM_PROMPT, advisorFocusDirective, advisorLanguageDirective } from './prompt.ts'
import type { AdvisorFocus, AdvisorResult, AdvisorRoute, AdvisorTokenUsage } from '../../../shared/advisor-contracts.ts'
import type { AdvisorTranscriptProjection } from './transcript.ts'
import type { ProgressUpdateLanguage } from '../progress-updates/prompt.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { advisor: true }
}

export interface AdvisorLlm {
  stream(options: GenerateOptions<'advisor'>): AsyncIterable<StreamChunk>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{
    contextWindow?: number
    maxTokens?: number
    inputModalities?: readonly string[]
  }>
}

export interface AdvisorAttemptAccounting {
  /** Model streams whose request may already have reached the provider. */
  started: number
  /** Output ceilings for started attempts that never reported usage. */
  missingMaxTokens: number[]
}

/**
 * The advisor's own usage, with absent counters omitted rather than set to
 * `undefined`: an undefined member would overwrite a real cache figure downstream.
 */
function usageOf(usage: TokenUsage | undefined): AdvisorTokenUsage | undefined {
  if (usage === undefined) return undefined
  const counted: AdvisorTokenUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
  if (usage.cacheReadTokens !== undefined) counted.cacheReadTokens = usage.cacheReadTokens
  if (usage.cacheWriteTokens !== undefined) counted.cacheWriteTokens = usage.cacheWriteTokens
  return counted
}

/** Retry spend is part of the same consultation, so every reported counter is additive. */
function addUsage(total: TokenUsage | undefined, next: TokenUsage | undefined): TokenUsage | undefined {
  if (next === undefined) return total
  if (total === undefined) return next
  const cacheReadTokens = total.cacheReadTokens === undefined && next.cacheReadTokens === undefined
    ? undefined
    : (total.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0)
  const cacheWriteTokens = total.cacheWriteTokens === undefined && next.cacheWriteTokens === undefined
    ? undefined
    : (total.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0)
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

function spentTokens(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

function retryBudgetExhausted(usage: TokenUsage | undefined, budget: number | undefined): boolean {
  return budget !== undefined && usage !== undefined && spentTokens(usage) >= budget
}

function retryable(error: unknown): boolean {
  const value = error as { code?: unknown; status?: unknown } | undefined
  return value?.status === 429 || (typeof value?.status === 'number' && value.status >= 500)
    || typeof value?.code === 'string' && /NETWORK|SERVER|RATE|TIMEOUT|UNAVAILABLE/i.test(value.code)
}

function detailOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 300)
}

/**
 * Some models finish an otherwise complete answer with a standalone tool-decision
 * self-check. The main agent must receive advice, not that control note, so strip a
 * terminal parenthesis only when the whole clause is tool-decision vocabulary.
 */
const ADVISOR_PROCESS_NOTE = /[\s*_~]*[（(]\s*(?:(?:no[,，;；]?\s*)?(?:need(?:ed)?|us(?:e|ing)|require(?:d)?)(?:\s+for)?\s+(?:any\s+)?(?:tools?|tool calls?)(?:\s+(?:needed|required))?|(?:no|none)\s+(?:tools?|tool calls?)(?:\s+(?:needed|required))?|(?:无需|不需要|不必)(?:调用|使用)?工具)\s*[.。!]?\s*[)）]\s*(?:\*\*|__)?\s*$/iu

function adviceOf(deltas: readonly string[], blocks: readonly string[]): string {
  return (deltas.length > 0 ? deltas.join('') : blocks.join('\n')).replace(ADVISOR_PROCESS_NOTE, '').trim()
}

export async function requestAdvisor(options: {
  llm: AdvisorLlm
  route: AdvisorRoute
  transcript: AdvisorTranscriptProjection
  maxTokens: number
  retryMaxTokens?: number
  /** Remaining conversation budget; an empty first attempt never retries past it. */
  retryTokenBudget?: number
  timeoutMs: number
  maxRetries: number
  sessionId: GenerateOptions['sessionId']
  question: string
  focus?: AdvisorFocus
  signal: AbortSignal
  language?: ProgressUpdateLanguage
  onAccounting?: (accounting: AdvisorAttemptAccounting) => void
}): Promise<AdvisorResult> {
  const accounting: AdvisorAttemptAccounting = { started: 0, missingMaxTokens: [] }
  const report = () => options.onAccounting?.({ started: accounting.started, missingMaxTokens: [...accounting.missingMaxTokens] })
  if (options.signal.aborted) {
    report()
    return { status: 'cancelled', advice: '', advisor: options.route, detail: 'Advisor consultation was cancelled.' }
  }
  const controller = new AbortController()
  let timedOut = false
  const abort = () => controller.abort(options.signal.reason)
  options.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => { timedOut = true; controller.abort(new Error('Advisor deadline exceeded')) }, options.timeoutMs)
  let totalUsage: TokenUsage | undefined
  let transportFailures = 0
  let emptyRetryUsed = false
  const emptyFailures: string[] = []
  try {
    while (true) {
      const deltas: string[] = []
      const blocks: string[] = []
      let finishKind: string | undefined
      let usage: TokenUsage | undefined
      try {
        const gaps = [
          options.transcript.omittedMessages > 0 ? `${options.transcript.omittedMessages} middle messages were omitted to fit the advisor context window.` : '',
          options.transcript.orphanedToolCalls > 0 ? `${options.transcript.orphanedToolCalls} tool results fell outside that window; their calls carry an explicit placeholder.` : '',
        ].filter(Boolean)
        const system = [ADVISOR_SYSTEM_PROMPT, advisorLanguageDirective(options.language ?? 'auto'), advisorFocusDirective(options.focus), `The main agent requests this review focus:\n${options.question}`, options.transcript.sourceSystem, ...gaps, ADVISOR_OUTPUT_CONTRACT]
          .filter(Boolean).join('\n\n')
        const retryingEmpty = emptyRetryUsed
        const attemptMaxTokens = retryingEmpty ? options.retryMaxTokens ?? options.maxTokens : options.maxTokens
        accounting.started += 1
        accounting.missingMaxTokens.push(attemptMaxTokens)
        let usageReported = false
        const stream = options.llm.stream({
          provider: options.route.provider, model: options.route.model,
          reasoningEffort: (retryingEmpty && options.route.reasoningEffort !== undefined
            ? 'low'
            : options.route.reasoningEffort) as GenerateOptions['reasoningEffort'],
          system, messages: options.transcript.messages, tools: [],
          maxTokens: attemptMaxTokens,
          signal: controller.signal, sessionId: options.sessionId, purpose: 'advisor',
        })
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') deltas.push(chunk.text)
          else if (chunk.type === 'block-end' && chunk.block.type === 'text') blocks.push(chunk.block.text)
          else if (chunk.type === 'usage') usage = chunk.usage
          else if (chunk.type === 'finish') {
            // Usage is trusted only at a terminal finish; a stream cut after a
            // partial counter keeps its conservative reservation.
            if (!usageReported) {
              usageReported = true
              accounting.missingMaxTokens.pop()
            }
            finishKind = chunk.reason.kind
            if (chunk.reason.kind === 'error') throw Object.assign(new Error(chunk.reason.failure.message), chunk.reason.failure)
            if (chunk.reason.kind === 'aborted') throw Object.assign(new Error(chunk.reason.failure.message), chunk.reason.failure)
          }
        }
        if (controller.signal.aborted) {
          totalUsage = addUsage(totalUsage, usage)
          break
        }
        const advice = adviceOf(deltas, blocks)
        totalUsage = addUsage(totalUsage, usage)
        const spent = usageOf(totalUsage)
        if (advice === '') {
          if (!emptyRetryUsed) {
            if (retryBudgetExhausted(totalUsage, options.retryTokenBudget)) {
              return {
                status: 'empty-output', advice, advisor: options.route,
                detail: emptyOutputDetail(emptyFailures, true),
                ...(spent === undefined ? {} : { usage: spent }),
                omittedMessages: options.transcript.omittedMessages,
              }
            }
            emptyRetryUsed = true
            continue
          }
          return {
            status: 'empty-output', advice, advisor: options.route,
            detail: emptyOutputDetail(emptyFailures),
            ...(spent === undefined ? {} : { usage: spent }),
            omittedMessages: options.transcript.omittedMessages,
          }
        }
        return {
          status: finishKind === 'max-tokens' ? 'truncated' : 'ok',
          advice,
          advisor: options.route,
          ...(spent === undefined ? {} : { usage: spent }),
          omittedMessages: options.transcript.omittedMessages,
        }
      } catch (error) {
        totalUsage = addUsage(totalUsage, usage)
        const advice = adviceOf(deltas, blocks)
        const empty = advice === '' && finishKind !== undefined && (usage?.outputTokens ?? 0) > 0
        if (controller.signal.aborted) {
          break
        }
        if (empty && !emptyRetryUsed) {
          const spent = usageOf(totalUsage)
          if (retryBudgetExhausted(totalUsage, options.retryTokenBudget)) {
            return {
              status: 'empty-output', advice: '', advisor: options.route,
              detail: emptyOutputDetail(emptyFailures, true),
              ...(spent === undefined ? {} : { usage: spent }),
              omittedMessages: options.transcript.omittedMessages,
            }
          }
          emptyRetryUsed = true
          emptyFailures.push(detailOf(error))
          continue
        }
        if (empty) {
          emptyFailures.push(detailOf(error))
          const spent = usageOf(totalUsage)
          return {
            status: 'empty-output', advice: '', advisor: options.route,
            detail: emptyOutputDetail(emptyFailures),
            ...(spent === undefined ? {} : { usage: spent }),
            omittedMessages: options.transcript.omittedMessages,
          }
        }
        // The one empty-output retry is the consultation's final billable attempt.
        if (emptyRetryUsed) {
          const spent = usageOf(totalUsage)
          return {
            status: 'unavailable', advice: '', advisor: options.route, detail: detailOf(error),
            ...(spent === undefined ? {} : { usage: spent }),
          }
        }
        if (transportFailures >= options.maxRetries || !retryable(error)) {
          const spent = usageOf(totalUsage)
          return {
            status: 'unavailable', advice: '', advisor: options.route, detail: detailOf(error),
            ...(spent === undefined ? {} : { usage: spent }),
          }
        }
        transportFailures += 1
      }
    }
    const spent = usageOf(totalUsage)
    return {
      status: options.signal.aborted ? 'cancelled' : 'unavailable', advice: '', advisor: options.route,
      detail: options.signal.aborted ? 'Advisor consultation was cancelled.' : timedOut ? 'Advisor consultation exceeded its deadline.' : 'Advisor consultation was cancelled.',
      ...(spent === undefined ? {} : { usage: spent }),
    }
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', abort)
    report()
  }
}

function emptyOutputDetail(failures: readonly string[], retrySkipped = false): string {
  const attempts = failures.length === 0 ? '' : ` Attempt failures: ${failures.join(' | ')}`
  const retry = retrySkipped
    ? 'The retry was skipped because the first attempt exhausted the remaining conversation advisor budget.'
    : 'The advisor returned no visible answer after one retry; its output may have been consumed by reasoning.'
  return `${retry}${attempts} Raise the advisor output limit or choose a model or reasoning effort that leaves room for the answer.`
}
