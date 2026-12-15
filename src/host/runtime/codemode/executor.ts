// executor 是遮蔽与拒绝的唯一接缝：describe 过滤模型清单，execute 在派发前拒绝直呼被遮蔽名，其余委托原生管线。

import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  isMaskedName,
  summarizeHidden,
  type CodemodeRules,
  type CodemodeView,
} from './rules.ts'
import { isToolVisible } from '../advisor/tool-visibility.ts'

export const NESTED_MARK = Symbol.for('dsh-chatgpt-subscription.codemode.nested')

export const NESTED_CALL_ID_MARKER = ':ptc:'

// LiveShare resolves the deployment definitions of these filesystem tools through `tools.get()`
// before registering its confined replacements. They remain program-only in Code Mode, so `get()`
// hands out a deployment template that refuses model-direct calls. Other masked tools stay absent.
const PROGRAM_ONLY_DEPLOYMENTS: ReadonlySet<string> = new Set(['read', 'write', 'edit'])

class ProgramOnlyToolError extends HarnessError {
  constructor(name: string) {
    super(`unknown tool "${name}"; it is callable only from inside a program`, 'UNKNOWN_TOOL')
    this.name = 'ToolNotFoundError'
  }
}

function isProgramExecution(exec: unknown): boolean {
  if (typeof exec !== 'object' || exec === null) return false
  // Only the host-provided parent token marks a program call; call ids and signals are caller-controlled.
  return (exec as { readonly parent?: unknown }).parent != null
}

export function markNested(signal: AbortSignal | undefined): AbortSignal | undefined {
  if (signal === undefined) return undefined
  try {
    Object.defineProperty(signal, NESTED_MARK, { value: true, enumerable: false, configurable: true })
  } catch {
    // 冻结的 signal 仍带 `:ptc:` call id，两个标记互为兜底。
  }
  return signal
}

export function isNestedCall(call: unknown, batchSignal: unknown): boolean {
  if (isMarked(batchSignal)) return true
  if (typeof call !== 'object' || call === null) return false
  if (isMarked((call as { signal?: unknown }).signal)) return true
  const id = (call as { id?: unknown }).id
  return typeof id === 'string' && id.includes(NESTED_CALL_ID_MARKER)
}

function isMarked(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[NESTED_MARK] === true
}

export interface CodemodeExecutor {
  readonly sections: readonly CodemodeSection[]
  describe(tools: readonly unknown[]): { schemas: readonly unknown[] }
  execute(input: CodemodeBatchInput): Promise<CodemodeBatchResult>
  reset?(agent: unknown): Promise<void>
}

export interface CodemodeSection {
  readonly name: string
  readonly order?: number
  readonly interpolate?: boolean
  readonly text: string | ((tools: readonly unknown[]) => string)
}

export interface CodemodeBatchInput {
  readonly calls: readonly unknown[]
  readonly signal: AbortSignal
  readonly [key: string]: unknown
}

export interface CodemodeBatchResult {
  readonly results: readonly unknown[]
  readonly additionalContexts: readonly unknown[]
  readonly concluded: boolean
}

export interface DelegateExecutor {
  describe(tools: readonly unknown[]): { schemas: readonly unknown[] }
  execute(input: CodemodeBatchInput): Promise<CodemodeBatchResult>
}

export interface ExecutorHooks {
  view(): CodemodeView
  viewForName(name: string): CodemodeView
  sectionText(context?: unknown): string
  onCatalog?(tools: readonly unknown[]): void
  onDescribe?(decision: DescribeDecision): void
  reset?(agent: unknown): Promise<void>
  delegate: DelegateExecutor
}

export interface DescribeDecision {
  readonly visible: readonly string[]
  readonly masked: readonly string[]
}

export function createCodemodeExecutor(
  ctx: unknown,
  rules: CodemodeRules,
  hooks: ExecutorHooks,
): CodemodeExecutor {
  const sectionOrder = sectionOrderOf(ctx)
  const sections: CodemodeSection[] = rules.options.sdkSection
    ? [{ name: 'tools:sdk', order: sectionOrder, interpolate: false, text: context => hooks.sectionText(context) }]
    : []
  const visibleNames = new Set<string>()

  return {
    sections,
    describe(tools) {
      hooks.onCatalog?.(tools ?? [])
      const view = hooks.view()
      const visible: unknown[] = []
      const masked: string[] = []
      visibleNames.clear()
      for (const tool of tools ?? []) {
        const name = nameOf(tool)
        if (name === undefined) continue
        if (isMaskedName(name, rules, view)) masked.push(name)
        else {
          visible.push(tool)
          visibleNames.add(name)
        }
      }
      hooks.onDescribe?.({ visible: [...visibleNames], masked })
      return hooks.delegate.describe(visible)
    },
    async execute(input) {
      const calls = Array.isArray(input?.calls) ? input.calls : []
      const denials = new Map<number, string>()
      if (rules.options.guard) {
        for (let index = 0; index < calls.length; index += 1) {
          const reason = denialFor(calls[index], rules, hooks, input?.signal)
          if (reason !== undefined) denials.set(index, reason)
        }
      }
      if (denials.size === 0) return hooks.delegate.execute(input)
      // 整批在派发前结束：委托方会先跑允许的兄弟调用，半执行的批比干净拒绝更难自愈。
      const results = calls.map((call, index) => {
        const callId = idOf(call) ?? 'call-' + String(index)
        const reason = denials.get(index)
          ?? 'This call was not run: the batch also contained a call that is not part of this session tool list. Re-issue it on its own.'
        return {
          callId,
          result: {
            isError: true,
            error: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL', message: reason },
            content: [{ type: 'text', text: 'Error: ' + reason }],
          },
        }
      })
      return { results, additionalContexts: [], concluded: false }
    },
    ...(typeof hooks.reset === 'function'
      ? {
          async reset(agent: unknown): Promise<void> {
            await hooks.reset!(agent)
          },
        }
      : {}),
  }
}

