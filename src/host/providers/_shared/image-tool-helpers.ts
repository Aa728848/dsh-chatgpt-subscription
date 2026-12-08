/** Shared local reference reader, SSRF-checked image downloader, and attachment persistence for media tools. */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { assertPublicFetchTarget, lookupHostAddresses } from '../../infra/network/fetch-address-policy.ts'

export const MAX_IMAGE_REFERENCES = 5
export const MAX_IMAGE_REFERENCE_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_REMOTE_REDIRECTS = 3
export const MAX_DOWNLOADED_IMAGE_BYTES = 25 * 1024 * 1024

export interface LocalImageReference {
  data: Uint8Array
  mediaType: ImageMediaType
  name: string
}

export interface GeneratedImageOutput {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
  name?: string
}

export const GENERATED_IMAGE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    prompt: { type: 'string', required: true },
    model: { type: 'string', required: true },
    images: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          attachmentId: { type: 'string', required: true },
          mediaType: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          name: { type: 'string' },
        },
      },
    },
  },
} as const

export function sniffImageMediaType(data: Uint8Array): ImageMediaType | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp'
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif'
  return undefined
}

export async function readLocalImageReferences(inputs: unknown, errorPrefix: string): Promise<LocalImageReference[]> {
  if (inputs === undefined) return []
  if (!Array.isArray(inputs) || inputs.some(value => typeof value !== 'string')) {
    throw new HarnessError('referenceImagePaths must be an array of local paths.', `${errorPrefix}_REFERENCES_INVALID`)
  }
  if (inputs.length > MAX_IMAGE_REFERENCES) {
    throw new HarnessError(`At most ${MAX_IMAGE_REFERENCES} reference images are accepted.`, `${errorPrefix}_REFERENCES_TOO_MANY`)
  }
  const result: LocalImageReference[] = []
  for (const input of inputs as string[]) {
    const resolved = path.resolve(input.trim())
    const stat = await fs.stat(resolved).catch(() => undefined)
    if (stat === undefined || !stat.isFile()) {
      throw new HarnessError('Reference image is not a regular file: ' + input, `${errorPrefix}_REFERENCE_NOT_FILE`)
    }
    if (stat.size > MAX_IMAGE_REFERENCE_BYTES) {
      throw new HarnessError('Reference image exceeds the 10 MB limit: ' + input, `${errorPrefix}_REFERENCE_TOO_LARGE`)
    }
    const ext = path.extname(resolved).toLowerCase()
    const declared: ImageMediaType | undefined = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : undefined
    const data = await fs.readFile(resolved)
    const actual = sniffImageMediaType(data)
    if (declared === undefined || actual !== declared) {
      throw new HarnessError('Reference images must be valid PNG, JPEG or WebP files: ' + input, `${errorPrefix}_REFERENCE_TYPE`)
    }
    result.push({ data, mediaType: actual, name: path.basename(resolved) })
  }
  return result
}

export async function fetchPublicGeneratedImage(
  url: string,
  fetchFn: typeof fetch,
  errorPrefix: string,
  signal?: AbortSignal,
  onHttpError?: (response: Response) => Promise<unknown>,
): Promise<Uint8Array> {
  let current = new URL(url)
  for (let redirects = 0; redirects <= MAX_IMAGE_REMOTE_REDIRECTS; redirects += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') {
      throw new HarnessError('Generated image URL must be HTTP(S).', `${errorPrefix}_URL_INVALID`)
    }
    const addresses = await lookupHostAddresses(current.hostname).catch(() => [])
    assertPublicFetchTarget(current.hostname, addresses)
    const response = await fetchFn(current, { redirect: 'manual', signal })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (location === null) throw new HarnessError('Generated image redirect omitted Location.', `${errorPrefix}_REDIRECT_INVALID`)
      current = new URL(location, current)
      continue
    }
    if (!response.ok) {
      if (onHttpError) throw await onHttpError(response)
      throw new HarnessError('Generated image download returned HTTP ' + response.status + '.', `${errorPrefix}_DOWNLOAD_FAILED`)
    }
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > MAX_DOWNLOADED_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new HarnessError('Generated image exceeds 25 MB.', `${errorPrefix}_TOO_LARGE`)
    }
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength === 0 || data.byteLength > MAX_DOWNLOADED_IMAGE_BYTES) {
      throw new HarnessError('Generated image is empty or exceeds 25 MB.', `${errorPrefix}_TOO_LARGE`)
    }
    if (sniffImageMediaType(data) === undefined) {
      throw new HarnessError('Generated image response is not a supported PNG/JPEG/WebP/GIF.', `${errorPrefix}_RESPONSE_TYPE`)
    }
    return data
  }
  throw new HarnessError('Generated image exceeded the redirect limit.', `${errorPrefix}_REDIRECT_LIMIT`)
}

export async function saveGeneratedImageAttachments(
  attachments: AttachmentStore,
  rawImages: readonly Uint8Array[],
  opts: { errorPrefix: string; fileStem: string; truthyNameOnly?: boolean },
): Promise<GeneratedImageOutput[]> {
  const maxBytes = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
  const images: GeneratedImageOutput[] = []
  for (const data of rawImages) {
    if (data.byteLength > maxBytes) {
      throw new HarnessError('Generated image exceeds this DSH attachment budget.', `${opts.errorPrefix}_TOO_LARGE`)
    }
    const mediaType = sniffImageMediaType(data)!
    if (!attachments.imageLimits.mediaTypes.includes(mediaType)) {
      throw new HarnessError(`This DSH environment does not accept ${mediaType} attachments.`, `${opts.errorPrefix}_ATTACHMENT_UNSUPPORTED`)
    }
    const saved = await attachments.saveImage({
      data,
      mediaType,
      name: `${opts.fileStem}.${mediaType === 'image/jpeg' ? 'jpg' : mediaType.split('/')[1]}`,
    })
    const keepName = opts.truthyNameOnly ? Boolean(saved.name) : saved.name !== undefined
    images.push({
      attachmentId: saved.attachmentId,
      mediaType,
      bytes: saved.bytes,
      width: saved.width,
      height: saved.height,
      ...(keepName ? { name: saved.name } : {}),
    })
  }
  return images
}

export function renderGeneratedImages(brand: string, value: unknown): ContentBlock[] {
  const output = value as { prompt: string; images: GeneratedImageOutput[] }
  return [
    { type: 'text', text: `Generated ${output.images.length} image(s) with ${brand} for: ${output.prompt}` },
    ...output.images.map(image => ({ type: 'image', attachment: image as unknown as ImageAttachmentRef } as ContentBlock)),
  ]
}

export function generatedImagesNotice(brand: string, images: readonly GeneratedImageOutput[]) {
  return createUserMessage({
    content: images.map(image => ({ type: 'image', attachment: image as unknown as ImageAttachmentRef } as ContentBlock)),
    source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: `Generated images from ${brand}.` },
  })
}
