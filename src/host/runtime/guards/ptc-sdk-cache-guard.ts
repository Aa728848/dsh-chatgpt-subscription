// 按会话冻结 tools:sdk 正文与工具表；兼容多代事件与注入形态，失败不能让主流程失败。

import { isDeepSeekV41FlashScope } from '../deepseek-v41-flash/match.ts'
import { isOpenModelPrefixCacheProtected } from '../open-models/profiles.ts'

export const KIMI_CODE_PROVIDER = 'kimi-code'

export const MINIMAX_CODE_PROVIDER = 'minimax-code'

export const DEFAULT_PTC_SDK_CACHE_PROVIDERS: readonly string[] = Object.freeze([
  KIMI_CODE_PROVIDER,
  MINIMAX_CODE_PROVIDER,
  'qianwen-token-plan',
  'glm-coding-plan',
  'step-code',
  'ollama',
  'copilot',
  'volcengine-ark',
  'qianfan-token-plan',
  'longcat',
  'xiaomi-mimo',
  'tencent-tokenhub',
  'alibaba-token-plan',
  'opencode-zen',
  'grok',
  'sub2api',
  'chatgpt-api',
  'codearts',
])

export const PTC_SDK_SECTION_NAME = 'tools:sdk'

export interface PtcSdkCacheGuardOptions {
  providers?: readonly string[]
  matchScope?: (scope: unknown, modelSelection?: unknown) => boolean
}

export interface PtcSdkCacheGuard {
  dispose(): void
  wrapToolsService(tools: unknown): boolean
}

type DefinitionsMethod = (this: unknown, scope?: unknown, toolSet?: unknown) => readonly unknown[]

interface ToolsServiceLike {
  definitions?: DefinitionsMethod
}

type Listener = (...args: never[]) => unknown

type ListenerOptions = boolean | { prepend?: boolean }

interface AssembledSectionLike {
  name?: unknown
  text?: unknown
  retire?: unknown
}

interface PresentationLike {
  sections?: AssembledSectionLike[]
}

interface AssembleContextLike {
  scope?: unknown
  agent?: unknown
  modelSelection?: unknown
}

interface SdkCacheEntry {
  key: string
  text: string
}

const GLOBAL_KEY = Object.freeze({})

export function readScopeProvider(scope: unknown): string | undefined {
  if (!isRecord(scope)) return undefined
  const session = scope['session']
  if (isRecord(session)) {
    const requestHeader = session['requestHeader']
    if (typeof requestHeader === 'function') {
      let header: unknown
      try {
        header = requestHeader.call(session)
      } catch {
        header = undefined
      }
      if (isRecord(header)) {
        const config = header['config']
        if (isRecord(config)) {
          const provider = config['provider']
          if (typeof provider === 'string' && provider.length > 0) return provider
        }
      }
    }
  }
  // 宿主的模型选择面：结构探测，不 import 任何宿主类型。
  const model = scope['model']
  if (isRecord(model)) {
    const current = model['current']
    if (typeof current === 'function') {
      let selection: unknown
      try {
        selection = current.call(model)
      } catch {
        selection = undefined
      }
      if (isRecord(selection)) {
        const provider = selection['provider']
        if (typeof provider === 'string' && provider.length > 0) return provider
      }
    }
  }
  const options = scope['options']
  if (isRecord(options)) {
    const provider = options['provider']
    if (typeof provider === 'string' && provider.length > 0) return provider
  }
  const provider = scope['provider']
  if (typeof provider === 'string' && provider.length > 0) return provider
  return undefined
}

