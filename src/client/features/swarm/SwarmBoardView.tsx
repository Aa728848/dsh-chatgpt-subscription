/** Shared swarm visual: the chat artifact renders the progress overview, while the session panel adds member details. */
import { useState } from 'react'
import type { SwarmRoute, SwarmStage, SwarmState, SwarmTask, SwarmTaskStatus } from '../../../shared/swarm-types.ts'
import { zh, type SwarmLocaleKey } from './locales.ts'

type Translate = (key: SwarmLocaleKey) => string

function format(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''))
}
function stageKey(stage: SwarmStage): SwarmLocaleKey {
  if (stage === 'planned') return 'stagePlanned'
  if (stage === 'running') return 'stageRunning'
  if (stage === 'blocked') return 'stageBlocked'
  if (stage === 'review') return 'stageReview'
  if (stage === 'accepted') return 'stageAccepted'
  return 'stageStopped'
}
function statusKey(status: SwarmTaskStatus): SwarmLocaleKey {
  if (status === 'queued') return 'taskQueued'
  if (status === 'running') return 'taskRunning'
  if (status === 'done') return 'taskDone'
  if (status === 'failed') return 'taskFailed'
  return 'taskCancelled'
}
function roleKey(role: SwarmTask['role']): SwarmLocaleKey {
  if (role === 'scout') return 'roleScout'
  if (role === 'critic') return 'roleCritic'
  return 'roleBuilder'
}
function routeText(route: SwarmRoute | undefined, t: Translate): string {
  return route === undefined ? t('noRoute') : route.provider + '/' + route.model
}

export interface SwarmBoardViewProps { readonly state: SwarmState; readonly t?: Translate; readonly detailed?: boolean }

export function SwarmBoardView({ state, t = key => zh[key], detailed = true }: SwarmBoardViewProps) {
  const [pickedId, setPickedId] = useState<string | undefined>(undefined)
  const done = state.tasks.filter(task => task.status === 'done').length
  const total = state.tasks.length
  const percent = total === 0 ? 0 : Math.round(done / total * 100)
  const selected = detailed ? state.tasks.find(task => task.id === pickedId) ?? state.tasks.find(task => task.status === 'running') ?? state.tasks[0] : undefined
  const running = state.tasks.filter(task => task.status === 'running').length
  const queued = state.tasks.filter(task => task.status === 'queued').length
  const doneIds = new Set(state.tasks.filter(task => task.status === 'done').map(task => task.id))
  const waitingDependencies = state.tasks.filter(task => task.status === 'queued' && task.dependsOn.some(id => !doneIds.has(id))).length
  return (
    <div className="dsh-swarm-board" data-detailed={detailed ? 'true' : 'false'} data-stage={state.stage}>
      <div className="dsh-swarm-headline">
        <div className="dsh-swarm-goal-wrap">
          <span className="dsh-swarm-eyebrow">{t('goal')}</span>
          <p className="dsh-swarm-goal">{state.goal}</p>
        </div>
        <span className="dsh-swarm-stage" data-stage={state.stage}>{t(stageKey(state.stage))}</span>
      </div>
      <div className="dsh-swarm-metrics">
        <span>{format(t('doneCount'), { done, total })}</span>
        <span>{format(t('runningCount'), { running })}</span>
        {queued > 0 ? <span>{format(t('queuedCount'), { queued })}</span> : null}
        {waitingDependencies > 0 ? <span>{format(t('dependencyWaitCount'), { waiting: waitingDependencies })}</span> : null}
        <span>{format(t('limitLabel'), { limit: state.limits.maxActiveMembers, depth: state.limits.maxDepth })}</span>
      </div>
      <div className="dsh-swarm-progress" role="progressbar" aria-label={t('progressAria')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <span className="dsh-swarm-progress-fill" style={{ width: percent + '%' }} />
      </div>

      <section className="dsh-swarm-criteria" aria-label={t('criteria')}>
        <h4>{t('criteria')}</h4>
        <ul>
          {state.criteria.map(item => (
            <li key={item.id} data-verified={item.verified ? 'true' : 'false'}>
              <span className="dsh-swarm-check" aria-hidden="true">{item.verified ? '✓' : '○'}</span>
              <span className="dsh-swarm-criterion-copy">
                <span>{item.text}</span>
                {detailed && item.evidence ? <small>{item.evidence}</small> : null}
              </span>
              <span className="dsh-swarm-criterion-state">{t(item.verified ? 'verified' : 'pendingVerification')}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="dsh-swarm-members" aria-label={t('members')}>
        <h4>{t('members')}</h4>
        <div className="dsh-swarm-grid">
          {state.tasks.map((task, index) => {
            const content = (
              <>
                <span className="dsh-swarm-hex" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                <span className="dsh-swarm-cell-copy">
                  <span className="dsh-swarm-cell-role">{t(roleKey(task.role))} · {t(statusKey(task.status))}</span>
                  <span className="dsh-swarm-cell-title">{task.title}</span>
                </span>
              </>
            )
            return detailed ? (
              <button
                key={task.id} type="button" className="dsh-swarm-cell" data-status={task.status}
                aria-pressed={selected?.id === task.id} title={task.title} onClick={() => { setPickedId(task.id) }}
              >{content}</button>
            ) : (
              <div key={task.id} className="dsh-swarm-cell dsh-swarm-cell-static" data-status={task.status} title={task.title}>{content}</div>
            )
          })}
        </div>
      </section>

      {detailed && selected !== undefined ? (
        <section className="dsh-swarm-detail" aria-live="polite">
          <div className="dsh-swarm-detail-head">
            <strong>{selected.title}</strong>
            <span data-status={selected.status}>{t(statusKey(selected.status))}</span>
          </div>
          <dl>
            <div><dt>{t('brief')}</dt><dd>{selected.brief}</dd></div>
            {selected.dependsOn.length > 0 ? <div><dt>{t('dependsOn')}</dt><dd>{selected.dependsOn.join(', ')}</dd></div> : null}
            {selected.writeScope.length > 0 ? <div><dt>{t('writeScope')}</dt><dd>{selected.writeScope.join(', ')}</dd></div> : null}
            <div><dt>{t('route')}</dt><dd>{routeText(selected.route, t)}</dd></div>
            {selected.memberId !== undefined ? <div><dt>{t('memberId')}</dt><dd>{selected.memberId}</dd></div> : null}
          </dl>
          {selected.error !== undefined ? <p className="dsh-swarm-error"><b>{t('error')}：</b>{selected.error}</p> : null}
          {selected.summary !== undefined ? (
            <div className="dsh-swarm-summary"><span>{t('summary')}</span><p>{selected.summary}</p></div>
          ) : selected.status === 'running' || selected.status === 'queued' ? (
            <p className="dsh-swarm-awaiting">{selected.status === 'queued' ? t('noRoute') : t('awaitingSummary')}</p>
          ) : null}
        </section>
      ) : null}
      {detailed && state.acceptanceSummary !== undefined ? (
        <section className="dsh-swarm-verdict">
          <h4>{t('acceptanceVerdict')}</h4>
          <p>{state.acceptanceSummary}</p>
        </section>
      ) : null}
    </div>
  )
}
