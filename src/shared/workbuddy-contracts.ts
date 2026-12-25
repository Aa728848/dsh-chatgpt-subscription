/**
 * Wire contracts between the WorkBuddy host routes and the browser settings
 * card. Everything here is public: no credential ever crosses this boundary.
 */

import type { AccountPoolStatusDto, PoolAccountSummaryDto } from './account-pool-contracts.ts'
import type { PoolStorageDto } from './contracts.ts'
import type { AccountProtocolMode, ProtocolMode } from './protocol-preference.ts'

/**
 * Which deployment region an account belongs to.
 *
 * The two regions are separate backends serving overlapping-but-different model
 * catalogs, and a model asked of the wrong region answers 400 `code 11102`
 * ("service info not found") rather than failing over. The region is therefore
 * a property of the credential, not of the request.
 */
export type WorkBuddyRegion = 'cn' | 'intl'

/**
 * Local quota guardrails, as the settings card edits them.
 *
 * The host owns the enforcement; this is the wire shape. `0` means OFF for every
 * field, and all-off is the default, so an untouched install behaves exactly as
 * before the guardrails existed.
 */
export interface WorkBuddyGuardrailsDto {
  /** Stop serving an account whose remaining credits are below this. */
  reserveCredits: number
  /** Stop serving an account for the rest of the local day at this many tokens. */
  dailyTokens: number
  /** Stop serving one model for the rest of the local day at this many tokens. */
  modelDailyTokens: number
  /** Stop serving an account for the rest of the local day at this many credits, as the gateway bills them. */
  dailyCredits: number
  /**
   * Park a model on an account once its promotional quota reports this used percentage (1-100),
   * until the reset the gateway names. Only free or promotional models publish that quota.
   */
  quotaSkipPercent: number
}

/**
 * Optional account automations and tools. Every switch defaults OFF: each one either spends a request
 * the user did not make or claims a reward on the account, which only the user may decide to do.
 */
export interface WorkBuddyFeatureSettings {
  /** Redeem unlocked login-streak tiers and spend the lottery draws they grant (CN growth centre). */
  streakRewards: boolean
  /**
   * Spend makeup cards the account already holds on this month's missed check-in days, most recent
   * first, so the login streak is not broken (CN growth centre).
   */
  makeupCards: boolean
  /** Accept growth tasks and claim the rewards of tasks already completed. */
  growthTaskRewards: boolean
  /** Send the cat on its daily trip and collect the reward when it returns (CN growth centre). */
  catTravel: boolean
  /** Claim the one-time welcome gift (CN) or the one-time trial pack (international). */
  welcomeGift: boolean
  /** Send one daily chat activity event to the growth centre. */
  activityReport: boolean
  /** Run one finished web agent conversation per day on international accounts. */
  webActivity: boolean
  /** Offer the subscription's web search and page fetch as conversation tools. */
  webTools: boolean
  /** Offer the subscription's image generation and editing as a conversation tool. */
  imageTool: boolean
  /** Offer the subscription's video generation as a conversation tool. */
  videoTool: boolean
}

/** Shipped default: every automation and tool off. */
export const DEFAULT_WORKBUDDY_FEATURES: WorkBuddyFeatureSettings = {
  streakRewards: false,
  makeupCards: false,
  growthTaskRewards: false,
  catTravel: false,
  welcomeGift: false,
  activityReport: false,
  webActivity: false,
  webTools: false,
  imageTool: false,
  videoTool: false,
}

/** Keys of {@link WorkBuddyFeatureSettings}, in the order the card lists them. */
export const WORKBUDDY_FEATURE_KEYS: readonly (keyof WorkBuddyFeatureSettings)[] =
  Object.keys(DEFAULT_WORKBUDDY_FEATURES) as (keyof WorkBuddyFeatureSettings)[]

