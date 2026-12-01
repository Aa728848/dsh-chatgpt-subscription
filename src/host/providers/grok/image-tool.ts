import fs from 'node:fs/promises'
import path from 'node:path'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GROK_IMAGE_TOOL_NAME } from '../../../shared/grok-contracts.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { assertPublicFetchTarget, lookupHostAddresses } from '../../infra/network/fetch-address-policy.ts'
import type { GrokAccountPool } from './pool.ts'
import { grokHeaders, grokImageEditsUrl, grokImagesUrl } from './types.ts'

const MAX_REFERENCES = 5
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024
const MAX_REMOTE_REDIRECTS = 3
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const IMAGE_MODELS = new Set(['grok-imagine-image-2.0', 'grok-imagine-image', 'grok-imagine'])
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
interface ImageReference { data: Uint8Array; mediaType: ImageMediaType; name: string }
interface GeneratedImageOutput { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string }
export interface GrokImageToolOptions { fetchFn?: typeof fetch; generationBudgetMs?: number }

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function text(value: unknown): string | undefined { return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined }
function safeDetail(value: string, token: string): string { return value.split(token).join('[redacted]').slice(0, 600) }
function sniffImage(data: Uint8Array): ImageMediaType | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 12 && String.fromCharCode(...data.slice(0, 4)) === 'RIFF' && String.fromCharCode(...data.slice(8, 12)) === 'WEBP') return 'image/webp'
  if (data.length >= 6 && String.fromCharCode(...data.slice(0, 3)) === 'GIF') return 'image/gif'
  return undefined
}
function mediaTypeForReference(name: string): ImageMediaType | undefined {
  const ext = path.extname(name).toLowerCase()
  return ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : undefined
}
async function readReferences(inputs: unknown): Promise<ImageReference[]> {
  if (inputs === undefined) return []
  if (!Array.isArray(inputs) || inputs.some(value => typeof value !== 'string')) throw new HarnessError('referenceImagePaths must be an array of local paths.', 'GROK_IMAGE_REFERENCES_INVALID')
  if (inputs.length > MAX_REFERENCES) throw new HarnessError('At most ' + MAX_REFERENCES + ' reference images are accepted.', 'GROK_IMAGE_REFERENCES_TOO_MANY')
  const result: ImageReference[] = []
  for (const input of inputs as string[]) {
    const resolved = path.resolve(input.trim())
    const stat = await fs.stat(resolved).catch(() => undefined)
    if (stat === undefined || !stat.isFile()) throw new HarnessError('Reference image is not a regular file: ' + input, 'GROK_IMAGE_REFERENCE_NOT_FILE')
    if (stat.size > MAX_REFERENCE_BYTES) throw new HarnessError('Reference image exceeds the 10 MB limit: ' + input, 'GROK_IMAGE_REFERENCE_TOO_LARGE')
    const declared = mediaTypeForReference(resolved)
    const data = await fs.readFile(resolved)
    const actual = sniffImage(data)
    if (declared === undefined || actual !== declared || actual === 'image/gif') throw new HarnessError('Reference images must be valid PNG, JPEG or WebP files: ' + input, 'GROK_IMAGE_REFERENCE_TYPE')
    result.push({ data, mediaType: actual, name: path.basename(resolved) })
  }
  return result
}
async function fetchPublicImage(url: string, fetchFn: typeof fetch, signal?: AbortSignal): Promise<Uint8Array> {
  let current = new URL(url)
  for (let redirects = 0; redirects <= MAX_REMOTE_REDIRECTS; redirects += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') throw new HarnessError('Generated image URL must be HTTP(S).', 'GROK_IMAGE_URL_INVALID')
    const addresses = await lookupHostAddresses(current.hostname).catch(() => [])
    assertPublicFetchTarget(current.hostname, addresses)
    const response = await fetchFn(current, { redirect: 'manual', signal })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (location === null) throw new HarnessError('Generated image redirect omitted Location.', 'GROK_IMAGE_REDIRECT_INVALID')
      current = new URL(location, current)
      continue
    }
    if (!response.ok) throw new HarnessError('Generated image download returned HTTP ' + response.status + '.', 'GROK_IMAGE_DOWNLOAD_FAILED')
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) throw new HarnessError('Generated image is empty or exceeds 25 MB.', 'GROK_IMAGE_TOO_LARGE')
    if (sniffImage(data) === undefined) throw new HarnessError('Generated image response is not a supported PNG/JPEG/WebP/GIF.', 'GROK_IMAGE_RESPONSE_TYPE')
    return data
  }
  throw new HarnessError('Generated image exceeded the redirect limit.', 'GROK_IMAGE_REDIRECT_LIMIT')
}

