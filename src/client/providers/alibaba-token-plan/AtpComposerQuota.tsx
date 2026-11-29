import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { ALIBABA_TOKEN_PLAN_PROVIDER_ID, type AtpQuotaDto, type AtpStatusDto } from '../../../shared/alibaba-token-plan-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_ATP, zh } from './locales.ts'
import { atpCacheHitRatio, atpQuotaPeak } from './useAtpSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_ATP> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/**
 * The badge prefers the fullest deployment window (the number a user actually watches) and
 * falls back to the measured cache hit rate; with neither it renders nothing at all,
 * never a zero.
 */
export function selectAtpBadgeFacts(
  status: AtpStatusDto | null,
  quota: AtpQuotaDto | null,
  lookup: (key: keyof typeof zh) => string = key => zh[key],
): ComposerQuotaFacts | null {
  const peak = atpQuotaPeak(quota)
  if (peak !== null) {
    const percent = Math.round(peak)
    // The shared helper grades what is left, not what is spent.
    return { text: percent + '%', tooltip: '[' + lookup('title') + '] ' + lookup('composerLabel') + ': ' + lookup('quotaUsedLabel').replace('{percent}', String(percent)), level: quotaLevel(100 - percent) }
  }
  const ratio = atpCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheHitRatio') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: quotaLevel(100 - percent),
  }
}

export function AtpComposerQuota({ directory, loadModelDirectory, ...rest }: Props): React.JSX.Element | null {
  // The slot injects `t` once the namespace is registered in LocaleNamespaceMap (a
  // registration point outside this line's directory); the zh fallback keeps the badge
  // readable before that wiring lands, and is what the tests render against.
  const t = (rest as { t?: (key: keyof typeof zh) => string }).t ?? ((key: keyof typeof zh) => zh[key])
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={ALIBABA_TOKEN_PLAN_PROVIDER_ID}
    readStatus={() => get<AtpStatusDto>('/status')}
    selectFacts={status => selectAtpBadgeFacts(status, null, t)}
    label={t('composerLabel')}
  />
}
