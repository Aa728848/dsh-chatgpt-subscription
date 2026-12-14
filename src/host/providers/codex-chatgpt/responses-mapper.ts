import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import {
  extractSystemText,
  leadingSystemEndIndex,
  type ContentBlock,
  type GenerateOptions,
  type Message,
} from '../../common/llm-compat.ts'
import { gptEngineeringGuidance } from '../../common/gpt-engineering-guidance.ts'
import {
  audioInputParts,
  createAudioWireState,
  NO_RESOLVED_AUDIO,
  requestHasAudio,
  resolveRequestAudio,
  toolResultAudioParts,
  type AudioWireState,
} from '../../common/audio-request.ts'
import { createVideoLabelState, videoLabelText, type VideoLabelState } from '../../common/video-label.ts'
import {
  NO_RESOLVED_IMAGES,
  offloadRequestImagesWithStickyBudget,
  requestImageTarget,
  unavailableImageText,
  type CompatImageRequestTarget,
  type ImageTargetLimit,
  type ResolvedRequestImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  CODEX_IMAGE_MAX_EDGE,
  CODEX_IMAGE_MAX_PATCHES,
  CODEX_IMAGE_PATCH_SIZE,
  CODEX_ORIGINAL_IMAGE_MAX_EDGE,
  CODEX_ORIGINAL_IMAGE_MAX_PATCHES,
  CODEX_REQUEST_IMAGE_SHARE,
  DEFAULT_CODEX_MAX_IMAGE_BYTES,
  isCodexImageByteBudget,
} from '../../../shared/codex-image-budget.ts'
import { VIDEO_READ_TOOL_NAME, videoReadAvailable } from '../../common/video-read-tool.ts'
import { createHash } from 'node:crypto'
import { codexDefaultOutputVerbosity, codexModelSupportsAudioInput, codexModelSupportsVideoRead, codexUltraWireEffort, reasoningEffortsForModel, ULTRA_REASONING_EFFORT, codexModelSupportsImageInput, codexModelSupportsReasoningSummary, codexModelUsesResponsesLite, codexWireReasoningEffort } from '../../../shared/model-catalog.ts'
import { isPersistentReasoningRequest, PERSISTENT_MODE_INSTRUCTIONS, PERSISTENT_REASONING_EFFORT } from '../../../shared/persistent-mode.ts'
import { isUltraReasoningRequest, ULTRA_MODE_INSTRUCTIONS } from '../../../shared/ultra-mode.ts'
import type { CodexOutputVerbosity, CodexReasoningSummary } from '../../../shared/contracts.ts'
import {
  checkpointFromMetadata,
  codexRemoteCompactionEnabled,
  isCompactionItem,
  latestCodexCompaction,
  projectFreshCodexCompaction,
  type CodexRemoteCompactionCheckpoint,
} from './codex-remote-compaction.ts'

/** The Responses request body, in the field order the official client sends. The order is not
 * cosmetic: the official client keeps the routing fields first because a gateway may inspect
 * the body incrementally before a multi-megabyte `input` arrives, so `model` and `stream` have
 * to be readable without reading the whole document. */
export interface ResponsesPayload extends Record<string, unknown> {
  model: string
  stream: true
  service_tier?: string
  input: Array<Record<string, unknown>>
  /** Tool declarations; absent on a Lite request, which carries them in `input`. */
  tools?: Array<Record<string, unknown>>
  tool_choice?: string
  parallel_tool_calls?: boolean
  reasoning?: Record<string, unknown>
  store: false
  include?: string[]
  /** Stable per-conversation cache key; lets the backend reuse prompt prefix. */
  prompt_cache_key?: string
  text?: { verbosity: CodexOutputVerbosity }
}

/**
 * Wire options for one request.
 */
