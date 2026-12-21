import type { WorkBuddyAccountSummaryDto, WorkBuddyAutomationTaskSnapshot, WorkBuddyGrowthTaskDto } from '../../../shared/workbuddy-contracts.ts'
import type { zh } from './locales.ts'

interface WorkBuddyTaskDetailsProps {
  snapshot: WorkBuddyAutomationTaskSnapshot | null
  error: string | null
  busy: boolean
  accounts: WorkBuddyAccountSummaryDto[]
  labels: typeof zh
  onLoad: (force?: boolean) => Promise<void>
}

function taskStatus(task: WorkBuddyGrowthTaskDto, t: typeof zh): string {
  if (task.claimState === 'failed') return t.taskClaimFailed
  if (task.claimState === 'unconfirmed') return t.taskClaimUnconfirmed
  if (task.acceptStatus === 'claimed' || task.claimState === 'confirmed') return t.taskClaimed
  if (task.claimable) return t.taskClaimable
  if (task.acceptStatus === 'not_accepted') return t.taskNotAccepted
  return t.taskInProgress
}

export function WorkBuddyTaskDetails({ snapshot, error, busy, accounts, labels: t, onLoad }: WorkBuddyTaskDetailsProps) {
  const accountNames = new Map(accounts.map((account) => [account.id, account.alias || account.nickname || account.id]))
  return (
    <details
      className="dsh-wb-details"
      data-testid="workbuddy-task-progress"
      onToggle={(event) => {
        if (event.currentTarget.open && snapshot === null && !busy) void onLoad(false)
      }}
    >
      <summary>{t.taskProgress}</summary>
      <p className="dsha-muted">{t.taskProgressHint}</p>
      <div className="dsha-actions">
        <button className="dsha-btn" disabled={busy} onClick={() => void onLoad(true)}>
          {busy ? t.taskRefreshing : t.taskRefresh}
        </button>
      </div>
      {error !== null ? <p className="dsha-notice" role="alert">{error}</p> : null}
      {snapshot === null && busy ? <div className="dsha-empty">{t.taskRefreshing}</div> : null}
      {snapshot?.accounts.map((account) => (
        <div className="dsh-wb-task-account" key={account.accountId}>
          <div className="dsh-wb-task-account-head">
            <strong>{accountNames.get(account.accountId) ?? account.accountId}</strong>
            <span className="dsha-muted">{t.taskFetchedAt.replace('{time}', new Date(account.fetchedAt).toLocaleString())}</span>
          </div>
          {account.error !== undefined ? <p className="dsha-notice">{account.stale === true ? t.taskStale : ''}{account.error}</p> : null}
          {account.tasks.length === 0 && account.error === undefined ? <div className="dsha-empty">{t.taskEmpty}</div> : null}
          {account.tasks.map((task) => (
            <div className="dsh-wb-task-row" key={task.code}>
              <div>
                <strong>{task.name ?? task.code}</strong>{task.name !== null ? <span className="dsha-muted"> · {task.code}</span> : null}
                <div className="dsha-muted">
                  {task.current !== null && task.target !== null ? `${task.current}/${task.target} · ` : ''}{taskStatus(task, t)}
                </div>
                {task.claimError !== undefined ? <div className="dsha-notice">{task.claimError}</div> : null}
              </div>
            </div>
          ))}
        </div>
      ))}
    </details>
  )
}
