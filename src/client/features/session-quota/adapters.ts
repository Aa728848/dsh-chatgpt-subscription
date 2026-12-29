import { CODEX_CHATGPT_PROVIDER_ID } from '../../../compat.ts'
import type { AntigravityAcpStatusDto } from '../../../shared/antigravity-acp-contracts.ts'
import type { ClaudeWebStatus } from '../../../shared/claude-contracts.ts'
import type { ClinePassWebStatus } from '../../../shared/cline-pass-contracts.ts'
import type { CommandCodeWebStatus } from '../../../shared/command-code-contracts.ts'
import type { PluginStatusDto } from '../../../shared/contracts.ts'
import { GLM_CODING_PLAN_PROVIDER_ID, type GlmStatusDto } from '../../../shared/glm-coding-plan-contracts.ts'
import type { KimiCodeUsageWindow, KimiCodeWebStatus } from '../../../shared/kimi-code-contracts.ts'
import type { MinimaxCodeWebStatus } from '../../../shared/minimax-code-contracts.ts'
import { OPENCODE_GO_PROVIDER_ID, OPENCODE_GO_ROUTE_PREFIX, type OpenCodeGoWebStatus } from '../../../shared/opencode-go-contracts.ts'
import type { OpenDesignWebStatus } from '../../../shared/opendesign-contracts.ts'
import { QIANWEN_TOKEN_PLAN_PROVIDER_ID, type QianwenStatusDto } from '../../../shared/qianwen-token-plan-contracts.ts'
import { QODER_PROVIDER_ID, type QoderStatusDto } from '../../../shared/qoder-contracts.ts'
import { RELAYONE_PROVIDER_ID, type RelayOneStatusDto } from '../../../shared/relayone-contracts.ts'
import { STEP_CODE_PROVIDER_ID, type StepCodeStatusDto } from '../../../shared/step-code-contracts.ts'
import type { WorkBuddyWebStatus } from '../../../shared/workbuddy-contracts.ts'
import {
  ALIBABA_TOKEN_PLAN_PROVIDER_ID,
  ALIBABA_TOKEN_PLAN_ROUTE_PREFIX,
  type AtpQuotaDto,
  type AtpStatusDto,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { COPILOT_PROVIDER_ID, COPILOT_ROUTE_PREFIX, type CopilotWebStatus } from '../../../shared/copilot-contracts.ts'
import { LONGCAT_PROVIDER_ID, LONGCAT_ROUTE_PREFIX, type LongcatStatusDto } from '../../../shared/longcat-contracts.ts'
import { GROK_PROVIDER_ID, GROK_ROUTE_PREFIX, type GrokStatusDto } from '../../../shared/grok-contracts.ts'
import { OPENCODE_ZEN_PROVIDER_ID, OPENCODE_ZEN_ROUTE_PREFIX, type OpenCodeZenStatusDto } from '../../../shared/opencode-zen-contracts.ts'
import {
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_ROUTE_PREFIX,
  type QianfanStatusDto,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import {
  TENCENT_TOKENHUB_PROVIDER_ID,
  TENCENT_TOKENHUB_ROUTE_PREFIX,
  type TokenHubQuotaDto,
  type TokenHubStatusDto,
} from '../../../shared/tencent-tokenhub-contracts.ts'
import {
  VOLCENGINE_ARK_PROVIDER_ID,
  VOLCENGINE_ARK_ROUTE_PREFIX,
  type ArkQuotaDto,
  type ArkStatusDto,
} from '../../../shared/volcengine-ark-contracts.ts'
import { XIAOMI_MIMO_PROVIDER_ID, XIAOMI_MIMO_ROUTE_PREFIX, type XiaomiMimoStatusDto } from '../../../shared/xiaomi-mimo-contracts.ts'
import { CODEARTS_PROVIDER_ID, CODEARTS_PROVIDER_NAME, CODEARTS_ROUTE_PREFIX, type CodeartsStatusDto } from '../../../shared/codearts-contracts.ts'
import { VERCEL_TOKEN_PASS_PROVIDER_ID, VERCEL_TOKEN_PASS_ROUTE_PREFIX, type VercelTokenPassStatusDto } from '../../../shared/vercel-token-pass-contracts.ts'
import { DOUBAO_WORK_PROVIDER_ID, DOUBAO_WORK_PROVIDER_NAME, type DoubaoWorkStatusDto } from '../../../shared/doubao-work-contracts.ts'
import { quotaLevel } from '../../common/ComposerQuotaBadge.tsx'
import { formatPercent } from '../../common/format.ts'
import { createLineApi } from '../../common/line-api.ts'
import { AntigravityAcpApi } from '../../providers/antigravity-acp/api.ts'
import { PROVIDER_ROUTE_ID as ANTIGRAVITY_PROVIDER_ID } from '../../providers/antigravity-acp/route.ts'
import { summarizeToolActivity } from '../../providers/antigravity-acp/tool-activity.ts'
import { ClinePassApi } from '../../providers/cline-pass/api.ts'
import { SubscriptionApi } from '../../providers/codex-chatgpt/api.ts'
import { quotaWindows } from '../../providers/codex-chatgpt/quota.ts'
import * as glmApi from '../../providers/glm-coding-plan/api.ts'
import { QUOTA_WINDOW_MINUTES as GLM_WINDOW_MINUTES } from '../../providers/glm-coding-plan/locales.ts'
import { minimaxQuotaReadings } from '../../providers/minimax-code/quota.ts'
import { OpenDesignApi } from '../../providers/opendesign/api.ts'
import * as qianwenApi from '../../providers/qianwen-token-plan/api.ts'
import { qianwenCacheHitRatio } from '../../providers/qianwen-token-plan/useQianwenSection.ts'
import * as qoderApi from '../../providers/qoder/api.ts'
import * as relayOneApi from '../../providers/relayone/api.ts'
import { relayOneQuotaAmount, relayOneQuotaIsUnlimited, relayOneQuotaText } from '../../providers/relayone/quota-format.ts'
import * as stepCodeApi from '../../providers/step-code/api.ts'
import { QUOTA_WINDOW_MINUTES as STEP_WINDOW_MINUTES } from '../../providers/step-code/locales.ts'
import {
  clampPercent,
  formatResetCountdown,
  formatWindowDurationLabel,
  type QuotaBarItem,
  type QuotaFactItem,
  type SessionQuotaDict,
  type SessionQuotaSnapshot,
} from './model.ts'

export interface SessionQuotaAdapter<Status = unknown> {
  providerId: string
  readStatus(refresh: boolean): Promise<Status>
  poll?: {
    intervalMs: number
    shouldRefresh(status: Status): boolean
  }
  toSnapshot(
    status: Status,
    modelId: string | undefined,
    dict: SessionQuotaDict,
    nowMs?: number,
  ): SessionQuotaSnapshot | null
}

const codexApi = new SubscriptionApi()
const claudeApi = createLineApi('/claude/api', 'Claude')
const kimiApi = createLineApi('/kimi-code/api', 'Kimi Code')
const minimaxApi = createLineApi('/minimax-code/api', 'MiniMax Code')
const commandCodeApi = createLineApi('/command-code/api', 'Command Code')
const workBuddyApi = createLineApi('/workbuddy/api', 'WorkBuddy')
const clinePassApi = new ClinePassApi()
const openDesignApi = new OpenDesignApi()
const antigravityApi = new AntigravityAcpApi()
const openCodeGoApi = createLineApi(OPENCODE_GO_ROUTE_PREFIX, 'OpenCode Go')
const codeartsApi = createLineApi(CODEARTS_ROUTE_PREFIX, 'Huawei Cloud CodeArts')
const doubaoWorkApi = createLineApi('/doubao-work/api', 'Doubao Work')

function compactTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1_000) return String(Math.floor(value))
  if (value < 1_000_000) return (value / 1_000).toFixed(value < 10_000 ? 1 : 0) + 'K'
  return (value / 1_000_000).toFixed(1) + 'M'
}