export function createGrokImageTool(attachments: AttachmentStore, pool: GrokAccountPool, options: GrokImageToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: GROK_IMAGE_TOOL_NAME,
    description: 'Generate or edit images with Grok Imagine through the configured Grok subscription or xAI API key. Supports up to five local PNG/JPEG/WebP reference images, aspect ratio, resolution and quality. Do not create a subagent for a bare image generation call.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed image prompt or edit instruction.' },
      model: { type: 'string', description: 'Grok image model; defaults to grok-imagine-image-2.0.' },
      n: { type: 'integer', description: 'Number of images, from 1 through 10.' },
      aspectRatio: { type: 'string', description: 'Aspect ratio such as 1:1, 16:9 or auto.' },
      resolution: { type: 'string', enum: ['1k', '1.5k', '2k'], description: 'Output resolution.' },
      quality: { type: 'string', enum: ['low', 'medium', 'auto'], description: 'Output quality where the model supports it.' },
      referenceImagePaths: { type: 'array', items: { type: 'string' }, description: 'Up to 5 local PNG/JPEG/WebP files to edit.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        prompt: { type: 'string', required: true }, model: { type: 'string', required: true },
        images: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
          attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', required: true },
          bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true }, name: { type: 'string' },
        } } },
      } },
      render: (_args, value): ContentBlock[] => {
        const output = value as unknown as { prompt: string; images: GeneratedImageOutput[] }
        return [
          { type: 'text', text: 'Generated ' + output.images.length + ' image(s) with Grok Imagine for: ' + output.prompt },
          ...output.images.map(image => ({ type: 'image', attachment: image as unknown as ImageAttachmentRef } as ContentBlock)),
        ]
      },
    },
    timeoutMs: 15 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate image with Grok Imagine', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'Grok image generation failed' : 'Grok image generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Image prompt cannot be empty.', 'GROK_IMAGE_PROMPT_EMPTY')
      const { credentials } = await pool.getCredentialAccount(fetchFn)
      const subscription = credentials.mode === 'subscription'
      const token = subscription ? credentials.accessToken : credentials.apiKey
      if (token === null) throw new HarnessError('Grok credentials are incomplete.', 'GROK_IMAGE_NO_CREDENTIAL')
      const model = typeof args.model === 'string' ? args.model.trim() : 'grok-imagine-image-2.0'
      if (!IMAGE_MODELS.has(model)) throw new HarnessError('Unsupported Grok image model: ' + model, 'GROK_IMAGE_MODEL_UNKNOWN')
      const n = args.n === undefined ? 1 : args.n
      if (!Number.isInteger(n) || n < 1 || n > 10) throw new HarnessError('n must be an integer from 1 through 10.', 'GROK_IMAGE_N_INVALID')
      const references = await readReferences(args.referenceImagePaths)
      const body: Record<string, unknown> = {
        model, prompt, n, response_format: 'b64_json',
        ...(typeof args.aspectRatio === 'string' && args.aspectRatio.trim() !== '' ? { aspect_ratio: args.aspectRatio.trim() } : {}),
        ...(typeof args.resolution === 'string' ? { resolution: args.resolution } : {}),
        ...(typeof args.quality === 'string' ? { quality: args.quality } : {}),
        ...(references.length === 0 ? {} : { images: references.map(reference => ({ url: 'data:' + reference.mediaType + ';base64,' + Buffer.from(reference.data).toString('base64'), type: 'image_url' })) }),
      }
      const response = await fetchFn(references.length > 0 ? grokImageEditsUrl(subscription) : grokImagesUrl(subscription), {
        method: 'POST',
        headers: grokHeaders({ subscription, token, model }),
        body: JSON.stringify(body),
        signal: exec.signal,
      })
      if (!response.ok) throw new HarnessError(safeDetail('Grok image request returned HTTP ' + response.status + ': ' + (await response.text().catch(() => '')), token), 'GROK_IMAGE_REQUEST_FAILED')
      const payload = await response.json() as unknown
      const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : []
      const rawImages: Uint8Array[] = []
      for (const row of rows) {
        if (!isRecord(row)) continue
        const base64 = text(row.b64_json)
        if (base64 !== undefined) { const data = new Uint8Array(Buffer.from(base64, 'base64')); if (sniffImage(data) === undefined) throw new HarnessError('Grok returned invalid base64 image data.', 'GROK_IMAGE_RESPONSE_TYPE'); rawImages.push(data) }
        const url = text(row.url)
        if (url !== undefined) rawImages.push(await fetchPublicImage(url, fetchFn, exec.signal))
      }
      if (rawImages.length === 0) throw new HarnessError('Grok returned neither image data nor a URL.', 'GROK_IMAGE_RESPONSE_EMPTY')
      const maxBytes = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
      const images: GeneratedImageOutput[] = []
      for (const data of rawImages) {
        if (data.byteLength > maxBytes) throw new HarnessError('Generated image exceeds this DSH attachment budget.', 'GROK_IMAGE_TOO_LARGE')
        const mediaType = sniffImage(data)!
        if (!attachments.imageLimits.mediaTypes.includes(mediaType)) throw new HarnessError('This DSH environment does not accept ' + mediaType + ' attachments.', 'GROK_IMAGE_ATTACHMENT_UNSUPPORTED')
        const saved = await attachments.saveImage({ data, mediaType, name: 'grok-imagine.' + (mediaType === 'image/jpeg' ? 'jpg' : mediaType.split('/')[1]) })
        images.push({ attachmentId: saved.attachmentId, mediaType, bytes: saved.bytes, width: saved.width, height: saved.height, ...(saved.name !== undefined ? { name: saved.name } : {}) })
      }
      if (exec.parent !== undefined) exec.deferContext(createUserMessage({
        content: images.map(image => ({ type: 'image', attachment: image as unknown as ImageAttachmentRef } as ContentBlock)),
        source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Generated images from Grok Imagine.' },
      }))
      return { prompt, model, images }
    },
  })
}
