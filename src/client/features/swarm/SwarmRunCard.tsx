/** Always-visible chat artifact once a swarm exists; no placeholder is rendered for a merely capable agent or tool call. */
import type { SwarmState } from '../../../shared/swarm-types.ts'
import { zh, type SwarmLocaleKey } from './locales.ts'
import { SwarmBoardView } from './SwarmBoardView.tsx'
import { useSwarmBoardState } from './useSwarmBoardState.ts'

export interface SwarmRunNodeProps { readonly sessionId?: string; readonly node?: { readonly data?: { readonly snapshot?: SwarmState } }; readonly t?: (key: SwarmLocaleKey) => string }

export function SwarmRunCard(props: SwarmRunNodeProps) {
  const t = props.t ?? (key => zh[key])
  const state = useSwarmBoardState(props.sessionId, props.node?.data?.snapshot)
  if (state === undefined) return null
  return (
    <article className="dsh-swarm-root dsh-swarm-artifact" data-swarm-artifact="true" data-state={state.stage} aria-label={t('sessionTitle')}>
      <SwarmBoardView key={state.instanceId ?? state.id} state={state} t={t} detailed={false} />
    </article>
  )
}
