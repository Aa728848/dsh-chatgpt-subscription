/** Substantive-progress projection; ordinary graph churn never resets a stall. */
import { isRecord } from '../../common/json-utils.ts'
import type { ReverseEvent, ReverseNode, ReverseProgress, ReverseProgressKind, ReverseState } from './types.ts'

function artifactFingerprint(node: ReverseNode): string | undefined {
  const hash = typeof node.attrs.sha256 === 'string' ? node.attrs.sha256 : undefined
  const path = typeof node.attrs.artifactPath === 'string' ? node.attrs.artifactPath : undefined
  if (hash === undefined && path === undefined) return undefined
  return `artifact:${node.id}:${hash ?? path}`
}

function nodeProgress(previous: ReverseNode | undefined, node: ReverseNode): { fingerprint: string, kind: ReverseProgressKind } | undefined {
  if (node.kind === 'Artifact' || node.kind === 'Function' || node.kind === 'Segment' || node.kind === 'Symbol' || node.kind === 'Script' || node.kind === 'Patch') {
    const fingerprint = artifactFingerprint(node)
    if (fingerprint !== undefined && fingerprint !== (previous === undefined ? undefined : artifactFingerprint(previous))) return { fingerprint, kind: 'artifact' }
  }
  if (previous?.status === node.status) return undefined
  if (node.kind === 'Experiment' && (node.status === 'completed' || node.status === 'failed')) return { fingerprint: `experiment:${node.id}:${node.status}`, kind: 'experiment' }
  if (node.kind === 'Hypothesis' && (node.status === 'supported' || node.status === 'refuted' || node.status === 'inconclusive')) return { fingerprint: `hypothesis:${node.id}:${node.status}`, kind: 'hypothesis' }
  if (node.kind === 'Finding' && (node.status === 'reproduced' || node.status === 'verified')) return { fingerprint: `finding:${node.id}:${node.status}`, kind: 'finding' }
  return undefined
}

export function progressForEvent(state: ReverseState, event: ReverseEvent): { fingerprint: string, kind: ReverseProgressKind } | undefined {
  if (event.kind === 'evidence' && isRecord(event.payload.evidence)) {
    const id = event.payload.evidence.id
    if (typeof id === 'string' && state.evidence[id] === undefined) return { fingerprint: `evidence:${id}`, kind: 'evidence' }
  }
  if (event.kind === 'node' && isRecord(event.payload.node)) {
    const node = event.payload.node as unknown as ReverseNode
    if (typeof node.id !== 'string') return undefined
    return nodeProgress(state.nodes[node.id], node)
  }
  return undefined
}

/** Fold one event into the bounded substantive-progress record. */
export function advanceProgress(state: ReverseState, event: ReverseEvent): ReverseProgress {
  const increment = progressForEvent(state, event)
  if (increment === undefined || state.progress.seen[increment.fingerprint] === true) return state.progress
  return {
    lastSeq: event.seq,
    lastAt: event.time,
    fingerprint: increment.fingerprint,
    kind: increment.kind,
    seen: { ...state.progress.seen, [increment.fingerprint]: true },
  }
}

/** In-place variant used exclusively on freshly-owned replay accumulators to keep replay O(E). */
export function advanceProgressInPlace(
  state: ReverseState,
  event: ReverseEvent,
  seen: Record<string, true>,
): ReverseProgress | undefined {
  const increment = progressForEvent(state, event)
  if (increment === undefined || seen[increment.fingerprint] === true) return undefined
  seen[increment.fingerprint] = true
  return {
    lastSeq: event.seq,
    lastAt: event.time,
    fingerprint: increment.fingerprint,
    kind: increment.kind,
    seen,
  }
}
