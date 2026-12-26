/** Manual and automatic npm updates. Only the local status route is read on mount; npm checks remain explicit or scheduled by the Host. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ApiEnvelope } from '../../shared/contracts.ts'
import { UPDATE_APPLY_PATH, UPDATE_AUTO_PATH, UPDATE_CHECK_PATH, UPDATE_PACKAGE_NAME, updateAddCommand } from '../../shared/update-contracts.ts'
import type { UpdateApplyDto, UpdateAutoPatchDto, UpdateAutoStatusDto, UpdateCheckDto, UpdateFailureDto, UpdateOutcomeDto, UpdateRollback } from '../../shared/update-contracts.ts'
import { formatPoolLabel } from '../common/account-pool-labels.ts'
import { formatDate } from '../common/format.ts'
import type { NS } from '../providers/codex-chatgpt/locales.ts'

type Translate = PropsLocale<typeof NS>['t']

interface Props {
  t: Translate
}

type Phase = 'idle' | 'checking' | 'checked' | 'applying' | 'applied'

const REFRESH_SVG = '<svg class="dsh-hub-update-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33"/><path d="M14 2v3.33h-3.33"/></svg>'
const AUTO_UPDATE_SVG = '<svg class="dsh-hub-update-settings-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h5M11.5 4h2M2.5 8h1.5M7.5 8h6M2.5 12h4M10 12h3.5"/><circle cx="9.5" cy="4" r="1.5"/><circle cx="5.5" cy="8" r="1.5"/><circle cx="8.25" cy="12" r="1.5"/></svg>'

class UpdateRequestError extends Error {
  constructor(
    readonly code: string | null,
    message: string,
    readonly rollback?: UpdateRollback,
    readonly restoredVersion?: string,
  ) {
    super(message)
    this.name = 'UpdateRequestError'
  }
}

async function readEnvelope<T>(response: Response): Promise<T> {
  const envelope = await response.json() as ApiEnvelope<T>
  if (!response.ok || !envelope.ok) throw new Error(envelope.ok ? `Request failed (${response.status})` : envelope.error.message)
  return envelope.value
}

async function fetchCheck(): Promise<UpdateCheckDto> {
  return readEnvelope<UpdateCheckDto>(await fetch(UPDATE_CHECK_PATH, { credentials: 'same-origin' }))
}

function normalizeAutoStatus(value: UpdateAutoStatusDto): UpdateAutoStatusDto {
  const outcome = value.outcome as Partial<UpdateOutcomeDto> | null | undefined
  return {
    ...value,
    trigger: value.trigger ?? null,
    current: value.current ?? null,
    latest: value.latest ?? null,
    target: value.target ?? null,
    registryUsed: value.registryUsed ?? null,
    registryIsDefault: value.registryIsDefault ?? false,
    checkedAt: value.checkedAt ?? null,
    finishedAt: value.finishedAt ?? null,
    outcome: outcome !== null && outcome !== undefined && typeof outcome.code === 'string'
      ? outcome as UpdateOutcomeDto : null,
  }
}

async function fetchAuto(): Promise<UpdateAutoStatusDto> {
  const value = await readEnvelope<UpdateAutoStatusDto>(await fetch(UPDATE_AUTO_PATH, { credentials: 'same-origin' }))
  if (typeof value !== 'object' || value === null || typeof value.settings !== 'object' || value.settings === null
    || typeof value.settings.enabled !== 'boolean' || typeof value.phase !== 'string') {
    throw new Error('The Host returned an invalid automatic update status.')
  }
  return normalizeAutoStatus(value)
}

async function postAuto(patch: UpdateAutoPatchDto): Promise<UpdateAutoStatusDto> {
  const response = await fetch(UPDATE_AUTO_PATH, {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
  })
  const body = await response.json() as { ok: true; value: UpdateAutoStatusDto } | UpdateFailureDto
  if (!body.ok) throw new UpdateRequestError(body.error.code, body.error.message)
  if (!response.ok) throw new UpdateRequestError(null, `Request failed (${response.status})`)
  return normalizeAutoStatus(body.value)
}

async function postApply(): Promise<UpdateApplyDto> {
  const response = await fetch(UPDATE_APPLY_PATH, { method: 'POST', credentials: 'same-origin' })
  const body = await response.json() as { ok: true; value: UpdateApplyDto } | UpdateFailureDto
  if (!body.ok) throw new UpdateRequestError(body.error.code, body.error.message, body.error.rollback, body.error.restoredVersion)
  if (!response.ok) throw new UpdateRequestError(null, `Request failed (${response.status})`)
  return body.value
}

function appliedText(applied: UpdateApplyDto, t: Translate): string {
  const key = applied.restartRequired
    ? applied.removedFirst ? 'hubUpdateInstalledReplaced' : 'hubUpdateInstalled'
    : applied.removedFirst ? 'hubUpdateInstalledReplacedLive' : 'hubUpdateInstalledLive'
  return formatPoolLabel(t(key), { version: applied.installed })
}

function failureText(failure: unknown, t: Translate): string {
  if (!(failure instanceof UpdateRequestError)) return failure instanceof Error ? failure.message : String(failure)
  if (failure.rollback === 'restored') {
    return `${formatPoolLabel(t('hubUpdateFailedRestored'), { version: failure.restoredVersion ?? '' })} ${failure.message}`
  }
  if (failure.rollback === 'failed') return `${t('hubUpdateFailedRollbackFailed')}: ${failure.message}`
  if (failure.rollback === 'skipped') return `${t('hubUpdateFailedRollbackSkipped')}: ${failure.message}`
  if (failure.code === 'unsupported-install') return t('hubUpdateUnsupportedInstall')
  return failure.message
}

function settingsFailureText(failure: unknown, t: Translate): string {
  if (failure instanceof UpdateRequestError) {
    if (failure.code === 'invalid-settings') return t('hubUpdateAutoRegistryInvalid')
    if (failure.code === 'auto-unavailable') return t('hubUpdateAutoUnavailable')
  }
  return failure instanceof Error ? failure.message : String(failure)
}

function statusOf(check: UpdateCheckDto, applied: UpdateApplyDto | null, t: Translate): { text: string; danger: boolean } | null {
  if (applied !== null) return { text: appliedText(applied, t), danger: false }
  if (check.reason === 'registry-unreachable') return { text: t('hubUpdateCheckFailed'), danger: true }
  if (check.current === null) return { text: formatPoolLabel(t('hubUpdateLatestWithUnknownCurrent'), { version: check.latest ?? '' }), danger: false }
  if (check.reason === 'latest-unavailable' || check.reason === 'not-a-bundle') return { text: t('hubUpdateAutoNoLatest'), danger: true }
  if (check.reason === 'compatibility-unavailable') return { text: t('hubUpdateCompatibilityUnavailable'), danger: true }
  if (!check.updateAvailable) return { text: formatPoolLabel(t('hubUpdateUpToDate'), { version: check.current }), danger: false }
  const values = { version: check.latest ?? '', current: check.current }
  if (check.canApply) return { text: formatPoolLabel(t('hubUpdateAvailable'), values), danger: false }
  if (check.reason === 'development-install') return { text: formatPoolLabel(t('hubUpdateDevelopmentInstall'), values), danger: false }
  if (check.reason === 'unsupported-install') return { text: t('hubUpdateUnsupportedInstall'), danger: true }
  if (check.reason === 'exempted-target') return { text: formatPoolLabel(t('hubUpdateExempted'), values), danger: true }
  if (check.reason === 'plugin-manager-missing') return { text: formatPoolLabel(t('hubUpdatePluginManagerMissing'), values), danger: false }
  if (check.reason === 'incompatible-target') return { text: formatPoolLabel(t('hubUpdateIncompatible'), values), danger: true }
  if (check.reason === 'prerelease-target') return { text: formatPoolLabel(t('hubUpdatePrerelease'), values), danger: false }
  if (check.reason === 'deprecated-target') return { text: formatPoolLabel(t('hubUpdateDeprecated'), values), danger: true }
  return { text: formatPoolLabel(t('hubUpdateManualOnly'), values), danger: false }
}

interface AutoStatus {
  text: string
  danger: boolean
  /** Shown in the header without opening the panel: the user has to act on it or know about it. */
  attention: boolean
  recovery: string | null
}