/** Narrow a stored or patched value; anything but an explicit `true` is off. */
export function normalizeWorkBuddyFeatures(value: unknown): WorkBuddyFeatureSettings {
  const record = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  const out = { ...DEFAULT_WORKBUDDY_FEATURES }
  for (const key of WORKBUDDY_FEATURE_KEYS) out[key] = record[key] === true
  return out
}

/** Tool names this line registers when the matching switch is on. */
export const WORKBUDDY_WEB_SEARCH_TOOL_NAME = 'workbuddy_web_search'
export const WORKBUDDY_WEB_FETCH_TOOL_NAME = 'workbuddy_web_fetch'
export const WORKBUDDY_IMAGE_TOOL_NAME = 'workbuddy_image'
export const WORKBUDDY_VIDEO_TOOL_NAME = 'workbuddy_video'

/** Aggregate state of the automation pass, account-less like the check-in summary. */
export interface WorkBuddyAutomationSummary {
  /** Whether at least one automation switch is on. */
  enabled: boolean
  totalAccounts: number
  /** Accounts the automation pass finished today. */
  doneToday: number
  /** Accounts that exhausted today's retry cap. */
  failedToday: number
  /** Accounts skipped today (for example, not signed in). */
  skippedToday: number
  /** Last pass that actually checked an account; skipped ticks leave it unchanged. */
  lastRunAt: number | null
  /** Latest read-only growth-task snapshots, absent before the first scan. */
  tasks?: WorkBuddyAutomationTaskSnapshot
}

export type WorkBuddyTaskClaimState = 'confirmed' | 'failed' | 'unconfirmed'

export interface WorkBuddyGrowthTaskDto {
  code: string
  name: string | null
  current: number | null
  target: number | null
  acceptStatus: string
  claimable: boolean
  claimState?: WorkBuddyTaskClaimState
  claimError?: string
}

export interface WorkBuddyAutomationAccountTasksDto {
  accountId: string
  fetchedAt: number
  tasks: WorkBuddyGrowthTaskDto[]
  error?: string
  /** An error answer kept the previous successful task list rather than replacing it with an empty one. */
  stale?: boolean
}

export interface WorkBuddyAutomationTaskSnapshot {
  fetchedAt: number
  accounts: WorkBuddyAutomationAccountTasksDto[]
}

/** Client families this line can present to the gateway. */
export type WorkBuddyOutboundProduct = 'cli' | 'workbuddy' | 'vscode'

/**
 * Stored preference for which client family requests present.
 *
 * `auto` assigns one product per account and keeps it for that account's whole
 * life; every other value pins it line-wide. The shipped default (`cli`) is the
 * identity this line has always sent.
 */
export type WorkBuddyOutboundSetting = 'auto' | WorkBuddyOutboundProduct

/**
 * Consumption multiplier of one model, per region. `/v3/config` publishes a `credits` string per
 * model (`x0.79 credits`, `x6.67`), the rate at which it consumes the package allowance; the
 * official client renders it as `6.67x`. Keyed by region because the backends differ
 * (`deepseek-v4.1-flash`: `0.11` on cn, `0.00` on intl); an unnamed region is absent, not guessed.
 * Values are bare numerics (`'0.79'`), never the wire spelling.
 */
export type WorkBuddyModelCredits = Partial<Record<WorkBuddyRegion, string>>

/**
 * Parse one gateway \`credits\` string into the bare multiplier it names. Measured shapes: \`x6.67\` (intl), \`x0.79
 * credits\` (cn), and \`''\` for a model whose publisher declares no rate. \`x0.00\` is deliberately kept — it is a real
 * declaration ("this model does not consume allowance"), not a missing value, so it must not be confused with the empty
 * string that means nothing is known. The return is \`null\` rather than \`0\` for anything unparseable, so a caller can
 * tell "no rate published" from "a rate of zero".
 */
export function parseWorkBuddyCreditMultiplier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const stripped = raw.replace(/\s*credits\s*$/i, '').trim().replace(/^[x×]/i, '').trim()
  if (stripped === '') return null
  const value = Number(stripped)
  if (!Number.isFinite(value) || value < 0) return null
  return stripped
}