export interface ResponsesWireOptions {
  /** Whether the model speaks the Responses Lite protocol. Optional on purpose: without it the
   * model's own catalog decides, and a model no catalog states a protocol for is not Lite - the
   * Lite body is a different request, not a different spelling of this one. A caller that knows
   * more than the shipped table (the live listing, say) states it here. */
  useResponsesLite?: boolean
  /** Stable per-conversation identity the official client derives its item ids from. The official
   * client namespaces its item ids by the conversation thread, so the same instructions carry
   * the same id inside one conversation and a different one in another. Without a namespace the
   * id is still stable, but it is stable across conversations too. */
  idNamespace?: string
  compHash?: string
  /** A just-created checkpoint to put before the latest user turn. */
  freshCompaction?: CodexRemoteCompactionCheckpoint
  /** Effective request image budget in bytes; absent reads the deployment/default resolution. */
  imageBudget?: number
  /** Images omitted in earlier turns of this session remain omitted to keep the cached prefix stable. */
  priorDroppedImageKeys?: ReadonlySet<string>
  /** Reports the full omitted set when this request added new omissions. */
  onImageKeysDropped?: (allDroppedKeys: ReadonlySet<string>) => void
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface LocalRawImageOptions {
  baseUrl?: string
  fetchFn?: FetchLike
}

interface LocalRawImageStats {
  attempted: number
  resolved: number
  failed: number
}

/**
 * Base64 image budget for one Codex request. 2 MiB keeps the whole request inside the measured
 * passing band. It is a transport limit, not an API limit; the saved line setting can raise or
 * lower it, and `DSH_CODEX_MAX_IMAGE_BYTES` overrides both. Only the image contribution is bounded.
 */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = DEFAULT_CODEX_MAX_IMAGE_BYTES

/** GPT high-detail targets: long edge 2048 and at most 2500 32 px patches. */
export const CODEX_IMAGE_TARGET_LIMIT: ImageTargetLimit = {
  patchSize: CODEX_IMAGE_PATCH_SIZE,
  maxPatches: CODEX_IMAGE_MAX_PATCHES,
}

/**
 * Original-detail targets: long edge 6000 and at most 10,000 32 px patches. The official client's
 * unified image budget prepares every image a Responses Lite model receives to these limits.
 */
export const CODEX_ORIGINAL_IMAGE_TARGET_LIMIT: ImageTargetLimit = {
  patchSize: CODEX_IMAGE_PATCH_SIZE,
  maxPatches: CODEX_ORIGINAL_IMAGE_MAX_PATCHES,
}

/**
 * Base64 bytes one image may take: its share of the request budget. Below the sticky budget's
 * low mark (half the budget), so a trim always leaves the newest images in place. Without a
 * share, two 800 KB screenshots (about 1.07 MB each once encoded) were each over that low mark,
 * and trimming for the second dropped both.
 */
export function codexImageShareBytes(budget: number): number {
  return Math.max(1, Math.floor(budget / CODEX_REQUEST_IMAGE_SHARE))
}

/** Room for the `data:<type>;base64,` header, so the data URL as a whole stays within the share. */
const DATA_URL_HEADER_ALLOWANCE = 32

/** Per-image preparation for one request: the official size limits for the model and the share. */
interface CodexImagePolicy {
  readonly edge: number
  readonly limit: ImageTargetLimit
  readonly shareBytes: number
}

/** Original detail for Responses Lite models, as the official unified image budget does; high detail otherwise. */
function codexImagePolicy(useResponsesLite: boolean, budget: number): CodexImagePolicy {
  return {
    edge: useResponsesLite ? CODEX_ORIGINAL_IMAGE_MAX_EDGE : CODEX_IMAGE_MAX_EDGE,
    limit: useResponsesLite ? CODEX_ORIGINAL_IMAGE_TARGET_LIMIT : CODEX_IMAGE_TARGET_LIMIT,
    shareBytes: codexImageShareBytes(budget),
  }
}

/**
 * The request version one stored image needs, or nothing when it already fits: the official size
 * limits decide its dimensions, its share of the request decides its bytes. Unknown dimensions
 * leave the image as stored, for the budget to handle.
 */
function codexImageTarget(
  ref: ImageAttachmentRef,
  policy: CodexImagePolicy,
): { target: CompatImageRequestTarget & { maxPixels: number }; resized: boolean } | undefined {
  const { width, height } = ref
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined
  const sized = requestImageTarget(ref, policy.edge, policy.limit)
  const dataUrlBytes = Math.ceil(Math.max(0, ref.bytes) / 3) * 4 + DATA_URL_HEADER_ALLOWANCE
  if (sized === undefined && dataUrlBytes <= policy.shareBytes) return undefined
  const bytes = Math.max(1, Math.floor((policy.shareBytes - DATA_URL_HEADER_ALLOWANCE) * 3 / 4))
  const targetWidth = sized?.width ?? width
  const targetHeight = sized?.height ?? height
  return {
    resized: sized !== undefined,
    target: {
      width: targetWidth,
      height: targetHeight,
      maxPixels: targetWidth * targetHeight,
      maxBytes: bytes,
      maxImageBytes: bytes,
      imageTargetBytes: bytes,
    },
  }
}

/**
 * Resolve every stored image the request carries to the bytes it will send. An image over the
 * official limits or over its share is replaced by a deterministic request version from the
 * attachment store (scale, not drop), so later requests resend the same bytes. As in the shared
 * resolver, a failed resize makes the image unavailable, while a failed byte-only version falls
 * back to the stored image for the budget to handle.
 */
async function resolveCodexRequestImages(
  options: GenerateOptions,
  attachments: Pick<AttachmentStore, 'readImage'> & Partial<Pick<AttachmentStore, 'readImageRequest'>>,
  signal: AbortSignal | undefined,
  policy: CodexImagePolicy,
): Promise<ResolvedRequestImages> {
  const refs = new Map<string, ImageAttachmentRef>()
  for (const message of options.messages) {
    for (const ref of toolResultImageRefs(message.content)) refs.set(ref.attachmentId, ref)
  }
  if (refs.size === 0) return NO_RESOLVED_IMAGES
  const resolved = new Map<string, ResolvedRequestImage>()
  await Promise.all([...refs].map(async ([attachmentId, ref]) => {
    try {
      const request = codexImageTarget(ref, policy)
      if (request !== undefined && attachments.readImageRequest !== undefined) {
        try {
          const version = await attachments.readImageRequest(ref, request.target, signal)
          // A version larger than asked for means the store ignored the target.
          if (Math.max(version.width, version.height) <= Math.max(request.target.width, request.target.height)) {
            resolved.set(attachmentId, { kind: 'inline', mediaType: version.mediaType, data: Buffer.from(version.data).toString('base64') })
            return
          }
          if (request.resized) {
            resolved.set(attachmentId, { kind: 'unavailable' })
            return
          }
        } catch (error) {
          if (request.resized || isAbortError(error, signal)) throw error
        }
      }
      const stored = await attachments.readImage(ref, signal)
      resolved.set(attachmentId, { kind: 'inline', mediaType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') })
    } catch (error) {
      if (isAbortError(error, signal)) throw error
      resolved.set(attachmentId, { kind: 'unavailable' })
    }
  }))
  return resolved
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

/** Where a message sits in the conversation: its id when it has one, its index otherwise. */
function messageOccurrence(message: Message, index: number): string {
  return typeof message.id === 'string' && message.id.trim() !== '' ? `m:${message.id}` : `i:${index}`
}

/**
 * Scope the identities of the images one message contributed to that message. The sticky budget
 * then remembers a drop per occurrence: the history keeps its bytes from request to request,
 * while a fresh read of a dropped picture is a new occurrence and is sent. The official client
 * never drops an image, so a picture the model asks for again has to reach it.
 */
function scopeImageOccurrences(
  blocks: ReadonlyArray<Record<string, unknown>>,
  message: string,
  imageIds: Map<Record<string, unknown>, string>,
): void {
  let ordinal = 0
  for (const block of blocks) {
    const id = imageIds.get(block)
    if (id === undefined) continue
    imageIds.set(block, `${message}#${ordinal}:${id}`)
    ordinal += 1
  }
}

/**
 * Placeholder left where an over-budget image was removed. A drop is remembered per occurrence,
 * so reading the file again does bring the picture back.
 */
const OMITTED_IMAGE_TEXT =
  '[image omitted to keep the request within its size limit; older images are omitted first. '
  + 'If this image is still needed, read its file again when a path is available; otherwise ask the user to attach it again.]'

/**
 * Image budget this process enforces. A deployment override wins so an operator can
 * force a smaller budget for a constrained link; otherwise the saved line setting
 * wins, then the shipped default. Parsed as bytes and ignored when it is not a
 * positive finite number, so a typo cannot silently disable the guard via NaN.
 */
export function maxRequestImageBytes(env: NodeJS.ProcessEnv = process.env, configured?: number | null): number {
  const raw = (env.DSH_CODEX_MAX_IMAGE_BYTES ?? '').trim()
  if (raw !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      const bytes = Math.floor(parsed)
      if (Number.isSafeInteger(bytes)) return bytes
    }
  }
  if (isCodexImageByteBudget(configured)) return configured
  return DEFAULT_MAX_REQUEST_IMAGE_BYTES
}

/** One outgoing image block, plus the stable identity the sticky budget remembers. */
interface WireImageOccurrence {
  readonly item: Record<string, unknown>
  readonly index: number
  readonly id: string
  readonly imageUrl: string
}

/** Register a wire image and its stable session identity at the same moment. */
function wireInputImage(
  imageUrl: string,
  id: string,
  imageIds: Map<Record<string, unknown>, string>,
): Record<string, unknown> {
  const block: Record<string, unknown> = { type: 'input_image', image_url: imageUrl }
  imageIds.set(block, id)
  return block
}

/** The local raw reference is already unique and stable across turns, so it is its own identity. */
function localRawImageKey(url: string): string {
  return `raw:${url}`
}

/**
 * Bound the built wire input with the shared high/low-water sticky budget. Every image
 * form is present here, including local raw markdown links, and the identity registry
 * keeps an omitted picture omitted on later turns so the cached prefix stops changing.
 * The shared helper works on GenerateOptions, so each wire occurrence is wrapped as one
 * synthetic attachment block and its resolved text is mapped back onto the wire block.
 */
export function offloadWireInputImages(
  input: Array<Record<string, unknown>>,
  imageIds: ReadonlyMap<Record<string, unknown>, string>,
  maxBytes: number,
  priorDroppedKeys?: ReadonlySet<string>,
): { newlyDroppedKeys: string[]; allDroppedKeys: Set<string> } {
  const occurrences: WireImageOccurrence[] = []
  for (const item of input) {
    if (!Array.isArray(item.content)) continue
    for (const [index, value] of (item.content as unknown[]).entries()) {
      if (!isRecord(value)) continue
      const block = value as Record<string, unknown>
      if (block.type !== 'input_image' || typeof block.image_url !== 'string') continue
      const id = imageIds.get(block)
      if (id === undefined) continue
      occurrences.push({ item, index, id, imageUrl: block.image_url })
    }
  }
  if (occurrences.length === 0) {
    return { newlyDroppedKeys: [], allDroppedKeys: new Set(priorDroppedKeys ?? []) }
  }
  const syntheticOptions = {
    messages: occurrences.map((occurrence, index) => ({
      id: `wire-image-${index}`,
      role: 'user' as const,
      source: { kind: 'user' },
      content: [{
        type: 'image' as const,
        attachment: {
          attachmentId: occurrence.id,
          mediaType: 'image/png',
          bytes: occurrence.imageUrl.length,
          width: 1,
          height: 1,
        },
      }],
    })),
  } as unknown as GenerateOptions
  const syntheticImages: ResolvedRequestImages = new Map(occurrences.map((occurrence) => [
    occurrence.id,
    { kind: 'inline', mediaType: 'image/png', data: occurrence.imageUrl },
  ]))
  const result = offloadRequestImagesWithStickyBudget(
    syntheticOptions,
    maxBytes,
    Math.max(1, Math.floor(maxBytes / 2)),
    syntheticImages,
    priorDroppedKeys,
  )
  result.options.messages.forEach((message, index) => {
    const replacement = message.content[0]
    if (replacement?.type !== 'text') return
    const occurrence = occurrences[index]!
    const content = occurrence.item.content as Array<Record<string, unknown>>
    // The shared text says the picture stays omitted; here only this occurrence does.
    content[occurrence.index] = { type: 'input_text', text: OMITTED_IMAGE_TEXT }
  })
  return { newlyDroppedKeys: result.newlyDroppedKeys, allDroppedKeys: result.allDroppedKeys }
}


function createCallIdNormalizer(): (value: unknown) => string {
  const normalizedByOriginal = new Map<string, string>()
  const originalByNormalized = new Map<string, string>()

  return (value) => {
    const original = String(value)
    const existing = normalizedByOriginal.get(original)
    if (existing !== undefined) return existing

    const claim = (candidate: string): boolean => {
      const owner = originalByNormalized.get(candidate)
      if (owner !== undefined && owner !== original) return false
      normalizedByOriginal.set(original, candidate)
      originalByNormalized.set(candidate, original)
      return true
    }

    if (original.length <= 64 && claim(original)) return original
    for (let attempt = 0; ; attempt++) {
      const material = attempt === 0 ? original : `${original}\0${attempt}`
      const candidate = `dsh_${createHash('sha256').update(material).digest('hex').slice(0, 60)}`
      if (claim(candidate)) return candidate
    }
  }
}

function normalizeReplayCallIds(
  items: Array<Record<string, unknown>> | null,
  normalizeCallId: (value: unknown) => string,
): Array<Record<string, unknown>> | null {
  if (items === null) return null
  return items.map((item) => typeof item.call_id === 'string'
    ? { ...item, call_id: normalizeCallId(item.call_id) }
    : item)
}

export async function buildResponsesPayload(
  options: GenerateOptions,
  attachments: Pick<AttachmentStore, 'readImage'> & Partial<Pick<AttachmentStore, 'imageLimits' | 'readFileStream' | 'readImageRequest'>>,
  localRawImages: LocalRawImageOptions = {},
  outputVerbosity: CodexOutputVerbosity | null = null,
  fastMode: boolean = false,
  reasoningSummary: CodexReasoningSummary | null = null,
  promptCacheKey?: string,
  wire: ResponsesWireOptions = {},
): Promise<ResponsesPayload> {
  // The caller's answer wins; without one the model's own catalog decides, and
  // a model no catalog states a protocol for is not Lite.
  const useResponsesLite = wire.useResponsesLite ?? codexModelUsesResponsesLite(options.model)
  const persistent = isPersistentReasoningRequest(options)
  const supportsImages = supportsImageInput(options)
  const resolveLocalRawImages = supportsImages
  const imageBudget = wire.imageBudget ?? maxRequestImageBytes()
  const resolvedImages = supportsImages
    ? await resolveCodexRequestImages(options, attachments, options.signal, codexImagePolicy(useResponsesLite, imageBudget))
    : NO_RESOLVED_IMAGES
  const wireImageIds = new Map<Record<string, unknown>, string>()
  // Recordings are read once per request; a model without audio input gets a
  // stated omission instead, so a model switch never silently drops a clip.
  const supportsAudio = supportsAudioInput(options)
  const audio = createAudioWireState(
    supportsAudio,
    supportsAudio && requestHasAudio(options)
      ? await resolveRequestAudio(options, attachments, options.signal)
      : NO_RESOLVED_AUDIO,
  )
  const media: MediaWireState = { audio, video: createVideoLabelState(supportsVideoRead(options)) }
  const normalizeCallId = createCallIdNormalizer()
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const instructionParts = [
    options.system?.trim(),
    leadingSystemPrompt(options.messages, leadingEnd),
    gptEngineeringGuidance(options.tools),
    commandToolInstruction(options.tools),
    runCodeInstruction(options.tools),
    persistent ? PERSISTENT_MODE_INSTRUCTIONS : undefined,
    isUltraReasoningRequest(options) ? ULTRA_MODE_INSTRUCTIONS : undefined,
  ].filter((value): value is string => Boolean(value))

  const input: Array<Record<string, unknown>> = []
  const knownToolCalls = new Map<string, string | undefined>()
  const localImageStats: LocalRawImageStats = { attempted: 0, resolved: 0, failed: 0 }
  const nativeCompaction = latestCodexCompaction(options.messages, options.model, wire.compHash ?? null)
  // A Responses function_call_output carries text only. Images returned by a
  // tool wait here and ride one user item after the contiguous tool outputs.
  const pendingToolImages: Array<Record<string, unknown>> = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    input.push({ role: 'user', content: pendingToolImages.splice(0) })
  }
  for (let messageIndex = leadingEnd; messageIndex < options.messages.length; messageIndex += 1) {
    const message = options.messages[messageIndex]!
    const toolResult = message.content.find((block) => block.type === 'tool-result')
    if (toolResult?.type !== 'tool-result') flushToolImages()
    // The opaque checkpoint replaces earlier wire input only; DSH keeps the
    // original transcript for display, editing and a later local fallback.
    if (nativeCompaction !== null && messageIndex < nativeCompaction.index && message.role !== 'developer') continue
    if (message.role === 'system') {
      // Mid-conversation incremental system updates stay in place as developer
      // input items so the base_instructions prefix cache
      // stays intact and initial system rules are never discarded.
      const text = extractSystemText(message.content)
      if (text !== '') input.push({ role: 'developer', content: [{ type: 'input_text', text }] })
      continue
    }
    const replayItems = normalizeReplayCallIds(replayOutputItems(message, options.model, wire.compHash ?? null), normalizeCallId)
    if (message.role === 'assistant' && replayItems !== null) {
      input.push(...replayItems)
      for (const item of replayItems) {
        if (item.type === 'function_call' && typeof item.call_id === 'string') {
          knownToolCalls.set(item.call_id, typeof item.name === 'string' ? item.name : undefined)
        }
      }
      if (!replayItems.some((item) => item.type === 'message')) {
        const content = await mapContent(
          message,
          attachments,
          options.signal,
          localRawImages,
          localImageStats,
          resolveLocalRawImages,
          media,
          resolvedImages,
          wireImageIds,
        )
        if (content.length > 0) input.push({ role: message.role, content })
      }
      appendMissingToolCalls(input, knownToolCalls, message, normalizeCallId)
      continue
    }
    if (toolResult?.type === 'tool-result') {
      const originalCallId = String(toolResult.toolCallId)
      const callId = normalizeCallId(originalCallId)
      const rawOutput = blocksToText(toolResult.content)
      if (knownToolCalls.has(callId)) {
        const output = toolResult.isError && knownToolCalls.get(callId) === 'run_code'
          ? runCodeErrorOutput(rawOutput)
          : rawOutput
        input.push({ type: 'function_call_output', call_id: callId, output })
      } else {
        // A compacted or interrupted history can retain a tool result after its
        // call was dropped. Preserve the useful result as text instead of
        // sending an invalid orphan function_call_output that the API rejects.
        input.push({
          role: 'user',
          content: [{
            type: 'input_text',
            text: `Tool result for unavailable call ${originalCallId}${toolResult.isError ? ' (error)' : ''}:\n${rawOutput}`,
          }],
        })
      }
      if (supportsImages) {
        const imageRefs = toolResultImageRefs(toolResult.content)
        if (imageRefs.length > 0) {
          const parts = toolResultImageParts(imageRefs, resolvedImages, wireImageIds)
          scopeImageOccurrences(parts, messageOccurrence(message, messageIndex), wireImageIds)
          pendingToolImages.push(...parts)
        }
      }
      // A function_call_output carries text only, so a tool's audio (a video read's
      // soundtrack) rides the same user item as its images.
      pendingToolImages.push(...toolResultAudioParts(toolResult.content, audio))
      continue
    }
    if (message.role === 'developer') {
      input.push(...toolChangeItems(message, options.tools, wire.idNamespace))
      const rest = message.content.filter(
        (block) => block.type !== 'tool-addition' && block.type !== 'tool-removal',
      )
      if (rest.length > 0) {
        const content = await mapContent(
          { ...message, content: rest } as typeof message,
          attachments,
          options.signal,
          localRawImages,
          localImageStats,
          resolveLocalRawImages,
          media,
          resolvedImages,
          wireImageIds,
        )
        if (content.length > 0) input.push({ role: 'developer', content })
      }
      continue
    }
    const content = await mapContent(
      message,
      attachments,
      options.signal,
      localRawImages,
      localImageStats,
      resolveLocalRawImages,
      media,
      resolvedImages,
      wireImageIds,
    )
    scopeImageOccurrences(content, messageOccurrence(message, messageIndex), wireImageIds)
    if (content.length > 0) input.push({ role: message.role, content })
    if (message.role === 'assistant') {
      appendMissingToolCalls(input, knownToolCalls, message, normalizeCallId)
    }
  }
  flushToolImages()

  // Bound the image payload HERE, on the built input, because this is the only
  // point where every image form is visible: pasted attachments, tool-read
  // images inlined from local markdown links, and tool-result images have all
  // become `input_image` items by now.
  const imageOffload = offloadWireInputImages(input, wireImageIds, imageBudget, wire.priorDroppedImageKeys)
  if (imageOffload.newlyDroppedKeys.length > 0) wire.onImageKeysDropped?.(imageOffload.allDroppedKeys)

  const instructions = [
    ...instructionParts,
    localRawImageInstruction(localImageStats),
  ].filter((value): value is string => Boolean(value))
  const instructionText = instructions.join('\n\n')

  // The two items the official client puts at the HEAD of `input`, in this order: the tool
  // declarations (Lite only) and the base instructions.
  const prefix: Array<Record<string, unknown>> = []
  const allTools = options.tools ?? []
  // A deferred declaration is deliberately NOT in the standard head. It rides an
  // `additional_tools` item at the position where the change happened, so the declaration
  // set at the head stays byte-identical for the life of the conversation and the cached
  // prefix survives.
  const tools = allTools.filter((tool) => tool.deferLoading !== true)
  if (useResponsesLite && allTools.length > 0) {
    prefix.push(additionalToolsItem(allTools, wire.idNamespace))
  }
  // No instructions means no message: an empty developer item would be a
  // conversation turn that says nothing.
  if (instructionText !== '') {
    prefix.push(developerMessageItem(instructionText, wire.idNamespace, useResponsesLite))
  }
  input.unshift(...prefix)

  const toolDeclarations = tools.length > 0 ? tools.map(toolDeclaration) : undefined
  const reasoning = reasoningBlock(options, reasoningSummary, useResponsesLite, persistent)
  // "Follow the provider" is the user's default, and the provider's own client sends the
  // catalog's `default_verbosity` (low) on every request. Omitting the field is NOT the same
  // thing: the server then applies its own implicit medium, so a user who never opened this
  // setting was getting answers more verbose — and more expensive — than the official client
  // does.
  const providerVerbosity = codexDefaultOutputVerbosity(options.model)
  const text = providerVerbosity !== undefined
    ? { verbosity: outputVerbosity ?? providerVerbosity }
    : undefined
  // Do not reintroduce it.
  const payload: ResponsesPayload = {
    model: options.model,
    stream: true,
    ...(fastMode ? { service_tier: 'priority' } : {}),
    input,
    // A Lite request declares its tools inside `input`; the standard shape keeps
    // them at the top level.
    ...(toolDeclarations !== undefined && !useResponsesLite ? { tools: toolDeclarations } : {}),
    // The official request always states both controls, including a request
    // with no tools. Lite runs one tool call at a time, so its flag is false.
    tool_choice: 'auto',
    parallel_tool_calls: !useResponsesLite,
    ...(reasoning !== undefined ? { reasoning } : {}),
    store: false,
    include: ['reasoning.encrypted_content'],
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    ...(text !== undefined ? { text } : {}),
  }
  return wire.freshCompaction === undefined ? payload : projectFreshCodexCompaction(payload, wire.freshCompaction)
}


/** One tool declaration, in the shape the Responses API expects. `strict` is false because
 * DSH's tool schemas are not strict-compatible: a strict declaration demands that every
 * property be required and that extra properties be rejected, which these schemas are not
 * written for. The official client declares its own tools the same way. */
function toolDeclaration(tool: NonNullable<GenerateOptions['tools']>[number]): Record<string, unknown> {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    strict: false,
    // A deferred definition stays deferred on the wire: the backend decides when
    // to load it, so the flag has to travel with the declaration.
    ...(tool.deferLoading === true ? { defer_loading: true } : {}),
    parameters: tool.parameters,
  }
}

/**
 * The Lite tool declaration: every tool inside one `functions` namespace. Lite does not send
 * loose function tools. It sends a namespace, and the model calls into it, so the call keeps
 * the plain tool name and carries the namespace beside it.
 */
function liteToolsNamespace(tools: NonNullable<GenerateOptions['tools']>): Record<string, unknown> {
  return {
    type: 'namespace',
    name: 'functions',
    description: '',
    tools: tools.map(toolDeclaration),
  }
}

/**
 * The `additional_tools` item a Lite request carries. It is an input item, not a top-level
 * field, so the tool declarations travel with the conversation instead of beside it. No tools
 * means no item at all: an empty declaration would announce a namespace with nothing in it.
 */
function additionalToolsItem(
  tools: NonNullable<GenerateOptions['tools']>,
  idNamespace: string | undefined,
): Record<string, unknown> {
  const declarations = [liteToolsNamespace(tools)]
  return {
    type: 'additional_tools',
    id: stableItemId('at', idNamespace, JSON.stringify(declarations)),
    role: 'developer',
    tools: declarations,
  }
}

/** The input items one mid-conversation tool change becomes. The item carries the full
 * definition, so the head never has to grow it: everything before this position keeps its
 * cached prefix and the backend reads the new tool from here onward. A removal has no wire
 * form of its own — there is no `tool_removal` item — so the declaration stays exactly where
 * it is and this note tells the model the tool is gone. */
function toolChangeItems(
  message: { readonly content: readonly { readonly type?: string }[] },
  tools: GenerateOptions['tools'],
  idNamespace: string | undefined,
): Record<string, unknown>[] {
  const byName = new Map((tools ?? []).map((tool) => [tool.name, tool]))
  const added: Record<string, unknown>[] = []
  const removed: string[] = []
  for (const block of message.content as readonly Record<string, unknown>[]) {
    const name = typeof block['toolName'] === 'string' ? block['toolName'] : ''
    if (name === '') continue
    if (block['type'] === 'tool-addition') {
      const tool = byName.get(name)
      // An addition names a declaration; the definition itself travels here.
      if (tool !== undefined) added.push(toolDeclaration(tool))
    } else if (block['type'] === 'tool-removal') {
      removed.push(name)
    }
  }
  const items: Record<string, unknown>[] = []
  if (added.length > 0) {
    items.push({
      type: 'additional_tools',
      id: stableItemId('at', idNamespace, JSON.stringify(added)),
      role: 'developer',
      tools: added,
    })
  }
  if (removed.length > 0) {
    const text = toolRemovalNotice(removed)
    items.push({
      type: 'message',
      id: stableItemId('msg', idNamespace, text),
      role: 'developer',
      content: [{ type: 'input_text', text }],
    })
  }
  return items
}

/** The same request with every tool change taken back out. This is the shape a backend that
 * refuses the update channel gets: the complete current declaration list at the head, no
 * change messages, no deferred markers. It is exactly what the line sent before the capability
 * existed, so the fallback costs a cache miss and nothing else. */
export function withoutCodexToolChanges<T extends GenerateOptions>(options: T): T {
  const messages = options.messages.filter((message) => !(message.role === 'developer'
    && Array.isArray(message.content)
    && message.content.some((block) => block.type === 'tool-addition' || block.type === 'tool-removal')))
  const tools = options.tools?.map(({ deferLoading: _deferred, ...tool }) => tool)
  return {
    ...options,
    messages,
    ...(tools === undefined ? {} : { tools }),
  }
}

function toolRemovalNotice(names: readonly string[]): string {
  const list = names.map((name) => `"${name}"`).join(', ')
  return names.length === 1
    ? `[The tool ${list} is no longer available. Do not call it again: any call will fail.]`
    : `[The tools ${list} are no longer available. Do not call them again: any call will fail.]`
}

export const CODEX_BASE_INSTRUCTIONS_KIND = 'model.base_instructions'

/** The base instructions as a developer message. The official client marks the item with the
 * `model.base_instructions` kind, so the backend can tell the base instructions apart from any
 * other developer message in the conversation. Only Lite keeps the per-content attribution:
 * the standard shape has no room for it. */
function developerMessageItem(
  text: string,
  idNamespace: string | undefined,
  useResponsesLite: boolean,
): Record<string, unknown> {
  return {
    type: 'message',
    id: stableItemId('msg', idNamespace, text),
    role: 'developer',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: [CODEX_BASE_INSTRUCTIONS_KIND],
      ...(useResponsesLite
        ? { content_item_metadata: [{ provenance: { type: 'harness', hook: false } }] }
        : {}),
    },
  }
}

