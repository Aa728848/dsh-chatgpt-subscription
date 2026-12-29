/** DSH LlmAdapter for Doubao Work, reusing the shared single-key adapter shell. */
import {
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
} from '@deepseek-ai/dsh-llm'
import {
  SingleKeyChatAdapter,
  createSingleKeyAdapterRuntime,
  type SingleKeyAdapterDriver,
  type SingleKeyAdapterOptions,
  type SingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { readStreamLines } from '../../common/sse-reader.ts'
import type { StreamTimingRecord } from '../../common/stream-timing.ts'
import {
  collectRequestImageBlocks,
  imageBlockToInline,
  resolveRequestImages,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { DoubaoWorkReasoningEffort, DoubaoWorkSettingsDto } from '../../../shared/doubao-work-contracts.ts'
import {
  DOUBAO_WORK_FALLBACK_MODELS,
  type DoubaoWorkModelEntry,
} from './model-catalog.ts'
import {
  DOUBAO_WORK_RATE_LIMIT_COOLDOWN_MS,
  DoubaoWorkClient,
  hasDoubaoWorkExplicitZeroRetryAfter,
  isDoubaoWorkAuthFailure,
  isDoubaoWorkRateLimitFailure,
  type DoubaoWorkFetch,
} from './client.ts'
import { hasDoubaoWorkImageExplicitZeroRetryAfter } from './image-upload.ts'
import type { DoubaoWorkAccountLease, DoubaoWorkAccountPool } from './account-pool.ts'
import {
  assertDoubaoWorkStreamComplete,
  buildDoubaoWorkRequest,
  closeDoubaoWorkStream,
  createDoubaoWorkStreamState,
  flushDoubaoWorkSse,
  processDoubaoWorkSseLine,
  takeNextDoubaoWorkHandoff,
} from './mapper.ts'
import { PROVIDER_ID, PROVIDER_NAME, STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS } from './types.ts'
import { doubaoWorkText } from './messages.ts'
import type {
  DoubaoWorkImageAttachment,
  DoubaoWorkImageInput,
  DoubaoWorkImageMediaType,
} from './image-upload.ts'

export type DoubaoWorkAdapterSettings = Pick<
  DoubaoWorkSettingsDto,
  'enabled' | 'enabledModelIds' | 'contextWindowOverrides' | 'defaultReasoningEffort'
>

export interface DoubaoWorkAdapterOptions {
  readonly pool: DoubaoWorkAccountPool
  readonly readSettings: () => Promise<DoubaoWorkAdapterSettings>
  /** Catalog selection owned by the integration layer (live > snapshot > bundled). */
  readonly readCatalog?: () => Promise<readonly DoubaoWorkModelEntry[]>
  readonly client?: DoubaoWorkClient
  readonly fetchFn?: DoubaoWorkFetch
  readonly runtime?: SingleKeyAdapterRuntime
  readonly timing?: (record: StreamTimingRecord) => void
  /**
   * Internal rollout switch for the captured Work image protocol. Leave absent in
   * production until the live probe has verified uploads and chat attachments.
   */
  readonly enableImageUpload?: boolean
}

const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024
const MAX_IMAGE_UPLOAD_BASE64_CHARS = Math.ceil(MAX_IMAGE_UPLOAD_BYTES / 3) * 4
const MAX_IMAGE_UPLOAD_EDGE = 16384
const IMAGE_UPLOAD_INVALID_MESSAGE =
  'Doubao Work accepts only PNG, JPEG, or WebP images up to 20 MiB and 16384 pixels per side.'
const IMAGE_UPLOAD_UNREADABLE_MESSAGE =
  'Doubao Work could not read an image in this request; reattach it or remove it before retrying.'

type SupportedUploadMediaType = DoubaoWorkImageMediaType

interface UploadImageDimensions {
  readonly width: number
  readonly height: number
}

interface DetectedUploadImage extends UploadImageDimensions {
  readonly mediaType: SupportedUploadMediaType
  readonly extension: '.png' | '.jpg' | '.webp'
}

function invalidUploadImage(): LlmError {
  return new LlmError(IMAGE_UPLOAD_INVALID_MESSAGE, 'INVALID_REQUEST')
}

function inputModalities(enableImageUpload: boolean): Array<'text' | 'image'> {
  return enableImageUpload ? ['text', 'image'] : ['text']
}

/** Validate the outbound bytes before taking an account lease; the uploader repeats this at its own boundary. */
function decodePreparedImage(value: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IMAGE_UPLOAD_BASE64_CHARS
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalidUploadImage()
  const compact = value.replace(/=+$/, '')
  if (compact.length % 4 === 1) throw invalidUploadImage()
  const padded = compact + '='.repeat((4 - compact.length % 4) % 4)
  if (value.includes('=') && (value.length % 4 !== 0 || value !== padded)) throw invalidUploadImage()
  const bytes = Buffer.from(padded, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_UPLOAD_BYTES || bytes.toString('base64') !== padded) {
    throw invalidUploadImage()
  }
  return bytes
}

function pngUploadDimensions(bytes: Uint8Array): UploadImageDimensions | undefined {
  if (bytes.length < 24
    || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47
    || bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
    || Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).readUInt32BE(8) !== 13
    || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return undefined
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.readUInt32BE(16), height: view.readUInt32BE(20) }
}

const JPEG_UPLOAD_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

function jpegUploadDimensions(bytes: Uint8Array): UploadImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) return undefined
    const marker = bytes[offset]!
    offset += 1
    if (marker === 0xd9 || marker === 0xda) return undefined
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) return undefined
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (length < 2 || offset + length > bytes.length) return undefined
    if (JPEG_UPLOAD_SOF_MARKERS.has(marker)) {
      if (length < 7) return undefined
      return {
        height: (bytes[offset + 3]! << 8) | bytes[offset + 4]!,
        width: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
      }
    }
    offset += length
  }
  return undefined
}

