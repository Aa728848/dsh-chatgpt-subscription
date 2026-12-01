import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { LONGCAT_PROVIDER_ID, type LongcatStatusDto } from '../../../shared/longcat-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_LONGCAT, zh } from './locales.ts'
import { longcatCacheHitRatio } from './useLongcatSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_LONGCAT> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/**
 * LongCat publishes no plan windows, so the badge carries the measured cache hit rate
 * and nothing at all before the first usage report — never a zero.
 */
export function selectLongcatBadgeFacts(
  status: LongcatStatusDto | null,
  lookup: (key: keyof typeof zh) => string = key => zh[key],
): ComposerQuotaFacts | null {
  const ratio = longcatCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheLabel') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: quotaLevel(percent),
  }
}

export function LongcatComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={LONGCAT_PROVIDER_ID}
    readStatus={() => get<LongcatStatusDto>('/status')}
    selectFacts={status => selectLongcatBadgeFacts(status, t)}
    label={t('composerLabel')}
  />
}

