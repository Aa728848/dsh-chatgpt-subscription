import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SUB2API_IMAGE_TOOL_NAME, sub2ApiUrl } from '../../../shared/sub2api-contracts.ts'
import {
  GENERATED_IMAGE_OUTPUT_SCHEMA,
  fetchPublicGeneratedImage,
  generatedImagesNotice,
  readLocalImageReferences,
  renderGeneratedImages,
  saveGeneratedImageAttachments,
  sniffImageMediaType,
} from '../_shared/image-tool-helpers.ts'
import type { Sub2ApiAccountPool } from './account-pool.ts'
import type { Sub2ApiSettingsStore } from './token-store.ts'
import {
  SUB2API_IMAGES_PATH,
  SUB2API_IMAGE_EDITS_PATH,
  sub2ApiHeaders,
  sub2ApiSafeDetail,
} from './types.ts'

export interface Sub2ApiImageToolStores {
  pool: Sub2ApiAccountPool
  settingsStore: Sub2ApiSettingsStore
}

export interface Sub2ApiImageToolOptions {
  fetchFn?: typeof fetch
}

interface Sub2ApiMediaTarget {
  baseUrl: string
  apiKey: string
  imageModel: string | null
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}
function mediaOptions(value: unknown, reserved: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new HarnessError('options must be a JSON object.', 'SUB2API_MEDIA_OPTIONS_INVALID')
  const options = value as Record<string, unknown>
  for (const key of reserved) if (Object.prototype.hasOwnProperty.call(options, key)) {
    throw new HarnessError('options cannot override the dedicated "' + key + '" argument.', 'SUB2API_MEDIA_OPTIONS_RESERVED')
  }
  try { return JSON.parse(JSON.stringify(options)) as Record<string, unknown> }
  catch { throw new HarnessError('options must be losslessly JSON-serializable.', 'SUB2API_MEDIA_OPTIONS_INVALID') }
}
async function mediaError(response: Response, operation: string, apiKey?: string): Promise<HarnessError> {
  const detail = sub2ApiSafeDetail(await response.text().catch(() => ''), apiKey, 600)
  return new HarnessError('Sub2API ' + operation + ' failed (' + response.status + ')' + (detail ? ': ' + detail : '.'), 'SUB2API_MEDIA_HTTP_' + response.status)
}
async function mediaTarget(stores: Sub2ApiImageToolStores): Promise<Sub2ApiMediaTarget> {
  const settings = await stores.settingsStore.read()
  if (!settings.enabled) throw new HarnessError('Sub2API is disabled. Enable the line before using its image tool.', 'SUB2API_LINE_DISABLED')
  const account = await stores.pool.stableAccount().catch(() => null)
  if (account === null) throw new HarnessError('Configure a Sub2API deployment and API key in the subscription hub first.', 'SUB2API_NOT_CONFIGURED')
  return { baseUrl: account.credentials.baseUrl, apiKey: account.credentials.apiKey, imageModel: settings.imageModel }
}

