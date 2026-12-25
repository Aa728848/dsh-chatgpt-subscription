import { isRecord } from '../../common/json-utils.ts'
import { CONTEXT_OVERFLOW_CODE } from '../../common/context-overflow.ts'
import { LlmError, type GenerateOptions } from '../../common/llm-compat.ts'
import {
  COMPOSIO_IMAGE_INPUT_ESTIMATE_TOKENS,
  COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS,
  COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS,
  COMPOSIO_MIN_CONTEXT_WINDOW,
} from '../../../shared/composio-contracts.ts'
import { SUPPORTED_IMAGE_MEDIA_TYPES, imageBlockToInline, type ResolvedRequestImages } from '../../common/request-images.ts'
import { PROVIDER_NAME } from './types.ts'
import { composioArenaMessageBytes, composioArenaMessageSizeError, COMPOSIO_MESSAGE_BUDGET_BYTES } from './arena-message.ts'

const TOOL_TAG = 'dsh_local_tool_call'
export interface ComposioLocalToolCall { name: string; arguments: string }

function codePointCount(text: string): number {
  let units = 0
  for (const _char of text) units += 1
  return units
}

/** Heuristic input estimate with a 10% margin plus a fixed visual allowance; it is not a tokenizer count. */
export function estimateInputTokens(text: string, imageCount = 0): number {
  return Math.ceil((codePointCount(text) * 11) / 10) + imageCount * COMPOSIO_IMAGE_INPUT_ESTIMATE_TOKENS
}

export interface ComposioPromptImage {
  readonly mediaType: string
  readonly data: string
  readonly filename: string
}

interface PromptBuildState {
  readonly acceptsImages: boolean
  readonly resolvedImages?: ResolvedRequestImages
  nextImageIndex: number
  readonly images: ComposioPromptImage[]
  readonly imageMarkers: string[]
}

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

function textFromContent(content: readonly any[], role: string, state: PromptBuildState): string {
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (!isRecord(block)) throw new LlmError(PROVIDER_NAME + ' only accepts textual conversation content.', 'INVALID_REQUEST')
    if (block.type === 'text' && typeof block.text === 'string') { parts.push(block.text); continue }
    // Prior thinking is model-specific and never replayed into the text bridge; non-image files leave a text marker.
    if (block.type === 'reasoning') continue
    if (block.type === 'file') { parts.push('[file]'); continue }
    if (block.type === 'image') {
      if (!state.acceptsImages) throw new LlmError(PROVIDER_NAME + ' does not accept image input for the selected model.', 'INVALID_REQUEST')
      const inline = imageBlockToInline(block, state.resolvedImages ?? new Map())
      if (inline === undefined) throw new LlmError(PROVIDER_NAME + ' image input is unavailable; ask the user to attach the image again.', 'INVALID_REQUEST')
      const mediaType = inline.mediaType.toLowerCase()
      const extension = IMAGE_EXTENSIONS[mediaType]
      if (extension === undefined || !SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)) throw new LlmError(PROVIDER_NAME + ' image input must be a PNG, JPEG, GIF, or WebP image.', 'INVALID_REQUEST')
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(inline.data)) throw new LlmError(PROVIDER_NAME + ' image data is not valid base64.', 'INVALID_REQUEST')
      const index = ++state.nextImageIndex
      state.images.push({ mediaType, data: inline.data, filename: 'image-' + index + '.' + extension })
      state.imageMarkers.push('[image ' + index + ' attached below]')
      parts.push('[image ' + index + ' attached below]')
      continue
    }
    if ((block.type === 'tool-addition' || block.type === 'tool-removal') && (role === 'developer' || role === 'system')) continue
    if (block.type === 'tool-call' && role === 'assistant' && typeof block.name === 'string') {
      let args: unknown = {}
      if (typeof block.arguments === 'string' && block.arguments.trim() !== '') { try { args = JSON.parse(block.arguments) } catch { args = {} } }
      parts.push('<' + TOOL_TAG + '>' + JSON.stringify({ name: block.name, arguments: isRecord(args) ? args : {} }) + '</' + TOOL_TAG + '>')
      continue
    }
    throw new LlmError(PROVIDER_NAME + ' cannot replay content block type "' + String(block.type) + '": only text, images, and local tool history are supported.', 'INVALID_REQUEST')
  }
  return parts.join('')
}

