/** Native session-details card for a live swarm run; shares the polling owner and exposes controls. */
import { zh, type SwarmLocaleKey } from './locales.ts'
import { SwarmBoardView } from './SwarmBoardView.tsx'
import { useSwarmBoard } from './useSwarmBoardState.ts'

export { SWARM_BOARD_CLIENT_PATH, SWARM_POLL_MS } from './useSwarmBoardState.ts'
export interface SwarmSessionSectionProps { readonly sessionId?: string; readonly t?: (key: SwarmLocaleKey) => string }

export function SwarmSessionSection(props: SwarmSessionSectionProps) {
  const t = props.t ?? (key => zh[key])
  const { state, dispatchAction, busy, actionError, actionMessage } = useSwarmBoard(props.sessionId)
  if (state === undefined) return null
  return (
    <section className="dsh-swarm-root dsh-swarm-session" aria-label={t('sessionTitle')}>
      <SwarmBoardView
        key={state.instanceId ?? state.id}
        state={state}
        t={t}
        busy={busy}
        actionError={actionError}
        actionMessage={actionMessage}
        onAction={dispatchAction}
      />
    </section>
  )
}
