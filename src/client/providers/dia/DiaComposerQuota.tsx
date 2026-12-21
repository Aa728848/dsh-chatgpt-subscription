import React from 'react'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { DIA_PROVIDER_ID, type DiaStatusDto } from '../../../shared/dia-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get } from './api.ts'
import { NS_DIA, zh, type DiaLocaleKey } from './locales.ts'

export interface DiaComposerQuotaProps {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory(): void
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

/** The shared badge judges remaining capacity, while DIA windows report consumption. */
export function selectDiaBadgeFacts(
  status: DiaStatusDto | null,
  lookup: (key: DiaLocaleKey) => string = key => zh[key],
): ComposerQuotaFacts | null {
  if (status === null) return null
  const quota = status.quota
  if (quota === null || quota.windows.length === 0) return null
  const window = quota.windows[0]
  if (!Number.isFinite(window.used) || !Number.isFinite(window.limit) || window.limit <= 0) return null
  const usedPercent = window.used / window.limit * 100
  const remaining = 100 - usedPercent
  const percent = formatPercent(usedPercent)
  return {
    text: lookup('badgeUsed').replace('{percent}', percent),
    tooltip: lookup('badgeTooltip')
      .replace('{name}', window.name)
      .replace('{used}', String(window.used))
      .replace('{limit}', String(window.limit))
      .replace('{percent}', percent),
    level: quotaLevel(remaining),
  }
}

export const selectBadgeFacts = selectDiaBadgeFacts

export function DiaComposerQuota({ directory, loadModelDirectory }: DiaComposerQuotaProps): React.JSX.Element {
  const t = useLineDict(NS_DIA, zh)
  return <ComposerQuotaBadge<DiaStatusDto>
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={DIA_PROVIDER_ID}
    readStatus={() => get<DiaStatusDto>('/status')}
    selectFacts={status => selectDiaBadgeFacts(status, key => t[key])}
    label={t.composerLabel}
  />
}
