import React, { useEffect, useState, type ReactNode } from 'react'
import type {
  AccountPoolStatusDto,
  AccountRotationStrategy,
  PoolAccountSummaryDto,
} from '../../shared/account-pool-contracts.ts'
import { formatPoolLabel, type AccountPoolLabels } from './account-pool-labels.ts'
import { AccountQuota } from './account-quota.tsx'
import { cooldownRemainingParts } from './format.ts'

export type { AccountPoolLabels } from './account-pool-labels.ts'

export interface AccountPoolSectionProps<
  TAccount extends PoolAccountSummaryDto = PoolAccountSummaryDto,
> extends Omit<Pick<AccountPoolStatusDto, 'activeAccountId' | 'rotationStrategy'>, 'accounts'> {
  accounts: TAccount[]
  labels: AccountPoolLabels
  description?: ReactNode
  /** Disables every control while an account action is in flight. */
  busy: string | null
  loginBusyLabel?: string
  onLogin(): void
  /** Replaces the default header button when a line has more than one sign-in entry point. */
  renderLoginActions?(): ReactNode
  onSetPrimary(accountId: string): void
  onDelete(accountId: string): void
  onClearCooldown(accountId: string): void
  /** Offered when the account's credential no longer authenticates. */
  onRelogin?(accountId: string): void
  onSetStrategy(strategy: AccountRotationStrategy): void
  /** Provider rows render before the shared ones. */
  renderDetails?(account: TAccount): ReactNode
  /** Whether the line reads quota at all; without it accounts never show "not read yet". */
  showQuota?: boolean
  /** Replaces the shared delete action for accounts this line does not own. */
  renderAccountActions?(account: TAccount): ReactNode
  /** Replaces the shared quota block when one bar per window cannot express the line's pools. */
  renderQuota?(account: TAccount, index: number, now: number): ReactNode
  /** Shared rows to omit when the line's own footer already states them. */
  omitDetails?: ReadonlyArray<'email' | 'expires' | 'lastUsed'>
  accountCardClassName?: string
  children?: ReactNode
  /** False hides rotation strategies for manually switched lines; absent means enabled. */
  showStrategy?: boolean
}

export function formatAccountDate(ms?: number): string {
  if (!ms || ms <= 0) return '—'
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(ms)
  } catch {
    return '—'
  }
}

export type CooldownRemainingLabels = Pick<
  AccountPoolLabels,
  'cooldownLeft' | 'cooldownRemaining' | 'cooldownRemainingSeconds'
>

/** Whole minutes while a minute or more remains, then minutes and seconds, then seconds alone. */
export function formatCooldownRemaining(remainingMs: number, labels: CooldownRemainingLabels): string {
  const { minutes, seconds } = cooldownRemainingParts(remainingMs)
  if (minutes === 0) return formatPoolLabel(labels.cooldownRemainingSeconds, { seconds })
  if (seconds === 0) return formatPoolLabel(labels.cooldownLeft, { minutes })
  return formatPoolLabel(labels.cooldownRemaining, { minutes, seconds })
}

export function isCoolingDown(account: PoolAccountSummaryDto, now = Date.now()): boolean {
  return typeof account.cooldownUntil === 'number' && account.cooldownUntil > now
}

