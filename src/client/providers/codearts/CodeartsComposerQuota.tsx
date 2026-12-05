import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { CODEARTS_PROVIDER_ID, type CodeartsStatusDto } from '../../../shared/codearts-contracts.ts'
import { accountPoolZh } from '../../common/account-pool-labels.ts'
import { quotaWindowLabel } from '../../common/account-quota.tsx'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get, post } from './api.ts'
import { zh, type CodeartsLocaleKey } from './locales.ts'

// The Lead registers NS_CODEARTS in LocaleNamespaceMap. Until that registration
// lands, PropsLocale<typeof NS_CODEARTS> has no `t` seat, so the card declares the
// same typed translator directly; the slot's broader translator is assignable to it.
type Props = PropsRuntime<'conversation.input.right'> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
  t: (key: CodeartsLocaleKey) => string
}

export function selectCodeartsBadgeFacts(
  status: CodeartsStatusDto | null,
  lookup: (key: CodeartsLocaleKey) => string = (key) => zh[key],
): ComposerQuotaFacts | null {
  if (status === null || !status.authenticated) return null
  const accounts = status.accounts ?? []
  const active = accounts.find((account) => account.id === status.activeAccountId)
    ?? accounts.find((account) => account.isPrimary) ?? accounts[0]
  const quota = active?.quota ?? status.quota
  const windows = quota?.windows ?? []
  const measured = windows.filter((window) => typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent))
  if (measured.length === 0) return null

  const tightest = measured.reduce((best, window) => {
    if (window.usedPercent > best.usedPercent) return window
    if (window.usedPercent < best.usedPercent) return best
    const bestMinutes = best.windowDurationMins ?? Number.POSITIVE_INFINITY
    const minutes = window.windowDurationMins ?? Number.POSITIVE_INFINITY
    return minutes < bestMinutes ? window : best
  })

  const used = Math.max(0, Math.min(100, tightest.usedPercent))
  const remaining = Math.round(100 - used)
  const label = quotaWindowLabel(tightest, { ...accountPoolZh, quotaWindow: lookup('quotaWindow') })
  return {
    text: `${remaining}%`,
    tooltip: `[${lookup('title')}] ${label}: ${remaining}% ${lookup('composerLabel')}`,
    level: quotaLevel(remaining),
    percent: remaining,
  }
}

export function CodeartsComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={CODEARTS_PROVIDER_ID}
    readStatus={(refresh) => refresh
      ? post<CodeartsStatusDto>('/quota/refresh', {})
      : get<CodeartsStatusDto>('/status')}
    selectFacts={(status) => selectCodeartsBadgeFacts(status, t)}
    label={t('composerLabel')}
  />
}
