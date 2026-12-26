import { mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginUpdateCoordinator } from '../../src/host/infra/hub/update-coordinator.ts'
import type {
  NativePluginVersion, NativeVersionList, OwnManifest, UpdateCoordinatorOptions, UpdatePluginManager, UpdateRuntime,
} from '../../src/host/infra/hub/update-coordinator.ts'
import { UPDATE_PACKAGE_NAME } from '../../src/shared/update-contracts.ts'
import { UpdateSettingsStore } from '../../src/host/infra/hub/update-settings.ts'
import { UPDATE_BOOT_REPORT_FILE, updatePendingPath, updateStagingRoot, writeUpdateBootReport } from '../../src/host/infra/hub/update-staging.ts'

const directories: string[] = []
const coordinators: PluginUpdateCoordinator[] = []
const previousHome = process.env.DSH_HOME

async function cleanup(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) await cleanup(path)
    else await unlink(path)
  }
  await rmdir(root).catch(() => undefined)
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.dispose()))
  for (const directory of directories.splice(0)) await cleanup(directory)
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

function runtimeOf(): UpdateRuntime {
  return { tail: Promise.resolve(), bootId: 'boot-1', nextOperationId: 0, activeOperationId: null, automaticStop: false }
}
function latest(version: string): NativePluginVersion {
  return { version, tags: ['latest'], prerelease: false, bundle: true }
}