/**
 * Reasoning levels this route can name. Deliberately the widest set any model declares, so a
 * saved default survives a model switch. The settings card renders the subset the account's
 * models actually declare.
 */
export type WorkBuddyReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Every level this route can name, in escalating order (the card's sort key). `none` is not a rung
 * of any ladder: it is the spelling that turns the reasoning trace OFF upstream (`reasoning_effort:
 * "none"`, the value the sibling gateway sends on cheap calls). It is offered only on a model the
 * catalog marks `canDisableThinking`, so it sorts below everything and never converges a level onto
 * a ladder.
 */
export const WORKBUDDY_REASONING_EFFORTS: readonly WorkBuddyReasoningEffort[] =
  ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * Ladder of a WorkBuddy model that leaves the level choice to the gateway. `/v3/config` publishes
 * either an explicit `supportedEfforts` list or a lone `{ effort }` default. A lone default is not
 * a one-entry ladder: the model accepts the standard `low`/`high`/`max` rungs, and every other
 * value is snapped to the nearest rung rather than honoured.
 */
export const WORKBUDDY_STANDARD_EFFORTS: readonly WorkBuddyReasoningEffort[] =
  ['low', 'high', 'max']

/**
 * Snap a level onto the nearest rung a model's ladder actually exposes. The gateway names a default from a wider vocabulary than the ladder it publishes for the same model: an
 * effort-only entry — the shape `kimi-k3` publishes — names a single default while exposing only `low`/`high`/`max`. Letting an unlisted value through is not cosmetic — a
 * default outside the ladder is discarded by the level-resolution step, the request then carries no `reasoning_effort`, and the model returns an EMPTY `reasoning_content`
 * (measured on `minimax-m3` while that id was still served: 0 characters across three samples, versus 282-659 with the field). Ties resolve upward, which is the mapping the
 * sibling Kimi line documents for `medium`. A ladder that names no level (a text-only model) yields nothing to converge to.
 */
export function convergeWorkBuddyEffort(
  effort: string,
  ladder: readonly string[],
): WorkBuddyReasoningEffort | null {
  if (ladder.length === 0) return null
  const rank = (value: string): number => {
    const index = WORKBUDDY_REASONING_EFFORTS.indexOf(value.trim().toLowerCase() as WorkBuddyReasoningEffort)
    // An unrecognised level is placed at the middle rung rather than at an
    // extreme, so it can never silently pick the cheapest or the most costly.
    return index === -1 ? WORKBUDDY_REASONING_EFFORTS.indexOf('high') : index
  }
  const target = rank(effort)
  let best = ladder[0]!
  for (const candidate of ladder) {
    const distance = Math.abs(rank(candidate) - target)
    const bestDistance = Math.abs(rank(best) - target)
    if (distance < bestDistance || (distance === bestDistance && rank(candidate) > rank(best))) {
      best = candidate
    }
  }
  // The ladder is the model's own declaration, so a hit is always a nameable
  // level; the cast only records what the caller's data already guarantees.
  return best as WorkBuddyReasoningEffort
}

/** One model offered by the WorkBuddy subscription. */
export interface WorkBuddyModelOption {
  id: string
  name: string
  /** Enabled models are the ones DSH offers in the conversation model picker. */
  enabled: boolean
  /** Context window this route assumes when the caller saves no override. */
  defaultContextWindow: number
  /** Effective context window: the override when one is saved, else the default. */
  contextWindow: number
  /** Maximum output tokens this route requests when a caller omits one. */
  defaultMaxTokens: number
  /** Reasoning levels this route exposes; absent for non-reasoning models. */
  reasoningEfforts?: string[]
  /** Whether the model accepts image input on this route. */
  supportsImage: boolean
  /** Regions that serve this model; the account's own region must be listed. */
  regions: WorkBuddyRegion[]
  /**
   * Consumption multiplier per region, as the gateway declares it. Absent when nothing usable was published for this model —
   * an unreachable gateway served by the shipped fallback for a model it does not rate, or an account whose region is not
   * among the keys. The card must then show no multiplier rather than a placeholder: a guessed rate on a spend figure is
   * worse than a missing one.
   */
  credits?: WorkBuddyModelCredits
  /** One-line description shown beside the model in the settings card. */
  description?: string
}

/**
 * Daily check-in preference for the CN-region billing activity.
 *
 * The activity is CN-only: the international deployment answers no check-in
 * surface, so the scheduler skips those accounts outright. There is no window
 * to configure: the first tick after the host starts is the daily run.
 */
export interface WorkBuddyCheckinSettings {
  /** Whether the in-process scheduler signs eligible accounts in. */
  enabled: boolean
}

/**
 * Aggregate check-in state the settings card renders.
 *
 * Deliberately account-less: the card shows one line ("checked in x/y today"),
 * not a per-account breakdown, so no account identity crosses here either.
 */
export interface WorkBuddyCheckinSummary {
  enabled: boolean
  /** CN-region accounts eligible for the check-in activity. */
  totalAccounts: number
  /** Accounts confirmed signed in today (already signed, or signed by a run). */
  doneToday: number
  /**
   * Accounts whose activity reported no entitlement today. Kept apart from {@link doneToday}:
   * "the activity is inactive" is not "you are checked in", so they must not be counted as a
   * sign-in.
   */
  skippedToday: number
  /** Accounts that exhausted today's retry cap without signing in. */
  failedToday: number
  /** Unix milliseconds the scheduler last actually checked an account, automatic or manual. */
  lastRunAt: number | null
}

/** The earliest-expiring batch of credits a CN billing response still reports as usable. */
export interface WorkBuddyCreditExpiry {
  /** Unix milliseconds this batch expires. */
  expiresAt: number
  /** Credits left in this batch. */
  remainingCredits: number
}

/** One credit allowance reported by the billing service. */
export interface WorkBuddyMeter {
  id: string
  label: string
  /** Used fraction in [0, 1] when the service reports a bounded allowance. */
  usedFraction: number | null
  /** Remaining fraction in [0, 1], when the service reports one. */
  remainingFraction: number | null
  used: string | null
  limit: string | null
  /** Unix milliseconds the meter resets, when reported. */
  resetsAt: number | null
  description: string | null
}

/** Account identity read from the local CodeBuddy credential file. */
export interface WorkBuddyAccount {
  /** Stable, non-secret selection key derived from region + account identity. */
  id: string
  uid: string | null
  nickname: string | null
  /** Tencent UIN, masked by the card rather than sent in full. */
  uin: string | null
  /** Account kind the client reports, e.g. `personal`. */
  accountType: string | null
  /** Enterprise/tenant id when the account is an enterprise one. */
  enterpriseId: string | null
  region: WorkBuddyRegion
  /** Backend base URL this account's region resolves to. */
  backend: string
  /** Auth domain recorded in the credential, e.g. `copilot.tencent.com`. */
  domain: string
  /** Unix milliseconds the access token expires. */
  expiresAt: number | null
  /** File the credential was read from; null for plugin-managed accounts. */
  sourceFile: string | null
  /** Desktop credentials are external; managed credentials belong to this plugin. */
  source: 'desktop' | 'managed'
  /** Managed credentials may be deleted; desktop credentials may only be hidden. */
  removable: boolean
  /** Hidden desktop accounts do not participate in automatic selection. */
  hidden: boolean
}

/** One WorkBuddy account as the shared pool card renders it. Never carries a token. */
export interface WorkBuddyAccountSummaryDto extends PoolAccountSummaryDto {
  region: WorkBuddyRegion
  /** Which store owns the credential; only managed accounts may be deleted. */
  source: 'desktop' | 'managed'
  /** Whether the card may offer Delete for this account. */
  removable: boolean
  nickname?: string
  /** Tencent UIN, masked by the card rather than shown in full. */
  uin?: string
  /** IDE file a desktop account was adopted from. */
  sourceFile?: string
  /** Auth domain recorded in the credential, e.g. `copilot.tencent.com`. */
  domain?: string
  /** Backend base URL the account's region resolves to. */
  backend?: string
  /** Account kind the client reports, e.g. `personal`. */
  accountType?: string
  /**
   * Whether the plugin currently routes to this account.
   *
   * Distinct from the pool's `activeAccountId`: a hidden account keeps its
   * place in the pool but is not offered for routing while hidden.
   */
  hidden?: boolean
  /**
   * Models this account is parked on, as the line's pool knows them. Line-private on purpose: the shared
   * `PoolAccountSummaryDto` carries no per-model cooldown, because a model park is a fact about THIS gateway's account ×
   * model metering and nothing else. Widening the shared DTO would make every other line answer a field it never fills; this
   * extension keeps the fact where it belongs and still reaches the routes and the card.
   */
  modelCooldowns?: WorkBuddyModelCooldownDto[]
  /**
   * Account-scoped refusal the gateway reported, when it reported one.
   *
   * Distinct from both cooldowns above: a cooldown lifts on its own and parks
   * one model or one account for a while, while a restriction says the account
   * itself may not be served at all and the pool must stop selecting it.
   */
  restriction?: WorkBuddyAccountRestrictionDto
  /** CN only: the earliest-expiring batch among credits that still have a balance. */
  nextCreditExpiry?: WorkBuddyCreditExpiry | null
  /** CN only: every usable credit batch, merged at equal expiry instants and sorted ascending. */
  creditExpiries?: WorkBuddyCreditExpiry[]
}

/** One point-in-time quota snapshot for the signed-in WorkBuddy account. */
export interface WorkBuddyAccountQuota {
  account: WorkBuddyAccount
  /** Package name the billing service reports, e.g. `Free Plan Subscription`. */
  packageName: string | null
  /** Total credits the package grants, as reported. */
  totalCredits: number | null
  /** Credits remaining in the current cycle. */
  remainingCredits: number | null
  /** Credits consumed in the current cycle. */
  cycleUsedCredits: number | null
  /** Cycle allowance, when the service reports a per-cycle cap. */
  cycleCredits: number | null
  /** Start of the current billing cycle, as Unix milliseconds. */
  cycleStartsAt: number | null
  /** End of the current billing cycle, as Unix milliseconds. */
  cycleEndsAt: number | null
  /** CN only: the earliest-expiring batch among credits that still have a balance. */
  nextCreditExpiry?: WorkBuddyCreditExpiry | null
  creditExpiries?: WorkBuddyCreditExpiry[]
  meters: WorkBuddyMeter[]
  /** When this snapshot was read. */
  fetchedAt: number
  /** Billing routes that answered, for diagnostics in the settings card. */
  sources: string[]
}

export type WorkBuddyModelRuleMode = 'allow' | 'deny'

export interface WorkBuddyModelRule {
  id: string
  name: string
  mode: WorkBuddyModelRuleMode
  modelIds: string[]
  /** Empty means the rule is saved but does not apply to any account. */
  accountIds: string[]
}

/** Everything the settings card and the composer badge render. */
export interface WorkBuddyWebStatus extends Partial<AccountPoolStatusDto> {
  enabled?: boolean
  authenticated: boolean
  hasCredentials: boolean
  /** Where credentials are read from; the local CodeBuddy auth directory. */
  authDirectory: string
  /** Storage description for the plugin's own settings file. */
  storagePath: string
  account: WorkBuddyAccount | null
  quota: WorkBuddyAccountQuota | null
  lastFetchedAt: number | null
  /**
   * Whether a quota refresh is running behind this answer.
   *
   * The card renders the snapshot it already had instead of waiting on the
   * upstream request; when this is true the client asks again shortly so the
   * refreshed snapshot reaches the UI.
   */
  quotaRefreshing?: boolean
  models: WorkBuddyModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: WorkBuddyReasoningEffort | null
  /** Account selected for model discovery and all requests; null means automatic. */
  selectedAccountId: string | null
  /** Encrypted storage used for accounts added from this plugin. */
  managedStoragePath: string
  /** Route the plugin currently serves; false when another plugin owns it. */
  serving: boolean
  /** Diagnostic when the route is owned by a different adapter family. */
  conflict: string | null
  /** Pool summaries the shared account card renders; empty without a pool. */
  accounts?: WorkBuddyAccountSummaryDto[]
  /** Aggregate daily check-in state; absent when the host predates check-in. */
  checkin?: WorkBuddyCheckinSummary | null
  /** Which client identity chat requests present. */
  outboundIdentity?: WorkBuddyOutboundSetting
  /** Line-wide API protocol preference; `auto` follows the model and region. */
  protocol: ProtocolMode<WorkBuddyModelProtocol>
  /** Per-account protocol overrides keyed by the public account id. */
  accountProtocols: Record<string, AccountProtocolMode<WorkBuddyModelProtocol>>
  /** Local quota guardrails currently armed (all zero when off). */
  guardrails?: WorkBuddyGuardrailsDto
  /** Optional automations and tools; absent when the host predates them. */
  features?: WorkBuddyFeatureSettings
  /** Automation pass state; absent when the host predates it. */
  automation?: WorkBuddyAutomationSummary | null
  modelRules?: WorkBuddyModelRule[]
  preferExpiringCredits?: boolean
  /**
   * Whether this process holds the key that opens `$wbEncrypted` credentials.
   *
   * False with {@link sealedAccounts} above zero is the actionable state: the
   * desktop client has sealed its tokens and nothing can read them yet.
   */
  atRestKeySet?: boolean
  /** Sealed desktop credential files the last scan met. */
  sealedAccounts?: number
  /** Why the last sealed file refused to open, when one did. */
  sealedAccountsError?: string | null
  /**
   * Whole-pool state: pause, restricted accounts, and where the pool is kept.
   *
   * Absent means the host predates pool persistence, which is not the same as
   * "not paused" — a card must render nothing rather than "running".
   */
  pool?: WorkBuddyPoolStateDto
}

/** Patch accepted by the models/settings route. */
export interface WorkBuddySettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[]
  /** A number sets an override for that model; `null` restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: WorkBuddyReasoningEffort | null
  selectedAccountId?: string | null
  /** Partial check-in update; omitted fields keep their stored value. */
  checkin?: Partial<WorkBuddyCheckinSettings>
  /** Which client identity chat requests present. */
  outboundIdentity?: WorkBuddyOutboundSetting
  /** Line-wide API protocol preference; omitted keeps the stored value. */
  protocol?: ProtocolMode<WorkBuddyModelProtocol>
  /** Per-account overrides merged by account id; omitted keeps the stored map. */
  accountProtocols?: Record<string, AccountProtocolMode<WorkBuddyModelProtocol>>
  /** Partial guardrail update; omitted fields keep their stored value. */
  guardrails?: Partial<WorkBuddyGuardrailsDto>
  /** Partial feature update; omitted switches keep their stored value. */
  features?: Partial<WorkBuddyFeatureSettings>
  modelRules?: WorkBuddyModelRule[]
  preferExpiringCredits?: boolean
}

