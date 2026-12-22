import React, { useCallback, useEffect, useRef, useState } from 'react'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { OAuthMoreNotes } from '../../common/OAuthPoolLineSection.tsx'
import { formatTokens, InfoRow, PrefSelectRow, useNullableModelPool } from '../../common/SimplePoolSection.tsx'
import type {
  AntigravityAcpLoginStartRequestDto,
  AntigravityAcpStatusDto,
} from '../../../shared/antigravity-acp-contracts.ts'
import { AntigravityAcpApi } from './api.ts'
import { activityCount } from './tool-activity.ts'
import { zh, NS_ANTIGRAVITY_ACP } from './locales.ts'
import { useLineDict } from '../../common/line-locale.ts'

export { formatTokens }

const API = new AntigravityAcpApi()
const LOGIN_POLL_INTERVAL_MS = 2_500
const MAX_LOGIN_POLLS = 72
const MAX_IDLE_TIMEOUT_MS = 2_147_483_647

function isSafeHttpsUrl(value: string | undefined): value is string {
  if (typeof value !== 'string' || value === '') return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function openExternalUrl(url: string): void {
  if (!isSafeHttpsUrl(url) || typeof window === 'undefined') return
  try {
    window.open(url, '_blank', 'noopener,noreferrer')
  } catch {
    // Popup blockers or headless environments leave the clickable link visible.
  }
}

interface Props {
  onModelChange?: () => void
  loadModelDirectory?: () => void
}

/** The Antigravity (ACP) settings tab. This line does not own accounts - the official CLI does -
 * so rendering a pool would either be an empty shell or, worse, a second place that claims to
 * manage a sign-in it cannot see.
 */
export function AntigravityAcpSection(props: Props): React.ReactElement {
  const [binaryPath, setBinaryPath] = useState('')
  const [doctor, setDoctor] = useState<{ ok: boolean; steps: { id: string; ok: boolean; detail: string }[] } | null>(null)
  /** Feedback for the sign-in action, cleared on the next attempt. */
  const [loginNotice, setLoginNotice] = useState<string | null>(null)
  /** Active interactive sign-in state driven by the official `agy` process. */
  const [loginPending, setLoginPending] = useState(false)
  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const [loginNeedsCode, setLoginNeedsCode] = useState(false)
  const [authCode, setAuthCode] = useState('')
  const [linkCopied, setLinkCopied] = useState(false)
  const autoOpenOnUrlRef = useRef(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const {
    status, setStatus, busy, setBusy, error, setError, enabled, syncEnabled,
    reload, run, isModelEnabled, toggleModel, setAllModels, setModelGroup,
  } = useNullableModelPool<AntigravityAcpStatusDto>({
    loadStatus: () => API.status(),
    onLoaded: (next) => setBinaryPath(next.binary.path ?? ''),
    saveEnabled: async (next, sync) => {
      const result = await API.update({ enabledModelIds: next })
      sync(result.enabledModelIds)
      return result
    },
    onModelChange: props.onModelChange,
    loadModelDirectory: props.loadModelDirectory,
  })

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
  }, [])

  const t = useLineDict(NS_ANTIGRAVITY_ACP, zh)
  const models = status?.models ?? []
  const auth = status?.auth
  const usage = status?.usage
  const tier = auth?.tier
  const activity = status?.toolActivity
  // Native tools only work alongside DSH when both policies allow them on an enabled line; Auto is offered on the same condition.
  const policiesAllow = status?.permissionPolicy === 'allow' && status?.nativeToolPolicy === 'allow'
  const collaborating = status?.enabled === true && policiesAllow
  const autoModeOn = status?.autoMode === true

  const clearLoginFlow = useCallback(() => {
    setLoginPending(false)
    setLoginUrl(null)
    setLoginNeedsCode(false)
    setAuthCode('')
    setLinkCopied(false)
    autoOpenOnUrlRef.current = false
  }, [])

  const signIn = useCallback((request: AntigravityAcpLoginStartRequestDto = {}) => {
    const requestedLink = request.mode === 'terminal'
    setBusy('login')
    setError(null)
    setLoginNotice(null)
    clearLoginFlow()
    autoOpenOnUrlRef.current = requestedLink
    void API.startLogin(request)
      .then(async (result) => {
        const safeUrl = isSafeHttpsUrl(result.authUrl) ? result.authUrl : null
        if (safeUrl !== null) {
          setLoginUrl(safeUrl)
          setLoginNeedsCode(result.needsCode === true)
          setLoginNotice(result.needsCode === true ? t.signInLinkReady : t.signInSuccess)
          setLoginPending(true)
          if (requestedLink) {
            autoOpenOnUrlRef.current = false
            openExternalUrl(safeUrl)
          }
          return
        }
        if (result.alreadyAuthenticated === true) {
          setLoginNotice(t.signInReused)
          await reload()
          return
        }
        if (result.needsCode === true) {
          setLoginNeedsCode(true)
          setLoginNotice(t.signInLinkWaiting)
          setLoginPending(true)
          return
        }
        setLoginNotice(t.signInSuccess)
        // Re-read the state right away: on a machine that is already signed in the
        // spinner would otherwise be the only feedback and the card would still
        // read "not signed in" next to a button that says "sign in".
        const next = await reload()
        if (next?.auth.authenticated !== true) {
          setLoginPending(true)
        }
      })
      .catch((cause: unknown) => {
        autoOpenOnUrlRef.current = false
        setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => setBusy(null))
  }, [clearLoginFlow, reload, t])

  useEffect(() => {
    if (!loginPending) return
    let active = true
    let inFlight = false
    let attempts = 0
    const poll = async (): Promise<void> => {
      if (!active || inFlight) return
      attempts += 1
      if (attempts > MAX_LOGIN_POLLS) {
        setLoginPending(false)
        return
      }
      inFlight = true
      try {
        const next = await API.loginStatus()
        if (!active) return
        const safeUrl = isSafeHttpsUrl(next.authUrl) ? next.authUrl : null
        if (safeUrl !== null) {
          setLoginUrl(safeUrl)
          if (next.needsCode === true) {
            setLoginNeedsCode(true)
            setLoginNotice(t.signInLinkReady)
          }
          if (autoOpenOnUrlRef.current) {
            autoOpenOnUrlRef.current = false
            openExternalUrl(safeUrl)
          }
        } else if (next.needsCode === true) {
          setLoginNeedsCode(true)
        }
        if (next.error !== undefined && next.error !== '') {
          clearLoginFlow()
          setLoginNotice(null)
          setError(next.error)
          return
        }
        if (next.authenticated === true) {
          clearLoginFlow()
          setLoginNotice(next.alreadyAuthenticated === true ? t.signInReused : t.signInCompleted)
          await reload()
          props.onModelChange?.()
          props.loadModelDirectory?.()
          return
        }
        if (next.pending === false) {
          clearLoginFlow()
          await reload()
        }
      } catch {
        // Keep polling across transient network hiccups until cancelled or capped.
      } finally {
        inFlight = false
      }
    }
    const timer = setInterval(() => { void poll() }, LOGIN_POLL_INTERVAL_MS)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [clearLoginFlow, loginPending, props, reload, t])

  const submitLoginCode = useCallback(() => {
    const trimmed = authCode.trim()
    if (trimmed === '') return
    setBusy('login-code')
    setError(null)
    void API.submitLoginCode(trimmed)
      .then((next) => {
        clearLoginFlow()
        setStatus(next)
        syncEnabled(next.enabledModelIds)
        setBinaryPath(next.binary.path ?? '')
        setLoginNotice(t.signInCompleted)
        props.onModelChange?.()
        props.loadModelDirectory?.()
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(null))
  }, [authCode, clearLoginFlow, props, setBusy, setError, setStatus, syncEnabled, t])

  const cancelSignIn = useCallback(() => {
    clearLoginFlow()
    setLoginNotice(null)
    void API.cancelLogin().catch(() => undefined)
  }, [clearLoginFlow])

  const copyLoginUrl = useCallback(() => {
    if (loginUrl === null || typeof navigator === 'undefined' || navigator.clipboard === undefined) return
    void navigator.clipboard.writeText(loginUrl)
      .then(() => {
        setLinkCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setLinkCopied(false), 2_000)
      })
      .catch(() => undefined)
  }, [loginUrl])

  const signOut = useCallback(() => {
    if (typeof window !== 'undefined' && !window.confirm(t.signOutConfirm)) return
    clearLoginFlow()
    setLoginNotice(null)
    void run('logout', () => API.logout())
  }, [clearLoginFlow, run, t])

  const saveBinaryPath = useCallback(() => {
    void run('binary', () => API.update({ binaryPath: binaryPath.trim() === '' ? null : binaryPath.trim() }))
  }, [run, binaryPath])

  const resetBinaryPath = useCallback(() => {
    void run('binary', async () => {
      const result = await API.update({ binaryPath: null })
      setBinaryPath('')
      return result
    })
  }, [run])

  return (
    <div>
      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.title}</h3>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="dsha-btn"
              disabled={busy !== null}
              onClick={() => {
                setBusy('doctor')
                setError(null)
                void API.doctor()
                  .then((report) => setDoctor(report))
                  .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
                  .finally(() => setBusy(null))
              }}
            >
              {busy === 'doctor' ? t.doctorRunning : t.runDoctor}
            </button>
            <button className="dsha-btn" disabled={busy !== null} onClick={() => void run('refresh', () => API.refresh())}>
              {busy === 'refresh' ? t.catalogSyncing : t.refreshStatus}
            </button>
          </div>
        </div>
        <p className="dsha-notice">{t.pageDesc}</p>
        {status !== null && !status.enabled && (
          <p className="dsha-notice">{t.disabledHint}</p>
        )}
        {/* Keep compliance prose collapsed in the DOM so it remains readable without crowding actions. */}
        <OAuthMoreNotes prefix="dshagy" summary={t.complianceSummary} paragraphs={[t.complianceNotice]} />
        {status?.routeConflict !== undefined && (
          <p className="dsha-notice">{t.routeConflict.replace('{detail}', status.routeConflict)}</p>
        )}
        {error !== null && (
          <p className="dsha-notice" style={{ color: 'var(--dsha-danger, #c0392b)' }}>
            {t.error.replace('{detail}', error)}
          </p>
        )}
        {doctor !== null && (
          <div className="dsha-pref-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
            <strong>{t.doctorTitle}</strong>
            {doctor.steps.map((step) => (
              <p key={step.id} className="dsha-muted" style={{ fontSize: 12 }}>
                {step.ok ? 'OK' : 'FAIL'} · {step.id} · {step.detail}
              </p>
            ))}
          </div>
        )}
      </div>

      {status?.recovery !== undefined && (
        <div className="dsha-group">
          <div className="dsha-grouphead">
            <h3>{t.recoverySection}</h3>
          </div>
          <InfoRow
            label={t.recoveryOutcomeLabel}
            value={status.recovery.outcome === 'restored'
              ? t.recoveryRestored
              : status.recovery.outcome === 'interrupted' ? t.recoveryInterrupted : t.recoveryReplayed}
          />
          <InfoRow
            label={t.recoverySourceLabel}
            value={status.recovery.source === 'replay' ? t.recoverySourceHistory : t.recoverySourceSession}
          />
          <p className="dsha-muted">
            {status.recovery.outcome === 'restored'
              ? t.recoveryRestoredHint
              : status.recovery.outcome === 'interrupted'
                ? t.recoveryInterruptedHint
                : t.recoveryReplayedHint}
          </p>
        </div>
      )}

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.binarySection}</h3>
        </div>
        {status !== null && (
          <InfoRow
            label={t.binarySourceLabel}
            value={status.enabled ? (
              <>
                {status.binary.kind === 'local-cli' && t.binaryKindLocal}
                {status.binary.kind === 'configured' && t.binaryKindConfigured}
                {status.binary.kind === 'downloaded' && t.binaryKindDownloaded}
                {status.binary.kind === 'missing' && t.binaryKindMissing}
                {status.binary.version !== undefined && ' · ' + status.binary.version}
              </>
            ) : t.binaryDisabled}
          />
        )}
        {status?.binary.error !== undefined && (
          <p className="dsha-notice">{status.binary.error}</p>
        )}
        <div className="dsha-pref-row">
          <span className="dsha-label">{t.binaryPathLabel}</span>
          {/* Right-aligned like every other value on this card: the control block
              takes the remaining width and pins itself to the right edge, and the
              input grows inside it instead of sitting flush against the label. */}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginLeft: 'auto', flex: '0 1 520px' }}>
            <input
              className="dsha-input"
              style={{ flex: '1 1 260px', minWidth: 180 }}
              value={binaryPath}
              placeholder={t.binaryPathPlaceholder}
              disabled={busy !== null}
              onChange={(event) => setBinaryPath(event.target.value)}
            />
            <button className="dsha-btn" disabled={busy !== null} onClick={saveBinaryPath}>
              {t.binaryPathSave}
            </button>
            <button className="dsha-btn" disabled={busy !== null} onClick={resetBinaryPath}>
              {t.binaryPathReset}
            </button>
          </div>
        </div>
        <OAuthMoreNotes
          prefix="dshagy"
          summary={t.binaryHintSummary}
          paragraphs={[status !== null && !status.enabled ? t.disabledHint : status?.binary.kind === 'missing' ? t.binaryMissingHint : t.binaryPathPlaceholder]}
        />
      </div>

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.authSection}</h3>
          <div style={{ display: 'flex', gap: 8 }}>
            {auth?.authenticated === true && (
              <button className="dsha-btn" disabled={busy !== null} onClick={signOut}>
                {busy === 'logout' ? t.signOutRunning : t.signOut}
              </button>
            )}
            <button
              className="dsha-btn"
              disabled={busy !== null}
              onClick={() => signIn({ mode: 'terminal' })}
            >
              {t.signInWithLink}
            </button>
            <button
              className="dsha-btn dsha-btn-primary"
              disabled={busy !== null}
              onClick={() => signIn(auth?.authenticated === true ? { relogin: true } : {})}
            >
              {busy === 'login' ? t.signInStarting : auth?.authenticated === true ? t.signInAgain : t.signIn}
            </button>
          </div>
        </div>
        {/* A disabled line skips CLI auth probing, so show a neutral badge instead of reporting signed-out. */}
        <InfoRow
          label={t.statusLabel}
          value={status !== null && !status.enabled
            ? <span className="dsha-badge">{t.authDisabled}</span>
            : <span className={`dsha-badge ${auth?.authenticated === true ? 'active' : 'danger'}`}>{auth?.authenticated === true ? t.signedIn : t.signedOut}</span>}
        />
        <InfoRow label={t.tierLabel} value={tier === undefined ? t.tierUnknown : tier.name} />
        {loginNotice !== null && (
          <p className="dsha-notice" style={{ color: 'var(--dsha-success, #10b981)' }}>{loginNotice}</p>
        )}
        {loginPending && !loginNeedsCode && loginUrl === null && (
          <div className="dshagy-login-actions" style={{ margin: '6px 0 8px' }}>
            <button
              type="button"
              className="dsha-btn"
              disabled={busy !== null}
              onClick={() => signIn({ mode: 'terminal' })}
            >
              {t.signInFallbackLink}
            </button>
            <button
              type="button"
              className="dsha-btn"
              disabled={busy !== null}
              onClick={cancelSignIn}
            >
              {t.signInCancel}
            </button>
          </div>
        )}
        {(loginUrl !== null || loginNeedsCode) && (
          <div className="dshagy-login-panel" data-dsh-part="antigravity-login-panel">
            {loginUrl !== null && (
              <>
                <div className="dshagy-login-actions">
                  <a
                    className="dsha-btn dsha-btn-primary dshagy-login-link"
                    href={loginUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t.signInOpenPage}
                  </a>
                  <button type="button" className="dsha-btn" onClick={copyLoginUrl}>
                    {linkCopied ? t.signInLinkCopied : t.signInCopyLink}
                  </button>
                  {!loginNeedsCode && (
                    <button type="button" className="dsha-btn" disabled={busy !== null} onClick={cancelSignIn}>
                      {t.signInCancel}
                    </button>
                  )}
                </div>
                <div className="dshagy-login-url" title={loginUrl}>{loginUrl}</div>
              </>
            )}
            {loginNeedsCode && (
              <div className="dshagy-login-code">
                <input
                  className="dsha-input"
                  style={{ flex: '1 1 260px', minWidth: 180 }}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={authCode}
                  placeholder={t.signInCodePlaceholder}
                  aria-label={t.signInCodePlaceholder}
                  disabled={busy !== null}
                  onChange={(event) => setAuthCode(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                    event.preventDefault()
                    submitLoginCode()
                  }}
                />
                <button
                  type="button"
                  className="dsha-btn dsha-btn-primary"
                  disabled={busy !== null || authCode.trim() === ''}
                  onClick={submitLoginCode}
                >
                  {busy === 'login-code' ? t.signInCodeSubmitting : t.signInCodeSubmit}
                </button>
                <button
                  type="button"
                  className="dsha-btn"
                  disabled={busy !== null}
                  onClick={cancelSignIn}
                >
                  {t.signInCancel}
                </button>
              </div>
            )}
          </div>
        )}
        <OAuthMoreNotes prefix="dshagy" summary={t.signInHintSummary} paragraphs={[t.signInHint, t.signInHeadless]} />
      </div>

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.modelsSection}</h3>
          <button className="dsha-btn" disabled={busy !== null} onClick={() => void run('catalog', () => API.refresh())}>
            {busy === 'catalog' ? t.catalogSyncing : t.catalogSync}
          </button>
        </div>
        <p className="dsha-muted" style={{ fontSize: 12 }}>{t.modelsHint}</p>
        {status !== null && status.catalogSynced === false && models.length > 0 && (
          <p className="dsha-muted" style={{ fontSize: 12 }}>{t.catalogStale}</p>
        )}
        {status !== null && models.length === 0 && (
          <div className="dsha-empty">{t.catalogNeverSynced}</div>
        )}
        {/* Nothing selected is NOT nothing synced: the checklist below stays
            rendered so the user can pick models again, and this line says why the
            picker is empty in the meantime. */}
        {status !== null && models.length > 0 && enabled !== null && enabled.size === 0 && (
          <p className="dsha-notice">{t.noneSelected}</p>
        )}
        {status !== null && models.length > 0 && (
          <>
            <p className="dsha-muted" style={{ fontSize: 12 }}>
              {t.modelCount.replace('{count}', String(models.length))}
            </p>
            <ModelChecklist
              items={models.map((model) => ({
                id: model.id,
                name: model.name,
                hint: model.efforts.length === 0
                  ? undefined
                  : t.effortLabels.replace('{levels}', model.efforts.join(' / ')),
                enabled: isModelEnabled(model.id),
              }))}
              busy={busy !== null}
              onToggle={(id, value) => toggleModel(id, value)}
              onToggleAll={(value) => setAllModels(value)}
              onToggleGroup={setModelGroup}
              groupByVendor
              labels={{ selectAll: t.selectAll, clearAll: t.unselectAll, list: t.modelsSection }}
            />
          </>
        )}
      </div>

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.enhanced}</h3>
        </div>
        <PrefSelectRow
          label={t.defaultReasoningEffort}
          hint={t.defaultReasoningEffortHint}
          value={status?.defaultReasoningEffort ?? ''}
          disabled={busy !== null}
          options={[
            { value: '', label: t.defaultEffortAuto },
            ...reasoningLevels(models).map((level) => ({ value: level, label: level })),
          ]}
          onChange={(value) => { void run('effort', () => API.update({ defaultReasoningEffort: value === '' ? null : value })) }}
        />
        <div className="dsha-pref-row">
          <span className="dsha-label">{t.streamIdleTimeoutMs}</span>
          <input
            key={status?.streamIdleTimeoutMs ?? 120_000}
            className="dsha-input"
            style={{ marginLeft: 'auto', width: 150, textAlign: 'right' }}
            type="number"
            min={1}
            max={MAX_IDLE_TIMEOUT_MS}
            step={1000}
            defaultValue={status?.streamIdleTimeoutMs ?? 120_000}
            disabled={busy !== null}
            title={t.streamIdleTimeoutHint}
            onBlur={(event) => {
              const value = Number(event.currentTarget.value)
              if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_IDLE_TIMEOUT_MS || value === status?.streamIdleTimeoutMs) return
              void run('idle-timeout', () => API.update({ streamIdleTimeoutMs: value }))
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </div>
        <PrefSelectRow
          label={t.permissionPolicy}
          hint={t.permissionPolicyHint}
          value={status?.permissionPolicy ?? 'allow'}
          disabled={busy !== null}
          options={[
            { value: 'allow', label: t.permissionPolicyAllow },
            { value: 'reject', label: t.permissionPolicyReject },
          ]}
          onChange={(value) => { void run('permission', () => API.update({ permissionPolicy: value === 'allow' ? 'allow' : 'reject' })) }}
        />
        <PrefSelectRow
          label={t.nativeTools}
          hint={t.nativeToolsHint}
          value={status?.nativeToolPolicy ?? 'cancel'}
          disabled={busy !== null}
          options={[
            { value: 'cancel', label: t.nativeToolsCancel },
            { value: 'allow', label: t.nativeToolsAllow },
          ]}
          onChange={(value) => { void run('nativeTools', () => API.update({ nativeToolPolicy: value === 'cancel' ? 'cancel' : 'allow' })) }}
        />
        {status !== null && (
          <InfoRow
            label={t.collaborationLabel}
            value={!status.enabled ? t.collaborationLineDisabled : policiesAllow ? t.collaborationOn : t.collaborationOff}
          />
        )}
        {/* An unmet condition locks Auto off, but a stored "on" stays switchable so it can always be turned off.
            Before the first status arrives nothing is known, so only the neutral description is shown. */}
        <PrefSelectRow
          label={t.autoMode}
          hint={status === null || collaborating
            ? t.autoModeHint
            : !status.enabled
              ? (autoModeOn ? t.autoModeDisabledOnHint : t.autoModeDisabledHint)
              : autoModeOn ? t.autoModeInactiveHint : t.autoModeUnavailableHint}
          value={autoModeOn ? 'on' : 'off'}
          disabled={busy !== null || (!collaborating && !autoModeOn)}
          options={collaborating || autoModeOn
            ? [{ value: 'off', label: t.autoModeOff }, { value: 'on', label: t.autoModeOn }]
            : [{ value: 'off', label: status === null ? t.autoModeOff : t.autoModeUnavailable }]}
          onChange={(value) => {
            const next = value === 'on'
            if (next === autoModeOn || (next && !collaborating)) return
            void run('autoMode', () => API.update({ autoMode: next }))
          }}
        />
      </div>

      {activity !== undefined && activity !== null && (
        <div className="dsha-group" data-dsh-part="antigravity-tool-activity">
          <div className="dsha-grouphead">
            <h3>{t.activitySection}</h3>
          </div>
          <p className="dsha-muted" style={{ fontSize: 12 }}>{t.activityScope}</p>
          {activityCount(activity.bridge) + activityCount(activity.native) + activityCount(activity.unknown) === 0
            ? <div className="dsha-empty">{t.activityNone}</div>
            : (
              <>
                <InfoRow label={t.activityBridgeLabel} value={String(activityCount(activity.bridge))} />
                <InfoRow label={t.activityNativeLabel} value={String(activityCount(activity.native))} />
                {activityCount(activity.unknown) > 0 && (
                  <InfoRow label={t.activityUnknownLabel} value={String(activityCount(activity.unknown))} />
                )}
                <InfoRow label={t.activityReadsLabel} value={String(activityCount(activity.reads))} />
                <InfoRow label={t.activityDeniedLabel} value={String(activityCount(activity.denied))} />
              </>
            )}
          {activity.autoMode !== undefined && (
            <InfoRow
              label={t.activityAutoLabel}
              value={activity.autoMode === 'active'
                ? t.activityAutoActive
                : activity.autoMode === 'rejected' ? t.activityAutoUnconfirmed : t.activityAutoUnavailable}
            />
          )}
          {activity.truncated === true && <p className="dsha-notice">{t.activityTruncated}</p>}
          <OAuthMoreNotes prefix="dshagy" summary={t.activityHintSummary} paragraphs={[t.activityHint]} />
        </div>
      )}

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.usageSection}</h3>
        </div>
        {usage === undefined
          ? <div className="dsha-empty">{t.usageNone}</div>
          : (
            <>
              <InfoRow label={t.usageInputLabel} value={formatTokens(usage.inputTokens)} />
              <InfoRow label={t.usageOutputLabel} value={formatTokens(usage.outputTokens)} />
              {usage.cacheReadTokens !== undefined && <InfoRow label={t.usageCacheLabel} value={formatTokens(usage.cacheReadTokens)} />}
              {usage.cacheWriteTokens !== undefined && <InfoRow label={t.usageCacheWriteLabel} value={formatTokens(usage.cacheWriteTokens)} />}
              {usage.durationMs !== undefined && <InfoRow label={t.usageDurationLabel} value={`${(usage.durationMs / 1000).toFixed(1)}s`} />}
            </>
          )}
        {status?.occupancy !== undefined && (
          <InfoRow
            label={t.occupancyLabel}
            value={t.occupancyDetail
              .replace('{used}', formatTokens(status.occupancy.used))
              .replace('{size}', formatTokens(status.occupancy.size))}
          />
        )}
        <OAuthMoreNotes prefix="dshagy" summary={t.usageHintSummary} paragraphs={[t.usageHint]} />
      </div>

      <LineProxySection line="antigravity-acp" />

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.scopeSection}</h3>
        </div>
        <p className="dsha-muted" style={{ fontSize: 12 }}>{t.scopeSummary}</p>
        <details className="dshagy-details">
          <summary>{t.scopeHintSummary}</summary>
          <ul className="dshagy-boundary">
            <li>{t.scopePrompt}</li>
            <li>{t.scopeHistory}</li>
            <li>{t.scopeTools}</li>
            <li>{t.scopeQuota}</li>
            <li>{t.scopeNetwork}</li>
          </ul>
        </details>
      </div>
    </div>
  )
}

/** Every thinking level any listed model publishes, in first-seen order. */
function reasoningLevels(models: readonly { efforts: readonly string[] }[]): string[] {
  const seen = new Set<string>()
  const levels: string[] = []
  for (const model of models) {
    for (const level of model.efforts) {
      if (seen.has(level)) continue
      seen.add(level)
      levels.push(level)
    }
  }
  return levels
}