/** The reasoning block for one request. A Lite request asks for the WHOLE conversation as
 * reasoning context, because Lite replays the conversation itself rather than sending the
 * reasoning of the current turn only. The standard shape omits the field, which is how the
 * backend is told to use the current turn. */
/** What the official client sends for Persistent: its local `persistent` level resolves to `disabled`. */
const PERSISTENT_WIRE_EFFORT = 'disabled'

function reasoningBlock(
  options: GenerateOptions,
  reasoningSummary: CodexReasoningSummary | null,
  useResponsesLite: boolean,
  persistent: boolean,
): Record<string, unknown> | undefined {
  const context = useResponsesLite ? { context: 'all_turns' } : {}
  const summary = reasoningSummary === null || reasoningSummary === 'none' ? undefined : reasoningSummary
  // The official client sends Persistent as the effort the Responses API names
  // `disabled`; the developer section carries the behaviour. An auxiliary call
  // that only inherited the pseudo level sends no effort at all.
  if (persistent) {
    return summary !== undefined && codexModelSupportsReasoningSummary(options.model)
      ? { effort: PERSISTENT_WIRE_EFFORT, summary, ...context }
      : { effort: PERSISTENT_WIRE_EFFORT, ...context }
  }
  if (options.reasoningEffort === PERSISTENT_REASONING_EFFORT || options.reasoningEffort === undefined) {
    return useResponsesLite ? context : undefined
  }
  // Ultra is a mode: the wire carries the effort the official client resolves it to.
  const effort = options.reasoningEffort === ULTRA_REASONING_EFFORT
    ? codexUltraWireEffort(options.model, reasoningEffortsForModel(options.model))
    : codexWireReasoningEffort(options.model, options.reasoningEffort)
  return summary !== undefined && codexModelSupportsReasoningSummary(options.model)
    ? { effort, summary, ...context }
    : { effort, ...context }
}

