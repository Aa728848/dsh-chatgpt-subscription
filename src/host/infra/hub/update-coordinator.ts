import { randomUUID } from 'node:crypto'
import { UPDATE_AUTO_INTERVAL_MS, UPDATE_MANUAL_COMMAND, UPDATE_PACKAGE_NAME, UPDATE_SESSION_RETRY_MS } from '../../../shared/update-contracts.ts'
import type {
  UpdateApplyDto, UpdateAutoPatchDto, UpdateAutoStatusDto, UpdateBlockedReason, UpdateCheckDto,
  UpdateFailureCode, UpdateInstallKind, UpdateManagerCapability, UpdateOutcomeCode, UpdateOutcomeDto,
  UpdateRollback,
} from '../../../shared/update-contracts.ts'
import { autoStatusOf, UpdateSettingsError, UpdateSettingsStore } from './update-settings.ts'
import type { UpdateStateDocument } from './update-settings.ts'

export interface OwnManifest {
  version: string | null
  root: string
}

export interface UpdateBundleRow {
  name: string
  source?: string
  version?: string
  update?: string
}

export interface UpdateChangeResult {
  application?: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  version?: string
  changed?: boolean
  stage?: string
  error?: { code?: string; diagnostic?: string }
  packageResult?: { output?: string }
}

export interface NativePluginVersion {
  version: string
  tags: readonly string[]
  prerelease: boolean
  bundle: boolean
  deprecated?: string
  incompatible?: {
    runtimeVersion?: string
    requirements?: Record<string, string>
  }
}

export type NativeVersionList =
  | {
    status: 'listed'
    installed: string
    registry: string | null
    versions: readonly NativePluginVersion[]
  }
  | { status: 'refused'; problem: string; reason: string }

export interface NativeUpdateResult {
  from: string
  to: string
  step: 'check' | 'remove' | 'install'
  result: UpdateChangeResult
  restore?: UpdateChangeResult
}

export interface UpdatePluginManager {
  listBundles?(): Promise<readonly UpdateBundleRow[]>
  installBundle(spec: string, options?: { enabled?: boolean; requestId?: string }): Promise<UpdateChangeResult>
  removeBundle?(name: string): Promise<UpdateChangeResult>
  listVersions?(name: string, options?: { registry?: string | null }): Promise<NativeVersionList>
  updateBundle?(name: string, version: string, options?: { registry?: string | null }): Promise<NativeUpdateResult>
  setBundleEnabled?(name: string, enabled: boolean): Promise<UpdateChangeResult>
  registries?(): Promise<{ resolved: string | null }>
  listVersionExemptions?():
    | { exemptions: Record<string, string[]>; warnings: string[] }
    | Promise<{ exemptions: Record<string, string[]>; warnings: string[] }>
}

export interface UpdateOperationContext {
  manifest: OwnManifest | null
  manager: UpdatePluginManager | null
  installKind: UpdateInstallKind
  capability: UpdateManagerCapability
}

export type LegacyApplyOutcome =
  | { ok: true; installed: string; restartRequired: boolean; removedFirst: boolean }
  | {
    ok: false
    code: UpdateFailureCode
    message: string
    rollback?: UpdateRollback
    restoredVersion?: string
  }

export interface UpdateRuntime {
  tail: Promise<void>
  bootId: string
  nextOperationId: number
  activeOperationId: number | null
  automaticStop: boolean
  store?: UpdateSettingsStore
}

export interface UpdateCoordinatorOptions {
  readManifest: () => Promise<OwnManifest | null>
  manager: () => UpdatePluginManager | null
  readActiveSessions?: () => Promise<number | undefined>
  resolveInstallKind: (manifest: OwnManifest | null, manager: UpdatePluginManager | null) => Promise<UpdateInstallKind>
  legacyCheck: (context: UpdateOperationContext) => Promise<UpdateCheckDto>
  legacyApply: (context: UpdateOperationContext) => Promise<LegacyApplyOutcome>
  fetchFn?: typeof fetch
  store?: UpdateSettingsStore
  runtime?: UpdateRuntime
  now?: () => number
  scheduler?: boolean
  startupDelayMs?: number
  signal?: AbortSignal
  runTask?: <T>(work: () => Promise<T>) => Promise<T | undefined>
}

interface NativeCheck {
  dto: UpdateCheckDto
  candidate: NativePluginVersion | null
  registryUsed: string | null
  registryAnswered: boolean
  outcome: UpdateOutcomeDto
}

export class UpdateOperationError extends Error {
  readonly code: UpdateFailureCode
  readonly rollback?: UpdateRollback
  readonly restoredVersion?: string
  readonly outcomeCode?: UpdateOutcomeCode
  readonly localDshVersion?: string
  readonly requirements?: string[]

