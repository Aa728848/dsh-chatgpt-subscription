/**
 * Opt-in live probe for the captured Doubao Work image upload and chat protocol.
 *
 * A run without --live only builds the randomized test PNG and prints its
 * layout; it never reads credentials or touches the network. A live run reads
 * a dedicated test account from DOUBAO_WORK_IMAGE_PROBE_COOKIE and
 * DOUBAO_WORK_IMAGE_PROBE_DEVICE_ID, uploads one 256x256 PNG containing four
 * distinct randomly selected colours in a random quadrant order, then sends
 * one image-bearing chat request.
 *
 * Run: node scripts/probes/probe-doubao-work-image.ts --live
 */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import type { GenerateOptions, StreamChunk } from '../../src/host/common/llm-compat.ts'
import { readStreamLines } from '../../src/host/common/sse-reader.ts'
import { DoubaoWorkClient, type DoubaoWorkFetch } from '../../src/host/providers/doubao-work/client.ts'
import type { DoubaoWorkImageAttachment, DoubaoWorkImageInput } from '../../src/host/providers/doubao-work/image-upload.ts'
import {
  assertDoubaoWorkStreamComplete,
  buildDoubaoWorkRequest,
  closeDoubaoWorkStream,
  createDoubaoWorkStreamState,
  flushDoubaoWorkSse,
  processDoubaoWorkSseLine,
  takeNextDoubaoWorkHandoff,
} from '../../src/host/providers/doubao-work/mapper.ts'
import { DOUBAO_WORK_KNOWN_MODELS } from '../../src/host/providers/doubao-work/model-catalog.ts'
import type { DoubaoWorkCredentials } from '../../src/host/providers/doubao-work/token-store.ts'

export const PROBE_MODEL_ID = 'doubao-2-1-pro'
export const PROBE_COOKIE_ENV = 'DOUBAO_WORK_IMAGE_PROBE_COOKIE'
export const PROBE_DEVICE_ID_ENV = 'DOUBAO_WORK_IMAGE_PROBE_DEVICE_ID'
export const PROBE_IMAGE_SIZE = 256
export const PROBE_PROMPT = '请观察这张图片的四个象限，严格按左上、右上、左下、右下的顺序，只输出四个颜色名，用中文顿号分隔。颜色名只能从“红、绿、蓝、白、黑、黄、橙、紫”中选择，不要输出解释、编号、否定句或其他颜色。'
const PROBE_TIMEOUT_MS = 300_000
const MAX_CHAT_RESPONSES = 4
const MAX_RESPONSE_PREVIEW_BYTES = 256 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export const PROBE_QUADRANTS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
export type ProbeQuadrant = (typeof PROBE_QUADRANTS)[number]

export interface ProbeColorDefinition {
  readonly id: string
  readonly label: string
  readonly aliases: readonly string[]
  readonly rgb: readonly [number, number, number]
}

/** Eight visually distinct colours; the first four remain compatible with earlier probe runs. */
export const PROBE_COLOR_PALETTE = [
  { id: 'red', label: '红', aliases: ['红', '红色', 'red'], rgb: [255, 0, 0] },
  { id: 'green', label: '绿', aliases: ['绿', '绿色', 'green'], rgb: [0, 255, 0] },
  { id: 'blue', label: '蓝', aliases: ['蓝', '蓝色', 'blue'], rgb: [0, 0, 255] },
  { id: 'white', label: '白', aliases: ['白', '白色', 'white'], rgb: [255, 255, 255] },
  { id: 'black', label: '黑', aliases: ['黑', '黑色', 'black'], rgb: [0, 0, 0] },
  { id: 'yellow', label: '黄', aliases: ['黄', '黄色', 'yellow'], rgb: [255, 255, 0] },
  { id: 'orange', label: '橙', aliases: ['橙', '橙色', 'orange'], rgb: [255, 128, 0] },
  { id: 'purple', label: '紫', aliases: ['紫', '紫色', 'purple'], rgb: [128, 0, 255] },
] as const satisfies readonly ProbeColorDefinition[]

export type ProbeColor = (typeof PROBE_COLOR_PALETTE)[number]['id']

/** Expected colours in top-left, top-right, bottom-left, bottom-right order. */
export type ProbeLayout = readonly [ProbeColor, ProbeColor, ProbeColor, ProbeColor]

