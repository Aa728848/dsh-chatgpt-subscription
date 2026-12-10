import type { GenerateOptions, Message, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import { qoderReplayStateFor, type QoderStreamState } from './mapper.ts'

/** 官方客户端最多做两次触顶恢复；本线路沿用同一上限，避免无界续写。 */
export const QODER_MAX_OUTPUT_CONTINUATIONS = 2

export const QODER_OUTPUT_CONTINUATION_PROMPT =
  'Continue the previous response from exactly where it stopped. Do not repeat text that was already produced, '
  + 'do not summarize it, and do not mention the interruption. Complete the original task.'

/** 只有纯文本/推理输出触顶时才续写；工具调用必须完整交给宿主执行。 */
export function canContinueQoderOutput(state: QoderStreamState, continuations: number): boolean {
  return continuations < QODER_MAX_OUTPUT_CONTINUATIONS
    && !state.hasToolCall
    && (state.finishReason === 'length' || state.finishReason === 'max_tokens')
}

/** 把本段已生成的可见文本与一条内部续写指令追加到下一段请求。 */
export function qoderContinuationOptions(options: GenerateOptions, state: QoderStreamState): GenerateOptions {
  let partialText = ''
  for (const block of state.blocks) {
    if (block.type === 'text' && typeof block.text === 'string') partialText += block.text
  }
  const messages: Message[] = [...options.messages]
  if (partialText !== '') {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: partialText }] })
  }
  messages.push({
    role: 'user',
    content: [{ type: 'text', text: QODER_OUTPUT_CONTINUATION_PROMPT }],
  })
  return { ...options, messages }
}

/** 后续片段的块索引接在前一段之后，保证宿主看到的是一条连续响应。 */
export function offsetQoderStreamChunk(chunk: StreamChunk, offset: number): StreamChunk {
  if (offset === 0 || !('index' in chunk)) return chunk
  const index = (chunk as { index?: unknown }).index
  if (typeof index !== 'number') return chunk
  return { ...chunk, index: index + offset } as StreamChunk
}

export interface QoderUsageTotals {
  sawUsage: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

export function createQoderUsageTotals(): QoderUsageTotals {
  return {
    sawUsage: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  }
}

export function addQoderUsage(totals: QoderUsageTotals, usage: TokenUsage): void {
  totals.sawUsage = true
  totals.inputTokens += usage.inputTokens
  totals.outputTokens += usage.outputTokens
  totals.cacheReadTokens += usage.cacheReadTokens ?? 0
  totals.cacheWriteTokens += usage.cacheWriteTokens ?? 0
  totals.reasoningTokens += usage.reasoningTokens ?? 0
}

/** 多个上游片段只向宿主报一次汇总用量；零值的可选桶继续省略。 */
export function qoderUsageChunk(totals: QoderUsageTotals): StreamChunk | undefined {
  if (!totals.sawUsage) return undefined
  return {
    type: 'usage',
    usage: {
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      ...(totals.cacheReadTokens > 0 ? { cacheReadTokens: totals.cacheReadTokens } : {}),
      ...(totals.cacheWriteTokens > 0 ? { cacheWriteTokens: totals.cacheWriteTokens } : {}),
      ...(totals.reasoningTokens > 0 ? { reasoningTokens: totals.reasoningTokens } : {}),
    },
  }
}

/** 终止帧的回放标记覆盖所有片段，避免前一段推理在下一回合失去来源标记。 */
export function qoderFinishWithReplay(
  finish: StreamChunk,
  states: readonly QoderStreamState[],
  modelKey: string,
): StreamChunk {
  if (finish.type !== 'finish') return finish
  const replayState = qoderReplayStateFor(states.flatMap((state) => state.blocks), modelKey)
  const next = { ...finish } as StreamChunk & { replayState?: unknown }
  if (replayState === undefined) delete next.replayState
  else next.replayState = replayState
  return next
}
