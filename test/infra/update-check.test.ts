import http from 'node:http'
import { mkdtemp, readdir, readFile, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OAuthService } from '../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { MemoryTokenStore } from '../../src/host/infra/storage/token-store.ts'
import { UsageService } from '../../src/host/providers/codex-chatgpt/usage-service.ts'
import { registerRoutes } from '../../src/host/providers/codex-chatgpt/routes.ts'
import type { SubscriptionPreferenceStore } from '../../src/host/providers/codex-chatgpt/preferences.ts'
import { compareVersions, installKindFromPath, readOwnManifest, registerUpdateRoutes } from '../../src/host/infra/hub/update-check.ts'
import type { OwnManifest, UpdateChangeResult, UpdatePluginManager, UpdateRouteOptions } from '../../src/host/infra/hub/update-check.ts'
import { UPDATE_APPLY_PATH, UPDATE_AUTO_PATH, UPDATE_CHECK_PATH, UPDATE_PACKAGE_NAME } from '../../src/shared/update-contracts.ts'
import type { UpdateApplyDto, UpdateAutoPatchDto, UpdateAutoStatusDto, UpdateCheckDto, UpdateFailureDto } from '../../src/shared/update-contracts.ts'
import type { PluginUpdateCoordinator, UpdateRuntime } from '../../src/host/infra/hub/update-coordinator.ts'
import { UpdateSettingsError, UpdateSettingsStore } from '../../src/host/infra/hub/update-settings.ts'

/**
 * The update routes run against a real HTTP server with registry and plugin
 * manager stubbed; fetch is injected so no test reaches the network.
 */
const servers: http.Server[] = []
const directories: string[] = []
const disposers: Array<() => void> = []
const runtimes: UpdateRuntime[] = []
let mountSequence = 0

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose()
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.tail))
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })))
  for (const directory of directories.splice(0)) {
    let removed = false
    for (let attempt = 0; attempt < 5 && !removed; attempt += 1) {
      try {
        for (const file of await readdir(directory)) await unlink(join(directory, file))
        await rmdir(directory)
        removed = true
      } catch {
        await new Promise<void>((resolve) => { setImmediate(resolve) })
      }
    }
    if (!removed) throw new Error(`Could not remove update test directory: ${directory}`)
  }
})

interface Route { kind: string; path: string; handler: http.RequestListener }

/** A copy installed from the registry: under `node_modules`, with a registry range recorded. */
const REGISTRY_INSTALL: OwnManifest = { version: '0.34.0', root: '/home/u/.dsh/profiles/web/node_modules/@eddyskywalker/dsh-chatgpt-subscription' }

/** A copy linked from a developer's checkout: no `node_modules` segment anywhere. */
const LINKED_INSTALL: OwnManifest = { version: '0.34.0', root: '/home/u/src/dsh-chatgpt-subscription' }

/** A plugin manager whose bundle list says how the installed copy was declared. */
function managerOf(source: string | undefined, installed: string | null): UpdatePluginManager & { installs: string[] } {
  const installs: string[] = []
  return {
    installs,
    listBundles: async () => [{ name: UPDATE_PACKAGE_NAME, ...(source === undefined ? {} : { source }) }],
    installBundle: async (spec) => {
      installs.push(spec)
      return { application: 'restart-required', version: installed ?? undefined }
    },
  }
}

/** One manager call's answer: a settled result, or an error thrown out of the call. */
type Answer = UpdateChangeResult | Error

/**
 * A scripted plugin manager records calls in order; its answers distinguish the
 * update's outcomes and prove whether the working copy is preserved.
 */
function scriptedManager(options: { install: Answer[]; remove?: Answer; source?: string }) {
  const installs: string[] = []
  const removes: string[] = []
  const removal = options.remove
  return {
    installs,
    removes,
    listBundles: async () => [{ name: UPDATE_PACKAGE_NAME, source: options.source ?? `${UPDATE_PACKAGE_NAME}@^0.34.0` }],
    installBundle: async (spec: string): Promise<UpdateChangeResult> => {
      installs.push(spec)
      const answer = options.install[installs.length - 1]
      if (answer === undefined) throw new Error(`unscripted install ${String(installs.length)}: ${spec}`)
      if (answer instanceof Error) throw answer
      return answer
    },
    // Omitted entirely, the manager looks like an older Host with no removal at all.
    ...(removal === undefined ? {} : {
      removeBundle: async (name: string): Promise<UpdateChangeResult> => {
        removes.push(name)
        const answer: Answer = removal
        if (answer instanceof Error) throw answer
        return answer
      },
    }),
  }
}