export interface ProbeCredentials {
  readonly cookie: string
  readonly deviceId: string
}

export interface RecognizedColors {
  readonly expected: ProbeLayout
  readonly parsed: readonly ProbeColor[]
  readonly count: number
  readonly matches: readonly boolean[]
  readonly allFour: boolean
}

export type ProbeRequestStep =
  | 'prepare-upload'
  | 'imagex-apply'
  | 'tos-upload'
  | 'imagex-commit'
  | 'chat'
  | 'chat-continuation'
  | 'unexpected'

export interface ProbeHttpObservation {
  readonly step: ProbeRequestStep
  readonly httpStatus: number | null
  readonly business: string
}

interface MutableObservation {
  readonly step: ProbeRequestStep
  httpStatus: number | null
  business: string
}

export interface ProbeFailure {
  readonly code: string
  readonly status?: number
}

export interface LiveProbeResult {
  readonly ok: boolean
  readonly model: string
  readonly image: { readonly width: number; readonly height: number; readonly bytes: number }
  readonly layout: ProbeLayout
  readonly observations: readonly ProbeHttpObservation[]
  readonly attachmentGenerated: boolean
  readonly attachmentUriGenerated: boolean
  readonly answer: string
  readonly colors: RecognizedColors
  readonly failure: ProbeFailure | null
}

class ProbeControlError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

function crcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let value = n
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[n] = value >>> 0
  }
  return table
}
const CRC_TABLE = crcTable()

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff
  for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const name = Buffer.from(type, 'ascii')
  const body = Buffer.from(data)
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  name.copy(out, 4)
  body.copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([name, body])), 8 + body.length)
  return out
}

const PROBE_COLOR_BY_ID = new Map<ProbeColor, ProbeColorDefinition>()
const PROBE_COLOR_BY_ALIAS = new Map<string, ProbeColor>()
for (const definition of PROBE_COLOR_PALETTE) {
  PROBE_COLOR_BY_ID.set(definition.id, definition)
  for (const alias of definition.aliases) PROBE_COLOR_BY_ALIAS.set(alias, definition.id)
}

/** Sample four distinct colours and their quadrants uniformly from the eight-colour palette. */
export function createProbeLayout(random: () => number = Math.random): ProbeLayout {
  const pool: ProbeColor[] = PROBE_COLOR_PALETTE.map(definition => definition.id)
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const value = random()
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError('probe random source must return a finite number from 0 through 1')
    }
    const swapIndex = Math.min(index, Math.floor(value * (index + 1)))
    const selected = pool[index]!
    pool[index] = pool[swapIndex]!
    pool[swapIndex] = selected
  }
  return [pool[0]!, pool[1]!, pool[2]!, pool[3]!]
}

function checkedColor(color: ProbeColor): ProbeColorDefinition {
  const definition = PROBE_COLOR_BY_ID.get(color)
  if (definition === undefined) throw new RangeError(`unknown probe colour: ${String(color)}`)
  return definition
}

function checkedLayout(layout: ProbeLayout): readonly ProbeColorDefinition[] {
  if (layout.length !== 4 || new Set(layout).size !== 4) {
    throw new RangeError('probe layout must contain four distinct colours')
  }
  return layout.map(checkedColor)
}

/** Build an RGB PNG with the supplied layout, split at the midpoint. */
export function createQuadrantPng(size = PROBE_IMAGE_SIZE, layout: ProbeLayout = createProbeLayout()): Buffer {
  if (!Number.isSafeInteger(size) || size < 2 || size > 4096 || size % 2 !== 0) {
    throw new RangeError('quadrant PNG size must be an even integer from 2 through 4096')
  }
  const colors = checkedLayout(layout)
  const half = size / 2
  const stride = 1 + size * 3
  const raw = Buffer.alloc(size * stride)
  for (let y = 0; y < size; y += 1) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < size; x += 1) {
      const color = colors[y < half ? (x < half ? 0 : 1) : (x < half ? 2 : 3)]!.rgb
      const pixel = row + 1 + x * 3
      raw[pixel] = color[0]
      raw[pixel + 1] = color[1]
      raw[pixel + 2] = color[2]
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', new Uint8Array()),
  ])
}