function summarizeBars(bars: readonly QuotaBarItem[]): {
  summaryText: string
  summaryLevel: SessionQuotaSnapshot['summaryLevel']
  summaryPercent: number
} {
  const tightest = bars.reduce((best, current) =>
    current.remainingPercent < best.remainingPercent ? current : best)
  const rounded = Math.round(tightest.remainingPercent)
  return {
    summaryText: `${rounded}%`,
    summaryLevel: tightest.level,
    summaryPercent: rounded,
  }
}

export function codexToSnapshot(
  status: PluginStatusDto,
  modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (status.preferences?.quickQuotaVisible === false) return null
  const quota = status.quota
  if (quota === undefined || quota.buckets.length === 0) return null
  const model = modelId?.toLowerCase() ?? ''
  const wantsSpark = model.includes('spark')
  const bucket = wantsSpark
    ? quota.buckets.find((c) => `${c.id} ${c.name}`.toLowerCase().includes('spark'))
    : quota.buckets.find((c) => c.id === 'codex')
      ?? quota.buckets.find((c) => c.name.toLowerCase() === 'codex')
      ?? quota.buckets[0]
  if (bucket === undefined) return null

  const windows = [...quotaWindows(bucket)].sort(
    (a, b) => (a.windowDurationMins ?? Infinity) - (b.windowDurationMins ?? Infinity),
  )
  const bars: QuotaBarItem[] = windows.map((win, index) => {
    const remaining = clampPercent(100 - win.usedPercent)
    return {
      key: `${bucket.id}-${win.windowDurationMins ?? index}`,
      label: formatWindowDurationLabel(win.windowDurationMins, `#${index + 1}`, dict),
      remainingPercent: remaining,
      resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    }
  })

  const facts: QuotaFactItem[] = []
  if (quota.credits?.unlimited) {
    facts.push({ key: 'credits', label: dict.credits, value: dict.unlimited })
  } else if (quota.credits?.balance) {
    facts.push({ key: 'credits', label: dict.credits, value: quota.credits.balance })
  }
  if (quota.resetCredits && quota.resetCredits.availableCount > 0) {
    facts.push({ key: 'reset-credits', label: dict.resetCredits, value: String(quota.resetCredits.availableCount) })
  }
  if (bars.length === 0 && facts.length === 0) return null

  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }

  return {
    providerId: CODEX_CHATGPT_PROVIDER_ID,
    providerName: 'Codex',
    planBadge: bucket.planType ?? undefined,
    ...summary,
    bars,
    facts,
  }
}

export function claudeToSnapshot(
  status: ClaudeWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === null || status.quota === undefined) return null
  const bars: QuotaBarItem[] = []
  for (const win of status.quota.windows) {
    const remaining = win.remainingPercent
      ?? (win.usedPercent === null ? null : 100 - win.usedPercent)
    if (remaining === null || !Number.isFinite(remaining)) continue
    const clamped = clampPercent(remaining)
    bars.push({
      key: win.id,
      label: formatWindowDurationLabel(win.windowMinutes, win.label, dict),
      remainingPercent: clamped,
      resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
      level: quotaLevel(clamped),
    })
  }
  if (bars.length === 0) return null
  return {
    providerId: 'claude-subscription',
    providerName: 'Claude',
    planBadge: status.account?.subscriptionType ?? undefined,
    ...summarizeBars(bars),
    bars,
    facts: [],
  }
}

/** The two monthly pools share a 30-day duration but draw from different allowances, so their labels cannot come from duration alone. */
function kimiWindowLabel(win: KimiCodeUsageWindow, dict: SessionQuotaDict): string {
  if (win.id === 'limit_month_total' || win.id === 'monthTotal') return dict.windowKimiMonthlyMembership
  if (win.id === 'limit_month_code' || win.id === 'monthCode') return dict.windowKimiMonthlyCode
  if (win.label === 'Monthly (membership)') return dict.windowKimiMonthlyMembership
  if (win.label === 'Monthly (Kimi Code)') return dict.windowKimiMonthlyCode
  return formatWindowDurationLabel(win.windowDurationMins, win.label, dict)
}