/** What a Host answers when it reloaded the replaced bundle live. */
const APPLIED: UpdateChangeResult = { application: 'applied', version: '0.35.0' }

/** The refusal an HMR profile gives an installation over a package it already has. */
const ALREADY_INSTALLED: UpdateChangeResult = {
  application: 'failed', changed: false, error: { code: 'already-installed' },
}

/** A pnpm-level failure, with the diagnostic that has to survive to the card. */
const INSTALL_BROKEN: UpdateChangeResult = {
  application: 'failed', changed: false, error: { code: 'operation-error', diagnostic: 'pnpm: ENOSPC' },
}

/** A removal that succeeded: the profile lost the dependency. */
const REMOVED: UpdateChangeResult = { application: 'applied', changed: true }

/** POST the apply route and read whichever shape it answered. */
async function postApply(origin: string): Promise<
  { status: number; value: UpdateApplyDto; error?: undefined } | { status: number; value?: undefined; error: UpdateFailureDto['error'] }
> {
  const response = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
  const body = await response.json() as { ok: true; value: UpdateApplyDto } | UpdateFailureDto
  return body.ok ? { status: response.status, value: body.value } : { status: response.status, error: body.error }
}

/** A fetch that answers the registry document, or fails the way an offline machine does. */
function registryFetch(version: string | null): typeof fetch {
  return (async (input: string | URL | Request) => {
    // Only the registry document is ever requested by these routes.
    if (!String(input).includes('registry.npmjs.org')) throw new Error(`unexpected fetch ${String(input)}`)
    if (version === null) throw new TypeError('fetch failed')
    return Response.json({ version })
  }) as typeof fetch
}

