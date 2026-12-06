/** Goal acceptance coverage derived only from verified Findings. @module */
import { ReverseError, type ReverseAcceptanceCoverage, type ReverseNode, type ReverseState } from './types.ts'

function criteriaIds(node: ReverseNode): readonly string[] {
  const value = node.attrs.criteriaIds
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/**
 * Compute criterion coverage. When `findingIds` is supplied, only those verified
 * Findings may satisfy the Goal, so a finish intent cannot cite unrelated work.
 */
export function acceptanceCoverage(state: ReverseState, findingIds?: readonly string[]): ReverseAcceptanceCoverage[] {
  const allowed = findingIds === undefined ? undefined : new Set(findingIds)
  const verified = Object.values(state.nodes).filter((node) => {
    if (node.kind !== 'Finding' || node.status !== 'verified') return false
    return allowed === undefined || allowed.has(node.id)
  })
  return (state.goal?.criteria ?? []).map((criterion) => {
    const verifiedFindingIds = verified
      .filter(node => criteriaIds(node).includes(criterion.id))
      .map(node => node.id)
    return { criterion, verifiedFindingIds, covered: verifiedFindingIds.length > 0 }
  })
}

/** Required criteria that still lack a verified Finding. */
export function missingRequiredCriteria(state: ReverseState, findingIds?: readonly string[]): string[] {
  return acceptanceCoverage(state, findingIds)
    .filter(item => item.criterion.required && !item.covered)
    .map(item => item.criterion.id)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

/** Convert a flag template such as `CTF{...}` into a full-match wildcard expression. */
export function flagPattern(flagFormat: string): RegExp {
  let pattern = '^'
  for (let index = 0; index < flagFormat.length; index += 1) {
    if (flagFormat.startsWith('...', index)) {
      pattern += '.*'
      index += 2
    } else if (flagFormat[index] === '*') pattern += '.*'
    else if (flagFormat[index] === '?') pattern += '.'
    else pattern += escapeRegExp(flagFormat[index]!)
  }
  return new RegExp(`${pattern}$`)
}

/** Jeopardy completion needs a verified Finding whose submitted flag matches the configured format. */
export function validateJeopardySubmission(state: ReverseState, findingIds: readonly string[]): void {
  const goal = state.goal
  if (goal?.engagement !== 'jeopardy') return
  const allowed = new Set(findingIds)
  const candidates = Object.values(state.nodes).filter(node => node.kind === 'Finding' && node.status === 'verified' && allowed.has(node.id)
    && criteriaIds(node).includes('flag'))
  if (candidates.length === 0) throw new ReverseError('FLAG_REQUIRED', 'Jeopardy finish needs a verified Finding covering the flag criterion')
  const format = goal.flagFormat ?? 'flag{...}'
  const pattern = flagPattern(format)
  if (goal.legacy === true && candidates.every((node) => typeof node.attrs.submission !== 'string' && typeof node.attrs.flag !== 'string')) return
  const matching = candidates.some((node) => {
    const value = typeof node.attrs.submission === 'string' ? node.attrs.submission : typeof node.attrs.flag === 'string' ? node.attrs.flag : ''
    return value.length > 0 && pattern.test(value)
  })
  if (!matching) throw new ReverseError('FLAG_FORMAT_MISMATCH', `no verified submission matches ${format}`)
}
