import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import type { ClinePassWebStatus } from '../../../shared/cline-pass-contracts.ts'
import { ClinePassApi } from './api.ts'
import { zh } from './locales.ts'

const API = new ClinePassApi()

export interface ClinePassComposerQuotaProps {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory(): void
}

/** Quota follows the account, so the badge shows the most-consumed window across accounts the host has read.
 * Its 60 s poll is a read, never one upstream call per account; only an explicit click asks for the forced refresh.
 * The shared badge's `refresh` argument drives that click.
 */
export function ClinePassComposerQuota(props: ClinePassComposerQuotaProps): React.JSX.Element {
  return <ComposerQuotaBadge
    directory={props.directory}
    loadModelDirectory={props.loadModelDirectory}
    providerId="cline-pass"
    label={zh.composerLabel}
    readStatus={(refresh) => API.status(refresh)}
    selectFacts={selectClinePassFacts}
  />
}

export function selectClinePassFacts(
  status: ClinePassWebStatus | null,
  _modelId?: string,
): ComposerQuotaFacts | null {
  if (status === null || !status.authenticated || status.usage === null) return null
  const windows = status.usage.accounts
    .filter((account) => account.ok)
    .flatMap((account) => account.windows.map((window) => ({ account: account.alias, window })))
  if (windows.length === 0) return null
  const worst = windows.reduce((left, right) => (
    right.window.percentUsed > left.window.percentUsed ? right : left
  ))
  const remaining = Math.max(0, Math.min(100, 100 - worst.window.percentUsed))
  return {
    text: `${Math.round(remaining)}%`,
    tooltip: `${worst.account} · ${worst.window.label} · 已用 ${Math.round(worst.window.percentUsed)}%${worst.window.resetsAt === '' ? '' : ` · 重置 ${worst.window.resetsAt}`}`,
    level: quotaLevel(remaining),
  }
}
