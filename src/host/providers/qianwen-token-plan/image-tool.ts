/** Qwen Token Plan image generation over the native multimodal-generation endpoint. */
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  QIANWEN_DEFAULT_IMAGE_MODEL,
  QIANWEN_IMAGE_MODELS,
  QIANWEN_IMAGE_TOOL_NAME,
} from '../../../shared/qianwen-token-plan-contracts.ts'
import {
  GENERATED_IMAGE_OUTPUT_SCHEMA,
  fetchPublicGeneratedImage,
  generatedImagesNotice,
  renderGeneratedImages,
  saveGeneratedImageAttachments,
} from '../_shared/image-tool-helpers.ts'
import {
  qianwenMediaCredential,
  qianwenMediaError,
  qianwenMediaSettings,
  qianwenRecord,
  qianwenSafeDetail,
  qianwenText,
  type QianwenMediaStores,
} from './media-shared.ts'
import { QIANWEN_IMAGE_GENERATION_URL, qianwenHeaders } from './types.ts'

export { QIANWEN_DEFAULT_IMAGE_MODEL, QIANWEN_IMAGE_MODELS }

export interface QianwenImageToolOptions {
  fetchFn?: typeof fetch
}

function qianwenImageUrls(payload: unknown): string[] {
  const root = qianwenRecord(payload)
  const output = qianwenRecord(root?.output) ?? root
  const choices = Array.isArray(output?.choices) ? output.choices : []
  const urls: string[] = []
  for (const rawChoice of choices) {
    const choice = qianwenRecord(rawChoice)
    const message = qianwenRecord(choice?.message)
    const content = Array.isArray(message?.content) ? message.content : []
    for (const rawPart of content) {
      const image = qianwenText(qianwenRecord(rawPart)?.image)
      if (image !== undefined && /^https?:\/\//i.test(image)) urls.push(image)
    }
  }
  return [...new Set(urls)]
}

export function createQianwenImageTool(
  attachments: AttachmentStore,
  stores: QianwenMediaStores,
  options: QianwenImageToolOptions = {},
) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: QIANWEN_IMAGE_TOOL_NAME,
    description: 'Generate an image through the configured Qwen Token Plan key. Uses the plan-native image endpoint. When model is omitted, uses the default image model selected in the plugin settings, or qwen-image-3.0-pro when set to automatic. The result is saved as a DSH image attachment. Do not create a subagent for a bare image generation call.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed image description.' },
      model: { type: 'string', description: 'Optional Qwen Token Plan image model. Overrides the default chosen in settings. Team-only models require a team subscription.' },
      size: { type: 'string', description: 'Optional output size accepted by the selected model, for example 1024*1024. Omit it to let the model choose.' },
    },
    output: {
      schema: GENERATED_IMAGE_OUTPUT_SCHEMA,
      render: (_args, value) => renderGeneratedImages('Qwen Token Plan', value),
    },
    timeoutMs: 10 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate image with Qwen Token Plan', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'Qwen image generation failed' : 'Qwen image generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Image prompt cannot be empty.', 'QIANWEN_IMAGE_PROMPT_EMPTY')
      const requestedModel = typeof args.model === 'string' ? args.model.trim() : ''
      if (args.model !== undefined && requestedModel === '') throw new HarnessError('Image model cannot be empty.', 'QIANWEN_IMAGE_MODEL_EMPTY')
      const size = typeof args.size === 'string' ? args.size.trim() : ''
      if (args.size !== undefined && size === '') throw new HarnessError('Image size cannot be empty.', 'QIANWEN_IMAGE_SIZE_EMPTY')
      const settings = await qianwenMediaSettings(stores)
      const apiKey = await qianwenMediaCredential(stores)
      const model = requestedModel || settings.imageModel || QIANWEN_DEFAULT_IMAGE_MODEL
      const body: Record<string, unknown> = {
        model,
        input: { messages: [{ role: 'user', content: [{ text: prompt }] }] },
        ...(size === '' ? {} : { parameters: { size } }),
      }
      const response = await fetchFn(QIANWEN_IMAGE_GENERATION_URL, {
        method: 'POST',
        headers: qianwenHeaders(apiKey),
        body: JSON.stringify(body),
        signal: exec.signal,
      })
      if (!response.ok) throw await qianwenMediaError(response, 'image generation', apiKey)
      const payload = await response.json() as unknown
      const urls = qianwenImageUrls(payload)
      if (urls.length === 0) {
        const root = qianwenRecord(payload)
        const detail = qianwenText(root?.message) ?? qianwenText(qianwenRecord(root?.output)?.message)
        throw new HarnessError('Qwen image response contained no image URL' + (detail === undefined ? '.' : ': ' + qianwenSafeDetail(detail, apiKey)), 'QIANWEN_IMAGE_RESPONSE_EMPTY')
      }
      const rawImages: Uint8Array[] = []
      for (const url of urls) {
        rawImages.push(await fetchPublicGeneratedImage(url, fetchFn, 'QIANWEN_IMAGE', exec.signal, res => qianwenMediaError(res, 'image download', apiKey)))
      }
      const images = await saveGeneratedImageAttachments(attachments, rawImages, { errorPrefix: 'QIANWEN_IMAGE', fileStem: 'qwen-generated', truthyNameOnly: true })
      if (exec.parent !== undefined) exec.deferContext(generatedImagesNotice('Qwen Token Plan', images))
      return { prompt, model, images }
    },
  })
}
