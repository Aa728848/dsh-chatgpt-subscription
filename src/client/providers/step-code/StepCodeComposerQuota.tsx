/** The composer badge picks the tightest measured legacy window; credit buckets stay out because converting them to a percentage needs an invented denominator.
 * Return null when no window has a measured percentage so the badge renders nothing rather than a placeholder.
 */
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  STEP_CODE_PROVIDER_ID,
  type StepCodeStatusDto,
} from '../../../shared/step-code-contracts.ts'
import { ComposerQuotaBadge, quotaLevel, type ComposerQuotaFacts } from '../../common/ComposerQuotaBadge.tsx'
import { accountPoolZh } from '../../common/account-pool-labels.ts'
import { quotaWindowLabel } from '../../common/account-quota.tsx'
import type { SnapshotStore } from '../codex-chatgpt/store.ts'
import { get, post } from './api.ts'
import { NS_STEP_CODE, QUOTA_WINDOW_MINUTES, zh, type StepCodeLocaleKey } from './locales.ts'

type Props = PropsRuntime<'conversation.input.right'> & PropsLocale<typeof NS_STEP_CODE> & {
  directory: SnapshotStore<ModelDirectoryState>
  loadModelDirectory: () => void
}

/** 字典的最小形状：窗口名兜底只需要 `quotaWindow` 一个键。 */
type WindowLabels = Pick<typeof accountPoolZh, 'quotaWindow'>

/** 胶囊显示「最紧的那个老式窗口」的剩余百分比。 没有快照、没有窗口、或全部窗口都没有百分比时返回 null（见文件头）。 两个窗口（5 小时 /
 * 周）互相独立地重置，用户当下真正被卡住的是**已用比例最高**的 那一个：另外那个可能还剩一大半。所以这里不平均、不取最小剩余，而是取最大已用；
 * 已用相等时取更短的窗口——重置更早的那个才是当下的瓶颈。
 */
export function selectBadgeFacts(
  status: StepCodeStatusDto | null,
  lookup: (key: StepCodeLocaleKey) => string = (key) => zh[key],
): ComposerQuotaFacts | null {
  const quota = status?.quota
  if (quota === null || quota === undefined) return null
  if (quota.kind !== 'windowed') return null
  const measured = quota.windows.filter((window) => typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent))
  if (measured.length === 0) return null

  const tightest = measured.reduce((best, window) => {
    const bestMinutes = QUOTA_WINDOW_MINUTES[best.key]
    const minutes = QUOTA_WINDOW_MINUTES[window.key]
    if ((window.usedPercent ?? 0) > (best.usedPercent ?? 0)) return window
    if ((window.usedPercent ?? 0) < (best.usedPercent ?? 0)) return best
    return minutes < bestMinutes ? window : best
  })

  const used = Math.max(0, Math.min(100, tightest.usedPercent ?? 0))
  const remaining = Math.round(100 - used)
  const label = quotaWindowLabel(
    { label: '', usedPercent: used, windowDurationMins: QUOTA_WINDOW_MINUTES[tightest.key] },
    { ...accountPoolZh, quotaWindow: lookup('quotaWindow') } satisfies WindowLabels,
  )
  return {
    text: `${remaining}%`,
    tooltip: `[${lookup('title')}] ${label}: ${remaining}% ${lookup('composerLabel')}`,
    level: quotaLevel(remaining),
  }
}

/** Quota pill for the conversation input slot; slot order `43`, id `step-code-quota`.
 * Existing slot order is preserved: renumbering would move lines that are already shipped.
 */
export function StepCodeComposerQuota({ directory, loadModelDirectory, t }: Props): React.JSX.Element | null {
  return <ComposerQuotaBadge
    directory={directory}
    loadModelDirectory={loadModelDirectory}
    providerId={STEP_CODE_PROVIDER_ID}
    // 点一下要走强制刷新：胶囊是唯一一眼能看到数字的地方，它得是最新的那一份。
    readStatus={(refresh) => (refresh
      ? post<StepCodeStatusDto>('/quota', {})
      : get<StepCodeStatusDto>('/status'))}
    selectFacts={(status) => selectBadgeFacts(status, t)}
    label={t('composerLabel')}
  />
}
