import { randomUUID, createHash } from 'node:crypto'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions as NormalizedGenerateOptions } from '../../common/llm-compat.ts'
import { resolveRequestImages, requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { buildResolvedRegionalModelInfo, toRegionalModelInfo } from '../_shared/regional-adapter.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, resolveRetryPolicy, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type PreparedAdapterCall, type ResolvedRetryPolicy, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DIA_MODELS, DIA_REASONING_EFFORTS, type DiaModelId } from '../../../shared/dia-contracts.ts'
import { diaModelOptions, resolveDiaModel } from './model-catalog.ts'
import { DiaCredentialStore, DiaDeviceStore, DiaSettingsStore, type DiaCredentials, type DiaSettings } from './token-store.ts'
import { ensureDiaDevice, type DiaDeviceAccess } from './device-identity.ts'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { DiaTransport } from './transport.ts'
import { buildDiaIncoming, buildDiaWireBody, rewriteDiaToolFrame, sseRaw } from './mapper.ts'
import { createClaudeApiStreamState, processClaudeApiLine, feedClaudeApiPayload, assertClaudeApiStreamComplete } from './stream.ts'
import { API_ORIGIN, CHAT_PATH, KEY_PATH } from './vendor/constants.mjs'
import { DiaError, CODES, classify470 } from './vendor/errors.mjs'
import { createAccountClient, chromeUserAgent } from './vendor/auth.mjs'
import { parseDiaQuota } from './quota.ts'
import { newContext, generateClientKeyPair, sealBody, openErrorBody, parseContextHeader } from './vendor/watchtower.mjs'
import { createSseDecryptor, chatHeaders } from './vendor/client.mjs'
import { createBridgeRewriter } from './vendor/bridge-stream.mjs'
import { createDiaPrintedCallNormalizer, DiaReasoningDisplayFilter } from './printed-calls.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import { clearDiaCooldowns, diaAccountKey as accountKey, diaCooldownRemaining, setDiaCooldown } from './cooldown.ts'

const NO_RETRY: ResolvedRetryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0, retryableCodes: ['RATE_LIMIT'], backoff: { initialDelayMs: 1500, maxDelayMs: 15000, jitterRatio: 0.2 } }, 'dsh-chatgpt-subscription.dia.retry')
const KEY_TTL_MS = 20 * 60_000
const REFRESH_LEAD_MS = 5 * 60_000
const keys = new Map<string, { sessionKey: Buffer; kms: string; at: number }>()
export interface DiaAdapterOptions { fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; attachments?: AttachmentImageReader; transport?: DiaTransport; deviceStore?: DiaDeviceStore }
export interface DiaQuotaResult { quota: import('../../../shared/dia-contracts.ts').DiaQuotaDto; raw: unknown }

function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }
export { diaCooldownRemaining } from './cooldown.ts'
export function clearDiaSessionKeys(): void { keys.clear() }
export function clearDiaRuntimeState(): void { clearDiaCooldowns(); keys.clear() }
function setCooldown(creds: DiaCredentials, kind: 'blocked' | 'counterabuse' | 'banned'): void { setDiaCooldown(creds, kind) }
function asLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  const code = error instanceof DiaError || (error as { code?: unknown })?.code
  const status = (error as { status?: unknown })?.status
  const raw = error instanceof Error ? error.message : String(error)
  if (status === 400 || status === 401) return new LlmError('Dia 登录已失效，请重新完成邮箱登录。', 'AUTH', { cause: error })
  if (code === CODES.UNAUTHORIZED) return new LlmError('Dia 登录已失效，请重新完成邮箱登录。', 'AUTH', { cause: error })
  if (code === CODES.RATE_LIMITED) return new LlmError(raw, 'RATE_LIMIT', { cause: error })
  if (code === CODES.BLOCKED || code === CODES.COUNTERABUSE || code === CODES.BANNED) return new LlmError(raw + ' 已停止且不会自动重试；请等待冷却后手动刷新。', 'PROVIDER_ERROR', { cause: error })
  if (code === CODES.CHROMIUM || code === CODES.NETWORK || code === CODES.TIMEOUT) return new LlmError(raw, 'TRANSPORT', { cause: error })
  return new LlmError(raw || 'Dia request failed.', (code === CODES.UPSTREAM ? 'PROVIDER_ERROR' : 'PROVIDER_ERROR'), { cause: error })
}