function uint24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)
}

function webpUploadDimensions(bytes: Uint8Array): UploadImageDimensions | undefined {
  if (bytes.length < 20
    || bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46
    || bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) {
    return undefined
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunkSize = view.readUInt32LE(16)
  if (20 + chunkSize > bytes.length) return undefined
  const kind = view.toString('ascii', 12, 16)
  if (kind === 'VP8X') {
    if (chunkSize < 10) return undefined
    return { width: uint24le(bytes, 24) + 1, height: uint24le(bytes, 27) + 1 }
  }
  if (kind === 'VP8L') {
    if (chunkSize < 5 || bytes[20] !== 0x2f) return undefined
    const bits = view.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (kind === 'VP8 ') {
    if (chunkSize < 10 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined
    return {
      width: view.readUInt16LE(26) & 0x3fff,
      height: view.readUInt16LE(28) & 0x3fff,
    }
  }
  return undefined
}

function detectPreparedImage(bytes: Uint8Array): DetectedUploadImage | undefined {
  const png = pngUploadDimensions(bytes)
  if (png !== undefined) return { ...png, mediaType: 'image/png', extension: '.png' }
  const jpeg = jpegUploadDimensions(bytes)
  if (jpeg !== undefined) return { ...jpeg, mediaType: 'image/jpeg', extension: '.jpg' }
  const webp = webpUploadDimensions(bytes)
  if (webp !== undefined) return { ...webp, mediaType: 'image/webp', extension: '.webp' }
  return undefined
}

function preparedImageInput(
  block: Record<string, unknown>,
  index: number,
  images: ResolvedRequestImages,
): DoubaoWorkImageInput {
  const inline = imageBlockToInline(block, images)
  if (inline === undefined) {
    throw new LlmError(IMAGE_UPLOAD_UNREADABLE_MESSAGE, 'INVALID_REQUEST')
  }
  if (inline.mediaType !== 'image/png' && inline.mediaType !== 'image/jpeg' && inline.mediaType !== 'image/webp') {
    throw invalidUploadImage()
  }
  const bytes = decodePreparedImage(inline.data)
  const detected = detectPreparedImage(bytes)
  if (detected === undefined || detected.mediaType !== inline.mediaType
    || detected.width < 1 || detected.height < 1
    || detected.width > MAX_IMAGE_UPLOAD_EDGE || detected.height > MAX_IMAGE_UPLOAD_EDGE) {
    throw invalidUploadImage()
  }
  return {
    mediaType: detected.mediaType,
    base64: bytes.toString('base64'),
    name: `image-${index + 1}${detected.extension}`,
  }
}

/** Resolve every image, including nested tool results, before any account is leased. */
async function prepareRequestImages(
  request: ReturnType<typeof normalizeGenerateOptions>,
  attachments: SingleKeyAdapterOptions['attachments'],
  signal: AbortSignal,
): Promise<readonly DoubaoWorkImageInput[]> {
  let images: ResolvedRequestImages
  try {
    images = await resolveRequestImages(request, attachments, signal)
  } catch (error) {
    if (signal.aborted || (error instanceof LlmError && error.code === 'ABORTED')) {
      throw new LlmError(doubaoWorkText('adapter.requestAborted'), 'ABORTED', { cause: error })
    }
    throw error
  }
  return request.messages.flatMap(message => collectRequestImageBlocks(message.content))
    .map((block, index) => preparedImageInput(block, index, images))
}

function catalogOf(options: DoubaoWorkAdapterOptions): Promise<readonly DoubaoWorkModelEntry[]> {
  return options.readCatalog === undefined
    ? Promise.resolve(DOUBAO_WORK_FALLBACK_MODELS)
    : options.readCatalog()
}

function selectedModels(
  settings: DoubaoWorkAdapterSettings,
  catalog: readonly DoubaoWorkModelEntry[],
): readonly DoubaoWorkModelEntry[] {
  if (settings.enabledModelIds === null) return catalog
  const selected = new Set(settings.enabledModelIds)
  return catalog.filter(entry => selected.has(entry.id))
}

/** Resolve only an exact id/wire id in the current catalog; never a stale or fallback row. */
function findCatalogModel(
  catalog: readonly DoubaoWorkModelEntry[],
  model: string | undefined,
): DoubaoWorkModelEntry | undefined {
  if (model === undefined || typeof model !== 'string') return undefined
  return catalog.find(item => item.id === model)
    ?? catalog.find(item => item.id === model.trim())
    ?? catalog.find(item => item.wireId === model)
}

function retryableBeforeStream(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false
  // A generic 5xx/transport failure may be a length problem; never hide it by
  // switching accounts. Only credential and explicit rate-limit refusals rotate.
  return error.code === 'AUTH' || error.code === 'RATE_LIMIT'
}

function preferredEffort(settings: DoubaoWorkAdapterSettings, entry: DoubaoWorkModelEntry): DoubaoWorkReasoningEffort | undefined {
  const configured = settings.defaultReasoningEffort
  if (configured !== null && entry.reasoningEfforts.includes(configured)) return configured
  return entry.defaultReasoningEffort ?? undefined
}

function makeDriver(
  options: DoubaoWorkAdapterOptions,
  runtime: SingleKeyAdapterRuntime,
): SingleKeyAdapterDriver {
  const pool = options.pool
  const client = options.client ?? new DoubaoWorkClient({
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
  return {
    providerName: PROVIDER_NAME,
    retryPolicy: runtime.retryPolicy,
    async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
      const settings = await options.readSettings()
      if (!settings.enabled) return []
      const data = await pool.read().catch(() => null)
      if (data === null || data.accounts.length === 0) return []
      const catalog = await catalogOf(options)
      return selectedModels(settings, catalog).map(entry => ({
        provider: provider || PROVIDER_ID,
        id: entry.id,
        name: entry.name,
        inputModalities: inputModalities(options.enableImageUpload === true),
      }))
    },
    async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
      if (signal?.aborted) throw new LlmError(doubaoWorkText('adapter.resolveAborted'), 'ABORTED')
      const settings = await options.readSettings()
      const catalog = await catalogOf(options)
      const entry = findCatalogModel(catalog, model)
      if (entry === undefined) throw new LlmError(doubaoWorkText('adapter.modelNotFound', { model }), 'INVALID_REQUEST')
      const contextWindow = settings.contextWindowOverrides[entry.id] === undefined
        ? entry.defaultContextWindow
        : Math.max(1, Math.min(settings.contextWindowOverrides[entry.id]!, entry.maxContextWindow))
      const configured = preferredEffort(settings, entry)
      const defaultEffort = configured !== undefined && entry.reasoningEfforts.includes(configured)
        ? ReasoningEffortId(configured) : undefined
      return {
        provider,
        id: model,
        name: entry.name,
        inputModalities: inputModalities(options.enableImageUpload === true),
        toolUpdate: 'in-history',
        context: { contextWindow },
        ...outputReservation(contextWindow, entry.maxOutputTokens),
        ...(entry.reasoningEfforts.length === 0 ? {} : {
          reasoning: {
            efforts: entry.reasoningEfforts.map(effort => ({
              id: ReasoningEffortId(effort), name: effort,
            })),
            ...(defaultEffort === undefined ? {} : { defaultEffort }),
          },
        }),
      }
    },
    async *requestStream(
      requestOptions: GenerateOptions,
      signal: AbortSignal,
      adapterOptions: SingleKeyAdapterOptions,
      activity?: StreamActivity,
    ): AsyncGenerator<import('../../common/llm-compat.ts').StreamChunk> {
      const settings = await options.readSettings()
      if (!settings.enabled) throw new LlmError(doubaoWorkText('adapter.disabled'), 'INVALID_REQUEST')
      const catalog = await catalogOf(options)
      const entry = findCatalogModel(catalog, requestOptions.model)
      if (entry === undefined) throw new LlmError(doubaoWorkText('adapter.modelNotFound', { model: requestOptions.model }), 'INVALID_REQUEST')
      const normalized = normalizeGenerateOptions(requestOptions)
      const tried = new Set<string>()
      let attempts = 0
      let lease: DoubaoWorkAccountLease | undefined
      let response: Response | undefined
      let built: ReturnType<typeof buildDoubaoWorkRequest> | undefined
      const activeClient = options.client ?? new DoubaoWorkClient({
        ...(adapterOptions.fetchFn === undefined ? {} : { fetchFn: adapterOptions.fetchFn }),
        ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      })
      const imagesEnabled = options.enableImageUpload === true
      const requestConfig = {
        contextWindowOverrides: settings.contextWindowOverrides,
        defaultReasoningEffort: settings.defaultReasoningEffort,
        ...(imagesEnabled ? { allowImages: true } : {}),
      }
      // Resolve and validate every pixel before a lease. Uploads are deliberately
      // deferred until the concrete account for this attempt is held.
      const preparedImages = imagesEnabled
        ? await prepareRequestImages(normalized, adapterOptions.attachments, signal)
        : []
      // The opted-in path builds a throwaway baseline here so prompt-budget and
      // projection refusals still fail before account acquisition. Every attempt
      // below builds a fresh body after its own account-scoped uploads.
      if (imagesEnabled) buildDoubaoWorkRequest(normalized, entry, requestConfig)
      while (response === undefined) {
        attempts += 1
        // The default path keeps its original build-before-lease behaviour so
        // unsupported images and budget refusals cannot leak an account lease.
        if (!imagesEnabled) built = buildDoubaoWorkRequest(normalized, entry, requestConfig)
        lease = await pool.acquireLease({ ...(signal === undefined ? {} : { signal }), excludeIds: tried })
        try {
          if (imagesEnabled) {
            const attachments: DoubaoWorkImageAttachment[] = []
            for (const input of preparedImages) {
              attachments.push(await activeClient.uploadImage(lease.credentials, input, signal))
            }
            // Never carry an attachment from a failed attempt into this account's
            // body: both the identifiers and URIs are account-scoped.
            built = buildDoubaoWorkRequest(normalized, entry, { ...requestConfig, attachments })
          }
          if (built === undefined) throw new LlmError(doubaoWorkText('adapter.noSession'), 'PROVIDER_ERROR')
          response = await activeClient.openChat(lease.credentials, built.body, signal)
        } catch (error) {
          if (signal.aborted || (error instanceof LlmError && error.code === 'ABORTED')) {
            lease.release()
            throw new LlmError(doubaoWorkText('adapter.requestAborted'), 'ABORTED', { cause: error })
          }
          const accountId = lease.accountId
          tried.add(accountId)
          if (isDoubaoWorkAuthFailure(error)) {
            await lease.markAuthFailed(doubaoWorkText('adapter.authFailedReason')).catch(() => undefined)
          } else if (isDoubaoWorkRateLimitFailure(error)) {
            const after = (error as { failure?: { providerRetryAfterMs?: unknown } }).failure?.providerRetryAfterMs
            const explicitZero = hasDoubaoWorkExplicitZeroRetryAfter(error)
              || hasDoubaoWorkImageExplicitZeroRetryAfter(error)
            await lease.markCooldown(
              explicitZero
                ? 0
                : typeof after === 'number' && Number.isFinite(after) && after >= 0 ? after : DOUBAO_WORK_RATE_LIMIT_COOLDOWN_MS,
              doubaoWorkText('adapter.rateLimitReason'),
            ).catch(() => undefined)
          }
          lease.release()
          if (!retryableBeforeStream(error) || attempts >= 2) throw error
          if (!(await pool.hasAnotherAvailableAccount(tried).catch(() => false))) throw error
        }
      }
      if (lease === undefined || built === undefined || response === undefined) {
        lease?.release()
        throw new LlmError(doubaoWorkText('adapter.noSession'), 'PROVIDER_ERROR')
      }
      const heldLease = lease
      const releaseLeaseOnAbort = (): void => { heldLease.release() }
      signal.addEventListener('abort', releaseLeaseOnAbort, { once: true })
      if (signal.aborted) releaseLeaseOnAbort()
      const state = createDoubaoWorkStreamState({
        model: entry.id,
        promptText: built.promptText,
        tools: (normalized.tools ?? []).map(tool => ({ name: tool.name })),
      })
      let current = response
      try {
        while (true) {
          if (current.body === null) throw new LlmError(doubaoWorkText('client.emptyStream'), 'PROVIDER_ERROR')
          for await (const line of readStreamLines(current.body, { activity, cancelOnEarlyReturn: true })) {
            for (const chunk of processDoubaoWorkSseLine(line, state)) yield chunk
            if (state.ended) break
          }
          if (!state.ended) {
            for (const chunk of flushDoubaoWorkSse(state)) yield chunk
          }
          const handoff = takeNextDoubaoWorkHandoff(state)
          if (handoff === undefined) break
          current = await activeClient.openContinuation(lease.credentials, {
            taskId: handoff.taskId,
            seqStart: 0,
            appendScene: handoff.appendScene,
          }, signal)
        }
        assertDoubaoWorkStreamComplete(state)
        for (const chunk of closeDoubaoWorkStream(state)) yield chunk
      } finally {
        signal.removeEventListener('abort', releaseLeaseOnAbort)
        heldLease.release()
        void current.body?.cancel().catch(() => undefined)
      }
    },
  }
}

export class DoubaoWorkAdapter extends SingleKeyChatAdapter {
  constructor(options: DoubaoWorkAdapterOptions, adapterOptions: Omit<SingleKeyAdapterOptions, 'fetchFn'> & { fetchFn?: DoubaoWorkFetch } = {}) {
    const runtime = options.runtime ?? createSingleKeyAdapterRuntime(PROVIDER_ID)
    const fetchFn = options.fetchFn ?? adapterOptions.fetchFn
    super(makeDriver(options, runtime), {
      ...adapterOptions,
      ...(fetchFn === undefined ? {} : { fetchFn }),
      ...(options.timing === undefined ? {} : { timing: options.timing }),
    })
  }
}

export { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS }
