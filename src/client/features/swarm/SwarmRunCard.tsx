/** Always-visible chat artifact once a swarm exists; no placeholder is rendered for a merely capable agent or tool call. */
import type { SwarmState } from '../../../shared/swarm-types.ts'
import { zh, type SwarmLocaleKey } from './locales.ts'
import { SwarmBoardView } from './SwarmBoardView.tsx'
import { useSwarmBoardState } from './useSwarmBoardState.ts'

export interface SwarmRunNodeProps { readonly sessionId?: string; readonly node?: { readonly data?: { readonly snapshot?: SwarmState } }; readonly t?: (key: SwarmLocaleKey) => string }
function countText(template: string, done: number, total: number): string {
  return template.replace('{done}', String(done)).replace('{total}', String(total))
}

export function SwarmRunCard(props: SwarmRunNodeProps) {
  const t = props.t ?? (key => zh[key])
  const state = useSwarmBoardState(props.sessionId, props.node?.data?.snapshot)
  if (state === undefined) return null
  const done = state.tasks.filter(task => task.status === 'done').length
  return (
    <article className="dsh-swarm-root dsh-swarm-artifact" data-swarm-artifact="true" data-state={state.stage} aria-label={t('sessionTitle')}>
      <header className="dsh-swarm-artifact-head">
        <span className="dsh-swarm-emblem" aria-hidden="true"><i /><i /><i /><i /></span>
        <span className="dsh-swarm-artifact-copy">
          <span className="dsh-swarm-artifact-title">{t('sessionTitle')}</span>
          <span className="dsh-swarm-artifact-meta">{countText(t('doneCount'), done, state.tasks.length)}</span>
        </span>
      </header>
      <div className="dsh-swarm-body"><SwarmBoardView state={state} t={t} detailed={false} /></div>
    </article>
  )
}