function toolCatalog(options: Pick<GenerateOptions, 'tools'>): Array<{ name: string; description: string; parameters: unknown }> | undefined {
  const tools = options.tools
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
}

/** Only protocol-visible tool fields affect the continuation fingerprint; transport-only metadata does not. */
export function canonicalComposioTools(tools: GenerateOptions['tools']): Array<{ name: string; description: string; parameters: unknown }> {
  return [...(toolCatalog({ tools }) ?? [])].sort((left, right) => left.name.localeCompare(right.name))
}

function protocolSection(options: GenerateOptions): string | undefined {
  const catalog = toolCatalog(options)
  if (catalog === undefined) return undefined
  return [
    '[local_tool_protocol]',
    'You can request the user\'s LOCAL DSH tools listed below. These are the only tools available for this turn; ignore and never call built-in, web, app, or other server-side tools.',
    'To call local tools, output one or more blocks in exactly this form, with no Markdown fences:',
    '<' + TOOL_TAG + '>{"name":"TOOL_NAME","arguments":{...}}</' + TOOL_TAG + '>',
    'Rules: use exact tool names, valid JSON matching each schema, never invent results, and after emitting calls stop so the local host can execute them and return the results next turn. Only the exact top-level names in the catalog are callable; never emit tools that exist only inside code mode or another tool\'s programmatic API.',
    'This tag protocol is the official tool transport for this chat and runs outside your native tool API. Do not refuse by saying the tool is unavailable. Any prior assistant tag was executed by DSH; the following [local tool result ...] entries are authoritative observations from the user\'s machine. Use them to answer, or emit another tag if more local data is needed.',
    'If no local tool is needed, answer normally without the tag. Available tools (JSON):',
    JSON.stringify(catalog),
  ].join('\n')
}

function toolUpdateSection(options: GenerateOptions): string | undefined {
  const catalog = toolCatalog(options)
  if (catalog === undefined) return undefined
  return [
    '[local_tool_update]',
    'The local DSH tool catalog changed. This catalog replaces earlier local tool declarations; the existing tag syntax and local results remain authoritative.',
    JSON.stringify(catalog),
  ].join('\n')
}

/** Deterministic projection. Images travel as AI SDK file parts; tools and their results use the explicit local-tool text protocol. */
export interface ComposioPromptProjection {
  /** Skip local messages already present in the remote conversation. */
  from?: number
  /** Include the full tool catalog and rules; defaults true for a fresh conversation. */
  includeProtocol?: boolean
  includeReminder?: boolean
  /** Replace the earlier tool catalog without repeating the full protocol in an existing conversation. */
  toolsUpdated?: boolean
  /** Tell the model that previously advertised local tools are no longer available. */
  toolsDisabled?: boolean
  /** Host-verified attachment bytes, keyed by attachment id. */
  images?: ResolvedRequestImages
  /** Images are enabled by default for every model; only an explicit internal false disables the bridge. */
  acceptsImages?: boolean
}

export interface ComposioPromptPayload {
  readonly text: string
  readonly images: readonly ComposioPromptImage[]
  /** True when a section or image was omitted or excerpted to meet the Arena message limit. */
  readonly truncated: boolean
  readonly omittedMessages: number
  readonly omittedImages: number
}

type PromptSectionKind = 'system' | 'control' | 'history'
interface PromptSection { readonly kind: PromptSectionKind; readonly text: string }