/**
 * RFC 4122 namespace OID, the namespace the official client derives its item
 * ids from.
 */
const UUID_NAMESPACE_OID = Buffer.from('6ba7b8129dad11d180b400c04fd430c8', 'hex')

/**
 * Namespace used when the caller named no conversation. The ids stay stable, but they are
 * stable across conversations too - the price of a request that arrived without a conversation
 * identity.
 */
const DEFAULT_ID_NAMESPACE = 'dsh-chatgpt-subscription'

/** A stable item id, in the official client's `msg_`/`at_` shape. The official client
 * namespaces the id by the conversation thread and then by the item's own content, so the same
 * instructions carry the same id in the same conversation - which is what lets the backend
 * recognise a retried request - and a different one in another conversation. */
function stableItemId(prefix: 'msg' | 'at', idNamespace: string | undefined, material: string): string {
  const namespace = uuidV5Bytes(UUID_NAMESPACE_OID, Buffer.from(idNamespace ?? DEFAULT_ID_NAMESPACE, 'utf8'))
  return `${prefix}_${formatUuid(uuidV5Bytes(namespace, Buffer.from(material, 'utf8')))}`
}

/**
 * RFC 4122 version 5 UUID (SHA-1) as raw bytes.
 */
function uuidV5Bytes(namespace: Buffer, name: Buffer): Buffer {
  const digest = createHash('sha1').update(namespace).update(name).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return bytes
}