async function mount(options: UpdateRouteOptions & { routes: Route[]; withProviderRoutes?: boolean }): Promise<string> {
  const settle = options.readManifest ?? (async () => REGISTRY_INSTALL)
  const directory = await mkdtemp(join(tmpdir(), 'dsh-update-routes-'))
  directories.push(directory)
  const updateStore = new UpdateSettingsStore(join(directory, 'settings.json'), join(directory, 'state.json'))
  mountSequence += 1
  const runtime: UpdateRuntime = { tail: Promise.resolve(), bootId: `mount-${mountSequence}`, nextOperationId: 0, activeOperationId: null, automaticStop: false }
  const disposeUpdates = registerUpdateRoutes(
    { webServer: { register(route: Route) { options.routes.push(route); return () => undefined } } } as never,
    {
      fetchFn: options.fetchFn ?? registryFetch('0.99.0'),
      readManifest: settle,
      ...(options.manager === undefined ? {} : { manager: options.manager }),
      ...(options.coordinator === undefined ? {} : { coordinator: options.coordinator }),
      store: options.store ?? updateStore,
      runtime: options.runtime ?? runtime,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
      ...(options.startupDelayMs === undefined ? {} : { startupDelayMs: options.startupDelayMs }),
    },
  )
  // Exact routes are registered before the provider prefix handler, matching the
  // host's resolution order.

  disposers.push(disposeUpdates)
  runtimes.push(options.runtime ?? runtime)

  const dispatch = (request: http.IncomingMessage, response: http.ServerResponse): void => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const exact = options.routes.find((entry) => entry.kind === 'exact' && entry.path === pathname)
    if (exact !== undefined) {
      void exact.handler(request, response)
      return
    }
    const prefix = options.routes
      .filter((entry) => entry.kind === 'prefix' && (pathname === entry.path || pathname.startsWith(`${entry.path}/`)))
      .sort((left, right) => right.path.length - left.path.length)[0]
    if (prefix !== undefined) {
      void prefix.handler(request, response)
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain' })
    response.end('Not found')
  }
  const server = http.createServer(dispatch)
  servers.push(server)
  return await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no address')
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

/** Read one check answer as the DTO. */
async function check(origin: string): Promise<UpdateCheckDto> {
  const response = await fetch(`${origin}${UPDATE_CHECK_PATH}`)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const body = await response.json() as { ok: true; value: UpdateCheckDto }
  expect(body.ok).toBe(true)
  return body.value
}

describe('update check without a plugin manager', () => {
  it('still reports both versions and refuses the install with plugin-manager-missing', async () => {
    const routes: Route[] = []
    const origin = await mount({ routes, manager: () => null })
    const value = await check(origin)
    expect(value.current).toBe('0.34.0')
    expect(value.latest).toBe('0.99.0')
    expect(value.updateAvailable).toBe(true)
    expect(value.canApply).toBe(false)
    expect(value.reason).toBe('plugin-manager-missing')
    expect(value.command).toBe(`dsh plugin add ${UPDATE_PACKAGE_NAME}@latest`)

    const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
    expect(applied.status).toBe(409)
    const body = await applied.json() as { ok: false; error: { code: string; message: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('plugin-manager-missing')
    expect(body.error.message).toContain(`dsh plugin add ${UPDATE_PACKAGE_NAME}@latest`)
  })
})

describe('update check on a local development link', () => {
  it('reports the newer version, never offers the install, and answers the apply with development-install', async () => {
    const routes: Route[] = []
    // The manager's bundle row names a `link:` dependency, so the refusal follows the
    // authoritative fact rather than a path guess.
    const manager = managerOf('link:/home/u/src/dsh-chatgpt-subscription', null)
    const origin = await mount({
      routes,
      readManifest: async () => LINKED_INSTALL,
      manager: () => manager,
    })
    const value = await check(origin)
    expect(value.installKind).toBe('link')
    expect(value.updateAvailable).toBe(true)
    expect(value.canApply).toBe(false)
    expect(value.reason).toBe('development-install')
    expect(value.latest).toBe('0.99.0')

    const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
    expect(applied.status).toBe(409)
    expect((await applied.json() as { error: { code: string } }).error.code).toBe('development-install')
    expect(manager.installs).toEqual([])
  })

  it('does not treat a node_modules path as registry proof without listBundles', async () => {
    const routes: Route[] = []
    const origin = await mount({ routes, readManifest: async () => LINKED_INSTALL, manager: () => ({ installBundle: async () => ({}) }) })
    const value = await check(origin)
    expect(value.installKind).toBe('unknown')
    expect(value.reason).toBe('unsupported-install')
    expect((await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })).status).toBe(409)
  })
})

it.each([
  'git+ssh://git@github.com/Aa728848/dsh-chatgpt-subscription.git',
  'git@github.com:Aa728848/dsh-chatgpt-subscription.git',
  'https://example.com/plugin.tgz',
  'Aa728848/dsh-chatgpt-subscription#main',
  `${UPDATE_PACKAGE_NAME}@npm:other@1`,
  'alias@npm:other@1',
])('treats non-registry source %s as ineligible for npm replacement', async (source) => {
  const routes: Route[] = []
  const manager = managerOf(source, null)
  const origin = await mount({ routes, manager: () => manager })
  const value = await check(origin)
  expect(value.installKind).toBe('unknown')
  expect(value.canApply).toBe(false)
  const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
  expect(applied.status).toBe(409)
  expect((await applied.json() as { error: { code: string } }).error.code).toBe('unsupported-install')
  expect(manager.installs).toEqual([])
})

it('rejects an aliased file installation as a development source', async () => {
  const routes: Route[] = []
  const manager = managerOf(`${UPDATE_PACKAGE_NAME}@file:/home/u/plugin`, null)
  const origin = await mount({ routes, manager: () => manager })
  expect((await check(origin)).installKind).toBe('file')
  const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
  expect(applied.status).toBe(409)
  expect((await applied.json() as { error: { code: string } }).error.code).toBe('development-install')
})

it('requires an explicit manager source instead of inferring npm from node_modules', async () => {
  const routes: Route[] = []
  const manager = managerOf(undefined, null)
  const origin = await mount({ routes, manager: () => manager })
  expect((await check(origin)).installKind).toBe('unknown')
  const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
  expect(applied.status).toBe(409)
  expect(manager.installs).toEqual([])
})

it('uses the Host update kind before parsing the dependency source', async () => {
  const routes: Route[] = []
  const manager = managerOf(`${UPDATE_PACKAGE_NAME}@^0.34.0`, null)
  manager.listBundles = async () => [{ name: UPDATE_PACKAGE_NAME, update: 'git', source: `${UPDATE_PACKAGE_NAME}@^0.34.0` }]
  const origin = await mount({ routes, manager: () => manager })
  expect((await check(origin)).installKind).toBe('unknown')
  const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
  expect(applied.status).toBe(409)
})

describe('update check against an unreachable registry', () => {
  it('answers registry-unreachable instead of a 500', async () => {
    const routes: Route[] = []
    const origin = await mount({ routes, fetchFn: registryFetch(null) })
    const value = await check(origin)
    expect(value.latest).toBeNull()
    expect(value.updateAvailable).toBe(false)
    expect(value.canApply).toBe(false)
    expect(value.reason).toBe('registry-unreachable')
    expect(value.current).toBe('0.34.0')
  })
})

describe('update check on a normal registry install', () => {
  it('computes updateAvailable from a fixed pair and installs the server-owned spec', async () => {
    const routes: Route[] = []
    const manager = managerOf(`${UPDATE_PACKAGE_NAME}@^0.34.0`, '0.35.0')
    const origin = await mount({ routes, manager: () => manager })
    const value = await check(origin)
    expect(value.installKind).toBe('registry')
    expect(value.updateAvailable).toBe(true)
    expect(value.canApply).toBe(true)
    expect(value.reason).toBeUndefined()

    const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
    expect(applied.status).toBe(200)
    const body = await applied.json() as { ok: true; value: UpdateApplyDto }
    expect(body.value).toEqual({ installed: '0.35.0', restartRequired: true, removedFirst: false })
    // The spec is the module constant, never something the client sent.
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('reports no update when the running version is the published one', async () => {
    const routes: Route[] = []
    const origin = await mount({
      routes,
      readManifest: async () => ({ version: '0.99.0', root: '/home/u/.dsh/profiles/web/node_modules/x/y' }),
      manager: () => managerOf(`${UPDATE_PACKAGE_NAME}@^0.99.0`, null),
    })
    const value = await check(origin)
    expect(value.updateAvailable).toBe(false)
    expect(value.canApply).toBe(false)
  })

  it('surfaces a failed install instead of swallowing its diagnostic', async () => {
    const routes: Route[] = []
    const origin = await mount({
      routes,
      manager: () => ({
        listBundles: async () => [{ name: UPDATE_PACKAGE_NAME, source: `${UPDATE_PACKAGE_NAME}@^0.34.0` }],
        installBundle: async () => ({ application: 'failed', error: { code: 'operation-error', diagnostic: 'pnpm: ENOSPC' } }),
      }),
    })
    const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
    expect(applied.status).toBe(502)
    const body = await applied.json() as { ok: false; error: { code: string; message: string } }
    expect(body.error.code).toBe('install-failed')
    expect(body.error.message).toBe('pnpm: ENOSPC')
  })
})

describe('the one-tap update on a Host that refuses to install over an installed package', () => {
  it('installs directly and removes nothing when the Host accepts it', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [{ application: 'restart-required', version: '0.35.0' }],
      remove: REMOVED,
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(200)
    expect(answered.value).toEqual({ installed: '0.35.0', restartRequired: true, removedFirst: false })
    // A Host that accepts the install never loses its working copy, not even briefly.
    expect(manager.removes).toEqual([])
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('removes the installed copy, then installs again, when the first install is refused', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED, APPLIED],
      remove: REMOVED,
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(200)
    // `restartRequired` follows the install's own `application`; a live reload leaves
    // nothing to restart.
    expect(answered.value).toEqual({ installed: '0.35.0', restartRequired: false, removedFirst: true })
    expect(manager.removes).toEqual([UPDATE_PACKAGE_NAME])
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`, `${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('still asks for a restart when the Host did not reload the bundle itself', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED, { application: 'restart-required', version: '0.35.0' }],
      remove: REMOVED,
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.value?.restartRequired).toBe(true)
    expect(answered.value?.removedFirst).toBe(true)
  })

  it('answers an older Host with no removeBundle exactly as before', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({ install: [{ application: 'restart-required', version: '0.35.0' }] })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(200)
    expect(answered.value).toEqual({ installed: '0.35.0', restartRequired: true, removedFirst: false })
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('refuses, without installing anything, when that older Host cannot remove either', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({ install: [ALREADY_INSTALLED] })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(502)
    expect(answered.error?.code).toBe('install-failed')
    expect(answered.error?.message).toContain(`dsh plugin add ${UPDATE_PACKAGE_NAME}@latest`)
    expect(answered.error?.rollback).toBeUndefined()
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('puts the previous version back when the installation after the removal fails', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED, INSTALL_BROKEN, { application: 'restart-required', version: '0.34.0' }],
      remove: REMOVED,
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(502)
    expect(answered.error?.code).toBe('install-failed')
    expect(answered.error?.rollback).toBe('restored')
    expect(answered.error?.restoredVersion).toBe('0.34.0')
    // The failure reason survives beside the rollback; pnpm's output is the only
    // explanation of what went wrong.
    expect(answered.error?.message).toContain('pnpm: ENOSPC')
    expect(answered.error?.message).toContain('0.34.0')
    expect(manager.installs).toEqual([
      `${UPDATE_PACKAGE_NAME}@latest`,
      `${UPDATE_PACKAGE_NAME}@latest`,
      `${UPDATE_PACKAGE_NAME}@0.34.0`,
    ])
  })

  it('says the plugin may be gone when the rollback fails as well', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED, INSTALL_BROKEN, { application: 'failed', error: { code: 'operation-error', diagnostic: 'pnpm: E404' } }],
      remove: REMOVED,
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(502)
    expect(answered.error?.rollback).toBe('failed')
    expect(answered.error?.restoredVersion).toBeUndefined()
    expect(answered.error?.message).toContain('pnpm: ENOSPC')
    expect(answered.error?.message).toContain('pnpm: E404')
    expect(answered.error?.message).toContain('no longer installed')
    // The repair command is pinned to the running version, not `latest`.
    expect(answered.error?.message).toContain(`dsh plugin add ${UPDATE_PACKAGE_NAME}@0.34.0`)
  })

  it('skips the rollback when this process cannot read its own version', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({ install: [ALREADY_INSTALLED, INSTALL_BROKEN], remove: REMOVED })
    const origin = await mount({
      routes,
      readManifest: async () => ({ version: null, root: REGISTRY_INSTALL.root }),
      manager: () => manager,
    })
    const answered = await postApply(origin)
    expect(answered.error?.rollback).toBe('skipped')
    expect(answered.error?.message).toContain(`dsh plugin add ${UPDATE_PACKAGE_NAME}@latest`)
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`, `${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('refuses, without a second install, when the Host needs the profile stopped', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED],
      remove: { application: 'failed', changed: false, error: { code: 'stop-profile' } },
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(409)
    expect(answered.error?.code).toBe('stop-profile')
    expect(answered.error?.message).toContain('stop the Host')
    expect(answered.error?.message).toContain(`dsh plugin add ${UPDATE_PACKAGE_NAME}@latest`)
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('reads a thrown stop-profile the same way as a returned one', async () => {
    const routes: Route[] = []
    const thrown = Object.assign(new Error('stop-profile'), { code: 'stop-profile' })
    const manager = scriptedManager({ install: [ALREADY_INSTALLED], remove: thrown })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(409)
    expect(answered.error?.code).toBe('stop-profile')
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('reports recovery-required when a legacy removal changed state but failed', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED],
      remove: { application: 'failed', changed: true, error: { diagnostic: 'publish failed' } },
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.error?.rollback).toBe('failed')
    expect(answered.error?.message).toContain('@eddyskywalker/dsh-chatgpt-subscription@0.34.0')
  })

  it('does not accept an overridden legacy restore as recovered', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({
      install: [ALREADY_INSTALLED, INSTALL_BROKEN, { application: 'overridden', version: '0.34.0' }],
      remove: REMOVED,
    })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.error?.rollback).toBe('failed')
  })

  it('does not enter the removal path for an unrelated install failure', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({ install: [INSTALL_BROKEN], remove: REMOVED })
    const origin = await mount({ routes, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(502)
    expect(answered.error?.code).toBe('install-failed')
    expect(answered.error?.message).toBe('pnpm: ENOSPC')
    // Removing the working copy over an unrelated failure would turn a failed update
    // into an uninstalled plugin.
    expect(manager.removes).toEqual([])
    expect(manager.installs).toEqual([`${UPDATE_PACKAGE_NAME}@latest`])
  })

  it('never removes anything on a development link, even when the manager could', async () => {
    const routes: Route[] = []
    const manager = scriptedManager({ install: [], remove: REMOVED, source: 'link:/home/u/src/dsh-chatgpt-subscription' })
    const origin = await mount({ routes, readManifest: async () => LINKED_INSTALL, manager: () => manager })
    const answered = await postApply(origin)
    expect(answered.status).toBe(409)
    expect(answered.error?.code).toBe('development-install')
    expect(manager.installs).toEqual([])
    expect(manager.removes).toEqual([])
  })
})