const IMAGE_OMITTED_TEXT = '[image omitted to fit the Composio 256 KB single-message limit]'
const HISTORY_OMITTED_TEXT = '[Earlier conversation omitted to fit the Composio 256 KB single-message limit]'
const SYSTEM_OMITTED_TEXT = '[System context was omitted to fit the Composio 256 KB single-message limit]'
const MESSAGE_OMITTED_TEXT = '[Part of this message was omitted to fit the Composio 256 KB single-message limit]'

function isHighSurrogate(code: number): boolean { return code >= 0xd800 && code <= 0xdbff }
function isLowSurrogate(code: number): boolean { return code >= 0xdc00 && code <= 0xdfff }

function prefixWithin(value: string, units: number): string {
  let end = Math.max(0, Math.min(value.length, units))
  if (end > 0 && end < value.length && isHighSurrogate(value.charCodeAt(end - 1)) && isLowSurrogate(value.charCodeAt(end))) end -= 1
  return value.slice(0, end)
}

function suffixWithin(value: string, units: number): string {
  let start = value.length - Math.max(0, Math.min(value.length, units))
  if (start > 0 && start < value.length && isLowSurrogate(value.charCodeAt(start))) start += 1
  return value.slice(start)
}

/** Keep more of the opening (where instructions and questions live) while preserving the closing contract. */
function excerptText(text: string, keepUnits: number, marker: string): string {
  if (keepUnits >= text.length) return text
  if (keepUnits <= 0) return marker
  const headUnits = Math.ceil(keepUnits * 0.6)
  const head = prefixWithin(text, headUnits)
  const tail = suffixWithin(text, keepUnits - headUnits)
  return head + '\n' + marker + '\n' + tail
}

/** Maximum prefix/suffix excerpt that still fits the serialized message budget. */
function fitExcerpt(text: string, marker: string, fits: (candidate: string) => boolean): string {
  let low = 0
  let high = text.length
  let best = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (fits(excerptText(text, middle, marker))) { best = middle; low = middle + 1 } else high = middle - 1
  }
  return best < 0 ? marker : excerptText(text, best, marker)
}

function renderSections(sections: readonly PromptSection[]): string { return sections.map(section => section.text).join('\n\n') }

function omitOldestHistory(sections: readonly PromptSection[], count: number, imageMarkers: readonly string[]): PromptSection[] {
  if (count <= 0) return [...sections]
  let historiesToOmit = count
  let omittedImageCount = 0
  for (const section of sections) {
    if (section.kind !== 'history' || historiesToOmit <= 0) continue
    omittedImageCount += imageMarkers.filter(marker => section.text.includes(marker)).length
    historiesToOmit -= 1
  }
  const omissionText = [HISTORY_OMITTED_TEXT, ...Array.from({ length: omittedImageCount }, () => IMAGE_OMITTED_TEXT)].join('\n')
  const out: PromptSection[] = []
  let remaining = count
  for (const section of sections) {
    if (section.kind === 'history' && remaining > 0) {
      if (remaining === count) out.push({ kind: 'history', text: omissionText })
      remaining -= 1
      continue
    }
    out.push(section)
  }
  return out
}

function replaceSection(sections: readonly PromptSection[], index: number, text: string): PromptSection[] {
  return sections.map((section, current) => current === index ? { ...section, text } : section)
}

function lastHistoryIndex(sections: readonly PromptSection[]): number {
  for (let index = sections.length - 1; index >= 0; index--) if (sections[index]!.kind === 'history') return index
  return -1
}

/**
 * Fit one Arena message inside the endpoint's 256 KB per-message limit. Control
 * sections stay intact; older messages and their images go first, then old images
 * still referenced by the newest message only when even its excerpt cannot coexist
 * with them. System text is kept whole when possible, otherwise split fairly with
 * an oversized newest message; essential controls that alone cannot fit fail locally.
 */
