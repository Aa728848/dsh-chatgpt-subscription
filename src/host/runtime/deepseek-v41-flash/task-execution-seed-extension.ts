/**
 * 任务执行示范是可选扩展：只有独立扩展包加载后才会激活这里的任务执行示范。
 * 主插件始终可以读取激活/安装状态来渲染设置入口，不因扩展缺席而加载失败。
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { ReasoningSeedTarget } from '../../../shared/reasoning-seed-models.ts'
import {
  TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL,
  TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL,
  TASK_EXECUTION_SEED_EXTENSION_INSTALL_PATH,
  TASK_EXECUTION_SEED_EXTENSION_PACKAGE,
  TASK_EXECUTION_SEED_EXTENSION_STATUS_PATH,
  TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_PATH,
  TASK_EXECUTION_SEED_EXTENSION_UPDATE_PATH,
  TASK_EXECUTION_SEED_EXTENSION_VERSION,
  isTaskExecutionSeedExtensionOutdated,
} from '../../../shared/task-execution-seed-extension.ts'

const TASK_EXECUTION_SEED_EXTENSION_SLOT = Symbol.for('dsh-chatgpt-subscription.task-execution-seed-extension')

interface TaskExecutionSeedExtensionState {
  count: number
}

function taskExecutionSeedExtensionState(): TaskExecutionSeedExtensionState {
  const holder = globalThis as unknown as Record<symbol, unknown>
  const existing = holder[TASK_EXECUTION_SEED_EXTENSION_SLOT] as TaskExecutionSeedExtensionState | undefined
  if (existing !== undefined && typeof existing.count === 'number') return existing
  const created: TaskExecutionSeedExtensionState = { count: 0 }
  holder[TASK_EXECUTION_SEED_EXTENSION_SLOT] = created
  return created
}

/** 由独立扩展包的 apply 调用；返回卸载时撤销的 disposer。 */
export function activateTaskExecutionSeedExtension(): () => void {
  const state = taskExecutionSeedExtensionState()
  state.count += 1
  let active = true
  return () => {
    if (!active) return
    active = false
    state.count = Math.max(0, state.count - 1)
  }
}

/** 主插件在注入示范前读取；缺省为未安装。 */
export function taskExecutionSeedExtensionActive(): boolean {
  return taskExecutionSeedExtensionState().count > 0
}

/** 未安装或未激活扩展时清空任务执行路线；激活时保留用户在二级页勾选的路线。 */
export function applyTaskExecutionSeedExtensionGate<T extends { readonly taskFocusTargets?: readonly ReasoningSeedTarget[] }>(selection: T): T {
  if (taskExecutionSeedExtensionActive() || selection.taskFocusTargets === undefined || selection.taskFocusTargets.length === 0) return selection
  return { ...selection, taskFocusTargets: [] }
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
} satisfies import('node:http').OutgoingHttpHeaders

export interface TaskExecutionSeedExtensionChangeResult {
  readonly application?: string
  readonly version?: string
  readonly changed?: boolean
  readonly error?: { readonly code?: string; readonly diagnostic?: string }
}

export interface TaskExecutionSeedExtensionManager {
  listBundles?(): Promise<readonly { readonly name?: string; readonly version?: string; readonly source?: string }[]>
  installBundle?(spec: string, options?: { readonly enabled?: boolean; readonly requestId?: string }): Promise<TaskExecutionSeedExtensionChangeResult>
  removeBundle?(name: string): Promise<TaskExecutionSeedExtensionChangeResult>
}

/** 兼容旧调用方名称。 */
export type TaskExecutionSeedExtensionRemovalManager = TaskExecutionSeedExtensionManager

export interface TaskExecutionSeedExtensionRouteOptions {
  readonly manager?: () => TaskExecutionSeedExtensionManager | null
}

function readManager(options: TaskExecutionSeedExtensionRouteOptions): TaskExecutionSeedExtensionManager | null {
  try { return options.manager?.() ?? null } catch { return null }
}

/** GET：设置页据此显示「下载」「配置」或「更新」，只返回版本和公开下载地址。 */
export function makeTaskExecutionSeedExtensionStatusRoute(options: TaskExecutionSeedExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: TASK_EXECUTION_SEED_EXTENSION_STATUS_PATH,
    handler: async (_request: IncomingMessage, response: ServerResponse): Promise<void> => {
      try {
        let installed = taskExecutionSeedExtensionActive()
        let installedVersion: string | undefined
        const manager = readManager(options)
        if (typeof manager?.listBundles === 'function') {
          try {
            const row = (await manager.listBundles()).find((entry) => entry?.name === TASK_EXECUTION_SEED_EXTENSION_PACKAGE)
            if (row !== undefined) {
              installed = true
              if (typeof row.version === 'string' && row.version.trim() !== '') installedVersion = row.version.trim()
            }
          } catch {
            // 状态读取失败不伪造版本；仍可凭激活计数判断已安装。
          }
        }
        const updateAvailable = installed && isTaskExecutionSeedExtensionOutdated(installedVersion, TASK_EXECUTION_SEED_EXTENSION_VERSION)
        response.writeHead(200, JSON_HEADERS)
        response.end(JSON.stringify({
          ok: true,
          installed,
          ...(installedVersion === undefined ? {} : { installedVersion }),
          latestVersion: TASK_EXECUTION_SEED_EXTENSION_VERSION,
          updateAvailable,
          downloadUrl: TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL,
          githubUrl: TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL,
        }))
      } catch {
        response.writeHead(503, JSON_HEADERS)
        response.end(JSON.stringify({
          ok: false,
          installed: false,
          latestVersion: TASK_EXECUTION_SEED_EXTENSION_VERSION,
          updateAvailable: false,
          downloadUrl: TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL,
        }))
      }
    },
  }
}