export function kimiToSnapshot(
  status: KimiCodeWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === null || status.quota === undefined) return null
  const sorted = [...(status.quota.windows ?? [])].sort(
    (a, b) => (a.windowDurationMins ?? Infinity) - (b.windowDurationMins ?? Infinity),
  )
  const bars: QuotaBarItem[] = sorted.map((win) => {
    const remaining = clampPercent(100 - win.usedPercent)
    return {
      key: win.id,
      label: kimiWindowLabel(win, dict),
      remainingPercent: remaining,
      resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    }
  })
  const facts: QuotaFactItem[] = []
  const wallet = status.quota.extraUsage
  if (wallet !== null && wallet !== undefined && wallet.balanceCents !== null) {
    const amount = `${(wallet.balanceCents / 100).toFixed(2)} ${wallet.currency ?? ''}`.trim()
    facts.push({ key: 'wallet', label: dict.balance, value: amount })
  }
  if (bars.length === 0 && facts.length === 0) return null
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: 'kimi-code',
    providerName: 'Kimi Code',
    planBadge: status.quota.planName ?? undefined,
    ...summary,
    bars,
    facts,
  }
}

export function minimaxToSnapshot(
  status: MinimaxCodeWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === undefined) return null
  const quota = status.quota
  const readings = minimaxQuotaReadings(quota)
  const labels = { interval: dict.windowFiveHour, weekly: dict.windowWeekly, main: quota.label }
  const bars: QuotaBarItem[] = readings.map(win => ({
    key: `minimax-${win.key}`,
    label: labels[win.key],
    remainingPercent: win.remainingPercent,
    resetText: formatResetCountdown(win.resetsAtMs, dict, nowMs),
    ...(win.used !== undefined && win.total !== undefined
      ? { detailText: `${dict.quotaUsed} ${win.used} / ${win.total}` }
      : {}),
    level: quotaLevel(win.remainingPercent),
  }))
  const facts: QuotaFactItem[] = []
  if (bars.length === 0) {
    if (!quota.label) return null
    facts.push({ key: 'plan', label: dict.planTier, value: quota.label })
  }
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: 'minimax-code',
    providerName: 'MiniMax Code',
    ...(readings.length && readings[0]?.key !== 'main' && quota.label ? { planBadge: quota.label } : {}),
    ...summary,
    bars,
    facts,
  }
}

export function commandCodeToSnapshot(
  status: CommandCodeWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === null || status.quota === undefined) return null
  const quota = status.quota
  const sorted = [...(quota.windows ?? [])].sort(
    (a, b) => (a.windowDurationMins ?? Infinity) - (b.windowDurationMins ?? Infinity),
  )
  const bars: QuotaBarItem[] = sorted.map((win) => {
    const remaining = clampPercent(100 - win.usedPercent)
    return {
      key: win.id,
      label: formatWindowDurationLabel(win.windowDurationMins, win.label, dict),
      remainingPercent: remaining,
      resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    }
  })
  if (bars.length === 0) {
    for (const meter of quota.meters ?? []) {
      if (meter.remainingFraction === null || !Number.isFinite(meter.remainingFraction)) continue
      const remaining = clampPercent(meter.remainingFraction * 100)
      bars.push({
        key: meter.id,
        label: meter.label,
        remainingPercent: remaining,
        resetText: formatResetCountdown(meter.resetsAt, dict, nowMs),
        level: quotaLevel(remaining),
      })
    }
  }
  const facts: QuotaFactItem[] = []
  if (quota.unlimited) {
    facts.push({ key: 'unlimited', label: dict.credits, value: dict.unlimited })
  } else if (quota.creditBalance !== null) {
    facts.push({ key: 'credits', label: dict.credits, value: quota.creditBalance })
  }
  if (bars.length === 0 && facts.length === 0) return null
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: quota.unlimited ? '∞' : facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: 'command-code',
    providerName: 'Command Code',
    ...summary,
    bars,
    facts,
  }
}

export function glmToSnapshot(
  status: GlmStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === null || status.quota === undefined) return null
  const bars: QuotaBarItem[] = []
  for (const win of status.quota.windows) {
    if (typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent)) continue
    const remaining = clampPercent(100 - win.usedPercent)
    bars.push({
      key: win.key,
      label: formatWindowDurationLabel(GLM_WINDOW_MINUTES[win.key], win.key, dict),
      remainingPercent: remaining,
      resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    })
  }
  if (bars.length === 0) return null
  return {
    providerId: GLM_CODING_PLAN_PROVIDER_ID,
    providerName: 'GLM Coding Plan',
    planBadge: status.quota.planName ?? status.quota.planLevel ?? undefined,
    ...summarizeBars(bars),
    bars,
    facts: [],
  }
}

export function stepCodeToSnapshot(
  status: StepCodeStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === null || status.quota === undefined) return null
  const quota = status.quota
  const bars: QuotaBarItem[] = []
  const facts: QuotaFactItem[] = []
  if (quota.kind === 'windowed') {
    for (const win of quota.windows) {
      if (typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent)) continue
      const remaining = clampPercent(100 - win.usedPercent)
      bars.push({
        key: win.key,
        label: formatWindowDurationLabel(STEP_WINDOW_MINUTES[win.key], win.key, dict),
        remainingPercent: remaining,
        resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
        level: quotaLevel(remaining),
      })
    }
  } else if (quota.kind === 'credit') {
    quota.creditBuckets.forEach((bucket, index) => {
      facts.push({
        key: `bucket-${index}`,
        label: dict.creditBucket.replace('{index}', String(index + 1)),
        value: `${bucket.remaining} / ${bucket.total}`,
      })
    })
  }
  if (bars.length === 0 && facts.length === 0) return null
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: STEP_CODE_PROVIDER_ID,
    providerName: 'Step Code',
    planBadge: quota.planName ?? undefined,
    ...summary,
    bars,
    facts,
  }
}

