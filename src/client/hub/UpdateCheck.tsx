/** Manual and automatic npm updates. Only the local status route is read on mount; npm checks remain explicit or scheduled by the Host. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ApiEnvelope } from '../../shared/contracts.ts'
import { UPDATE_APPLY_PATH, UPDATE_AUTO_PATH, UPDATE_CHECK_PATH, UPDATE_PACKAGE_NAME, updateAddCommand } from '../../shared/update-contracts.ts'
import type { UpdateApplyDto, UpdateAutoPatchDto, UpdateAutoStatusDto, UpdateCheckDto, UpdateFailureDto, UpdateRollback } from '../../shared/update-contracts.ts'
import { formatPoolLabel } from '../common/account-pool-labels.ts'
import type { NS } from '../providers/codex-chatgpt/locales.ts'

type Translate = PropsLocale<typeof NS>['t']

interface Props {
  t: Translate
}

type Phase = 'idle' | 'checking' | 'checked' | 'applying' | 'applied'

const REFRESH_SVG = '<svg class="dsh-hub-update-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33"/><path d="M14 2v3.33h-3.33"/></svg>'

class UpdateApplyError extends Error {
  constructor(
    readonly code: string | null,
    message: string,
    readonly rollback?: UpdateRollback,
    readonly restoredVersion?: string,
  ) {
    super(message)
    this.name = 'UpdateApplyError'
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

async function fetchAuto(): Promise<UpdateAutoStatusDto> {
  const value = await readEnvelope<UpdateAutoStatusDto>(await fetch(UPDATE_AUTO_PATH, { credentials: 'same-origin' }))
  if (typeof value !== 'object' || value === null || typeof value.settings !== 'object' || value.settings === null
    || typeof value.settings.enabled !== 'boolean' || typeof value.phase !== 'string') {
    throw new Error('The Host returned an invalid automatic update status.')
  }
  return value
}

async function postAuto(patch: UpdateAutoPatchDto): Promise<UpdateAutoStatusDto> {
  const response = await fetch(UPDATE_AUTO_PATH, {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
  })
  return readEnvelope<UpdateAutoStatusDto>(response)
}

async function postApply(): Promise<UpdateApplyDto> {
  const response = await fetch(UPDATE_APPLY_PATH, { method: 'POST', credentials: 'same-origin' })
  const body = await response.json() as { ok: true; value: UpdateApplyDto } | UpdateFailureDto
  if (!body.ok) throw new UpdateApplyError(body.error.code, body.error.message, body.error.rollback, body.error.restoredVersion)
  if (!response.ok) throw new UpdateApplyError(null, `Request failed (${response.status})`)
  return body.value
}

function appliedText(applied: UpdateApplyDto, t: Translate): string {
  const key = applied.restartRequired
    ? applied.removedFirst ? 'hubUpdateInstalledReplaced' : 'hubUpdateInstalled'
    : applied.removedFirst ? 'hubUpdateInstalledReplacedLive' : 'hubUpdateInstalledLive'
  return formatPoolLabel(t(key), { version: applied.installed })
}

function failureText(failure: unknown, t: Translate): string {
  if (!(failure instanceof UpdateApplyError)) return failure instanceof Error ? failure.message : String(failure)
  if (failure.rollback === 'restored') {
    return `${formatPoolLabel(t('hubUpdateFailedRestored'), { version: failure.restoredVersion ?? '' })} ${failure.message}`
  }
  if (failure.rollback === 'failed') return `${t('hubUpdateFailedRollbackFailed')}: ${failure.message}`
  if (failure.rollback === 'skipped') return `${t('hubUpdateFailedRollbackSkipped')}: ${failure.message}`
  return failure.message
}

function statusOf(check: UpdateCheckDto, applied: UpdateApplyDto | null, t: Translate): { text: string; danger: boolean } | null {
  if (applied !== null) return { text: appliedText(applied, t), danger: false }
  if (check.reason === 'registry-unreachable') return { text: t('hubUpdateCheckFailed'), danger: true }
  if (check.current === null) return { text: formatPoolLabel(t('hubUpdateLatestWithUnknownCurrent'), { version: check.latest ?? '' }), danger: false }
  if (check.reason === 'latest-unavailable' || check.reason === 'compatibility-unavailable') return { text: t('hubUpdateCompatibilityUnavailable'), danger: true }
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

function autoStatusText(auto: UpdateAutoStatusDto, t: Translate): { text: string; danger: boolean; recovery: string | null } | null {
  const outcome = auto.outcome ?? null
  if (auto.phase === 'checking') return { text: t(auto.trigger === 'manual' ? 'hubUpdateChecking' : 'hubUpdateAutoChecking'), danger: false, recovery: null }
  if (auto.phase === 'updating') return { text: formatPoolLabel(t(auto.trigger === 'manual' ? 'hubUpdateApplying' : 'hubUpdateAutoUpdating'), { version: auto.target ?? '' }), danger: false, recovery: null }
  if (outcome === null) {
    return auto.phase === 'scheduled' ? { text: t('hubUpdateAutoScheduled'), danger: false, recovery: null } : null
  }
  const version = outcome.to ?? auto.target ?? ''
  if (outcome.code === 'updated') {
    const key = auto.trigger === 'manual' ? 'hubUpdateManualSuccess' : 'hubUpdateAutoUpdated'
    return { text: formatPoolLabel(t(key), { version }), danger: false, recovery: null }
  }
  if (outcome.code === 'restart-required') {
    const key = auto.trigger === 'manual' ? 'hubUpdateInstalled' : 'hubUpdateAutoRestart'
    return { text: formatPoolLabel(t(key), { version }), danger: false, recovery: null }
  }
  if (outcome.code === 'up-to-date') {
    const key = auto.trigger === 'manual' ? 'hubUpdateUpToDate' : 'hubUpdateAutoUpToDate'
    return { text: formatPoolLabel(t(key), { version: auto.current ?? '' }), danger: false, recovery: null }
  }
  if (outcome.code === 'incompatible') {
    return {
      text: formatPoolLabel(t('hubUpdateAutoIncompatible'), {
        version, runtime: outcome.localDshVersion ?? '?', requirements: outcome.requirements?.join(', ') ?? '?',
      }),
      danger: true, recovery: null,
    }
  }
  if (outcome.code === 'prerelease') return { text: formatPoolLabel(t('hubUpdatePrerelease'), { version }), danger: false, recovery: null }
  if (outcome.code === 'exempted') return { text: formatPoolLabel(t('hubUpdateExempted'), { version }), danger: true, recovery: null }
  if (outcome.code === 'compatibility-unavailable') return { text: outcome.message ?? t('hubUpdateCompatibilityUnavailable'), danger: true, recovery: null }
  if (outcome.code === 'cancelled') return { text: outcome.message ?? t('hubUpdateAutoNoLatest'), danger: false, recovery: null }
  if (outcome.code === 'deprecated') return { text: formatPoolLabel(t('hubUpdateDeprecated'), { version }), danger: true, recovery: null }
  if (outcome.code === 'quarantined') return { text: formatPoolLabel(t('hubUpdateAutoQuarantined'), { version }), danger: true, recovery: null }
  if (outcome.code === 'network-error') {
    const key = auto.trigger === 'manual' || !auto.settings.enabled ? 'hubUpdateCheckFailed' : 'hubUpdateAutoNetwork'
    return { text: t(key), danger: true, recovery: null }
  }
  if (outcome.code === 'install-failed' && outcome.rollback === 'restored') {
    return { text: `${formatPoolLabel(t('hubUpdateFailedRestored'), { version: outcome.restoredVersion ?? '' })} ${outcome.message ?? ''}`, danger: true, recovery: null }
  }
  if (outcome.code === 'rollback-failed' || outcome.code === 'outcome-unknown' || auto.phase === 'interrupted') {
    return {
      text: `${t('hubUpdateAutoRecovery')} ${outcome.message ?? ''}`.trim(),
      danger: true,
      recovery: outcome.from === null ? null : updateAddCommand(`${UPDATE_PACKAGE_NAME}@${outcome.from}`),
    }
  }
  if (outcome.code === 'overridden') return { text: t('hubUpdateAutoOverridden'), danger: true, recovery: null }
  if (outcome.code === 'automatic-unavailable') return { text: t('hubUpdateAutoUnavailable'), danger: true, recovery: null }
  return { text: outcome.message ?? t('hubUpdateAutoNoLatest'), danger: outcome.code === 'install-failed', recovery: null }
}

export function UpdateCheck({ t }: Props): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>('idle')
  const [check, setCheck] = useState<UpdateCheckDto | null>(null)
  const [applied, setApplied] = useState<UpdateApplyDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [auto, setAuto] = useState<UpdateAutoStatusDto | null>(null)
  const [autoError, setAutoError] = useState<string | null>(null)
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
    setAutoError(null)
    try {
      const value = await postAuto(patch)
      checkGeneration.current += 1
      setCheck(null)
      setApplied(null)
      setError(null)
      setPhase('idle')
      registryDirty.current = false
      setRegistryDraft(value.settings.registry ?? '')
      adoptAuto(value)
    } catch (failure) {
      setAutoError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }, [adoptAuto])

  const label = phase === 'checking' || auto?.phase === 'checking'
    ? t('hubUpdateChecking')
    : phase === 'applying' || auto?.phase === 'updating'
      ? t('hubUpdateApplying')
      : canOfferApply ? formatPoolLabel(t('hubUpdateApply'), { version: check?.latest ?? '' }) : t('hubUpdateCheck')
  const status = check === null ? null : statusOf(check, applied, t)
  const automatic = auto === null ? null : autoStatusText(auto, t)
  const showCommand = check !== null && check.updateAvailable && !check.canApply
    && (check.reason === 'development-install' || check.reason === 'plugin-manager-missing')

  return <div className="dsh-hub-update">
    <div className="dsh-hub-update-row">
      {status === null ? null : <span className={`dsh-hub-update-state${status.danger ? ' dsh-hub-note-danger' : ''}`} role="status">{status.text}</span>}
      {error === null ? null : <span className="dsh-hub-update-state dsh-hub-note-danger" role="alert">{error}</span>}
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
    {automatic === null && autoError === null ? null : (
      <span className={`dsh-hub-update-auto-state${automatic?.danger || autoError !== null ? ' dsh-hub-note-danger' : ''}`} role={automatic?.danger || autoError !== null ? 'alert' : 'status'}>
        {autoError ?? automatic?.text}
      </span>
    )}
    {automatic?.recovery ? <code className="dsh-hub-update-command">{automatic.recovery}</code> : null}
    <details className="dsh-hub-update-settings">
      <summary>{t('hubUpdateAutoSettings')}</summary>
      <label className="dsh-hub-update-auto-toggle">
        <input
          type="checkbox"
          checked={auto?.settings?.enabled ?? false}
          disabled={autoUnavailable || autoBusy}
          onChange={(event) => { void saveSettings({ enabled: event.currentTarget.checked }) }}
        />
        <span>{t('hubUpdateAutoEnable')}</span>
      </label>
      <span className="dsh-hub-update-auto-hint">{autoUnavailable ? t('hubUpdateAutoUnavailable') : t('hubUpdateAutoInterval')}</span>
      <form className="dsh-hub-update-registry" onSubmit={(event) => {
        event.preventDefault()
        void saveSettings({ registry: registryDraft.trim() === '' ? null : registryDraft.trim() })
      }}>
        <label htmlFor="dsh-hub-update-registry">{t('hubUpdateAutoRegistry')}</label>
        <input
          id="dsh-hub-update-registry"
          value={registryDraft}
          placeholder={t('hubUpdateAutoRegistryPlaceholder')}
          disabled={auto === null || autoBusy || auto.capability !== 'native'}
          onChange={(event) => { registryDirty.current = true; setRegistryDraft(event.currentTarget.value) }}
        />
        <button type="submit" disabled={auto === null || autoBusy || auto.capability !== 'native'}>{t('hubUpdateAutoSave')}</button>
      </form>
      {auto?.registryUsed ? <span className="dsh-hub-update-auto-hint">{formatPoolLabel(t('hubUpdateAutoSource'), { registry: auto.registryUsed })}</span> : null}
      {auto?.registryIsDefault ? <span className="dsh-hub-update-auto-hint">{t('hubUpdateAutoDefaultRegistry')}</span> : null}
      {auto?.checkedAt ? <span className="dsh-hub-update-auto-hint">{formatPoolLabel(t('hubUpdateAutoChecked'), { time: new Date(auto.checkedAt).toLocaleString() })}</span> : null}
    </details>
    {showCommand ? <code className="dsh-hub-update-command" aria-label={t('hubUpdateCommandLabel')}>{check.command}</code> : null}
  </div>
}
