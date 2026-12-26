/**
 * Update check/apply wire contract. The install spec stays server-side, so a
 * client cannot choose which package or version gets installed.
 */
import { ROUTE_PREFIX } from '../compat.ts'

export const UPDATE_PACKAGE_NAME = '@eddyskywalker/dsh-chatgpt-subscription' as const

/**
 * Fixed server-side spec: accepting it from the request would let a same-origin
 * POST install an arbitrary package into the profile.
 */
export const UPDATE_INSTALL_SPEC = `${UPDATE_PACKAGE_NAME}@latest` as const

export const UPDATE_REGISTRY_URL = `https://registry.npmjs.org/${UPDATE_PACKAGE_NAME}/latest` as const

/**
 * Manual recovery command pinned to the running version, not `@latest`: after
 * a failed attempt, `@latest` would repeat the same install.
 */
export function updateAddCommand(spec: string = UPDATE_INSTALL_SPEC): string {
  return `dsh plugin add ${spec}`
}

export const UPDATE_MANUAL_COMMAND = updateAddCommand()

export const UPDATE_CHECK_PATH = `${ROUTE_PREFIX}/update/check` as const
export const UPDATE_APPLY_PATH = `${ROUTE_PREFIX}/update/apply` as const
export const UPDATE_AUTO_PATH = `${ROUTE_PREFIX}/update/auto` as const

export const UPDATE_AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000
export const UPDATE_SESSION_RETRY_MS = 10 * 60 * 1000

export type UpdateInstallKind = 'registry' | 'link' | 'file' | 'unknown'

/**
 * `development-install`: link/file copy, overwriting would replace the working
 * tree; `plugin-manager-missing`: no pluginManager service; `registry-unreachable`:
 * the check failed, so there is nothing to install.
 */
export type UpdateBlockedReason =
  | 'development-install'
  | 'plugin-manager-missing'
  | 'registry-unreachable'
  | 'latest-unavailable'
  | 'incompatible-target'
  | 'prerelease-target'
  | 'deprecated-target'
  | 'not-a-bundle'
  | 'exempted-target'
  | 'compatibility-unavailable'
  | 'unsupported-install'

/**
 * Card outcomes derive from `latest`, `updateAvailable`, `canApply` and
 * `reason`; no separate status field is needed.
 */
export interface UpdateCheckDto {
  /** Null when the manifest cannot be located; the card says "unknown". */
  current: string | null
  latest: string | null
  updateAvailable: boolean
  installKind: UpdateInstallKind
  canApply: boolean
  reason?: UpdateBlockedReason
  command: string
  checkedAt: number
}

export type UpdateRollback = 'restored' | 'failed' | 'skipped'

export interface UpdateApplyDto {
  /** Version downloaded, integrity-checked, unpacked, and marked pending for the next DSH start. */
  installed: string
  /** Always true: staged downloads never alter the running plugin. */
  restartRequired: boolean
  /** Retained as false for the existing response shape; no live copy is removed. */
  removedFirst: boolean
}

export type UpdateManagerCapability = 'native' | 'legacy-manual-only' | 'manager-missing'
export type UpdateAutoPhase =
  | 'idle'
  | 'scheduled'
  | 'checking'
  | 'updating'
  | 'succeeded'
  | 'skipped'
  | 'failed'
  | 'interrupted'

export interface UpdateAutoSettingsDto {
  enabled: boolean
  registry: string | null
  intervalMs: typeof UPDATE_AUTO_INTERVAL_MS
}

/** Older outcome names remain readable for persisted state written before restart-staged updates. */
export type UpdateOutcomeCode =
  | 'up-to-date'
  | 'updated'
  | 'restart-required'
  | 'overridden'
  | 'incompatible'
  | 'prerelease'
  | 'deprecated'
  | 'not-a-bundle'
  | 'latest-unavailable'
  | 'network-error'
  | 'automatic-unavailable'
  | 'sessions-active'
  | 'activity-unavailable'
  | 'quarantined'
  | 'install-failed'
  | 'rollback-failed'
  | 'outcome-unknown'
  | 'cancelled'
  | 'exempted'
  | 'compatibility-unavailable'

export interface UpdateOutcomeDto {
  code: UpdateOutcomeCode
  from: string | null
  to: string | null
  activeSessions?: number
  rollback?: UpdateRollback
  restoredVersion?: string
  localDshVersion?: string
  requirements?: string[]
  message?: string
}

export interface UpdateAutoStatusDto {
  settings: UpdateAutoSettingsDto
  installKind: UpdateInstallKind
  capability: UpdateManagerCapability
  phase: UpdateAutoPhase
  trigger: 'manual' | 'auto' | null
  current: string | null
  latest: string | null
  target: string | null
  registryUsed: string | null
  registryIsDefault: boolean
  checkedAt: number | null
  finishedAt: number | null
  outcome: UpdateOutcomeDto | null
}

export interface UpdateAutoPatchDto {
  enabled?: boolean
  registry?: string | null
}

export type UpdateFailureCode =
  | 'development-install'
  | 'plugin-manager-missing'
  | 'auto-unavailable'
  | 'invalid-settings'
  | 'unsupported-install'
  /** A running profile must be stopped before its plugin can be removed. */
  | 'stop-profile'
  | 'install-failed'
  | 'csrf-rejected'

export interface UpdateFailureDto {
  ok: false
  error: {
    code: UpdateFailureCode
    message: string
    /** Whether the previous version was restored; silence could leave a user with no plugin. */
    rollback?: UpdateRollback
    restoredVersion?: string
  }
}
