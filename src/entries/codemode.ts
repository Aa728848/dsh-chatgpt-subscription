/**
 * Code Mode 预设行 —— 本包自己的「原生工具 + 程序传输」呈现方式。
 *
 * 这一行挂在 `dispatch` 预设里（见 presets/dispatch/agent.cordis.yml 与 src/host/agent-preset.ts），
 * 因此它注册的工具、它选中的 executor、它提供的提示词段都属于**这个预设的会话**，其它预设
 * 完全不受影响。
 *
 * ## 它替掉了什么
 *
 * 内核的 `ptc` 呈现方式只把 `run_code` 交给模型，其余工具一律硬拒（UNKNOWN_TOOL），
 * `standard` 又完全没有程序传输——「原生工具 + 程序」这个组合在内核里表达不出来。本行用
 * `standard` 的原生工具面 + 自己的 `code_run` 把这个组合重建，再把预设清单以外的工具
 * 挡在上下文之外，只留程序内可达。
 *
 * ## 四件事
 *
 * 1. 注册发现工具（list / search / describe / debug）；
 * 2. 注册程序传输工具 `code_run`；
 * 3. 选一个执行器：`describe()` 丢掉预设清单以外的名字，`execute()` 派发前拒绝模型直呼，
 *    其余整批委托给内核原生执行器（完整策略 / 审批 / post-execute 管线）；
 * 4. 提供**恒定**的 Code Mode 说明段，替换内核那份 SDK 声明段。
 *
 * @module @eddyskywalker/dsh-chatgpt-subscription/codemode
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'

import { PLUGIN_MESSAGE_SOURCE_KIND } from '../host/common/llm-compat.ts'
import { derivesFromTool } from '../host/common/tool-environment-compat.ts'
import { isToolNameVisible, isToolVisible, setToolVisibility, toolVisibilityOf } from '../host/runtime/advisor/tool-visibility.ts'
import { candidatePackageRoots } from '../host/runtime/presets/preset-sync.ts'
import { createDiscoveryDefinitions } from '../host/runtime/codemode/discovery.ts'
import {
  createCodemodeExecutor,
  createCodemodeRootRegistry,
  sectionOrderOf,
  type CodemodeRootRegistry,
} from '../host/runtime/codemode/executor.ts'
import { createRetention } from '../host/runtime/codemode/retention.ts'
import {
  buildCodemodeSectionText,
  createRules,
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

/** Cordis 插件名。 */
export const name = 'codemode'

/** 依赖的服务。 */
export const inject = ['tools', 'systemPrompt']

/** 决策环长度：只留给 `code_debug`。 */
const DEBUG_RING = 50

/** 宿主 `@deepseek-ai/dsh-ptc-runtime` 真实类引用。 */
export interface HostPtcRuntimeClasses {
  /** 是否通过了与运行中宿主 `PtcRuntime` 原型链的 `instanceof` 同源校验。 */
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

/** 从给定根目录解析包（或子路径）的真实入口 file:// URL（经过 realpathSync 归一化）。 */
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

/** 同步加载旧代（0.2.2–0.2.3-alpha.2）的 `@deepseek-ai/dsh-tool-executor-native`。 */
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
      // 忽略无法构造 require 的候选目录。
    }
  }
  try {
    return tryRequire(createRequire(import.meta.url))
  } catch {
    return undefined
  }
}

