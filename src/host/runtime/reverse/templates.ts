/** Goal templates for supported engagements. @module */
import type { ReverseGoal } from './types.ts'

export interface GoalTemplateInput {
  readonly goal: string
  readonly acceptance?: string
  readonly engagement?: 'reverse' | 'jeopardy'
  readonly flagFormat?: string
}

export function goalFromTemplate(input: GoalTemplateInput): ReverseGoal {
  const engagement = input.engagement ?? 'reverse'
  if (engagement === 'jeopardy') {
    const flagFormat = input.flagFormat?.trim() || 'flag{...}'
    return {
      text: input.goal,
      acceptance: input.acceptance?.trim() || `Submit a flag matching ${flagFormat}; reproduce the derivation from the original artifact and independently verify it.`,
      engagement,
      flagFormat,
    }
  }
  return { text: input.goal, acceptance: input.acceptance ?? '', engagement }
}