export function clinePassToSnapshot(
  status: ClinePassWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.usage === null) return null
  const accounts = status.usage.accounts.filter((a) => a.ok && a.windows.length > 0)
  if (accounts.length === 0) return null
  const primary = accounts[0]!
  const bars: QuotaBarItem[] = primary.windows.map((win, index) => {
    const remaining = clampPercent(100 - win.percentUsed)
    return {
      key: `${primary.alias}-${index}`,
      label: win.label,
      remainingPercent: remaining,
      resetText: formatResetCountdown(win.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    }
  })
  if (bars.length === 0) return null
  return {
    providerId: 'cline-pass',
    providerName: 'Cline Pass',
    planBadge: primary.alias || undefined,
    ...summarizeBars(bars),
    bars,
    facts: [],
  }
}

export function qoderToSnapshot(
  status: QoderStatusDto,
  _modelId: string | undefined,
  _dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === null || status.quota === undefined) return null
  const bars: QuotaBarItem[] = []
  for (const bucket of status.quota.buckets) {
    if (bucket.total === null || bucket.total <= 0 || bucket.used === null) continue
    const remaining = clampPercent((1 - bucket.used / bucket.total) * 100)
    const unit = bucket.unit ? ` ${bucket.unit}` : ''
    bars.push({
      key: bucket.kind,
      label: bucket.kind,
      remainingPercent: remaining,
      detailText: bucket.remaining !== null ? `${bucket.remaining}${unit}` : undefined,
      level: quotaLevel(remaining),
    })
  }
  if (bars.length === 0) return null
  return {
    providerId: QODER_PROVIDER_ID,
    providerName: 'Qoder',
    ...summarizeBars(bars),
    bars,
    facts: [],
  }
}

export function openDesignToSnapshot(
  status: OpenDesignWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.usage === null) return null
  const readable = status.usage.accounts.filter((a) => a.ok && a.balanceUsd !== null)
  if (readable.length === 0) return null
  const account = readable[0]!
  const bars: QuotaBarItem[] = []
  if (account.codingPlan && account.codingPlan.error === '') {
    for (const win of account.codingPlan.windows) {
      const limit = Number(win.limitCredits)
      const left = Number(win.remainingCredits)
      if (!Number.isFinite(limit) || !Number.isFinite(left) || limit <= 0) continue
      const remaining = clampPercent((left / limit) * 100)
      bars.push({
        key: String(win.durationSeconds),
        label: formatWindowDurationLabel(win.durationSeconds / 60, `${win.durationSeconds}s`, dict),
        remainingPercent: remaining,
        level: quotaLevel(remaining),
      })
    }
  }
  const facts: QuotaFactItem[] = []
  if (account.balanceUsd !== null && account.balanceUsd !== '') {
    const balanceText = account.balanceUsd.startsWith('$') ? account.balanceUsd : `$${account.balanceUsd}`
    facts.push({ key: 'balance', label: dict.balance, value: balanceText })
  }
  if (bars.length === 0 && facts.length === 0) return null
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: 'opendesign',
    providerName: 'OpenDesign',
    ...summary,
    bars,
    facts,
  }
}

export function workBuddyToSnapshot(
  status: WorkBuddyWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated) return null
  if (status.pool?.paused === true) {
    const reason = status.pool.pauseReason ? ` — ${status.pool.pauseReason}` : ''
    return {
      providerId: 'workbuddy-subscription',
      providerName: 'WorkBuddy',
      summaryText: dict.poolPaused,
      summaryLevel: 'danger',
      summaryPercent: null,
      bars: [],
      facts: [],
      note: `${dict.poolPaused}${reason}`,
    }
  }
  const quota = status.quota
  if (quota === null || quota === undefined) return null
  const bars: QuotaBarItem[] = []
  for (const meter of quota.meters ?? []) {
    if (meter.remainingFraction === null || !Number.isFinite(meter.remainingFraction)) continue
    const remaining = clampPercent(meter.remainingFraction * 100)
    bars.push({
      key: meter.id,
      label: meter.label,
      remainingPercent: remaining,
      resetText: formatResetCountdown(meter.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    })
  }
  const facts: QuotaFactItem[] = []
  if (quota.remainingCredits !== null && Number.isFinite(quota.remainingCredits)) {
    facts.push({ key: 'credits', label: dict.credits, value: String(quota.remainingCredits) })
  }
  if (bars.length === 0 && facts.length === 0) return null
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: facts[0]!.value, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: 'workbuddy-subscription',
    providerName: 'WorkBuddy',
    ...summary,
    bars,
    facts,
  }
}

/**
 * Antigravity reports plan tier, token usage and the line's latest tool activity; no remaining
 * quota, so no bars. Tool activity is line-wide, so its label says so rather than implying this session.
 */
export function antigravityToSnapshot(
  status: AntigravityAcpStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  if (status.auth.authenticated !== true) return null
  const tier = status.auth.tier
  const usage = status.usage
  const activity = summarizeToolActivity(status.toolActivity, dict)
  if (tier === undefined && usage === undefined && activity === null) return null
  const facts: QuotaFactItem[] = []
  if (tier !== undefined) {
    facts.push({ key: 'tier', label: dict.planTier, value: tier.name })
  }
  if (usage !== undefined) {
    facts.push({ key: 'input', label: dict.lastInput, value: compactTokens(usage.inputTokens) })
    facts.push({ key: 'output', label: dict.lastOutput, value: compactTokens(usage.outputTokens) })
  }
  if (activity !== null) {
    facts.push({ key: 'tool-activity', label: dict.acpToolsLabel, value: activity })
  }
  return {
    providerId: ANTIGRAVITY_PROVIDER_ID,
    providerName: 'Antigravity',
    planBadge: tier?.name,
    // The activity line lives in its fact; the badge only needs a short marker when nothing else exists.
    summaryText: tier?.name ?? (usage !== undefined ? compactTokens(usage.inputTokens) : 'ACP'),
    summaryLevel: 'normal',
    summaryPercent: null,
    bars: [],
    facts,
  }
}

