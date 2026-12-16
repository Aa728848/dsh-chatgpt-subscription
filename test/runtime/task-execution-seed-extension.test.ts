import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  applyTaskExecutionSeedExtensionGate,
  activateTaskExecutionSeedExtension,
  makeTaskExecutionSeedExtensionInstallRoute,
  makeTaskExecutionSeedExtensionStatusRoute,
  makeTaskExecutionSeedExtensionUninstallRoute,
  taskExecutionSeedExtensionActive,
} from '../../src/host/runtime/deepseek-v41-flash/task-execution-seed-extension.ts'
import { TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL, TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL, TASK_EXECUTION_SEED_EXTENSION_INSTALL_PATH, TASK_EXECUTION_SEED_EXTENSION_PACKAGE, TASK_EXECUTION_SEED_EXTENSION_STATUS_PATH, TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_PATH } from '../../src/shared/task-execution-seed-extension.ts'

describe('optional task execution seed extension', () => {
  it('activates by installed extension and is idempotent on dispose', () => {
    expect(taskExecutionSeedExtensionActive()).toBe(false)
    const first = activateTaskExecutionSeedExtension()
    const second = activateTaskExecutionSeedExtension()
    expect(taskExecutionSeedExtensionActive()).toBe(true)
    first()
    first()
    expect(taskExecutionSeedExtensionActive()).toBe(true)
    second()
    expect(taskExecutionSeedExtensionActive()).toBe(false)
  })

  it('clears task-focus routes while the extension is inactive and keeps them when active', () => {
    const selected = { targets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }], taskFocusTargets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }] } as const
    expect(applyTaskExecutionSeedExtensionGate(selected)).toEqual({ ...selected, taskFocusTargets: [] })
    const dispose = activateTaskExecutionSeedExtension()
    expect(applyTaskExecutionSeedExtensionGate(selected)).toEqual(selected)
    dispose()
    expect(applyTaskExecutionSeedExtensionGate(selected)).toEqual({ ...selected, taskFocusTargets: [] })
  })

  it('reports install state and GitHub download URLs without throwing', async () => {
    const route = makeTaskExecutionSeedExtensionStatusRoute()
    expect(route.path).toBe(TASK_EXECUTION_SEED_EXTENSION_STATUS_PATH)
    let code = 0
    let payload = ''
    const response = { writeHead: (value: number) => { code = value }, end: (value: string) => { payload = value } } as unknown as ServerResponse
    await route.handler({} as IncomingMessage, response)
    expect(code).toBe(200)
    const json = JSON.parse(payload) as { installed: boolean; downloadUrl: string; githubUrl: string }
    expect(json.installed).toBe(false)
    expect(json.downloadUrl).toBe(TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL)
    expect(json.githubUrl).toBe(TASK_EXECUTION_SEED_EXTENSION_GITHUB_URL)
  })

  it('uninstalls through pluginManager.removeBundle after a same-origin POST', async () => {
    const seen: string[] = []
    const route = makeTaskExecutionSeedExtensionUninstallRoute({
      manager: () => ({ removeBundle: async (name: string) => { seen.push(name); return { application: 'applied', changed: true } } }),
    })
    expect(route.path).toBe(TASK_EXECUTION_SEED_EXTENSION_UNINSTALL_PATH)
    let code = 0
    let payload = ''
    const request = { method: 'POST', headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } } as unknown as IncomingMessage
    const response = { writeHead: (value: number) => { code = value }, end: (value: string) => { payload = value }, setHeader: () => undefined } as unknown as ServerResponse
    await route.handler(request, response)
    expect(seen).toEqual([TASK_EXECUTION_SEED_EXTENSION_PACKAGE])
    expect(code).toBe(200)
    expect(JSON.parse(payload)).toMatchObject({ ok: true, changed: true })
  })

  it('rejects cross-origin uninstall and reports a missing pluginManager', async () => {
    const route = makeTaskExecutionSeedExtensionUninstallRoute({ manager: () => null })
    let status = 0
    const response = { writeHead: (value: number) => { status = value }, end: () => undefined, setHeader: () => undefined } as unknown as ServerResponse
    await route.handler({ method: 'POST', headers: { host: 'localhost', origin: 'http://evil.test' } } as unknown as IncomingMessage, response)
    expect(status).toBe(403)
    await route.handler({ method: 'POST', headers: { host: 'localhost' } } as unknown as IncomingMessage, response)
    expect(status).toBe(503)
  })

  it('auto-installs from the GitHub release through pluginManager.installBundle', async () => {
    const seen: { spec: string; enabled?: boolean; requestId?: string }[] = []
    const route = makeTaskExecutionSeedExtensionInstallRoute({
      manager: () => ({
        installBundle: async (spec: string, options?: { enabled?: boolean; requestId?: string }) => {
          seen.push({ spec, ...(options === undefined ? {} : options) })
          return { application: 'restart-required', version: '0.1.0' }
        },
      }),
    })
    expect(route.path).toBe(TASK_EXECUTION_SEED_EXTENSION_INSTALL_PATH)
    let code = 0
    let payload = ''
    const request = { method: 'POST', headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } } as unknown as IncomingMessage
    const response = { writeHead: (value: number) => { code = value }, end: (value: string) => { payload = value }, setHeader: () => undefined } as unknown as ServerResponse
    await route.handler(request, response)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.spec).toBe(TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL)
    expect(seen[0]!.enabled).toBe(true)
    expect(typeof seen[0]!.requestId).toBe('string')
    expect(code).toBe(200)
    expect(JSON.parse(payload)).toMatchObject({ ok: true, restartRequired: true, version: '0.1.0' })
  })

  it('reports installed when the host lists the bundle even before activation', async () => {
    const route = makeTaskExecutionSeedExtensionStatusRoute({
      manager: () => ({ listBundles: async () => [{ name: TASK_EXECUTION_SEED_EXTENSION_PACKAGE }] }),
    })
    let payload = ''
    const response = { writeHead: () => undefined, end: (value: string) => { payload = value } } as unknown as ServerResponse
    await route.handler({} as IncomingMessage, response)
    expect(JSON.parse(payload)).toMatchObject({ ok: true, installed: true })
  })
})