export function denialFor(
  call: unknown,
  rules: CodemodeRules,
  hooks: Pick<ExecutorHooks, 'viewForName' | 'sectionText'>,
  batchSignal: unknown,
): string | undefined {
  if (typeof call !== 'object' || call === null) return undefined
  const name = (call as { name?: unknown }).name
  if (typeof name !== 'string' || name.length === 0) return undefined
  if (isNestedCall(call, batchSignal)) return undefined
  // 传输工具永远可调：它是模型够到其它工具的唯一途径。
  if (name === rules.options.runToolName) return undefined
  if (!isMaskedName(name, rules, hooks.viewForName(name))) return undefined
  if (rules.options.metaTools.includes(name)) {
    return 'The discovery tool "' + name + '" is callable only from inside ' + rules.options.runToolName
      + ': run a program and call await tools.' + name + '(...) there.'
  }
  const searchTool = rules.options.metaTools[1] ?? rules.options.metaTools[0] ?? 'code_tools_search'
  return 'The tool "' + name + '" is not part of this session tool list. In Code Mode, tools this preset does not own '
    + '(MCP servers, plugins outside the preset) are reachable only from inside ' + rules.options.runToolName + ': call '
    + 'tools.' + searchTool + '({ query: "..." }) there to discover it, then call it by exact name.'
}