export function qianwenToSnapshot(
  status: QianwenStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || !status.cacheStats) return null
  const ratio = qianwenCacheHitRatio(status.cacheStats)
  if (ratio === null) return null
  const percent = clampPercent(Math.round(ratio * 100))
  const bars: QuotaBarItem[] = [{
    key: 'cache-hit',
    label: dict.cacheHit,
    remainingPercent: percent,
    level: quotaLevel(percent),
  }]
  const facts: QuotaFactItem[] = [{
    key: 'cache-read',
    label: dict.cacheRead,
    value: compactTokens(status.cacheStats.cacheReadTokens),
  }]
  return {
    providerId: QIANWEN_TOKEN_PLAN_PROVIDER_ID,
    providerName: 'Qianwen',
    ...summarizeBars(bars),
    bars,
    facts,
  }
}

export function relayOneToSnapshot(
  status: RelayOneStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  if (!status.authenticated || status.quota === undefined) return null
  const quota = status.quota
  const text = relayOneQuotaText(quota)
  if (text === null) return null
  const bars: QuotaBarItem[] = []
  const facts: QuotaFactItem[] = []
  if (!relayOneQuotaIsUnlimited(quota) && typeof quota.remainingPercent === 'number' && Number.isFinite(quota.remainingPercent)) {
    const remaining = clampPercent(quota.remainingPercent)
    bars.push({
      key: 'relayone-main',
      label: dict.quotaAvailable,
      remainingPercent: remaining,
      detailText: quota.state === 'stale' ? dict.quotaStale : undefined,
      level: quotaLevel(remaining),
    })
  }
  if (relayOneQuotaIsUnlimited(quota)) {
    facts.push({ key: 'unlimited', label: dict.quotaAvailable, value: dict.unlimited })
  } else {
    const available = relayOneQuotaAmount(quota.totalAvailable, quota.quotaPerUnit)
    const used = relayOneQuotaAmount(quota.totalUsed, quota.quotaPerUnit)
    const granted = relayOneQuotaAmount(quota.totalGranted, quota.quotaPerUnit)
    if (available !== null) facts.push({ key: 'avail', label: dict.quotaAvailable, value: available })
    if (used !== null) facts.push({ key: 'used', label: dict.quotaUsed, value: used })
    if (granted !== null) facts.push({ key: 'granted', label: dict.quotaGranted, value: granted })
  }
  if (bars.length === 0 && facts.length === 0) return null
  const summary = bars.length > 0
    ? summarizeBars(bars)
    : { summaryText: text, summaryLevel: 'normal' as const, summaryPercent: null }
  return {
    providerId: RELAYONE_PROVIDER_ID,
    providerName: 'MOSBRIDGE',
    ...summary,
    bars,
    facts,
  }
}

function activeOpenCodeGoAccount(status: OpenCodeGoWebStatus) {
  return status.accounts.find(account => account.id === status.activeAccountId)
    ?? status.accounts.find(account => account.isPrimary)
    ?? status.accounts[0]
}

async function readOpenCodeGoQuota(refresh: boolean): Promise<OpenCodeGoWebStatus> {
  if (!refresh) {
    const status = await openCodeGoApi.get<OpenCodeGoWebStatus>('/status')
    if (!status.authenticated || activeOpenCodeGoAccount(status)?.quota?.windows.length) return status
  }
  return openCodeGoApi.post<OpenCodeGoWebStatus>('/quota/refresh')
}

function openCodeGoToSnapshot(
  status: OpenCodeGoWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated) return null
  const account = activeOpenCodeGoAccount(status)
  const windows = account?.quota?.windows
  if (!windows?.length) return null

  const bars = windows.map((window, index) => {
    const remaining = clampPercent(100 - window.usedPercent)
    return {
      key: `opencode-go-${index}`,
      label: formatWindowDurationLabel(window.windowDurationMins, window.label || `#${index + 1}`, dict),
      remainingPercent: remaining,
      resetText: formatResetCountdown(window.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    }
  })
  return {
    providerId: OPENCODE_GO_PROVIDER_ID,
    providerName: 'OpenCode Go',
    planBadge: account?.planName,
    ...summarizeBars(bars),
    bars,
    facts: [],
  }
}

const arkApi = createLineApi(VOLCENGINE_ARK_ROUTE_PREFIX, '火山方舟')
const copilotApi = createLineApi(COPILOT_ROUTE_PREFIX, 'GitHub Copilot')
const qianfanPlanApi = createLineApi(QIANFAN_TOKEN_PLAN_ROUTE_PREFIX, '千帆 Token Plan')
const longcatApi = createLineApi(LONGCAT_ROUTE_PREFIX, 'LongCat')
const grokApi = createLineApi(GROK_ROUTE_PREFIX, 'Grok')
const xiaomiMimoApi = createLineApi(XIAOMI_MIMO_ROUTE_PREFIX, '小米 MiMo')
const tokenHubApi = createLineApi(TENCENT_TOKENHUB_ROUTE_PREFIX, '腾讯 TokenHub')
const atpApi = createLineApi(ALIBABA_TOKEN_PLAN_ROUTE_PREFIX, '阿里云百炼')
const openCodeZenApi = createLineApi(OPENCODE_ZEN_ROUTE_PREFIX, 'OpenCode Zen')
const vercelTokenPassApi = createLineApi(VERCEL_TOKEN_PASS_ROUTE_PREFIX, 'Vercel Token Pass')

/** The three counters every line's cache stats share; a hit rate needs all three. */
interface CacheCounters {
  cacheReadTokens: number
  missedInputTokens: number
  cacheWriteTokens: number
}

interface PlanWindow {
  label: string
  usedPercent: number
  resetsAt: number | null
}

