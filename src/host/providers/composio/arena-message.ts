import { LlmError } from '../../common/llm-compat.ts'
import { SUPPORTED_IMAGE_MEDIA_TYPES } from '../../common/request-images.ts'
import { PROVIDER_NAME } from './types.ts'

/** The Arena endpoint rejects any single message above this serialized size. */
export const COMPOSIO_MAX_MESSAGE_BYTES = 256 * 1024
/** Headroom for the outer request fields and ambiguity between 256 KB and 256 KiB. */
export const COMPOSIO_MESSAGE_RESERVE_BYTES = 8 * 1024
export const COMPOSIO_MESSAGE_BUDGET_BYTES = COMPOSIO_MAX_MESSAGE_BYTES - COMPOSIO_MESSAGE_RESERVE_BYTES

export interface ComposioArenaImage {
  readonly mediaType: string
  readonly data: string
  readonly filename?: string
}

type ArenaPart =
  | { type: 'text'; text: string }
  | { type: 'file'; mediaType: string; filename: string; url: string }

export interface ComposioArenaMessage {
  readonly id: string
  readonly role: 'user'
  readonly parts: ArenaPart[]
}

const IMAGE_FILENAMES: Readonly<Record<string, string>> = {
  'image/png': 'image.png', 'image/jpeg': 'image.jpg', 'image/gif': 'image.gif', 'image/webp': 'image.webp',
}

function arenaImagePart(image: ComposioArenaImage): ArenaPart {
  const mediaType = image.mediaType.toLowerCase()
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
    throw new LlmError(PROVIDER_NAME + ' image attachment must contain valid PNG, JPEG, GIF, or WebP data.', 'INVALID_REQUEST')
  }
  return { type: 'file', mediaType, filename: image.filename ?? IMAGE_FILENAMES[mediaType]!, url: 'data:' + mediaType + ';base64,' + image.data }
}

/** The exact message object serialized by the Arena client, shared with its byte-budget guard. */
export function buildComposioArenaMessage(prompt: string, images: readonly ComposioArenaImage[] = [], id = 'dsh-' + crypto.randomUUID()): ComposioArenaMessage {
  return { id, role: 'user', parts: [{ type: 'text', text: prompt }, ...images.map(arenaImagePart)] }
}

const MEASUREMENT_ID = 'dsh-00000000-0000-0000-0000-000000000000'

/** UTF-8 bytes after JSON escaping, including every message part and wrapper. */
export function composioArenaMessageBytes(prompt: string, images: readonly ComposioArenaImage[] = []): number {
  return Buffer.byteLength(JSON.stringify(buildComposioArenaMessage(prompt, images, MEASUREMENT_ID)), 'utf8')
}

export function composioArenaMessageSizeError(bytes: number): LlmError {
  return new LlmError(PROVIDER_NAME + ' cannot fit this turn under the Arena single-message limit; the endpoint accepts a single message under ' + COMPOSIO_MAX_MESSAGE_BYTES + ' bytes, the local safety budget is ' + COMPOSIO_MESSAGE_BUDGET_BYTES + ' serialized UTF-8 bytes, and this attempt needs ' + bytes + '. Shorten the input, image attachments, or tool catalog before retrying.', 'INVALID_REQUEST')
}
