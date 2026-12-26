import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginUpdateCoordinator } from '../../src/host/infra/hub/update-coordinator.ts'
import type {
  NativePluginVersion, NativeUpdateResult, NativeVersionList, OwnManifest, UpdateCoordinatorOptions, UpdatePluginManager, UpdateRuntime,
} from '../../src/host/infra/hub/update-coordinator.ts'
import { UPDATE_PACKAGE_NAME } from '../../src/shared/update-contracts.ts'
import { UpdateSettingsError, UpdateSettingsStore } from '../../src/host/infra/hub/update-settings.ts'

const directories: string[] = []
const coordinators: PluginUpdateCoordinator[] = []
const runtimes: UpdateRuntime[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.dispose()))
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.tail))
  for (const directory of directories.splice(0)) {
    for (const file of await readdir(directory)) await unlink(join(directory, file))
    await rmdir(directory)
  }
})

function runtimeOf(bootId = 'boot-1'): UpdateRuntime {
  return { tail: Promise.resolve(), bootId, nextOperationId: 0, activeOperationId: null, automaticStop: false }
}

function latest(version: string): NativePluginVersion {
  return { version, tags: ['latest'], prerelease: false, bundle: true }
}

interface Harness {
  coordinator: PluginUpdateCoordinator
  options: UpdateCoordinatorOptions
  manager: UpdatePluginManager
  manifest: OwnManifest
  runtime: UpdateRuntime
  store: UpdateSettingsStore
  listCalls: Array<{ name: string; options?: { registry?: string | null } }>
  updateCalls: Array<{ name: string; version: string; options?: { registry?: string | null } }>
  setListing(implementation: (() => Promise<NativeVersionList> | NativeVersionList) | NativeVersionList): void
  setUpdate(implementation: (version: string) => Promise<NativeUpdateResult>): void
  setMetadata(manifest: unknown): void
}

async function createHarness(options: {
  scheduler?: boolean
  native?: boolean
  installKind?: 'registry' | 'link'
  bootId?: string
  readActiveSessions?: UpdateCoordinatorOptions['readActiveSessions']
  signal?: AbortSignal
  runTask?: UpdateCoordinatorOptions['runTask']
} = {}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-update-coordinator-'))
  directories.push(directory)
  const store = new UpdateSettingsStore(join(directory, 'settings.json'), join(directory, 'state.json'))
  const runtime = runtimeOf(options.bootId)
  runtimes.push(runtime)
  const manifest: OwnManifest = { version: '1.0.0', root: '/profile/node_modules/@eddyskywalker/dsh-chatgpt-subscription' }
  const listCalls: Harness['listCalls'] = []
  const updateCalls: Harness['updateCalls'] = []
  let listing = (): Promise<NativeVersionList> | NativeVersionList => ({ status: 'listed', installed: manifest.version ?? '1.0.0', registry: 'https://registry.npmjs.org/', versions: [] })
  let metadata: unknown
  let update = async (version: string): Promise<NativeUpdateResult> => ({
    from: manifest.version ?? '1.0.0', to: version, step: 'install', result: { application: 'applied', version },
  })
  const manager: UpdatePluginManager = {
    listBundles: async () => [{ name: UPDATE_PACKAGE_NAME, source: `${UPDATE_PACKAGE_NAME}@${manifest.version}` }],
    installBundle: async () => { throw new Error('Legacy install must not run in the native harness.') },
    ...(options.native === false ? {} : {
      registries: async () => ({ resolved: 'https://registry.npmjs.org/' }),
      listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
      listVersions: async (name: string, listOptions?: { registry?: string | null }) => {
        listCalls.push({ name, ...(listOptions === undefined ? {} : { options: listOptions }) })
        return listing()
      },
      updateBundle: async (name: string, version: string, updateOptions?: { registry?: string | null }) => {
        updateCalls.push({ name, version, ...(updateOptions === undefined ? {} : { options: updateOptions }) })
        return update(version)
      },
    }),
  }
  const coordinatorOptions: UpdateCoordinatorOptions = {
    readManifest: async () => manifest,
    manager: () => manager,
    resolveInstallKind: async () => options.installKind ?? 'registry',
    legacyCheck: async () => { throw new Error('Legacy check must not run in the native harness.') },
    legacyApply: async () => { throw new Error('Legacy apply must not run in the native harness.') },
    readActiveSessions: options.readActiveSessions ?? (async () => 0),
    store,
    runtime,
    fetchFn: async (input: RequestInfo | URL) => {
      if (metadata !== undefined) return Response.json(metadata)
      const version = decodeURIComponent(String(input).split('/').pop() ?? '')
      return Response.json({ name: UPDATE_PACKAGE_NAME, version, engines: { dsh: '>=0.2.1-alpha.5' } })
    },
    scheduler: options.scheduler ?? false,
    startupDelayMs: 10,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.runTask === undefined ? {} : { runTask: options.runTask }),
  }
  const coordinator = new PluginUpdateCoordinator(coordinatorOptions)
  coordinators.push(coordinator)
  await coordinator.status()
  return {
    coordinator, options: coordinatorOptions, manager, manifest, runtime, store, listCalls, updateCalls,
    setListing(implementation) { listing = typeof implementation === 'function' ? implementation : () => implementation },
    setUpdate(implementation) { update = implementation },
    setMetadata(manifest) { metadata = manifest },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { promise, resolve }
}

