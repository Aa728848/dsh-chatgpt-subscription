/** Shared swarm visual: the chat artifact renders the progress overview, while the session panel adds member details. */
import { useId, useState } from 'react'
import type { SwarmRoute, SwarmStage, SwarmState, SwarmTask, SwarmTaskStatus } from '../../../shared/swarm-types.ts'
import { zh, type SwarmLocaleKey } from './locales.ts'
import { SwarmEmblem, SwarmIcon, SwarmPattern } from './SwarmIcons.tsx'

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

function taskNumber(index: number): string {
  return String(index + 1).padStart(2, '0')
}

function summarizeTasks(tasks: SwarmTask[]) {
  const members = new Map(tasks.map((task, i) => [task.id, { number: taskNumber(i), status: task.status }]))
  const counts = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 }
  const waiting = new Set<string>()
  for (const task of tasks) {
    counts[task.status]++
    if (task.status === 'queued' && task.dependsOn.some(id => members.get(id)?.status !== 'done')) waiting.add(task.id)
  }
  return { ...counts, members, waiting }
}

function Progress({ done, total, t }: { done: number; total: number; t: Translate }) {
  const percent = total === 0 ? 0 : Math.round(done / total * 100)
  const label = format(t('doneCount'), { done, total })
  const segmented = total > 0 && total <= 12
  return (
    <div className="dsh-swarm-progress" role="progressbar" aria-label={t('progressAria')} aria-valuenow={percent} aria-valuetext={label}>
      <span>{label}</span>
      <span className="dsh-swarm-track" data-segmented={segmented} aria-hidden="true">
        {segmented ? Array.from({ length: total }, (_, i) => (
          <i key={i} data-filled={i < done} />
        )) : <i data-filled="true" style={{ width: percent + '%' }} />}
      </span>
    </div>
  )
}

function MemberDetail({ selected, t }: { selected: SwarmTask; t: Translate }) {
  return (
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
        <details className="dsh-swarm-summary" open={selected.summary.length <= 160}>
          <summary>{t('summary')}<SwarmIcon name="chevron" /></summary>
          <p>{selected.summary}</p>
        </details>
      ) : selected.status === 'running' ? (
        <p className="dsh-swarm-awaiting">{t('awaitingSummary')}</p>
      ) : null}
    </section>
  )
}