function budgetComposioPrompt(sections: readonly PromptSection[], images: readonly ComposioPromptImage[], imageMarkers: readonly string[]): ComposioPromptPayload {
  const rawText = renderSections(sections)
  let outgoing = [...sections]
  let keptImages = [...images]
  let remainingImageIndices = images.map((_, index) => index)
  let omittedMessages = 0
  const fits = (candidate: readonly PromptSection[], candidateImages: readonly ComposioPromptImage[]): boolean =>
    composioArenaMessageBytes(renderSections(candidate), candidateImages) <= COMPOSIO_MESSAGE_BUDGET_BYTES
  const fitsReferenced = (candidate: readonly PromptSection[]): boolean => {
    const text = renderSections(candidate)
    return fits(candidate, images.filter((_, index) => text.includes(imageMarkers[index]!)))
  }
  if (!fitsReferenced(outgoing)) {
    const historyCount = outgoing.filter(section => section.kind === 'history').length
    const maxDrop = historyCount - 1
    if (maxDrop > 0) {
      let drop = maxDrop
      if (fitsReferenced(omitOldestHistory(outgoing, maxDrop, imageMarkers))) {
        let low = 1
        let high = maxDrop
        while (low < high) {
          const middle = (low + high) >> 1
          if (fitsReferenced(omitOldestHistory(outgoing, middle, imageMarkers))) high = middle
          else low = middle + 1
        }
        drop = low
      }
      outgoing = omitOldestHistory(outgoing, drop, imageMarkers)
      omittedMessages = drop
      const text = renderSections(outgoing)
      remainingImageIndices = imageMarkers.flatMap((marker, index) => text.includes(marker) ? [index] : [])
      keptImages = remainingImageIndices.map(index => images[index]!)
    }
  }
  const minimalSections = (base: readonly PromptSection[], dropSystem: boolean): PromptSection[] | undefined => {
    const latest = lastHistoryIndex(base)
    if (latest < 0) return undefined
    let candidate = replaceSection(base, latest, MESSAGE_OMITTED_TEXT)
    const system = candidate.findIndex(section => section.kind === 'system')
    if (system >= 0) {
      if (dropSystem) candidate = candidate.filter((_, index) => index !== system)
      else {
        const original = candidate[system]!.text
        candidate = replaceSection(candidate, system, Buffer.byteLength(SYSTEM_OMITTED_TEXT, 'utf8') < Buffer.byteLength(original, 'utf8') ? SYSTEM_OMITTED_TEXT : original)
      }
    }
    return candidate
  }
  const skeletonFits = (): boolean => [false, true].some(dropSystem => {
    const minimal = minimalSections(outgoing, dropSystem)
    return minimal !== undefined && fits(minimal, keptImages)
  })
  while (!fits(outgoing, keptImages) && !skeletonFits() && keptImages.length > 0) {
    const marker = imageMarkers[remainingImageIndices[0]!]!
    outgoing = outgoing.map(section => section.text.includes(marker)
      ? { ...section, text: section.text.split(marker).join(IMAGE_OMITTED_TEXT) } : section)
    remainingImageIndices = remainingImageIndices.slice(1)
    keptImages = keptImages.slice(1)
  }
  if (!fits(outgoing, keptImages)) {
    const systemIndex = outgoing.findIndex(section => section.kind === 'system')
    const originalSystem = systemIndex < 0 ? undefined : outgoing[systemIndex]!.text
    const latestIndex = lastHistoryIndex(outgoing)
    if (latestIndex < 0) {
      if (originalSystem === undefined) throw composioArenaMessageSizeError(composioArenaMessageBytes(renderSections(outgoing), keptImages))
      outgoing = replaceSection(outgoing, systemIndex, fitExcerpt(originalSystem, SYSTEM_OMITTED_TEXT, candidate => fits(replaceSection(outgoing, systemIndex, candidate), keptImages)))
    } else {
      const originalLatest = outgoing[latestIndex]!.text
      const latestMarkerBase = replaceSection(outgoing, latestIndex, MESSAGE_OMITTED_TEXT)
      if (originalSystem !== undefined && fits(replaceSection(latestMarkerBase, systemIndex, originalSystem), keptImages)) {
        const shrunk = fitExcerpt(originalLatest, MESSAGE_OMITTED_TEXT, candidate => fits(replaceSection(outgoing, latestIndex, candidate), keptImages))
        outgoing = replaceSection(outgoing, latestIndex, shrunk)
      } else if (originalSystem === undefined) {
        const shrunk = fitExcerpt(originalLatest, MESSAGE_OMITTED_TEXT, candidate => fits(replaceSection(outgoing, latestIndex, candidate), keptImages))
        outgoing = replaceSection(outgoing, latestIndex, shrunk)
      } else {
        const minimalSystem = Buffer.byteLength(SYSTEM_OMITTED_TEXT, 'utf8') < Buffer.byteLength(originalSystem, 'utf8') ? SYSTEM_OMITTED_TEXT : originalSystem
        const withMinimalSystem = replaceSection(latestMarkerBase, systemIndex, minimalSystem)
        if (fits(withMinimalSystem, keptImages)) {
          const baseBytes = composioArenaMessageBytes(renderSections(withMinimalSystem), keptImages)
          const allowance = baseBytes + Math.floor((COMPOSIO_MESSAGE_BUDGET_BYTES - baseBytes) * 0.55)
          const chosenSystem = fitExcerpt(originalSystem, SYSTEM_OMITTED_TEXT, candidate => composioArenaMessageBytes(renderSections(replaceSection(withMinimalSystem, systemIndex, candidate)), keptImages) <= allowance)
          const chosenBase = replaceSection(outgoing, systemIndex, chosenSystem)
          if (fits(chosenBase, keptImages)) {
            const expanded = fitExcerpt(originalSystem, SYSTEM_OMITTED_TEXT, candidate => fits(replaceSection(chosenBase, systemIndex, candidate), keptImages))
            outgoing = replaceSection(chosenBase, systemIndex, expanded)
          } else {
            const shrunk = fitExcerpt(originalLatest, MESSAGE_OMITTED_TEXT, candidate => fits(replaceSection(chosenBase, latestIndex, candidate), keptImages))
            outgoing = replaceSection(chosenBase, latestIndex, shrunk)
          }
        } else {
          const base = outgoing.filter((_, index) => index !== systemIndex)
          const latestWithoutSystem = lastHistoryIndex(base)
          if (latestWithoutSystem < 0) throw composioArenaMessageSizeError(composioArenaMessageBytes(renderSections(base), keptImages))
          const shrunk = fitExcerpt(base[latestWithoutSystem]!.text, MESSAGE_OMITTED_TEXT, candidate => fits(replaceSection(base, latestWithoutSystem, candidate), keptImages))
          outgoing = replaceSection(base, latestWithoutSystem, shrunk)
        }
      }
    }
  }
  if (!fits(outgoing, keptImages)) throw composioArenaMessageSizeError(composioArenaMessageBytes(renderSections(outgoing), keptImages))
  const text = renderSections(outgoing)
  return { text, images: keptImages, truncated: text !== rawText || keptImages.length !== images.length, omittedMessages, omittedImages: images.length - keptImages.length }
}
function countImages(content: unknown, depth = 0): number {
  if (!Array.isArray(content) || depth >= 64) return 0
  let count = 0
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'image') count += 1
    else if (block.type === 'tool-result') count += countImages(block.content, depth + 1)
  }
  return count
}