/** Result of a connection test against the upstream chat endpoint. */
export interface WorkBuddyConnectionDto {
  connected: boolean
  account: WorkBuddyAccount | null
  /** Round-trip time of the probe request. */
  latencyMs: number
  /** Model the probe asked for. */
  model: string
  checkedAt: number
}

/**
 * Gateway code for an account the subscription itself refuses to serve. Distinct from every code the host names elsewhere: `11102` is one model the region does not serve and `6004` is a usage window, while this one bars the ACCOUNT — the
 * pool must stop selecting it rather than park one model on it. PROVENANCE — read from upstream source, not inferred: - `magpie-community/plugins` @ `1e7122e1`, `packages/workbuddy/index.mjs` L2770-2780 defines the code as the gateway's
 * restricted-account signal (`RESTRICTED_CODE = 11140`) together with the wording a restricted account is answered with — the account is barred from being served, not one model parked. - `ardeyouxipianyi/workbuddy2api-hub` @ `1ea7f61e`,
 * `wb_proxy.py` L14253-14333 handles the same code, so the classification (account-scoped rather than model-scoped) is corroborated by two independent clients rather than by a single reading. Still open, and stated as open: the exact `msg`
 * text and the reset instant a LIVE gateway attaches to the code are a measurement this wave does not make. Treat `11140` as "account barred" — do not parse its message for a duration.
 */