/** 按需加载 DSH 0.2.3-alpha.3+ `@deepseek-ai/dsh-tools/pipeline`，供程序内子调用走完整策略管线。 */
async function loadToolsPipeline(ctx: unknown): Promise<ToolsPipelineModuleLike | undefined> {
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
        // 尝试下一个候选路径。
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

/** 展开 Cordis 代理链，拿到最底层真实的 runtime 对象。 */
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

/** 判定 runtime 实例是否继承自真实的 `PtcRuntime` 类（而非测试里的普通 mock 对象）。 */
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

/** 安全读取可能是 Cordis Context 代理对象上的属性：未声明 inject 的服务属性优先走 `get()` 并吞掉反射异常。 */
function safeReadProp(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined
  const record = target as Record<string, unknown>
  if (typeof record['get'] === 'function' && key !== 'root' && key !== 'ctx') {
    try {
      const viaGet = (record['get'] as (name: string) => unknown).call(target, key)
      if (viaGet !== undefined) return viaGet
    } catch {
      // ignore
    }
  }
  try {
    return record[key]
  } catch {
    return undefined
  }
}

/** 从 Cordis ctx / loader 上尽量收集宿主运行根目录。 */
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

/** 从给定根目录解析 `@deepseek-ai/dsh-ptc-runtime` 的真实入口 file:// URL（经过 realpathSync 归一化）。 */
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
    // 若未来改为 import-only 导出条件导致 require.resolve 失败，则直接读其 package.json 的 exports/main。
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

/** 从已导入模块提取 `PtcImage` / `PtcInspectableValue` 构造函数。 */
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
 * 解析与当前运行中宿主 `ptcRuntime` 同源的 `@deepseek-ai/dsh-ptc-runtime` 类引用。
 *
 * `ptc-runtime-node` 的 `bindings.ts` 使用 `instanceof PtcImage` 与 `instanceof PtcInspectableValue`
 * 校验返回值；当本插件通过 Junction/symlink 或独立安装目录加载时，直接 `import('@deepseek-ai/dsh-ptc-runtime')`
 * 可能加载到插件自己 `node_modules` 中的副本，导致 `instanceof` 为 `false` 并触发
 * `binding resolution must be lossless JSON`。
 *
 * 因此当 `runtime` 是真实 `PtcRuntime` 子类实例时，必须优先从宿主运行目录（`ctx`/`loader`/profile/`argv[1]`）
 * 解析 `realpath` 入口并以 `rawRuntime instanceof mod.PtcRuntime` 做严格身份铁闸校验；无法确认同源时返回空对象，
 * 宁可退回普通 lossless JSON 与 `deferContext`，也绝不将异源类实例交给宿主运行时。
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
        // 忽略无法加载的候选，继续尝试下一个目录。
      }
      return undefined
    }

    for (const rootDir of roots) {
      const url = resolvePtcRuntimeModuleUrl(rootDir)
      if (url === undefined) continue
      const matched = await tryModule(url)
      if (matched !== undefined) return matched
    }
    // 最后兜底一次裸 specifier（同样须通过 instanceof 铁闸）。
    const fallbackMatched = await tryModule(PTC_RUNTIME_PACKAGE)
    if (fallbackMatched !== undefined) return fallbackMatched
    return { hostMatched: false }
  }

  // 非真实 PtcRuntime 子类（如单元测试 mock runtime）：加载当前进程的包即可，缺包时返回空。
  try {
    const mod = (await import(PTC_RUNTIME_PACKAGE)) as Record<string, unknown>
    return extractPtcClasses(mod, false)
  } catch {
    return { hostMatched: false }
  }
}

/** 按 runtime 原型缓存并读取宿主同源类引用。 */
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

/** 本行会读到的服务（结构探测，不 import 内核类型）。 */
interface ToolsServiceLike {
  /** 注册一个工具定义。 */
  register(definition: unknown): () => void
  /** DSH 0.2.3-alpha.3+：选中本作用域的根注册表。 */
  setRoot?(registry: unknown): () => void
  /** DSH 0.2.3-alpha.4+：选中本作用域的环境注册表（同时标志 `ToolExecutionInput.parent` 为 `{ token, environment }` 对象）。 */
  setEnvironments?(registry: unknown): () => void
  /** DSH 0.2.2–0.2.3-alpha.2：选中本作用域的执行器。 */
  setExecutor?(executor: unknown): () => void
  /** 执行一整批调用。 */
  execute(input: unknown): Promise<ToolBatchResultLike>
  /** 按名字解析定义。 */
  get(name: string, scope?: object): unknown
  /** 按调用方作用域与步骤准入枚举可见定义（DSH 0.2.2–0.2.3-alpha.2）。 */
  definitions?(scope?: unknown, toolSet?: unknown): readonly unknown[]
  /** 守卫校验面（用于判断 ctx 是否为真实 ToolsService 管线）。 */
  checkGuards?(exec: unknown): unknown
}

/** 一次批量执行的结果（只读需要的字段）。 */
interface ToolBatchResultLike {
  /** 与入参一一对应的结果。 */
  readonly results: readonly { readonly callId: string; readonly result: ToolResultLike }[]
  /** 需要转发给下一步的附加上下文。 */
  readonly additionalContexts?: readonly unknown[]
  /** 是否有子调用要求结束回合。 */
  readonly concluded?: boolean
}

