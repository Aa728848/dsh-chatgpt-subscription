import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SnapshotStore } from '../providers/codex-chatgpt/store.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from './ComposerQuotaBadge.tsx'
import { useLineDict } from './line-locale.ts'

export type ApiKeyComposerDictProps = PropsRuntime<'conversation.input.right'> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

export type ApiKeyComposerSlotProps<NS extends string> = ApiKeyComposerDictProps & PropsLocale<NS>

/** Lines differ on whether badge percentages grade remaining share, direct share, or stay ungraded. */
export type BadgeLevelMode = 'direct' | 'remaining' | 'remaining-clamped' | 'normal'

function gradeLevel(percent: number, mode: BadgeLevelMode): ComposerQuotaFacts['level'] {
  if (mode === 'normal') return 'normal'
  if (mode === 'remaining') return quotaLevel(100 - percent)
  if (mode === 'remaining-clamped') return quotaLevel(Math.max(0, Math.min(100, 100 - percent)))
  return quotaLevel(percent)
}

function buildCacheFacts<CacheStats extends { cacheReadTokens: number }>(
  cacheStats: CacheStats | null | undefined,
  cacheHitRatio: (stats: CacheStats | null) => number | null,
  title: string,
  cacheLabel: string,
  levelMode: BadgeLevelMode,
): ComposerQuotaFacts | null {
  const ratio = cacheHitRatio(cacheStats ?? null)
  if (ratio === null) return null
  const percent = Math.round(ratio * 100)
  return {
    text: percent + '%',
    tooltip: '[' + title + '] ' + cacheLabel + ': ' + percent + '% · ' + (cacheStats?.cacheReadTokens ?? 0) + ' tokens',
    level: gradeLevel(percent, levelMode),
  }
}

export function createCacheBadgeSelector<
  Status extends { cacheStats?: CacheStats | null },
  CacheStats extends { cacheReadTokens: number },
  Dict extends Record<'title', string> & Record<string, string>,
>(
  fallbackDict: Dict,
  cacheHitRatio: (stats: CacheStats | null) => number | null,
  cacheLabelKey: keyof Dict & string = 'cacheHitRatio' as keyof Dict & string,
  levelMode: BadgeLevelMode = 'direct',
): (status: Status | null, lookup?: (key: keyof Dict & string) => string) => ComposerQuotaFacts | null {
  return (status, lookup = key => fallbackDict[key]) =>
    buildCacheFacts(status?.cacheStats, cacheHitRatio, lookup('title'), lookup(cacheLabelKey), levelMode)
}

/** Prefers the fullest plan window when present and falls back to measured cache hit rate; returns null with neither. */
export function createQuotaOrCacheBadgeSelector<
  Status extends { cacheStats?: CacheStats | null },
  CacheStats extends { cacheReadTokens: number },
  Quota,
  Dict extends Record<'title' | 'composerLabel' | 'quotaUsedLabel' | 'cacheHitRatio', string> & Record<string, string>,
>(
  fallbackDict: Dict,
  quotaPeak: (quota: Quota | null) => number | null,
  cacheHitRatio: (stats: CacheStats | null) => number | null,
  quotaLevelMode: BadgeLevelMode,
  cacheLevelMode: BadgeLevelMode,
): (status: Status | null, quota: Quota | null, lookup?: (key: keyof Dict & string) => string) => ComposerQuotaFacts | null {
  return (status, quota, lookup = key => fallbackDict[key]) => {
    const peak = quotaPeak(quota)
    if (peak !== null) {
      const percent = Math.round(peak)
      return {
        text: percent + '%',
        tooltip: '[' + lookup('title') + '] ' + lookup('composerLabel') + ': ' + lookup('quotaUsedLabel').replace('{percent}', String(percent)),
        level: gradeLevel(percent, quotaLevelMode),
      }
    }
    return buildCacheFacts(status?.cacheStats, cacheHitRatio, lookup('title'), lookup('cacheHitRatio'), cacheLevelMode)
  }
}

/** Creates a slot-localized composer badge, falling back to `fallbackDict` when `t` is absent. */
export function createSlotComposerQuota<
  NS extends string,
  Status extends { authenticated: boolean },
  Dict extends Record<string, string>,
>(
  providerId: string,
  readStatus: () => Promise<Status>,
  fallbackDict: Dict,
  selectFacts: (status: Status | null, lookup: (key: keyof Dict & string) => string) => ComposerQuotaFacts | null,
  labelKey: keyof Dict & string = 'composerLabel' as keyof Dict & string,
): (props: ApiKeyComposerSlotProps<NS>) => React.JSX.Element | null {
  type Key = keyof Dict & string
  return function ApiKeySlotComposerQuota(props: ApiKeyComposerSlotProps<NS>): React.JSX.Element | null {
    const lookup = (props as { t?: (key: Key) => string }).t ?? ((key: Key) => fallbackDict[key])
    return (
      <ComposerQuotaBadge
        directory={props.directory}
        loadModelDirectory={props.loadModelDirectory}
        providerId={providerId}
        readStatus={readStatus}
        selectFacts={status => selectFacts(status, lookup)}
        label={lookup(labelKey)}
      />
    )
  }
}

/** Creates a `useLineDict`-backed composer badge for slots registered without `PropsLocale`. */
export function createDictComposerQuota<
  Status extends { authenticated: boolean },
  Dict extends Record<string, string>,
>(
  namespace: string,
  providerId: string,
  readStatus: () => Promise<Status>,
  fallbackDict: Dict,
  selectFacts: (status: Status | null, lookup: (key: keyof Dict & string) => string) => ComposerQuotaFacts | null,
  labelKey: keyof Dict & string,
): (props: ApiKeyComposerDictProps) => React.JSX.Element | null {
  return function ApiKeyDictComposerQuota({ directory, loadModelDirectory }: ApiKeyComposerDictProps): React.JSX.Element | null {
    const dict = useLineDict(namespace, fallbackDict)
    return (
      <ComposerQuotaBadge
        directory={directory}
        loadModelDirectory={loadModelDirectory}
        providerId={providerId}
        readStatus={readStatus}
        selectFacts={status => selectFacts(status, key => dict[key])}
        label={dict[labelKey]}
      />
    )
  }
}
