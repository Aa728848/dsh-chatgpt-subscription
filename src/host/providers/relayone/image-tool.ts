import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { RELAYONE_IMAGE_TOOL_NAME } from '../../../shared/relayone-contracts.ts'
import {
  GENERATED_IMAGE_OUTPUT_SCHEMA,
  fetchPublicGeneratedImage,
  generatedImagesNotice,
  readLocalImageReferences,
  renderGeneratedImages,
  saveGeneratedImageAttachments,
  sniffImageMediaType,
} from '../_shared/image-tool-helpers.ts'
import {
  relayOneMediaAccess,
  relayOneMediaError,
  relayOneMediaOptions,
  relayOneRecord,
  relayOneSleep,
  relayOneText,
  resolveRelayOneMediaModel,
  type RelayOneMediaStores,
} from './media-shared.ts'
import {
  RELAYONE_IMAGES_URL,
  RELAYONE_IMAGE_EDITS_URL,
  RELAYONE_TASKS_URL,
  relayOneHeaders,
  relayOneSafeDetail,
  relayOneUrlAt,
} from './types.ts'

export interface RelayOneImageToolOptions {
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  generationBudgetMs?: number
}

function imageTaskId(payload: unknown, header: string | null): string | undefined {
  const root = relayOneRecord(payload)
  const data = relayOneRecord(root?.data)
  const first = Array.isArray(root?.data) ? relayOneRecord(root.data[0]) : undefined
  return relayOneText(first?.task_id) ?? relayOneText(data?.task_id) ?? relayOneText(root?.task_id) ?? relayOneText(header) ?? undefined
}