/** Upstreams report what is spent while bars draw what is left; convert once here. */
function planWindowBars(windows: readonly PlanWindow[], dict: SessionQuotaDict, nowMs?: number): QuotaBarItem[] {
  const bars: QuotaBarItem[] = []
  for (const window of windows) {
    if (!Number.isFinite(window.usedPercent)) continue
    const remaining = clampPercent(100 - window.usedPercent)
    bars.push({
      key: window.label,
      label: window.label,
      remainingPercent: remaining,
      resetText: formatResetCountdown(window.resetsAt, dict, nowMs),
      level: quotaLevel(remaining),
    })
  }
  return bars
}

/** A zero denominator means nothing measured yet and renders as a placeholder, never 0%. Normal level keeps a high hit rate from reading as critical. */
function cacheOnlySnapshot(
  providerId: string,
  providerName: string,
  dict: SessionQuotaDict,
  stats: CacheCounters | null | undefined,
): SessionQuotaSnapshot | null {
  if (!stats) return null
  const denominator = stats.cacheReadTokens + stats.missedInputTokens + stats.cacheWriteTokens
  if (!Number.isFinite(denominator) || denominator <= 0) return null
  const percent = clampPercent(Math.round((stats.cacheReadTokens / denominator) * 100))
  const bars: QuotaBarItem[] = [{ key: 'cache-hit', label: dict.cacheHit, remainingPercent: percent, level: 'normal' }]
  const facts: QuotaFactItem[] = [{ key: 'cache-read', label: dict.cacheRead, value: compactTokens(stats.cacheReadTokens) }]
  return { providerId, providerName, ...summarizeBars(bars), bars, facts }
}

function cacheFacts(stats: CacheCounters | null | undefined, dict: SessionQuotaDict): QuotaFactItem[] {
  return stats
    ? [{ key: 'cache-read', label: dict.cacheRead, value: compactTokens(stats.cacheReadTokens) }]
    : []
}

/** The plan's windows when the control plane answered, else the cache bar when it had no windows. */
function planSnapshot(o: {
  providerId: string
  providerName: string
  windows: readonly PlanWindow[]
  tier: string | null
  dict: SessionQuotaDict
  nowMs?: number
  cacheStats?: CacheCounters | null
}): SessionQuotaSnapshot | null {
  const bars = planWindowBars(o.windows, o.dict, o.nowMs)
  if (bars.length === 0) return cacheOnlySnapshot(o.providerId, o.providerName, o.dict, o.cacheStats)
  return {
    providerId: o.providerId,
    providerName: o.providerName,
    planBadge: o.tier ?? undefined,
    ...summarizeBars(bars),
    bars,
    facts: cacheFacts(o.cacheStats, o.dict),
  }
}

export function arkToSnapshot(
  pair: { status: ArkStatusDto; quota: ArkQuotaDto | null },
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  return planSnapshot({
    providerId: VOLCENGINE_ARK_PROVIDER_ID,
    providerName: 'Ark',
    windows: pair.quota?.windows ?? [],
    tier: pair.quota?.tier ?? null,
    dict,
    nowMs,
    cacheStats: pair.status.cacheStats ?? null,
  })
}

export function tencentTokenHubToSnapshot(
  pair: { status: TokenHubStatusDto; quota: TokenHubQuotaDto | null },
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  return planSnapshot({
    providerId: TENCENT_TOKENHUB_PROVIDER_ID,
    providerName: 'TokenHub',
    windows: pair.quota?.windows ?? [],
    tier: pair.quota?.tier ?? null,
    dict,
    nowMs,
    cacheStats: pair.status.cacheStats ?? null,
  })
}

export function alibabaTokenPlanToSnapshot(
  pair: { status: AtpStatusDto; quota: AtpQuotaDto | null },
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  return planSnapshot({
    providerId: ALIBABA_TOKEN_PLAN_PROVIDER_ID,
    providerName: 'Bailian',
    windows: pair.quota?.windows ?? [],
    tier: pair.quota?.tier ?? null,
    dict,
    nowMs,
    cacheStats: pair.status.cacheStats ?? null,
  })
}

/** Copilot quota follows the account; no account has a measured window yet, so there is nothing honest to draw. */
export function copilotToSnapshot(
  status: CopilotWebStatus,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (status.accounts.length === 0) return null
  const activeId = status.activeAccountId ?? status.selectedAccountId
  const account = status.accounts.find(candidate => candidate.id === activeId) ?? status.accounts[0]
  const windows: PlanWindow[] = (account.quota?.windows ?? []).map(window => ({
    label: window.label,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt ?? null,
  }))
  if (windows.length === 0) return null
  const bars = planWindowBars(windows, dict, nowMs)
  return {
    providerId: COPILOT_PROVIDER_ID,
    providerName: 'Copilot',
    planBadge: account.planLabel,
    ...summarizeBars(bars),
    bars,
    facts: [],
  }
}

export function qianfanTokenPlanToSnapshot(
  status: QianfanStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  return cacheOnlySnapshot(QIANFAN_TOKEN_PLAN_PROVIDER_ID, 'Qianfan', dict, status.cacheStats)
}

export function longcatToSnapshot(
  status: LongcatStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  return cacheOnlySnapshot(LONGCAT_PROVIDER_ID, 'LongCat', dict, status.cacheStats)
}

export function grokToSnapshot(
  status: GrokStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  return cacheOnlySnapshot(GROK_PROVIDER_ID, 'Grok', dict, status.cacheStats)
}

export function xiaomiMimoToSnapshot(
  status: XiaomiMimoStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  return cacheOnlySnapshot(XIAOMI_MIMO_PROVIDER_ID, 'MiMo', dict, status.cacheStats)
}

export function openCodeZenToSnapshot(
  status: OpenCodeZenStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  return cacheOnlySnapshot(OPENCODE_ZEN_PROVIDER_ID, 'OpenCode Zen', dict, status.cacheStats)
}

export function vercelTokenPassToSnapshot(
  status: VercelTokenPassStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
): SessionQuotaSnapshot | null {
  return cacheOnlySnapshot(VERCEL_TOKEN_PASS_PROVIDER_ID, 'Vercel Token Pass', dict, status.cacheStats)
}