/** Parse only a bare, delimited colour-name list; any prose, negation, or unknown token fails. */
export function parseQuadrantColors(answer: string): readonly ProbeColor[] | null {
  let text = answer.normalize('NFKC').toLowerCase().trim().replace(/[。.]+$/u, '').trim()
  if (text === '') return null
  const tokens = text.split(/\s*[、,，;；]\s*|\s+/u)
  if (tokens.some(token => token === '')) return null
  const parsed: ProbeColor[] = []
  for (const token of tokens) {
    const color = PROBE_COLOR_BY_ALIAS.get(token)
    if (color === undefined) return null
    parsed.push(color)
  }
  return parsed
}

export function recognizedQuadrantColors(answer: string, expected: ProbeLayout): RecognizedColors {
  checkedLayout(expected)
  const parsed = parseQuadrantColors(answer) ?? []
  const matches = PROBE_QUADRANTS.map((_, index) => parsed.length === 4 && parsed[index] === expected[index])
  return {
    expected,
    parsed,
    count: parsed.length,
    matches,
    allFour: parsed.length === 4 && matches.every(Boolean),
  }
}

function probeModel() {
  const entry = DOUBAO_WORK_KNOWN_MODELS.find(model => model.id === PROBE_MODEL_ID)
  if (entry === undefined) throw new ProbeControlError('PROBE_MODEL_MISSING')
  return entry
}

export function readProbeCredentials(env: NodeJS.ProcessEnv = process.env): ProbeCredentials {
  const cookie = env[PROBE_COOKIE_ENV]
  const deviceId = env[PROBE_DEVICE_ID_ENV]
  if (cookie === undefined || cookie.trim() === '') throw new ProbeControlError('PROBE_COOKIE_MISSING')
  if (cookie.length > 64 * 1024 || /[\u0000-\u001f\u007f]/.test(cookie)) throw new ProbeControlError('PROBE_COOKIE_INVALID')
  if (deviceId === undefined || deviceId === '') throw new ProbeControlError('PROBE_DEVICE_ID_MISSING')
  if (deviceId.length > 128 || !/^[A-Za-z0-9._~:-]+$/.test(deviceId)) throw new ProbeControlError('PROBE_DEVICE_ID_INVALID')
  return { cookie, deviceId }
}

function probeCredentials(input: ProbeCredentials): DoubaoWorkCredentials {
  const timestamp = Date.now()
  return {
    id: 'doubao-work-image-probe',
    alias: 'Doubao Work image probe',
    cookie: input.cookie,
    deviceId: input.deviceId,
    webId: input.deviceId,
    uid: null,
    nickname: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return undefined
}

function requestStep(input: Parameters<DoubaoWorkFetch>[0]): ProbeRequestStep {
  let url: URL
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    url = new URL(raw)
  } catch {
    return 'unexpected'
  }
  if (url.pathname === '/alice/resource/prepare_upload') return 'prepare-upload'
  if (url.pathname === '/chat/completion') return 'chat'
  if (url.pathname === '/chat/async/chunk_stream') return 'chat-continuation'
  if (url.pathname.startsWith('/upload/v1/')) return 'tos-upload'
  const action = url.searchParams.get('Action')
  if (action === 'ApplyImageUpload') return 'imagex-apply'
  if (action === 'CommitImageUpload') return 'imagex-commit'
  return 'unexpected'
}

