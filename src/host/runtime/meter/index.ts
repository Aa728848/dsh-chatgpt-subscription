/**
 * Prefix-cache-safe trailing runtime meter hook.
 * Never mutates `systemPrompt` or tool declarations; appends at most one single-line
 * objective notice per step on `agent/pre-step` when a quantitative threshold triggers.
 */
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { RuntimeMeterMode, RuntimeMeterSnapshot } from '../../../shared/runtime-meter.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  asRuntimeEventHost,
  disposeRuntimeSubscriptions,
  subscribeRuntimeEvent,
} from '../event-host.ts'
import { DEEPSEEK_V41_FLASH_ANCHOR_PREFIX } from '../deepseek-v41-flash/state-anchor.ts'
import { OPEN_MODEL_ANCHOR_PREFIX } from '../open-models/state-anchor.ts'
import {
  RuntimeMeterCollector,
  evaluateMeterEmission,
  readAgentSessionId,
  type RuntimeMeterCollectorOptions,
} from './collector.ts'
import {
  RUNTIME_METER_PREFIX,
  RUNTIME_METER_SOURCE_KIND,
  formatRuntimeMeterLine,
} from './formatter.ts'

export {
  METER_CACHE_DROP_THRESHOLD,
  METER_LARGE_TOOL_OUTPUT_CHARS,
  METER_MAX_TRACKED_SESSIONS,
  METER_PERIODIC_MIN_CONTEXT_TOKENS,
  METER_PERIODIC_STEP_INTERVAL,
  METER_WATERMARK_STEP_PERCENT,
  RuntimeMeterCollector,
  defaultResolveContextWindow,
  defaultResolveReservedOutputTokens,
  evaluateMeterEmission,
  readAgentSessionId,
  type MeterEmissionCheck,
  type MeterSessionState,
  type RuntimeMeterCollectorOptions,
} from './collector.ts'
export {
  readDshContextPressure,
  type DshContextPressureSample,
} from '../context-pressure.ts'
export {
  RUNTIME_METER_PREFIX,
  RUNTIME_METER_SOURCE_KIND,
  formatCompactElapsed,
  formatCompactTokenCount,
  formatRuntimeMeterLine,
} from './formatter.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'runtime-meter': { kind: 'runtime-meter' } & { form?: 'notice'; summary?: string }
  }
}

export interface RuntimeMeterOptions extends RuntimeMeterCollectorOptions {
  readonly mode: () => RuntimeMeterMode
  readonly collector?: RuntimeMeterCollector
}

export interface RuntimeMeterHandle {
  readonly collector: RuntimeMeterCollector
  dispose(): void
}

function createMeterMessage(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: RUNTIME_METER_SOURCE_KIND,
      form: 'notice',
      summary: text,
    },
  })
}

function contentChars(content: unknown): number {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      total += block['text'].length
    }
  }
  return total
}

/**
 * Counts only text the host will actually hand to the model for a root tool call.
 * Inner PTC dispatches are ignored by the caller; projected previews replace raw results here.
 */
export function visibleToolResultChars(
  result: Readonly<ToolExecutionResult> | undefined,
  decision: unknown,
): number {
  if (isRecord(decision)) {
    if (decision['kind'] === 'block') return contentChars(decision['feedback'])
    if (decision['kind'] === 'accept') {
      if (Array.isArray(decision['content'])) return contentChars(decision['content'])
      // A value replacement is re-rendered inside the host after this middleware returns.
      // Do not fall back to the raw result when its final projection is unknowable here.
      if (Object.hasOwn(decision, 'value')) return 0
    }
  }
  return result === undefined ? 0 : contentChars((result as { content?: unknown }).content)
}

function messageStartsWithAnyPrefix(message: unknown, prefixes: readonly string[]): boolean {
  if (!isRecord(message)) return false
  const content = message['content']
  if (typeof content === 'string') {
    return prefixes.some(prefix => content.startsWith(prefix))
  }
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      if (prefixes.some(prefix => (block['text'] as string).startsWith(prefix))) return true
    }
  }
  return false
}

