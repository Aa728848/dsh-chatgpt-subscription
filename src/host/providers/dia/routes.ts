import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DIA_MODELS, DIA_PROVIDER_ID, DIA_ROUTE_PREFIX, isDiaReasoningEffort, type DiaConnectionDto, type DiaLoginBeginDto, type DiaLoginCompleteDto, type DiaModelId, type DiaReasoningEffort, type DiaStatusDto } from '../../../shared/dia-contracts.ts'
import { dshHomeDir } from '../../common/home.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { parseCommonSettingsPatch, readRequestJson, readRouteOption, rejectCrossOrigin as crossOrigin, sendJson, sendMethodNotAllowed as methodNotAllowed } from '../../common/route-http.ts'
import { DiaAdapter, clearDiaSessionKeys } from './adapter.ts'
import { diaAccountKey, diaCooldownRemaining, setDiaCooldown, type DiaCooldownKind } from './cooldown.ts'
import { ensureDiaDevice } from './device-identity.ts'
import { diaModelOptions } from './model-catalog.ts'
import { DiaQuotaManager, type DiaQuotaManager as DiaQuotaManagerType } from './quota.ts'
import { DiaCredentialStore, DiaDeviceStore, DiaSettingsStore, type DiaSettings, type DiaSettingsPatch } from './token-store.ts'
import { DiaTransport } from './transport.ts'
import { createAccountClient, parseCallbackInput } from './vendor/auth.mjs'
import { API_ORIGIN, AUTH_ORIGIN, CLIENT_VERSION } from './vendor/constants.mjs'
import { CODES, DiaError } from './vendor/errors.mjs'

const KNOWN_MODEL_IDS = new Set<string>(DIA_MODELS.map(model => model.id))

class DiaRouteInputError extends Error {}
function invalid(message: string): never { throw new DiaRouteInputError(message) }

/** Only messages constructed here or fixed code-based messages cross the HTTP boundary. */
function safeRouteError(error: unknown): string {
  if (error instanceof DiaRouteInputError) return error.message
  if (error instanceof DiaError) {
    if (error.code === CODES.BAD_REQUEST) return '请求参数无效，请检查后重试。'
    if (error.code === CODES.UNAUTHORIZED) return 'Dia 登录未完成或登录已失效，请重新登录。'
    if (error.code === CODES.COUNTERABUSE || error.code === CODES.BANNED || error.code === CODES.BLOCKED) return 'Dia 账号请求触发上游风控，已暂停该账号后续请求；请停止重试并等待冷却结束。'
    if (error.code === CODES.RATE_LIMITED) return 'Dia 请求已被限流，请稍后重试。'
    return 'Dia 账号服务暂时不可用，请稍后重试。'
  }
  if (error instanceof LlmError) {
    if (error.code === 'MISSING_CREDENTIAL' || error.code === 'AUTH') return 'Dia 尚未登录或登录已失效，请重新登录。'
    if (error.code === 'RATE_LIMIT') return 'Dia 请求正在冷却或已被限流，请稍后重试。'
    return 'Dia 请求失败，请稍后重试。'
  }
  if (error instanceof Error && /^Dia 未登录/.test(error.message)) return error.message
  return 'Dia 请求失败，请稍后重试。'
}

/** Validate one settings patch; null only travels on the wire and deletes a stored context override. */
export function parseDiaSettingsUpdate(body: Record<string, unknown>): DiaSettingsPatch {
  try {
    return parseCommonSettingsPatch<DiaReasoningEffort>(body, {
      knownModelIds: () => KNOWN_MODEL_IDS,
      maxContextWindow: 10_000_000,
      isReasoningEffort: isDiaReasoningEffort,
    }) as DiaSettingsPatch
  } catch (error) {
    invalid(error instanceof Error ? error.message : 'Dia 设置参数无效。')
  }
}

function riskKind(error: unknown): DiaCooldownKind | null {
  if (!(error instanceof DiaError)) return null
  if (error.code === CODES.BANNED) return 'banned'
  if (error.code === CODES.COUNTERABUSE) return 'counterabuse'
  if (error.code === CODES.BLOCKED) return 'blocked'
  return null
}

function stopDuringCooldown(email: string, now: () => number): void {
  const remaining = diaCooldownRemaining(diaAccountKey({ email }), now())
  if (remaining > 0) invalid('Dia 账号正处于风控冷却，还需等待约 ' + Math.ceil(remaining / 1000) + ' 秒；冷却期间不会发送登录或续期请求。')
}

export interface DiaRouteOptions {
  credentials?: DiaCredentialStore
  settingsStore?: DiaSettingsStore
  deviceStore?: DiaDeviceStore
  transport?: DiaTransport
  adapter?: DiaAdapter
  quotaManager?: DiaQuotaManagerType
  fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  now?: () => number
}

export type DiaRoutesOptions = DiaRouteOptions

