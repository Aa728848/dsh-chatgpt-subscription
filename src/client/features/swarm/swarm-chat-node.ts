/** Native chat-row definition: publish a card only after a swarm_board call proves a swarm plan exists. */
import type { ConversationNodeDefinition, ConversationViewNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SWARM_BOARD_TOOL_NAME } from '../../../shared/swarm-config.ts'
import type { SwarmState } from '../../../shared/swarm-types.ts'
import { snapshotFromContent } from './swarm-client-state.ts'

export const SWARM_RUN_NODE_KIND = 'swarm-run' as const
export interface SwarmRunNodeData { readonly turn?: number; readonly snapshot: SwarmState; readonly source: 'turn' | 'ptc' }
interface SwarmCardState {
  readonly turn?: number
  readonly mode: 'turn' | 'ptc'
  readonly anchorSeq?: number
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
    if (current.type === 'turn/start') return { id: String(data?.turn), role: 'start' }
    if (current.type === 'tool/call') {
      return data?.name === SWARM_BOARD_TOOL_NAME ? { id: String(data.turn), role: 'update' } : null
    }
    if (current.type === 'tool/result') return { id: String(data?.turn), role: 'update' }
    if (current.type === 'tool/ptc-dispatch') {
      if (data?.name !== SWARM_BOARD_TOOL_NAME || resultSnapshot(current) === undefined) return null
      return { id: `ptc:${String(data.rootCallId)}`, role: 'start' }
    }
    return null
  },
  start(_context, match) {
    const event = raw(match.event)
    const data = event.data
    if (event.type === 'turn/start') {
      return { turn: Number(data?.turn), mode: 'turn', calls: {} }
    }
    const snapshot = resultSnapshot(event)
    if (snapshot === undefined) throw new Error('swarm-run start requires a successful swarm_board result')
    const subCallId = String(data?.subCallId ?? '')
    return {
      mode: 'ptc', anchorSeq: event.seq, snapshot,
      calls: subCallId === '' ? {} : { [subCallId]: true },
    }
  },
  update(context, match) {
    const event = raw(match.event)
    const data = event.data
    const state = context.state
    if (state.mode === 'turn') {
      if (event.type === 'tool/call' && data?.name === SWARM_BOARD_TOOL_NAME) {
        return { ...state, calls: addCall(state.calls, String(data.callId ?? '')) }
      }
      if (event.type !== 'tool/result') return state
      const message = record(data?.message)
      const callId = String(record(message?.source)?.callId ?? message?.toolCallId ?? '')
      if (state.calls[callId] !== true) return state
      const snapshot = snapshotFromContent(message?.content)
      if (snapshot === undefined) return state
      return { ...state, anchorSeq: state.anchorSeq ?? event.seq, snapshot }
    }
    if (event.type !== 'tool/ptc-dispatch') return state
    const snapshot = resultSnapshot(event)
    if (snapshot === undefined) return state
    return { ...state, calls: addCall(state.calls, String(data?.subCallId ?? '')), anchorSeq: state.anchorSeq ?? event.seq, snapshot }
  },
  buildViewNode(context) {
    const state = context.state
    if (state?.snapshot === undefined || state.anchorSeq === undefined) return null
    const anchorSeq = state.anchorSeq
    const start = context.matches.find(match => match.event.seq === anchorSeq) ?? context.matches[0] ?? context.start
    if (start === undefined) return null
    const node = {
      key: context.key, kind: SWARM_RUN_NODE_KIND, id: context.id, target: 'chat',
      anchorSeq, location: start.location, visibility: 'visible', groupTree: 'turn',
      data: { turn: state.turn, source: state.mode, snapshot: state.snapshot } satisfies SwarmRunNodeData,
    }
    return node as unknown as ConversationViewNode
  },
}
