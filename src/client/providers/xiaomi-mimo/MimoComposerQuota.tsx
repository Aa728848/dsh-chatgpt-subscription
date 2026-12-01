import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { XIAOMI_MIMO_PROVIDER_ID, type XiaomiMimoStatusDto } from '../../../shared/xiaomi-mimo-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_XIAOMI_MIMO, zh } from './locales.ts'
import { xiaomiMimoCacheHitRatio } from './useMimoSection.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_XIAOMI_MIMO> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}
export function selectXiaomiMimoBadgeFacts(status: XiaomiMimoStatusDto | null, lookup: (key: keyof typeof zh) => string = key => zh[key]): ComposerQuotaFacts | null {
  const cache = status?.cacheStats
  if (cache === undefined || cache === null) return null
  const ratio = xiaomiMimoCacheHitRatio(cache)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return { text: percent + '%', tooltip: '[' + lookup('title') + '] ' + lookup('cacheHitRatio') + ': ' + percent + '% · ' + cache.cacheReadTokens + ' tokens', level: quotaLevel(percent) }
}
export function XiaomiMimoComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge directory={directory} loadModelDirectory={loadModelDirectory} providerId={XIAOMI_MIMO_PROVIDER_ID} readStatus={() => get<XiaomiMimoStatusDto>('/status')} selectFacts={status => selectXiaomiMimoBadgeFacts(status, t)} label={t('composerLabel')} />
}