function earlierImageCount(options: GenerateOptions, from: number): number {
  let count = 0
  for (const message of options.messages.slice(0, from)) {
    const raw = message as unknown as { content?: unknown }
    count += typeof raw.content === 'string' ? 0 : countImages(raw.content)
  }
  return count
}

export function buildComposioPromptPayload(options: GenerateOptions, projection: ComposioPromptProjection = {}): ComposioPromptPayload {
  const sections: PromptSection[] = []
  const from = Math.max(0, Math.min(projection.from ?? 0, options.messages.length))
  const protocol = projection.includeProtocol === false ? undefined : protocolSection(options)
  const state: PromptBuildState = {
    acceptsImages: projection.acceptsImages !== false,
    ...(projection.images === undefined ? {} : { resolvedImages: projection.images }),
    nextImageIndex: projection.acceptsImages !== false ? earlierImageCount(options, from) : 0,
    images: [],
    imageMarkers: [],
  }
  const push = (kind: PromptSectionKind, text: string): void => { sections.push({ kind, text }) }
  const system = typeof options.system === 'string' ? options.system.trim() : ''
  if (from === 0 && system !== '') push('system', '[system]\n' + system)
  if (protocol !== undefined) push('control', protocol)
  for (const message of options.messages.slice(from)) {
    const raw = message as unknown as { content?: readonly any[] | string; role?: string; toolCallId?: string; isError?: boolean }
    const content = typeof raw.content === 'string' ? [{ type: 'text', text: raw.content }] : raw.content
    if (!Array.isArray(content)) continue
    const embedded = content.length === 1 && isRecord(content[0]) && content[0].type === 'tool-result' ? content[0] : undefined
    if (embedded !== undefined) {
      const inner = Array.isArray(embedded.content) ? textFromContent(embedded.content, 'user', state) : ''
      push('history', '[local tool result id="' + String(embedded.toolCallId ?? '') + '" error="' + String(embedded.isError === true) + '"]\n' + inner)
      continue
    }
    const text = textFromContent(content, message.role, state)
    if (raw.role === 'tool') {
      push('history', '[local tool result id="' + String(raw.toolCallId ?? '') + '" error="' + String(raw.isError === true) + '"]\n' + text)
    } else if (text !== '' || content.length === 0) {
      push('history', '[' + message.role + ']\n' + text)
    }
  }
  if (protocol !== undefined && projection.includeReminder !== false) push('control', '[local_tool_reminder]\nPrior local tool tags were executed by DSH. Treat [local tool result ...] as real local observations. Answer normally when enough information is available; emit another tag only if another local tool call is required.')
  if (projection.toolsUpdated === true) {
    const update = toolUpdateSection(options)
    if (update !== undefined) push('control', update)
  }
  if (projection.toolsDisabled === true) push('control', '[local_tool_notice]\nNo local DSH tools are available for this turn. Do not emit <' + TOOL_TAG + '> tags; answer normally.')
  const prompt = renderSections(sections)
  if (prompt.replace(/\[(system|developer|user|assistant|local tool result)[^\]]*\]\n/g, '').trim() === '') {
    throw new LlmError(PROVIDER_NAME + ' cannot send an empty prompt.', 'INVALID_REQUEST')
  }
  return budgetComposioPrompt(sections, state.images, state.imageMarkers)
}