export function doubaoWorkToSnapshot(
  status: DoubaoWorkStatusDto,
  _modelId: string | undefined,
  dict: SessionQuotaDict,
  nowMs?: number,
): SessionQuotaSnapshot | null {
  if (!status.authenticated) return null
  const quota = status.quota
  if (quota === undefined) return null
  const bars: QuotaBarItem[] = []
  for (const [index, window] of quota.windows.entries()) {
    if (typeof window.remainingPercent !== 'number' || !Number.isFinite(window.remainingPercent)) continue
    const remaining = window.exhausted ? 0 : clampPercent(window.remainingPercent)
    const label = window.label.trim() !== ''
      ? window.label
      : window.windowDurationMins === undefined || window.windowDurationMins === null
        ? dict.creditBucket.replace('{index}', String(index + 1))
        : formatWindowDurationLabel(window.windowDurationMins, dict.creditBucket.replace('{index}', String(index + 1)), dict)
    bars.push({
      key: 'doubao-work-' + index,
      label,
      remainingPercent: remaining,
      ...(window.resetsAt === undefined || window.resetsAt === null
        ? {} : { resetText: formatResetCountdown(window.resetsAt, dict, nowMs) }),
      level: quotaLevel(remaining),
    })
  }
  if (bars.length === 0) return null
  const summary = summarizeBars(bars)
  return {
    providerId: DOUBAO_WORK_PROVIDER_ID,
    providerName: DOUBAO_WORK_PROVIDER_NAME,
    ...summary,
    ...(quota.planLabel === null ? {} : { planBadge: quota.planLabel }),
    bars,
    facts: [],
  }
}

export const SESSION_QUOTA_ADAPTERS: ReadonlyMap<string, SessionQuotaAdapter<any>> = new Map<string, SessionQuotaAdapter<any>>([
  [CODEX_CHATGPT_PROVIDER_ID, {
    providerId: CODEX_CHATGPT_PROVIDER_ID,
    readStatus: () => codexApi.status(),
    toSnapshot: codexToSnapshot,
  }],
  ['claude-subscription', {
    providerId: 'claude-subscription',
    readStatus: (refresh) => (refresh ? claudeApi.post<ClaudeWebStatus>('/quota') : claudeApi.get<ClaudeWebStatus>('/status')),
    toSnapshot: claudeToSnapshot,
  }],
  ['kimi-code', {
    providerId: 'kimi-code',
    readStatus: (refresh) => (refresh ? kimiApi.post<KimiCodeWebStatus>('/quota') : kimiApi.get<KimiCodeWebStatus>('/status')),
    toSnapshot: kimiToSnapshot,
  }],
  ['minimax-code', {
    providerId: 'minimax-code',
    readStatus: () => minimaxApi.get<MinimaxCodeWebStatus>('/quota'),
    toSnapshot: minimaxToSnapshot,
  }],
  ['command-code', {
    providerId: 'command-code',
    readStatus: (refresh) => (refresh ? commandCodeApi.post<CommandCodeWebStatus>('/quota') : commandCodeApi.get<CommandCodeWebStatus>('/status')),
    toSnapshot: commandCodeToSnapshot,
  }],
  [GLM_CODING_PLAN_PROVIDER_ID, {
    providerId: GLM_CODING_PLAN_PROVIDER_ID,
    readStatus: (refresh) => (refresh ? glmApi.post<GlmStatusDto>('/quota', {}) : glmApi.get<GlmStatusDto>('/status')),
    toSnapshot: glmToSnapshot,
  }],
  [STEP_CODE_PROVIDER_ID, {
    providerId: STEP_CODE_PROVIDER_ID,
    readStatus: (refresh) => (refresh ? stepCodeApi.post<StepCodeStatusDto>('/quota', {}) : stepCodeApi.get<StepCodeStatusDto>('/status')),
    toSnapshot: stepCodeToSnapshot,
  }],
  ['cline-pass', {
    providerId: 'cline-pass',
    readStatus: (refresh) => clinePassApi.status(refresh),
    toSnapshot: clinePassToSnapshot,
  }],
  [QODER_PROVIDER_ID, {
    providerId: QODER_PROVIDER_ID,
    readStatus: (refresh) => (refresh ? qoderApi.post<QoderStatusDto>('/quota', {}) : qoderApi.get<QoderStatusDto>('/status')),
    toSnapshot: qoderToSnapshot,
  }],
  ['opendesign', {
    providerId: 'opendesign',
    readStatus: () => openDesignApi.status(),
    toSnapshot: openDesignToSnapshot,
  }],
  ['workbuddy-subscription', {
    providerId: 'workbuddy-subscription',
    readStatus: (refresh) => (refresh ? workBuddyApi.post<WorkBuddyWebStatus>('/quota') : workBuddyApi.get<WorkBuddyWebStatus>('/status')),
    toSnapshot: workBuddyToSnapshot,
  }],
  [ANTIGRAVITY_PROVIDER_ID, {
    providerId: ANTIGRAVITY_PROVIDER_ID,
    readStatus: (refresh) => (refresh ? antigravityApi.refresh() : antigravityApi.status()),
    toSnapshot: antigravityToSnapshot,
  }],
  [QIANWEN_TOKEN_PLAN_PROVIDER_ID, {
    providerId: QIANWEN_TOKEN_PLAN_PROVIDER_ID,
    readStatus: () => qianwenApi.get<QianwenStatusDto>('/status'),
    toSnapshot: qianwenToSnapshot,
  }],
  [RELAYONE_PROVIDER_ID, {
    providerId: RELAYONE_PROVIDER_ID,
    readStatus: (refresh) => (refresh ? relayOneApi.post<RelayOneStatusDto>('/catalog/refresh', {}) : relayOneApi.get<RelayOneStatusDto>('/status')),
    toSnapshot: relayOneToSnapshot,
  }],
  [OPENCODE_GO_PROVIDER_ID, {
    providerId: OPENCODE_GO_PROVIDER_ID,
    readStatus: readOpenCodeGoQuota,
    toSnapshot: openCodeGoToSnapshot,
    poll: { intervalMs: 30_000, shouldRefresh: (status: OpenCodeGoWebStatus) => status.authenticated },
  }],
  [VOLCENGINE_ARK_PROVIDER_ID, {
    providerId: VOLCENGINE_ARK_PROVIDER_ID,
    readStatus: async () => ({
      status: await arkApi.get<ArkStatusDto>('/status'),
      quota: await arkApi.get<ArkQuotaDto>('/quota').catch(() => null),
    }),
    toSnapshot: arkToSnapshot,
  }],
  [TENCENT_TOKENHUB_PROVIDER_ID, {
    providerId: TENCENT_TOKENHUB_PROVIDER_ID,
    readStatus: async () => ({
      status: await tokenHubApi.get<TokenHubStatusDto>('/status'),
      quota: await tokenHubApi.get<TokenHubQuotaDto>('/quota').catch(() => null),
    }),
    toSnapshot: tencentTokenHubToSnapshot,
  }],
  [ALIBABA_TOKEN_PLAN_PROVIDER_ID, {
    providerId: ALIBABA_TOKEN_PLAN_PROVIDER_ID,
    readStatus: async () => ({
      status: await atpApi.get<AtpStatusDto>('/status'),
      quota: await atpApi.get<AtpQuotaDto>('/quota').catch(() => null),
    }),
    toSnapshot: alibabaTokenPlanToSnapshot,
  }],
  [COPILOT_PROVIDER_ID, {
    providerId: COPILOT_PROVIDER_ID,
    readStatus: () => copilotApi.get<CopilotWebStatus>('/status'),
    toSnapshot: copilotToSnapshot,
  }],
  [QIANFAN_TOKEN_PLAN_PROVIDER_ID, {
    providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
    readStatus: () => qianfanPlanApi.get<QianfanStatusDto>('/status'),
    toSnapshot: qianfanTokenPlanToSnapshot,
  }],
  [LONGCAT_PROVIDER_ID, {
    providerId: LONGCAT_PROVIDER_ID,
    readStatus: () => longcatApi.get<LongcatStatusDto>('/status'),
    toSnapshot: longcatToSnapshot,
  }],
  [XIAOMI_MIMO_PROVIDER_ID, {
    providerId: XIAOMI_MIMO_PROVIDER_ID,
    readStatus: () => xiaomiMimoApi.get<XiaomiMimoStatusDto>('/status'),
    toSnapshot: xiaomiMimoToSnapshot,
  }],
  [OPENCODE_ZEN_PROVIDER_ID, {
    providerId: OPENCODE_ZEN_PROVIDER_ID,
    readStatus: () => openCodeZenApi.get<OpenCodeZenStatusDto>('/status'),
    toSnapshot: openCodeZenToSnapshot,
  }],
  [GROK_PROVIDER_ID, {
    providerId: GROK_PROVIDER_ID,
    readStatus: () => grokApi.get<GrokStatusDto>('/status'),
    toSnapshot: grokToSnapshot,
  }],
  [CODEARTS_PROVIDER_ID, {
    providerId: CODEARTS_PROVIDER_ID,
    readStatus: (refresh) => refresh
      ? codeartsApi.post<CodeartsStatusDto>('/quota/refresh', {})
      : codeartsApi.get<CodeartsStatusDto>('/status'),
    toSnapshot: codeartsToSnapshot,
  }],
  [VERCEL_TOKEN_PASS_PROVIDER_ID, {
    providerId: VERCEL_TOKEN_PASS_PROVIDER_ID,
    readStatus: () => vercelTokenPassApi.get<VercelTokenPassStatusDto>('/status'),
    toSnapshot: vercelTokenPassToSnapshot,
  }],
  [DOUBAO_WORK_PROVIDER_ID, {
    providerId: DOUBAO_WORK_PROVIDER_ID,
    readStatus: (refresh) => refresh
      ? doubaoWorkApi.post<DoubaoWorkStatusDto>('/quota/refresh', {})
      : doubaoWorkApi.get<DoubaoWorkStatusDto>('/status'),
    toSnapshot: doubaoWorkToSnapshot,
  }],
])