export const WORKBUDDY_RESTRICTED_ACCOUNT_CODE = 11140 as const

/**
 * One model an account is parked on, inside the account's own eligibility.
 *
 * The account can still serve every model NOT named here, which is why this is
 * a list on the account rather than a second account-level cooldown: a card
 * that only drew `cooldownUntil` would report the account as available while
 * the one model the request wants is the one that is refused.
 */
export interface WorkBuddyModelCooldownDto {
  /** Model id in the vocabulary of the catalog the pool routed with. */
  model: string
  /** Unix milliseconds the park lifts; a past value is already lifted. */
  cooldownUntil: number
}

/** An account-scoped refusal, as the settings card reports it. */
export interface WorkBuddyAccountRestrictionDto {
  /**
   * Gateway code. {@link WORKBUDDY_RESTRICTED_ACCOUNT_CODE} is the one that
   * bars the account itself; `11158` is the same shape for a single model an
   * account has no entitlement for.
   */
  code: number
  /** Upstream `msg` when one came with the code. Never a credential. */
  message?: string
  /** Unix milliseconds the refusal lifts, when the gateway names one. */
  until?: number
}

/**
 * Whole-pool state the settings card and the composer badge read.
 *
 * A pause is a decision about the POOL — nothing is routable right now — and no
 * per-account field can express it. Drawing "3 accounts available" while the
 * pool is stopped for one restricted account is exactly the lie this exists to
 * prevent, so the pause is reported on its own and the card renders it first.
 */
