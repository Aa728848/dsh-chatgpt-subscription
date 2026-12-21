/**
 * DeepSeek V4.1 Flash 的精确识别与路由提取，是全部专属优化的唯一准入门。只有真实
 * V4.1 Flash（含 1017、1214、eco/fast/ultrafast 变体及受控别名）才命中，其余线路保持通用路径。
 */

import { resolveModelFacts } from '../../common/model-facts.ts'

/** DeepSeek 官方第一方线路；其目录中 `deepseek-flash` 明确指向 V4.1 Flash。 */
export const DEEPSEEK_OFFICIAL_PROVIDERS: ReadonlySet<string> = new Set([
  'deepseek-official',
  'deepseek-account',
  'deepseek',
])

/**
 * 任意命名空间下显式标明 V4.1 Flash 的裸模型名，例如 `deepseek-v4.1-flash-1017`、
 * `deepseek-v4.1-flash-1214`、`deepseek-v4p1-flash` 与下划线写法。
 */
const EXPLICIT_V41_FLASH_PATTERN = /^(?:public[-_.]model[-_.])?deepseek[-_.]?v4(?:[._p]|[-_])1[-_.]?flash(.*)$/i
const EXPLICIT_V41_FLASH_SUFFIXES: ReadonlySet<string> = new Set([
  '', '-1017', '_1017', '-1214', '_1214', '-eco', '_eco', '-economy', '_economy', '-fast', '_fast',
  '-eco-1214', '_eco_1214',
  '-ultrafast', '_ultrafast', '-ultra-fast', '_ultra_fast', '-free', '_free', '-sg', '_sg',
])

/** 官方线路上代表 DeepSeek-V4.1-Flash 的标准别名。 */
const OFFICIAL_FLASH_ALIAS_PATTERN = /^deepseek[-_.]?flash(?:[-_.](?:1017|1214))?$/i

/**
 * Qoder 将滚动的 V4.1 Flash 显示为 `DeepSeek-Flash`，上行 key 为 `dfmodel`；
 * 三者只属于 Qoder，不能跨线路放行。
 */
const QODER_V41_FLASH_ALIAS_PATTERN = /^(?:deepseek[-_.]?flash|deepseek[-_.]?v4[-_.]?flash|dfmodel)$/i

/**
 * RelayOne 将当前 id 与旧名均直通到滚动的最新 V4.1 Flash；仅限 RelayOne，
 * 避免影响仍把 `deepseek-v4-flash` 指向 V4 Flash 的线路。
 */
const RELAYONE_V41_FLASH_ALIAS_PATTERN = /^deepseek-(?:flash|v4-flash(?:-vision-exp)?)$/i

/** 腾讯 TokenHub 的原厂直供别名；套餐目录以带命名空间的 `deepseek/deepseek-flash` 暴露。 */
const TENCENT_TOKENHUB_V41_FLASH_ALIAS_PATTERN = /^deepseek[-_.]?flash$/i

/** MiniMax M Plan 的套餐目录以 `DeepSeek-Flash` 暴露自托管的 DeepSeek V4.1 Flash；仅限该线路。 */
const MINIMAX_CODE_V41_FLASH_ALIAS_PATTERN = /^deepseek[-_.]?flash$/i

