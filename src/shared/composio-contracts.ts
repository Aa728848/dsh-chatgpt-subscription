/** Public host/client contract for the experimental Composio Remote Workbench line. API keys stay host-side. */
import type {
  SingleKeyConnectionDto,
  SingleKeyModelOptionBase,
  SingleKeySettingsUpdateBase,
  SingleKeyStatusBase,
} from './single-key-contracts.ts'
import type { AccountRotationStrategy, PoolAccountSummaryDto } from './account-pool-contracts.ts'

export const COMPOSIO_PROVIDER_ID = 'composio'
export const COMPOSIO_PROVIDER_NAME = 'Composio Sandbox (experimental)'
export const COMPOSIO_ROUTE_PREFIX = '/composio/api'
export const COMPOSIO_ARENA_DEFAULT_MODEL = 'openai/gpt-6.1-sol'
export const COMPOSIO_MODEL_ID = COMPOSIO_ARENA_DEFAULT_MODEL
/** Synthetic namespace for per-call Tool Router sessions; never an account identifier or API key. */
export const COMPOSIO_SESSION_USER_ID = 'dsh-composio-experimental'
/** Default Dashboard Arena model. */
export const COMPOSIO_HELPER_DEFAULT_MODEL = COMPOSIO_ARENA_DEFAULT_MODEL
/** Minimum/legacy local estimate constants retained for override validation and settings migration. */
export const COMPOSIO_LOCAL_CONTEXT_WINDOW = 32_000
export const COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS = 4_096
/** Margin for role markers and rough tokenizer differences in the local input estimate. */
export const COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS = 256
/** Conservative local allowance per attached image, matching the host context meter's fallback. */
export const COMPOSIO_IMAGE_INPUT_ESTIMATE_TOKENS = 1_600
/** Minimum room left for user text after reserving output and margins. */
export const COMPOSIO_MIN_INPUT_ESTIMATE_TOKENS = 64
export const COMPOSIO_MIN_CONTEXT_WINDOW = COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS + COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS + COMPOSIO_MIN_INPUT_ESTIMATE_TOKENS

export type ComposioReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ComposioModelOption extends SingleKeyModelOptionBase<ComposioReasoningEffort> {
  supportsTools: true
  experimental: true
  /** False: context and max output are upstream facts; defaultMaxTokens may be a conservative request budget. */
  localBudgetOnly: false
  fixedWireModel: string
  /** DTO mirror of the local reservation; the adapter does not advertise it as a resolved defaultMaxTokens cap. */
  localOutputReservationTokens: number
}

export interface ComposioSettingsUpdateDto extends SingleKeySettingsUpdateBase<ComposioReasoningEffort> {}

export interface ComposioAccountSummaryDto extends PoolAccountSummaryDto {
  /** Organization named by the captured Dashboard session. It is not secret. */
  orgSlug: string
}

export interface ComposioStatusDto extends SingleKeyStatusBase<
  typeof COMPOSIO_PROVIDER_ID,
  ComposioModelOption,
  ComposioReasoningEffort
> {
  quotaSupported: false
  experimental: true
  helperDefaultModel: string
  accounts: ComposioAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  poolInstalled: boolean
}

export interface ComposioConnectionDto extends SingleKeyConnectionDto {}