export interface WorkBuddyPoolStateDto {
  /** Whether new requests are refused right now. */
  paused: boolean
  /** Why the pool is paused, when it is. Composed by the host, never a token. */
  pauseReason?: string
  /** Unix milliseconds the pause began. */
  pausedSince?: number
  /**
   * Unix milliseconds the pause lifts on its own. Absent means it does not lift
   * without the user (every account restricted, or a manual pause).
   */
  pausedUntil?: number
  /** Account ids currently barred by a {@link WorkBuddyAccountRestrictionDto}. */
  restrictedAccountIds?: string[]
  /**
   * Which backend holds the pool document, and whether it encrypts it at rest. Deliberately the SHARED `PoolStorageDto`
   * (`src/shared/contracts.ts`), not a line-private copy. The account-pool storage choice is one deployment fact — `mode: 'keyring' |
   * 'credentials'` resolved to `backend: 'keyring' | 'credentials' | 'dpapi' | 'keychain'`, with `encrypted` and an `unavailable` reason code —
   * and every line's card has to answer it the same way. A line-private shape would let a card name a store the host is not actually using, which
   * is the one thing this field exists to prevent. Absent means the host predates pool persistence — not "unencrypted".
   */
  storage?: PoolStorageDto
}

/**
 * The parks of one account that have not lifted yet.
 *
 * `now` is a parameter rather than a hidden `Date.now()` so one render walks a
 * consistent instant. An expired park is dropped rather than reported: a card
 * that lists a park that already lifted tells the user an eligible account is
 * unavailable.
 */
