/** Optional task-execution-seed extension contract shared by host, client and the GitHub package. */
export const TASK_EXECUTION_SEED_EXTENSION_ID = 'dsh-task-execution-seed'
export const TASK_EXECUTION_SEED_EXTENSION_PACKAGE = '@eddyskywalker/dsh-task-execution-seed'
export const TASK_EXECUTION_SEED_EXTENSION_VERSION = '0.1.1'
export const TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL = 'https://github.com/Aa728848/dsh-task-execution-seed'
export const TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL = 'https://github.com/Aa728848/dsh-task-execution-seed/releases/latest/download/dsh-task-execution-seed-0.1.1.tgz'
export const TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH = 'api/dsh-chatgpt-subscription/task-execution-seed/extension'
export const TASK_EXECUTION_SEED_EXTENSION_STATUS_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH
export const TASK_EXECUTION_SEED_EXTENSION_INSTALL_RELATIVE_PATH = TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH + '/install'
export const TASK_EXECUTION_SEED_EXTENSION_INSTALL_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_INSTALL_RELATIVE_PATH
export const TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_RELATIVE_PATH = TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH + '/uninstall'
export const TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_RELATIVE_PATH
export const TASK_EXECUTION_SEED_EXTENSION_UPDATE_RELATIVE_PATH = TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH + '/update'
export const TASK_EXECUTION_SEED_EXTENSION_UPDATE_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_UPDATE_RELATIVE_PATH

export interface TaskExecutionSeedExtensionStatus {
  readonly installed: boolean
  readonly installedVersion?: string
  readonly latestVersion: string
  readonly updateAvailable: boolean
  readonly downloadUrl: string
  readonly githubUrl: string
}

function parseExtensionVersion(value: string): readonly [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 只有已安装版本低于当前主插件期望版本时才提示更新；版本缺失或格式不认识时保守返回 false。 */
export function isTaskExecutionSeedExtensionOutdated(
  installedVersion: string | undefined,
  latestVersion: string = TASK_EXECUTION_SEED_EXTENSION_VERSION,
): boolean {
  if (typeof installedVersion !== 'string') return false
  const installed = parseExtensionVersion(installedVersion)
  const latest = parseExtensionVersion(latestVersion)
  if (installed === undefined || latest === undefined) return false
  for (let index = 0; index < 3; index += 1) {
    if (installed[index]! !== latest[index]!) return installed[index]! < latest[index]!
  }
  return false
}