function codeartsToSnapshot(status: CodeartsStatusDto, _modelId: string | undefined, dict: SessionQuotaDict): SessionQuotaSnapshot | null {
  const accounts = status.accounts ?? []
  const active = accounts.find(account => account.id === status.activeAccountId)
    ?? accounts.find(account => account.isPrimary) ?? accounts[0]
  const quota = active?.quota ?? status.quota
  if (quota === undefined) return null
  const bars: QuotaBarItem[] = []
  for (const [index, window] of quota.windows.entries()) {
    if (typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue
    const remainingPercent = clampPercent(100 - window.usedPercent)
    bars.push({
      key: 'codearts-' + index,
      label: formatWindowDurationLabel(window.windowDurationMins, dict.creditBucket.replace('{index}', '1'), dict),
      remainingPercent,
      ...(window.resetsAt === null || window.resetsAt === undefined ? {} : { resetText: formatResetCountdown(window.resetsAt, dict) }),
      level: quotaLevel(remainingPercent),
    })
  }
  if (bars.length === 0) return null
  const tightest = bars.reduce((lowest, bar) => bar.remainingPercent < lowest.remainingPercent ? bar : lowest)
  return {
    providerId: CODEARTS_PROVIDER_ID,
    providerName: CODEARTS_PROVIDER_NAME,
    ...(active?.planName === undefined || active.planName === '' ? {} : { planBadge: active.planName }),
    summaryText: formatRemainingPercent(tightest.remainingPercent),
    summaryLevel: tightest.level,
    summaryPercent: tightest.remainingPercent,
    bars,
    facts: [],
  }
}

export function formatRemainingPercent(value: number): string {
  // A boosted allowance can exceed 100%; only the gauge width is bounded by its track.
  return `${formatPercent(Math.max(0, value), 0)}%`
}