describe('update routes and same-origin mutations', () => {
  it('rejects a cross-origin POST with 403 and installs nothing', async () => {
    const routes: Route[] = []
    const manager = managerOf(`${UPDATE_PACKAGE_NAME}@^0.34.0`, '0.35.0')
    const origin = await mount({ routes, manager: () => manager })
    const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    })
    expect(applied.status).toBe(403)
    expect((await applied.json() as { error: { code: string } }).error.code).toBe('csrf-rejected')
    expect(manager.installs).toEqual([])
  })

  it('keeps the check GET-only and the apply POST-only', async () => {
    const routes: Route[] = []
    const origin = await mount({ routes })
    expect((await fetch(`${origin}${UPDATE_CHECK_PATH}`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`${origin}${UPDATE_APPLY_PATH}`)).status).toBe(405)
  })
})

describe('automatic update settings routes', () => {
  function automaticStatus(): UpdateAutoStatusDto {
    return {
      settings: { enabled: false, registry: null, intervalMs: 21_600_000 },
      installKind: 'registry', capability: 'native', phase: 'idle', trigger: null, current: '0.34.0', latest: null,
      target: null, registryUsed: null, registryIsDefault: false, checkedAt: null, finishedAt: null, outcome: null,
    }
  }

  function coordinatorStub() {
    let status = automaticStatus()
    const patches: UpdateAutoPatchDto[] = []
    const coordinator = {
      check: async () => { throw new Error('unexpected npm check') },
      apply: async () => { throw new Error('unexpected apply') },
      status: async () => status,
      updateSettings: async (patch: UpdateAutoPatchDto) => {
        patches.push(patch)
        status = {
          ...status,
          settings: {
            ...status.settings,
            ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
            ...(patch.registry === undefined ? {} : { registry: patch.registry }),
          },
        }
        return status
      },
      dispose: async () => undefined,
    } as unknown as PluginUpdateCoordinator
    return { coordinator, patches }
  }

  it('reads local status without npm and accepts a same-origin controlled JSON patch', async () => {
    const routes: Route[] = []
    const stub = coordinatorStub()
    const origin = await mount({
      routes, coordinator: stub.coordinator, fetchFn: async () => { throw new Error('npm must not be requested') },
    })
    const initial = await fetch(`${origin}${UPDATE_AUTO_PATH}`)
    expect(initial.status).toBe(200)
    expect((await initial.json() as { value: UpdateAutoStatusDto }).value.capability).toBe('native')
    const changed = await fetch(`${origin}${UPDATE_AUTO_PATH}`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, registry: 'https://registry.npmmirror.com/' }),
    })
    expect(changed.status).toBe(200)
    expect(stub.patches).toEqual([{ enabled: true, registry: 'https://registry.npmmirror.com/' }])
  })

  it('rejects cross-origin writes and unknown fields before the coordinator', async () => {
    const routes: Route[] = []
    const stub = coordinatorStub()
    const origin = await mount({ routes, coordinator: stub.coordinator })
    const crossOrigin = await fetch(`${origin}${UPDATE_AUTO_PATH}`, {
      method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}',
    })
    expect(crossOrigin.status).toBe(403)
    const unknown = await fetch(`${origin}${UPDATE_AUTO_PATH}`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ package: 'other-package' }),
    })
    expect(unknown.status).toBe(400)
    expect(stub.patches).toEqual([])
    expect((await fetch(`${origin}${UPDATE_AUTO_PATH}`, { method: 'PUT' })).status).toBe(405)
  })

  it('maps an unsafe automatic-update refusal to 409', async () => {
    const routes: Route[] = []
    const stub = coordinatorStub()
    stub.coordinator.updateSettings = async () => { throw new UpdateSettingsError('auto-unavailable', 'unsafe') }
    const origin = await mount({ routes, coordinator: stub.coordinator })
    const response = await fetch(`${origin}${UPDATE_AUTO_PATH}`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    })
    expect(response.status).toBe(409)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('auto-unavailable')
  })
})