export function installPtcSdkCacheGuard(
  ctx: unknown,
  options: PtcSdkCacheGuardOptions = {},
): PtcSdkCacheGuard {
  const host = isRecord(ctx) ? (ctx as Record<string, unknown>) : undefined
  const providers = new Set<string>(options.providers ?? DEFAULT_PTC_SDK_CACHE_PROVIDERS)
  const matchScope = options.matchScope ?? (
    options.providers === undefined
      ? (scope: unknown, modelSelection?: unknown): boolean =>
          isDeepSeekV41FlashScope(scope, modelSelection)
          || isOpenModelPrefixCacheProtected(scope, modelSelection)
      : undefined
  )
  const isProtected = (scope: unknown, modelSelection?: unknown): boolean => {
    const provider = readScopeProvider(scope)
    if (provider !== undefined && providers.has(provider)) return true
    if (matchScope === undefined) return false
    try {
      return matchScope(scope, modelSelection) === true
    } catch {
      return false
    }
  }
  const alreadyWrapped = new WeakSet<object>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  const cache = new WeakMap<object, SdkCacheEntry>()
  let registryEpoch = 0
  const disposers: Array<() => void> = []
  const restores: Array<() => void> = []
  let disposed = false

  const offToolsChange = subscribe(host, 'tools/change', () => {
    registryEpoch += 1
  })
  if (offToolsChange !== undefined) disposers.push(offToolsChange)

  const bucketOf = (scope: unknown): object =>
    typeof scope === 'object' && scope !== null ? scope as object : GLOBAL_KEY

  const toolFingerprint = (tools: unknown, scope: unknown): string => {
    if (!isRecord(tools)) return registryEpoch > 0 ? `epoch:${String(registryEpoch)}` : ''
    // 取原型上那份**未绑定**的实现：跟踪代理读出来的那份绑在读取它的那一层作用域上。
    const target = resolveMethodTarget(tools, 'definitions')
    if (target === undefined) return `epoch:${String(registryEpoch)}`
    let list: unknown
    try {
      list = (target.original as DefinitionsMethod).call(tools, scope, undefined)
    } catch {
      return `epoch:${String(registryEpoch)}`
    }
    if (!Array.isArray(list)) return `epoch:${String(registryEpoch)}`
    return list
      .map(entry => (isRecord(entry) && typeof entry['name'] === 'string' ? entry['name'] : '?'))
      .join('\u0000')
  }

  const wrapToolsService = (tools: unknown): boolean => {
    if (disposed || !isRecord(tools)) return false
    if (alreadyWrapped.has(tools)) return false
    // 取原型上那份**未绑定**的实现：跟踪代理读出来的那份绑在读取它的那一层作用域上，
    // 再 original.call(tools, …) 会把调用方的作用域弄丢。
    const target = resolveMethodTarget(tools, 'definitions')
    if (target === undefined) return false
    if (alreadyPatched(patchedMethods, target.holder, target.name)) {
      // 同一类的另一个实例共享原型上那份包装，不再叠一层。
      alreadyWrapped.add(tools)
      return false
    }
    const original = target.original as DefinitionsMethod
    const replacement = function (this: unknown, scope?: unknown, toolSet?: unknown): readonly unknown[] {
      // receiver 用**调用方**的 this：服务里的 this.ctx 留在调用方那一层作用域。
      const receiver = this ?? tools
      if (toolSet !== undefined) {
        if (isProtected(scope)) {
          // 受保护线路或模型：忽略步骤级过滤，工具表逐步恒定。
          return original.call(receiver, scope, undefined)
        }
      }
      return original.call(receiver, scope, toolSet)
    }
    if (!installMethod(target, replacement)) return false
    markPatched(patchedMethods, target.holder, target.name)
    alreadyWrapped.add(tools)
    restores.push(() => {
      restoreMethod(target)
    })
    return true
  }

  const wrapServiceFrom = (target: unknown): boolean => {
    if (!isRecord(target)) return false
    const get = target['get']
    if (typeof get !== 'function') return false
    try {
      return wrapToolsService(get.call(target, 'tools'))
    } catch {
      // 这一代没有该服务，或读取抛错（fiber 未激活）：下一轮再看。
      return false
    }
  }

  let currentTools: unknown
  const onAssemble = async (
    _assembly: PresentationLike,
    context: AssembleContextLike,
    next: () => Promise<PresentationLike>,
  ): Promise<PresentationLike> => {
    const result = await next()
    const sections = Array.isArray(result?.sections) ? result.sections : undefined
    if (sections === undefined) return result
    const scope = context?.scope ?? context?.agent
    if (!isProtected(scope, context?.modelSelection)) return result
    const index = sections.findIndex(section => section?.name === PTC_SDK_SECTION_NAME)
    if (index < 0) return result
    const section = sections[index]
    const bucket = bucketOf(scope)
    if (section?.retire === true) {
      // DSH 0.2.3+ 退役段：清除旧缓存并原样放行退役通知。
      cache.delete(bucket)
      return result
    }
    const text = typeof section?.text === 'string' ? section.text : ''
    const fingerprint = toolFingerprint(currentTools, scope)
    const cached = cache.get(bucket)
    if (cached !== undefined && cached.key === fingerprint && cached.text.length > 0) {
      if (cached.text === text) return result
      const kept = [...sections]
      kept[index] = { ...section, text: cached.text }
      return { ...result, sections: kept }
    }
    if (text.length > 0) {
      cache.set(bucket, { key: fingerprint, text })
    }
    return result
  }

  const offAssemble = subscribe(host, 'system-prompt/assemble', onAssemble as unknown as Listener)
  if (offAssemble !== undefined) disposers.push(offAssemble)

  const initialTools = serviceOf(host, 'tools')
  if (initialTools !== undefined) {
    currentTools = initialTools
    wrapToolsService(initialTools)
  } else {
    const inject = host?.['inject']
    if (typeof inject === 'function') {
      try {
        inject.call(host, ['tools'], (scope: unknown) => {
          if (disposed) return
          const tools = serviceOf(scope, 'tools')
          if (tools === undefined) return
          currentTools = tools
          wrapToolsService(tools)
        })
      } catch {
        // 没有注入面：这一代就只能靠上面那次直接探测。
      }
    }
  }

  return {
    wrapToolsService,
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const disposer of disposers.splice(0)) {
        try {
          disposer()
        } catch {
          // 已经拆掉的监听器：忽略。
        }
      }
      for (const restore of restores.splice(0)) {
        try {
          restore()
        } catch {
          // 卸载期的单点失败不影响其余卸载。
        }
      }
    },
  }
}