  constructor(options: {
    code: UpdateFailureCode
    message: string
    rollback?: UpdateRollback
    restoredVersion?: string
    outcomeCode?: UpdateOutcomeCode
    localDshVersion?: string
    requirements?: string[]
  }) {
    super(options.message)
    this.name = 'UpdateOperationError'
    this.code = options.code
    if (options.rollback !== undefined) this.rollback = options.rollback
    if (options.restoredVersion !== undefined) this.restoredVersion = options.restoredVersion
    if (options.outcomeCode !== undefined) this.outcomeCode = options.outcomeCode
    if (options.localDshVersion !== undefined) this.localDshVersion = options.localDshVersion
    if (options.requirements !== undefined) this.requirements = options.requirements
  }
}

const RUNTIME_KEY = Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/update-runtime-v1')
const DEFAULT_STARTUP_DELAY_MS = 30_000

function newRuntime(): UpdateRuntime {
  return { tail: Promise.resolve(), bootId: randomUUID(), nextOperationId: 0, activeOperationId: null, automaticStop: false }
}

function sharedRuntime(): UpdateRuntime {
  const holder = globalThis as typeof globalThis & { [RUNTIME_KEY]?: UpdateRuntime }
  holder[RUNTIME_KEY] ??= newRuntime()
  return holder[RUNTIME_KEY]
}

function capabilityOf(manager: UpdatePluginManager | null): UpdateManagerCapability {
  if (manager === null) return 'manager-missing'
  return typeof manager.listVersions === 'function' && typeof manager.updateBundle === 'function'
    && typeof manager.listVersionExemptions === 'function' && typeof manager.registries === 'function'
    ? 'native'
    : 'legacy-manual-only'
}

function isSessionWaitOutcome(code: UpdateOutcomeCode | null): boolean {
  return code === 'sessions-active' || code === 'activity-unavailable'
}

function cleanMessage(value: unknown): string {
  const text = String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
  return text.slice(0, 1000)
}

function resultMessage(result: UpdateChangeResult): string {
  return cleanMessage(result.error?.diagnostic ?? result.packageResult?.output ?? 'The installation did not complete.')
}

function restored(result: UpdateChangeResult | undefined): boolean {
  return result?.application === 'applied' || result?.application === 'restart-required'
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as { unref: () => void }).unref()
}

export class PluginUpdateCoordinator {
  private readonly options: UpdateCoordinatorOptions
  private readonly store: UpdateSettingsStore
  private readonly runtime: UpdateRuntime
  private readonly now: () => number
  private readonly fetchFn: typeof fetch
  private readonly scheduler: boolean
  private readonly startupDelayMs: number
  private readonly signal: AbortSignal | undefined
  private readonly runTask: <T>(work: () => Promise<T>) => Promise<T | undefined>
  private readonly detachSignal: () => void
  private readonly ready: Promise<void>
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private scheduleGeneration = 0
  private disposed = false
  private loadedVersion: string | null = null

  constructor(options: UpdateCoordinatorOptions) {
    this.options = options
    this.runtime = options.runtime ?? sharedRuntime()
    this.store = options.store ?? (this.runtime.store ??= new UpdateSettingsStore())
    this.now = options.now ?? Date.now
    this.fetchFn = options.fetchFn ?? fetch
    this.scheduler = options.scheduler ?? true
    this.startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS
    this.signal = options.signal
    this.runTask = options.runTask ?? (work => work())
    if (this.signal !== undefined) {
      if (this.signal.aborted) {
        this.disposed = true
        this.detachSignal = () => undefined
      } else {
        const onAbort = (): void => {
          this.disposed = true
          this.scheduleGeneration += 1
          this.clearTimers()
        }
        this.signal.addEventListener('abort', onAbort, { once: true })
        this.detachSignal = () => {
          this.signal?.removeEventListener('abort', onAbort)
        }
      }
    } else {
      this.detachSignal = () => undefined
    }
    this.ready = this.runTask(() => this.initialize()).then(() => undefined)
    void this.ready.catch(() => undefined)
  }

  private isStopped(): boolean {
    return this.disposed || this.signal?.aborted === true
  }

  private async initialize(): Promise<void> {
    this.loadedVersion = (await this.options.readManifest())?.version ?? null
    await this.store.hydrate()
    const state = this.store.state()
    this.runtime.nextOperationId = Math.max(this.runtime.nextOperationId, state.operationId)
    const active = this.runtime.activeOperationId
    if ((state.phase === 'checking' || state.phase === 'updating') && state.operationId !== active) {
      this.stopAutomatic()
      await this.store.updateSettings({ enabled: false })
      await this.store.updateState({
        phase: 'interrupted',
        finishedAt: this.now(),
        outcomeCode: 'outcome-unknown',
        outcomeFrom: state.current,
        outcomeTo: state.target,
        message: 'The Host stopped or reloaded without an observable update result. Automatic updates were disabled; inspect Plugins before retrying.',
      })
    }
    if (isSessionWaitOutcome(this.store.state().outcomeCode)) await this.store.updateState({ activeSessions: null })
    await this.reconcileRestartRequired()
    if (this.scheduler) await this.refreshSchedule()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.scheduleGeneration += 1
    this.detachSignal()
    this.clearTimers()
    await this.ready.catch(() => undefined)
  }