/**
 * Format raw UUID bytes as the canonical 8-4-4-4-12 text form.
 */
function formatUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function runCodeInstruction(tools: GenerateOptions['tools']): string | undefined {
  if (!tools?.some((tool) => tool.name === 'run_code')) return undefined
  return 'run_code compatibility rule: its code is parsed as strict JavaScript/TypeScript before execution. Shell commands are nested string data: JavaScript template literals may consume ${...}, backticks, backslashes, and escape sequences before PowerShell, Bash, or POSIX sh sees them. On Windows, avoid embedding PowerShell containing $, ${...}, backslashes, or here-strings in template literals; String.raw does not disable ${...} interpolation. On Linux, prefer ordinary quoted strings or write a script file before invoking bash/sh, especially for commands containing backticks or ${...}. Prefer arrays of ordinary quoted strings joined with "\\n", escaping backslashes, or use a file-write tool for large scripts.'
}

function localRawImageInstruction(stats: LocalRawImageStats): string | undefined {
  if (stats.failed === 0) return undefined
  return 'Image attachment rule: a user message contains a markdown image link to a local/raw session URL but no structured image attachment. That link is not accessible image bytes for the provider. Do not claim to see the image; ask the user to resend it as an actual image attachment if visual inspection is required.'
}

function supportsImageInput(options: GenerateOptions): boolean {
  return options.provider === 'codex-chatgpt' && codexModelSupportsImageInput(options.model)
}