function bareModelId(model: string): string {
  const trimmed = model.trim()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/**
 * 判断请求或会话是否运行在 V4.1 Flash 上：显式型号任意线路命中；Qoder、RelayOne、
 * TokenHub 与 MiniMax Code 的别名只在各自线路命中；裸 `deepseek-flash` 只在受控线路生效，避免误伤第三方同名模型。
 */
export function isDeepSeekV41Flash(model: unknown, provider?: unknown): boolean {
  if (typeof model !== 'string') return false
  const bare = bareModelId(model)
  if (bare.length === 0) return false
  const explicit = EXPLICIT_V41_FLASH_PATTERN.exec(bare)
  if (explicit !== null && EXPLICIT_V41_FLASH_SUFFIXES.has((explicit[1] ?? '').toLowerCase())) return true
  const providerId = typeof provider === 'string' ? provider.trim().toLowerCase() : undefined
  if (providerId === 'qoder' && QODER_V41_FLASH_ALIAS_PATTERN.test(bare)) return true
  if (providerId === 'relayone' && RELAYONE_V41_FLASH_ALIAS_PATTERN.test(bare)) return true
  if (providerId === 'tencent-tokenhub' && TENCENT_TOKENHUB_V41_FLASH_ALIAS_PATTERN.test(bare)) return true
  if (providerId === 'minimax-code' && MINIMAX_CODE_V41_FLASH_ALIAS_PATTERN.test(bare)) return true
  if (providerId !== undefined && DEEPSEEK_OFFICIAL_PROVIDERS.has(providerId)) {
    return OFFICIAL_FLASH_ALIAS_PATTERN.test(bare)
  }
  return false
}

export interface DetectedRoute {
  readonly provider?: string
  readonly model?: string
  readonly sessionId?: string
  readonly reasoningEffort?: string
}

export type DeepSeekFlashGeneration = '1017' | '1214' | 'unknown'
export type FlashGenerationResolver = (route: DetectedRoute) => DeepSeekFlashGeneration

/** Runtime tactics require a dated identity, not just a family match or a speed suffix. */
export function resolveDeepSeekFlashGeneration(
  { provider, model }: DetectedRoute,
  zenCanonicalId?: (id: string) => string | null | undefined,
): DeepSeekFlashGeneration {
  if (!model || !isDeepSeekV41Flash(model, provider)) return 'unknown'
  const id = model.trim()
  const line = provider?.trim().toLowerCase()
  const bare = bareModelId(id).toLowerCase()
  const dated = /[-_.](1017|1214)$/.exec(bare)?.[1]
  if (dated === '1214' || dated === '1017') return dated
  if (line && DEEPSEEK_OFFICIAL_PROVIDERS.has(line) && bare === 'deepseek-flash') return '1214'
  if (line === 'opencode-zen' && (id === bare || id === `deepseek/${bare}`)) {
    const canonical = zenCanonicalId?.(bare)
    if (canonical === 'deepseek/deepseek-v4.1-flash-1214') return '1214'
    if (canonical === 'deepseek/deepseek-v4.1-flash-1017') return '1017'
  }
  const version = resolveModelFacts(line, id)?.resolvedVersion
  if (version === 'DeepSeek-V4.1-Flash-1214') return '1214'
  if (version === 'DeepSeek-V4.1-Flash-1017') return '1017'
  return 'unknown'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readEffort(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** 从会话读取路由元数据，按 `requestHeader().config` 到扁平字段逐项容错。 */
export function readSessionRoute(session: unknown): DetectedRoute {
  if (!isRecord(session)) return {}
  let provider: string | undefined
  let model: string | undefined
  let reasoningEffort: string | undefined
  const requestHeader = session['requestHeader']
  if (typeof requestHeader === 'function') {
    try {
      const header = requestHeader.call(session)
      if (isRecord(header)) {
        const config = header['config']
        if (isRecord(config)) {
          provider = nonEmptyString(config['provider'])
          model = nonEmptyString(config['model'])
          reasoningEffort = readEffort(config['reasoningEffort'])
        }
      }
    } catch {
      // 旧代宿主没有 requestHeader 或会话已关闭：静默回退。
    }
  }
  provider ??= nonEmptyString(session['provider'])
  model ??= nonEmptyString(session['model'])
  reasoningEffort ??= readEffort(session['reasoningEffort'])
  const header = isRecord(session['header']) ? session['header'] : undefined
  const sessionId = nonEmptyString(header?.['id']) ?? nonEmptyString(session['id'])
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

/**
 * 跨代读取完整路由，优先级为显式 `modelSelection`、`scope.model.current()`、会话请求头
 * 与 agent options；每一步独立容错。
 */
export function readScopeRoute(scope: unknown, modelSelection?: unknown): DetectedRoute {
  let provider: string | undefined
  let model: string | undefined
  let sessionId: string | undefined
  let reasoningEffort: string | undefined

  const absorb = (candidate: unknown): void => {
    if (!isRecord(candidate)) return
    provider ??= nonEmptyString(candidate['provider'])
    model ??= nonEmptyString(candidate['model'])
    reasoningEffort ??= readEffort(candidate['reasoningEffort'])
  }

  absorb(modelSelection)

  if (isRecord(scope)) {
    const modelService = scope['model']
    if (isRecord(modelService) && typeof modelService['current'] === 'function') {
      try {
        const current = (modelService['current'] as () => unknown).call(modelService)
        absorb(current)
        if (isRecord(current)) model ??= nonEmptyString(current.id)
      } catch {
      }
    }

    const sessionRoute = readSessionRoute(scope['session'])
    provider ??= sessionRoute.provider
    model ??= sessionRoute.model
    sessionId ??= sessionRoute.sessionId
    reasoningEffort ??= sessionRoute.reasoningEffort

    absorb(scope['options'])
    absorb(scope['config'])
    absorb(scope)
    sessionId ??= nonEmptyString(scope['id'])
  }

  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

export function isDeepSeekV41FlashScope(scope: unknown, modelSelection?: unknown): boolean {
  const route = readScopeRoute(scope, modelSelection)
  return isDeepSeekV41Flash(route.model, route.provider)
}

export function isDeepSeekV41FlashSession(session: unknown): boolean {
  const route = readSessionRoute(session)
  return isDeepSeekV41Flash(route.model, route.provider)
}