/** Mount all Dia settings routes; state-changing methods require an exact same-origin request. */
export function registerDiaRoutes(ctx: Context, options: DiaRouteOptions = {}): () => void {
  const credentials = options.credentials ?? new DiaCredentialStore()
  const settingsStore = options.settingsStore ?? new DiaSettingsStore()
  const deviceStore = options.deviceStore ?? new DiaDeviceStore()
  const now = options.now ?? (() => Date.now())
  const transport = options.transport ?? new DiaTransport({
    stateDir: path.join(dshHomeDir(), 'storages', 'dia-runtime'),
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
  const adapter = options.adapter ?? new DiaAdapter(credentials, settingsStore, {
    transport, deviceStore, ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
  const quota = options.quotaManager ?? new DiaQuotaManager(credentials, deviceStore, transport, { now })

  const status = async (quotaOverride?: import('../../../shared/dia-contracts.ts').DiaQuotaDto): Promise<DiaStatusDto> => {
    const [settings, creds] = await Promise.all([settingsStore.read(), credentials.read().catch(() => null)])
    return {
      providerId: DIA_PROVIDER_ID,
      enabled: settings.enabled,
      authenticated: creds !== null,
      hasCredentials: creds !== null,
      email: creds?.email ?? null,
      expiresAt: creds?.expiresAt ?? null,
      storagePath: credentials.path(),
      models: diaModelOptions(settings),
      defaultReasoningEffort: settings.defaultReasoningEffort ?? null,
      contextWindowOverrides: settings.contextWindowOverrides ?? {},
      ...(creds === null || diaCooldownRemaining(diaAccountKey(creds), now()) <= 0 ? {} : { cooldownUntil: now() + diaCooldownRemaining(diaAccountKey(creds), now()) }),
      quota: quotaOverride ?? quota.peek(creds),
      quotaSupported: true,
      serving: readRouteOption(options.serving, true),
      conflict: readRouteOption(options.conflict, null),
    }
  }

  return ctx.webServer.register({
    kind: 'prefix', path: DIA_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const route = pathname === DIA_ROUTE_PREFIX ? '' : pathname.slice(DIA_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (route === '' || route === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (route === 'quota') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const dto = await quota.refresh()
          return sendJson(response, 200, { ok: true, value: await status(dto) })
        }
        if (route === 'settings') {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await status() })
          if (method !== 'POST' && method !== 'PATCH') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const patch = parseDiaSettingsUpdate(await readRequestJson(request))
          await settingsStore.updateSettings(patch)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (route === 'logout') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          await credentials.delete()
          clearDiaSessionKeys()
          quota.clear()
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (route === 'login/begin') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readRequestJson(request)
          const email = typeof body.email === 'string' ? body.email.trim() : ''
          if (email === '' || !email.includes('@') || email.length > 320) invalid('请输入有效的 Dia 账号邮箱。')
          stopDuringCooldown(email, now)
          const device = await ensureDiaDevice(deviceStore)
          let begun
          try { begun = await createAccountClient({ transport, device }).beginSso(email) }
          catch (error) { const kind = riskKind(error); if (kind !== null) setDiaCooldown({ email }, kind, now()); throw error }
          if (typeof begun.redirectUrl !== 'string' || begun.redirectUrl === '') throw new Error('Missing redirectUrl')
          const dto: DiaLoginBeginDto = { email: begun.email || email, redirectUrl: begun.redirectUrl, state: begun.state || '' }
          return sendJson(response, 200, { ok: true, value: dto })
        }
        if (route === 'login/complete') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readRequestJson(request) as unknown as Partial<DiaLoginCompleteDto>
          const email = typeof body.email === 'string' ? body.email.trim() : ''
          if (email === '' || !email.includes('@') || email.length > 320) invalid('请输入有效的 Dia 账号邮箱。')
          const input = typeof body.input === 'string' ? body.input : ''
          if (input.trim() === '') invalid('请粘贴登录回调地址或授权码。')
          if (input.length > 32 * 1024) invalid('登录回调输入过长。')
          stopDuringCooldown(email, now)
          const fallbackState = typeof body.state === 'string' ? body.state : ''
          const { code, state: callbackState } = parseCallbackInput(input, fallbackState)
          if (code === '') invalid('登录回调里没有找到授权码。')
          const device = await ensureDiaDevice(deviceStore)
          let completed
          try { completed = await createAccountClient({ transport, device }).completeSso({ email, code, state: callbackState }) }
          catch (error) { const kind = riskKind(error); if (kind !== null) setDiaCooldown({ email }, kind, now()); throw error }
          await credentials.write({
            accessToken: completed.access,
            refreshToken: completed.refresh,
            expiresAt: completed.expires,
            email: completed.email || email,
            accountUuid: completed.userId || '',
            authenticatedAt: now(),
          })
          clearDiaSessionKeys()
          quota.clear()
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: { ok: true, message: 'Dia 登录成功。', status: await status() } })
        }
        if (route === 'connection/test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const settings: DiaSettings = await settingsStore.read()
          const chosen = diaModelOptions(settings).find(model => model.enabled)?.id ?? DIA_MODELS[0].id
          let result: DiaConnectionDto
          try { result = await adapter.testConnection(chosen) } catch { result = { ok: false, message: 'Dia 连接测试失败，请稍后重试。', model: chosen } }
          return sendJson(response, 200, { ok: true, value: result })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: safeRouteError(error) })
      }
    },
  })
}

export function createDiaRoutes(ctx: Context, options: DiaRouteOptions = {}): () => void { return registerDiaRoutes(ctx, options) }
export { API_ORIGIN, AUTH_ORIGIN, CLIENT_VERSION }
