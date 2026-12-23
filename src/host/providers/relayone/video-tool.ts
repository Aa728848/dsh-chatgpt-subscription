import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { RELAYONE_VIDEO_TOOL_NAME } from '../../../shared/relayone-contracts.ts'
import {
  SHARED_VIDEO_TOOL_OUTPUT,
  collectVideoRecords,
  downloadGeneratedVideo,
  extractVideoFailure,
  extractVideoState,
  saveGeneratedVideo,
} from '../_shared/video-tool-helpers.ts'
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
import { RELAYONE_VIDEO_URL, relayOneHeaders, relayOneSafeDetail, relayOneUrlAt } from './types.ts'

const MAX_VIDEO_BYTES = 200 * 1024 * 1024
const NESTED_KEYS = ['data', 'result', 'output', 'task', 'artifact', 'video', 'response'] as const

export interface RelayOneVideoToolOptions {
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  generationBudgetMs?: number
  now?: () => number
}

function videoTaskId(payload: unknown, records: readonly Record<string, unknown>[], header: string | null): string | undefined {
  for (const record of records) {
    const id = relayOneText(record.task_id) ?? relayOneText(record.taskId)
    if (id !== undefined) return id
  }
  const root = relayOneRecord(payload)
  const data = relayOneRecord(root?.data)
  if (data !== null && relayOneText(data.status) !== undefined) return relayOneText(data.id)
  return relayOneText(header) ?? undefined
}

function videoUrl(records: readonly Record<string, unknown>[]): string | undefined {
  for (const key of ['video_url', 'videoUrl', 'download_url', 'downloadUrl', 'url']) {
    for (const record of records) {
      const value = relayOneText(record[key])
      if (value !== undefined && /^https?:\/\//.test(value)) return value
    }
  }
  return undefined
}

async function pollVideoTask(
  taskUrl: string,
  apiKey: string,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  intervalMs: number,
  budgetMs: number,
): Promise<string> {
  const deadline = Date.now() + budgetMs
  while (Date.now() <= deadline) {
    const response = await fetchFn(taskUrl, { headers: relayOneHeaders(apiKey, false), signal })
    if (!response.ok) throw await relayOneMediaError(response, 'video task query', apiKey)
    const records = collectVideoRecords(await response.json() as unknown, NESTED_KEYS, true)
    const state = extractVideoState(records)
    if (['completed', 'complete', 'succeeded', 'success', 'done'].includes(state)) {
      const url = videoUrl(records)
      if (url === undefined) throw new HarnessError('MOSBRIDGE video task completed without a video URL.', 'RELAYONE_VIDEO_TASK_EMPTY')
      return url
    }
    if (['failed', 'failure', 'error', 'cancelled', 'canceled'].includes(state)) {
      throw new HarnessError(relayOneSafeDetail(extractVideoFailure(records) ?? 'MOSBRIDGE video task failed.', apiKey), 'RELAYONE_VIDEO_TASK_FAILED')
    }
    if (Date.now() + intervalMs > deadline) break
    await relayOneSleep(intervalMs, signal)
  }
  throw new HarnessError('MOSBRIDGE video task did not finish before the local deadline; the task was not resubmitted.', 'RELAYONE_VIDEO_TASK_TIMEOUT')
}

export function createRelayOneVideoTool(ctx: Context, stores: RelayOneMediaStores, options: RelayOneVideoToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? Date.now
  return defineTool({
    name: RELAYONE_VIDEO_TOOL_NAME,
    description: 'Generate a video through the configured MOSBRIDGE key. Submit once, poll the asynchronous task until it completes, then save the video into the session workspace. Use the accessible default video model or another model shown in MOSBRIDGE settings.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed video prompt including subject, action, camera and style.' },
      model: { type: 'string', description: 'Optional accessible MOSBRIDGE video model; defaults to the line setting.' },
      durationSeconds: { type: 'integer', description: 'Requested duration in seconds; validated by the upstream model.' },
      size: { type: 'string', description: 'Resolution or aspect ratio accepted by the selected model, for example 1280x720 or 16:9.' },
      options: { type: 'object', additionalProperties: true, description: 'Additional model-specific JSON fields; dedicated arguments cannot be overridden.' },
    },
    output: SHARED_VIDEO_TOOL_OUTPUT,
    timeoutMs: 15 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate video with MOSBRIDGE', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'MOSBRIDGE video generation failed' : 'MOSBRIDGE video generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Video prompt cannot be empty.', 'RELAYONE_VIDEO_PROMPT_EMPTY')
      const { apiKey, endpoint } = await relayOneMediaAccess(stores)
      const submitUrl = relayOneUrlAt(RELAYONE_VIDEO_URL, endpoint)
      const model = await resolveRelayOneMediaModel(stores, 'video', typeof args.model === 'string' ? args.model : undefined)
      const extra = relayOneMediaOptions(args.options, ['model', 'prompt', 'duration', 'size'])
      const body: Record<string, unknown> = {
        ...extra, model: model.id, prompt,
        ...(args.durationSeconds === undefined ? {} : { duration: args.durationSeconds }),
        ...(typeof args.size === 'string' && args.size.trim() ? { size: args.size.trim() } : {}),
      }
      const submitted = await fetchFn(submitUrl, { method: 'POST', headers: relayOneHeaders(apiKey), body: JSON.stringify(body), signal: exec.signal })
      if (!submitted.ok) throw await relayOneMediaError(submitted, 'video submission', apiKey)
      const payload = await submitted.json() as unknown
      const records = collectVideoRecords(payload, NESTED_KEYS, true)
      const taskId = videoTaskId(payload, records, submitted.headers.get('x-newapi-task-id'))
      let url = videoUrl(records)
      if (url === undefined) {
        if (taskId === undefined) throw new HarnessError('MOSBRIDGE video submission returned neither a task id nor a video URL.', 'RELAYONE_VIDEO_RESPONSE_EMPTY')
        url = await pollVideoTask(submitUrl + '/' + encodeURIComponent(taskId), apiKey, fetchFn, exec.signal, options.pollIntervalMs ?? 5000, options.generationBudgetMs ?? 600_000)
      }
      const downloaded = await downloadGeneratedVideo({
        url, fetchFn, signal: exec.signal, maxBytes: MAX_VIDEO_BYTES, maxBytesLabel: '200 MB',
        codePrefix: 'RELAYONE_VIDEO', onHttpError: response => relayOneMediaError(response, 'video download'),
      })
      const stored = await saveGeneratedVideo({
        ctx, exec, data: downloaded.data, mediaType: downloaded.mediaType, taskId: taskId ?? 'direct', now: now(),
        directoryName: 'relayone-videos', filePrefix: 'relayone', codePrefix: 'RELAYONE_VIDEO',
        noWorkspaceMessage: 'MOSBRIDGE video generation needs a session working directory so the resulting file can be opened.',
      })
      return {
        videoPath: stored.relativePath, mediaType: downloaded.mediaType, bytes: stored.bytes,
        model: model.id, taskId: taskId ?? 'direct',
        ...(args.durationSeconds === undefined ? {} : { durationSeconds: args.durationSeconds }),
      }
    },
  })
}