describe('the update routes beside the provider prefix route', () => {
  it('answers from their own exact handlers even though the shared prefix handler owns the rest', async () => {
    const routes: Route[] = []
    // Register the real routes in `src/index.ts` order: provider prefix handler first,
    // then the update routes.
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-secret',
      refreshToken: 'refresh-secret',
      expiresAt: Date.now() + 3_600_000,
      accountId: 'account-secret-1234',
      email: 'owner@example.com',
      planType: 'plus',
    })
    const oauth = new OAuthService(store, { logger: { info: () => undefined, warn: () => undefined } })
    const usage = new UsageService(oauth, { fetchFn: async () => Response.json({ plan_type: 'plus' }) })
    const preferences = {
      status: () => ({
        quickQuotaVisible: false,
        fastMode: false,
        outputVerbosity: null,
        reasoningSummary: null,
        visibleModelIds: ['gpt-5.6-sol'],
        searchProvider: 'dsh',
        contextWindowOverrides: {},
        proxyMode: 'auto',
        customProxyUrl: null,
        writable: true,
      }),
      update: async () => preferences.status(),
      watch: () => () => undefined,
    } as unknown as SubscriptionPreferenceStore
    registerRoutes({ webServer: { register(route: Route) { routes.push(route); return () => undefined } } } as never, oauth, usage, preferences)

    const origin = await mount({ routes, manager: () => managerOf(`${UPDATE_PACKAGE_NAME}@^0.34.0`, '0.35.0') })
    expect((await check(origin)).latest).toBe('0.99.0')
    const applied = await fetch(`${origin}${UPDATE_APPLY_PATH}`, { method: 'POST' })
    expect(applied.status).toBe(200)
    expect((await fetch(`${origin}/api/dsh-chatgpt-subscription/preferences/update`)).status).toBe(405)
  })
})

