import { isRecord } from '../../common/json-utils.ts'
import { shortHash } from './ids.ts'
import { ReverseError, type ReverseCriterion, type ReverseGoal, type ReverseProof } from './types.ts'

export interface GoalTemplateInput {
  readonly goal: string
  readonly acceptance?: string
  readonly engagement?: 'reverse' | 'jeopardy'
  readonly flagFormat?: string
  readonly criteria?: readonly { readonly id?: string, readonly text?: string, readonly required?: boolean, readonly proof?: ReverseProof }[]
}

function criterionId(text: string, index: number): string {
  return `criterion:${shortHash(`${index}:${text}`)}`
}

function normalizeCriteria(input: GoalTemplateInput, fallback: string, requireRequired = true, fallbackWhenEmpty = true): ReverseCriterion[] {
  const criteria: ReverseCriterion[] = []
  const seen = new Set<string>()
  for (const [index, raw] of (input.criteria ?? []).entries()) {
    if (!isRecord(raw)) throw new ReverseError('INVALID_INPUT', `criteria[${index}] must be an object`)
    const text = typeof raw.text === 'string' ? raw.text.trim() : ''
    if (text.length === 0) throw new ReverseError('INVALID_INPUT', `criteria[${index}].text must not be empty`)
    const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : criterionId(text, index)
    if (seen.has(id)) throw new ReverseError('INVALID_INPUT', `duplicate criterion id ${id}`)
    seen.add(id)
    const proof = raw.proof
    if (proof !== undefined && proof !== 'independent' && proof !== 'cross-engine' && proof !== 'behavioral') {
      throw new ReverseError('INVALID_INPUT', `criteria[${index}].proof must be independent, cross-engine or behavioral`)
    }
    criteria.push({ id, text, required: raw.required !== false, ...(proof === undefined ? {} : { proof }) })
  }
  if (criteria.length === 0 && fallbackWhenEmpty) criteria.push({ id: criterionId(fallback, 0), text: fallback, required: true })
  if (requireRequired && !criteria.some(criterion => criterion.required)) throw new ReverseError('CRITERIA_REQUIRED', 'at least one acceptance criterion must be required')
  return criteria
}

export function goalFromTemplate(input: GoalTemplateInput): ReverseGoal {
  const engagement = input.engagement ?? 'reverse'
  if (engagement === 'jeopardy') {
    const flagFormat = input.flagFormat?.trim() || 'flag{...}'
    const acceptance = input.acceptance?.trim() || `Submit a flag matching ${flagFormat}; reproduce the derivation from the original artifact and independently verify it.`
    const criteria = normalizeCriteria(input, acceptance, false, false).filter(criterion => criterion.id !== 'flag')
    criteria.push({ id: 'flag', text: `Submit a flag matching ${flagFormat} and independently reproduce its derivation.`, required: true })
    return { text: input.goal, acceptance, engagement, flagFormat, criteria }
  }
  const acceptance = input.acceptance?.trim() || input.goal.trim()
  return { text: input.goal, acceptance, engagement, criteria: normalizeCriteria(input, acceptance) }
}

/** Add the structured acceptance contract to a legacy persisted Goal. */
export function withGoalCriteria(goal: Omit<ReverseGoal, 'criteria'> & { readonly criteria?: readonly ReverseCriterion[] }): ReverseGoal {
  const rawAcceptance = typeof goal.acceptance === 'string' ? goal.acceptance.trim() : ''
  const rawText = typeof goal.text === 'string' ? goal.text.trim() : ''
  const acceptance = rawAcceptance || rawText
  const text = typeof goal.text === 'string' ? goal.text : rawAcceptance
  const legacy = goal.criteria === undefined || goal.criteria.length === 0
  const criteria = !legacy
    ? goal.criteria!
    : goal.engagement === 'jeopardy'
      ? [{ id: 'flag', text: acceptance, required: true }]
      : [{ id: criterionId(acceptance, 0), text: acceptance, required: true }]
  return { ...goal, text, acceptance, criteria, ...(legacy ? { legacy: true } : {}) }
}
