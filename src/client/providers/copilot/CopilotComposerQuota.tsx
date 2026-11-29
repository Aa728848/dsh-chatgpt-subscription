import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import { createLineApi } from '../../common/line-api.ts'
import type { CopilotWebStatus } from '../../../shared/copilot-contracts.ts'
import { zh } from './locales.ts'

const api = createLineApi('/copilot/api', 'GitHub Copilot')

export interface CopilotComposerQuotaProps {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory(): void
}

/**
 * The composer badge for the Copilot line.
 *
 * Quota belongs to the GitHub account, and a pool has several, so the badge shows the
 * most-consumed window across the accounts the host has already read: that is the one
 * that stops the next request first.
 */
export function CopilotComposerQuota(props: CopilotComposerQuotaProps): React.JSX.Element {
  return <ComposerQuotaBadge
    directory={props.directory}
    loadModelDirectory={props.loadModelDirectory}
    providerId="copilot"
    label={zh.composerLabel}
    readStatus={() => api.get<CopilotWebStatus>('/status')}
    selectFacts={selectCopilotFacts}
  />
}

/** The line's own number picker, exported so a test can pin the rule. */
export function selectCopilotFacts(status: CopilotWebStatus | null, _modelId?: string): ComposerQuotaFacts | null {
  if (status === null || !status.authenticated) return null
  const windows = status.accounts
    .filter(account => account.quota !== undefined)
    .flatMap(account => (account.quota?.windows ?? []).map(window => ({ account: account.login ?? account.alias, window })))
  if (windows.length === 0) return null
  // `usedPercent` is the share spent; `quotaLevel` grades the share left, so the
  // subtraction happens here and the badge never sees a used share as a remaining one.
  const worst = windows.reduce((left, right) => (right.window.usedPercent > left.window.usedPercent ? right : left))
  const usedPercent = Math.max(0, Math.min(100, worst.window.usedPercent))
  const remaining = 100 - usedPercent
  const resetAt = worst.window.resetsAt ?? null
  const reset = resetAt === null ? '' : ` · 重置 ${new Date(resetAt).toLocaleTimeString()}`
  return {
    text: `${Math.round(remaining)}%`,
    tooltip: `${worst.account} · ${worst.window.label} · 已用 ${Math.round(usedPercent)}%${reset}`,
    level: quotaLevel(remaining),
  }
}