function supportsAudioInput(options: GenerateOptions): boolean {
  return options.provider === 'codex-chatgpt' && codexModelSupportsAudioInput(options.model)
}

/** The subscription has no hosted video tool; a video is offered only when the local reader is declared. */
function supportsVideoRead(options: GenerateOptions): boolean {
  return options.provider === 'codex-chatgpt'
    && codexModelSupportsVideoRead(options.model)
    && videoReadAvailable()
    && (options.tools ?? []).some((tool) => tool.name === VIDEO_READ_TOOL_NAME)
}

interface MediaWireState {
  readonly audio: AudioWireState
  readonly video: VideoLabelState
}

function commandToolInstruction(tools: GenerateOptions['tools']): string | undefined {
  const names = tools
    ?.filter((tool) => isCommandTool(tool.name))
    .map((tool) => tool.name)
  if (!names?.length) return undefined
  const uniqueNames = [...new Set(names)]
  const normalized = uniqueNames.map((name) => name.toLowerCase())
  const shellGuidance = [
    normalized.some((name) => name === 'pwsh' || name.includes('powershell'))
      ? 'For pwsh/PowerShell, use native PowerShell syntax and native Windows paths.'
      : undefined,
    normalized.includes('bash')
      ? 'For bash, use native POSIX paths and Bash syntax in a fresh non-interactive process.'
      : undefined,
    normalized.some((name) => name === 'sh' || name === 'shell')
      ? 'For sh/generic shell, prefer portable POSIX syntax and avoid Bash-only arrays, [[ ... ]], process substitution, and source.'
      : undefined,
  ].filter((value): value is string => value !== undefined).join(' ')
  return `Command tool compatibility rule (${uniqueNames.join(', ')}): each command call runs in a fresh process, so do not rely on cd, aliases, functions, or variables from previous calls; set workdir when the tool supports it. ${shellGuidance} For deletion or move operations, first resolve and verify exact absolute target paths, then operate on those literal paths only; avoid dynamically deleting paths built from home-directory expansion, wildcards, command substitution, or another shell's output. If downloads fail with TLS credential or connection-closed errors, treat that as an environment/network failure and use local sources or report the limitation instead of cycling through equivalent download commands.`
}