export function liveWorkBuddyModelCooldowns(
  cooldowns: readonly WorkBuddyModelCooldownDto[] | undefined,
  now: number,
): WorkBuddyModelCooldownDto[] {
  return (cooldowns ?? []).filter((entry) => entry.cooldownUntil > now)
}

/**
 * Which wire protocol one model is served on. The subscription speaks four. OpenAI Chat Completions serves the
 * domestic models; Anthropic Messages serves Claude on both deployments; OpenAI Responses serves the international
 * GPT series; Google Generate Content serves the international Gemini series. Everything downstream — routes,
 * adapter, mapper — picks its path and its reasoning field from here, never from a model name spelled out again.
 */
export const WORKBUDDY_PROTOCOLS = ['chat-completions', 'anthropic-messages', 'responses', 'generate-content'] as const

/** One API protocol WorkBuddy can present; derived from the wire vocabulary so validation and types stay aligned. */
export type WorkBuddyModelProtocol = (typeof WORKBUDDY_PROTOCOLS)[number]

/** Regions whose deployment serves the Anthropic Messages surface. Both deployments now serve the Claude series. */
export const WORKBUDDY_MESSAGES_REGIONS: readonly WorkBuddyRegion[] = ['cn', 'intl']

/**
 * How each protocol accepts a reasoning level. Chat completions takes `reasoning_effort`, Anthropic's shape asks for
 * thinking (`thinking.type: adaptive` plus `output_config.effort`), OpenAI Responses takes its own `reasoning.effort`
 * object, and Gemini Generate Content takes its thinking controls in its own declared protocol payload. The four values
 * name the protocol-owned field family so a caller never substitutes one protocol's spelling for another's.
 */
