/**
 * Code Mode 预设行：本包自己的“原生工具 + 程序传输”呈现方式。行在 `dispatch`、
 * `direct` 与 `reverse` 预设中挂载；它注册的工具、执行器与提示词段都属于该预设的会话。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import { createUserMessage, HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'

import { PLUGIN_MESSAGE_SOURCE_KIND } from '../host/common/llm-compat.ts'
import { derivesFromTool, executionHostOf, withToolEnvironment } from '../host/common/tool-environment-compat.ts'
import { isToolNameVisible, isToolVisible, removeToolVisibility, setToolVisibility, toolVisibilityOf } from '../host/runtime/advisor/tool-visibility.ts'
import { candidatePackageRoots } from '../host/runtime/presets/preset-sync.ts'
import { createDiscoveryDefinitions } from '../host/runtime/codemode/discovery.ts'
import {
  createCodemodeExecutor,
  createCodemodeRootRegistry,
  sectionOrderOf,
  type CodemodeRootRegistry,
} from '../host/runtime/codemode/executor.ts'
import { createRetention } from '../host/runtime/codemode/retention.ts'
import { LiveShareTurnState } from '../host/runtime/codemode/live-share.ts'
import {
  buildCodemodeSectionText,
  createRules,
  liveShareTransportAlias,
  summarizeHidden,
  type CodemodeConfig,
  type CodemodeView,
} from '../host/runtime/codemode/rules.ts'
import { findScopeKey, resolveCatalogView, resolveNameView } from '../host/runtime/codemode/scope.ts'
import {
  CodemodeArgsError,
  CodeResetFailedError,
  createTransportDefinition,
  currentCatalogSnapshot,
  isImageAttachmentRefLike,
  omitSandboxParameters,
  PtcImageLike,
  SandboxEscalationError,
  type CallToolOutcome,
  type CallToolRequest,
  type CatalogEntry,
  type CodemodeHost,
  type DispatchLogShape,
  type EscalationTargetMode,
  type PtcRuntimeLike,
  type RunAuthority,
  type SandboxEscalationInput,
} from '../host/runtime/codemode/transport.ts'

export const name = 'codemode'

export const inject = ['tools', 'systemPrompt']

const DEBUG_RING = 50

export interface HostPtcRuntimeClasses {
  readonly hostMatched: boolean
  readonly PtcImage?: new (path: string, attachment: unknown) => unknown
  readonly PtcInspectableValue?: new (value: object, text: string) => unknown
}

const CORDIS_ORIGINAL_DESCRIPTION = 'cordis.original'
const PTC_RUNTIME_PACKAGE = '@deepseek-ai/dsh-ptc-runtime'
const LEGACY_NATIVE_EXECUTOR_PACKAGE = '@deepseek-ai/dsh-tool-executor-native'
const TOOLS_PIPELINE_PACKAGE = '@deepseek-ai/dsh-tools/pipeline'

type LegacyNativeToolExecutorCtor = new (ctx: unknown) => unknown

interface ToolExecutionPipelineLike {
  prepare?(input: unknown): Promise<{ kind: string; exec: unknown; result?: unknown }>
  dispatch?(exec: unknown): Promise<{ kind: string; result: unknown }>
  complete?(exec: unknown, outcome: unknown): Promise<ToolResultLike & {
    readonly additionalContexts?: readonly unknown[]
    readonly concludesTurn?: boolean
  }>
}

interface ToolsPipelineModuleLike {
  readonly ToolExecutionPipeline: new (
    ctx: unknown,
    source: {
      get(name: string, scope: unknown, toolStep: unknown): unknown
    },
  ) => ToolExecutionPipelineLike
  readonly executeToolBatch: (input: unknown, pipeline: unknown) => Promise<ToolBatchResultLike>
}

let cachedToolsPipelinePromise: Promise<ToolsPipelineModuleLike | undefined> | undefined

function resolvePackageModuleUrl(rootDir: string, specifier: string): string | undefined {
  let req: NodeRequire
  try {
    req = createRequire(join(rootDir, 'package.json'))
  } catch {
    return undefined
  }
  let entryPath: string | undefined
  try {
    entryPath = req.resolve(specifier)
  } catch {
    const parts = specifier.split('/')
    const pkgName = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
    const subpath = specifier.slice(pkgName.length)
    const exportKey = subpath === '' ? '.' : `.${subpath}`
    try {
      const manifestPath = req.resolve(`${pkgName}/package.json`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        main?: unknown
        exports?: Record<string, unknown>
      }
      const target = manifest.exports?.[exportKey]
      const rel = typeof target === 'string'
        ? target
        : typeof target === 'object' && target !== null
          ? (target as Record<string, unknown>)['import'] ?? (target as Record<string, unknown>)['default']
          : exportKey === '.' ? manifest.main : undefined
      if (typeof rel === 'string' && rel.length > 0) {
        const candidate = resolve(dirname(manifestPath), rel)
        if (existsSync(candidate)) entryPath = candidate
      }
    } catch {
      return undefined
    }
  }
  if (entryPath === undefined) return undefined
  try {
    return pathToFileURL(realpathSync(entryPath)).href
  } catch {
    return pathToFileURL(entryPath).href
  }
}

function loadLegacyNativeToolExecutor(ctx: unknown): LegacyNativeToolExecutorCtor | undefined {
  const roots = new Set<string>()
  contextBaseDirs(ctx, roots)
  for (const dir of candidatePackageRoots()) roots.add(dir)
  const tryRequire = (req: NodeRequire): LegacyNativeToolExecutorCtor | undefined => {
    try {
      const mod = req(LEGACY_NATIVE_EXECUTOR_PACKAGE) as { NativeToolExecutor?: unknown }
      return typeof mod?.NativeToolExecutor === 'function'
        ? mod.NativeToolExecutor as LegacyNativeToolExecutorCtor
        : undefined
    } catch {
      return undefined
    }
  }
  for (const rootDir of roots) {
    try {
      const found = tryRequire(createRequire(join(rootDir, 'package.json')))
      if (found !== undefined) return found
    } catch {
    }
  }
  try {
    return tryRequire(createRequire(import.meta.url))
  } catch {
    return undefined
  }
}

let cachedToolsPipelineSync: ToolsPipelineModuleLike | undefined

function loadToolsPipelineSync(ctx: unknown): ToolsPipelineModuleLike | undefined {
  if (cachedToolsPipelineSync !== undefined) return cachedToolsPipelineSync
  const roots = new Set<string>()
  contextBaseDirs(ctx, roots)
  for (const dir of candidatePackageRoots()) roots.add(dir)
  const tryRequire = (req: NodeRequire): ToolsPipelineModuleLike | undefined => {
    try {
      const mod = req(TOOLS_PIPELINE_PACKAGE) as Record<string, unknown>
      if (typeof mod?.['ToolExecutionPipeline'] === 'function' && typeof mod?.['executeToolBatch'] === 'function') {
        return {
          ToolExecutionPipeline: mod['ToolExecutionPipeline'] as ToolsPipelineModuleLike['ToolExecutionPipeline'],
          executeToolBatch: mod['executeToolBatch'] as ToolsPipelineModuleLike['executeToolBatch'],
        }
      }
    } catch {
      // Falls back to async import() when synchronous require(esm) is unavailable or module uses TLA.
    }
    return undefined
  }
  for (const rootDir of roots) {
    try {
      const found = tryRequire(createRequire(join(rootDir, 'package.json')))
      if (found !== undefined) {
        cachedToolsPipelineSync = found
        return found
      }
    } catch {
    }
  }
  try {
    const found = tryRequire(createRequire(import.meta.url))
    if (found !== undefined) {
      cachedToolsPipelineSync = found
      return found
    }
  } catch {
  }
  return undefined
}

async function loadToolsPipeline(ctx: unknown): Promise<ToolsPipelineModuleLike | undefined> {
  if (cachedToolsPipelineSync !== undefined) return cachedToolsPipelineSync
  if (cachedToolsPipelinePromise !== undefined) return cachedToolsPipelinePromise
  cachedToolsPipelinePromise = (async (): Promise<ToolsPipelineModuleLike | undefined> => {
    const roots = new Set<string>()
    contextBaseDirs(ctx, roots)
    for (const dir of candidatePackageRoots()) roots.add(dir)
    const seen = new Set<string>()
    const tryImport = async (specifier: string): Promise<ToolsPipelineModuleLike | undefined> => {
      if (seen.has(specifier)) return undefined
      seen.add(specifier)
      try {
        const mod = (await import(specifier)) as Record<string, unknown>
        if (typeof mod['ToolExecutionPipeline'] === 'function' && typeof mod['executeToolBatch'] === 'function') {
          return {
            ToolExecutionPipeline: mod['ToolExecutionPipeline'] as ToolsPipelineModuleLike['ToolExecutionPipeline'],
            executeToolBatch: mod['executeToolBatch'] as ToolsPipelineModuleLike['executeToolBatch'],
          }
        }
      } catch {
      }
      return undefined
    }
    for (const rootDir of roots) {
      const url = resolvePackageModuleUrl(rootDir, TOOLS_PIPELINE_PACKAGE)
      if (url === undefined) continue
      const loaded = await tryImport(url)
      if (loaded !== undefined) return loaded
    }
    return tryImport(TOOLS_PIPELINE_PACKAGE)
  })()
  const resolved = await cachedToolsPipelinePromise
  if (resolved === undefined) cachedToolsPipelinePromise = undefined
  return resolved
}

const resolvedPtcClassesByProto = new WeakMap<object, HostPtcRuntimeClasses>()
const pendingPtcClassesByProto = new WeakMap<object, Promise<HostPtcRuntimeClasses>>()

function unwrapRuntimeInstance(runtime: unknown): object | undefined {
  if (typeof runtime !== 'object' || runtime === null) return undefined
  let current: object = runtime
  for (let depth = 0; depth < 8; depth += 1) {
    let next: unknown
    for (const sym of Object.getOwnPropertySymbols(current)) {
      if (sym.description === CORDIS_ORIGINAL_DESCRIPTION) {
        next = (current as Record<symbol, unknown>)[sym]
        break
      }
    }
    if (typeof next !== 'object' || next === null || next === current) break
    current = next
  }
  return current
}

function isRealPtcRuntimeInstance(runtime: object | undefined): boolean {
  if (runtime === undefined) return false
  let proto: unknown = Object.getPrototypeOf(runtime)
  for (let depth = 0; depth < 12 && typeof proto === 'object' && proto !== null && proto !== Object.prototype; depth += 1) {
    const ctor = (proto as { constructor?: unknown }).constructor
    if (typeof ctor === 'function' && ctor.name === 'PtcRuntime') return true
    proto = Object.getPrototypeOf(proto)
  }
  return false
}

function safeReadProp(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined
  const record = target as Record<string, unknown>
  if (typeof record['get'] === 'function' && key !== 'root' && key !== 'ctx') {
    try {
      const viaGet = (record['get'] as (name: string) => unknown).call(target, key)
      if (viaGet !== undefined) return viaGet
    } catch {
    }
  }
  try {
    return record[key]
  } catch {
    return undefined
  }
}

function contextBaseDirs(source: unknown, roots: Set<string>): void {
  if (typeof source !== 'object' || source === null) return
  const addDir = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length > 0) roots.add(value.trim())
  }
  addDir(safeReadProp(source, 'baseDir'))
  const root = safeReadProp(source, 'root')
  if (typeof root === 'object' && root !== null && root !== source) {
    addDir(safeReadProp(root, 'baseDir'))
    const rootLoader = safeReadProp(root, 'loader')
    if (typeof rootLoader === 'object' && rootLoader !== null) {
      addDir(safeReadProp(rootLoader, 'baseDir'))
    }
  }
  const loader = safeReadProp(source, 'loader')
  if (typeof loader === 'object' && loader !== null) {
    addDir(safeReadProp(loader, 'baseDir'))
  }
}

function resolvePtcRuntimeModuleUrl(rootDir: string): string | undefined {
  let req: NodeRequire
  try {
    req = createRequire(join(rootDir, 'package.json'))
  } catch {
    return undefined
  }
  let entryPath: string | undefined
  try {
    entryPath = req.resolve(PTC_RUNTIME_PACKAGE)
  } catch {
    try {
      const manifestPath = req.resolve(`${PTC_RUNTIME_PACKAGE}/package.json`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        main?: unknown
        exports?: Record<string, unknown>
      }
      const dot = manifest.exports?.['.']
      const rel = typeof dot === 'string'
        ? dot
        : typeof dot === 'object' && dot !== null
          ? (dot as Record<string, unknown>)['import'] ?? (dot as Record<string, unknown>)['default']
          : manifest.main
      if (typeof rel === 'string' && rel.length > 0) {
        const candidate = resolve(dirname(manifestPath), rel)
        if (existsSync(candidate)) entryPath = candidate
      }
    } catch {
      return undefined
    }
  }
  if (entryPath === undefined) return undefined
  try {
    return pathToFileURL(realpathSync(entryPath)).href
  } catch {
    return pathToFileURL(entryPath).href
  }
}

function extractPtcClasses(mod: Record<string, unknown>, hostMatched: boolean): HostPtcRuntimeClasses {
  return {
    hostMatched,
    ...(typeof mod['PtcImage'] === 'function'
      ? { PtcImage: mod['PtcImage'] as HostPtcRuntimeClasses['PtcImage'] }
      : {}),
    ...(typeof mod['PtcInspectableValue'] === 'function'
      ? { PtcInspectableValue: mod['PtcInspectableValue'] as HostPtcRuntimeClasses['PtcInspectableValue'] }
      : {}),
  }
}

/**
 * Resolve the host's own `PtcImage` / `PtcInspectableValue` classes. `ptc-runtime-node`
 * validates values with `instanceof`; a symlinked or duplicated copy fails that check,
 * so candidates must be real host-same-origin classes.
 */