function serviceOf(ctx: unknown, service: string): unknown {
  if (!isRecord(ctx)) return undefined
  const read = ctx['get']
  if (typeof read !== 'function') return undefined
  try {
    return read.call(ctx, service)
  } catch {
    return undefined
  }
}

function subscribe(
  host: Record<string, unknown> | undefined,
  event: string,
  listener: Listener,
): (() => void) | undefined {
  const on = host?.['on']
  if (typeof on !== 'function') return undefined
  const attempts: readonly ListenerOptions[] = [{ prepend: true }, true, false]
  for (const options of attempts) {
    let result: unknown
    try {
      result = on.call(host, event, listener, options)
    } catch {
      continue
    }
    if (typeof result === 'function') return result as () => void
    // 这一代 `on` 返回上下文本身而不是 disposer：退回 `off`。
    return () => {
      const off = host?.['off']
      if (typeof off !== 'function') return
      try {
        off.call(host, event, listener)
      } catch {
        // 已经拆掉的监听器：忽略。
      }
    }
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

type UnboundMethod = (this: unknown, ...args: unknown[]) => unknown

interface MethodTarget {
  holder: object
  name: string
  original: UnboundMethod
  descriptor: PropertyDescriptor | undefined
}

function resolveMethodTarget(service: unknown, name: string): MethodTarget | undefined {
  if (typeof service !== 'object' || service === null) return undefined
  const own = service as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(own, name)) {
    const original = own[name]
    if (typeof original !== 'function') return undefined
    return {
      holder: own,
      name,
      original: original as UnboundMethod,
      descriptor: Object.getOwnPropertyDescriptor(own, name),
    }
  }
  const proto = Object.getPrototypeOf(service) as object | null
  if (proto === null) return undefined
  // 不许动 Object.prototype / Function.prototype：那会把包装写到所有对象身上。
  if (proto === (Object.prototype as object) || proto === (Function.prototype as object)) return undefined
  const original = (proto as Record<string, unknown>)[name]
  if (typeof original !== 'function') return undefined
  return {
    holder: proto,
    name,
    original: original as UnboundMethod,
    descriptor: Object.getOwnPropertyDescriptor(proto, name),
  }
}

function installMethod(target: MethodTarget, replacement: UnboundMethod): boolean {
  try {
    Object.defineProperty(target.holder, target.name, {
      value: replacement,
      configurable: true,
      writable: true,
      enumerable: target.descriptor?.enumerable ?? false,
    })
    return true
  } catch {
    return false
  }
}

function restoreMethod(target: MethodTarget): void {
  try {
    if (target.descriptor === undefined) {
      Reflect.deleteProperty(target.holder, target.name)
    } else {
      Object.defineProperty(target.holder, target.name, target.descriptor)
    }
  } catch {
    // 服务已经卸载：忽略。
  }
}

function alreadyPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): boolean {
  return patched.get(holder)?.has(name) === true
}

function markPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): void {
  const names = patched.get(holder)
  if (names === undefined) patched.set(holder, new Set([name]))
  else names.add(name)
}

export default installPtcSdkCacheGuard
