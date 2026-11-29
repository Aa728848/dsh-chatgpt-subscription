import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { OPENCODE_ZEN_PROVIDER_ID, type OpenCodeZenStatusDto } from '../../../shared/opencode-zen-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_ZEN, zh } from './locales.ts'
import { zenCacheHitRatio } from './useZenSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/**
 * The badge reports a measured cache hit rate. A keyless install with no measurement
 * yet shows nothing at all: a placeholder in the composer would read as a quota of zero.
 */
export function selectZenBadgeFacts(
  status: OpenCodeZenStatusDto | null,
  lookup: (key: keyof typeof zh) => string = key => zh[key],
): ComposerQuotaFacts | null {
  const ratio = zenCacheHitRatio(status?.cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + lookup('title') + '] ' + lookup('cacheHitRatio') + ': ' + percent + '% · ' + (status?.cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: quotaLevel(percent),
  }
}

export function OpenCodeZenComposerQuota({ directory, loadModelDirectory }: Props): React.JSX.Element | null {
  const t = useLineDict(NS_ZEN, zh)
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={OPENCODE_ZEN_PROVIDER_ID}
    readStatus={() => get<OpenCodeZenStatusDto>('/status')}
    selectFacts={status => selectZenBadgeFacts(status as unknown as OpenCodeZenStatusDto | null, key => t[key])}
    label={t.cacheSection}
  />
}