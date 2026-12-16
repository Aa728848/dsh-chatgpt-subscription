/** Reads the optional extension activation state; absence is a normal not-installed state, not an error. */
import {
  TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL,
  TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL,
  TASK_EXECUTION_SEED_EXTENSION_INSTALL_RELATIVE_PATH,
  TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH,
  TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_RELATIVE_PATH,
  TASK_EXECUTION_SEED_EXTENSION_UPDATE_RELATIVE_PATH,
  TASK_EXECUTION_SEED_EXTENSION_VERSION,
  type TaskExecutionSeedExtensionStatus,
} from '../../../shared/task-execution-seed-extension.ts'

export function parseTaskExecutionSeedExtensionStatus(body: unknown): TaskExecutionSeedExtensionStatus | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = body as { installed?: unknown; installedVersion?: unknown; latestVersion?: unknown; updateAvailable?: unknown; downloadUrl?: unknown; githubUrl?: unknown }
  if (typeof value.installed !== 'boolean') return undefined
  return {
    installed: value.installed,
    ...(typeof value.installedVersion === 'string' && value.installedVersion !== '' ? { installedVersion: value.installedVersion } : {}),
    latestVersion: typeof value.latestVersion === 'string' && value.latestVersion !== '' ? value.latestVersion : TASK_EXECUTION_SEED_EXTENSION_VERSION,
    updateAvailable: value.updateAvailable === true,
    downloadUrl: typeof value.downloadUrl === 'string' && value.downloadUrl !== '' ? value.downloadUrl : TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL,
    githubUrl: typeof value.githubUrl === 'string' && value.githubUrl !== '' ? value.githubUrl : TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL,
  }
}

const NOT_INSTALLED: TaskExecutionSeedExtensionStatus = Object.freeze({
  installed: false,
  latestVersion: TASK_EXECUTION_SEED_EXTENSION_VERSION,
  updateAvailable: false,
  downloadUrl: TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL,
  githubUrl: TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL,
})

export async function fetchTaskExecutionSeedExtensionStatus(
  fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch,
): Promise<TaskExecutionSeedExtensionStatus> {
  if (typeof fetchImpl !== 'function') return NOT_INSTALLED
  try {
    const response = await fetchImpl(TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return NOT_INSTALLED
    return parseTaskExecutionSeedExtensionStatus(await response.json()) ?? NOT_INSTALLED
  } catch {
    return NOT_INSTALLED
  }
}

export interface TaskExecutionSeedExtensionUninstallResult {
  readonly ok: boolean
  readonly changed?: boolean
  readonly error?: string
}

/** POST 同源卸载请求；失败如实返回，不假装已卸载。 */
export async function uninstallTaskExecutionSeedExtension(
  fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch,
): Promise<TaskExecutionSeedExtensionUninstallResult> {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' }
  try {
    const response = await fetchImpl(TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_RELATIVE_PATH, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: '{}',
      signal: AbortSignal.timeout(5000),
    })
    const body = await response.json().catch(() => null) as { ok?: unknown; changed?: unknown; error?: unknown } | null
    if (!response.ok || body?.ok !== true) {
      return { ok: false, error: typeof body?.error === 'string' ? body.error : 'remove-failed' }
    }
    return { ok: true, changed: body.changed !== false }
  } catch {
    return { ok: false, error: 'remove-failed' }
  }
}

export interface TaskExecutionSeedExtensionInstallResult {
  readonly ok: boolean
  readonly restartRequired?: boolean
  readonly error?: string
}

/** POST 同源安装请求：让宿主从 GitHub Release 下载并安装扩展；失败如实返回。 */
export async function installTaskExecutionSeedExtension(
  fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch,
): Promise<TaskExecutionSeedExtensionInstallResult> {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' }
  try {
    const response = await fetchImpl(TASK_EXECUTION_SEED_EXTENSION_INSTALL_RELATIVE_PATH, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: '{}',
      signal: AbortSignal.timeout(120000),
    })
    const body = await response.json().catch(() => null) as { ok?: unknown; restartRequired?: unknown; error?: unknown } | null
    if (!response.ok || body?.ok !== true) {
      return { ok: false, error: typeof body?.error === 'string' ? body.error : 'install-failed' }
    }
    return { ok: true, restartRequired: body.restartRequired === true }
  } catch {
    return { ok: false, error: 'install-failed' }
  }
}

export interface TaskExecutionSeedExtensionUpdateResult {
  readonly ok: boolean
  readonly changed?: boolean
  readonly restartRequired?: boolean
  readonly error?: string
  readonly rolledBack?: boolean
  readonly version?: string
}

/** POST 同源更新请求：宿主会先卸载旧版再安装最新 TGZ，失败时尝试回滚。 */
export async function updateTaskExecutionSeedExtension(
  fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch,
): Promise<TaskExecutionSeedExtensionUpdateResult> {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' }
  try {
    const response = await fetchImpl(TASK_EXECUTION_SEED_EXTENSION_UPDATE_RELATIVE_PATH, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: '{}',
      signal: AbortSignal.timeout(180000),
    })
    const body = await response.json().catch(() => null) as { ok?: unknown; changed?: unknown; restartRequired?: unknown; error?: unknown; rolledBack?: unknown; version?: unknown } | null
    if (!response.ok || body?.ok !== true) {
      return {
        ok: false,
        error: typeof body?.error === 'string' ? body.error : 'update-failed',
        ...(body?.rolledBack === true ? { rolledBack: true } : {}),
      }
    }
    return { ok: true, changed: body.changed !== false, restartRequired: body.restartRequired === true, ...(typeof body.version === 'string' ? { version: body.version } : {}) }
  } catch {
    return { ok: false, error: 'update-failed' }
  }
}
