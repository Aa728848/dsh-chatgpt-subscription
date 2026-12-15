import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MinimaxCodeWebStatus } from '../../../shared/minimax-code-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import { createLineApi } from '../../common/line-api.ts'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { en, NS_MINIMAX_CODE, type MinimaxCodeLocaleKey } from './locales.ts'
import { minimaxQuotaReadings } from './quota.ts'

const api = createLineApi('/minimax-code/api', 'MiniMax Code')

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_MINIMAX_CODE> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

const remainingLabels = {
  interval: 'quotaIntervalLeft',
  weekly: 'quotaWeeklyLeft',
  main: 'quotaLeft',
} as const

export function selectBadgeFacts(
  status: MinimaxCodeWebStatus | null,
  lookup: (key: MinimaxCodeLocaleKey) => string = key => en[key],
): ComposerQuotaFacts | null {
  const quota = status?.quota
  if (quota === undefined) return null

  const readings = minimaxQuotaReadings(quota)
  const title = `[${lookup('title')}] ${quota.label}`
  if (readings.length === 0) {
    return { text: quota.label, tooltip: title, level: 'normal' }
  }

  const remaining = Math.min(...readings.map(win => win.remainingPercent))
  const detail = readings.map(win =>
    lookup(remainingLabels[win.key]).replace('{percent}', String(Math.round(win.remainingPercent))),
  ).join(' · ')
  return {
    text: `${Math.round(remaining)}%`,
    tooltip: `${title}: ${detail}`,
    level: quotaLevel(remaining),
  }
}

export function MinimaxCodeComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId="minimax-code"
    // `/quota` rather than `/status`: it answers with the same payload, but it
    // also refreshes the snapshot (subject to the host-side TTL), whereas
    // `/status` only ever reports the cached one. The badge is the one place a
    // stale number is visible at a glance, so it asks for the fresher read —
    // which is also why a click asks for nothing more than a re-read.
    readStatus={() => api.get<MinimaxCodeWebStatus>('/quota')}
    selectFacts={status => selectBadgeFacts(status, t)}
    label={t('composerLabel')}
  />
}