describe('native plugin update compatibility', () => {
  it('uses the actual answering registry for the exact compatible latest target', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true, registry: 'https://registry.npmmirror.com' })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmmirror.com/', versions: [latest('2.0.0')],
    })
    const checked = await harness.coordinator.check()
    expect(checked).toMatchObject({ current: '1.0.0', latest: '2.0.0', updateAvailable: true, canApply: true })
    const applied = await harness.coordinator.apply()
    expect(applied).toEqual({ installed: '2.0.0', restartRequired: false, removedFirst: true })
    expect(harness.updateCalls).toEqual([{
      name: UPDATE_PACKAGE_NAME, version: '2.0.0', options: { registry: 'https://registry.npmmirror.com/' },
    }])
    expect(harness.listCalls.every((call) => call.options?.registry === 'https://registry.npmmirror.com/')).toBe(true)
    expect(await harness.coordinator.status()).toMatchObject({
      phase: 'succeeded', current: '2.0.0', outcome: { code: 'updated', from: '1.0.0', to: '2.0.0' },
    })
  })

  it('treats a null registry as an answered pnpm default and forwards it explicitly', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: null, versions: [latest('2.0.0')],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([{ name: UPDATE_PACKAGE_NAME, version: '2.0.0', options: { registry: null } }])
    expect((await harness.coordinator.status()).outcome?.code).toBe('updated')
  })

  it('rejects a latest manifest that declares no DSH compatibility requirement', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setMetadata({ name: UPDATE_PACKAGE_NAME, version: '2.0.0', engines: {} })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe('compatibility-unavailable')
  })

  it('rejects an exempted target because an exemption is not compatibility proof', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.manager.listVersionExemptions = () => ({
      exemptions: { [`${UPDATE_PACKAGE_NAME}@2.0.0`]: ['0.3.0-rc.5'] }, warnings: [],
    })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe('exempted')
  })

  it('fails closed when exemption state cannot be read', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.manager.listVersionExemptions = () => { throw new Error('compatibility record unreadable') }
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe('compatibility-unavailable')
  })

  it('refuses a latest version incompatible with the running DSH before any mutation', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/',
      versions: [{
        ...latest('2.0.0'),
        incompatible: { runtimeVersion: '0.3.0-rc.5', requirements: { 'engines.dsh': '>=0.4.0' } },
      }],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect(await harness.coordinator.status()).toMatchObject({
      phase: 'skipped',
      outcome: {
        code: 'incompatible', localDshVersion: '0.3.0-rc.5', requirements: ['engines.dsh: >=0.4.0'],
      },
    })
    expect((await harness.coordinator.check()).reason).toBe('incompatible-target')
  })

  it.each([
    [{ prerelease: true }, 'prerelease'],
    [{ deprecated: 'do not use' }, 'deprecated'],
    [{ bundle: false }, 'not-a-bundle'],
  ])('skips an ineligible latest target %#', async (override, code) => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/',
      versions: [{ ...latest('2.0.0'), ...override }],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe(code)
  })

  it('does not downgrade or substitute another version when latest is absent', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/',
      versions: [{ ...latest('2.0.0-beta.1'), tags: ['next'], prerelease: true }],
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe('latest-unavailable')
  })
})

