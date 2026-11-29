import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { QIANFAN_TOKEN_PLAN_PROVIDER_ID, type QianfanStatusDto } from '../../../shared/qianfan-token-plan-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_QIANFAN, zh } from './locales.ts'
import { qianfanCacheHitRatio } from './useQianfanSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_QIANFAN> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/**
 * Qianfan publishes no plan quota to a key, so the badge shows the measured cache
 * hit rate and nothing at all until there is one: never a fabricated percentage.
 */
export function selectQianfanBadgeFacts(
  status: QianfanStatusDto | null,
  lookup: (key: keyof typeof zh) => string = key => zh[key],
): ComposerQuotaFacts | null {
  const ratio = qianfanCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheHitRatio') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: quotaLevel(percent),
  }
}

export function QianfanComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={QIANFAN_TOKEN_PLAN_PROVIDER_ID}
    readStatus={() => get<QianfanStatusDto>('/status')}
    selectFacts={status => selectQianfanBadgeFacts(status, t)}
    label={t('composerLabel')}
  />
}
