export const AWS_QUICK_PROVIDER_ID = 'aws-quick'
export const AWS_QUICK_ROUTE_PREFIX = '/aws-quick/api'
export const AWS_QUICK_MODES = ['fast', 'balanced', 'smart'] as const
export const AWS_QUICK_EFFORTS = ['off', 'low', 'medium', 'high'] as const

export type AwsQuickMode = typeof AWS_QUICK_MODES[number]
export type AwsQuickEffort = typeof AWS_QUICK_EFFORTS[number]
export type AwsQuickAccountProvider = 'social' | 'enterprise'

export interface AwsQuickModelDto {
  id: string
  name: string
  mode: AwsQuickMode
  efforts: AwsQuickEffort[]
  contextWindow: number
}

export interface AwsQuickAuthDto {
  authenticated: boolean
  provider?: string
  accountName?: string
  email?: string
  region?: string
  error?: string
}

export interface AwsQuickAgentDto {
  kind: 'installed' | 'custom' | 'missing'
  path?: string
  version?: string
  error?: string
}

export interface AwsQuickLoginDto {
  state: 'idle' | 'pending' | 'complete' | 'error'
  error?: string
}

export interface AwsQuickToolsDto {
  state: 'not_initialized' | 'pending' | 'ready' | 'approval_required' | 'error'
  detail?: string
}

export interface AwsQuickUsageDto {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  model?: string
  resolvedModelId?: string
  costUsd?: number
  contextWindow?: number
  recordedAt: number
}

export interface AwsQuickDeliveryDto {
  mode: 'inline' | 'uploaded' | 'trimmed' | 'rejected'
  detail?: string
  recordedAt: number
}

export interface AwsQuickQuotaBucketDto { used: number; limit: number; remainingPercent: number | null; resetsAt?: number; resumeInMinutes?: number }
export interface AwsQuickQuotaDto { session?: AwsQuickQuotaBucketDto; monthly?: AwsQuickQuotaBucketDto }
export interface AwsQuickAccountStatusDto {
  id: string
  name: string
  kind: 'desktop' | 'external'
  state: 'ready' | 'cooldown' | 'error'
  cooldownUntil?: number
  lastError?: string
  activeTurns?: number
  maxConcurrentTurns?: number
  lastCheckedAt?: number
  authenticated?: boolean
  accountName?: string
  quota?: AwsQuickQuotaDto
  quotaCheckedAt?: number
}

export type AwsQuickToolTransport = 'virtual' | 'connector'
export interface AwsQuickStatusDto {
  enabled: boolean
  agent: AwsQuickAgentDto
  auth: AwsQuickAuthDto
  models: AwsQuickModelDto[]
  enabledModelIds: string[] | null
  accountProvider: AwsQuickAccountProvider
  region: string | null
  defaultMode: AwsQuickMode
  defaultReasoningEffort: AwsQuickEffort | null
  cloudAttachments?: boolean
  maxConcurrentTurns?: number
  toolTransport?: AwsQuickToolTransport
  lastUsage?: AwsQuickUsageDto
  lastDelivery?: AwsQuickDeliveryDto
  login: AwsQuickLoginDto
  accounts?: AwsQuickAccountStatusDto[]
  tools?: AwsQuickToolsDto
  routeConflict?: string
}

export interface AwsQuickSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[] | null
  binaryPath?: string | null
  accountProvider?: AwsQuickAccountProvider
  region?: string | null
  defaultMode?: AwsQuickMode
  defaultReasoningEffort?: AwsQuickEffort | null
  cloudAttachments?: boolean
  maxConcurrentTurns?: number
  toolTransport?: AwsQuickToolTransport
}

export interface AwsQuickAccountAddDto {
  name: string
  outpostUrl: string
  outpostToken: string
}