function nameOf(tool: unknown): string | undefined {
  if (typeof tool !== 'object' || tool === null) return undefined
  const name = (tool as { name?: unknown }).name
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

function idOf(call: unknown): string | undefined {
  if (typeof call !== 'object' || call === null) return undefined
  const id = (call as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export function sectionOrderOf(ctx: unknown): number {
  try {
    const systemPrompt = (ctx as { get?: (name: string) => unknown })?.get?.('systemPrompt')
    const order = (systemPrompt as { getSectionOrder?: (name: string) => unknown })?.getSectionOrder?.('TOOLS_SDK')
    return typeof order === 'number' && Number.isFinite(order) ? order : 5000
  } catch {
    return 5000
  }
}

export interface CodemodeToolSource {
  get(name: string, scope?: object): unknown
  getAll(scope?: object): readonly unknown[]
}

export interface CodemodeRootRegistry extends CodemodeToolSource {
  register(tool: unknown): () => void
  include(source: CodemodeToolSource): () => void
  readonly sourceView: { get(name: string, scope?: object): unknown }
  bindings(scope?: object, toolStep?: unknown): readonly unknown[]
  binding(name: string, scope?: object, toolStep?: unknown): unknown
  reset?(agent: unknown): Promise<void>
}

export interface RootRegistryHooks {
  view(names: readonly string[], sourceView: { get(name: string, scope?: object): unknown }): CodemodeView
  viewForName(name: string, sourceView: { get(name: string, scope?: object): unknown }): CodemodeView
  onCatalog?(tools: readonly unknown[]): void
  onDescribe?(decision: DescribeDecision): void
  isProbing?(): boolean
  reset?(agent: unknown): Promise<void>
}

export function createCodemodeRootRegistry(
  rules: CodemodeRules,
  hooks: RootRegistryHooks,
): CodemodeRootRegistry {
  const own = new Map<string, unknown>()
  const sources: CodemodeToolSource[] = []
  const stepBindings = new WeakMap<object, ReadonlyMap<string, unknown>>()
  const programOnly = new WeakMap<object, unknown>()

  const programOnlyDeployment = (raw: unknown): unknown => {
    if (typeof raw !== 'object' || raw === null) return undefined
    const cached = programOnly.get(raw)
    if (cached !== undefined) return cached
    try {
      const originalExecute = (raw as { readonly execute?: unknown }).execute
      const name = nameOf(raw)
      if (typeof originalExecute !== 'function' || name === undefined) return undefined
      const deployment = {
        ...raw,
        execute(args: unknown, exec: unknown) {
          if (!isProgramExecution(exec)) throw new ProgramOnlyToolError(name)
          return originalExecute.call(raw, args, exec)
        },
      }
      // Repeated lookups must keep the definition identity the host uses in its checks.
      programOnly.set(raw, deployment)
      return deployment
    } catch {
      return undefined
    }
  }

  const resolveRaw = (name: string, scope?: object): unknown => {
    const direct = own.get(name)
    if (direct !== undefined) return direct
    for (const source of sources) {
      const found = source.get(name, scope)
      if (found !== undefined) return found
    }
    return undefined
  }

  const resolveAllRaw = (scope?: object): readonly unknown[] => {
    const out: unknown[] = [...own.values()]
    for (const source of sources) {
      const entries = source.getAll(scope)
      if (Array.isArray(entries)) {
        for (const entry of entries) out.push(entry)
      }
    }
    return out
  }

  const dedupeBindings = (list: readonly unknown[]): ReadonlyMap<string, unknown> => {
    const map = new Map<string, unknown>()
    for (const entry of list) {
      const name = nameOf(entry)
      if (name === undefined || map.has(name)) continue
      map.set(name, entry)
    }
    return map
  }

  const ensureStepBindings = (toolStep: object, fallbackScope?: object): ReadonlyMap<string, unknown> => {
    let declared = stepBindings.get(toolStep)
    if (declared === undefined) {
      const stepAgent = (toolStep as { readonly agent?: unknown }).agent
      const scope = typeof stepAgent === 'object' && stepAgent !== null ? stepAgent : fallbackScope
      declared = dedupeBindings(resolveAllRaw(scope))
      stepBindings.set(toolStep, declared)
    }
    return declared
  }

  const sourceView = {
    get: (name: string, scope?: object): unknown => resolveRaw(name, scope),
  }

  return {
    sourceView,
    register(tool: unknown): () => void {
      const toolName = nameOf(tool)
      if (toolName === undefined) return () => {}
      if (own.has(toolName)) {
        throw new Error(`tool "${toolName}" is already registered in codemode root registry`)
      }
      own.set(toolName, tool)
      return () => {
        if (own.get(toolName) === tool) own.delete(toolName)
      }
    },
    include(source: CodemodeToolSource): () => void {
      sources.push(source)
      return () => {
        const index = sources.indexOf(source)
        if (index >= 0) sources.splice(index, 1)
      }
    },
    get(name: string, scope?: object): unknown {
      const raw = resolveRaw(name, scope)
      if (raw === undefined) return undefined
      if (!isToolVisible(raw, scope)) return undefined
      if (!own.has(name) && rules.options.guard && name !== rules.options.runToolName) {
        const view = hooks.viewForName(name, sourceView)
        if (isMaskedName(name, rules, view)) {
          return PROGRAM_ONLY_DEPLOYMENTS.has(name) ? programOnlyDeployment(raw) : undefined
        }
      }
      return raw
    },
    getAll(scope?: object): readonly unknown[] {
      const all = resolveAllRaw(scope)
      hooks.onCatalog?.(all)
      const names: string[] = []
      const seen = new Set<string>()
      for (const tool of all) {
        const name = nameOf(tool)
        if (name !== undefined && !seen.has(name)) {
          seen.add(name)
          names.push(name)
        }
      }
      const view = hooks.view(names, sourceView)
      const visible: unknown[] = []
      const visibleNames: string[] = []
      const masked: string[] = []
      seen.clear()
      for (const tool of all) {
        const name = nameOf(tool)
        if (name === undefined) continue
        // The root's own alias shadows an inherited registration of the same name, even while hidden.
        if (seen.has(name)) continue
        seen.add(name)
        // Only entries owned by this root (the LiveShare transport alias) bypass inherited-tool masking.
        if ((!own.has(name) && isMaskedName(name, rules, view)) || !isToolVisible(tool, scope)) masked.push(name)
        else {
          visible.push(tool)
          visibleNames.push(name)
        }
      }
      if (hooks.isProbing?.() !== true) {
        hooks.onDescribe?.({ visible: visibleNames, masked })
      }
      return visible
    },
    bindings(scope?: object, toolStep?: unknown): readonly unknown[] {
      if (typeof toolStep === 'object' && toolStep !== null) {
        return [...ensureStepBindings(toolStep, scope).values()]
      }
      return [...dedupeBindings(resolveAllRaw(scope)).values()]
    },
    binding(name: string, scope?: object, toolStep?: unknown): unknown {
      const current = resolveRaw(name, scope)
      if (current === undefined || typeof toolStep !== 'object' || toolStep === null) return current
      return ensureStepBindings(toolStep, scope).get(name) === current ? current : undefined
    },
    ...(typeof hooks.reset === 'function'
      ? {
          async reset(agent: unknown): Promise<void> {
            await hooks.reset!(agent)
          },
        }
      : {}),
  }
}
