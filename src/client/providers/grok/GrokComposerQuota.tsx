import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { GROK_PROVIDER_ID, type GrokStatusDto } from '../../../shared/grok-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_GROK, zh } from './locales.ts'
import { grokCacheHitRatio } from './useGrokSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_GROK> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

export function selectGrokBadgeFacts(status: GrokStatusDto | null, lookup: (key: keyof typeof zh) => string = key => zh[key]): ComposerQuotaFacts | null {
  const ratio = grokCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheLabel') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: quotaLevel(percent),
  }
}

export function GrokComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge directory={directory} loadModelDirectory={loadModelDirectory} providerId={GROK_PROVIDER_ID} readStatus={() => get<GrokStatusDto>('/status')} selectFacts={status => selectGrokBadgeFacts(status, t)} label={t('composerLabel')} />
}