describe('update recovery and quarantine', () => {
  it('quarantines a restored failure until a newer latest appears', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    let target = '2.0.0'
    harness.setListing(() => ({
      status: 'listed', installed: harness.manifest.version ?? '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest(target)],
    }))
    harness.setUpdate(async (version) => ({
      from: '1.0.0', to: version, step: 'install',
      result: { application: 'failed', error: { diagnostic: 'broken target' } },
      restore: { application: 'applied', version: '1.0.0' },
    }))
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      phase: 'failed', outcome: { code: 'install-failed', rollback: 'restored', restoredVersion: '1.0.0' },
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toHaveLength(1)
    expect((await harness.coordinator.status()).outcome?.code).toBe('quarantined')
    target = '2.0.1'
    harness.setUpdate(async (version) => {
      harness.manifest.version = version
      return { from: '1.0.0', to: version, step: 'install', result: { application: 'applied', version } }
    })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls.map((call) => call.version)).toEqual(['2.0.0', '2.0.1'])
    expect((await harness.coordinator.status()).current).toBe('2.0.1')
  })

  it('disables automatic updates when rollback fails', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => ({
      from: '1.0.0', to: '2.0.0', step: 'install',
      result: { application: 'failed', error: { diagnostic: 'target failed' } },
      restore: { application: 'failed', error: { diagnostic: 'restore failed' } },
    }))
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: false }, phase: 'failed', outcome: { code: 'rollback-failed', rollback: 'failed' },
    })
  })

  it('marks an unexpected transaction exception unknown and disables retries', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => { throw new Error('manager disappeared') })
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: false }, phase: 'failed', outcome: { code: 'outcome-unknown' },
    })
  })

  it('keeps the running version visible when the installed target needs a restart', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async (version) => ({
      from: '1.0.0', to: version, step: 'install', result: { application: 'restart-required', version },
    }))
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      phase: 'succeeded', current: '1.0.0', outcome: { code: 'restart-required', from: '1.0.0', to: '2.0.0' },
    })
  })
})

  it('reports no rollback outcome when the Host refused the update before changing anything', async () => {
    const harness = await createHarness()
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: null, versions: [latest('2.0.0')] })
    harness.setUpdate(async (version) => ({
      from: '1.0.0', to: version, step: 'check',
      result: { application: 'failed', changed: false, error: { diagnostic: 'target refused' } },
    }))
    await expect(harness.coordinator.apply()).rejects.toMatchObject({ code: 'install-failed', rollback: undefined })
    const { outcome } = await harness.coordinator.status()
    expect(outcome).toMatchObject({ code: 'install-failed', message: 'target refused' })
    expect(outcome).not.toHaveProperty('rollback')
  })

  it('requires manual recovery when a changed removal has no restore', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => ({
      from: '1.0.0', to: '2.0.0', step: 'remove',
      result: { application: 'failed', changed: true, error: { diagnostic: 'publish failed' } },
    }))
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: false }, phase: 'failed', outcome: { code: 'rollback-failed', rollback: 'failed' },
    })
  })

  it('reactivates the installed bundle when a changed removal stops in use', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => ({
      from: '1.0.0', to: '2.0.0', step: 'remove',
      result: { application: 'failed', changed: true, error: { code: 'bundle-in-use' } },
    }))
    const enable = vi.fn(async () => ({ application: 'applied' as const }))
    harness.manager.setBundleEnabled = enable
    await harness.coordinator.runAuto()
    expect(enable).toHaveBeenCalledWith(UPDATE_PACKAGE_NAME, true)
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: true }, phase: 'failed',
      outcome: { code: 'install-failed', rollback: 'restored', restoredVersion: '1.0.0' },
    })
  })

  it('still requires manual recovery when the stopped bundle cannot be reactivated', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => ({
      from: '1.0.0', to: '2.0.0', step: 'remove',
      result: { application: 'failed', changed: true, error: { code: 'bundle-in-use' } },
    }))
    harness.manager.setBundleEnabled = async () => ({ application: 'failed', error: { code: 'bundle-in-use' } })
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: false }, phase: 'failed', outcome: { code: 'rollback-failed', rollback: 'failed' },
    })
  })

  it('does not accept an overridden restore as recovered', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => ({
      from: '1.0.0', to: '2.0.0', step: 'install',
      result: { application: 'failed', changed: true, error: { diagnostic: 'start failed' } },
      restore: { application: 'overridden', version: '1.0.0' },
    }))
    await harness.coordinator.runAuto()
    expect((await harness.coordinator.status()).settings.enabled).toBe(false)
    expect((await harness.coordinator.status()).outcome?.code).toBe('rollback-failed')
  })

  it('keeps restart-required across polls and reconciles it after the new version runs', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async (version) => ({
      from: '1.0.0', to: version, step: 'install', result: { application: 'restart-required', version },
    }))
    await harness.coordinator.runAuto()
    const checks = harness.listCalls.length
    await harness.coordinator.runAuto()
    expect(harness.listCalls).toHaveLength(checks)
    expect((await harness.coordinator.status()).outcome?.code).toBe('restart-required')
    harness.manifest.version = '2.0.0'
    await expect(harness.coordinator.apply()).rejects.toMatchObject({ code: 'stop-profile' })
    expect((await harness.coordinator.status()).outcome?.code).toBe('restart-required')
    const restarted = new PluginUpdateCoordinator({ ...harness.options, runtime: runtimeOf('new-boot'), scheduler: false })
    coordinators.push(restarted)
    expect(await restarted.status()).toMatchObject({
      settings: { enabled: true }, current: '2.0.0', outcome: { code: 'updated', to: '2.0.0' },
    })
  })

  it('reports an in-place no-HMR update as not removed first', async () => {
    const harness = await createHarness()
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async (version) => ({
      from: '1.0.0', to: version, step: 'install', result: { application: 'restart-required', version },
    }))
    expect((await harness.coordinator.apply()).removedFirst).toBe(false)
  })

