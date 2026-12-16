import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { readPromptInjectionExtension } from '../prompt-injection.ts'
import {
  PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL,
  PROMPT_INJECTION_EXTENSION_GITHUB_URL,
  PROMPT_INJECTION_EXTENSION_INSTALL_PATH,
  PROMPT_INJECTION_EXTENSION_PACKAGE,
  PROMPT_INJECTION_EXTENSION_STATUS_PATH,
  PROMPT_INJECTION_EXTENSION_UNINSTALL_PATH,
  PROMPT_INJECTION_EXTENSION_UPDATE_PATH,
  PROMPT_INJECTION_EXTENSION_VERSION,
  isPromptInjectionExtensionOutdated,
} from '../../../shared/prompt-injection-extension.ts'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } satisfies import('node:http').OutgoingHttpHeaders

export interface PromptInjectionExtensionChangeResult {
  readonly application?: string
  readonly version?: string
  readonly changed?: boolean
  readonly restartReason?: string
  readonly error?: { readonly code?: string; readonly diagnostic?: string }
}

export interface PromptInjectionExtensionManager {
  listBundles?(): Promise<readonly { readonly name?: string; readonly version?: string; readonly source?: string }[]>
  installBundle?(spec: string, options?: { readonly enabled?: boolean; readonly requestId?: string }): Promise<PromptInjectionExtensionChangeResult>
  removeBundle?(name: string): Promise<PromptInjectionExtensionChangeResult>
}

export interface PromptInjectionExtensionRouteOptions { readonly manager?: () => PromptInjectionExtensionManager | null }

function readManager(options: PromptInjectionExtensionRouteOptions): PromptInjectionExtensionManager | null {
  try { return options.manager?.() ?? null } catch { return null }
}

function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, JSON_HEADERS); response.end(JSON.stringify(body))
}

function isPostFromSameOrigin(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== 'POST') { response.setHeader?.('allow', 'POST'); sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return false }
  if (!isSameOriginMutation(request)) { sendJson(response, 403, { ok: false, error: 'csrf-rejected' }); return false }
  return true
}

function changeFailed(result: PromptInjectionExtensionChangeResult | undefined): boolean {
  return result?.application === 'failed' || result?.application === 'cancelled' || result?.error !== undefined
}

export function makePromptInjectionExtensionStatusRoute(options: PromptInjectionExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact', path: PROMPT_INJECTION_EXTENSION_STATUS_PATH,
    handler: async (_request: IncomingMessage, response: ServerResponse): Promise<void> => {
      try {
        const manager = readManager(options); let installed = false; let installedVersion: string | undefined
        if (typeof manager?.listBundles === 'function') {
          try {
            const row = (await manager.listBundles()).find((entry) => entry?.name === PROMPT_INJECTION_EXTENSION_PACKAGE)
            if (row !== undefined) { installed = true; if (typeof row.version === 'string' && row.version.trim() !== '') installedVersion = row.version.trim() }
          } catch { installed = false }
        }
        const texts = readPromptInjectionExtension()
        response.writeHead(200, JSON_HEADERS)
        response.end(JSON.stringify({ ok: true, installed, ...(installedVersion === undefined ? {} : { installedVersion }), latestVersion: PROMPT_INJECTION_EXTENSION_VERSION, updateAvailable: installed && isPromptInjectionExtensionOutdated(installedVersion, PROMPT_INJECTION_EXTENSION_VERSION), downloadUrl: PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL, githubUrl: PROMPT_INJECTION_EXTENSION_GITHUB_URL, ...(texts === undefined ? {} : { defaultPrompt: texts.promptText }) }))
      } catch { response.writeHead(503, JSON_HEADERS); response.end(JSON.stringify({ ok: false, installed: false, latestVersion: PROMPT_INJECTION_EXTENSION_VERSION, updateAvailable: false, downloadUrl: PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL })) }
    },
  }
}