function imageUrlsFromTask(payload: unknown): string[] {
  const root = relayOneRecord(payload)
  const data = relayOneRecord(root?.data) ?? root
  const result = relayOneRecord(data?.result)
  const resultData = relayOneRecord(result?.data)
  const urls = [resultData?.image_urls, result?.image_urls, data?.image_urls]
    .flatMap(value => Array.isArray(value) ? value : [])
    .filter((value): value is string => typeof value === 'string' && /^https?:\/\//.test(value))
  const grid = relayOneText(resultData?.grid_image_url) ?? relayOneText(result?.grid_image_url)
  if (urls.length === 0 && grid !== undefined) urls.push(grid)
  return [...new Set(urls)]
}

async function pollImageTask(
  taskUrl: string,
  apiKey: string,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  intervalMs: number,
  budgetMs: number,
): Promise<string[]> {
  const deadline = Date.now() + budgetMs
  while (Date.now() <= deadline) {
    const response = await fetchFn(taskUrl, { headers: relayOneHeaders(apiKey, false), signal })
    if (!response.ok) throw await relayOneMediaError(response, 'image task query', apiKey)
    const payload = await response.json() as unknown
    const root = relayOneRecord(payload)
    const data = relayOneRecord(root?.data) ?? root
    const state = (relayOneText(data?.status) ?? relayOneText(root?.status) ?? '').toLowerCase()
    if (['completed', 'complete', 'succeeded', 'success', 'done'].includes(state)) {
      const urls = imageUrlsFromTask(payload)
      if (urls.length === 0) throw new HarnessError('MOSBRIDGE image task completed without an image URL.', 'RELAYONE_IMAGE_TASK_EMPTY')
      return urls
    }
    if (['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(state)) {
      throw new HarnessError(relayOneSafeDetail(relayOneText(data?.error_message) ?? relayOneText(data?.error) ?? 'MOSBRIDGE image task failed.', apiKey), 'RELAYONE_IMAGE_TASK_FAILED')
    }
    if (Date.now() + intervalMs > deadline) break
    await relayOneSleep(intervalMs, signal)
  }
  throw new HarnessError('MOSBRIDGE image task did not finish before the local deadline; the task was not resubmitted.', 'RELAYONE_IMAGE_TASK_TIMEOUT')
}

export function createRelayOneImageTool(attachments: AttachmentStore, stores: RelayOneMediaStores, options: RelayOneImageToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: RELAYONE_IMAGE_TOOL_NAME,
    description: 'Generate or edit images through the configured MOSBRIDGE key. Use the accessible default image model or name another from the MOSBRIDGE settings. Supports PNG/JPEG/WebP reference images, URL/base64 results and asynchronous image tasks. Do not create a subagent for a bare image generation call.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed image prompt or edit instruction.' },
      model: { type: 'string', description: 'Optional accessible MOSBRIDGE image model; defaults to the line setting.' },
      size: { type: 'string', description: 'Output size or aspect ratio accepted by the selected model, for example 1024x1024 or 16:9.' },
      quality: { type: 'string', description: 'Optional model-specific quality string; sent verbatim.' },
      n: { type: 'integer', description: 'Number of images, from 1 through 4. Midjourney may still return its fixed four-image grid.' },
      referenceImagePaths: { type: 'array', items: { type: 'string' }, description: 'Up to 5 local PNG/JPEG/WebP files to edit. Their presence switches to /v1/images/edits.' },
      options: { type: 'object', additionalProperties: true, description: 'Additional model-specific JSON fields; dedicated arguments cannot be overridden.' },
    },
    output: {
      schema: GENERATED_IMAGE_OUTPUT_SCHEMA,
      render: (_args, value) => renderGeneratedImages('MOSBRIDGE', value),
    },
    timeoutMs: 15 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate image with MOSBRIDGE', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'MOSBRIDGE image generation failed' : 'MOSBRIDGE image generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Image prompt cannot be empty.', 'RELAYONE_IMAGE_PROMPT_EMPTY')
      const { apiKey, endpoint } = await relayOneMediaAccess(stores)
      const model = await resolveRelayOneMediaModel(stores, 'image', typeof args.model === 'string' ? args.model : undefined)
      const references = await readLocalImageReferences(args.referenceImagePaths, 'RELAYONE_IMAGE')
      const n = args.n === undefined ? 1 : args.n
      if (!Number.isInteger(n) || n < 1 || n > 4) throw new HarnessError('n must be an integer from 1 through 4.', 'RELAYONE_IMAGE_N_INVALID')
      const extra = relayOneMediaOptions(args.options, ['model', 'prompt', 'size', 'quality', 'n', 'image'])
      const body: Record<string, unknown> = {
        ...extra, model: model.id, prompt, n,
        ...(typeof args.size === 'string' && args.size.trim() ? { size: args.size.trim() } : {}),
        ...(typeof args.quality === 'string' && args.quality.trim() ? { quality: args.quality.trim() } : {}),
      }
      let response: Response
      if (references.length > 0) {
        const form = new FormData()
        for (const [key, value] of Object.entries(body)) form.append(key, ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : JSON.stringify(value))
        for (const reference of references) form.append('image', new Blob([reference.data], { type: reference.mediaType }), reference.name)
        response = await fetchFn(relayOneUrlAt(RELAYONE_IMAGE_EDITS_URL, endpoint), { method: 'POST', headers: relayOneHeaders(apiKey, false), body: form, signal: exec.signal })
      } else {
        response = await fetchFn(relayOneUrlAt(RELAYONE_IMAGES_URL, endpoint), { method: 'POST', headers: relayOneHeaders(apiKey), body: JSON.stringify(body), signal: exec.signal })
      }
      if (!response.ok) throw await relayOneMediaError(response, references.length > 0 ? 'image edit' : 'image generation', apiKey)
      const payload = await response.json() as unknown
      const taskId = imageTaskId(payload, response.headers.get('x-newapi-task-id'))
      const root = relayOneRecord(payload)
      const rows = Array.isArray(root?.data) ? root.data : []
      const rawImages: Uint8Array[] = []
      const remoteUrls: string[] = []
      for (const raw of rows) {
        const item = relayOneRecord(raw)
        const base64 = relayOneText(item?.b64_json)
        if (base64 !== undefined) {
          const data = new Uint8Array(Buffer.from(base64, 'base64'))
          if (sniffImageMediaType(data) === undefined) throw new HarnessError('MOSBRIDGE returned invalid base64 image data.', 'RELAYONE_IMAGE_RESPONSE_TYPE')
          rawImages.push(data)
        }
        const url = relayOneText(item?.url)
        if (url !== undefined) remoteUrls.push(url)
      }
      if (taskId !== undefined && rawImages.length === 0 && remoteUrls.length === 0) {
        remoteUrls.push(...await pollImageTask(relayOneUrlAt(RELAYONE_TASKS_URL, endpoint) + '/' + encodeURIComponent(taskId), apiKey, fetchFn, exec.signal, options.pollIntervalMs ?? 3000, options.generationBudgetMs ?? 600_000))
      }
      for (const url of remoteUrls) {
        rawImages.push(await fetchPublicGeneratedImage(url, fetchFn, 'RELAYONE_IMAGE', exec.signal, res => relayOneMediaError(res, 'image download')))
      }
      if (rawImages.length === 0) throw new HarnessError('MOSBRIDGE returned neither image data nor an asynchronous task id.', 'RELAYONE_IMAGE_RESPONSE_EMPTY')
      const images = await saveGeneratedImageAttachments(attachments, rawImages, { errorPrefix: 'RELAYONE_IMAGE', fileStem: 'relayone-generated', truthyNameOnly: true })
      if (exec.parent !== undefined) exec.deferContext(generatedImagesNotice('MOSBRIDGE', images))
      return { prompt, model: model.id, images }
    },
  })
}