export function createSub2ApiImageTool(attachments: AttachmentStore, stores: Sub2ApiImageToolStores, options: Sub2ApiImageToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: SUB2API_IMAGE_TOOL_NAME,
    description: 'Generate or edit images through the active Sub2API deployment. Use the configured default image model or explicitly name another model supported by the deployment. Supports PNG/JPEG/WebP reference images and URL/base64 results. Do not create a subagent for a bare image generation call.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed image prompt or edit instruction.' },
      model: { type: 'string', description: 'Optional Sub2API image model ID; defaults to the line setting.' },
      size: { type: 'string', description: 'Output size or aspect ratio accepted by the selected model, for example 1024x1024 or 16:9.' },
      quality: { type: 'string', description: 'Optional model-specific quality string; sent verbatim.' },
      n: { type: 'integer', description: 'Number of images, from 1 through 4.' },
      referenceImagePaths: { type: 'array', items: { type: 'string' }, description: 'Up to 5 local PNG/JPEG/WebP files to edit. Their presence switches to /v1/images/edits.' },
      options: { type: 'object', additionalProperties: true, description: 'Additional model-specific JSON fields; dedicated arguments cannot be overridden.' },
    },
    output: {
      schema: GENERATED_IMAGE_OUTPUT_SCHEMA,
      render: (_args, value) => renderGeneratedImages('Sub2API', value),
    },
    timeoutMs: 15 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate image with Sub2API', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'Sub2API image generation failed' : 'Sub2API image generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Image prompt cannot be empty.', 'SUB2API_IMAGE_PROMPT_EMPTY')
      const target = await mediaTarget(stores)
      const requestedModel = typeof args.model === 'string' ? args.model.trim() : ''
      const model = requestedModel || target.imageModel
      if (!model) throw new HarnessError('Choose a default Sub2API image model in the subscription hub or pass the model argument.', 'SUB2API_MEDIA_MODEL_UNAVAILABLE')
      const references = await readLocalImageReferences(args.referenceImagePaths, 'SUB2API_IMAGE')
      const n = args.n === undefined ? 1 : args.n
      if (!Number.isInteger(n) || n < 1 || n > 4) throw new HarnessError('n must be an integer from 1 through 4.', 'SUB2API_IMAGE_N_INVALID')
      const extra = mediaOptions(args.options, ['model', 'prompt', 'size', 'quality', 'n', 'image'])
      const body: Record<string, unknown> = {
        ...extra, model, prompt, n,
        ...(typeof args.size === 'string' && args.size.trim() ? { size: args.size.trim() } : {}),
        ...(typeof args.quality === 'string' && args.quality.trim() ? { quality: args.quality.trim() } : {}),
      }
      let response: Response
      if (references.length > 0) {
        const form = new FormData()
        for (const [key, value] of Object.entries(body)) form.append(key, ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : JSON.stringify(value))
        for (const reference of references) form.append('image', new Blob([reference.data], { type: reference.mediaType }), reference.name)
        response = await fetchFn(sub2ApiUrl(target.baseUrl, SUB2API_IMAGE_EDITS_PATH), { method: 'POST', headers: sub2ApiHeaders(target.apiKey, false), body: form, signal: exec.signal })
      } else {
        response = await fetchFn(sub2ApiUrl(target.baseUrl, SUB2API_IMAGES_PATH), { method: 'POST', headers: sub2ApiHeaders(target.apiKey), body: JSON.stringify(body), signal: exec.signal })
      }
      if (!response.ok) throw await mediaError(response, references.length > 0 ? 'image edit' : 'image generation', target.apiKey)
      const payload = await response.json() as unknown
      const root = record(payload)
      const rows = Array.isArray(root?.data) ? root.data : []
      const rawImages: Uint8Array[] = []
      const remoteUrls: string[] = []
      for (const raw of rows) {
        const item = record(raw)
        const base64 = text(item?.b64_json)
        if (base64 !== undefined) {
          const data = new Uint8Array(Buffer.from(base64, 'base64'))
          if (sniffImageMediaType(data) === undefined) throw new HarnessError('Sub2API returned invalid base64 image data.', 'SUB2API_IMAGE_RESPONSE_TYPE')
          rawImages.push(data)
        }
        const url = text(item?.url)
        if (url !== undefined) remoteUrls.push(url)
      }
      for (const url of remoteUrls) {
        rawImages.push(await fetchPublicGeneratedImage(url, fetchFn, 'SUB2API_IMAGE', exec.signal, res => mediaError(res, 'image download')))
      }
      if (rawImages.length === 0) throw new HarnessError('Sub2API returned neither image data nor an image URL.', 'SUB2API_IMAGE_RESPONSE_EMPTY')
      const images = await saveGeneratedImageAttachments(attachments, rawImages, { errorPrefix: 'SUB2API_IMAGE', fileStem: 'sub2api-generated', truthyNameOnly: true })
      if (exec.parent !== undefined) exec.deferContext(generatedImagesNotice('Sub2API', images))
      return { prompt, model, images }
    },
  })
}