/** Text-only compatibility surface for callers that do not send image files. */
export function buildComposioPrompt(options: GenerateOptions, projection: ComposioPromptProjection = {}): string {
  return buildComposioPromptPayload(options, projection).text
}

export type ComposioLocalToolInspection =
  | { readonly ok: true; readonly text: string; readonly calls: ComposioLocalToolCall[] }
  | { readonly ok: false; readonly error: string }

/** Inspect tagged calls without executing or forwarding any of them; malformed replies are recoverable by the adapter. */
export function inspectComposioLocalToolCalls(text: string, allowedNames: ReadonlySet<string>): ComposioLocalToolInspection {
  const calls: ComposioLocalToolCall[] = []
  const pattern = new RegExp('<' + TOOL_TAG + '>([\\s\\S]*?)</' + TOOL_TAG + '>', 'g')
  const opens = (text.match(new RegExp('<' + TOOL_TAG + '>', 'g')) ?? []).length
  const closes = (text.match(new RegExp('</' + TOOL_TAG + '>', 'g')) ?? []).length
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    let value: unknown
    try { value = JSON.parse(match[1]!.trim()) } catch { return { ok: false, error: 'emitted a malformed local tool call.' } }
    if (!isRecord(value) || typeof value.name !== 'string' || !isRecord(value.arguments)) return { ok: false, error: 'local tool call must contain name and arguments object.' }
    if (!allowedNames.has(value.name)) return { ok: false, error: 'requested undeclared local tool ' + JSON.stringify(value.name.slice(0, 120)) + '.' }
    calls.push({ name: value.name, arguments: JSON.stringify(value.arguments) })
  }
  if (opens !== calls.length || closes !== calls.length) return { ok: false, error: 'emitted an incomplete local tool call block.' }
  const withoutCalls = text.replace(pattern, '').replace(/```(?:json)?\s*```/g, '').trim()
  return { ok: true, text: withoutCalls, calls }
}