export async function resolveHostPtcRuntimeClasses(
  runtime: unknown,
  ctx?: unknown,
  extraRoots?: readonly string[],
): Promise<HostPtcRuntimeClasses> {
  const rawRuntime = unwrapRuntimeInstance(runtime)
  const isReal = isRealPtcRuntimeInstance(rawRuntime)

  if (isReal && rawRuntime !== undefined) {
    const roots = new Set<string>()
    if (extraRoots !== undefined) {
      for (const dir of extraRoots) {
        if (typeof dir === 'string' && dir.trim().length > 0) roots.add(dir.trim())
      }
    }
    contextBaseDirs(ctx, roots)
    contextBaseDirs(safeReadProp(rawRuntime, 'ctx'), roots)
    for (const dir of candidatePackageRoots()) roots.add(dir)

    const seenUrls = new Set<string>()
    const tryModule = async (specifier: string): Promise<HostPtcRuntimeClasses | undefined> => {
      if (seenUrls.has(specifier)) return undefined
      seenUrls.add(specifier)
      try {
        const mod = (await import(specifier)) as Record<string, unknown>
        const HostPtcRuntime = mod['PtcRuntime']
        if (typeof HostPtcRuntime === 'function' && rawRuntime instanceof (HostPtcRuntime as new (...args: never[]) => unknown)) {
          return extractPtcClasses(mod, true)
        }
      } catch {
      }
      return undefined
    }

    for (const rootDir of roots) {
      const url = resolvePtcRuntimeModuleUrl(rootDir)
      if (url === undefined) continue
      const matched = await tryModule(url)
      if (matched !== undefined) return matched
    }
    const fallbackMatched = await tryModule(PTC_RUNTIME_PACKAGE)
    if (fallbackMatched !== undefined) return fallbackMatched
    return { hostMatched: false }
  }

  try {
    const mod = (await import(PTC_RUNTIME_PACKAGE)) as Record<string, unknown>
    return extractPtcClasses(mod, false)
  } catch {
    return { hostMatched: false }
  }
}