function routine(text: string): AutoStatus {
  return { text, danger: false, attention: false, recovery: null }
}

function notice(text: string): AutoStatus {
  return { text, danger: false, attention: true, recovery: null }
}

function warning(text: string, recovery: string | null = null): AutoStatus {
  return { text, danger: true, attention: true, recovery }
}

function automaticWarning(auto: UpdateAutoStatusDto, text: string, recovery: string | null = null): AutoStatus | null {
  if (auto.trigger !== 'manual' && !auto.settings.enabled) return null
  return warning(text, recovery)
}

function withDetail(text: string, detail: string | undefined): string {
  return detail === undefined ? text : `${text}: ${detail}`
}

function incompatibleText(outcome: UpdateOutcomeDto, version: string, t: Translate): string {
  if (outcome.localDshVersion === undefined || outcome.requirements === undefined) {
    return formatPoolLabel(t('hubUpdateIncompatible'), { version })
  }
  const requirements = outcome.requirements.map((requirement) => requirement.replace(/^engines\.dsh:\s*/, 'DSH ')).join(', ')
  return formatPoolLabel(t('hubUpdateAutoIncompatible'), { version, runtime: outcome.localDshVersion, requirements })
}

function autoStatusOf(auto: UpdateAutoStatusDto, t: Translate): AutoStatus | null {
  const manual = auto.trigger === 'manual'
  if (auto.phase === 'checking') return routine(t(manual ? 'hubUpdateChecking' : 'hubUpdateAutoChecking'))
  if (auto.phase === 'updating') {
    return manual ? routine(t('hubUpdateApplying')) : notice(formatPoolLabel(t('hubUpdateAutoUpdating'), { version: auto.target ?? '' }))
  }
  const outcome = auto.outcome ?? null
  if (outcome === null) return null
  // Older Hosts could omit the entire outcome when no update had run; that is not a failure.
  if (typeof outcome.code !== 'string') return null
  const version = outcome.to ?? auto.target ?? ''
  if (auto.phase === 'interrupted' || outcome.code === 'rollback-failed' || outcome.code === 'outcome-unknown') {
    return warning(
      withDetail(t('hubUpdateAutoRecovery'), auto.phase === 'interrupted' ? undefined : outcome.message),
      outcome.from === null ? null : updateAddCommand(`${UPDATE_PACKAGE_NAME}@${outcome.from}`),
    )
  }
  switch (outcome.code) {
    case 'updated': return routine(formatPoolLabel(t(manual ? 'hubUpdateInstalledLive' : 'hubUpdateAutoUpdated'), { version }))
    case 'restart-required': return notice(formatPoolLabel(t(manual ? 'hubUpdateInstalled' : 'hubUpdateAutoRestart'), { version }))
    case 'up-to-date': return routine(formatPoolLabel(t(manual ? 'hubUpdateUpToDate' : 'hubUpdateAutoUpToDate'), { version: auto.current ?? version }))
    case 'network-error': {
      const status = automaticWarning(auto, t(manual || !auto.settings.enabled ? 'hubUpdateCheckFailed' : 'hubUpdateAutoNetwork'))
      return status === null ? null : { ...status, attention: false }
    }
    case 'prerelease': return routine(formatPoolLabel(t('hubUpdatePrerelease'), { version }))
    case 'cancelled': return routine(t('hubUpdateAutoCancelled'))
    case 'latest-unavailable':
    case 'not-a-bundle': return routine(t('hubUpdateAutoNoLatest'))
    case 'incompatible': return automaticWarning(auto, incompatibleText(outcome, version, t))
    case 'exempted': return automaticWarning(auto, formatPoolLabel(t('hubUpdateExempted'), { version }))
    case 'compatibility-unavailable': return automaticWarning(auto, t('hubUpdateCompatibilityUnavailable'))
    case 'deprecated': return automaticWarning(auto, formatPoolLabel(t('hubUpdateDeprecated'), { version }))
    case 'quarantined': return automaticWarning(auto, formatPoolLabel(t('hubUpdateAutoQuarantined'), { version }))
    case 'sessions-active': {
      if (!auto.settings.enabled) return routine(t('hubUpdateAutoCancelled'))
      const key = typeof outcome.activeSessions === 'number' && outcome.activeSessions > 0 ? 'hubUpdateAutoSessionsActive' : 'hubUpdateAutoSessionsWaiting'
      return notice(formatPoolLabel(t(key), { version, count: outcome.activeSessions ?? 0 }))
    }
    case 'activity-unavailable': return auto.settings.enabled
      ? notice(formatPoolLabel(t('hubUpdateAutoActivityUnavailable'), { version }))
      : routine(t('hubUpdateAutoCancelled'))
    case 'overridden': return automaticWarning(auto, t('hubUpdateAutoOverridden'))
    case 'automatic-unavailable': return automaticWarning(auto, t('hubUpdateAutoUnavailable'))
    case 'install-failed': return automaticWarning(auto, withDetail(
      outcome.rollback === 'restored'
        ? formatPoolLabel(t('hubUpdateFailedRestored'), { version: outcome.restoredVersion ?? outcome.from ?? '' })
        : t('hubUpdateFailed'),
      outcome.message,
    ))
  }
  // Mixed-version reloads can expose a newer outcome code; keep the settings page mounted.
  const exhaustive: never = outcome.code
  void exhaustive
  return warning(withDetail(t('hubUpdateFailed'), outcome.message))
}

