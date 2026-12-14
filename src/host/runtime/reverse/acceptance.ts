import { ReverseError, type ReverseAcceptanceCoverage, type ReverseEvidence, type ReverseNode, type ReverseProof, type ReverseState } from './types.ts'
import { reverseProviderFamily } from './tool-contract.ts'

function criteriaIds(node: ReverseNode): readonly string[] {
  const value = node.attrs.criteriaIds
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function isBehavioralEvidence(item: ReverseEvidence): boolean {
  return item.verifier !== undefined
    && item.effect === 'execute'
    && (item.mode === 'dynamic' || item.mode === 'emulation' || item.mode === 'rebuild')
    && item.reproduction.length > 0
    && typeof item.coverage === 'string' && item.coverage.trim().length > 0
    && item.limitations !== undefined && item.limitations.length > 0
}

export function findingSatisfiesProof(state: ReverseState, finding: ReverseNode, proof: ReverseProof = 'independent'): boolean {
  if (proof === 'independent') return true
  const evidence = finding.evidenceIds.map(id => state.evidence[id]).filter((item): item is ReverseEvidence => item !== undefined)
  const independent = evidence.filter(item => item.verifier !== undefined)
  if (proof === 'behavioral') return independent.some(isBehavioralEvidence)
  const producerFamilies = new Set(evidence.filter(item => item.verifier === undefined)
    .map(item => reverseProviderFamily(item.provider)).filter((item): item is string => item !== undefined))
  return independent.some((item) => {
    const family = reverseProviderFamily(item.provider)
    return family !== undefined && !producerFamilies.has(family)
  })
}

/**
 * Compute criterion coverage. When `findingIds` is supplied, only those verified
 * Findings may satisfy the Goal, so finish cannot cite unrelated work.
 */
export function acceptanceCoverage(state: ReverseState, findingIds?: readonly string[]): ReverseAcceptanceCoverage[] {
  const allowed = findingIds === undefined ? undefined : new Set(findingIds)
  const verified = Object.values(state.nodes).filter((node) => {
    if (node.kind !== 'Finding' || node.status !== 'verified') return false
    return allowed === undefined || allowed.has(node.id)
  })
  return (state.goal?.criteria ?? []).map((criterion) => {
    const verifiedFindingIds = verified
      .filter(node => criteriaIds(node).includes(criterion.id) && findingSatisfiesProof(state, node, criterion.proof))
      .map(node => node.id)
    return { criterion, verifiedFindingIds, covered: verifiedFindingIds.length > 0 }
  })
}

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
  let lastWild = false
  for (let index = 0; index < flagFormat.length; index += 1) {
    if (flagFormat.startsWith('...', index)) {
      if (!lastWild) pattern += '.*'
      lastWild = true
      index += 2
    } else if (flagFormat[index] === '*') {
      if (!lastWild) pattern += '.*'
      lastWild = true
    } else if (flagFormat[index] === '?') {
      pattern += '.'
      lastWild = false
    } else {
      pattern += escapeRegExp(flagFormat[index]!)
      lastWild = false
    }
  }
  return new RegExp(`${pattern}$`)
}

/** Linear-time wildcard matching (`...` and `*` match any non-newline sequence, `?` any char) without regex backtracking. */
export function matchesFlagFormat(flagFormat: string, value: string): boolean {
  if (value.includes('\n') || value.includes('\r')) return false
  const tokens: Array<{ readonly kind: 'star' | 'any' | 'lit'; readonly ch?: string }> = []
  for (let index = 0; index < flagFormat.length; index += 1) {
    if (flagFormat.startsWith('...', index)) {
      if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' })
      index += 2
    } else if (flagFormat[index] === '*') {
      if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' })
    } else if (flagFormat[index] === '?') {
      tokens.push({ kind: 'any' })
    } else {
      tokens.push({ kind: 'lit', ch: flagFormat[index]! })
    }
  }
  let ti = 0
  let vi = 0
  let starToken = -1
  let starValue = 0
  while (vi < value.length) {
    const token = tokens[ti]
    if (token !== undefined && (token.kind === 'any' || (token.kind === 'lit' && token.ch === value[vi]))) {
      ti += 1
      vi += 1
    } else if (token?.kind === 'star') {
      starToken = ti
      starValue = vi
      ti += 1
    } else if (starToken >= 0) {
      ti = starToken + 1
      starValue += 1
      vi = starValue
    } else {
      return false
    }
  }
  while (tokens[ti]?.kind === 'star') ti += 1
  return ti === tokens.length
}

export function validateJeopardySubmission(state: ReverseState, findingIds: readonly string[]): void {
  const goal = state.goal
  if (goal?.engagement !== 'jeopardy') return
  const allowed = new Set(findingIds)
  const candidates = Object.values(state.nodes).filter(node => node.kind === 'Finding' && node.status === 'verified' && allowed.has(node.id)
    && criteriaIds(node).includes('flag'))
  if (candidates.length === 0) throw new ReverseError('FLAG_REQUIRED', 'Jeopardy finish needs a verified Finding covering the flag criterion')
  const format = goal.flagFormat ?? 'flag{...}'
  if (goal.legacy === true && candidates.every((node) => typeof node.attrs.submission !== 'string' && typeof node.attrs.flag !== 'string')) return
  const matching = candidates.some((node) => {
    const value = typeof node.attrs.submission === 'string' ? node.attrs.submission : typeof node.attrs.flag === 'string' ? node.attrs.flag : ''
    return value.length > 0 && matchesFlagFormat(format, value)
  })
  if (!matching) throw new ReverseError('FLAG_FORMAT_MISMATCH', `no verified submission matches ${format}`)
}
