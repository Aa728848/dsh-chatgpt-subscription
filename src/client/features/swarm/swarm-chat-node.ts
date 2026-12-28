/** Native chat-row definition: one live card per session; later snapshots move that card instead of adding duplicates. */
import type { ConversationNodeDefinition, ConversationViewNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SWARM_BOARD_TOOL_NAME } from '../../../shared/swarm-config.ts'
import type { SwarmState } from '../../../shared/swarm-types.ts'
import { snapshotFromContent } from './swarm-client-state.ts'

export const SWARM_RUN_NODE_KIND = 'swarm-run' as const
export const SWARM_RUN_CARD_ID = 'current' as const
export interface SwarmRunNodeData { readonly turn?: number; readonly snapshot: SwarmState; readonly source: 'turn' | 'ptc' }
interface SwarmCardState {
  readonly anchorSeq?: number
  readonly turn?: number
  readonly source?: 'turn' | 'ptc'
  readonly calls: Readonly<Record<string, true>>
  readonly snapshot?: SwarmState
}
type RawEvent = { readonly type: string; readonly seq: number; readonly data: Record<string, unknown> | undefined }
function raw(event: unknown): RawEvent { return event as RawEvent }
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}
function addCall(calls: Readonly<Record<string, true>>, callId: string): Readonly<Record<string, true>> {
  return calls[callId] === true ? calls : { ...calls, [callId]: true }
}
/** Only successful payloads carry a state; guide text and failed calls must never create a card. */
function resultSnapshot(event: RawEvent): SwarmState | undefined {
  const data = event.data
  const message = record(data?.message)
  return snapshotFromContent(message?.content ?? data?.content)
}

export const swarmRunDefinition: ConversationNodeDefinition<SwarmCardState> = {
  kind: SWARM_RUN_NODE_KIND,
  target: 'chat',
  match(event) {
    const current = raw(event)
    const data = current.data
    // A session owns exactly one card context. New turns and PTC roots update that
    // context instead of creating additional cards with the same live snapshot.
    if (current.type === 'turn/start') return { id: SWARM_RUN_CARD_ID, role: 'start' }
    if (current.type === 'tool/call') {
      return data?.name === SWARM_BOARD_TOOL_NAME ? { id: SWARM_RUN_CARD_ID, role: 'update' } : null
    }
    if (current.type === 'tool/result') return { id: SWARM_RUN_CARD_ID, role: 'update' }
    if (current.type === 'tool/ptc-dispatch') {
      if (data?.name !== SWARM_BOARD_TOOL_NAME || resultSnapshot(current) === undefined) return null
      return { id: SWARM_RUN_CARD_ID, role: 'start' }
    }
    return null
  },
  start(_context, match) {
    const event = raw(match.event)
    if (event.type === 'turn/start') return { calls: {} }
    const snapshot = resultSnapshot(event)
    if (snapshot === undefined) throw new Error('swarm-run start requires a successful swarm_board result')
    const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
    return {
      anchorSeq: event.seq, snapshot, source: 'ptc', calls: {},
      ...(turn === undefined ? {} : { turn }),
    }
  },
  update(context, match) {
    const event = raw(match.event)
    const data = event.data
    const state = context.state
    if (event.type === 'tool/call') {
      if (data?.name !== SWARM_BOARD_TOOL_NAME) return state
      return { ...state, calls: addCall(state.calls, String(data.callId ?? '')) }
    }
    if (event.type === 'tool/result') {
      const message = record(data?.message)
      const callId = String(record(message?.source)?.callId ?? message?.toolCallId ?? '')
      if (state.calls[callId] !== true) return state
      const snapshot = snapshotFromContent(message?.content)
      if (snapshot === undefined) return state
      return { ...state, anchorSeq: event.seq, snapshot, source: 'turn', ...(typeof data?.turn === 'number' ? { turn: data.turn } : {}) }
    }
    if (event.type !== 'tool/ptc-dispatch') return state
    const snapshot = resultSnapshot(event)
    if (snapshot === undefined) return state
    return { ...state, anchorSeq: event.seq, snapshot, source: 'ptc', ...(typeof data?.turn === 'number' ? { turn: data.turn } : {}) }
  },
  buildViewNode(context) {
    const state = context.state
    if (state?.snapshot === undefined || state.anchorSeq === undefined) return null
    const anchorSeq = state.anchorSeq
    const anchor = context.matches.find(match => match.event.seq === anchorSeq) ?? context.matches[0] ?? context.start
    if (anchor === undefined) return null
    return {
      key: context.key, kind: SWARM_RUN_NODE_KIND, id: context.id, target: 'chat',
      anchorSeq, location: anchor.location, visibility: 'visible', groupTree: 'turn',
      data: { ...(state.turn === undefined ? {} : { turn: state.turn }), source: state.source ?? 'turn', snapshot: state.snapshot } satisfies SwarmRunNodeData,
    } as unknown as ConversationViewNode
  },
}
