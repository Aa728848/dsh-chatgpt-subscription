/** Qwen Token Plan asynchronous video synthesis: submit once, poll its own task, then save the MP4 in the workspace. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  QIANWEN_DEFAULT_VIDEO_MODEL,
  QIANWEN_VIDEO_MODELS,
  QIANWEN_VIDEO_TOOL_NAME,
  type QianwenVideoModel,
} from '../../../shared/qianwen-token-plan-contracts.ts'
import {
  SHARED_VIDEO_TOOL_OUTPUT,
  downloadGeneratedVideo,
  saveGeneratedVideo,
} from '../_shared/video-tool-helpers.ts'
import {
  qianwenMediaCredential,
  qianwenMediaError,
  qianwenMediaSettings,
  qianwenRecord,
  qianwenSafeDetail,
  qianwenSleep,
  qianwenText,
  type QianwenMediaStores,
} from './media-shared.ts'
import { QIANWEN_TASKS_URL, QIANWEN_VIDEO_SYNTHESIS_URL, qianwenHeaders } from './types.ts'

export { QIANWEN_DEFAULT_VIDEO_MODEL, QIANWEN_VIDEO_MODELS }
export const QIANWEN_VIDEO_MEDIA_TYPES = ['first_frame', 'last_frame', 'reference_image', 'reference_video', 'reference_audio'] as const
export type QianwenVideoMediaType = typeof QIANWEN_VIDEO_MEDIA_TYPES[number]
const REFERENCE_TASK_TYPES = ['auto', 'reference', 'edit', 'extend'] as const
const HAPPYHORSE_MODELS = new Set<string>(['happyhorse-1.1-t2v', 'happyhorse-1.1-i2v', 'happyhorse-1.1-r2v'])
const VIDEO_RESOLUTIONS = new Set(['480P', '720P', '1080P'])
const HAPPYWAN_RATIOS = new Set(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const MAX_VIDEO_BYTES = 200 * 1024 * 1024

export interface QianwenVideoMedia {
  type: QianwenVideoMediaType
  url: string
}

export interface QianwenVideoToolOptions {
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  generationBudgetMs?: number
  now?: () => number
}

function mediaType(value: unknown): QianwenVideoMediaType {
  const type = qianwenText(value)
  if (type === undefined || !(QIANWEN_VIDEO_MEDIA_TYPES as readonly string[]).includes(type)) {
    throw new HarnessError('media.type must be one of ' + QIANWEN_VIDEO_MEDIA_TYPES.join(', ') + '.', 'QIANWEN_VIDEO_MEDIA_TYPE_INVALID')
  }
  return type as QianwenVideoMediaType
}

function parseMedia(value: unknown): QianwenVideoMedia[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new HarnessError('media must be an array of { type, url } entries.', 'QIANWEN_VIDEO_MEDIA_INVALID')
  return value.map((raw, index) => {
    const entry = qianwenRecord(raw)
    if (entry === null) throw new HarnessError('media[' + index + '] must be an object.', 'QIANWEN_VIDEO_MEDIA_INVALID')
    const type = mediaType(entry.type)
    const url = qianwenText(entry.url)
    if (url === undefined) throw new HarnessError('media[' + index + '].url must be a non-empty HTTP(S) URL.', 'QIANWEN_VIDEO_MEDIA_URL_INVALID')
    let parsed: URL
    try { parsed = new URL(url) } catch { throw new HarnessError('media[' + index + '].url must be a valid HTTP(S) URL.', 'QIANWEN_VIDEO_MEDIA_URL_INVALID') }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new HarnessError('media[' + index + '].url must use HTTP or HTTPS.', 'QIANWEN_VIDEO_MEDIA_URL_INVALID')
    }
    return { type, url }
  })
}

function defaultVideoModel(media: readonly QianwenVideoMedia[]): QianwenVideoModel {
  if (media.length === 1 && media[0]?.type === 'first_frame') return 'happyhorse-1.1-i2v'
  if (media.length > 0 && media.every(item => item.type === 'reference_image')) return 'happyhorse-1.1-r2v'
  return QIANWEN_DEFAULT_VIDEO_MODEL
}

function validateModelInputs(model: string, media: readonly QianwenVideoMedia[]): void {
  if (model === 'happyhorse-1.1-t2v' && media.length > 0) {
    throw new HarnessError('happyhorse-1.1-t2v accepts text only. Use happyhorse-1.1-i2v, happyhorse-1.1-r2v, wan3.0-video or happywan for media inputs.', 'QIANWEN_VIDEO_MODEL_INPUT')
  }
  if (model === 'happyhorse-1.1-i2v' && (media.length !== 1 || media[0]?.type !== 'first_frame')) {
    throw new HarnessError('happyhorse-1.1-i2v requires exactly one first_frame entry in media.', 'QIANWEN_VIDEO_MODEL_INPUT')
  }
  if (model === 'happyhorse-1.1-r2v' && (media.length === 0 || media.some(item => item.type !== 'reference_image'))) {
    throw new HarnessError('happyhorse-1.1-r2v requires one or more reference_image entries in media.', 'QIANWEN_VIDEO_MODEL_INPUT')
  }
  if (model === 'happywan') {
    const frames = media.some(item => item.type === 'first_frame' || item.type === 'last_frame')
    const references = media.some(item => item.type.startsWith('reference_'))
    if (frames && references) {
      throw new HarnessError('happywan cannot mix first_frame/last_frame with reference images, video or audio in one request.', 'QIANWEN_VIDEO_MODEL_INPUT')
    }
  }
}

function taskFailure(output: Record<string, unknown> | null, apiKey: string, code: string): HarnessError {
  const nested = qianwenRecord(output?.error)
  const detail = qianwenText(output?.message) ?? qianwenText(output?.error_message) ?? qianwenText(output?.code)
    ?? qianwenText(nested?.message) ?? qianwenText(nested?.code) ?? 'Qwen video task failed.'
  return new HarnessError(qianwenSafeDetail(detail, apiKey), code)
}

async function pollVideoTask(
  taskId: string,
  apiKey: string,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  intervalMs: number,
  budgetMs: number,
  now: () => number,
): Promise<string> {
  const deadline = now() + budgetMs
  while (now() <= deadline) {
    const response = await fetchFn(QIANWEN_TASKS_URL + '/' + encodeURIComponent(taskId), { headers: qianwenHeaders(apiKey), signal })
    if (!response.ok) throw await qianwenMediaError(response, 'video task query', apiKey)
    const root = qianwenRecord(await response.json() as unknown)
    const output = qianwenRecord(root?.output) ?? root
    const state = (qianwenText(output?.task_status) ?? qianwenText(output?.status) ?? '').toUpperCase()
    if (state === 'SUCCEEDED' || state === 'SUCCESS' || state === 'COMPLETED') {
      const url = qianwenText(output?.video_url)
      if (url === undefined) throw new HarnessError('Qwen video task completed without a video URL.', 'QIANWEN_VIDEO_TASK_EMPTY')
      return url
    }
    if (state === 'FAILED' || state === 'CANCELED' || state === 'CANCELLED' || state === 'UNKNOWN') {
      throw taskFailure(output, apiKey, 'QIANWEN_VIDEO_TASK_FAILED')
    }
    if (now() + intervalMs > deadline) break
    await qianwenSleep(intervalMs, signal)
  }
  throw new HarnessError('Qwen video task did not finish before the local deadline; the task was not resubmitted.', 'QIANWEN_VIDEO_TASK_TIMEOUT')
}

export function createQianwenVideoTool(ctx: Context, stores: QianwenMediaStores, options: QianwenVideoToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? Date.now
  return defineTool({
    name: QIANWEN_VIDEO_TOOL_NAME,
    description: 'Generate a video through the configured Qwen Token Plan key using its plan-native asynchronous endpoint. When model is omitted, uses the video model selected in plugin settings; on automatic it chooses happyhorse-1.1-t2v for text, happyhorse-1.1-i2v for one first_frame, or happyhorse-1.1-r2v for reference_image media. Other choices include wan3.0-video and happywan (multimodal references; set media and optional referenceTaskType/audio). Submit once, poll the returned task, then save the video into the session workspace. Do not create a subagent for a bare video generation call.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed video prompt including subject, action, camera and style.' },
      model: { type: 'string', description: 'Optional Qwen Token Plan video model. Overrides the default chosen in settings; the automatic default follows the media input.' },
      resolution: { type: 'string', description: 'Optional output resolution; documented plan models support 480P, 720P or 1080P.' },
      ratio: { type: 'string', description: 'Optional aspect ratio such as 16:9, 9:16, 1:1 or adaptive; availability depends on the selected model.' },
      durationSeconds: { type: 'integer', description: 'Optional duration in seconds; availability depends on the selected model. happywan also accepts -1 for its intelligent duration.' },
      audio: { type: 'boolean', description: 'Optional HappyWan audio output flag; omitted parameters use the upstream default.' },
      referenceTaskType: { type: 'string', description: 'Optional HappyWan task type: auto, reference, edit or extend.' },
      media: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string', required: true, description: 'One of first_frame, last_frame, reference_image, reference_video, reference_audio.' },
            url: { type: 'string', required: true, description: 'Public HTTP(S) URL for the reference media.' },
          },
        },
        description: 'Optional reference media objects. Use first_frame for image-to-video, reference_image for reference-to-video, or HappyWan media types for multimodal generation.',
      },
    },
    output: SHARED_VIDEO_TOOL_OUTPUT,
    timeoutMs: 20 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate video with Qwen Token Plan', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'Qwen video generation failed' : 'Qwen video generated', content: result.content }),
    async execute(args, exec) {
      const media = parseMedia(args.media)
      const settings = await qianwenMediaSettings(stores)
      const requestedModel = typeof args.model === 'string' ? args.model.trim() : ''
      if (args.model !== undefined && requestedModel === '') throw new HarnessError('Video model cannot be empty.', 'QIANWEN_VIDEO_MODEL_EMPTY')
      const model = requestedModel || settings.videoModel || defaultVideoModel(media)
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '' && !(model === 'happywan' && media.length > 0)) {
        throw new HarnessError('Video prompt cannot be empty.', 'QIANWEN_VIDEO_PROMPT_EMPTY')
      }
      validateModelInputs(model, media)
      const parameters: Record<string, unknown> = {}
      if (args.resolution !== undefined) {
        const raw = typeof args.resolution === 'string' ? args.resolution.trim().toUpperCase() : ''
        if (raw === '') throw new HarnessError('Video resolution cannot be empty.', 'QIANWEN_VIDEO_RESOLUTION_INVALID')
        if ((model === 'happywan' || HAPPYHORSE_MODELS.has(model)) && !VIDEO_RESOLUTIONS.has(raw)) {
          throw new HarnessError('This Qwen video model accepts resolution 480P, 720P or 1080P.', 'QIANWEN_VIDEO_RESOLUTION_INVALID')
        }
        parameters.resolution = raw
      }
      if (args.ratio !== undefined) {
        const raw = typeof args.ratio === 'string' ? args.ratio.trim() : ''
        if (raw === '') throw new HarnessError('Video ratio cannot be empty.', 'QIANWEN_VIDEO_RATIO_INVALID')
        if (model === 'happywan' && !HAPPYWAN_RATIOS.has(raw)) {
          throw new HarnessError('happywan ratio must be one of ' + [...HAPPYWAN_RATIOS].join(', ') + '.', 'QIANWEN_VIDEO_RATIO_INVALID')
        }
        parameters.ratio = raw
      }
      let durationSeconds: number | undefined
      if (args.durationSeconds !== undefined) {
        const value = args.durationSeconds
        if (!Number.isInteger(value)) throw new HarnessError('durationSeconds must be an integer.', 'QIANWEN_VIDEO_DURATION_INVALID')
        if (model === 'happywan') {
          if (value !== -1 && (value < 2 || value > 45)) throw new HarnessError('happywan durationSeconds must be -1 or an integer from 2 through 45.', 'QIANWEN_VIDEO_DURATION_INVALID')
        } else if (HAPPYHORSE_MODELS.has(model)) {
          if (value < 3 || value > 15) throw new HarnessError('HappyHorse durationSeconds must be an integer from 3 through 15.', 'QIANWEN_VIDEO_DURATION_INVALID')
        } else if (value < 1) {
          throw new HarnessError('durationSeconds must be a positive integer for this video model.', 'QIANWEN_VIDEO_DURATION_INVALID')
        }
        durationSeconds = value
        parameters.duration = value
      }
      if (args.audio !== undefined) {
        if (typeof args.audio !== 'boolean') throw new HarnessError('audio must be a boolean.', 'QIANWEN_VIDEO_AUDIO_INVALID')
        parameters.audio = args.audio
      }
      if (args.referenceTaskType !== undefined) {
        const raw = typeof args.referenceTaskType === 'string' ? args.referenceTaskType.trim() : ''
        if (!(REFERENCE_TASK_TYPES as readonly string[]).includes(raw)) {
          throw new HarnessError('referenceTaskType must be one of ' + REFERENCE_TASK_TYPES.join(', ') + '.', 'QIANWEN_VIDEO_REFERENCE_TASK_INVALID')
        }
        parameters.reference_task_type = raw
      }
      const input: Record<string, unknown> = {
        ...(prompt === '' ? {} : { prompt }),
        ...(media.length === 0 ? {} : { media }),
      }
      const body = {
        model,
        input,
        ...(Object.keys(parameters).length === 0 ? {} : { parameters }),
      }
      const apiKey = await qianwenMediaCredential(stores)
      const submitted = await fetchFn(QIANWEN_VIDEO_SYNTHESIS_URL, {
        method: 'POST',
        headers: { ...qianwenHeaders(apiKey), 'x-dashscope-async': 'enable' },
        body: JSON.stringify(body),
        signal: exec.signal,
      })
      if (!submitted.ok) throw await qianwenMediaError(submitted, 'video submission', apiKey)
      const payload = await submitted.json() as unknown
      const root = qianwenRecord(payload)
      const output = qianwenRecord(root?.output) ?? root
      const taskId = qianwenText(output?.task_id)
      const submittedState = (qianwenText(output?.task_status) ?? '').toUpperCase()
      if (submittedState === 'FAILED' || submittedState === 'CANCELED' || submittedState === 'CANCELLED' || submittedState === 'UNKNOWN') {
        throw taskFailure(output, apiKey, 'QIANWEN_VIDEO_SUBMIT_FAILED')
      }
      let url = qianwenText(output?.video_url)
      if (url === undefined) {
        if (taskId === undefined) throw new HarnessError('Qwen video submission returned neither a task id nor a video URL.', 'QIANWEN_VIDEO_RESPONSE_EMPTY')
        url = await pollVideoTask(taskId, apiKey, fetchFn, exec.signal, options.pollIntervalMs ?? 10_000, options.generationBudgetMs ?? 15 * 60_000, now)
      }
      const downloaded = await downloadGeneratedVideo({
        url, fetchFn, signal: exec.signal, maxBytes: MAX_VIDEO_BYTES, maxBytesLabel: '200 MB', codePrefix: 'QIANWEN_VIDEO',
        onHttpError: response => qianwenMediaError(response, 'video download', apiKey),
      })
      const stored = await saveGeneratedVideo({
        ctx, exec, data: downloaded.data, mediaType: downloaded.mediaType, taskId: taskId ?? 'direct', now: now(),
        directoryName: 'qianwen-videos', filePrefix: 'qwen', codePrefix: 'QIANWEN_VIDEO',
        noWorkspaceMessage: 'Qwen Token Plan video generation needs a session working directory so the resulting file can be opened.',
      })
      return {
        videoPath: stored.relativePath, mediaType: downloaded.mediaType, bytes: stored.bytes,
        model, taskId: taskId ?? 'direct',
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
      }
    },
  })
}
