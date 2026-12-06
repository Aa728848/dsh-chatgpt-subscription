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

export type UpdateInstallKind = 'registry' | 'link' | 'file' | 'unknown'

/**
 * `development-install`: link/file copy, overwriting would replace the working
 * tree; `plugin-manager-missing`: no pluginManager service; `registry-unreachable`:
 * the check failed, so there is nothing to install.
 */
export type UpdateBlockedReason = 'development-install' | 'plugin-manager-missing' | 'registry-unreachable'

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
  /**
   * Manifest version pnpm actually installed; a supply-chain policy such as
   * `minimumReleaseAge` can hold it below the newest release.
   */
  installed: string
  /**
   * From the install's own `application` field: an HMR profile reloads the
   * replaced bundle live and answers `applied`, leaving nothing to restart.
   */
  restartRequired: boolean
  /**
   * HMR profiles refuse to install over an existing copy, so the update first
   * removes it; visible because the plugin is briefly uninstalled.
   */
  removedFirst: boolean
}

export type UpdateFailureCode =
  | 'development-install'
  | 'plugin-manager-missing'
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