function runtimeCacheKey(runtime: unknown): object | undefined {
  const raw = unwrapRuntimeInstance(runtime)
  if (raw === undefined) return undefined
  const proto: unknown = Object.getPrototypeOf(raw)
  return typeof proto === 'object' && proto !== null && proto !== Object.prototype ? proto : raw
}

function getCachedPtcClasses(runtime: unknown): HostPtcRuntimeClasses | undefined {
  const key = runtimeCacheKey(runtime)
  return key === undefined ? undefined : resolvedPtcClassesByProto.get(key)
}

function loadPtcRuntimeClassesFor(runtime: unknown, ctx?: unknown): Promise<HostPtcRuntimeClasses> {
  const key = runtimeCacheKey(runtime)
  if (key === undefined) return Promise.resolve({ hostMatched: false })
  const existing = resolvedPtcClassesByProto.get(key)
  if (existing !== undefined) return Promise.resolve(existing)
  let pending = pendingPtcClassesByProto.get(key)
  if (pending === undefined) {
    pending = resolveHostPtcRuntimeClasses(runtime, ctx).then((resolved) => {
      resolvedPtcClassesByProto.set(key, resolved)
      pendingPtcClassesByProto.delete(key)
      return resolved
    }, () => {
      const empty: HostPtcRuntimeClasses = { hostMatched: false }
      resolvedPtcClassesByProto.set(key, empty)
      pendingPtcClassesByProto.delete(key)
      return empty
    })
    pendingPtcClassesByProto.set(key, pending)
  }
  return pending
}

interface ToolsServiceLike {
  register(definition: unknown): () => void
  setRoot?(registry: unknown): () => void
  setHosts?(registry: unknown): () => void
  setEnvironments?(registry: unknown): () => void
  setExecutor?(executor: unknown): () => void
  execute(input: unknown): Promise<ToolBatchResultLike>
  get(name: string, scope?: object): unknown
  definitions?(scope?: unknown, toolSet?: unknown): readonly unknown[]
  checkGuards?(exec: unknown): unknown
}

interface ToolBatchResultLike {
  readonly results: readonly { readonly callId: string; readonly result: ToolResultLike }[]
  readonly additionalContexts?: readonly unknown[]
  readonly concluded?: boolean
}

const WIDER_SANDBOX_MODES: Record<string, readonly EscalationTargetMode[]> = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
}