async function createHarness(initial: { native?: boolean; manifestVersion?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-update-stage-'))
  directories.push(directory)
  process.env.DSH_HOME = directory
  const store = new UpdateSettingsStore(join(directory, 'settings.json'), join(directory, 'state.json'))
  const runtime = runtimeOf()
  const manifest: OwnManifest = {
    version: initial.manifestVersion ?? '1.0.0', root: join(directory, 'node_modules', '@eddyskywalker', 'dsh-chatgpt-subscription'),
  }
  const stageCalls: Array<{ registry: string; version: string }> = []
  let listing: NativeVersionList = { status: 'listed', installed: manifest.version ?? '1.0.0', registry: 'https://registry.example/', versions: [] }
  let stage = async (input: { registry: string; version: string }) => {
    stageCalls.push({ registry: input.registry, version: input.version })
    return { schema: 1 as const, version: input.version, integrity: 'sha512-test', tarballUrl: 'https://registry.example/pkg.tgz', directory: 'ready', tarballFile: 'downloads/ready.tgz', stagedAt: 1 }
  }
  const manager: UpdatePluginManager = {
    listBundles: async () => [{ name: UPDATE_PACKAGE_NAME, source: `${UPDATE_PACKAGE_NAME}@${manifest.version}` }],
    ...(initial.native === false ? {} : {
      listVersions: async () => listing,
      listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
      registries: async () => ({ resolved: 'https://registry.example/' }),
    }),
  }
  const options: UpdateCoordinatorOptions = {
    readManifest: async () => manifest, manager: () => manager, resolveInstallKind: async () => 'registry',
    legacyCheck: async () => { throw new Error('Legacy checks are not used while native listing is available.') },
    fetchFn: async (input: RequestInfo | URL) => {
      const version = decodeURIComponent(String(input).split('/').pop() ?? '')
      return Response.json({ name: UPDATE_PACKAGE_NAME, version, engines: { dsh: '>=0.1.0' } })
    },
    store, runtime, scheduler: false, startupDelayMs: 1,
    stageUpdate: async (input) => stage(input),
  }
  const coordinator = new PluginUpdateCoordinator(options)
  coordinators.push(coordinator)
  await coordinator.status()
  return {
    directory, store, runtime, manifest, manager, options, coordinator, stageCalls,
    setListing(value: NativeVersionList) { listing = value },
    setStage(value: typeof stage) { stage = value },
  }
}

describe('staged plugin updates', () => {
  it('downloads and verifies the selected version without any live installer call', async () => {
    const harness = await createHarness()
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    expect((await harness.coordinator.check()).canApply).toBe(true)
    expect(await harness.coordinator.apply()).toEqual({ installed: '2.0.0', restartRequired: true, removedFirst: false })
    expect(harness.stageCalls).toEqual([{ registry: 'https://registry.example/', version: '2.0.0' }])
    expect(await harness.coordinator.status()).toMatchObject({
      phase: 'succeeded', outcome: { code: 'restart-required', from: '1.0.0', to: '2.0.0' },
    })
  })

  it('downloads while sessions are active because the running plugin is never replaced', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    await harness.coordinator.runAuto()
    expect(harness.stageCalls.map((call) => call.version)).toEqual(['2.0.0'])
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: true }, outcome: { code: 'restart-required', to: '2.0.0' },
    })
  })

  it('uses the resolved default registry when the listing did not answer from a custom registry', async () => {
    const harness = await createHarness()
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: null, versions: [latest('2.0.0')] })
    await harness.coordinator.apply()
    expect(harness.stageCalls[0]?.registry).toBe('https://registry.example/')
  })

  it('quarantines a failed download without disabling automatic downloads and clears it for a newer latest', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    let target = '2.0.0'
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest(target)] })
    const stage = harness.stageCalls.length === 0 ? vi.fn(async () => { throw new Error('integrity mismatch') }) : vi.fn()
    harness.setStage(async (input) => {
      harness.stageCalls.push(input)
      if (target === '2.0.0') throw new Error('integrity mismatch')
      return { schema: 1 as const, version: input.version, integrity: 'sha512-test', tarballUrl: 'https://registry.example/pkg.tgz', directory: 'ready', tarballFile: 'downloads/ready.tgz', stagedAt: 1 }
    })
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: true }, phase: 'failed', outcome: { code: 'install-failed', to: '2.0.0', message: 'integrity mismatch' },
    })
    await harness.coordinator.runAuto()
    expect(harness.stageCalls).toHaveLength(1)
    expect((await harness.coordinator.status()).outcome?.code).toBe('quarantined')
    target = '2.0.1'
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest(target)] })
    await harness.coordinator.runAuto()
    expect(harness.stageCalls.map((call) => call.version)).toEqual(['2.0.0', '2.0.1'])
    expect((await harness.coordinator.status()).outcome?.code).toBe('restart-required')
  })

  it('does not redownload the version already staged until the host restarts', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    await harness.coordinator.runAuto()
    await harness.coordinator.runAuto()
    expect(harness.stageCalls).toHaveLength(1)
    expect(await harness.coordinator.status()).toMatchObject({ outcome: { code: 'restart-required', to: '2.0.0' } })
  })

  it('reconciles a staged version to running only after the restarted process reports it', async () => {
    const harness = await createHarness()
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    await harness.coordinator.apply()
    harness.manifest.version = '2.0.0'
    const restarted = new PluginUpdateCoordinator(harness.options)
    coordinators.push(restarted)
    expect(await restarted.status()).toMatchObject({ phase: 'succeeded', outcome: { code: 'updated', from: '1.0.0', to: '2.0.0' }, current: '2.0.0' })
  })

  it('compares updates with the staged runtime version rather than the older installed copy reported by the host', async () => {
    const harness = await createHarness({ manifestVersion: '2.0.0' })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    const checked = await harness.coordinator.check()
    expect(checked).toMatchObject({ current: '2.0.0', latest: '2.0.0', updateAvailable: false })
  })

  it('finishes a committed stage truthfully when automatic updates are switched off during the download', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    harness.setStage(async (input) => {
      harness.stageCalls.push(input)
      await harness.store.updateSettings({ enabled: false })
      return { schema: 1 as const, version: input.version, integrity: 'sha512-test', tarballUrl: 'https://registry.example/pkg.tgz', directory: 'ready', tarballFile: 'downloads/ready.tgz', stagedAt: 1 }
    })
    await harness.coordinator.runAuto()
    expect(await harness.coordinator.status()).toMatchObject({
      settings: { enabled: false }, phase: 'succeeded', outcome: { code: 'restart-required', to: '2.0.0' },
    })
  })

  it('recognizes a completed staged pointer when the previous process exited before saving its final state', async () => {
    const harness = await createHarness()
    await harness.store.updateState({
      operationId: 1, bootId: 'old-boot', trigger: 'auto', phase: 'updating', current: '1.0.0', target: '2.0.0',
      outcomeCode: null, outcomeFrom: null, outcomeTo: null, activeSessions: null, finishedAt: null,
    })
    harness.manifest.version = '2.0.0'
    const restarted = new PluginUpdateCoordinator(harness.options)
    coordinators.push(restarted)
    expect(await restarted.status()).toMatchObject({ phase: 'succeeded', outcome: { code: 'updated', from: '1.0.0', to: '2.0.0' }, current: '2.0.0' })
  })

  it('turns a launcher fallback report into a failed outcome and quarantines the bad target', async () => {
    const harness = await createHarness()
    await harness.coordinator.updateSettings({ enabled: true })
    harness.setListing({ status: 'listed', installed: '1.0.0', registry: 'https://registry.example/', versions: [latest('2.0.0')] })
    await harness.coordinator.runAuto()
    await writeUpdateBootReport({ status: 'fallback', version: '2.0.0', activeVersion: '1.0.0', message: 'staged entry failed to import' })
    const restarted = new PluginUpdateCoordinator(harness.options)
    coordinators.push(restarted)
    expect(await restarted.status()).toMatchObject({ settings: { enabled: true }, phase: 'failed', outcome: { code: 'install-failed', to: '2.0.0', message: 'staged entry failed to import' } })
    expect(JSON.parse(await readFile(join(updateStagingRoot(), UPDATE_BOOT_REPORT_FILE), 'utf8')).status).toBe('fallback')
  })
})
