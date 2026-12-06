/** Update control: a ring-icon button with one line of version/check text, quiet until hover; nothing is requested on mount. The four outcomes are all derivable from the check DTO, and failures render in place rather than in an alert. */
import { useCallback, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ApiEnvelope } from '../../shared/contracts.ts'
import { UPDATE_APPLY_PATH, UPDATE_CHECK_PATH } from '../../shared/update-contracts.ts'
import type { UpdateApplyDto, UpdateCheckDto, UpdateFailureDto, UpdateRollback } from '../../shared/update-contracts.ts'
import { formatPoolLabel } from '../common/account-pool-labels.ts'
import type { NS } from '../providers/codex-chatgpt/locales.ts'

type Translate = PropsLocale<typeof NS>['t']

interface Props {
  t: Translate
}

type Phase = 'idle' | 'checking' | 'checked' | 'applying' | 'applied'

/** Ring arrow in `currentColor`; the busy class owns the rotation. */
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

async function fetchCheck(): Promise<UpdateCheckDto> {
  const response = await fetch(UPDATE_CHECK_PATH, { credentials: 'same-origin' })
  const envelope = await response.json() as ApiEnvelope<UpdateCheckDto>
  if (!response.ok || !envelope.ok) {
    throw new Error(envelope.ok ? `Request failed (${response.status})` : envelope.error.message)
  }
  return envelope.value
}

/** The request carries no package or version: the server installs the spec it owns. */
async function postApply(): Promise<UpdateApplyDto> {
  const response = await fetch(UPDATE_APPLY_PATH, { method: 'POST', credentials: 'same-origin' })
  // Exactly two answer shapes: the success envelope or the failure DTO carrying rollback state.
  const body = await response.json() as { ok: true; value: UpdateApplyDto } | UpdateFailureDto
  if (!body.ok) {
    throw new UpdateApplyError(body.error.code, body.error.message, body.error.rollback, body.error.restoredVersion)
  }
  if (!response.ok) throw new UpdateApplyError(null, `Request failed (${response.status})`)
  return body.value
}

/** State the host's restart-pending answer and whether the old copy had to be removed first; neither may be assumed. */
function appliedText(applied: UpdateApplyDto, t: Translate): string {
  const key = applied.restartRequired
    ? applied.removedFirst ? 'hubUpdateInstalledReplaced' : 'hubUpdateInstalled'
    : applied.removedFirst ? 'hubUpdateInstalledReplacedLive' : 'hubUpdateInstalledLive'
  return formatPoolLabel(t(key), { version: applied.installed })
}

/** Pass the route message through untouched, prefixing rollback state: "failed" and "failed and your plugin is gone" are different outcomes. */
function failureText(failure: unknown, t: Translate): string {
  if (!(failure instanceof UpdateApplyError)) {
    return failure instanceof Error ? failure.message : String(failure)
  }
  if (failure.rollback === 'restored') {
    return `${formatPoolLabel(t('hubUpdateFailedRestored'), { version: failure.restoredVersion ?? '' })} ${failure.message}`
  }
  if (failure.rollback === 'failed') {
    return `${t('hubUpdateFailedRollbackFailed')}: ${failure.message}`
  }
  if (failure.rollback === 'skipped') {
    return `${t('hubUpdateFailedRollbackSkipped')}: ${failure.message}`
  }
  return failure.message
}

function statusOf(check: UpdateCheckDto, applied: UpdateApplyDto | null, t: Translate): { text: string; danger: boolean } | null {
  if (applied !== null) return { text: appliedText(applied, t), danger: false }
  if (check.reason === 'registry-unreachable') return { text: t('hubUpdateCheckFailed'), danger: true }
  if (check.current === null) {
    // The manifest could not be located; "up to date" would claim a version this process never read.
    return { text: formatPoolLabel(t('hubUpdateLatestWithUnknownCurrent'), { version: check.latest ?? '' }), danger: false }
  }
  if (!check.updateAvailable) return { text: formatPoolLabel(t('hubUpdateUpToDate'), { version: check.current }), danger: false }
  const values = { version: check.latest ?? '', current: check.current }
  if (check.canApply) return { text: formatPoolLabel(t('hubUpdateAvailable'), values), danger: false }
  if (check.reason === 'development-install') {
    return { text: formatPoolLabel(t('hubUpdateDevelopmentInstall'), values), danger: false }
  }
  if (check.reason === 'plugin-manager-missing') {
    return { text: formatPoolLabel(t('hubUpdatePluginManagerMissing'), values), danger: false }
  }
  return { text: formatPoolLabel(t('hubUpdateManualOnly'), values), danger: false }
}

export function UpdateCheck({ t }: Props): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>('idle')
  const [check, setCheck] = useState<UpdateCheckDto | null>(null)
  const [applied, setApplied] = useState<UpdateApplyDto | null>(null)
  const [error, setError] = useState<string | null>(null)

  const busy = phase === 'checking' || phase === 'applying'
  // Only an offer the host says it can perform becomes an update button; every other answer is "check again".
  const canOfferApply = applied === null && check !== null && check.updateAvailable && check.canApply

  const runCheck = useCallback(async (): Promise<void> => {
    setPhase('checking')
    setError(null)
    setApplied(null)
    try {
      const value = await fetchCheck()
      setCheck(value)
      setPhase('checked')
    } catch (failure) {
      // A failed check clears the previous answer so stale text does not sit under a red line as if current.
      setCheck(null)
      setError(failure instanceof Error ? failure.message : String(failure))
      setPhase('idle')
    }
  }, [])

  const runApply = useCallback(async (): Promise<void> => {
    setPhase('applying')
    setError(null)
    try {
      const value = await postApply()
      setApplied(value)
      setPhase('applied')
    } catch (failure) {
      setError(failureText(failure, t))
      setPhase('checked')
    }
  }, [t])

  // The icon has no text, so its aria-label and hover title must name the same four outcomes.
  const label = phase === 'checking'
    ? t('hubUpdateChecking')
    : phase === 'applying'
      ? t('hubUpdateApplying')
      : canOfferApply
        ? formatPoolLabel(t('hubUpdateApply'), { version: check?.latest ?? '' })
        : t('hubUpdateCheck')

  const status = check === null ? null : statusOf(check, applied, t)
  // The command is the escape hatch wherever the button cannot act; a failed check has no known newer version to install.
  const showCommand = check !== null && check.updateAvailable && !check.canApply
    && check.reason !== 'registry-unreachable'

  // Everything that grows sits left of the icon, which stays on the right edge for every text length.
  return <div className="dsh-hub-update">
    <div className="dsh-hub-update-row">
      {status === null ? null : (
        <span className={`dsh-hub-update-state${status.danger ? ' dsh-hub-note-danger' : ''}`} role="status">{status.text}</span>
      )}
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
    {showCommand ? <code className="dsh-hub-update-command" aria-label={t('hubUpdateCommandLabel')}>{check.command}</code> : null}
  </div>
}