function isCommandTool(name: string): boolean {
  const normalized = name.toLowerCase()
  return normalized === 'pwsh'
    || normalized === 'powershell'
    || normalized === 'bash'
    || normalized === 'sh'
    || normalized === 'shell'
}

function appendMissingToolCalls(
  input: Array<Record<string, unknown>>,
  knownToolCalls: Map<string, string | undefined>,
  message: Message,
  normalizeCallId: (value: unknown) => string,
): void {
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue
    const callId = normalizeCallId(block.id)
    if (knownToolCalls.has(callId)) continue
    input.push({
      type: 'function_call',
      call_id: callId,
      name: block.name,
      arguments: block.arguments,
    })
    knownToolCalls.set(callId, block.name)
  }
}

function runCodeErrorOutput(output: string): string {
  if (!isRunCodeParserError(output)) return output
  return `${output}\n\nCompatibility hint: run_code failed while parsing strict JavaScript/TypeScript, before the nested tool ran. Shell commands are nested string data; template literals can consume \${...}, backticks, backslashes, and escape sequences before PowerShell, Bash, or POSIX sh sees them, and String.raw does not prevent \${...} interpolation. Build the script from ordinary quoted strings joined with "\\n", or write a script file with a dedicated file tool and then invoke the shell.`
}

function isRunCodeParserError(output: string): boolean {
  return /(?:Legacy octal escape is not permitted in strict mode|Unexpected token|Invalid or unexpected token|Unterminated template|Expected ['"]?\}['"]?)/i.test(output)
}

/** The initial system prompt folded into the leading `base_instructions` item. Only leading
 * contiguous `system` messages belong here; any `system` message appended mid-conversation
 * (DSH 0.2.3+ incremental system updates) stays in `input` at its original position so the
 * base prompt is preserved and the prompt cache prefix is not invalidated. */
function leadingSystemPrompt(messages: readonly Message[], leadingEnd: number): string | undefined {
  const parts: string[] = []
  for (let index = 0; index < leadingEnd; index += 1) {
    const message = messages[index]
    if (message === undefined) continue
    const text = extractSystemText(message.content)
    if (text !== '') parts.push(text)
  }
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

async function mapContent(
  message: Message,
  attachments: Pick<AttachmentStore, 'readImage'> & Partial<Pick<AttachmentStore, 'imageLimits' | 'readImageRequest'>>,
  signal: AbortSignal | undefined,
  localRawImages: LocalRawImageOptions,
  localImageStats: LocalRawImageStats,
  resolveLocalRawImages: boolean,
  media: MediaWireState,
  images: ResolvedRequestImages,
  imageIds: Map<Record<string, unknown>, string>,
): Promise<Array<Record<string, unknown>>> {
  const result: Array<Record<string, unknown>> = []
  for (const block of message.content) {
    if (block.type === 'text') {
      if (message.role === 'user') {
        result.push(...await mapUserText(block.text, attachments, signal, localRawImages, localImageStats, resolveLocalRawImages, imageIds))
      } else {
        result.push({ type: 'output_text', text: block.text })
      }
    } else if (block.type === 'image') {
      if (message.role !== 'user') continue
      if (resolveLocalRawImages) {
        const resolved = images.get(block.attachment.attachmentId)
        if (resolved?.kind !== 'inline') {
          result.push({ type: 'input_text', text: unavailableImageText(block as unknown as Record<string, unknown>) })
        } else {
          result.push(wireInputImage(
            `data:${resolved.mediaType};base64,${resolved.data}`,
            block.attachment.attachmentId,
            imageIds,
          ))
        }
      } else {
        result.push(wireInputImage(
          await storedImageDataUrl(block.attachment, attachments, signal),
          block.attachment.attachmentId,
          imageIds,
        ))
      }
    } else if (block.type === 'audio') {
      if (message.role !== 'user') continue
      result.push(...audioInputParts(block as unknown as Record<string, unknown>, media.audio))
    } else if (block.type === 'video') {
      if (message.role !== 'user') continue
      result.push({ type: 'input_text', text: videoLabelText(block as unknown as Record<string, unknown>, media.video) })
    }
  }
  return result
}

async function mapUserText(
  text: string,
  attachments: Partial<Pick<AttachmentStore, 'imageLimits'>>,
  signal: AbortSignal | undefined,
  localRawImages: LocalRawImageOptions,
  localImageStats: LocalRawImageStats,
  resolveLocalRawImages: boolean,
  imageIds: Map<Record<string, unknown>, string>,
): Promise<Array<Record<string, unknown>>> {
  const links = markdownImageLinks(text)
  if (links.length === 0) return [{ type: 'input_text', text }]
  if (!resolveLocalRawImages) {
    localImageStats.failed += links.length
    return [{ type: 'input_text', text }]
  }
  const result: Array<Record<string, unknown>> = []
  let cursor = 0
  for (const match of links) {
    if (match.start > cursor) {
      pushInputText(result, text.slice(cursor, match.start))
    }
    localImageStats.attempted++
    const image = await localRawImageDataUrl(
      match.url,
      localRawImages,
      attachments.imageLimits?.maxImageBytes,
      signal,
    )
    if (image === null) {
      localImageStats.failed++
      pushInputText(result, text.slice(match.start, match.end))
    } else {
      localImageStats.resolved++
      result.push(wireInputImage(image, localRawImageKey(match.url), imageIds))
    }
    cursor = match.end
  }
  if (cursor < text.length) {
    pushInputText(result, text.slice(cursor))
  }
  return result.length > 0 ? result : [{ type: 'input_text', text }]
}

function pushInputText(content: Array<Record<string, unknown>>, text: string): void {
  if (text === '') return
  const previous = content.at(-1)
  if (previous?.type === 'input_text' && typeof previous.text === 'string') {
    previous.text += text
  } else {
    content.push({ type: 'input_text', text })
  }
}

function markdownImageLinks(text: string): Array<{ start: number; end: number; url: string }> {
  const links: Array<{ start: number; end: number; url: string }> = []
  const pattern = /!\[[^\]]*\]\(([^)\s]+)\)/gi
  for (const match of text.matchAll(pattern)) {
    const url = match[1]
    if (match.index === undefined || !isLocalRawImageReference(url)) continue
    links.push({ start: match.index, end: match.index + match[0].length, url })
  }
  return links
}

async function localRawImageDataUrl(
  rawUrl: string,
  options: LocalRawImageOptions,
  maxBytes: number | undefined,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const url = localRawImageUrl(rawUrl, options.baseUrl)
  if (url === null) return null
  let response: Response
  try {
    response = await (options.fetchFn ?? fetch)(url, { signal, redirect: 'error' })
  } catch {
    return null
  }
  if (!response.ok) return null
  const contentLength = Number(response.headers.get('content-length') ?? NaN)
  if (maxBytes !== undefined && Number.isFinite(contentLength) && contentLength > maxBytes) return null
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch {
    return null
  }
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) return null
  const mediaType = supportedImageMediaType(response.headers.get('content-type')) ?? sniffImageMediaType(bytes)
  if (mediaType === null) return null
  return bytesToDataUrl(mediaType, bytes)
}