export function UpdateCheck({ t }: Props): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>('idle')
  const [check, setCheck] = useState<UpdateCheckDto | null>(null)
  const [applied, setApplied] = useState<UpdateApplyDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [auto, setAuto] = useState<UpdateAutoStatusDto | null>(null)
  const [autoError, setAutoError] = useState<string | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [registryDraft, setRegistryDraft] = useState('')
  const registryDirty = useRef(false)
  const checkGeneration = useRef(0)
  const autoRequestGeneration = useRef(0)
  const autoRef = useRef<UpdateAutoStatusDto | null>(null)

  const adoptAuto = useCallback((value: UpdateAutoStatusDto) => {
    const previous = autoRef.current
    if (previous !== null && previous.settings.registry !== value.settings.registry) {
      checkGeneration.current += 1
      setCheck(null)
      setApplied(null)
      setError(null)
      setPhase('idle')
    }
    autoRef.current = value
    setAuto(value)
    if (!registryDirty.current) setRegistryDraft(value.settings.registry ?? '')
  }, [])

  useEffect(() => {
    let active = true
    const load = async (): Promise<void> => {
      const generation = ++autoRequestGeneration.current
      try {
        const value = await fetchAuto()
        if (!active || generation !== autoRequestGeneration.current) return
        adoptAuto(value)
        setAutoError(null)
      } catch (failure) {
        if (active && generation === autoRequestGeneration.current) setAutoError(failure instanceof Error ? failure.message : String(failure))
      }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, 10_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [adoptAuto])

  const autoBusy = saving || auto?.phase === 'checking' || auto?.phase === 'updating'
  const busy = phase === 'checking' || phase === 'applying' || autoBusy
  const canOfferApply = applied === null && check !== null && check.updateAvailable && check.canApply
  const autoUnavailable = auto === null || auto.installKind !== 'registry' || auto.capability !== 'native'

  const runCheck = useCallback(async (): Promise<void> => {
    const generation = ++checkGeneration.current
    setPhase('checking')
    setError(null)
    setApplied(null)
    try {
      const value = await fetchCheck()
      if (generation !== checkGeneration.current) return
      setCheck(value)
      setPhase('checked')
    } catch (failure) {
      if (generation !== checkGeneration.current) return
      setCheck(null)
      setError(failure instanceof Error ? failure.message : String(failure))
      setPhase('idle')
    }
  }, [])

  const runApply = useCallback(async (): Promise<void> => {
    setPhase('applying')
    setError(null)
    let value: UpdateApplyDto
    try {
      value = await postApply()
    } catch (failure) {
      setError(failureText(failure, t))
      setPhase('checked')
      return
    }
    setApplied(value)
    setPhase('applied')
    try {
      const generation = ++autoRequestGeneration.current
      const status = await fetchAuto()
      if (generation === autoRequestGeneration.current) adoptAuto(status)
    } catch (failure) {
      setAutoError(failure instanceof Error ? failure.message : String(failure))
    }
  }, [adoptAuto, t])

  const saveSettings = useCallback(async (patch: UpdateAutoPatchDto): Promise<void> => {
    autoRequestGeneration.current += 1
    setSaving(true)
    setSettingsError(null)
    try {
      const value = await postAuto(patch)
      checkGeneration.current += 1
      setCheck(null)
      setApplied(null)
      setError(null)
      setPhase('idle')
      if (patch.registry !== undefined) registryDirty.current = false
      adoptAuto(value)
    } catch (failure) {
      setSettingsError(settingsFailureText(failure, t))
    } finally {
      setSaving(false)
    }
  }, [adoptAuto, t])

  const label = phase === 'checking' || auto?.phase === 'checking'
    ? t('hubUpdateChecking')
    : phase === 'applying' || auto?.phase === 'updating'
      ? t('hubUpdateApplying')
      : canOfferApply ? formatPoolLabel(t('hubUpdateApply'), { version: check?.latest ?? '' }) : t('hubUpdateCheck')
  const status = check === null ? null : statusOf(check, applied, t)
  const automatic = auto === null ? null : autoStatusOf(auto, t)
  const applyFailed = phase === 'checked' && error !== null
  const alreadyOnRow = auto?.trigger === 'manual' && (applied !== null || applyFailed)
  const headerNotice = automatic?.attention === true && !alreadyOnRow ? automatic : null
  const panelStatus = automatic === null || automatic === undefined || automatic.attention ? null : automatic
  const panelError = settingsError ?? autoError
  const enabled = auto?.settings.enabled ?? false
  const registryDisabled = auto === null || autoBusy || auto.capability !== 'native'
  const lastCheck = auto === null ? '' : [
    auto.checkedAt === null ? null : formatPoolLabel(t('hubUpdateAutoChecked'), { time: formatDate(auto.checkedAt) }),
    auto.registryUsed !== null
      ? formatPoolLabel(t('hubUpdateAutoSource'), { registry: auto.registryUsed })
      : auto.registryIsDefault ? t('hubUpdateAutoDefaultRegistry') : null,
  ].filter((part) => part !== null).join(' · ')
  const showCommand = check !== null && check.updateAvailable && !check.canApply
    && (check.reason === 'development-install' || check.reason === 'plugin-manager-missing')

  return <div className="dsh-hub-update">
      <div className="dsh-hub-update-row">
        {status === null ? null : <span className={`dsh-hub-update-state${status.danger ? ' dsh-hub-note-danger' : ''}`} role="status">{status.text}</span>}
        {error === null ? null : <span className="dsh-hub-update-state dsh-hub-note-danger" role="alert">{error}</span>}
        <button
          type="button"
          className="dsh-hub-update-settings-button"
          aria-expanded={panelOpen}
          aria-controls="dsh-hub-update-panel"
          aria-label={t('hubUpdateAutoSettings')}
          title={t('hubUpdateAutoSettings')}
          onClick={() => setPanelOpen((open) => !open)}
        >
          <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: AUTO_UPDATE_SVG }} />
        </button>
        <button
          type="button"
          className={`dsh-hub-update-button${busy ? ' dsh-hub-update-busy' : ''}`}
          aria-label={label}
          title={label}
          disabled={busy}
          onClick={() => { void (canOfferApply ? runApply() : runCheck()) }}
        >
          <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: REFRESH_SVG }} />
          {canOfferApply ? <span className="dsh-hub-update-dot" aria-hidden="true" /> : null}
        </button>
      </div>
      {showCommand ? <code className="dsh-hub-update-command" aria-label={t('hubUpdateCommandLabel')}>{check.command}</code> : null}
    {headerNotice === null && !automatic?.recovery ? null : (
      <div className="dsh-hub-update-notice">
        {headerNotice === null ? null : (
          <span className={headerNotice.danger ? 'dsh-hub-note-danger' : undefined} role={headerNotice.danger ? 'alert' : 'status'}>{headerNotice.text}</span>
        )}
        {automatic?.recovery ? <code className="dsh-hub-update-recovery" aria-label={t('hubUpdateCommandLabel')}>{automatic.recovery}</code> : null}
      </div>
    )}
    {panelOpen ? (
      <section id="dsh-hub-update-panel" className="dsh-hub-sheet dsh-hub-update-panel" aria-label={t('hubUpdateAutoSettings')}>
        <div className="dsh-hub-update-setting">
          <span className="dsh-hub-who">
            <span className="dsh-hub-card-name">{t('hubUpdateAutoSettings')}</span>
            <span className="dsh-hub-card-note">{t(auto !== null && autoUnavailable ? 'hubUpdateAutoUnavailable' : 'hubUpdateAutoInterval')}</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={t('hubUpdateAutoSettings')}
            className="dsh-hub-switch"
            disabled={autoUnavailable || autoBusy}
            onClick={() => { void saveSettings({ enabled: !enabled }) }}
          />
        </div>
        <form className="dsh-hub-update-setting dsh-hub-update-registry-setting" onSubmit={(event) => {
          event.preventDefault()
          void saveSettings({ registry: registryDraft.trim() === '' ? null : registryDraft.trim() })
        }}>
          <span className="dsh-hub-who">
            <label className="dsh-hub-card-name" htmlFor="dsh-hub-update-registry">{t('hubUpdateAutoRegistry')}</label>
            <span className="dsh-hub-card-note">{t('hubUpdateAutoRegistryHint')}</span>
          </span>
          <span className="dsh-hub-update-registry">
            <input
              id="dsh-hub-update-registry"
              className="dsh-hub-search"
              inputMode="url"
              spellCheck={false}
              value={registryDraft}
              placeholder={t('hubUpdateAutoRegistryPlaceholder')}
              disabled={registryDisabled}
              onChange={(event) => {
                registryDirty.current = true
                setSettingsError(null)
                setRegistryDraft(event.currentTarget.value)
              }}
            />
            <button type="submit" className="dsh-hub-tool-btn" disabled={registryDisabled}>{t('hubUpdateAutoSave')}</button>
          </span>
        </form>
        {panelError === null ? null : <span className="dsh-hub-card-note dsh-hub-note-danger" role="alert">{panelError}</span>}
        {panelStatus === null ? null : (
          <span className={`dsh-hub-card-note${panelStatus.danger ? ' dsh-hub-note-danger' : ''}`} role="status">{panelStatus.text}</span>
        )}
        {lastCheck === '' ? null : <span className="dsh-hub-card-note">{lastCheck}</span>}
      </section>
    ) : null}
  </div>
}
