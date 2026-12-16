/** 提示词注入扩展的状态与安装/卸载/更新请求封装。 */
import {
  PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL,
  PROMPT_INJECTION_EXTENSION_GITHUB_URL,
  PROMPT_INJECTION_EXTENSION_INSTALL_RELATIVE_PATH,
  PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH,
  PROMPT_INJECTION_EXTENSION_UNINSTALL_RELATIVE_PATH,
  PROMPT_INJECTION_EXTENSION_UPDATE_RELATIVE_PATH,
  PROMPT_INJECTION_EXTENSION_VERSION,
  type PromptInjectionExtensionStatus,
} from '../../../shared/prompt-injection-extension.ts'

export function parsePromptInjectionExtensionStatus(body: unknown): PromptInjectionExtensionStatus | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = body as { installed?: unknown; installedVersion?: unknown; latestVersion?: unknown; updateAvailable?: unknown; downloadUrl?: unknown; githubUrl?: unknown; defaultPrompt?: unknown }
  if (typeof value.installed !== 'boolean') return undefined
  return {
    installed: value.installed,
    ...(typeof value.installedVersion === 'string' && value.installedVersion !== '' ? { installedVersion: value.installedVersion } : {}),
    latestVersion: typeof value.latestVersion === 'string' && value.latestVersion !== '' ? value.latestVersion : PROMPT_INJECTION_EXTENSION_VERSION,
    updateAvailable: value.updateAvailable === true,
    downloadUrl: typeof value.downloadUrl === 'string' && value.downloadUrl !== '' ? value.downloadUrl : PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL,
    githubUrl: typeof value.githubUrl === 'string' && value.githubUrl !== '' ? value.githubUrl : PROMPT_INJECTION_EXTENSION_GITHUB_URL,
    ...(typeof value.defaultPrompt === 'string' && value.defaultPrompt !== '' ? { defaultPrompt: value.defaultPrompt } : {}),
  }
}

const NOT_INSTALLED: PromptInjectionExtensionStatus = Object.freeze({ installed: false, latestVersion: PROMPT_INJECTION_EXTENSION_VERSION, updateAvailable: false, downloadUrl: PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL, githubUrl: PROMPT_INJECTION_EXTENSION_GITHUB_URL })

export async function fetchPromptInjectionExtensionStatus(fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch): Promise<PromptInjectionExtensionStatus> {
  if (typeof fetchImpl !== 'function') return NOT_INSTALLED
  try {
    const response = await fetchImpl(PROMPT_INJECTION_EXTENSION_STATUS_RELATIVE_PATH, { method: 'GET', headers: { accept: 'application/json' }, credentials: 'same-origin', signal: AbortSignal.timeout(5000) })
    if (!response.ok) return NOT_INSTALLED
    return parsePromptInjectionExtensionStatus(await response.json()) ?? NOT_INSTALLED
  } catch { return NOT_INSTALLED }
}

export interface PromptInjectionExtensionActionResult { readonly ok: boolean; readonly changed?: boolean; readonly restartRequired?: boolean; readonly error?: string; readonly rolledBack?: boolean; readonly version?: string }

async function post(fetchImpl: typeof globalThis.fetch | undefined, path: string, timeoutMs: number): Promise<PromptInjectionExtensionActionResult> {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' }
  try {
    const response = await fetchImpl(path, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, credentials: 'same-origin', body: '{}', signal: AbortSignal.timeout(timeoutMs) })
    const body = await response.json().catch(() => null) as { ok?: unknown; changed?: unknown; restartRequired?: unknown; error?: unknown; rolledBack?: unknown; version?: unknown } | null
    if (!response.ok || body?.ok !== true) return { ok: false, error: typeof body?.error === 'string' ? body.error : 'request-failed', ...(body?.rolledBack === true ? { rolledBack: true } : {}) }
    return { ok: true, changed: body.changed !== false, restartRequired: body.restartRequired === true, ...(typeof body.version === 'string' ? { version: body.version } : {}), ...(body.rolledBack === true ? { rolledBack: true } : {}) }
  } catch { return { ok: false, error: 'request-failed' } }
}

export function installPromptInjectionExtension(fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch): Promise<PromptInjectionExtensionActionResult> { return post(fetchImpl, PROMPT_INJECTION_EXTENSION_INSTALL_RELATIVE_PATH, 120000) }
export function uninstallPromptInjectionExtension(fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch): Promise<PromptInjectionExtensionActionResult> { return post(fetchImpl, PROMPT_INJECTION_EXTENSION_UNINSTALL_RELATIVE_PATH, 120000) }
export function updatePromptInjectionExtension(fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch): Promise<PromptInjectionExtensionActionResult> { return post(fetchImpl, PROMPT_INJECTION_EXTENSION_UPDATE_RELATIVE_PATH, 180000) }