interface ApprovalServiceLike {
  request(req: {
    agent: unknown
    toolName: string
    callId: string
    reason: string
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    signal?: AbortSignal
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}

interface EscalationHostInfo {
  readonly name: string
  readonly directory: string
}

/** Local mirror of `@deepseek-ai/dsh-sandbox` `escalationDisplayReason` for remote `host` prompts. */
function remoteEscalationDisplayReason(
  mode: string,
  justification: string,
  host: EscalationHostInfo,
): { readonly en: string; readonly [locale: string]: string } {
  return {
    en: `Allow this operation on ${host.name} in ${host.directory} with ${mode} permissions: ${justification}`,
    zh: `允许本次操作在 ${host.name} 的 ${host.directory} 中使用 ${mode} 权限：${justification}`,
    ja: `${mode} 権限で ${host.name} の ${host.directory} におけるこの操作を許可します：${justification}`,
    es: `Permitir esta operación en ${host.name} dentro de ${host.directory} con permisos ${mode}: ${justification}`,
    fr: `Autoriser cette opération sur ${host.name} dans ${host.directory} avec les permissions ${mode} : ${justification}`,
    de: `Diesen Vorgang auf ${host.name} in ${host.directory} mit ${mode}-Berechtigungen zulassen: ${justification}`,
    ru: `Разрешить эту операцию на ${host.name} в ${host.directory} с правами ${mode}: ${justification}`,
    pt: `Permitir esta operação em ${host.name} dentro de ${host.directory} com permissões ${mode}: ${justification}`,
  }
}

function escalationHostUnavailableError(hostId: unknown): HarnessError {
  const error = new HarnessError(`host "${String(hostId)}" is unavailable: no execution host registry is loaded`, 'HOST_UNAVAILABLE')
  error.name = 'HostUnavailableError'
  return Object.assign(error, { host: hostId })
}

async function resolveEscalationHostTarget(
  serviceOf: (name: string) => unknown,
  targetRaw: unknown,
  signal: AbortSignal,
): Promise<EscalationHostInfo> {
  const target = typeof targetRaw === 'object' && targetRaw !== null
    ? targetRaw as { readonly id?: unknown; readonly cwd?: unknown }
    : {}
  const targetId = target.id
  const execHosts = serviceOf('execHosts') as {
    handle?: (id: unknown) => unknown
    capabilities?: (handle: unknown, options: { signal: AbortSignal }) => Promise<{ readonly cwd?: unknown }>
    get?: (handle: unknown) => { readonly displayName?: unknown } | undefined
  } | undefined
  if (execHosts === undefined || typeof execHosts.handle !== 'function' || typeof execHosts.get !== 'function') {
    throw escalationHostUnavailableError(targetId)
  }
  const handle = execHosts.handle(targetId)
  let directory = target.cwd
  if (directory === undefined && typeof execHosts.capabilities === 'function') {
    directory = (await execHosts.capabilities(handle, { signal }))?.cwd
  }
  const displayName = execHosts.get(handle)?.displayName
  return {
    name: typeof displayName === 'string' ? displayName : String(targetId ?? ''),
    directory: typeof directory === 'string' ? directory : String(directory ?? ''),
  }
}

interface ToolResultLike {
  readonly isError: boolean
  readonly error?: {
    readonly message?: string
    readonly info?: { readonly name?: unknown; readonly code?: unknown; readonly reason?: unknown }
  }
  readonly value?: unknown
  readonly content?: readonly unknown[]
  readonly meta?: unknown
}

/** 装配本行；日志失败不得让一轮对话失败。 */
export function apply(ctx: unknown, config: CodemodeConfig = {}): void {
  const context = ctx as {
    tools: ToolsServiceLike
    get?: (name: string) => unknown
    logger?: { info?: (message: string) => void; warn?: (message: string) => void; debug?: (message: string) => void }
    on?: (event: string, listener: (...args: never[]) => unknown, options?: unknown) => unknown
    effect?: (callback: () => unknown, label?: string) => void
    waterfall?: (receiver: unknown, event: string, ...args: unknown[]) => unknown
  }
  const log = (level: 'info' | 'warn' | 'debug', message: string): void => {
    try {
      context.logger?.[level]?.(message)
    } catch {
    }
  }
  const tools = context.tools
  const runtimeOf = (): PtcRuntimeLike | undefined => {
    try {
      return context.get?.('ptcRuntime') as PtcRuntimeLike | undefined
    } catch {
      return undefined
    }
  }

  const serviceOf = (name: string): unknown => {
    try {
      return context.get?.(name)
    } catch {
      return undefined
    }
  }

  /**
   * Run authority: directory and file policy come from host services and are only forwarded
   * here. `sandboxPolicy` is the session standing policy (cancellation checks compare against
   * it); when the host supports execution-scoped mode overrides and a parent token is present,
   * `effectiveSandboxPolicy` also includes the enclosing execution's registered mode.
   */
  const runAuthority = async (agent: unknown, signal: AbortSignal, parentToken?: unknown): Promise<RunAuthority | undefined> => {
    const authority: {
      cwd?: string
      sandboxPolicy?: unknown
      effectiveSandboxPolicy?: unknown
      supportsExecutionModeScope?: boolean
    } = {}
    const session = typeof agent === 'object' && agent !== null
      ? (agent as { session?: unknown }).session
      : undefined
    const policy = serviceOf('sandboxPolicy') as {
      resolve?: (request?: { session?: unknown; parent?: unknown }) => unknown
      registerExecutionMode?: unknown
    } | undefined
    if (typeof policy?.resolve === 'function') {
      try {
        const resolved = policy.resolve(session === undefined ? {} : { session })
        if (resolved !== undefined) authority.sandboxPolicy = resolved
      } catch {
        // A resolution failure must not fail code_run; the runtime falls back to its own policy.
        // No directory: use the policy's working root as the starting point.
      }
      const canScope = typeof policy.registerExecutionMode === 'function' && await canPassParentToSubcallsAsync()
      if (canScope) {
        authority.supportsExecutionModeScope = true
        if (parentToken !== undefined) {
          try {
            const request: { session?: unknown; parent?: unknown } = { parent: parentToken }
            if (session !== undefined) request.session = session
            const effective = policy.resolve(request)
            if (effective !== undefined) authority.effectiveSandboxPolicy = effective
          } catch {
            // Parent-grant lookup is optional; transport falls back to sandboxPolicy.
          }
        }
      }
    }
    const directories = serviceOf('workingDirectory') as
      | { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> }
      | undefined
    if (agent !== undefined && typeof directories?.ensure === 'function') {
      try {
        authority.cwd = await directories.ensure(agent, signal)
      } catch {
      }
    }
    return authority
  }

  const rules = createRules(config)
  const liveShareTurns = new LiveShareTurnState()
  let liveShareAlias: { readonly name: string; readonly definition: object; readonly dispose: () => void } | undefined
  const initialRuntime = runtimeOf()
  if (initialRuntime !== undefined) void loadPtcRuntimeClassesFor(initialRuntime, ctx)
  const retention = createRetention(runtimeOf, {
    retainedIdleTimeoutMs: rules.options.retainedIdleTimeoutMs,
    onIdleRelease: (owner: object) => {
      // Idle release bypasses runtime.reportStateLoss (protected); emit the same event so both this plugin's
      // retainedStates reminder and host PTC consumers observe that variables for this owner were discarded.
      const rt = runtimeOf()
      const rawRt = unwrapRuntimeInstance(rt) ?? (typeof rt === 'object' && rt !== null ? rt : undefined)
      const st = ensureRetainedState(owner, false)
      if (rawRt !== undefined) st.runtimes.add(rawRt)
      st.pending = true
      st.notifiedByEvent = true
      const emit = (context as { readonly emit?: (event: string, data: unknown) => void }).emit
      if (typeof emit === 'function' && rt !== undefined) {
        try { emit.call(context, 'ptc-runtime/state-lost', { runtime: rawRt ?? rt, owner }) } catch { /* host listener failures cannot undo release */ }
      }
    },
  })
  interface RetainedState {
    readonly runtimes: WeakSet<object>
    pending: boolean
    proposed?: string
    notifiedByEvent: boolean
  }
  const retainedStates = new WeakMap<object, RetainedState>()
  const proposedOwnersByMessageId = new Map<string, object>()
  const ensureRetainedState = (owner: object, initiallyPending: boolean): RetainedState => {
    let state = retainedStates.get(owner)
    if (state === undefined) {
      state = { runtimes: new WeakSet(), pending: initiallyPending, notifiedByEvent: false }
      retainedStates.set(owner, state)
    }
    return state
  }
  const trackOwnerRuntime = (agent: unknown, owner: object): void => {
    const rt = unwrapRuntimeInstance(runtimeOf())
    if (rt !== undefined) ensureRetainedState(owner, false).runtimes.add(rt)
    if (typeof agent === 'object' && agent !== null && agent !== owner && rt !== undefined) {
      ensureRetainedState(agent, false).runtimes.add(rt)
    }
  }
  const buildStateResetMessage = (agent: unknown): { readonly id?: string } => {
    const isSeeded = typeof agent === 'object' && agent !== null
      && (agent as { readonly session?: { readonly header?: { readonly isSeeded?: unknown } } }).session?.header?.isSeeded === true
    const text = `This session has a fresh persistent PTC environment for \`${rules.options.runToolName}\`. Recreate variables and object handles before using them. Check files and completed external actions before repeating work.`
      + (isSeeded ? ' The parent session has its own environment.' : '')
    return createUserMessage({
      content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
      source: { kind: PLUGIN_MESSAGE_SOURCE_KIND },
    }) as { readonly id?: string }
  }
  if (typeof context.effect === 'function') {
    context.effect(() => () => { void retention.dispose() }, 'codemode retained environments')
  }

  if (typeof context.on === 'function') {
    try {
      const offSession = context.on('session/event', ((session: unknown, event: unknown) => {
        retention.cancelOnModeChange(session, event)
        if (typeof event === 'object' && event !== null && (event as { readonly type?: unknown }).type === 'user/message') {
          const data = (event as { readonly data?: { readonly id?: unknown; readonly message?: { readonly id?: unknown } } }).data
          const msgId = typeof data?.id === 'string' ? data.id : data?.message?.id
          if (typeof msgId === 'string') {
            const proposedOwner = proposedOwnersByMessageId.get(msgId)
            if (proposedOwner !== undefined) {
              proposedOwnersByMessageId.delete(msgId)
              const st = retainedStates.get(proposedOwner)
              if (st !== undefined && st.proposed === msgId) {
                st.pending = false
                delete st.proposed
              }
            }
          }
        }
      }) as never, { global: true })
      const offStateLost = context.on('ptc-runtime/state-lost', ((loss: { readonly runtime?: unknown; readonly owner?: unknown }) => {
        if (typeof loss?.owner !== 'object' || loss.owner === null) return
        const st = retainedStates.get(loss.owner)
        if (st === undefined) return
        const rawRt = unwrapRuntimeInstance(loss.runtime)
        if (rawRt !== undefined && st.runtimes.has(rawRt)) {
          st.pending = true
          st.notifiedByEvent = true
        }
      }) as never, { global: true })
      if (typeof context.effect === 'function') {
        context.effect(() => () => {
          if (typeof offSession === 'function') (offSession as () => void)()
          if (typeof offStateLost === 'function') (offStateLost as () => void)()
        }, 'codemode session and state-lost listeners')
      }
    } catch (error: unknown) {
      log('warn', '[codemode] could not subscribe to session/event; an in-flight code_run keeps running after the session sandbox mode changes: '
        + messageOf(error))
    }
  }

  /**
   * Hand one sub-call replay record to the `tools/ptc-dispatch-log` waterfall. Listener
   * failures are swallowed: they shape only the log copy, never the program's result.
   */
  const shapeDispatchLog = async (dispatch: DispatchLogShape): Promise<readonly unknown[]> => {
    const waterfall = context.waterfall
    if (typeof waterfall !== 'function') return dispatch.content
    try {
      const shaped = await waterfall.call(
        context,
        tools,
        'tools/ptc-dispatch-log',
        dispatch,
        () => Promise.resolve(dispatch.content),
      )
      return Array.isArray(shaped) ? shaped : dispatch.content
    } catch (error: unknown) {
      log('warn', 'tools: ptc-dispatch-log listener failed for ' + dispatch.name + ': '
        + messageOf(error) + '; logging the original settled content')
      return dispatch.content
    }
  }

  const scopeKey = findScopeKey(ctx)
  if (rules.options.nativeScope && scopeKey === undefined) {
    log('warn', '[codemode] no registry scope tag on this context: masking falls back to name rules only ('
      + rules.options.hiddenPrefixes.join(', ') + '). Mount this row inside an agent preset to hide every tool the preset does not own.')
  }

  let catalog: CatalogEntry[] = []
  const debugRing: unknown[] = []
  let firstDescribeLogged = false
  let rootRegistry: CodemodeRootRegistry | undefined
  let rootPipelineInstance: ToolExecutionPipelineLike | undefined
  let rootPipelineModule: ToolsPipelineModuleLike | undefined

  // Inheritance and schema omission are only truthful when nested dispatches actually carry
  // `parent.token`; `executeToolBatch` and bare `tools.execute` fallbacks do not forward it.
  function hasParentTokenPipeline(): boolean {
    if (rootRegistry === undefined || typeof context.waterfall !== 'function' || typeof tools.checkGuards !== 'function') {
      return false
    }
    if (rootPipelineInstance !== undefined) return pipelineHasStageMethods(rootPipelineInstance)
    return rootPipelineModule !== undefined && pipelineHasStageMethods(rootPipelineModule.ToolExecutionPipeline.prototype)
  }

  async function canPassParentToSubcallsAsync(): Promise<boolean> {
    if (rootRegistry === undefined || typeof context.waterfall !== 'function' || typeof tools.checkGuards !== 'function') {
      return false
    }
    const mod = rootPipelineModule ?? await loadToolsPipeline(ctx)
    if (mod === undefined) return false
    if (rootPipelineModule === undefined) rootPipelineModule = mod
    return pipelineHasStageMethods(mod.ToolExecutionPipeline.prototype)
  }

  function hasScopedSandboxService(): boolean {
    try {
      const policy = serviceOf('sandboxPolicy') as { registerExecutionMode?: unknown } | undefined
      return typeof policy?.registerExecutionMode === 'function'
    } catch {
      return false
    }
  }

  function projectCatalogEntry(entry: CatalogEntry): CatalogEntry {
    if (runtimeOf()?.sandboxMode !== undefined && hasScopedSandboxService() && hasParentTokenPipeline()) {
      const parameters = omitSandboxParameters(entry.parameters)
      return parameters === entry.parameters ? entry : { ...entry, parameters }
    }
    return entry
  }

  const resolveCatalog = (agent?: unknown, stepOrToolSet?: unknown): readonly CatalogEntry[] => {
    if (rootRegistry !== undefined) {
      try {
        const scopeObj = typeof agent === 'object' && agent !== null ? agent : undefined
        const defs = rootRegistry.bindings(scopeObj, stepOrToolSet)
        if (Array.isArray(defs) && defs.length > 0) {
          return defs.map(toCatalogEntry)
            .filter((entry): entry is CatalogEntry => entry !== undefined)
            .filter((entry) => isToolVisible(entry, agent))
            .map(projectCatalogEntry)
        }
      } catch {
      }
    }
    if (agent !== undefined && typeof tools.definitions === 'function') {
      try {
        const defs = tools.definitions(agent, stepOrToolSet)
        if (Array.isArray(defs) && defs.length > 0) {
          return defs.map(toCatalogEntry)
            .filter((entry): entry is CatalogEntry => entry !== undefined)
            .filter((entry) => isToolVisible(entry, agent))
            .map(projectCatalogEntry)
        }
      } catch {
      }
    }
    return catalog.filter((entry) => isToolVisible(entry, agent)).map(projectCatalogEntry)
  }

  const escalateSandbox = async (input: SandboxEscalationInput): Promise<unknown> => {
    const record = typeof input.standingPolicy === 'object' && input.standingPolicy !== null
      ? (input.standingPolicy as Record<string, unknown>)
      : undefined
    const effectiveMode = typeof record?.['mode'] === 'string' ? record['mode'] : undefined
    if (record === undefined || effectiveMode === undefined) {
      throw new CodemodeArgsError('sandbox_permissions and justification are not available for this PTC runtime')
    }
    if (input.requestedMode === effectiveMode) return input.standingPolicy
    if (!(WIDER_SANDBOX_MODES[effectiveMode] ?? []).includes(input.requestedMode)) {
      // A target narrower than the call's effective mode never narrows and never prompts,
      // matching upstream approveEscalation; only unknown baselines are an argument error.
      if ((WIDER_SANDBOX_MODES[input.requestedMode] ?? []).includes(effectiveMode as EscalationTargetMode)) {
        return input.standingPolicy
      }
      throw new SandboxEscalationError(
        `sandbox escalation to "${input.requestedMode}" is not strictly wider than this call's current "${effectiveMode}" mode`,
        'SANDBOX_ESCALATION_INVALID_ARGUMENT',
      )
    }
    const approver = serviceOf('approval') as ApprovalServiceLike | undefined
    if (typeof approver?.request !== 'function') {
      throw new SandboxEscalationError(
        `sandbox escalation to "${input.requestedMode}" requires approval, but no approval service is composed`,
        'SANDBOX_ESCALATION_UNAVAILABLE',
      )
    }
    if (input.agent === undefined) {
      throw new SandboxEscalationError(
        `sandbox escalation to "${input.requestedMode}" requires approval, but the call has no agent to route it through`,
        'SANDBOX_ESCALATION_UNAVAILABLE',
      )
    }
    // Resolve remote host label/directory only now that widening, approver and agent checks
    // all require a real approval prompt (`canRequestApproval` + `needsApproval` upstream).
    const remoteHost = input.host === undefined
      ? undefined
      : await resolveEscalationHostTarget(serviceOf, input.host, input.signal)
    const reason = remoteHost === undefined
      ? `escalate sandbox to ${input.requestedMode}: ${input.justification}`
      : `escalate sandbox to ${input.requestedMode} on ${remoteHost.name} in ${remoteHost.directory}: ${input.justification}`
    const displayReason = remoteHost === undefined
      ? {
          en: `Allow this program to run once with ${input.requestedMode} access: ${input.justification}`,
          zh: `允许本次程序以 ${input.requestedMode} 权限单次运行：${input.justification}`,
        }
      : remoteEscalationDisplayReason(input.requestedMode, input.justification, remoteHost)
    const outcome = await approver.request({
      agent: input.agent,
      toolName: input.toolName,
      callId: input.callId,
      reason,
      displayReason,
      signal: input.signal,
    })
    switch (outcome) {
      case 'allowed-once':
        return { ...record, mode: input.requestedMode }
      case 'rejected':
        throw new SandboxEscalationError(
          `the user rejected escalating this program to "${input.requestedMode}"; it stays denied, so stop and explain instead of working around it`,
          'SANDBOX_ESCALATION_REJECTED',
        )
      case 'cancelled':
        input.signal.throwIfAborted()
        throw new SandboxEscalationError(
          `approval for escalating to "${input.requestedMode}" was cancelled`,
          'SANDBOX_ESCALATION_CANCELLED',
        )
      case 'unavailable':
        throw new SandboxEscalationError(
          `sandbox escalation to "${input.requestedMode}" requires approval, but no approval channel is available`,
          'SANDBOX_ESCALATION_UNAVAILABLE',
        )
      default:
        throw new Error(`unexpected approval outcome: ${String(outcome)}`)
    }
  }

  const host: CodemodeHost = {
    catalog: (agent?: unknown, toolSet?: unknown) => resolveCatalog(agent, toolSet),
    runtime: runtimeOf,
    stateOwner: (agent) => {
      const owner = retention.owner(agent)
      trackOwnerRuntime(agent, owner)
      return owner
    },
    releaseOwner: (owner) => retention.release(owner),
    awaitPredecessors: (agent, signal) => retention.awaitPredecessors(agent, signal),
    runAuthority,
    escalateSandbox,
    registerExecutionMode(token: unknown, mode: string): (() => void) | undefined {
      if (token === undefined || token === null) return undefined
      const policy = serviceOf('sandboxPolicy') as {
        registerExecutionMode?: (token: unknown, mode: string) => unknown
      } | undefined
      if (typeof policy?.registerExecutionMode !== 'function') return undefined
      try {
        const dispose = policy.registerExecutionMode(token, mode)
        return typeof dispose === 'function' ? (dispose as () => void) : () => undefined
      } catch (error: unknown) {
        log('warn', '[codemode] could not register execution-scoped sandbox mode: ' + messageOf(error))
        return undefined
      }
    },
    supportsExecutionModeScope(): boolean {
      return hasScopedSandboxService() && hasParentTokenPipeline()
    },
    createImageContext(content: readonly unknown[]): unknown {
      return createUserMessage({
        content: content as ContentBlock[],
        source: { kind: PLUGIN_MESSAGE_SOURCE_KIND },
      })
    },
    createAudioContext(content: readonly unknown[]): unknown {
      return createUserMessage({
        content: content as ContentBlock[],
        source: { kind: PLUGIN_MESSAGE_SOURCE_KIND },
      })
    },
    programImage(attachment: unknown, fallbackPath?: string): unknown {
      const runtime = runtimeOf()
      if (runtime === undefined || runtime.language === 'python') return undefined
      if (typeof runtime.executionInstructions !== 'string' || !runtime.executionInstructions.includes('inspect')) {
        return undefined
      }
      if (!isImageAttachmentRefLike(attachment)) return undefined
      const makeImage = (readonlyPath: string): unknown => {
        const ptcClasses = getCachedPtcClasses(runtime)
        const HostPtcImage = ptcClasses?.PtcImage
        if (HostPtcImage !== undefined) return new HostPtcImage(readonlyPath, attachment)
        // Real PtcRuntime subclasses must never receive an `PtcImageLike` from another copy:
        // ptc-runtime-node rejects it on `instanceof`, so return undefined and let transport
        // defer the context without losing images.
        if (isRealPtcRuntimeInstance(unwrapRuntimeInstance(runtime))) return undefined
        return new PtcImageLike(readonlyPath, attachment)
      }
      const resolveAccess = (dshLlm as Record<string, unknown>)['resolveImageAttachmentAccess']
      if (typeof resolveAccess === 'function') {
        try {
          const attachments = serviceOf('attachments')
          const fsService = serviceOf('fs') as { processPathFromHostPath?: (hostPath: string) => string | undefined } | undefined
          const mapHostPath = typeof fsService?.processPathFromHostPath === 'function'
            ? (hostPath: string) => fsService.processPathFromHostPath!(hostPath)
            : undefined
          const access = attachments !== undefined && mapHostPath !== undefined
            ? (resolveAccess as (
                attachments: unknown,
                mapHostPath: (hostPath: string) => string | undefined,
                ref: unknown,
              ) => { readonly readonlyPath?: unknown } | undefined)(attachments, mapHostPath, attachment)
            : resolveAccess.length <= 1
              ? (resolveAccess as (ref: unknown) => { readonly readonlyPath?: unknown } | undefined)(attachment)
              : undefined
          if (typeof access?.readonlyPath === 'string' && access.readonlyPath.length > 0) {
            return makeImage(access.readonlyPath)
          }
        } catch {
        }
      }
      if (typeof fallbackPath === 'string' && fallbackPath.length > 0) {
        return makeImage(fallbackPath)
      }
      return undefined
    },
    inspectableValue(value: object, text: string): unknown {
      const HostInspectable = getCachedPtcClasses(runtimeOf())?.PtcInspectableValue
      return HostInspectable !== undefined ? new HostInspectable(value, text) : value
    },
    trackRun: (run) => retention.trackRun(run),
    shapeDispatchLog,
    async callTool(request: CallToolRequest): Promise<CallToolOutcome> {
      const activeRuntime = runtimeOf()
      if (getCachedPtcClasses(activeRuntime) === undefined) {
        await loadPtcRuntimeClassesFor(activeRuntime, ctx)
      }
      const call = {
        type: 'tool-call',
        id: request.callId,
        name: request.name,
        arguments: stringifyArguments(request.args),
      }
      let batch: ToolBatchResultLike
      try {
        const useRootPipeline = rootRegistry !== undefined
          && typeof context.waterfall === 'function'
          && typeof tools.checkGuards === 'function'
        if (useRootPipeline) {
          const mod = rootPipelineModule ?? await loadToolsPipeline(ctx)
          if (mod !== undefined) {
            rootPipelineModule = mod
            if (rootPipelineInstance === undefined) {
              const registry = rootRegistry!
              rootPipelineInstance = new mod.ToolExecutionPipeline(ctx, {
                get: (calledName, scope, toolStep) => registry.binding(
                  calledName,
                  typeof scope === 'object' && scope !== null ? scope : undefined,
                  toolStep,
                ),
              })
            }
            const step = request.toolStep ?? request.toolSet
            const pipeline = rootPipelineInstance
            // Current hosts wrap `{ token, host }`; the previous generation wraps
            // `{ token, environment }`, and older registries take the bare token.
            if (
              request.token !== undefined
              && typeof pipeline.prepare === 'function'
              && typeof pipeline.dispatch === 'function'
              && typeof pipeline.complete === 'function'
            ) {
              const host = request.host ?? request.environment
              const parent = typeof tools.setHosts === 'function'
                ? { token: request.token, ...(host === undefined ? {} : { host }) }
                : typeof tools.setEnvironments === 'function'
                  ? {
                      token: request.token,
                      ...(host === undefined ? {} : { environment: host }),
                    }
                  : request.token
              const prepared = await pipeline.prepare({
                callId: request.callId,
                rootCallId: request.rootCallId ?? request.callId,
                name: request.name,
                arguments: request.args === undefined ? {} : request.args,
                ...request.agent === undefined ? {} : { agent: request.agent },
                ...step === undefined ? {} : { toolStep: step },
                parent,
                signal: request.signal,
              })
              const outcome = prepared.kind === 'dispatch'
                ? await pipeline.dispatch(prepared.exec)
                : { kind: prepared.kind, result: prepared.result }
              const completed = await pipeline.complete(prepared.exec, outcome)
              batch = {
                results: [{ callId: request.callId, result: completed }],
                ...(Array.isArray(completed.additionalContexts) && completed.additionalContexts.length > 0
                  ? { additionalContexts: completed.additionalContexts }
                  : {}),
                ...(completed.concludesTurn === true ? { concluded: true } : {}),
              }
            } else {
              batch = await mod.executeToolBatch({
                calls: [call],
                signal: request.signal,
                ...request.agent === undefined ? {} : { agent: request.agent },
                ...step === undefined ? {} : { toolStep: step },
              }, pipeline)
            }
          } else {
            batch = await tools.execute({
              calls: [call],
              signal: request.signal,
              ...request.agent === undefined ? {} : { agent: request.agent },
              ...request.toolStep !== undefined
                ? { toolStep: request.toolStep }
                : request.toolSet === undefined ? {} : { toolSet: request.toolSet },
            })
          }
        } else {
          batch = await tools.execute({
            calls: [call],
            signal: request.signal,
            ...request.agent === undefined ? {} : { agent: request.agent },
            ...request.toolStep !== undefined
              ? { toolStep: request.toolStep }
              : request.toolSet === undefined ? {} : { toolSet: request.toolSet },
          })
        }
      } catch (error: unknown) {
        return { error: messageOf(error) }
      }
      const result = batch.results?.[0]?.result
      if (result === undefined) return { error: 'sub-call produced no result' }
      const content = result.content ?? []
      const additionalContexts = Array.isArray(batch.additionalContexts) && batch.additionalContexts.length > 0
        ? batch.additionalContexts
        : undefined
      if (result.isError === true) {
        return {
          error: errorTextOf(result),
          content,
          ...errorInfoOf(result),
          ...(additionalContexts === undefined ? {} : { additionalContexts }),
        }
      }
      const meta = result.meta
      return {
        ...result.value !== undefined ? { value: result.value } : { text: textOf(result.content) },
        content,
        ...(meta === undefined ? {} : { meta }),
        ...(additionalContexts === undefined ? {} : { additionalContexts }),
        ...(batch.concluded === true ? { concluded: true } : {}),
      }
    },
  }

  for (const definition of createDiscoveryDefinitions(
    rules,
    () => (currentCatalogSnapshot() ?? catalog).map(projectCatalogEntry),
    () => debugRing,
  )) {
    tools.register(definition)
  }
  const transportDef = createTransportDefinition(host, rules)
  tools.register(transportDef)

  // Cordis waterfall contract: always call and return `next()`, whatever happens inside.
  if (typeof context.on === 'function') {
    try {
      const offPreStep = context.on('agent/pre-step', (async (...args: unknown[]) => {
        const next = args.length > 0 && typeof args[args.length - 1] === 'function'
          ? (args[args.length - 1] as () => Promise<unknown>)
          : undefined
        if (next === undefined) return undefined
        const decision = await next()
        try {
          if (typeof decision !== 'object' || decision === null || (decision as { readonly kind?: unknown }).kind !== 'enter') {
            return decision
          }
          const payload = args[0] as { readonly agent?: unknown; readonly turn?: unknown } | undefined
          const agent = payload?.agent
          if (typeof agent !== 'object' || agent === null) return decision
          liveShareTurns.note(agent, payload?.turn, (decision as { readonly messages?: unknown }).messages)
          await retention.awaitIdleRelease(agent)
          const st = retainedStates.get(agent)
          const firstLiveSeq = (agent as { readonly session?: { readonly firstLiveSeq?: unknown } }).session?.firstLiveSeq
          const pending = st?.pending ?? (typeof firstLiveSeq === 'number' && firstLiveSeq > 0)
          if (!pending || runtimeOf()?.retainsState !== true) return decision
          let visible = false
          try {
            visible = derivesFromTool(tools.get(rules.options.runToolName, agent), transportDef)
          } catch {
            visible = false
          }
          if (!visible) return decision
          const existingMessages = (decision as { readonly messages?: readonly unknown[] }).messages
          if (!Array.isArray(existingMessages)) return decision
          const message = buildStateResetMessage(agent)
          const tracked = ensureRetainedState(agent, true)
          if (typeof message.id === 'string') {
            if (tracked.proposed !== undefined) proposedOwnersByMessageId.delete(tracked.proposed)
            tracked.proposed = message.id
            proposedOwnersByMessageId.set(message.id, agent)
          } else {
            tracked.pending = false
          }
          return { ...(decision as Record<string, unknown>), messages: [...existingMessages, message] }
        } catch {
          return decision
        }
      }) as never)
      // The host snapshots tools and assembles the SDK after claiming input, before pre-step.
      let offClaimed: unknown
      try {
        offClaimed = context.on('agent/inbox/claimed', (payload: unknown) => {
          if (typeof payload !== 'object' || payload === null) return
          const { agent, turn, message } = payload as { agent?: unknown; turn?: unknown; message?: unknown }
          liveShareTurns.note(agent, turn, [message])
        })
      } catch {
        // Older hosts can still classify the turn in pre-step.
      }
      if (typeof context.effect === 'function') {
        context.effect(() => () => {
          if (typeof offPreStep === 'function') (offPreStep as () => void)()
          if (typeof offClaimed === 'function') (offClaimed as () => void)()
        }, 'codemode pre-step and inbox claim listeners')
      }
    } catch {
    }
  }

  const sectionAvailableTools = (): readonly string[] => {
    const candidates = ['read', 'glob', 'grep', 'edit', 'write', 'read_image', 'ask_user_question', 'subagent', 'bash', 'pwsh', 'win_bash']
    // Probe only this fixed standard-tool vocabulary at the global view and the stable preset scope
    // that owns the plugin; shells registered only inside the preset resolve through its scope chain.
    // Re-probe each render so late standard-tool registrations appear, but never enumerate the live
    // catalog: MCP servers come and go per turn and must not rewrite normal-turn tools:sdk.
    const scopes: readonly (object | undefined)[] = scopeKey === undefined ? [undefined] : [undefined, scopeKey]
    return candidates.filter((name) => scopes.some((scope) => {
      try {
        if (rootRegistry !== undefined) return rootRegistry.sourceView.get(name, scope) !== undefined
        if (typeof tools.get === 'function') return tools.get(name, scope) !== undefined
      } catch { return false }
      return false
    }))
  }

  const sectionText = (context?: unknown): string => {
    const runtime = runtimeOf()
    const scope = typeof context === 'object' && context !== null
      ? (context as { readonly scope?: unknown }).scope
      : undefined
    const nativeToolVisible = (name: string): boolean => {
      if (!isToolNameVisible(name, scope)) return false
      try {
        // A root query must read its source view: asking ctx.tools from inside the root
        // is a composition error, while the source already applied scoped restrictions.
        if (rootRegistry !== undefined) return rootRegistry.sourceView.get(name, scope as object | undefined) !== undefined
        if (typeof tools.get === 'function') {
          return tools.get(name, typeof scope === 'object' && scope !== null ? scope : undefined) !== undefined
        }
      } catch {
        return false
      }
      return true
    }
    return buildCodemodeSectionText({
      runToolName: rules.options.runToolName,
      metaTools: rules.options.metaTools,
      language: runtime?.language,
      programFormat: runtime?.programFormat,
      nativeToolsOnly: rules.options.nativeToolsOnly,
      nativeTools: rules.options.nativeTools.filter(nativeToolVisible),
      availableTools: sectionAvailableTools(),
      compactSection: rules.options.compactSection,
      liveShareViewer: liveShareTurns.isViewerDriven(context),
    })
  }

  const resetEnvironment = async (agent: unknown): Promise<void> => {
    const runtime = runtimeOf()
    if (runtime === undefined) {
      throw new Error('codemode: no PTC runtime is mounted (ctx.ptcRuntime); the program transport is unavailable')
    }
    if (!runtime.retainsState) {
      throw new CodeResetFailedError('The PTC runtime does not retain an environment')
    }
    const agentObj = typeof agent === 'object' && agent !== null ? agent : undefined
    const stateBefore = agentObj !== undefined ? retainedStates.get(agentObj) : undefined
    if (stateBefore !== undefined) stateBefore.notifiedByEvent = false
    try {
      await retention.reset(agent, () => {
        // Do not duplicate a reset notice the runtime already queued for the next step.
        if (agentObj !== undefined && retainedStates.get(agentObj)?.notifiedByEvent === true) return
        const inject = agentObj !== undefined
          ? (agentObj as { readonly inject?: (message: unknown) => void }).inject
          : undefined
        if (typeof inject === 'function') {
          inject.call(agentObj, createUserMessage({
            content: [{ type: 'text', text: 'Program environment reset; retained variables cleared. Completed tool effects remain.' }],
            source: { kind: PLUGIN_MESSAGE_SOURCE_KIND },
          }))
        }
      })
    } catch (error: unknown) {
      throw new CodeResetFailedError(
        'Program environment reset failed: ' + messageOf(error) + '. State may not be cleared; retry the host reset before running more code.',
      )
    }
  }

  const recordDescribe = (decision: { readonly visible: readonly string[]; readonly masked: readonly string[] }): void => {
    const hidden = summarizeHidden(decision.masked)
    debugRing.push({ at: new Date().toISOString(), visible: decision.visible, hidden })
    while (debugRing.length > DEBUG_RING) debugRing.shift()
    const namespaces = hidden.namespaces.map((entry) => entry.namespace + '=' + String(entry.count)).join(', ')
    const line = '[codemode] masked ' + String(hidden.total) + ' non-standard tool(s)'
      + (namespaces === '' ? '' : ' (' + namespaces + ')')
      + '; request tools: ' + decision.visible.join(', ')
    if (!firstDescribeLogged) {
      firstDescribeLogged = true
      log('info', line)
    } else {
      log('debug', line)
    }
  }

  if (typeof tools.setRoot === 'function') {
    // Preload ToolExecutionPipeline synchronously before setRoot() so code_run's
    // description never drifts between Call 0 and Call 1 (preserving KV cache & ACP scope identity).
    rootPipelineModule = loadToolsPipelineSync(ctx)
    if (rootPipelineModule === undefined) {
      void loadToolsPipeline(ctx).then((mod) => {
        if (mod !== undefined) rootPipelineModule = mod
      })
    }
    let probingSetRoot = false
    rootRegistry = createCodemodeRootRegistry(rules, {
      view: (names, sourceView) => resolveCatalogView(sourceView, scopeKey, names),
      viewForName: (toolName, sourceView) => resolveNameView(sourceView, scopeKey, toolName),
      onCatalog: (definitions) => {
        catalog = definitions.map(toCatalogEntry).filter((entry): entry is CatalogEntry => entry !== undefined)
      },
      onDescribe: recordDescribe,
      isProbing: () => probingSetRoot,
      reset: resetEnvironment,
    })
    const aliasName = liveShareTransportAlias(rules.options)
    if (aliasName !== undefined) {
      try {
        const aliasRules = createRules({ ...rules.options, runToolName: aliasName })
        const definition = createTransportDefinition(host, aliasRules)
        const dispose = rootRegistry.register(definition)
        setToolVisibility(transportDef, agent => !liveShareTurns.isViewerDriven(agent))
        setToolVisibility(definition, agent => liveShareTurns.isViewerDriven(agent))
        liveShareAlias = { name: aliasName, definition, dispose }
      } catch (error: unknown) {
        log('warn', '[codemode] LiveShare transport alias unavailable: ' + messageOf(error))
      }
    }
    context.effect?.(() => () => {
      liveShareTurns.clear()
      if (liveShareAlias !== undefined) {
        removeToolVisibility(liveShareAlias.definition)
        liveShareAlias.dispose()
        removeToolVisibility(transportDef)
      }
    })
    probingSetRoot = true
    try {
      tools.setRoot(rootRegistry)
    } finally {
      probingSetRoot = false
    }
    const systemPrompt = (context as { systemPrompt?: unknown }).systemPrompt ?? serviceOf('systemPrompt')
    const registerSection = typeof systemPrompt === 'object' && systemPrompt !== null
      ? (systemPrompt as { section?: (def: unknown) => () => void }).section
      : undefined
    if (rules.options.sdkSection && typeof registerSection === 'function') {
      registerSection.call(systemPrompt, {
        name: 'tools:sdk',
        order: sectionOrderOf(ctx),
        interpolate: false,
        text: (assembleCtx?: {
          readonly toolStep?: {
            declares?: (def: unknown) => boolean
            readonly declarations?: readonly unknown[]
          }
          readonly scope?: object
        }) => {
          const step = assembleCtx?.toolStep
          if (step !== undefined) {
            if (Array.isArray(step.declarations)) {
              return step.declarations.some((declared) => derivesFromTool(declared, transportDef)
                || (liveShareAlias !== undefined && derivesFromTool(declared, liveShareAlias.definition)))
                ? sectionText(assembleCtx)
                : ''
            }
            if (typeof step.declares === 'function') {
              return step.declares(transportDef) ? sectionText(assembleCtx) : ''
            }
          }
          try {
            const viewerDriven = liveShareTurns.isViewerDriven(assembleCtx)
            const activeName = viewerDriven && liveShareAlias !== undefined ? liveShareAlias.name : rules.options.runToolName
            const activeDefinition = viewerDriven && liveShareAlias !== undefined ? liveShareAlias.definition : transportDef
            return derivesFromTool(tools.get(activeName, assembleCtx?.scope), activeDefinition)
              ? sectionText(assembleCtx)
              : ''
          } catch {
            return ''
          }
        },
      })
    }
    const scopeNote = scopeKey === undefined ? '' : ', everything outside this preset scope'
    log('info', '[codemode] active (root registry): transport [' + rules.options.runToolName
      + (liveShareAlias === undefined ? '' : ', LiveShare alias ' + liveShareAlias.name) + '], discovery ['
      + rules.options.metaTools.join(', ') + '], hiding [' + rules.options.hiddenPrefixes.join(', ') + ']' + scopeNote)
    return
  }

  if (typeof tools.setExecutor !== 'function') {
    log('warn', '[codemode] this DSH build has neither ctx.tools.setRoot() nor ctx.tools.setExecutor(); '
      + 'Code Mode requires DSH 0.2.2 or later. Switch this session to the built-in ptc preset.')
    return
  }
  const LegacyNativeToolExecutor = loadLegacyNativeToolExecutor(ctx)
  if (LegacyNativeToolExecutor === undefined) {
    log('warn', '[codemode] could not resolve @deepseek-ai/dsh-tool-executor-native for legacy ctx.tools.setExecutor(); '
      + 'switch this session to the built-in ptc preset.')
    return
  }
  const delegate = new LegacyNativeToolExecutor(ctx as never)
  const view = (): CodemodeView => resolveCatalogView(tools, scopeKey, catalog.map((entry) => entry.name))
  const executor = createCodemodeExecutor(ctx, rules, {
    delegate: delegate as never,
    view,
    viewForName: (toolName) => resolveNameView(tools, scopeKey, toolName),
    sectionText,
    onCatalog: (definitions) => {
      catalog = definitions.map(toCatalogEntry).filter((entry): entry is CatalogEntry => entry !== undefined)
    },
    reset: resetEnvironment,
    onDescribe: recordDescribe,
  })
  tools.setExecutor(executor)
  const scopeNote = scopeKey === undefined ? '' : ', everything outside this preset scope'
  log('info', '[codemode] active: transport [' + rules.options.runToolName + '], discovery ['
    + rules.options.metaTools.join(', ') + '], hiding [' + rules.options.hiddenPrefixes.join(', ') + ']' + scopeNote)
}

function pipelineHasStageMethods(pipeline: unknown): boolean {
  if (typeof pipeline !== 'object' || pipeline === null) return false
  const view = pipeline as { readonly prepare?: unknown; readonly dispatch?: unknown; readonly complete?: unknown }
  return typeof view.prepare === 'function' && typeof view.dispatch === 'function' && typeof view.complete === 'function'
}

function toCatalogEntry(definition: unknown): CatalogEntry | undefined {
  if (typeof definition !== 'object' || definition === null) return undefined
  const record = definition as Record<string, unknown>
  const toolName = record['name']
  if (typeof toolName !== 'string' || toolName.length === 0) return undefined
  const description = typeof record['description'] === 'string' ? record['description'] : ''
  const safe = record['isConcurrencySafe']
  const declaredOutput = record['output']
  // `output.schema` is the only authoritative shape for a program-visible tool result;
  // presentation metadata is not sent into the program.
  const output = typeof declaredOutput === 'object' && declaredOutput !== null
    ? (declaredOutput as { readonly schema?: unknown }).schema
    : undefined
  const entry: CatalogEntry = {
    name: toolName,
    description,
    parameters: record['parameters'],
    ...output === undefined ? {} : { output },
    ...typeof safe === 'function' ? { isConcurrencySafe: safe as (args: unknown) => boolean } : {},
  }
  const visibility = toolVisibilityOf(definition)
  if (visibility !== undefined) setToolVisibility(entry, visibility)
  return entry
}

function stringifyArguments(args: unknown): string {
  if (args === undefined) return '{}'
  try {
    return JSON.stringify(args)
  } catch {
    return '{}'
  }
}

function errorTextOf(result: ToolResultLike): string {
  const message = typeof result.error?.message === 'string' ? result.error.message : undefined
  if (message !== undefined && message.length > 0) return message
  const text = textOf(result.content)
  return text.length > 0 ? text : 'tool call failed'
}

/** Read the structured failure identity, or an empty object when any field is missing. */
function errorInfoOf(result: ToolResultLike): {
  errorInfo?: { readonly name: string; readonly code: string; readonly reason?: string }
} {
  const info = result.error?.info
  if (info === undefined || info === null) return {}
  const name = nonEmptyString(info.name)
  const code = nonEmptyString(info.code)
  if (name === undefined || code === undefined) return {}
  const reason = nonEmptyString(info.reason)
  return { errorInfo: { name, code, ...reason === undefined ? {} : { reason } } }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function textOf(content: readonly unknown[] | undefined): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as Record<string, unknown>
    if (record['type'] === 'text' && typeof record['text'] === 'string') parts.push(record['text'])
  }
  return parts.join('\n')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