const MERGE_DEDUP_PREFIXES: readonly string[] = Object.freeze([
  RUNTIME_METER_PREFIX,
  DEEPSEEK_V41_FLASH_ANCHOR_PREFIX,
  OPEN_MODEL_ANCHOR_PREFIX,
])

function readPreStepMessages(decision: unknown): unknown[] {
  if (!isRecord(decision) || !Array.isArray(decision['messages'])) return []
  return decision['messages']
}

export function installRuntimeMeter(
  ctx: unknown,
  options: RuntimeMeterOptions,
): RuntimeMeterHandle {
  const host = asRuntimeEventHost(ctx)
  const collector = options.collector ?? new RuntimeMeterCollector(options)
  let disposed = false

  const readMode = (): RuntimeMeterMode => {
    try {
      const value = options.mode()
      return value === 'always' || value === 'off' || value === 'auto' ? value : 'auto'
    } catch {
      return 'off'
    }
  }

  const offSessionEvent = subscribeRuntimeEvent(host, 'session/event', (
    session: unknown,
    event: unknown,
  ) => {
    if (disposed || !isRecord(event)) return
    const type = event['type']
    if (type !== 'turn/start' && type !== 'compaction/end') return
    const sessionId = isRecord(session)
      ? (isRecord(session['header']) && typeof session['header']['id'] === 'string'
        ? session['header']['id']
        : (typeof session['id'] === 'string' ? session['id'] : undefined))
      : undefined
    if (sessionId === undefined || sessionId.trim() === '') return
    if (type === 'turn/start') collector.onTurnStart(sessionId)
    else if (type === 'compaction/end') collector.onCompactionEnd(sessionId)
  })

  const offPostTool = subscribeRuntimeEvent(host, 'tools/post-execute', async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    if (disposed || readMode() === 'off') return decision
    const agent = (exec as { agent?: unknown }).agent
    const sessionId = readAgentSessionId(agent)
    // Nested PTC calls are consumed by the program, not appended as model-visible results.
    const isNestedProgramCall = (exec as { parent?: unknown }).parent !== undefined
    if (sessionId !== undefined && !isNestedProgramCall) {
      collector.onToolResult(sessionId, visibleToolResultChars(result, decision))
    }
    return decision
  })

  const offPreStep = subscribeRuntimeEvent(host, 'agent/pre-step', async (
    payload: unknown,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (disposed) return decision
    const mode = readMode()
    if (mode === 'off') return decision
    if (!isRecord(payload)) return decision
    if (isRecord(payload['signal']) && payload['signal']['aborted'] === true) return decision
    if (isRecord(decision) && decision['kind'] !== undefined && decision['kind'] !== 'continue' && decision['kind'] !== 'enter') {
      return decision
    }

    // An empty admission can tell the host to skip a step. A notice must never wake it.
    if (isRecord(decision) && decision.kind === 'enter' && readPreStepMessages(decision).length === 0
      && (payload.step === 1 || (Array.isArray(payload.messages) && payload.messages.length > 0))) return decision

    const sampled = collector.sampleForPreStep(payload['agent'])
    if (sampled === undefined) return decision
    const { state, snapshot } = sampled
    const check = evaluateMeterEmission(state, snapshot, mode)
    if (!check.emit) return decision

    const existingMessages = readPreStepMessages(decision)
    // Skip appending a second trailing notice if an anchor or meter is already attached this step.
    if (existingMessages.some(msg => messageStartsWithAnyPrefix(msg, MERGE_DEDUP_PREFIXES))) {
      collector.markEmitted(state, snapshot)
      return decision
    }

    const line = formatRuntimeMeterLine(snapshot)
    collector.markEmitted(state, snapshot)
    const notice = createMeterMessage(line)
    if (isRecord(decision)) {
      return {
        ...decision,
        kind: decision['kind'] ?? 'continue',
        messages: [...existingMessages, notice],
      }
    }
    return {
      kind: 'continue',
      messages: [notice],
    }
  })

  return {
    collector,
    dispose(): void {
      if (disposed) return
      disposed = true
      disposeRuntimeSubscriptions([offSessionEvent, offPostTool, offPreStep])
      if (options.collector === undefined) collector.clear()
    },
  }
}

export type { RuntimeMeterSnapshot }