describe('reload and process lifecycle', () => {
  it('serializes v1 to v2 to v3 across HMR coordinator instances', async () => {
    const first = await createHarness()
    await first.coordinator.updateSettings({ enabled: true })
    first.setListing(() => ({
      status: 'listed', installed: first.manifest.version ?? '1.0.0', registry: 'https://registry.npmjs.org/',
      versions: [latest(first.manifest.version === '1.0.0' ? '2.0.0' : '3.0.0')],
    }))
    const started = deferred<void>()
    const release = deferred<void>()
    let active = 0
    let maximumActive = 0
    first.setUpdate(async (version) => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      const from = first.manifest.version ?? '1.0.0'
      first.manifest.version = version
      if (version === '2.0.0') {
        started.resolve()
        await release.promise
      }
      active -= 1
      return { from, to: version, step: 'install', result: { application: 'applied', version } }
    })
    const initial = first.coordinator.runAuto()
    await started.promise
    const second = new PluginUpdateCoordinator({ ...first.options, scheduler: false })
    coordinators.push(second)
    await second.status()
    await first.coordinator.dispose()
    const subsequent = second.runAuto()
    release.resolve()
    await Promise.all([initial, subsequent])
    expect(first.updateCalls.map((call) => call.version)).toEqual(['2.0.0', '3.0.0'])
    expect(maximumActive).toBe(1)
    expect((await second.status()).current).toBe('3.0.0')
  })

  it('marks an update from a previous process interrupted and disables automation', async () => {
    const harness = await createHarness()
    await harness.store.updateSettings({ enabled: true })
    await harness.store.updateState({ operationId: 7, bootId: 'old-boot', phase: 'updating', current: '1.0.0', target: '2.0.0' })
    const restarted = new PluginUpdateCoordinator({ ...harness.options, runtime: runtimeOf('new-boot'), scheduler: false })
    coordinators.push(restarted)
    expect(await restarted.status()).toMatchObject({
      settings: { enabled: false }, phase: 'interrupted', outcome: { code: 'outcome-unknown' },
    })
  })

  it('does not install when automatic updates are disabled during the registry check', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    const started = deferred<void>()
    const listing = deferred<NativeVersionList>()
    harness.setListing(async () => { started.resolve(); return listing.promise })
    const pending = harness.coordinator.runAuto()
    await started.promise
    await harness.coordinator.updateSettings({ enabled: false })
    listing.resolve({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await pending
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe('cancelled')
  })

  it('invalidates a registry answer captured before settings changed', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true, registry: 'https://registry.npmmirror.com/' })
    const started = deferred<void>()
    const listing = deferred<NativeVersionList>()
    harness.setListing(async () => { started.resolve(); return listing.promise })
    const pending = harness.coordinator.runAuto()
    await started.promise
    await harness.coordinator.updateSettings({ registry: 'https://registry.npmjs.org/' })
    listing.resolve({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmmirror.com/', versions: [latest('2.0.0')] })
    await pending
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome?.code).toBe('cancelled')
  })

  it('does not install from a disposed HMR instance', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    const started = deferred<void>()
    const listing = deferred<NativeVersionList>()
    harness.setListing(async () => { started.resolve(); return listing.promise })
    const pending = harness.coordinator.runAuto()
    await started.promise
    await harness.coordinator.dispose()
    listing.resolve({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await pending
    expect(harness.updateCalls).toEqual([])
  })

  it('latches automatic stop before a failing settings write', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    harness.setUpdate(async () => ({
      from: '1.0.0', to: '2.0.0', step: 'install',
      result: { application: 'failed', changed: true, error: { diagnostic: 'target failed' } },
      restore: { application: 'failed', error: { diagnostic: 'restore failed' } },
    }))
    const updateSettings = harness.store.updateSettings.bind(harness.store)
    harness.store.updateSettings = async (patch) => {
      if (patch.enabled === false) throw new Error('ENOSPC')
      return updateSettings(patch)
    }
    await harness.coordinator.runAuto()
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toHaveLength(1)
    expect(harness.runtime.automaticStop).toBe(true)
    expect((await harness.coordinator.status()).settings.enabled).toBe(false)
    expect((await harness.coordinator.status()).phase).toBe('failed')
    harness.store.updateSettings = updateSettings
    await harness.coordinator.updateSettings({ enabled: true })
    expect(harness.runtime.automaticStop).toBe(false)
  })

  it('revalidates enabled state at the queue head after rollback failure', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({
      status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')],
    })
    const started = deferred<void>()
    const release = deferred<NativeUpdateResult>()
    harness.setUpdate(async () => { started.resolve(); return release.promise })
    const first = harness.coordinator.runAuto()
    await started.promise
    const queued = harness.coordinator.runAuto()
    release.resolve({
      from: '1.0.0', to: '2.0.0', step: 'install',
      result: { application: 'failed', changed: true, error: { diagnostic: 'target failed' } },
      restore: { application: 'failed', error: { diagnostic: 'restore failed' } },
    })
    await Promise.all([first, queued])
    expect(harness.updateCalls).toHaveLength(1)
    expect((await harness.coordinator.status()).outcome?.code).toBe('rollback-failed')
  })

  it('rejects enabling automation for linked installs and legacy managers', async () => {
    const linked = await createHarness({ installKind: 'link' })
    await expect(linked.coordinator.updateSettings({ enabled: true })).rejects.toBeInstanceOf(UpdateSettingsError)
    expect((await linked.coordinator.status()).settings.enabled).toBe(false)
    const legacy = await createHarness({ native: false })
    await expect(legacy.coordinator.updateSettings({ enabled: true })).rejects.toMatchObject({ code: 'auto-unavailable' })
    expect((await legacy.coordinator.status()).capability).toBe('legacy-manual-only')
  })

  it('serializes a manual apply behind an in-flight automatic update', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing(() => ({
      status: 'listed', installed: harness.manifest.version ?? '1.0.0', registry: 'https://registry.npmjs.org/',
      versions: [latest(harness.manifest.version === '1.0.0' ? '2.0.0' : '3.0.0')],
    }))
    const started = deferred<void>()
    const release = deferred<void>()
    let active = 0
    let maximumActive = 0
    harness.setUpdate(async (version) => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      const from = harness.manifest.version ?? '1.0.0'
      harness.manifest.version = version
      if (version === '2.0.0') { started.resolve(); await release.promise }
      active -= 1
      return { from, to: version, step: 'install', result: { application: 'applied', version } }
    })
    const automatic = harness.coordinator.runAuto()
    await started.promise
    const manual = harness.coordinator.apply()
    release.resolve()
    await automatic
    expect((await manual).installed).toBe('3.0.0')
    expect(harness.updateCalls.map((call) => call.version)).toEqual(['2.0.0', '3.0.0'])
    expect(maximumActive).toBe(1)
  })

  it('does not create timers when disposal happens during the scheduled-state write', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    const harness = await createHarness({ scheduler: true })
    const started = deferred<void>()
    const release = deferred<void>()
    const updateState = harness.store.updateState.bind(harness.store)
    harness.store.updateState = async (patch) => {
      if (patch.phase === 'scheduled') { started.resolve(); await release.promise }
      return updateState(patch)
    }
    const settings = harness.coordinator.updateSettings({ enabled: true })
    await started.promise
    await harness.coordinator.dispose()
    release.resolve()
    await settings
    expect(vi.getTimerCount()).toBe(0)
  })

  it('runs after startup and every six hours, then stops disposed timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    const harness = await createHarness({ scheduler: true })
    const runAuto = vi.spyOn(harness.coordinator, 'runAuto')
    await harness.coordinator.updateSettings({ enabled: true })
    expect(vi.getTimerCount()).toBe(2)
    await vi.advanceTimersByTimeAsync(10)
    expect(runAuto).toHaveBeenCalledTimes(1)
    await runAuto.mock.results[0].value
    expect(harness.listCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(21_600_000)
    expect(runAuto).toHaveBeenCalledTimes(2)
    await runAuto.mock.results[1].value
    expect(harness.listCalls).toHaveLength(2)
    await harness.coordinator.dispose()
    await vi.advanceTimersByTimeAsync(43_200_000)
    expect(harness.listCalls).toHaveLength(2)
  })
})

