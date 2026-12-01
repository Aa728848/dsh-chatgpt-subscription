import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { VOLCENGINE_ARK_PROVIDER_ID, type ArkQuotaDto, type ArkStatusDto } from '../../../shared/volcengine-ark-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_ARK, zh } from './locales.ts'
import { arkCacheHitRatio, arkQuotaPeak } from './useArkSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_ARK> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/**
 * The badge prefers the fullest plan window (the number a user actually watches) and
 * falls back to the measured cache hit rate; with neither it renders nothing at all,
 * never a zero.
 */
export function selectArkBadgeFacts(
  status: ArkStatusDto | null,
  quota: ArkQuotaDto | null,
  lookup: (key: keyof typeof zh) => string = key => zh[key],
): ComposerQuotaFacts | null {
  const peak = arkQuotaPeak(quota)
  if (peak !== null) {
    // The badge shows the share already spent (the number a user watches), but
    // `quotaLevel` grades the share still REMAINING: passing the used share here
    // inverted the colour, so 96% used read as normal and 3% used as danger.
    const usedPercent = Math.round(peak)
    const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent))
    return { text: usedPercent + '%', tooltip: '[' + lookup('title') + '] ' + lookup('composerLabel') + ': ' + lookup('quotaUsedLabel').replace('{percent}', String(usedPercent)), level: quotaLevel(remainingPercent) }
  }
  const ratio = arkCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheHitRatio') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    // A cache hit rate is not an allowance: a high rate is good news, so grading it
    // with the quota scale would paint the best case red.
    level: 'normal',
  }
}

export function ArkComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={VOLCENGINE_ARK_PROVIDER_ID}
    readStatus={() => get<ArkStatusDto>('/status')}
    selectFacts={status => selectArkBadgeFacts(status, null, t)}
    label={t('composerLabel')}
  />
}