function CriteriaList({ criteria, detailed, t }: { criteria: SwarmState['criteria']; detailed: boolean; t: Translate }) {
  const verified = criteria.filter(item => item.verified).length
  return (
    <section className="dsh-swarm-criteria" aria-label={t('criteria')}>
      <div className="dsh-swarm-section-head">
        <h4><SwarmIcon name="criteria" />{t('criteria')}</h4>
        <span>{format(t('verifiedCount'), { verified, total: criteria.length })}</span>
      </div>
      <ul>
        {criteria.map(item => {
          const status = t(item.verified ? 'verified' : 'pendingVerification')
          const label = <span><span className="dsh-swarm-sr">{status}: </span>{item.text}</span>
          return (
            <li key={item.id} data-verified={item.verified}>
              <span className="dsh-swarm-check" title={status}>{item.verified ? <SwarmIcon name="check" /> : null}</span>
              {detailed && item.evidence ? (
                <details className="dsh-swarm-criterion-copy">
                  <summary>{label}<SwarmIcon name="chevron" /></summary>
                  <small>{item.evidence}</small>
                </details>
              ) : <span className="dsh-swarm-criterion-copy">{label}</span>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export interface SwarmBoardViewProps { readonly state: SwarmState; readonly t?: Translate; readonly detailed?: boolean }

export function SwarmBoardView({ state, t = key => zh[key], detailed = true }: SwarmBoardViewProps) {
  const [pickedId, setPickedId] = useState<string | undefined>(undefined)
  const [expanded, setExpanded] = useState(true)
  const overviewId = useId()
  const { tasks, criteria, stage, limits } = state
  const selected = detailed
    ? tasks.find(task => task.id === pickedId) ?? tasks.find(task => task.status === 'failed')
      ?? tasks.find(task => task.status === 'running') ?? tasks[0]
    : undefined
  const { queued, running, done, failed, cancelled, waiting, members } = summarizeTasks(tasks)
  return (
    <div className="dsh-swarm-board" data-detailed={detailed} data-stage={stage}>
      <header className="dsh-swarm-artifact-head">
        <SwarmPattern />
        <div className="dsh-swarm-topline">
          <SwarmEmblem />
          <h3 className={detailed ? 'dsh-swarm-sr' : 'dsh-swarm-artifact-title'}>{t('sessionTitle')}</h3>
          <span className="dsh-swarm-stage" role="status">
            {stage === 'accepted' ? <SwarmIcon name="check" /> : stage === 'blocked' ? <SwarmIcon name="alert" /> : <i />}
            {t(stageKey(stage))}
          </span>
          <Progress done={done} total={tasks.length} t={t} />
          {!detailed ? (
            <button
              type="button" className="dsh-swarm-toggle" aria-expanded={expanded} aria-controls={overviewId}
              aria-label={t(expanded ? 'collapse' : 'expand')} title={t(expanded ? 'collapse' : 'expand')}
              onClick={() => { setExpanded(value => !value) }}
            ><SwarmIcon name="chevron" /></button>
          ) : null}
        </div>
        <p className="dsh-swarm-goal"><span className="dsh-swarm-sr">{t('goal')}: </span>{state.goal}</p>
        {running + queued + failed + cancelled > 0 ? (
          <div className="dsh-swarm-metrics">
            {failed > 0 ? <span data-status="failed">{format(t('failedCount'), { failed })}</span> : null}
            {running > 0 ? <span data-status="running">{format(t('runningCount'), { running })}</span> : null}
            {queued > 0 ? (
              <span>
                {format(t('queuedCount'), { queued })}
                {waiting.size > 0 ? ` (${format(t('dependencyWaitCount'), { waiting: waiting.size })})` : null}
              </span>
            ) : null}
            {cancelled > 0 ? <span>{format(t('cancelledCount'), { cancelled })}</span> : null}
          </div>
        ) : null}
      </header>

      <div className="dsh-swarm-overview" id={overviewId} hidden={!expanded}>
        <section className="dsh-swarm-members" aria-label={t('members')}>
          <div className="dsh-swarm-section-head">
            <h4><SwarmIcon name="members" />{t('members')}</h4>
            <span>{format(t('limitLabel'), { limit: limits.maxActiveMembers, depth: limits.maxDepth })}</span>
          </div>
          <div className="dsh-swarm-grid">
            {tasks.map((task, index) => {
              const previous = task.dependsOn.map(id => members.get(id)?.number ?? id).join(', ')
              const content = (
                <>
                  <span className="dsh-swarm-hex">{taskNumber(index)}</span>
                  <span className="dsh-swarm-cell-copy">
                    <span className="dsh-swarm-cell-title">{task.title}</span>
                    <span className="dsh-swarm-cell-meta">
                      <span>{t(roleKey(task.role))}</span>
                      <span className="dsh-swarm-task-status">{t(waiting.has(task.id) ? 'waitingTask' : statusKey(task.status))}</span>
                      {previous ? (
                        <span className="dsh-swarm-dependency" title={`${t('dependsOn')}: ${previous}`}>
                          <SwarmIcon name="dependency" /><span className="dsh-swarm-sr">{t('dependsOn')}: </span>{previous}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </>
              )
              return detailed ? (
                <button
                  key={task.id} type="button" className="dsh-swarm-cell" data-status={task.status}
                  aria-pressed={selected?.id === task.id} title={task.title} onClick={() => { setPickedId(task.id) }}
                >{content}</button>
              ) : (
                <div key={task.id} className="dsh-swarm-cell" data-status={task.status} title={task.title}>{content}</div>
              )
            })}
          </div>
          {selected !== undefined ? <MemberDetail key={selected.id} selected={selected} t={t} /> : null}
        </section>

        <CriteriaList criteria={criteria} detailed={detailed} t={t} />
      </div>
      {detailed && state.acceptanceSummary !== undefined ? (
        <section className="dsh-swarm-verdict">
          <h4>{t('acceptanceVerdict')}</h4>
          <p>{state.acceptanceSummary}</p>
        </section>
      ) : null}
    </div>
  )
}