describe('install kind from the installed path', () => {
  it('reads a resolved copy as a registry install and a checkout as a link', () => {
    expect(installKindFromPath('/home/u/.dsh/profiles/web/node_modules/@scope/pkg')).toBe('registry')
    expect(installKindFromPath('C:\\Users\\u\\.dsh\\profiles\\web\\node_modules\\@scope\\pkg')).toBe('registry')
    expect(installKindFromPath('/home/u/src/pkg')).toBe('link')
    expect(installKindFromPath('/home/u/node_modules-backup/pkg')).toBe('link')
  })
})

describe('readOwnManifest', () => {
  it('finds this checkout through the bounded walk and reads its version', async () => {
    const manifest = await readOwnManifest()
    expect(manifest).not.toBeNull()
    // Read the same file independently so a version bump cannot break the pin.
    const expected = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(manifest?.version).toBe(expected.version)
    // This test itself runs from the source tree, which is a development link.
    expect(manifest === null ? null : installKindFromPath(manifest.root)).toBe('link')
  })

  it('answers null when no ancestor directory holds this package', async () => {
    expect(await readOwnManifest('/definitely/not/this/package/index.js')).toBeNull()
  })
})

describe('semver comparison', () => {
  /** The comparison, with an unparsable answer spelled as NaN so the assertions stay numeric. */
  const cmp = (left: string, right: string): number => compareVersions(left, right) ?? Number.NaN

  it('orders the numeric triple', () => {
    expect(cmp('0.34.0', '0.35.0')).toBeLessThan(0)
    expect(cmp('1.0.0', '0.99.99')).toBeGreaterThan(0)
    expect(cmp('0.34.0', '0.34.0')).toBe(0)
    expect(cmp('v0.34.0', '0.34.0')).toBe(0)
  })

  it('sorts a prerelease below the release of the same numbers', () => {
    expect(cmp('0.34.0-alpha.0', '0.34.0')).toBeLessThan(0)
    expect(cmp('0.34.0', '0.34.0-rc.1')).toBeGreaterThan(0)
    expect(cmp('0.34.0-alpha.0', '0.34.0-alpha.1')).toBeLessThan(0)
    expect(cmp('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0)
  })

  it('answers null for anything it cannot order', () => {
    expect(compareVersions('latest', '0.34.0')).toBeNull()
    expect(compareVersions('0.34', '0.34.0')).toBeNull()
  })
})
