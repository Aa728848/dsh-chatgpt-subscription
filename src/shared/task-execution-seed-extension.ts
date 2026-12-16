/** Optional task-execution-seed extension contract shared by host, client and the GitHub package. */
export const TASK_EXECUTION_SEED_EXTENSION_ID = 'dsh-task-execution-seed'
export const TASK_EXECUTION_SEED_EXTENSION_PACKAGE = '@eddyskywalker/dsh-task-execution-seed'
export const TASK_EXECUTION_SEED_EXTENSION_VERSION = '0.1.0'
export const TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL = 'https://github.com/Aa728848/dsh-task-execution-seed'
export const TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL = 'https://github.com/Aa728848/dsh-task-execution-seed/releases/latest/download/dsh-task-execution-seed-0.1.0.tgz'
export const TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH = 'api/dsh-chatgpt-subscription/task-execution-seed/extension'
export const TASK_EXECUTION_SEED_EXTENSION_STATUS_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH
export const TASK_EXECUTION_SEED_EXTENSION_INSTALL_RELATIVE_PATH = TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH + '/install'
export const TASK_EXECUTION_SEED_EXTENSION_INSTALL_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_INSTALL_RELATIVE_PATH
export const TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_RELATIVE_PATH = TASK_EXECUTION_SEED_EXTENSION_STATUS_RELATIVE_PATH + '/uninstall'
export const TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_PATH = '/' + TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_RELATIVE_PATH

export interface TaskExecutionSeedExtensionStatus {
  readonly installed: boolean
  readonly downloadUrl: string
  readonly githubUrl: string
}