/** Account-management group shared by every provider tab; credential storage is deliberately not shown. */
export function AccountPoolSection<TAccount extends PoolAccountSummaryDto = PoolAccountSummaryDto>(
  props: AccountPoolSectionProps<TAccount>,
): React.ReactElement {
  const t = props.labels
  const accounts = props.accounts
  // Cooldown badges count down against state, not a render-time timestamp.
  const [now, setNow] = useState(() => Date.now())
  // A sibling snapshot proves the line reads quota per account; without it, every account would claim "not read yet".
  const anyQuota = accounts.some((account) => account.quota !== undefined)

  const counting = accounts.some((account) => isCoolingDown(account, now))

  // The 1 Hz tick runs only during a cooldown, so an idle settings page does not wake the tab every second.
  useEffect(() => {
    if (!counting) return
    // Re-read the idle clock when a countdown starts, not one tick later.
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [counting])

  return (
    <section className="dsha-group">
      <div className="dsha-grouphead">
        <h3>
          {t.accountPool}
          {accounts.length > 0 && (
            <span className="dsha-muted" style={{ fontWeight: 400, marginLeft: 8 }}>
              （{formatPoolLabel(t.accountCount, { count: accounts.length })}）
            </span>
          )}
        </h3>
        {props.renderLoginActions !== undefined ? props.renderLoginActions() : (
          <button className="dsha-btn dsha-btn-primary" disabled={props.busy !== null} onClick={props.onLogin}>
            {props.loginBusyLabel || t.addAccount}
          </button>
        )}
      </div>
      {props.description !== undefined && <p className="dsha-muted">{props.description}</p>}

      {props.showStrategy !== false && accounts.length > 1 && (
        <div className="dsha-pref-row">
          <div>
            <strong>{t.rotationStrategy}</strong>
            <p className="dsha-muted" style={{ fontSize: 12, marginTop: 2 }}>
              {props.rotationStrategy === 'round-robin'
                ? t.strategyRoundRobin
                : props.rotationStrategy === 'sticky' ? t.strategySticky : t.strategySequential}
            </p>
          </div>
          <select
            className="dsha-select"
            aria-label={t.rotationStrategy}
            value={props.rotationStrategy}
            disabled={props.busy !== null}
            onChange={(event) => props.onSetStrategy(event.target.value as AccountRotationStrategy)}
          >
            <option value="sequential">顺序耗尽</option>
            <option value="round-robin">轮询调度</option>
            <option value="sticky">粘性会话</option>
          </select>
        </div>
      )}

      {accounts.length === 0 ? (
        <div className="dsha-empty">{t.noAccounts}</div>
      ) : (
        <div className="dsha-accounts-list">
          {accounts.map((account, index) => {
            const isActive = account.id === props.activeAccountId
            const cooling = isCoolingDown(account, now)
            const needsRelogin = account.authStatus !== undefined && account.authStatus !== 'ok'
            return (
              <div
                key={account.id}
                className={`dsha-account-card ${isActive ? 'active' : ''}${
                  props.accountCardClassName === undefined ? '' : ` ${props.accountCardClassName}`
                }`}
              >
                <div className="dsha-account-header">
                  <div className="dsha-account-identity">
                    <span className="dsha-account-title">{account.alias || account.email || account.id}</span>
                    <div className="dsha-badges">
                      {account.isPrimary && <span className="dsha-badge primary">{t.primaryAccount}</span>}
                      {isActive && <span className="dsha-badge active">{t.activeAccount}</span>}
                      {cooling && (
                        <span className="dsha-badge cooldown">
                          {t.cooling}（{formatCooldownRemaining(account.cooldownUntil! - now, t)}）
                        </span>
                      )}
                      {needsRelogin && <span className="dsha-badge danger">{t.needsRelogin}</span>}
                    </div>
                  </div>
                  <div className="dsha-account-actions">
                    {props.renderAccountActions?.(account)}
                    {!account.isPrimary && (
                      <button
                        className="dsha-btn"
                        disabled={props.busy !== null}
                        onClick={() => props.onSetPrimary(account.id)}
                      >
                        {t.setPrimary}
                      </button>
                    )}
                    {cooling && (
                      <button
                        className="dsha-btn"
                        disabled={props.busy !== null}
                        onClick={() => props.onClearCooldown(account.id)}
                      >
                        {t.clearCooldown}
                      </button>
                    )}
                    {needsRelogin && props.onRelogin && (
                      <button
                        className="dsha-btn"
                        disabled={props.busy !== null}
                        onClick={() => props.onRelogin!(account.id)}
                      >
                        {t.relogin}
                      </button>
                    )}
                    {/* An account this plugin does not own must never be destroyed from here. */}
                    {account.removable !== false && (
                      <button
                        className="dsha-btn"
                        disabled={props.busy !== null}
                        onClick={() => props.onDelete(account.id)}
                      >
                        {t.deleteAccount}
                      </button>
                    )}
                  </div>
                </div>

                <div className="dsha-account-details">
                  {/* Line facts render before shared ones; neither repeats the card title, which is often the alias itself. */}
                  {props.renderDetails?.(account)}
                  {account.email !== undefined && account.email !== account.alias
                    && props.omitDetails?.includes('email') !== true
                    && <span>{t.email}: {account.email}</span>}
                  {account.expiresAt !== undefined && props.omitDetails?.includes('expires') !== true
                    && <span>{t.expires}: {formatAccountDate(account.expiresAt)}</span>}
                  {account.lastUsedAt !== undefined && props.omitDetails?.includes('lastUsed') !== true
                    && <span>{t.lastUsed}: {formatAccountDate(account.lastUsedAt)}</span>}
                </div>

                {props.renderQuota !== undefined ? (
                  props.renderQuota(account, index, now)
                ) : (
                  <AccountQuota
                    quota={account.quota}
                    labels={t}
                    showEmpty={props.showQuota === true || anyQuota}
                    now={now}
                  />
                )}
                {needsRelogin && account.authFailedReason && (
                  <div className="dsha-account-details">
                    <span>{account.authFailedReason}</span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {props.children}
    </section>
  )
}