export function makePromptInjectionExtensionInstallRoute(options: PromptInjectionExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact', path: PROMPT_INJECTION_EXTENSION_INSTALL_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!isPostFromSameOrigin(request, response)) return
      const manager = readManager(options)
      if (manager === null || typeof manager.installBundle !== 'function') { sendJson(response, 503, { ok: false, error: 'plugin-manager-missing' }); return }
      try {
        const result = await manager.installBundle(PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL, { enabled: true, requestId: randomUUID() })
        if (changeFailed(result)) { sendJson(response, 502, { ok: false, error: result.error?.code ?? 'install-failed' }); return }
        sendJson(response, 200, { ok: true, ...(typeof result?.version === 'string' ? { version: result.version } : {}), ...(result?.restartReason === undefined ? {} : { restartReason: result.restartReason }), restartRequired: result?.application === 'restart-required' })
      } catch { sendJson(response, 502, { ok: false, error: 'install-failed' }) }
    },
  }
}

export function makePromptInjectionExtensionUninstallRoute(options: PromptInjectionExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact', path: PROMPT_INJECTION_EXTENSION_UNINSTALL_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!isPostFromSameOrigin(request, response)) return
      const manager = readManager(options)
      if (manager === null || typeof manager.removeBundle !== 'function') { sendJson(response, 503, { ok: false, error: 'plugin-manager-missing' }); return }
      try {
        const result = await manager.removeBundle(PROMPT_INJECTION_EXTENSION_PACKAGE)
        if (changeFailed(result)) { sendJson(response, 502, { ok: false, error: result.error?.code ?? 'remove-failed' }); return }
        sendJson(response, 200, { ok: true, changed: result?.changed !== false, ...(result?.restartReason === undefined ? {} : { restartReason: result.restartReason }), restartRequired: result?.application === 'restart-required' })
      } catch { sendJson(response, 502, { ok: false, error: 'remove-failed' }) }
    },
  }
}

async function rollbackPromptInjectionExtension(manager: PromptInjectionExtensionManager, previousSpec: string | undefined): Promise<boolean> {
  if (previousSpec === undefined || typeof manager.installBundle !== 'function') return false
  try { return !changeFailed(await manager.installBundle(previousSpec, { enabled: true, requestId: randomUUID() })) } catch { return false }
}

export function makePromptInjectionExtensionUpdateRoute(options: PromptInjectionExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact', path: PROMPT_INJECTION_EXTENSION_UPDATE_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!isPostFromSameOrigin(request, response)) return
      const manager = readManager(options)
      if (manager === null || typeof manager.listBundles !== 'function' || typeof manager.removeBundle !== 'function' || typeof manager.installBundle !== 'function') { sendJson(response, 503, { ok: false, error: 'plugin-manager-missing' }); return }
      try {
        const current = (await manager.listBundles()).find((entry) => entry?.name === PROMPT_INJECTION_EXTENSION_PACKAGE)
        if (current === undefined) { sendJson(response, 409, { ok: false, error: 'not-installed' }); return }
        if (!isPromptInjectionExtensionOutdated(current.version, PROMPT_INJECTION_EXTENSION_VERSION)) { sendJson(response, 200, { ok: true, changed: false, ...(typeof current.version === 'string' ? { version: current.version } : {}), restartRequired: false }); return }
        const previousSpec = typeof current.source === 'string' && current.source.trim() !== '' ? current.source.trim() : undefined
        const removed = await manager.removeBundle(PROMPT_INJECTION_EXTENSION_PACKAGE)
        if (changeFailed(removed)) { sendJson(response, 502, { ok: false, error: removed.error?.code ?? 'remove-failed' }); return }
        try {
          const result = await manager.installBundle(PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL, { enabled: true, requestId: randomUUID() })
          if (changeFailed(result)) { const rolledBack = await rollbackPromptInjectionExtension(manager, previousSpec); sendJson(response, 502, { ok: false, error: result.error?.code ?? 'update-failed', rolledBack }); return }
          sendJson(response, 200, { ok: true, changed: true, ...(typeof result?.version === 'string' ? { version: result.version } : {}), ...(result?.restartReason === undefined ? {} : { restartReason: result.restartReason }), restartRequired: result?.application === 'restart-required' })
        } catch { const rolledBack = await rollbackPromptInjectionExtension(manager, previousSpec); sendJson(response, 502, { ok: false, error: 'update-failed', rolledBack }) }
      } catch { sendJson(response, 502, { ok: false, error: 'update-failed' }) }
    },
  }
}