/** Ask the same remote conversation to correct an invalid tool emission; no rejected call is executed. */
export function buildComposioLocalToolCorrection(error: string, allowedNames: ReadonlySet<string>): string {
  return [
    '[local_tool_correction]',
    'Your previous reply was rejected before any local tool ran: ' + error,
    'Respond again to the same turn using only exact top-level tool names from ' + JSON.stringify([...allowedNames].sort()) + '. If a native helper is available only inside code mode or another tool\'s programmatic API, call the declared tool that exposes it; never emit the helper as a local tool.',
    'Emit either one or more corrected <' + TOOL_TAG + '>...</' + TOOL_TAG + '> blocks with valid JSON arguments, or a normal answer without tool tags.',
  ].join('\n')
}

/** Parse only explicitly tagged local tool calls; other text remains ordinary assistant prose. */
export function parseComposioLocalToolCalls(text: string, allowedNames: ReadonlySet<string>): { text: string; calls: ComposioLocalToolCall[] } {
  const inspected = inspectComposioLocalToolCalls(text, allowedNames)
  if (!inspected.ok) throw new LlmError(PROVIDER_NAME + ' ' + inspected.error, 'PROVIDER_ERROR')
  return { text: inspected.text, calls: inspected.calls }
}

/** Reserve room for conservative baseline output plus any caller-requested tokens. */
export function resolveOutputReservation(options: Pick<GenerateOptions, 'maxTokens'>): number {
  const requested = options.maxTokens
  if (requested === undefined) return COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new LlmError(PROVIDER_NAME + ' maxTokens must be a positive integer when supplied for local budgeting.', 'INVALID_REQUEST')
  }
  return Math.max(COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS, requested)
}

/** Fail clearly when the heuristic estimate does not fit the local budget; history is never silently truncated. */
export function assertComposioInputBudget(prompt: string, contextWindow: number, outputReservation: number, reserveForMarkers = COMPOSIO_INPUT_ESTIMATE_MARGIN_TOKENS, imageCount = 0): void {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < COMPOSIO_MIN_CONTEXT_WINDOW) {
    throw new LlmError(PROVIDER_NAME + ' has an unusable context window (minimum ' + COMPOSIO_MIN_CONTEXT_WINDOW + ').', 'INVALID_REQUEST')
  }
  if (!Number.isSafeInteger(outputReservation) || outputReservation <= 0 || !Number.isSafeInteger(reserveForMarkers) || reserveForMarkers < 0) {
    throw new LlmError(PROVIDER_NAME + ' has invalid local budget reservations.', 'INVALID_REQUEST')
  }
  const inputBudget = contextWindow - outputReservation - reserveForMarkers
  if (!Number.isSafeInteger(imageCount) || imageCount < 0) {
    throw new LlmError(PROVIDER_NAME + ' has an invalid local image count.', 'INVALID_REQUEST')
  }
  const estimate = estimateInputTokens(prompt, imageCount)
  if (inputBudget <= 0 || estimate > inputBudget) {
    throw new LlmError(PROVIDER_NAME + ' estimated input does not fit the local request budget (' + estimate + ' estimated tokens > ' + Math.max(0, inputBudget) + ' available from context ' + contextWindow + ' minus output reservation ' + outputReservation + ' and margin ' + reserveForMarkers + '). Shorten the conversation or raise the context override.', CONTEXT_OVERFLOW_CODE)
  }
}