async function readResponseJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const copy = response.clone()
    const body = copy.body
    if (body === null) return undefined
    const declared = Number(copy.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_PREVIEW_BYTES) {
      await body.cancel().catch(() => undefined)
      return undefined
    }
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_RESPONSE_PREVIEW_BYTES) {
          await reader.cancel()
          return undefined
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function prepareBusiness(payload: Record<string, unknown>): string {
  const data = isRecord(payload.data) ? payload.data : undefined
  const biz = data !== undefined && isRecord(data.biz_error) ? data.biz_error : undefined
  const code = finiteNumber(payload.code) ?? finiteNumber(payload.error_code)
    ?? finiteNumber(data?.code) ?? finiteNumber(data?.error_code)
    ?? finiteNumber(biz?.code) ?? finiteNumber(biz?.error_code)
  return code === undefined ? 'code=not-reported' : `code=${code}`
}

function imagexBusiness(payload: Record<string, unknown>, uri: boolean): string {
  const metadata = isRecord(payload.ResponseMetadata) ? payload.ResponseMetadata : undefined
  const error = metadata !== undefined && isRecord(metadata.Error) ? metadata.Error : undefined
  let summary = error === undefined ? 'imagexError=absent' : 'imagexError=present'
  if (error !== undefined) {
    const code = finiteNumber(error.Code)
    if (code !== undefined) summary += `,errorCode=${code}`
  }
  if (uri) {
    const result = isRecord(payload.Result) ? payload.Result : undefined
    const first = result !== undefined && Array.isArray(result.Results) && isRecord(result.Results[0])
      ? result.Results[0] : undefined
    const status = finiteNumber(first?.UriStatus)
    summary += status === undefined ? ',uriStatus=not-reported' : `,uriStatus=${status}`
  }
  return summary
}

function businessSummary(step: ProbeRequestStep, payload: Record<string, unknown> | undefined): string {
  if (payload === undefined) return 'body=unavailable'
  switch (step) {
    case 'prepare-upload': return prepareBusiness(payload)
    case 'imagex-apply': return imagexBusiness(payload, false)
    case 'imagex-commit': return imagexBusiness(payload, true)
    case 'tos-upload': {
      const code = finiteNumber(payload.code)
      return code === undefined ? 'code=not-reported' : `code=${code}`
    }
    default: return 'status=not-inspected'
  }
}

function observedFetch(fetchFn: DoubaoWorkFetch, observations: MutableObservation[]): DoubaoWorkFetch {
  return async (input, init) => {
    const step = requestStep(input)
    const record = { step, httpStatus: null as number | null, business: 'pending' }
    observations.push(record)
    let response: Response
    try {
      response = await fetchFn(input, init)
    } catch (error) {
      record.business = 'transport-error'
      throw error
    }
    record.httpStatus = response.status
    if (step === 'chat' || step === 'chat-continuation') {
      record.business = 'sse=pending'
    } else if (step === 'unexpected') {
      record.business = 'endpoint=unexpected'
    } else {
      record.business = businessSummary(step, await readResponseJson(response))
    }
    return response
  }
}

function appendText(answer: string, chunks: readonly StreamChunk[]): string {
  let text = answer
  for (const chunk of chunks) if (chunk.type === 'text-delta') text += chunk.text
  return text
}

async function chatAnswer(
  client: DoubaoWorkClient,
  credentials: DoubaoWorkCredentials,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  observations: MutableObservation[],
): Promise<string> {
  const start = observations.length
  let current: Response | undefined
  let terminal = false
  let answer = ''
  const state = createDoubaoWorkStreamState({ model: PROBE_MODEL_ID, tools: [] })
  try {
    current = await client.openChat(credentials, body, signal)
    for (let responses = 1; ; responses += 1) {
      if (current.body === null) throw new ProbeControlError('PROBE_EMPTY_STREAM')
      for await (const line of readStreamLines(current.body, { cancelOnEarlyReturn: true })) {
        answer = appendText(answer, processDoubaoWorkSseLine(line, state))
        if (state.ended) break
      }
      if (!state.ended) answer = appendText(answer, flushDoubaoWorkSse(state))
      const handoff = takeNextDoubaoWorkHandoff(state)
      if (handoff === undefined) break
      if (responses >= MAX_CHAT_RESPONSES) throw new ProbeControlError('PROBE_CHAT_CONTINUATION_LIMIT')
      current = await client.openContinuation(credentials, {
        taskId: handoff.taskId, seqStart: 0, appendScene: handoff.appendScene,
      }, signal)
    }
    assertDoubaoWorkStreamComplete(state)
    answer = appendText(answer, closeDoubaoWorkStream(state))
    terminal = true
    return answer
  } finally {
    await current?.body?.cancel().catch(() => undefined)
    for (let index = start; index < observations.length; index += 1) {
      const record = observations[index]!
      if (record.step === 'chat' || record.step === 'chat-continuation') {
        record.business = terminal ? 'sse=complete' : 'sse=incomplete'
      }
    }
  }
}

function sanitizedAnswer(answer: string, credentials: ProbeCredentials): string {
  let text = answer.replaceAll(credentials.cookie, '<redacted>').replaceAll(credentials.deviceId, '<redacted>')
  text = text
    .replace(/https?:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer <redacted>')
    .replace(/\b(?:sessionid|sessionid_ss|sid_tt|sid_guard|uid_tt|passport_csrf_token|s_v_web_id|ttwid|msToken|odin_tt)=[^;\s]+/gi, '<redacted-cookie>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){0,2}/g, '<token>')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<address>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, '<opaque>')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return text.length > 500 ? text.slice(0, 500) + '...' : text
}

function failureOf(error: unknown, signal: AbortSignal | undefined): ProbeFailure {
  if (error instanceof ProbeControlError) return { code: error.code }
  if (signal?.aborted) return { code: 'ABORTED' }
  const value = isRecord(error) ? error : undefined
  const nested = value !== undefined && isRecord(value.failure) ? value.failure : undefined
  const rawCode = value?.code ?? nested?.code
  const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode) ? rawCode : 'PROBE_FAILED'
  const status = [value?.status, nested?.status].find((item): item is number =>
    typeof item === 'number' && Number.isInteger(item) && item >= 100 && item <= 599)
  return status === undefined ? { code } : { code, status }
}

export interface LiveProbeOptions {
  readonly credentials: ProbeCredentials
  readonly fetchFn?: DoubaoWorkFetch
  readonly signal?: AbortSignal
  readonly random?: () => number
}

/** Run exactly one account-scoped upload followed by one image chat. */
export async function runLiveImageProbe(options: LiveProbeOptions): Promise<LiveProbeResult> {
  const observations: MutableObservation[] = []
  const layout = createProbeLayout(options.random)
  const image = createQuadrantPng(PROBE_IMAGE_SIZE, layout)
  const result = {
    model: PROBE_MODEL_ID,
    image: { width: PROBE_IMAGE_SIZE, height: PROBE_IMAGE_SIZE, bytes: image.byteLength },
    layout,
    answer: '',
    colors: recognizedQuadrantColors('', layout),
  }
  let attachmentGenerated = false
  let attachmentUriGenerated = false
  let failure: ProbeFailure | null = null
  try {
    const model = probeModel()
    const credentials = probeCredentials(options.credentials)
    const fetchFn = options.fetchFn ?? fetch
    const client = new DoubaoWorkClient({ fetchFn: observedFetch(fetchFn, observations) })
    const input: DoubaoWorkImageInput = {
      mediaType: 'image/png', base64: image.toString('base64'), name: 'doubao-work-four-colors.png',
    }
    const attachment: DoubaoWorkImageAttachment = await client.uploadImage(credentials, input, options.signal)
    attachmentGenerated = true
    attachmentUriGenerated = typeof attachment.image.uri === 'string' && attachment.image.uri.length > 0
    if (!attachmentUriGenerated) throw new ProbeControlError('PROBE_ATTACHMENT_URI_MISSING')
    const request = {
      provider: 'doubao-work',
      model: PROBE_MODEL_ID,
      maxTokens: 256,
      messages: [{ role: 'user', content: [{ type: 'text', text: PROBE_PROMPT }] }],
    } as unknown as GenerateOptions
    const built = buildDoubaoWorkRequest(request, model, { allowImages: true, attachments: [attachment] })
    const rawAnswer = await chatAnswer(client, credentials, built.body, options.signal, observations)
    result.answer = sanitizedAnswer(rawAnswer, options.credentials)
    result.colors = recognizedQuadrantColors(rawAnswer, layout)
    if (!result.colors.allFour) failure = { code: 'PROBE_COLORS_NOT_RECOGNIZED' }
  } catch (error) {
    failure = failureOf(error, options.signal)
  }
  return {
    ok: failure === null,
    ...result,
    observations,
    attachmentGenerated,
    attachmentUriGenerated,
    failure,
  }
}

export interface ProbeArguments { readonly live: boolean; readonly help: boolean }

export function parseProbeArguments(args: readonly string[]): ProbeArguments {
  if (args.includes('--help') || args.includes('-h')) return { live: false, help: true }
  let live = false
  for (const arg of args) {
    if (arg !== '--live' || live) throw new ProbeControlError('PROBE_ARGUMENT_INVALID')
    live = true
  }
  return { live, help: false }
}

const USAGE = [
  '[image-probe] Usage: node scripts/probes/probe-doubao-work-image.ts [--live]',
  '[image-probe] Without --live: only generates and validates a randomly laid out local PNG; no env or network access.',
  `[image-probe] Live inputs: ${PROBE_COOKIE_ENV} and ${PROBE_DEVICE_ID_ENV} (required together, never printed).`,
  `[image-probe] Live model: ${PROBE_MODEL_ID}; one uploader path and one chat chain, with no retries or fallbacks.`,
].join('\n')

export interface ProbeCliOptions {
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly fetchFn?: DoubaoWorkFetch
  readonly timeoutMs?: number
  readonly random?: () => number
  readonly write?: (line: string) => void
  readonly writeError?: (line: string) => void
}

function formatLayout(layout: ProbeLayout): string {
  return PROBE_QUADRANTS.map((quadrant, index) => `${quadrant}=${layout[index]}`).join(' ')
}

function formatColors(colors: readonly ProbeColor[]): string {
  return colors.length === 0 ? 'none' : colors.join(',')
}

function writeResult(result: LiveProbeResult, write: (line: string) => void): void {
  for (const observation of result.observations) {
    write(`[image-probe] ${observation.step}: HTTP ${observation.httpStatus ?? '-'} business=${observation.business}`)
  }
  write(`[image-probe] upload: attachment=${result.attachmentGenerated ? 'generated' : 'missing'} uri=${result.attachmentUriGenerated ? 'present' : 'missing'}`)
  write(`[image-probe] layout: ${formatLayout(result.layout)}`)
  write(`[image-probe] chat: answer=${JSON.stringify(result.answer)}`)
  const colors = result.colors
  const matched = colors.matches.filter(Boolean).length
  write(`[image-probe] colors: expected=${formatColors(colors.expected)} parsed=${formatColors(colors.parsed)} parsedCount=${colors.count} matched=${matched}/4 exact=${colors.allFour}`)
  if (result.failure !== null) {
    const status = result.failure.status === undefined ? '' : ` HTTP=${result.failure.status}`
    write(`[image-probe] failure: code=${result.failure.code}${status}`)
  }
  write(`[image-probe] ${result.ok ? 'PASS' : 'FAIL'} model=${result.model} image=${result.image.width}x${result.image.height} bytes=${result.image.bytes}`)
}

export async function main(options: ProbeCliOptions = {}): Promise<number> {
  const write = options.write ?? ((line: string) => console.log(line))
  const writeError = options.writeError ?? ((line: string) => console.error(line))
  let parsed: ProbeArguments
  try {
    parsed = parseProbeArguments(options.args ?? process.argv.slice(2))
  } catch {
    writeError(USAGE)
    writeError('[image-probe] FAIL argument: use only --live (or --help).')
    return 2
  }
  if (parsed.help) {
    write(USAGE)
    return 0
  }
  if (!parsed.live) {
    const layout = createProbeLayout(options.random)
    const image = createQuadrantPng(PROBE_IMAGE_SIZE, layout)
    if (image.byteLength <= PNG_SIGNATURE.byteLength || !image.subarray(0, 8).equals(PNG_SIGNATURE)) {
      writeError('[image-probe] FAIL local PNG validation')
      return 1
    }
    write('[image-probe] DRY-RUN: no credentials read and no network requests made')
    write(`[image-probe] layout: ${formatLayout(layout)}`)
    write(`[image-probe] image=${PROBE_IMAGE_SIZE}x${PROBE_IMAGE_SIZE} RGB quadrants=${layout.join('/')} bytes=${image.byteLength}`)
    write(`[image-probe] live requires --live plus ${PROBE_COOKIE_ENV} and ${PROBE_DEVICE_ID_ENV}`)
    return 0
  }
  let credentials: ProbeCredentials
  try {
    credentials = readProbeCredentials(options.env ?? process.env)
  } catch (error) {
    const code = error instanceof ProbeControlError ? error.code : 'PROBE_CONFIGURATION_INVALID'
    writeError(`[image-probe] FAIL configuration: code=${code} (values not shown)`)
    return 1
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS)
  try {
    const result = await runLiveImageProbe({
      credentials,
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.random === undefined ? {} : { random: options.random }),
      signal: controller.signal,
    })
    writeResult(result, write)
    return result.ok ? 0 : 1
  } finally {
    clearTimeout(timer)
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href
}

if (isDirectExecution()) process.exitCode = await main()
