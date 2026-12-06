import { createHash } from 'node:crypto'
import * as LlmModule from '@deepseek-ai/dsh-llm'

export function toClaudeToolUseId(value: unknown): string {
  const id = String(value)
  if (/^[a-zA-Z0-9_-]+$/.test(id)) return id
  // Hash the whole foreign id: removing separators alone can collapse distinct
  // invalid ids into one replay id.
  return 'toolu_' + createHash('sha256').update(id).digest('hex').slice(0, 24)
}

export const toToolCallId = (id: string): any => {
  const mod = LlmModule as unknown as Record<string, Function>
  const brander = mod.ToolCallId ?? mod.CallId ?? ((x: string) => x)
  return brander(id)
}