  private stopAutomatic(): void {
    this.runtime.automaticStop = true
    this.clearTimers()
  }

  private clearTimers(): void {
    this.clearStartupTimer()
    if (this.intervalTimer !== null) clearInterval(this.intervalTimer)
    this.intervalTimer = null
  }

  private clearStartupTimer(): void {
    if (this.startupTimer !== null) clearTimeout(this.startupTimer)
    this.startupTimer = null
  }

  private scheduleSessionRetry(generation: number): void {
    if (generation !== this.scheduleGeneration || !this.scheduler || this.isStopped() || this.runtime.automaticStop || !this.store.settings().enabled) return
    this.clearStartupTimer()
    this.startupTimer = setTimeout(() => {
      if (this.isStopped() || generation !== this.scheduleGeneration) return
      void this.runAuto()
    }, UPDATE_SESSION_RETRY_MS)
    unref(this.startupTimer)
  }

  private async activeSessions(): Promise<number | undefined> {
    try {
      const value = await this.options.readActiveSessions?.()
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  private sessionWaitOutcome(activeSessions: number | undefined, from: string | null, to: string | null): UpdateOutcomeDto {
    if (activeSessions === undefined) {
      return { code: 'activity-unavailable', from, to, message: 'The Host could not verify that every session is idle. Automatic update will retry in 10 minutes.' }
    }
    return {
      code: 'sessions-active', from, to, activeSessions,
      message: `${activeSessions} session(s) are still running. Automatic update will retry in 10 minutes.`,
    }
  }

  private async inspectContext(): Promise<UpdateOperationContext> {
    const manifest = await this.options.readManifest()
    const manager = this.options.manager()
    const installKind = await this.options.resolveInstallKind(manifest, manager)
    return { manifest, manager, installKind, capability: capabilityOf(manager) }
  }

  private async reconcileRestartRequired(): Promise<boolean> {
    const state = this.store.state()
    if (state.outcomeCode !== 'restart-required') return false
    if (this.loadedVersion !== state.outcomeTo) return true
    await this.finishState({ code: 'updated', from: state.outcomeFrom, to: state.outcomeTo }, 'succeeded')
    return false
  }

  async status(): Promise<UpdateAutoStatusDto> {
    await this.ready
    const context = await this.inspectContext()
    const settings = this.store.settings()
    const state = this.store.state()
    if (this.runtime.automaticStop) {
      return autoStatusOf(
        { ...settings, enabled: false },
        {
          ...state,
          phase: state.phase === 'checking' || state.phase === 'updating' ? 'failed' : state.phase,
          outcomeCode: state.outcomeCode ?? 'outcome-unknown',
          message: state.message ?? 'Automatic updates were stopped in this process because recovery or state persistence failed.',
        },
        context.installKind,
        context.capability,
      )
    }
    return autoStatusOf(settings, state, context.installKind, context.capability)
  }

  async updateSettings(patch: UpdateAutoPatchDto): Promise<UpdateAutoStatusDto> {
    await this.ready
    const context = await this.inspectContext()
    if (patch.enabled === true && (context.installKind !== 'registry' || context.capability !== 'native')) {
      throw new UpdateSettingsError('auto-unavailable', 'Automatic updates require an npm registry installation and a Host with native update transactions.')
    }
    if (patch.registry !== undefined && patch.registry !== null && patch.registry.trim() !== '' && context.capability !== 'native') {
      throw new UpdateSettingsError('auto-unavailable', 'A custom npm registry requires the Host native version-listing API.')
    }
    await this.store.updateSettings(patch)
    if (patch.enabled === true) this.runtime.automaticStop = false
    await this.refreshSchedule()
    return this.status()
  }

  private async refreshSchedule(): Promise<void> {
    const generation = ++this.scheduleGeneration
    this.clearTimers()
    if (this.runtime.automaticStop) return
    if (!this.scheduler || this.isStopped()) return
    const settings = this.store.settings()
    if (!settings.enabled) {
      if (this.store.state().phase === 'scheduled') await this.store.updateState({ phase: 'idle' })
      return
    }
    const context = await this.inspectContext()
    if (context.installKind !== 'registry' || context.capability !== 'native') {
      this.stopAutomatic()
      await this.store.updateSettings({ enabled: false })
      await this.finishState({
        code: 'automatic-unavailable',
        from: context.manifest?.version ?? null,
        to: null,
        message: 'Automatic updates were disabled because this installation or Host no longer supports safe native updates.',
      }, 'skipped')
      return
    }
    if (this.isStopped() || generation !== this.scheduleGeneration) return
    if (this.store.state().phase !== 'checking' && this.store.state().phase !== 'updating') {
      await this.store.updateState({ phase: 'scheduled' })
    }
    if (this.isStopped() || generation !== this.scheduleGeneration) return
    this.startupTimer = setTimeout(() => { void this.runAuto() }, this.startupDelayMs)
    this.intervalTimer = setInterval(() => { void this.runAuto() }, UPDATE_AUTO_INTERVAL_MS)
    unref(this.startupTimer)
    unref(this.intervalTimer)
  }

  private enqueue<T>(task: (operationId: number) => Promise<T>): Promise<T> {
    const operationId = ++this.runtime.nextOperationId
    const run = async (): Promise<T> => {
      this.runtime.activeOperationId = operationId
      try {
        return await task(operationId)
      } finally {
        this.runtime.activeOperationId = null
      }
    }
    const result = this.runtime.tail.then(run, run)
    this.runtime.tail = result.then(() => undefined, () => undefined)
    return result
  }

  async check(): Promise<UpdateCheckDto> {
    await this.ready
    return this.enqueue(async () => {
      const context = await this.inspectContext()
      if (context.installKind === 'registry' && context.capability === 'native') {
        return (await this.checkNative(context)).dto
      }
      return this.options.legacyCheck(context)
    })
  }

  async apply(): Promise<UpdateApplyDto> {
    await this.ready
    return this.enqueue(async (operationId) => {
      this.clearStartupTimer()
      if (await this.reconcileRestartRequired()) {
        throw new UpdateOperationError({ code: 'stop-profile', outcomeCode: 'restart-required', message: 'Restart the Host before applying another update.' })
      }
      return this.executeTracked('manual', operationId, async () => {
      const context = await this.inspectContext()
      if (context.installKind !== 'registry') {
        if (context.installKind !== 'link' && context.installKind !== 'file') {
          throw new UpdateOperationError({ code: 'unsupported-install', message: 'Only a confirmed npm registry installation can be replaced through this route.' })
        }
        throw new UpdateOperationError({ code: 'development-install', message: `This copy is installed from a local path. Run ${UPDATE_MANUAL_COMMAND} to install the published package instead.` })
      }
      if (context.manager === null) {
        throw new UpdateOperationError({ code: 'plugin-manager-missing', message: `This Host exposes no plugin manager. Run ${UPDATE_MANUAL_COMMAND} instead.` })
      }
      if (context.installKind === 'registry' && context.capability === 'native') {
        const checked = await this.checkNative(context)
        await this.recordCheck(checked)
        if (!checked.dto.updateAvailable || !checked.dto.canApply || checked.candidate === null || !checked.registryAnswered) {
          throw new UpdateOperationError({
            code: 'install-failed',
            message: checked.outcome.message ?? 'The published latest version is not an eligible update for this Host.',
            outcomeCode: checked.outcome.code,
            ...(checked.outcome.localDshVersion === undefined ? {} : { localDshVersion: checked.outcome.localDshVersion }),
            ...(checked.outcome.requirements === undefined ? {} : { requirements: checked.outcome.requirements }),
          })
        }
        return this.applyNative(context, checked)
      }
      const outcome = await this.options.legacyApply(context)
      if (!outcome.ok) {
        throw new UpdateOperationError({
          code: outcome.code,
          message: outcome.message,
          ...(outcome.rollback === undefined ? {} : { rollback: outcome.rollback }),
          ...(outcome.restoredVersion === undefined ? {} : { restoredVersion: outcome.restoredVersion }),
        })
      }
      return {
        value: { installed: outcome.installed, restartRequired: outcome.restartRequired, removedFirst: outcome.removedFirst },
        outcome: {
          code: outcome.restartRequired ? 'restart-required' : 'updated',
          from: context.manifest?.version ?? null,
          to: outcome.installed,
        },
      }
      })
    })
  }

  async runAuto(): Promise<void> {
    await this.ready
    if (this.isStopped() || this.runtime.automaticStop || !this.store.settings().enabled) return
    await this.runTask(() => this.enqueue(async (operationId) => {
      if (this.isStopped() || this.runtime.automaticStop || !this.store.settings().enabled) return
      this.clearStartupTimer()
      if (await this.reconcileRestartRequired()) return
      const generation = this.scheduleGeneration
      const previous = this.store.state()
      const waitingForSessions = isSessionWaitOutcome(previous.outcomeCode)
      let retryForSessions = false
      await this.executeTracked('auto', operationId, async () => {
        const context = await this.inspectContext()
        if (context.installKind !== 'registry' || context.capability !== 'native') {
          this.stopAutomatic()
          await this.store.updateSettings({ enabled: false })
          return {
            value: null,
            outcome: {
              code: 'automatic-unavailable',
              from: context.manifest?.version ?? null,
              to: null,
              message: 'Automatic updates were disabled because safe native updates are unavailable.',
            },
          }
        }
        const configuredRegistry = this.store.settings().registry
        this.assertAutomaticCurrent(configuredRegistry)
        if (waitingForSessions) {
          const active = await this.activeSessions()
          this.assertAutomaticCurrent(configuredRegistry)
          if (active !== 0) {
            retryForSessions = true
            return {
              value: null,
              outcome: this.sessionWaitOutcome(active, previous.outcomeFrom ?? previous.current, previous.outcomeTo ?? previous.target),
            }
          }
        }
        const checked = await this.checkNative(context, configuredRegistry)
        this.assertAutomaticCurrent(configuredRegistry)
        await this.recordCheck(checked)
        if (checked.outcome.code === 'network-error') return { value: null, outcome: checked.outcome }
        if (!checked.dto.updateAvailable || checked.candidate === null) return { value: null, outcome: checked.outcome }
        const state = this.store.state()
        if (state.quarantineTarget === checked.candidate.version && state.quarantineRegistry === checked.registryUsed) {
          return {
            value: null,
            outcome: {
              code: 'quarantined',
              from: checked.dto.current,
              to: checked.candidate.version,
              message: 'This target previously failed and will not be retried automatically. A newer latest version clears the quarantine.',
            },
          }
        }
        if (!checked.dto.canApply || !checked.registryAnswered) return { value: null, outcome: checked.outcome }
        this.assertAutomaticCurrent(configuredRegistry)
        const active = await this.activeSessions()
        this.assertAutomaticCurrent(configuredRegistry)
        if (active !== 0) {
          retryForSessions = true
          return { value: null, outcome: this.sessionWaitOutcome(active, checked.dto.current, checked.candidate.version) }
        }
        return this.applyNative(context, checked, { configuredRegistry })
      }, { preserveCandidate: waitingForSessions })
      if (retryForSessions) this.scheduleSessionRetry(generation)
    })).catch(() => undefined)
  }

  private assertAutomaticCurrent(configuredRegistry: string | null): void {
    const settings = this.store.settings()
    if (this.isStopped() || this.runtime.automaticStop || !settings.enabled || settings.registry !== configuredRegistry) {
      throw new UpdateOperationError({
        code: 'install-failed',
        outcomeCode: 'cancelled',
        message: 'The pending automatic update was cancelled because it was disabled, unloaded, or its registry changed.',
      })
    }
  }

  private async executeTracked<T>(
    trigger: 'manual' | 'auto',
    operationId: number,
    task: () => Promise<{ value: T; outcome: UpdateOutcomeDto }>,
    options: { preserveCandidate?: boolean } = {},
  ): Promise<T> {
    await this.store.updateState({
      operationId,
      bootId: this.runtime.bootId,
      trigger,
      phase: 'checking',
      ...(options.preserveCandidate ? {} : { target: null, registryUsed: null, registryIsDefault: false, checkedAt: null }),
      finishedAt: null,
      outcomeCode: null,
      outcomeFrom: null,
      outcomeTo: null,
      activeSessions: null,
      rollback: null,
      restoredVersion: null,
      localDshVersion: null,
      requirements: [],
      message: null,
    })
    try {
      const completed = await task()
      const phase = completed.outcome.code === 'incompatible' || completed.outcome.code === 'prerelease'
        || completed.outcome.code === 'deprecated' || completed.outcome.code === 'not-a-bundle'
        || completed.outcome.code === 'latest-unavailable' || completed.outcome.code === 'quarantined'
        || completed.outcome.code === 'automatic-unavailable' || completed.outcome.code === 'up-to-date'
        || completed.outcome.code === 'cancelled' || completed.outcome.code === 'exempted'
        || completed.outcome.code === 'compatibility-unavailable' || completed.outcome.code === 'sessions-active'
        || completed.outcome.code === 'activity-unavailable'
        ? 'skipped'
        : completed.outcome.code === 'network-error' || completed.outcome.code === 'install-failed'
          || completed.outcome.code === 'rollback-failed' || completed.outcome.code === 'outcome-unknown'
          || completed.outcome.code === 'overridden'
          ? 'failed'
          : 'succeeded'
      if (completed.outcome.code === 'rollback-failed' || completed.outcome.code === 'outcome-unknown') {
        this.stopAutomatic()
        await this.store.updateSettings({ enabled: false })
      }
      if (completed.outcome.code === 'overridden') {
        await this.store.updateState({ quarantineRegistry: this.store.state().registryUsed, quarantineTarget: completed.outcome.to })
      }
      await this.finishState(completed.outcome, phase)
      return completed.value
    } catch (error) {
      const outcome = this.outcomeFromError(error)
      if ((outcome.code === 'install-failed' && outcome.rollback === 'restored' || outcome.code === 'overridden') && outcome.to !== null) {
        await this.store.updateState({ quarantineRegistry: this.store.state().registryUsed, quarantineTarget: outcome.to })
      }
      if (outcome.code === 'rollback-failed' || outcome.code === 'outcome-unknown') {
        this.stopAutomatic()
        await this.store.updateSettings({ enabled: false })
      }
      await this.finishState(outcome, outcome.code === 'cancelled' ? 'skipped' : 'failed')
      throw error
    }
  }

  private outcomeFromError(error: unknown): UpdateOutcomeDto {
    const state = this.store.state()
    if (error instanceof UpdateOperationError) {
      return {
        code: error.outcomeCode ?? (error.rollback === 'failed' ? 'rollback-failed' : 'install-failed'),
        from: state.current,
        to: state.target,
        ...(error.rollback === undefined ? {} : { rollback: error.rollback }),
        ...(error.restoredVersion === undefined ? {} : { restoredVersion: error.restoredVersion }),
        ...(error.localDshVersion === undefined ? {} : { localDshVersion: error.localDshVersion }),
        ...(error.requirements === undefined ? {} : { requirements: error.requirements }),
        message: cleanMessage(error.message),
      }
    }
    return {
      code: 'outcome-unknown',
      from: state.current,
      to: state.target,
      message: cleanMessage(error instanceof Error ? error.message : error),
    }
  }

  private async finishState(outcome: UpdateOutcomeDto, phase: UpdateStateDocument['phase']): Promise<void> {
    await this.store.updateState({
      phase,
      finishedAt: this.now(),
      outcomeCode: outcome.code,
      outcomeFrom: outcome.from,
      outcomeTo: outcome.to,
      activeSessions: outcome.activeSessions ?? null,
      rollback: outcome.rollback ?? null,
      restoredVersion: outcome.restoredVersion ?? null,
      localDshVersion: outcome.localDshVersion ?? null,
      requirements: outcome.requirements ?? [],
      message: outcome.message === undefined ? null : cleanMessage(outcome.message),
      ...(outcome.code === 'updated' ? { current: outcome.to, quarantineRegistry: null, quarantineTarget: null } : {}),
      ...(outcome.code === 'restart-required' ? { quarantineRegistry: null, quarantineTarget: null } : {}),
    })
  }

  private async recordCheck(checked: NativeCheck): Promise<void> {
    await this.store.updateState({
      current: checked.dto.current,
      latest: checked.dto.latest,
      target: checked.candidate?.version ?? null,
      registryUsed: checked.registryUsed,
      registryIsDefault: checked.registryAnswered && checked.registryUsed === null,
      checkedAt: checked.dto.checkedAt,
    })
  }

  private async checkNative(context: UpdateOperationContext, configured = this.store.settings().registry): Promise<NativeCheck> {
    const manager = context.manager
    if (manager === null || typeof manager.listVersions !== 'function' || typeof manager.listVersionExemptions !== 'function'
      || typeof manager.registries !== 'function') {
      throw new Error('Native version listing or exemption inspection is unavailable.')
    }
    let listing: NativeVersionList
    try {
      listing = await manager.listVersions(UPDATE_PACKAGE_NAME, configured === null ? undefined : { registry: configured })
    } catch (error) {
      listing = { status: 'refused', problem: 'network', reason: cleanMessage(error) }
    }
    const checkedAt = this.now()
    if (listing.status === 'refused') {
      return {
        dto: {
          current: context.manifest?.version ?? null, latest: null, updateAvailable: false, installKind: context.installKind,
          canApply: false, reason: 'registry-unreachable', command: UPDATE_MANUAL_COMMAND, checkedAt,
        },
        candidate: null,
        registryUsed: null,
        registryAnswered: false,
        outcome: { code: 'network-error', from: context.manifest?.version ?? null, to: null, message: cleanMessage(listing.reason) },
      }
    }
    const candidate = listing.versions.find((version) => version.tags.includes('latest')) ?? null
    if (candidate === null) {
      const upToDate = listing.versions.length === 0
      return {
        dto: {
          current: listing.installed,
          latest: upToDate ? listing.installed : null,
          updateAvailable: false,
          installKind: context.installKind,
          canApply: false,
          ...(upToDate ? {} : { reason: 'latest-unavailable' as const }),
          command: UPDATE_MANUAL_COMMAND,
          checkedAt,
        },
        candidate: null,
        registryUsed: listing.registry,
        registryAnswered: true,
        outcome: upToDate
          ? { code: 'up-to-date', from: listing.installed, to: listing.installed }
          : { code: 'latest-unavailable', from: listing.installed, to: null, message: 'The registry returned newer versions but no usable latest tag.' },
      }
    }
    let exempted = false
    try {
      const records = await manager.listVersionExemptions()
      if (records.warnings.length > 0) throw new Error(records.warnings.join('; '))
      exempted = (records.exemptions[`${UPDATE_PACKAGE_NAME}@${candidate.version}`]?.length ?? 0) > 0
    } catch (error) {
      return {
        dto: {
          current: listing.installed, latest: candidate.version, updateAvailable: true, installKind: context.installKind,
          canApply: false, reason: 'compatibility-unavailable', command: UPDATE_MANUAL_COMMAND, checkedAt,
        },
        candidate, registryUsed: listing.registry, registryAnswered: true,
        outcome: {
          code: 'compatibility-unavailable', from: listing.installed, to: candidate.version,
          message: `The Host could not inspect version exemptions: ${cleanMessage(error)}`,
        },
      }
    }
    try {
      await this.assertDeclaredCompatibility(manager, candidate, listing.registry)
    } catch (error) {
      return {
        dto: {
          current: listing.installed, latest: candidate.version, updateAvailable: true, installKind: context.installKind,
          canApply: false, reason: 'compatibility-unavailable', command: UPDATE_MANUAL_COMMAND, checkedAt,
        },
        candidate, registryUsed: listing.registry, registryAnswered: true,
        outcome: {
          code: 'compatibility-unavailable', from: listing.installed, to: candidate.version,
          message: `The target did not declare verifiable DSH compatibility: ${cleanMessage(error)}`,
        },
      }
    }
    const blocked = this.nativeBlockedReason(candidate, exempted)
    const details = this.compatibilityDetails(candidate)
    const outcomeCode: UpdateOutcomeCode = blocked === 'incompatible-target' ? 'incompatible'
      : blocked === 'prerelease-target' ? 'prerelease'
        : blocked === 'deprecated-target' ? 'deprecated'
          : blocked === 'not-a-bundle' ? 'not-a-bundle'
            : blocked === 'exempted-target' ? 'exempted' : 'updated'
    return {
      dto: {
        current: listing.installed,
        latest: candidate.version,
        updateAvailable: true,
        installKind: context.installKind,
        canApply: blocked === undefined,
        ...(blocked === undefined ? {} : { reason: blocked }),
        command: UPDATE_MANUAL_COMMAND,
        checkedAt,
      },
      candidate,
      registryUsed: listing.registry,
      registryAnswered: true,
      outcome: {
        code: outcomeCode,
        from: listing.installed,
        to: candidate.version,
        ...details,
        ...(blocked === undefined ? {} : { message: this.blockedMessage(blocked, candidate) }),
      },
    }
  }

  private async assertDeclaredCompatibility(
    manager: UpdatePluginManager,
    candidate: NativePluginVersion,
    answeredRegistry: string | null,
  ): Promise<void> {
    let registry = answeredRegistry
    if (registry === null && typeof manager.registries === 'function') registry = (await manager.registries()).resolved
    if (registry === null) throw new Error('The pnpm default registry URL could not be resolved.')
    const base = registry.endsWith('/') ? registry : `${registry}/`
    const response = await this.fetchFn(`${base}${UPDATE_PACKAGE_NAME}/${candidate.version}`, {
      headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error(`The exact target metadata request failed with HTTP ${response.status}.`)
    const manifest: unknown = await response.json()
    if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) throw new Error('The target manifest is malformed.')
    const fields = manifest as { name?: unknown; version?: unknown; engines?: unknown }
    if (fields.name !== UPDATE_PACKAGE_NAME || fields.version !== candidate.version) throw new Error('The target manifest identity does not match the requested version.')
    const engines = typeof fields.engines === 'object' && fields.engines !== null && !Array.isArray(fields.engines)
      ? fields.engines as { dsh?: unknown }
      : null
    if (typeof engines?.dsh !== 'string' || engines.dsh.trim() === '') {
      throw new Error('The target declares no engines.dsh requirement.')
    }
  }

  private nativeBlockedReason(candidate: NativePluginVersion, exempted: boolean): UpdateBlockedReason | undefined {
    if (candidate.prerelease) return 'prerelease-target'
    if (candidate.deprecated !== undefined) return 'deprecated-target'
    if (!candidate.bundle) return 'not-a-bundle'
    if (candidate.incompatible !== undefined) return 'incompatible-target'
    if (exempted) return 'exempted-target'
    return undefined
  }

  private compatibilityDetails(candidate: NativePluginVersion): Pick<UpdateOutcomeDto, 'localDshVersion' | 'requirements'> {
    const incompatible = candidate.incompatible
    if (incompatible === undefined) return {}
    const requirements = Object.entries(incompatible.requirements ?? {})
      .slice(0, 8)
      .map(([name, requirement]) => `${name}: ${requirement}`.slice(0, 300))
    return {
      ...(incompatible.runtimeVersion === undefined ? {} : { localDshVersion: incompatible.runtimeVersion }),
      ...(requirements.length === 0 ? {} : { requirements }),
    }
  }

  private blockedMessage(blocked: UpdateBlockedReason, candidate: NativePluginVersion): string {
    if (blocked === 'incompatible-target') {
      const runtime = candidate.incompatible?.runtimeVersion
      return `${candidate.version} is not compatible with the running DSH${runtime === undefined ? '' : ` ${runtime}`}; no files were changed.`
    }
    if (blocked === 'prerelease-target') return `${candidate.version} is a prerelease; automatic updates were skipped.`
    if (blocked === 'deprecated-target') return `${candidate.version} is deprecated; automatic updates were skipped.`
    if (blocked === 'not-a-bundle') return `${candidate.version} does not declare a DSH bundle; automatic updates were skipped.`
    if (blocked === 'exempted-target') return `${candidate.version} has a version exemption, which is not proof of compatibility; automatic updates were skipped.`
    return 'The registry did not provide a usable latest target.'
  }

  private async applyNative(
    context: UpdateOperationContext,
    checked: NativeCheck,
    automatic?: { configuredRegistry: string | null },
  ): Promise<{ value: UpdateApplyDto; outcome: UpdateOutcomeDto }> {
    const manager = context.manager
    const candidate = checked.candidate
    if (manager === null || typeof manager.updateBundle !== 'function' || candidate === null || !checked.registryAnswered) {
      throw new UpdateOperationError({ code: 'install-failed', message: 'The exact native update target is unavailable.' })
    }
    await this.store.updateState({ phase: 'updating', target: candidate.version, registryUsed: checked.registryUsed })
    if (automatic !== undefined) this.assertAutomaticCurrent(automatic.configuredRegistry)
    let updated: NativeUpdateResult
    try {
      updated = await manager.updateBundle(UPDATE_PACKAGE_NAME, candidate.version, { registry: checked.registryUsed })
    } catch (error) {
      throw new UpdateOperationError({ code: 'install-failed', message: cleanMessage(error), outcomeCode: 'outcome-unknown' })
    }
    const application = updated.result.application
    if (application === 'applied' || application === 'restart-required') {
      const installed = updated.result.version ?? candidate.version
      return {
        value: { installed, restartRequired: application === 'restart-required', removedFirst: application === 'applied' },
        outcome: {
          code: application === 'restart-required' ? 'restart-required' : 'updated',
          from: updated.from,
          to: installed,
        },
      }
    }
    if (application === 'overridden') {
      throw new UpdateOperationError({
        code: 'install-failed',
        message: `${candidate.version} was installed but another profile layer overrides it. Automatic retry for this target was stopped.`,
        outcomeCode: 'overridden',
      })
    }
    const uncertainChange = updated.restore === undefined && updated.result.changed === true
    let reactivated: UpdateChangeResult | undefined
    if (uncertainChange && typeof manager.setBundleEnabled === 'function') {
      try {
        reactivated = await manager.setBundleEnabled(UPDATE_PACKAGE_NAME, true)
      } catch {
        // The original failure remains the reported outcome when reactivation is unavailable.
      }
    }
    // A changed removal can stop before restore (for example, bundle-in-use). Deselecting the
    // bundle is what disabled it, so selecting the still-installed previous bundle is its rollback.
    let rollback: UpdateRollback | undefined
    let restoredVersion: string | undefined
    if (uncertainChange) {
      rollback = restored(reactivated) ? 'restored' : 'failed'
      restoredVersion = rollback === 'restored' ? updated.from : undefined
    } else if (updated.restore !== undefined) {
      // Without a change or a restore attempt the installed copy is intact, so no rollback applies.
      rollback = restored(updated.restore) ? 'restored' : 'failed'
      restoredVersion = rollback === 'restored' ? updated.restore.version ?? updated.from : undefined
    }
    const failureMessage = uncertainChange && rollback !== 'restored'
      ? `${resultMessage(updated.result)} The profile may be partially removed or replaced; inspect Plugins and restore the previous version manually.`
      : resultMessage(updated.result)
    throw new UpdateOperationError({
      code: 'install-failed',
      message: failureMessage,
      ...(rollback === undefined ? {} : { rollback }),
      ...(restoredVersion === undefined ? {} : { restoredVersion }),
      outcomeCode: rollback === 'failed' ? 'rollback-failed' : 'install-failed',
    })
  }
}