function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, JSON_HEADERS)
  response.end(JSON.stringify(body))
}

function isPostFromSameOrigin(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== 'POST') {
    response.setHeader?.('allow', 'POST')
    sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
    return false
  }
  if (!isSameOriginMutation(request)) {
    sendJson(response, 403, { ok: false, error: 'csrf-rejected' })
    return false
  }
  return true
}

/** POST：从 GitHub Release 自动下载并安装扩展，安装交给宿主 pluginManager。 */
export function makeTaskExecutionSeedExtensionInstallRoute(options: TaskExecutionSeedExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: TASK_EXECUTION_SEED_EXTENSION_INSTALL_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!isPostFromSameOrigin(request, response)) return
      const manager = readManager(options)
      if (manager === null || typeof manager.installBundle !== 'function') {
        sendJson(response, 503, { ok: false, error: 'plugin-manager-missing' })
        return
      }
      try {
        const result = await manager.installBundle(TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL, {
          enabled: true,
          requestId: randomUUID(),
        })
        if (result?.application === 'failed' || result?.application === 'cancelled' || result?.error !== undefined) {
          sendJson(response, 502, { ok: false, error: result.error?.code ?? 'install-failed' })
          return
        }
        sendJson(response, 200, {
          ok: true,
          ...(typeof result?.version === 'string' ? { version: result.version } : {}),
          restartRequired: result?.application !== 'applied',
        })
      } catch {
        sendJson(response, 502, { ok: false, error: 'install-failed' })
      }
    },
  }
}


function changeFailed(result: TaskExecutionSeedExtensionChangeResult | undefined): boolean {
  return result?.application === 'failed' || result?.application === 'cancelled' || result?.error !== undefined
}

async function rollbackTaskExecutionSeedExtension(
  manager: TaskExecutionSeedExtensionManager,
  previousSpec: string | undefined,
): Promise<boolean> {
  if (previousSpec === undefined || typeof manager.installBundle !== 'function') return false
  try {
    const restored = await manager.installBundle(previousSpec, { enabled: true, requestId: randomUUID() })
    return !changeFailed(restored)
  } catch {
    return false
  }
}

/**
 * POST：更新已安装扩展。DSH 的 HMR profile 拒绝直接覆盖已安装包，所以先卸载旧版再安装新 TGZ；
 * 新包安装失败时尝试按旧来源回滚，避免更新失败后扩展被静默移除。
 */
export function makeTaskExecutionSeedExtensionUpdateRoute(options: TaskExecutionSeedExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: TASK_EXECUTION_SEED_EXTENSION_UPDATE_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!isPostFromSameOrigin(request, response)) return
      const manager = readManager(options)
      if (manager === null || typeof manager.listBundles !== 'function'
        || typeof manager.removeBundle !== 'function' || typeof manager.installBundle !== 'function') {
        sendJson(response, 503, { ok: false, error: 'plugin-manager-missing' })
        return
      }
      try {
        const current = (await manager.listBundles()).find((entry) => entry?.name === TASK_EXECUTION_SEED_EXTENSION_PACKAGE)
        if (current === undefined) {
          sendJson(response, 409, { ok: false, error: 'not-installed' })
          return
        }
        if (!isTaskExecutionSeedExtensionOutdated(current.version, TASK_EXECUTION_SEED_EXTENSION_VERSION)) {
          sendJson(response, 200, {
            ok: true,
            changed: false,
            ...(typeof current.version === 'string' ? { version: current.version } : {}),
            restartRequired: false,
          })
          return
        }
        const previousSpec = typeof current.source === 'string' && current.source.trim() !== '' ? current.source.trim() : undefined
        const removed = await manager.removeBundle(TASK_EXECUTION_SEED_EXTENSION_PACKAGE)
        if (changeFailed(removed)) {
          sendJson(response, 502, { ok: false, error: removed.error?.code ?? 'remove-failed' })
          return
        }
        try {
          const result = await manager.installBundle(TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL, {
            enabled: true,
            requestId: randomUUID(),
          })
          if (changeFailed(result)) {
            const rolledBack = await rollbackTaskExecutionSeedExtension(manager, previousSpec)
            sendJson(response, 502, { ok: false, error: result.error?.code ?? 'update-failed', rolledBack })
            return
          }
          sendJson(response, 200, {
            ok: true,
            changed: true,
            ...(typeof result?.version === 'string' ? { version: result.version } : {}),
            restartRequired: result?.application !== 'applied',
          })
        } catch {
          const rolledBack = await rollbackTaskExecutionSeedExtension(manager, previousSpec)
          sendJson(response, 502, { ok: false, error: 'update-failed', rolledBack })
        }
      } catch {
        sendJson(response, 502, { ok: false, error: 'update-failed' })
      }
    },
  }
}

/** POST：只经宿主 pluginManager.removeBundle 卸载可选扩展；同源校验与失败状态同现有更新路由。 */
export function makeTaskExecutionSeedExtensionUninstallRoute(options: TaskExecutionSeedExtensionRouteOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (!isPostFromSameOrigin(request, response)) return
      const manager = readManager(options)
      if (manager === null || typeof manager.removeBundle !== 'function') {
        sendJson(response, 503, { ok: false, error: 'plugin-manager-missing' })
        return
      }
      try {
        const result = await manager.removeBundle(TASK_EXECUTION_SEED_EXTENSION_PACKAGE)
        if (result?.application === 'failed' || result?.application === 'cancelled' || result?.error !== undefined) {
          sendJson(response, 502, { ok: false, error: result.error?.code ?? 'remove-failed' })
          return
        }
        sendJson(response, 200, { ok: true, changed: result?.changed !== false })
      } catch {
        sendJson(response, 502, { ok: false, error: 'remove-failed' })
      }
    },
  }
}
