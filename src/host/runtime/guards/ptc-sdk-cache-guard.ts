// 按会话冻结 tools:sdk 正文与工具表；兼容多代事件与注入形态，失败不能让主流程失败。

import { withoutForeignModelTools } from '../../common/model-scoped-tools.ts'
import { isDeepSeekV41FlashScope } from '../deepseek-v41-flash/match.ts'
import { isOpenModelPrefixCacheProtected } from '../open-models/profiles.ts'
import {
  bucketOf,
  isObjectRecord,
  observeToolsService,
  patchUnboundMethod,
  resolveMethodTarget,
  runCleanups,
  subscribePrependedEvent,
  type AssembleContextLike,
  type GuardListener,
  type PresentationLike,
} from './cache-guard-shared.ts'

export const KIMI_CODE_PROVIDER = 'kimi-code'

export const MINIMAX_CODE_PROVIDER = 'minimax-code'

export const DEFAULT_PTC_SDK_CACHE_PROVIDERS: readonly string[] = Object.freeze([
  KIMI_CODE_PROVIDER,
  MINIMAX_CODE_PROVIDER,
  'qianwen-token-plan',
  'glm-coding-plan',
  'step-code',
  'ollama',
  'claude-api',
  'claude',
  'claude-subscription',
  'codex-chatgpt',
  'copilot',
  'volcengine-ark',
  'qianfan-token-plan',
  'longcat',
  'xiaomi-mimo',
  'tencent-tokenhub',
  'alibaba-token-plan',
  'opencode-go',
  'opencode-zen',
  'relayone',
  'command-code',
  'cline-pass',
  'opendesign',
  'workbuddy-subscription',
  'qoder',
  'grok',
  'sub2api',
  'chatgpt-api',
  'codearts',
  'vercel-token-pass',
  'dia',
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

interface SdkCacheEntry {
  key: string
  text: string
}

export function readScopeProvider(scope: unknown): string | undefined {
  if (!isObjectRecord(scope)) return undefined
  const session = scope['session']
  if (isObjectRecord(session) && typeof session['requestHeader'] === 'function') {
    try {
      const header = (session['requestHeader'] as () => unknown).call(session)
      const config = isObjectRecord(header) ? header['config'] : undefined
      const provider = isObjectRecord(config) ? config['provider'] : undefined
      if (typeof provider === 'string' && provider.length > 0) return provider
    } catch {
      // Fall through to model/options/direct provider probes.
    }
  }
  const model = scope['model']
  if (isObjectRecord(model) && typeof model['current'] === 'function') {
    try {
      const selection = (model['current'] as () => unknown).call(model)
      const provider = isObjectRecord(selection) ? selection['provider'] : undefined
      if (typeof provider === 'string' && provider.length > 0) return provider
    } catch {
      // Fall through to options/direct provider probes.
    }
  }
  const options = scope['options']
  if (isObjectRecord(options) && typeof options['provider'] === 'string' && options['provider'].length > 0) {
    return options['provider']
  }
  const provider = scope['provider']
  return typeof provider === 'string' && provider.length > 0 ? provider : undefined
}

export function installPtcSdkCacheGuard(
  ctx: unknown,
  options: PtcSdkCacheGuardOptions = {},
): PtcSdkCacheGuard {
  const host = isObjectRecord(ctx) ? ctx : undefined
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

  const offToolsChange = subscribePrependedEvent(host, 'tools/change', () => {
    registryEpoch += 1
  })
  if (offToolsChange !== undefined) disposers.push(offToolsChange)

  const toolFingerprint = (tools: unknown, scope: unknown): string => {
    if (!isObjectRecord(tools)) return registryEpoch > 0 ? `epoch:${String(registryEpoch)}` : ''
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
      .map((entry) => (isObjectRecord(entry) && typeof entry['name'] === 'string' ? entry['name'] : '?'))
      .join('\u0000')
  }

  const wrapToolsService = (tools: unknown): boolean => {
    if (disposed || !isObjectRecord(tools)) return false
    if (alreadyWrapped.has(tools)) return false
    const result = patchUnboundMethod(
      tools,
      'definitions',
      patchedMethods,
      (original) => {
        const defs = original as DefinitionsMethod
        return function (this: unknown, scope?: unknown, toolSet?: unknown): readonly unknown[] {
          const receiver = this ?? tools
          // 受保护线路或模型忽略步骤级过滤，保持工具表逐步恒定；只服务特定模型的工具
          // 仍按模型剔除，这在同一模型内恒定，不会重建缓存前缀。
          const entries = toolSet !== undefined && isProtected(scope)
            ? defs.call(receiver, scope, undefined)
            : defs.call(receiver, scope, toolSet)
          return withoutForeignModelTools(entries, scope)
        }
      },
    )
    if (result.status === 'already-patched') {
      alreadyWrapped.add(tools)
      return false
    }
    if (result.status !== 'patched') return false
    alreadyWrapped.add(tools)
    restores.push(result.restore)
    return true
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
    const index = sections.findIndex((section) => section?.name === PTC_SDK_SECTION_NAME)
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
    if (text.length > 0) cache.set(bucket, { key: fingerprint, text })
    return result
  }

  const offAssemble = subscribePrependedEvent(host, 'system-prompt/assemble', onAssemble as unknown as GuardListener)
  if (offAssemble !== undefined) disposers.push(offAssemble)

  observeToolsService(
    host,
    () => disposed,
    (tools) => {
      currentTools = tools
      wrapToolsService(tools)
    },
    false,
  )

  return {
    wrapToolsService,
    dispose(): void {
      if (disposed) return
      disposed = true
      runCleanups(disposers)
      runCleanups(restores)
    },
  }
}

export default installPtcSdkCacheGuard
