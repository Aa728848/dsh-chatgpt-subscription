/** Optional prompt-injection extension contract shared by host and client. */
export const PROMPT_INJECTION_EXTENSION_PACKAGE = '@eddyskywalker/dsh-task-execution-seed'
export const PROMPT_INJECTION_EXTENSION_VERSION = '0.2.0'
export const PROMPT_INJECTION_EXTENSION_GITHUB_URL = 'https://github.com/Aa728848/dsh-task-execution-seed'
export const PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL = 'https://github.com/Aa728848/dsh-task-execution-seed/releases/latest/download/dsh-task-execution-seed-0.2.0.tgz'
export const PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH = 'api/dsh-chatgpt-subscription/prompt-injection/extension'
export const PROMPT_INJECTION_EXTENSION_STATUS_PATH = '/' + PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH
export const PROMPT_INJECTION_EXTENSION_INSTALL_RELATIVE_PATH = PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH + '/install'
export const PROMPT_INJECTION_EXTENSION_INSTALL_PATH = '/' + PROMPT_INJECTION_EXTENSION_INSTALL_RELATIVE_PATH
export const PROMPT_INJECTION_EXTENSION_UNINSTALL_RELATIVE_PATH = PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH + '/uninstall'
export const PROMPT_INJECTION_EXTENSION_UNINSTALL_PATH = '/' + PROMPT_INJECTION_EXTENSION_UNINSTALL_RELATIVE_PATH
export const PROMPT_INJECTION_EXTENSION_UPDATE_RELATIVE_PATH = PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH + '/update'
export const PROMPT_INJECTION_EXTENSION_UPDATE_PATH = '/' + PROMPT_INJECTION_EXTENSION_UPDATE_RELATIVE_PATH

export interface PromptInjectionExtensionStatus {
  readonly installed: boolean
  readonly installedVersion?: string
  readonly latestVersion: string
  readonly updateAvailable: boolean
  readonly downloadUrl: string
  readonly githubUrl: string
  /** 扩展内置的默认提示词正文；未安装时缺席。 */
  readonly defaultPrompt?: string
}

function parseVersion(value: string): readonly [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim())
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function isPromptInjectionExtensionOutdated(installedVersion: string | undefined, latestVersion: string = PROMPT_INJECTION_EXTENSION_VERSION): boolean {
  if (typeof installedVersion !== 'string') return false
  const installed = parseVersion(installedVersion)
  const latest = parseVersion(latestVersion)
  if (installed === undefined || latest === undefined) return false
  for (let index = 0; index < 3; index += 1) {
    if (installed[index]! !== latest[index]!) return installed[index]! < latest[index]!
  }
  return false
}
