/** Native session-details card for a live swarm run; it shares the chat card's polling owner. */
import { zh, type SwarmLocaleKey } from './locales.ts'
import { SwarmBoardView } from './SwarmBoardView.tsx'
import { useSwarmBoardState } from './useSwarmBoardState.ts'

export { SWARM_BOARD_CLIENT_PATH, SWARM_POLL_MS } from './useSwarmBoardState.ts'
export interface SwarmSessionSectionProps { readonly sessionId?: string; readonly t?: (key: SwarmLocaleKey) => string }

export function SwarmSessionSection(props: SwarmSessionSectionProps) {
  const t = props.t ?? (key => zh[key])
  const state = useSwarmBoardState(props.sessionId)
  if (state === undefined) return null
  return (
    <section className="dsh-swarm-root dsh-swarm-session" aria-label={t('sessionTitle')}>
      <SwarmBoardView key={state.instanceId ?? state.id} state={state} t={t} />
    </section>
  )
}
