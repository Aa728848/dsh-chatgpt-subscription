import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { TENCENT_TOKENHUB_PROVIDER_ID, type TokenHubQuotaDto, type TokenHubStatusDto } from '../../../shared/tencent-tokenhub-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_TOKENHUB, zh } from './locales.ts'
import { tokenhubCacheHitRatio, tokenhubQuotaPeak } from './useTokenHubSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_TOKENHUB> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/**
 * The badge prefers the fullest deployment window (the number a user actually watches) and
 * falls back to the measured cache hit rate; with neither it renders nothing at all,
 * never a zero.
 */
export function selectTokenHubBadgeFacts(
  status: TokenHubStatusDto | null,
  quota: TokenHubQuotaDto | null,
  lookup: (key: keyof typeof zh) => string = key => zh[key],
): ComposerQuotaFacts | null {
  const peak = tokenhubQuotaPeak(quota)
  if (peak !== null) {
    const percent = Math.round(peak)
    return { text: percent + '%', tooltip: '[' + lookup('title') + '] ' + lookup('composerLabel') + ': ' + lookup('quotaUsedLabel').replace('{percent}', String(percent)), level: quotaLevel(percent) }
  }
  const ratio = tokenhubCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheHitRatio') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: quotaLevel(percent),
  }
}

export function TokenHubComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={TENCENT_TOKENHUB_PROVIDER_ID}
    readStatus={() => get<TokenHubStatusDto>('/status')}
    selectFacts={status => selectTokenHubBadgeFacts(status, null, t)}
    label={t('composerLabel')}
  />
}