describe('session activity gate', () => {
  it('waits for every running session before installing the verified candidate', async () => {
    let active = 2
    const harness = await createHarness({ readActiveSessions: async () => active })
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect(await harness.coordinator.status()).toMatchObject({
      phase: 'skipped', target: '2.0.0',
      outcome: { code: 'sessions-active', activeSessions: 2, from: '1.0.0', to: '2.0.0' },
    })
    active = 0
    await harness.coordinator.runAuto()
    expect(harness.updateCalls.map(call => call.version)).toEqual(['2.0.0'])
    expect((await harness.coordinator.status()).outcome?.code).toBe('updated')
    expect((await harness.coordinator.status()).outcome?.activeSessions).toBeUndefined()
  })

  it('fails closed when session activity cannot be verified', async () => {
    const harness = await createHarness({ readActiveSessions: async () => undefined })
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome).toMatchObject({ code: 'activity-unavailable', to: '2.0.0' })
  })

  it('does not read session activity when no update is available and leaves manual apply explicit', async () => {
    const readActiveSessions = vi.fn(async () => 1)
    const idle = await createHarness({ readActiveSessions })
    await idle.coordinator.updateSettings({ enabled: true })
    await idle.coordinator.runAuto()
    expect(readActiveSessions).not.toHaveBeenCalled()

    const manual = await createHarness({ readActiveSessions: async () => 1 })
    manual.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await expect(manual.coordinator.apply()).resolves.toMatchObject({ installed: '2.0.0' })
  })

  it('polls only local activity every ten minutes, then revalidates and rechecks before installing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    let active = 1
    const readActiveSessions = vi.fn(async () => active)
    const harness = await createHarness({ scheduler: true, readActiveSessions })
    const runAuto = vi.spyOn(harness.coordinator, 'runAuto')
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await vi.advanceTimersByTimeAsync(10)
    await runAuto.mock.results[0]!.value
    expect(harness.listCalls).toHaveLength(1)
    expect(harness.updateCalls).toEqual([])
    const firstCheck = (await harness.coordinator.status()).checkedAt

    await vi.advanceTimersByTimeAsync(600_000)
    await runAuto.mock.results[1]!.value
    expect(harness.listCalls).toHaveLength(1)
    expect(harness.updateCalls).toEqual([])
    expect(await harness.coordinator.status()).toMatchObject({ checkedAt: firstCheck, target: '2.0.0', outcome: { code: 'sessions-active', activeSessions: 1 } })

    active = 0
    await vi.advanceTimersByTimeAsync(600_000)
    await runAuto.mock.results[2]!.value
    expect(harness.listCalls).toHaveLength(2)
    expect(harness.updateCalls.map(call => call.version)).toEqual(['2.0.0'])
    expect(readActiveSessions).toHaveBeenCalledTimes(4)
    await harness.coordinator.dispose()
    await vi.advanceTimersByTimeAsync(1_200_000)
    expect(harness.listCalls).toHaveLength(2)
    expect(harness.updateCalls.map(call => call.version)).toEqual(['2.0.0'])
  })

  it('cancels a pending session retry when automatic updates are disabled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    const harness = await createHarness({ scheduler: true, readActiveSessions: async () => 1 })
    const runAuto = vi.spyOn(harness.coordinator, 'runAuto')
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await vi.advanceTimersByTimeAsync(10)
    await runAuto.mock.results[0]!.value
    expect(harness.listCalls).toHaveLength(1)
    await harness.coordinator.updateSettings({ enabled: false })
    await vi.advanceTimersByTimeAsync(1_200_000)
    expect(harness.listCalls).toHaveLength(1)
    expect(harness.updateCalls).toEqual([])
  })

  it('rechecks activity after registry revalidation and never installs on a stale idle answer', async () => {
    let active = 1
    const answers = [1, 0, 1]
    const harness = await createHarness({ readActiveSessions: async () => answers.shift() ?? active })
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    await harness.coordinator.runAuto()
    expect((await harness.coordinator.status()).outcome?.code).toBe('sessions-active')
    await harness.coordinator.runAuto()
    expect(harness.updateCalls).toEqual([])
    expect((await harness.coordinator.status()).outcome).toMatchObject({ code: 'sessions-active', activeSessions: 1 })
  })

  it('does not let an older waiting run replace a refreshed settings schedule', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] })
    const startedAt = Date.now()
    const harness = await createHarness({ scheduler: true, readActiveSessions: async () => 1 })
    const times: number[] = []
    const originalRunAuto = harness.coordinator.runAuto.bind(harness.coordinator)
    const runAuto = vi.spyOn(harness.coordinator, 'runAuto').mockImplementation(async () => {
      times.push(Date.now())
      return originalRunAuto()
    })
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [latest('2.0.0')] })
    const started = deferred<void>()
    const release = deferred<void>()
    const updateState = harness.store.updateState.bind(harness.store)
    harness.store.updateState = async (patch) => {
      if (patch.outcomeCode === 'sessions-active') {
        started.resolve()
        await release.promise
      }
      return updateState(patch)
    }
    const pending = harness.coordinator.runAuto()
    await started.promise
    await harness.coordinator.updateSettings({ enabled: true, registry: 'https://registry.npmmirror.com' })
    release.resolve()
    await pending
    await vi.advanceTimersByTimeAsync(10)
    expect(times.at(-1)).toBe(startedAt + 10)
    await runAuto.mock.results.at(-1)!.value
    expect(harness.listCalls).toHaveLength(1)
  })

  it('tracks initialize and runAuto through runTask and stops when fiber signal aborts', async () => {
    const controller = new AbortController()
    let tracked = 0
    const harness = await createHarness({
      scheduler: true,
      signal: controller.signal,
      runTask: work => {
        tracked += 1
        return work()
      },
    })
    await harness.coordinator.updateSettings({ enabled: true })
    controller.abort()
    await harness.coordinator.runAuto()
    expect(tracked).toBe(1)
    expect(harness.listCalls).toHaveLength(0)
  })
})