export type WorkBuddyProtocolReasoning = 'chat-effort' | 'anthropic-thinking' | 'responses-reasoning' | 'gemini-thinking'

export const WORKBUDDY_PROTOCOL_REASONING: Readonly<
  Record<WorkBuddyModelProtocol, WorkBuddyProtocolReasoning>
> = {
  'chat-completions': 'chat-effort',
  'anthropic-messages': 'anthropic-thinking',
  responses: 'responses-reasoning',
  'generate-content': 'gemini-thinking',
}

/** One model's route on one region, frozen for the mapper wave to consume. */
export interface WorkBuddyModelRouteDto {
  /** Model id, in whichever vocabulary the caller resolved it. */
  model: string
  region: WorkBuddyRegion
  protocol: WorkBuddyModelProtocol
  /** Reasoning field this protocol honours (see {@link WORKBUDDY_PROTOCOL_REASONING}). */
  reasoning: WorkBuddyProtocolReasoning
}

/** Whether a model id is Anthropic's own, which is what Messages routability keys on. */
export function isWorkBuddyClaudeModel(model: string): boolean {
  return /^claude-/i.test(model.trim())
}

/** Whether a model id belongs to the OpenAI GPT series served by the international deployment. */
export function isWorkBuddyGptModel(model: string): boolean {
  return /^gpt-/i.test(model.trim())
}

/** Whether a model id belongs to Google's Gemini series served by the international deployment. */
export function isWorkBuddyGeminiModel(model: string): boolean {
  return /^gemini-/i.test(model.trim())
}

/**
 * Route one model on one region. Each model family has its own wire protocol: Claude speaks Anthropic Messages on
 * both deployments, the international GPT series speaks OpenAI Responses, and the international Gemini series speaks
 * Google Generate Content. Everything else, including dynamic routing aliases, keeps the original Chat Completions
 * route; an unknown model is never guessed into a new protocol from a loose suffix.
 */
export function workBuddyModelRoute(
  model: string,
  region: WorkBuddyRegion,
): WorkBuddyModelRouteDto {
  let protocol: WorkBuddyModelProtocol = 'chat-completions'
  if (isWorkBuddyClaudeModel(model) && WORKBUDDY_MESSAGES_REGIONS.includes(region)) protocol = 'anthropic-messages'
  else if (region === 'intl' && isWorkBuddyGptModel(model)) protocol = 'responses'
  else if (region === 'intl' && isWorkBuddyGeminiModel(model)) protocol = 'generate-content'
  return { model, region, protocol, reasoning: WORKBUDDY_PROTOCOL_REASONING[protocol] }
}