/** 严格加宽阶梯（对齐 `@deepseek-ai/dsh-sandbox` 的 `WIDER_MODES`）。 */
const WIDER_SANDBOX_MODES: Record<string, readonly EscalationTargetMode[]> = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
}

/** 宿主审批服务的结构契约。 */
interface ApprovalServiceLike {
  request(req: {
    agent: unknown
    toolName: string
    callId: string
    reason: string
    displayReason?: { readonly en: string; readonly zh?: string }
    signal?: AbortSignal
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}

/** 一条执行结果（只读需要的字段）。 */
interface ToolResultLike {
  /** 是否失败。 */
  readonly isError: boolean
  /** 失败时的结构化错误。 */
  readonly error?: {
    /** 给人看的一句话。 */
    readonly message?: string
    /** 失败身份（名称 / 业务码 / 原始细节），回放事件原样带走。 */
    readonly info?: { readonly name?: unknown; readonly code?: unknown; readonly reason?: unknown }
  }
  /** 成功时的规范值。 */
  readonly value?: unknown
  /** 面向前模型的内容块。 */
  readonly content?: readonly unknown[]
  /** 工具自带的展示元数据，回放事件原样带走。 */
  readonly meta?: unknown
}

/**
 * 装配本行。
 *
 * @param ctx - 预设作用域上的行上下文。
 * @param config - 行配置（{@link CodemodeConfig}）。
 */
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
      // 日志永远不能让一轮对话失败。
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

  /** 读一个内核服务（缺失或未挂载时为 undefined）。 */
  const serviceOf = (name: string): unknown => {
    try {
      return context.get?.(name)
    } catch {
      return undefined
    }
  }

  /**
   * 取会话级运行授权：目录与文件策略都读内核服务，本行只转交、不自己造。
   *
   * `ptcRuntime.run()` 在 DSH 0.2.2 起要求已解析的策略与目录；缺了这两项，程序会带着部署
   * 默认值（通常是 read-only 与部署根目录）执行，或者干脆被运行时拒绝。老代 harness 没有这两个
   * 服务，返回 undefined 让它照旧兜底。
   */
  const runAuthority = async (agent: unknown, signal: AbortSignal): Promise<RunAuthority | undefined> => {
    const authority: { cwd?: string; sandboxPolicy?: unknown } = {}
    const session = typeof agent === 'object' && agent !== null
      ? (agent as { session?: unknown }).session
      : undefined
    const policy = serviceOf('sandboxPolicy') as { resolve?: (request?: { session?: unknown }) => unknown } | undefined
    if (typeof policy?.resolve === 'function') {
      try {
        const resolved = policy.resolve(session === undefined ? {} : { session })
        if (resolved !== undefined) authority.sandboxPolicy = resolved
      } catch {
        // 解析失败不该让 code_run 直接失败：运行时会退回它自己的缺省策略。
      }
    }
    const directories = serviceOf('workingDirectory') as
      | { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> }
      | undefined
    if (agent !== undefined && typeof directories?.ensure === 'function') {
      try {
        authority.cwd = await directories.ensure(agent, signal)
      } catch {
        // 目录取不到时让策略里的工作根当起点。
      }
    }
    return authority
  }

  const rules = createRules(config)
  // 预热宿主 `@deepseek-ai/dsh-ptc-runtime` 类引用（不阻塞同步 apply）。
  const initialRuntime = runtimeOf()
  if (initialRuntime !== undefined) void loadPtcRuntimeClassesFor(initialRuntime, ctx)
  const retention = createRetention(runtimeOf)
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
   * 把一条子调用回放记录交给 `tools/ptc-dispatch-log` 瀑布（内核 `ptc.ts` 的同名钩子）。
   *
   * 监听器的失败必须在这里吞掉：它决定的只是日志副本长什么样，不是程序拿到的结果。内核
   * 用 `scopeTarget(tools, agent)` 当接收方；本包不依赖 `@deepseek-ai/dsh-scope`，直接以
   * `tools` 为接收方——作用域过滤由宿主自己的监听器完成。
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

  /** 最近一次 describe / getAll 收到的完整定义集（含被遮蔽的），作为兜底快照。 */
  let catalog: CatalogEntry[] = []
  const debugRing: unknown[] = []
  let firstDescribeLogged = false
  let rootRegistry: CodemodeRootRegistry | undefined
  let rootPipelineInstance: ToolExecutionPipelineLike | undefined
  let rootPipelineModule: ToolsPipelineModuleLike | undefined

  /**
   * 解析当前调用方 agent 与步骤准入下的完整未遮蔽工具清单。
   *
   * - DSH 0.2.3-alpha.3+（`setRoot` 模式）：从 `rootRegistry.bindings(agent, toolStep)` 读取
   *   `ctx.tools` 注入的未遮蔽注册表视图，并按 `toolStep` 钉死步骤绑定；
   * - DSH 0.2.2–0.2.3-alpha.2（`setExecutor` 模式）：从 `ctx.tools.definitions(agent, toolSet)` 实时读取；
   * - 测试替身未提供上述接口时回退到最近一次 `catalog`。
   */
  const resolveCatalog = (agent?: unknown, stepOrToolSet?: unknown): readonly CatalogEntry[] => {
    if (rootRegistry !== undefined) {
      try {
        const scopeObj = typeof agent === 'object' && agent !== null ? agent : undefined
        const defs = rootRegistry.bindings(scopeObj, stepOrToolSet)
        if (Array.isArray(defs) && defs.length > 0) {
          return defs.map(toCatalogEntry)
            .filter((entry): entry is CatalogEntry => entry !== undefined)
            .filter((entry) => isToolVisible(entry, agent))
        }
      } catch {
        // 回退到最近一次清单。
      }
    }
    if (agent !== undefined && typeof tools.definitions === 'function') {
      try {
        const defs = tools.definitions(agent, stepOrToolSet)
        if (Array.isArray(defs) && defs.length > 0) {
          return defs.map(toCatalogEntry)
            .filter((entry): entry is CatalogEntry => entry !== undefined)
            .filter((entry) => isToolVisible(entry, agent))
        }
      } catch {
        // 回退到执行器级最近一次清单。
      }
    }
    return catalog.filter((entry) => isToolVisible(entry, agent))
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
    const outcome = await approver.request({
      agent: input.agent,
      toolName: input.toolName,
      callId: input.callId,
      reason: `escalate sandbox to ${input.requestedMode}: ${input.justification}`,
      displayReason: {
        en: `Allow this program to run once with ${input.requestedMode} access: ${input.justification}`,
        zh: `允许本次程序以 ${input.requestedMode} 权限单次运行：${input.justification}`,
      },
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
    createImageContext(content: readonly unknown[]): unknown {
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
        // 真实 PtcRuntime 子类若未能拿到宿主同源 PtcImage 类，绝不塞入异源 PtcImageLike
        //（否则 ptc-runtime-node 会因 instanceof 失败报 binding resolution must be lossless JSON），
        // 返回 undefined 走 transport.ts 的 deferContext 零丢图兜底。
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
          // 回退到工具自身的路径字段。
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
      // 确保首次工具返回前已完成与宿主 runtime 同源的 `PtcImage` / `PtcInspectableValue` 类解析。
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
            // DSH 0.2.3-alpha.3+：携带外层 `token` 时统一走 `prepare/dispatch/complete` 透传 `parent`；
            // alpha.4+（存在 `tools.setEnvironments`）传 `{ token, environment }`，alpha.3 传裸 `token`。
            if (
              request.token !== undefined
              && typeof pipeline.prepare === 'function'
              && typeof pipeline.dispatch === 'function'
              && typeof pipeline.complete === 'function'
            ) {
              const parent = typeof tools.setEnvironments === 'function'
                ? {
                    token: request.token,
                    ...(request.environment === undefined ? {} : { environment: request.environment }),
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
      // 内容块与展示元数据只给回放事件用；程序拿的仍是 value / text。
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

  // 1. 发现工具（普通工具，因此会按同一套名字规则被遮蔽，只能程序内调）。
  // 程序内检索读这次运行的清单快照；快照之外（理论上不会发生，遮蔽工具只能程序内调）退回执行器级清单。
  for (const definition of createDiscoveryDefinitions(
    rules,
    () => currentCatalogSnapshot() ?? catalog,
    () => debugRing,
  )) {
    tools.register(definition)
  }
  // 2. 程序传输。
  const transportDef = createTransportDefinition(host, rules)
  tools.register(transportDef)

  // DSH 0.2.3-alpha.4+：`ptc-runtime/state-lost` 与恢复/fork 会话首次 step 自动投递常驻环境重置提醒。
  // 严格遵守 Cordis waterfall 契约：无论内部是否命中/抛错，永远调用并返回 `next()` 的结果。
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
          const payload = args[0] as { readonly agent?: unknown } | undefined
          const agent = payload?.agent
          if (typeof agent !== 'object' || agent === null) return decision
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
      if (typeof context.effect === 'function') {
        context.effect(() => () => {
          if (typeof offPreStep === 'function') (offPreStep as () => void)()
        }, 'codemode state-lost pre-step reminder')
      }
    } catch {
      // 忽略不支持 agent/pre-step 订阅的精简宿主/测试桩。
    }
  }

  const sectionText = (context?: unknown): string => {
    const runtime = runtimeOf()
    const scope = typeof context === 'object' && context !== null
      ? (context as { readonly scope?: unknown }).scope
      : undefined
    return buildCodemodeSectionText({
      runToolName: rules.options.runToolName,
      metaTools: rules.options.metaTools,
      language: runtime?.language,
      programFormat: runtime?.programFormat,
      nativeToolsOnly: rules.options.nativeToolsOnly,
      nativeTools: rules.options.nativeTools.filter((name) => isToolNameVisible(name, scope)),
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
        // 若运行时已通过 `ptc-runtime/state-lost` 排入下一 step 的重置提醒，不再重复注入。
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

  // 3. + 4. 根注册表（DSH 0.2.3-alpha.3+）或执行器（DSH 0.2.2–0.2.3-alpha.2）与恒定说明段。
  if (typeof tools.setRoot === 'function') {
    // 预热宿主 `@deepseek-ai/dsh-tools/pipeline`，不阻塞同步 apply。
    void loadToolsPipeline(ctx).then((mod) => {
      if (mod !== undefined) rootPipelineModule = mod
    })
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
              return step.declarations.some((declared) => derivesFromTool(declared, transportDef))
                ? sectionText(assembleCtx)
                : ''
            }
            if (typeof step.declares === 'function') {
              return step.declares(transportDef) ? sectionText(assembleCtx) : ''
            }
          }
          try {
            return derivesFromTool(tools.get(rules.options.runToolName, assembleCtx?.scope), transportDef)
              ? sectionText(assembleCtx)
              : ''
          } catch {
            return ''
          }
        },
      })
    }
    const scopeNote = scopeKey === undefined ? '' : ', everything outside this preset scope'
    log('info', '[codemode] active (root registry): transport [' + rules.options.runToolName + '], discovery ['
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

/** 把一个工具定义投影成程序清单条目。 */
function toCatalogEntry(definition: unknown): CatalogEntry | undefined {
  if (typeof definition !== 'object' || definition === null) return undefined
  const record = definition as Record<string, unknown>
  const toolName = record['name']
  if (typeof toolName !== 'string' || toolName.length === 0) return undefined
  const description = typeof record['description'] === 'string' ? record['description'] : ''
  const safe = record['isConcurrencySafe']
  const declaredOutput = record['output']
  // `output` 是 `{ schema, render, presentationMeta }`；只有 `schema` 对程序内的模型有用，
  // 而它是「这个工具回什么形状」的唯一权威来源（`read` 回 `{ lines }` 就是从这里知道的）。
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

/** 参数序列化成线上形状（`ToolCallBlock.arguments` 是字符串）。 */
function stringifyArguments(args: unknown): string {
  if (args === undefined) return '{}'
  try {
    return JSON.stringify(args)
  } catch {
    return '{}'
  }
}

/** 一条失败结果的面向前模型文本。 */
function errorTextOf(result: ToolResultLike): string {
  const message = typeof result.error?.message === 'string' ? result.error.message : undefined
  if (message !== undefined && message.length > 0) return message
  const text = textOf(result.content)
  return text.length > 0 ? text : 'tool call failed'
}

/**
 * 读出结构化失败身份。
 *
 * 内核把 `result.error.info` 原样放进回放事件的 `error` 字段；缺任一必填项时给空
 * 对象，让调用方可以无条件展开。
 *
 * @param result - 一条失败结果。
 * @returns 带 `errorInfo` 的对象，或空对象。
 */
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

/** 非空字符串，或 `undefined`。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** 把内容块里的文本拼起来。 */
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

/** 一个抛出值的消息。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
