import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GROK_IMAGE_TOOL_NAME } from '../../../shared/grok-contracts.ts'
import { isRecord, optionalString } from '../../common/json-utils.ts'
import {
  GENERATED_IMAGE_OUTPUT_SCHEMA,
  fetchPublicGeneratedImage,
  generatedImagesNotice,
  readLocalImageReferences,
  renderGeneratedImages,
  saveGeneratedImageAttachments,
  sniffImageMediaType,
} from '../_shared/image-tool-helpers.ts'
import type { GrokAccountPool } from './pool.ts'
import { grokHeaders, grokImageEditsUrl, grokImagesUrl } from './types.ts'

const IMAGE_MODELS = new Set(['grok-imagine-image-2.0', 'grok-imagine-image', 'grok-imagine'])
export interface GrokImageToolOptions { fetchFn?: typeof fetch; generationBudgetMs?: number }

const safeDetail = (value: string, token: string): string => value.split(token).join('[redacted]').slice(0, 600)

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
      schema: GENERATED_IMAGE_OUTPUT_SCHEMA,
      render: (_args, value) => renderGeneratedImages('Grok Imagine', value),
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
      const references = await readLocalImageReferences(args.referenceImagePaths, 'GROK_IMAGE')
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
        const base64 = optionalString(row.b64_json)
        if (base64 !== undefined) {
          const data = new Uint8Array(Buffer.from(base64, 'base64'))
          if (sniffImageMediaType(data) === undefined) throw new HarnessError('Grok returned invalid base64 image data.', 'GROK_IMAGE_RESPONSE_TYPE')
          rawImages.push(data)
        }
        const url = optionalString(row.url)
        if (url !== undefined) rawImages.push(await fetchPublicGeneratedImage(url, fetchFn, 'GROK_IMAGE', exec.signal))
      }
      if (rawImages.length === 0) throw new HarnessError('Grok returned neither image data nor a URL.', 'GROK_IMAGE_RESPONSE_EMPTY')
      const images = await saveGeneratedImageAttachments(attachments, rawImages, { errorPrefix: 'GROK_IMAGE', fileStem: 'grok-imagine' })
      if (exec.parent !== undefined) exec.deferContext(generatedImagesNotice('Grok Imagine', images))
      return { prompt, model, images: images as unknown as ImageAttachmentRef[] & typeof images }
    },
  })
}
