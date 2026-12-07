import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { nextGroupSelection } from '../../common/model-vendors.ts'
import type {
  AntigravityAcpLoginStartRequestDto,
  AntigravityAcpStatusDto,
} from '../../../shared/antigravity-acp-contracts.ts'
import { AntigravityAcpApi } from './api.ts'
import { zh, NS_ANTIGRAVITY_ACP } from './locales.ts'
import { useLineDict } from '../../common/line-locale.ts'

const API = new AntigravityAcpApi()
const LOGIN_POLL_INTERVAL_MS = 2_500
const MAX_LOGIN_POLLS = 72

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

/** A token count short enough to sit on one line. */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1_000) return String(Math.floor(value))
  if (value < 1_000_000) return (value / 1_000).toFixed(value < 10_000 ? 1 : 0) + 'K'
  return (value / 1_000_000).toFixed(1) + 'M'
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
  const [status, setStatus] = useState<AntigravityAcpStatusDto | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [enabled, setEnabled] = useState<Set<string> | null>(null)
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

  const reload = useCallback(async (): Promise<AntigravityAcpStatusDto | null> => {
    try {
      const next = await API.status()
      setStatus(next)
      setEnabled(next.enabledModelIds == null ? null : new Set(next.enabledModelIds))
      setBinaryPath(next.binary.path ?? '')
      return next
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
  }, [])

  const run = useCallback(async (label: string, action: () => Promise<AntigravityAcpStatusDto>) => {
    setBusy(label)
    setError(null)
    try {
      setStatus(await action())
      props.onModelChange?.()
      props.loadModelDirectory?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
    }
  }, [props])

  const t = useLineDict(NS_ANTIGRAVITY_ACP, zh)
  const models = status?.models ?? []
  const auth = status?.auth
  const usage = status?.usage
  const tier = auth?.tier

  const isModelEnabled = useCallback((id: string): boolean => {
    return enabled === null || enabled.has(id)
  }, [enabled])

  const applyEnabled = useCallback((next: string[] | null) => {
    void run('models', async () => {
      const result = await API.update({ enabledModelIds: next })
      setEnabled(result.enabledModelIds == null ? null : new Set(result.enabledModelIds))
      return result
    })
  }, [run])

  const toggleModel = useCallback((id: string, checked: boolean) => {
    if (status === null) return
    const all = status.models ?? []
    const current = all.filter(model => isModelEnabled(model.id)).map(model => model.id)
    const next = checked
      ? [...new Set([...current, id])]
      : current.filter(entry => entry !== id)
    // A full-catalogue selection is stored as null, so models the upstream adds later stay enabled.
    applyEnabled(next.length === all.length ? null : next)
  }, [status, isModelEnabled, applyEnabled])

  const setAllModels = useCallback((selectAll: boolean) => {
    applyEnabled(selectAll ? null : [])
  }, [applyEnabled])

  const setModelGroup = useCallback((ids: string[], checked: boolean) => {
    if (status === null || ids.length === 0) return
    const all = status.models ?? []
    const current = all.filter(model => isModelEnabled(model.id)).map(model => model.id)
    const next = nextGroupSelection(current, ids, checked)
    applyEnabled(next.length === all.length ? null : next)
  }, [status, isModelEnabled, applyEnabled])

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
        setEnabled(next.enabledModelIds == null ? null : new Set(next.enabledModelIds))
        setBinaryPath(next.binary.path ?? '')
        setLoginNotice(t.signInCompleted)
        props.onModelChange?.()
        props.loadModelDirectory?.()
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(null))
  }, [authCode, clearLoginFlow, props, t])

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
        {/* 条款风险不占卡面正文，避免长段免责声明挤掉操作内容；完整原句放在默认收起的
            折叠区里，仍留在 DOM 中，需要时可展开。 */}
        <details className="dshagy-details">
          <summary>{t.complianceSummary}</summary>
          <p>{t.complianceNotice}</p>
        </details>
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
          <div className="dsha-row">
            <span className="dsha-label">{t.recoveryOutcomeLabel}</span>
            <span className="dsha-value">
              {status.recovery.outcome === 'restored'
                ? t.recoveryRestored
                : status.recovery.outcome === 'interrupted'
                  ? t.recoveryInterrupted
                  : t.recoveryReplayed}
            </span>
          </div>
          <div className="dsha-row">
            <span className="dsha-label">{t.recoverySourceLabel}</span>
            <span className="dsha-value">
              {status.recovery.source === 'replay' ? t.recoverySourceHistory : t.recoverySourceSession}
            </span>
          </div>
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
          <div className="dsha-row">
            <span className="dsha-label">{t.binarySourceLabel}</span>
            <span className="dsha-value">
              {/* A disabled line never resolves the executable, so "not found" would
                  be a diagnostic it never ran. The switch explains the empty row. */}
              {status.enabled
                ? (
                    <>
                      {status.binary.kind === 'local-cli' && t.binaryKindLocal}
                      {status.binary.kind === 'configured' && t.binaryKindConfigured}
                      {status.binary.kind === 'downloaded' && t.binaryKindDownloaded}
                      {status.binary.kind === 'missing' && t.binaryKindMissing}
                      {status.binary.version !== undefined && ' · ' + status.binary.version}
                    </>
                  )
                : t.binaryDisabled}
            </span>
          </div>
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
        <details className="dshagy-details">
          <summary>{t.binaryHintSummary}</summary>
          <p>{status !== null && !status.enabled ? t.disabledHint : status?.binary.kind === 'missing' ? t.binaryMissingHint : t.binaryPathPlaceholder}</p>
        </details>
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
        <div className="dsha-row">
          <span className="dsha-label">{t.statusLabel}</span>
          <span className="dsha-value">
            {/* A disabled line answers the status route without probing the official
                CLI, so "not signed in" would be a claim nobody checked. It says so
                instead of showing a red badge for a question it did not ask. */}
            {status !== null && !status.enabled ? (
              <span className="dsha-badge">{t.authDisabled}</span>
            ) : (
              <span className={`dsha-badge ${auth?.authenticated === true ? 'active' : 'danger'}`}>
                {auth?.authenticated === true ? t.signedIn : t.signedOut}
              </span>
            )}
          </span>
        </div>
        <div className="dsha-row">
          <span className="dsha-label">{t.tierLabel}</span>
          <span className="dsha-value">{tier === undefined ? t.tierUnknown : tier.name}</span>
        </div>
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
        <details className="dshagy-details">
          <summary>{t.signInHintSummary}</summary>
          <p>{t.signInHint}</p>
          <p>{t.signInHeadless}</p>
        </details>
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
        <div className="dsha-pref-row">
          <div>
            <strong>{t.defaultReasoningEffort}</strong>
            <p className="dsha-muted">{t.defaultReasoningEffortHint}</p>
          </div>
          <select
            className="dsha-select"
            aria-label={t.defaultReasoningEffort}
            value={status?.defaultReasoningEffort ?? ''}
            disabled={busy !== null}
            onChange={(event) => {
              const value = event.currentTarget.value
              void run('effort', () => API.update({ defaultReasoningEffort: value === '' ? null : value }))
            }}
          >
            <option value="">{t.defaultEffortAuto}</option>
            {reasoningLevels(models).map((level) => (
              <option key={level} value={level}>{level}</option>
            ))}
          </select>
        </div>
        <div className="dsha-pref-row">
          <div>
            <strong>{t.permissionPolicy}</strong>
            <p className="dsha-muted">{t.permissionPolicyHint}</p>
          </div>
          <select
            className="dsha-select"
            aria-label={t.permissionPolicy}
            value={status?.permissionPolicy ?? 'allow'}
            disabled={busy !== null}
            onChange={(event) => {
              const value = event.currentTarget.value === 'allow' ? 'allow' : 'reject'
              void run('permission', () => API.update({ permissionPolicy: value }))
            }}
          >
            <option value="allow">{t.permissionPolicyAllow}</option>
            <option value="reject">{t.permissionPolicyReject}</option>
          </select>
        </div>
        <div className="dsha-pref-row">
          <div>
            <strong>{t.nativeTools}</strong>
            <p className="dsha-muted">{t.nativeToolsHint}</p>
          </div>
          <select
            className="dsha-select"
            aria-label={t.nativeTools}
            value={status?.nativeToolPolicy ?? 'cancel'}
            disabled={busy !== null}
            onChange={(event) => {
              const value = event.currentTarget.value === 'cancel' ? 'cancel' : 'allow'
              void run('nativeTools', () => API.update({ nativeToolPolicy: value }))
            }}
          >
            <option value="cancel">{t.nativeToolsCancel}</option>
            <option value="allow">{t.nativeToolsAllow}</option>
          </select>
        </div>
      </div>

      <div className="dsha-group">
        <div className="dsha-grouphead">
          <h3>{t.usageSection}</h3>
        </div>
        {usage === undefined
          ? <div className="dsha-empty">{t.usageNone}</div>
          : <>
            <div className="dsha-row">
              <span className="dsha-label">{t.usageInputLabel}</span>
              <span className="dsha-value">{formatTokens(usage.inputTokens)}</span>
            </div>
            <div className="dsha-row">
              <span className="dsha-label">{t.usageOutputLabel}</span>
              <span className="dsha-value">{formatTokens(usage.outputTokens)}</span>
            </div>
            {usage.cacheReadTokens !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.usageCacheLabel}</span>
                <span className="dsha-value">{formatTokens(usage.cacheReadTokens)}</span>
              </div>
            )}
            {usage.cacheWriteTokens !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.usageCacheWriteLabel}</span>
                <span className="dsha-value">{formatTokens(usage.cacheWriteTokens)}</span>
              </div>
            )}
            {usage.durationMs !== undefined && (
              <div className="dsha-row">
                <span className="dsha-label">{t.usageDurationLabel}</span>
                <span className="dsha-value">{(usage.durationMs / 1000).toFixed(1)}s</span>
              </div>
            )}
          </>}
        {status?.occupancy !== undefined && (
          <div className="dsha-row">
            <span className="dsha-label">{t.occupancyLabel}</span>
            <span className="dsha-value">
              {t.occupancyDetail
                .replace('{used}', formatTokens(status.occupancy.used))
                .replace('{size}', formatTokens(status.occupancy.size))}
            </span>
          </div>
        )}
        <details className="dshagy-details">
          <summary>{t.usageHintSummary}</summary>
          <p>{t.usageHint}</p>
        </details>
      </div>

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