function localRawImageUrl(rawUrl: string, baseUrl: string | undefined): string | null {
  if (!isLocalRawImageReference(rawUrl)) return null
  try {
    const url = rawUrl.startsWith('/')
      ? (baseUrl === undefined ? null : new URL(rawUrl, baseUrl))
      : new URL(rawUrl)
    if (url === null || !isLoopbackHost(url.hostname)) return null
    return url.toString()
  } catch {
    return null
  }
}

function isLocalRawImageReference(url: string): boolean {
  return /(?:^|\/)raw\/sha256:[a-f0-9]{32,}/i.test(url)
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

function supportedImageMediaType(value: string | null): ImageMediaType | null {
  const mediaType = value?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType === 'image/png'
    || mediaType === 'image/jpeg'
    || mediaType === 'image/webp'
    || mediaType === 'image/gif') {
    return mediaType
  }
  return null
}

function sniffImageMediaType(bytes: Uint8Array): ImageMediaType | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12
    && ascii(bytes, 0, 4) === 'RIFF'
    && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) return 'image/gif'
  return null
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.slice(start, end))
}

/** The fallback for a model that does not accept images; a supported model uses the resolved map. */
async function storedImageDataUrl(
  ref: ImageAttachmentRef,
  attachments: Pick<AttachmentStore, 'readImage'>,
  signal?: AbortSignal,
): Promise<string> {
  const stored = await attachments.readImage(ref, signal)
  return bytesToDataUrl(stored.ref.mediaType, stored.data)
}

function bytesToDataUrl(mediaType: ImageMediaType, data: Uint8Array): string {
  return `data:${mediaType};base64,${Buffer.from(data).toString('base64')}`
}

function blocksToText(blocks: readonly ContentBlock[]): string {
  return blocks.map((block) => {
    if (block.type === 'text' || block.type === 'reasoning') return block.text
    if (block.type === 'image') return `[image: ${block.attachment.name ?? block.attachment.attachmentId}]`
    if (block.type === 'tool-result') return blocksToText(block.content)
    return ''
  }).filter(Boolean).join('\n')
}

/** Tool results nest content; the cap prevents a malformed history from recursing forever. */
const MAX_TOOL_RESULT_IMAGE_DEPTH = 64

function toolResultImageRefs(blocks: readonly ContentBlock[], depth = 0): ImageAttachmentRef[] {
  if (depth >= MAX_TOOL_RESULT_IMAGE_DEPTH) return []
  const refs: ImageAttachmentRef[] = []
  for (const block of blocks) {
    if (block.type === 'image') refs.push(block.attachment)
    else if (block.type === 'tool-result') refs.push(...toolResultImageRefs(block.content, depth + 1))
  }
  return refs
}

function toolResultImageParts(
  refs: readonly ImageAttachmentRef[],
  images: ResolvedRequestImages,
  imageIds: Map<Record<string, unknown>, string>,
): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = []
  for (const ref of refs) {
    const resolved = images.get(ref.attachmentId)
    if (resolved?.kind !== 'inline') {
      // Do not silently drop the image: tell the model the tool result could
      // not be read instead of leaving it to infer from filename text.
      parts.push({
        type: 'input_text',
        text: unavailableImageText({ attachment: ref } as unknown as Record<string, unknown>),
      })
      continue
    }
    parts.push(wireInputImage(`data:${resolved.mediaType};base64,${resolved.data}`, ref.attachmentId, imageIds))
  }
  return parts
}

function replayOutputItems(
  message: Message,
  model: string,
  compHash: string | null,
): Array<Record<string, unknown>> | null {
  if (message.source?.kind !== 'model') return null
  const sourceProvider = typeof (message.source as { provider?: unknown }).provider === 'string'
    ? (message.source as { provider: string }).provider.trim()
    : undefined
  if (sourceProvider !== undefined && sourceProvider !== '' && sourceProvider !== 'codex-chatgpt') return null
  const replay = message.source?.replayState
  if (typeof replay !== 'object' || replay === null || Array.isArray(replay)) return null
  const envelope = replay as Record<string, unknown>
  const response = record(envelope.response)
  const replayProvider = typeof response?.provider === 'string' ? response.provider.trim() : undefined
  if (replayProvider !== undefined && replayProvider !== '' && replayProvider !== 'codex-chatgpt') return null
  const rawSourceModel = (message.source as { model?: unknown }).model
  const originModel = (typeof response?.model === 'string' && response.model.trim() !== '' ? response.model.trim() : undefined)
    ?? (typeof rawSourceModel === 'string' && rawSourceModel.trim() !== '' ? rawSourceModel.trim() : undefined)
  if (originModel !== undefined && model.trim() !== '' && originModel.toLowerCase() !== model.trim().toLowerCase()) {
    return null
  }
  const items = Array.isArray(envelope.outputItems)
    ? envelope.outputItems
    : Array.isArray(response?.outputItems)
      ? response!.outputItems as unknown[]
      : null
  if (!Array.isArray(items)) return null
  const nativeMetadata = record(response?.nativeCompaction)
  const nativeCheckpoint = checkpointFromMetadata(nativeMetadata, model, compHash)
  return structuredClone(items.filter((item): item is Record<string, unknown> => (
    typeof item === 'object' && item !== null && !Array.isArray(item)
  )).filter(item => !isCompactionItem(item) || (codexRemoteCompactionEnabled() && nativeCheckpoint !== null)))
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}