export class DiaAdapter extends LlmAdapter {
  private readonly store: DiaCredentialStore
  private readonly settingsStore: DiaSettingsStore
  private readonly deviceStore: DiaDeviceStore
  private readonly transport: DiaTransport
  private readonly attachments: AttachmentImageReader | undefined
  private device: DiaDeviceAccess | null = null
  constructor(store: DiaCredentialStore = new DiaCredentialStore(), settingsStore: DiaSettingsStore = new DiaSettingsStore(), options: DiaAdapterOptions = {}) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.deviceStore = options.deviceStore ?? new DiaDeviceStore()
    this.attachments = options.attachments
    this.transport = options.transport ?? new DiaTransport({ stateDir: options.fetchFn === undefined ? path.join(dshHomeDir(), 'storages', 'dia-runtime') : path.join(dshHomeDir(), 'storages'), ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }) })
  }
  providerInfo(provider: string): LlmProviderInfo { return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) } }
  providerRetryPolicy(): ResolvedRetryPolicy { return NO_RETRY }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) { return requestImageTargetOrOriginal(image) }
  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const [settings, creds] = await Promise.all([this.settingsStore.read(), this.store.read().catch(() => null)])
    if (!settings.enabled || creds === null) return []
    return diaModelOptions(settings).filter(model => model.enabled).map(model => toRegionalModelInfo(provider || PROVIDER_ID, { id: model.id, name: model.name, supportsImages: true }))
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError('Dia model resolution was aborted.', 'ABORTED')
    const entry = resolveDiaModel(model)
    if (entry === undefined) throw new LlmError('Dia has no model named ' + model + '.', 'NOT_FOUND')
    const [settings, creds] = await Promise.all([this.settingsStore.read(), this.store.read().catch(() => null)])
    const allowed = settings.enabledModelIds === null || settings.enabledModelIds.includes(model as DiaModelId)
    if (!settings.enabled || !allowed || creds === null) {
      if (creds === null) throw new LlmError('Dia is not signed in.', 'MISSING_CREDENTIAL')
      throw new LlmError('Dia model is disabled: ' + model, 'NOT_FOUND')
    }
    return buildResolvedRegionalModelInfo({ provider, model, name: entry.name, supportsImages: true, contextWindowOverride: settings.contextWindowOverrides[model], defaultContextWindow: entry.context, declaredMaxOutputTokens: entry.output, efforts: entry.reasoning ? DIA_REASONING_EFFORTS : [], configuredEffort: entry.reasoning ? (settings.defaultReasoningEffort ?? 'medium') : null })
  }
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> { return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) } }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* wrapStreamWithWatchdog((signal, activity) => this.requestStream(normalizeGenerateOptions(options) as NormalizedGenerateOptions, signal, activity), options.signal, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE, PROVIDER_NAME)
  }
  private async deviceIdentity(): Promise<DiaDeviceAccess> { this.device ??= await ensureDiaDevice(this.deviceStore); return this.device }
  private async credentials(signal?: AbortSignal): Promise<DiaCredentials> {
    let creds: DiaCredentials | null
    try { creds = await this.store.read() } catch (error) { throw new LlmError('无法读取 Dia 加密凭据：' + (error instanceof Error ? error.message : String(error)), 'MISSING_CREDENTIAL', { cause: error }) }
    if (creds === null) throw new LlmError('Dia 尚未登录；请先在 Dia 设置卡完成邮箱登录。', 'MISSING_CREDENTIAL')
    if (creds.expiresAt > Date.now() + REFRESH_LEAD_MS) return creds
    const device = await this.deviceIdentity()
    try {
      const client = createAccountClient({ transport: this.transport, device })
      const refreshed = await client.refresh(creds.refreshToken, { email: creds.email, signal })
      const next: DiaCredentials = { ...creds, accessToken: refreshed.access, refreshToken: refreshed.refresh || creds.refreshToken, expiresAt: refreshed.expires, email: refreshed.email || creds.email, accountUuid: refreshed.userId || creds.accountUuid }
      keys.delete(digest(creds.accessToken))
      await this.store.write(next)
      return next
    } catch (error) { keys.delete(digest(creds.accessToken)); throw asLlmError(error) }
  }
  async quota(signal?: AbortSignal): Promise<DiaQuotaResult> {
    const creds = await this.credentials(signal)
    const device = await this.deviceIdentity()
    const { accountHeaders } = await import('./vendor/auth.mjs')
    let response: Response
    try { response = await this.transport.fetch('https://account.diabrowser.engineering/subscription/v2/usage', { method: 'POST', headers: accountHeaders({ token: creds.accessToken, deviceHeader: device.signedHeader() }), body: '{}', signal }) }
    catch (error) { throw asLlmError(error) }
    const text = await response.text().catch(() => '')
    if (!response.ok) {
      if (response.status === 470) setCooldown(creds, classify470(text) === 'banned' ? 'banned' : 'counterabuse')
      else if (response.status === 403) setCooldown(creds, 'blocked')
      throw asLlmError(new DiaError('Dia 额度接口请求失败。', { status: response.status, code: response.status === 401 ? CODES.UNAUTHORIZED : response.status === 429 ? CODES.RATE_LIMITED : response.status === 470 ? CODES.COUNTERABUSE : response.status === 403 ? CODES.BLOCKED : CODES.UPSTREAM }))
    }
    let body: unknown; try { body = JSON.parse(text) } catch { throw new LlmError('Dia 额度接口返回了非 JSON。', 'PROVIDER_ERROR') }
    return { quota: parseDiaQuota(body, Date.now()), raw: body }
  }

  /** Force a fresh key exchange (never a chat turn) and keep failures as a safe DTO. */
  async testConnection(model: string = DIA_MODELS[0].id): Promise<{ ok: boolean; message: string; model: string }> {
    let account: DiaCredentials | null = null
    try {
      const creds = await this.credentials()
      account = creds
      const remaining = diaCooldownRemaining(accountKey(creds))
      if (remaining > 0) return { ok: false, message: 'Dia 上游风控冷却中，还需等待约 ' + Math.ceil(remaining / 1000) + ' 秒；冷却期间不会发送请求。', model }
      const device = await this.deviceIdentity()
      keys.delete(digest(creds.accessToken))
      await this.sessionKey(creds.accessToken, device)
      return { ok: true, message: 'Dia 密钥交换成功，未发送聊天请求。', model }
    } catch (error) {
      const mapped = asLlmError(error)
      const raw = (mapped as { cause?: unknown }).cause ?? error
      const rawCode = (raw as { code?: unknown })?.code
      const rawStatus = (raw as { status?: unknown })?.status
      if (account !== null && (rawStatus === 470 || rawCode === CODES.COUNTERABUSE || rawCode === CODES.BANNED)) setCooldown(account, rawCode === CODES.BANNED ? 'banned' : 'counterabuse')
      else if (account !== null && (rawStatus === 403 || rawCode === CODES.BLOCKED)) setCooldown(account, 'blocked')
      const message = mapped.code === 'AUTH' || mapped.code === 'MISSING_CREDENTIAL'
        ? 'Dia 尚未登录或登录已失效，请重新登录。'
        : mapped.code === 'RATE_LIMIT' ? 'Dia 请求正在冷却或已被限流，请稍后重试。'
          : 'Dia 连接测试失败，请稍后重试。'
      return { ok: false, message, model }
    }
  }
  private async sessionKey(token: string, device: DiaDeviceAccess): Promise<{ sessionKey: Buffer; kms: string }> {
    const id = digest(token); const cached = keys.get(id)
    if (cached !== undefined && Date.now() - cached.at < KEY_TTL_MS) return cached
    const pair = generateClientKeyPair()
    let response: Response
    try { response = await this.transport.fetch(API_ORIGIN + KEY_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'User-Agent': chromeUserAgent(), 'X-Client-Version': 'Dia Windows 1.9.0 (292)', 'X-Dia-Device-Id': device.signedHeader() }, body: JSON.stringify({ clientPublicKey: pair.publicKey.toString('base64') }) }) }
    catch (error) { throw asLlmError(error) }
    const text = await response.text().catch(() => '')
    if (!response.ok) throw asLlmError(new DiaError('Dia 密钥协商请求失败。', { status: response.status, code: response.status === 401 ? CODES.UNAUTHORIZED : response.status === 403 ? CODES.BLOCKED : response.status === 470 ? CODES.COUNTERABUSE : response.status === 429 ? CODES.RATE_LIMITED : CODES.UPSTREAM }))
    let body: any; try { body = JSON.parse(text) } catch { throw new LlmError('Dia 密钥协商返回了非 JSON。', 'PROVIDER_ERROR') }
    const node = body?.result && typeof body.result === 'object' ? body.result : body
    if (typeof node?.serverEphemeralPublicKey !== 'string' || typeof node?.encryptedSharedSecret !== 'string') throw new LlmError('Dia 密钥协商回包缺字段。', 'PROVIDER_ERROR')
    let sessionKey: Buffer
    try { sessionKey = pair.finish(Buffer.from(node.serverEphemeralPublicKey, 'base64')) } catch (error) { throw new LlmError('Dia 会话密钥派生失败。', 'PROVIDER_ERROR', { cause: error }) }
    const entry = { sessionKey, kms: node.encryptedSharedSecret, at: Date.now() }; keys.set(id, entry); return entry
  }
  private async *requestStream(options: NormalizedGenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const settings: DiaSettings = await this.settingsStore.read()
    const entry = resolveDiaModel(options.model)
    if (entry === undefined) throw new LlmError('Dia has no model named ' + options.model + '.', 'NOT_FOUND')
    if (!settings.enabled || (settings.enabledModelIds !== null && !settings.enabledModelIds.includes(options.model as DiaModelId))) throw new LlmError('Dia model is disabled: ' + options.model, 'NOT_FOUND')
    const creds = await this.credentials(signal)
    const remaining = diaCooldownRemaining(accountKey(creds))
    if (remaining > 0) throw new LlmError('Dia 风控冷却中，还需等待约 ' + Math.ceil(remaining / 1000) + ' 秒；冷却期内不会发送请求。', 'RATE_LIMIT')
    const device = await this.deviceIdentity()
    const images = await resolveRequestImages(options, this.attachments, signal)
    const built = buildDiaIncoming(options, images, settings.defaultReasoningEffort)
    const sessionId = options.sessionId ?? randomUUID()
    const payload = buildDiaWireBody(built.incoming, entry.id, { telemetryId: device.telemetryId, sessionId, accountUuid: creds.accountUuid })
    let session: { sessionKey: Buffer; kms: string }
    try { session = await this.sessionKey(creds.accessToken, device) }
    catch (error) { throw asLlmError(error) }
    const context = newContext()
    const wire = sealBody(Buffer.from(JSON.stringify(payload), 'utf8'), session.sessionKey, context, CHAT_PATH)
    let response: Response
    try {
      response = await this.transport.fetch(API_ORIGIN + CHAT_PATH, { method: 'POST', headers: chatHeaders({ token: creds.accessToken, deviceHeader: device.signedHeader(), context, kms: session.kms, messageId: randomUUID().toUpperCase(), sessionId }), body: wire, signal })
    } catch (error) { keys.delete(digest(creds.accessToken)); throw asLlmError(error) }
    activity?.pulse()
    if (!response.ok) {
      let text = await response.text().catch(() => '')
      if (response.status !== 401 && !/^\s*[{[]/.test(text) && text.trim().length > 24) {
        const plain = openErrorBody(text, session.sessionKey, context, { path: CHAT_PATH, status: String(response.status) }); if (plain !== null) text = plain.toString('utf8')
      }
      if (response.status === 470) { const kind = classify470(text) === 'banned' ? 'banned' : 'counterabuse'; setCooldown(creds, kind); keys.delete(digest(creds.accessToken)) }
      else if (response.status === 403) { setCooldown(creds, 'blocked'); keys.delete(digest(creds.accessToken)) }
      const detail = text
      if (response.status === 401) throw new LlmError('Dia 登录已失效，请重新登录。', 'AUTH')
      if (response.status === 429) throw new LlmError('Dia 上游限流，请稍后重试。', 'RATE_LIMIT')
      if (response.status === 400 && /context|too long|token limit|maximum.*token/i.test(detail)) throw new LlmError('Dia context window exceeded.', 'CONTEXT_OVERFLOW')
      if (response.status === 403) throw new LlmError('Dia 请求被上游风控或出口拦截（403），已停止且不会自动重试；请等待冷却后再手动尝试。', 'PROVIDER_ERROR')
      if (response.status === 470) throw new LlmError('Dia 判定请求可疑（470 ' + classify470(text) + '），已进入冷却且不会自动重试；请等待冷却后再手动尝试。', 'PROVIDER_ERROR')
      if (response.status >= 500) throw new LlmError('Dia 上游服务暂时不可用，请稍后重试。', 'SERVER_ERROR')
      throw new LlmError('Dia 请求失败，请稍后重试。', 'PROVIDER_ERROR')
    }
    // The pre-request guard already removed any expired cooldown; a live entry blocks every account request.
    const state = createClaudeApiStreamState(entry.id)
    let lineBuffer = ''
    const display = new DiaReasoningDisplayFilter()
    const feedRaw = (text: string): StreamChunk[] => {
      lineBuffer += text; const chunks: StreamChunk[] = []
      for (;;) { const index = lineBuffer.indexOf('\n'); if (index < 0) break; const line = lineBuffer.slice(0, index); lineBuffer = lineBuffer.slice(index + 1); chunks.push(...processClaudeApiLine(line, state)); if (state.finished) return chunks }
      return chunks
    }
    const feed = (text: string): StreamChunk[] => display.filter(feedRaw(text))
    const rewriter = built.bridged ? createBridgeRewriter({ fallbackModel: entry.id }) : null
    const printed = rewriter !== null ? createDiaPrintedCallNormalizer(built.toolAliases) : null
    const normalizePrintedFrame = (frame: { event: string; json: string }): { event: string; json: string } => {
      if (printed === null || frame.event !== 'content_block_delta') return frame
      try {
        const data = JSON.parse(frame.json) as { index?: number; delta?: { type?: string; text?: string } }
        if (data.delta?.type !== 'text_delta' || typeof data.delta.text !== 'string') return frame
        const text = printed.push(data.delta.text)
        return text === data.delta.text ? frame : { event: frame.event, json: JSON.stringify({ ...data, delta: { ...data.delta, text } }) }
      } catch { return frame }
    }
    const consume = (frames: Array<{ event: string; json: string }>): StreamChunk[] => {
      const out: StreamChunk[] = []
      for (const rawFrame of frames) {
        const frame = rewriteDiaToolFrame(rawFrame, built.toolAliases)
        const normalized = normalizePrintedFrame(frame)
        if (rewriter !== null) { for (const piece of rewriter.push(normalized)) out.push(...feed(piece)) }
        else out.push(...feed(sseRaw(normalized.event, normalized.json)))
      }
      return out
    }
    const encryptedFlag = String(response.headers.get('x-response-encrypted') || '').toLowerCase()
    try {
      if (encryptedFlag === 'false') {
        const raw = await response.text(); for (const chunk of feed(raw.split('\r\n').join('\n'))) yield chunk
      } else if (response.body === null) throw new LlmError('Dia 没有返回响应流。', 'PROVIDER_ERROR')
      else {
        const headerContext = response.headers.get('x-bcny-encryption-context'); let responseContext = context
        if (headerContext !== null) { try { responseContext = parseContextHeader(headerContext) ?? context } catch { throw new LlmError('Dia 响应的加密上下文无法解析。', 'PROVIDER_ERROR') } }
        const decryptor = createSseDecryptor({ sessionKey: session.sessionKey, context: responseContext, path: CHAT_PATH })
        const reader = response.body.getReader(); const decoder = new TextDecoder()
        for (;;) {
          if (signal.aborted) throw new LlmError('Dia request was aborted.', 'ABORTED')
          const { value, done } = await reader.read(); if (done) break
          for (const chunk of consume(decryptor.push(decoder.decode(value, { stream: true })))) yield chunk
        }
        for (const chunk of consume(decryptor.push(decoder.decode()))) yield chunk
        if (printed !== null) { const rest = printed.finish(); if (rest !== '') { const frame = { event: 'content_block_delta', json: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: rest } }) }; for (const piece of rewriter!.push(frame)) for (const chunk of feed(piece)) yield chunk } }
        if (rewriter !== null) for (const piece of rewriter.finish()) for (const chunk of feed(piece)) yield chunk
      }
      if (lineBuffer.trim() !== '') for (const chunk of feed('\n')) yield chunk
      if (!state.finished) {
        const empty = state.sawMessageStart && state.blocks.length === 0 && state.openText.size === 0 && state.tools.size === 0 && state.thinking.size === 0
        if (empty) for (const chunk of display.filter(feedClaudeApiPayload(state, { type: 'message_stop' }))) yield chunk
        else { assertClaudeApiStreamComplete(state); for (const chunk of display.filter(feedClaudeApiPayload(state, { type: 'message_stop' }))) yield chunk }
      }
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (signal.aborted) throw new LlmError('Dia request was aborted.', 'ABORTED', { cause: error })
      throw new LlmError('Dia 响应流读取或解密失败。', 'TRANSPORT', { cause: error })
    }
  }
}

export { parseDiaQuota } from './quota.ts'
export { PROVIDER_ID, PROVIDER_NAME }
