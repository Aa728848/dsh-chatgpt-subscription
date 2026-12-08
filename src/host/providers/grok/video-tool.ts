import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GROK_VIDEO_TOOL_NAME } from '../../../shared/grok-contracts.ts'
import {
  SHARED_VIDEO_TOOL_OUTPUT,
  collectVideoRecords,
  downloadGeneratedVideo,
  extractVideoFailure,
  extractVideoState,
  nonEmptyTrimmed,
  saveGeneratedVideo,
} from '../_shared/video-tool-helpers.ts'
import type { GrokAccountPool } from './pool.ts'
import { grokHeaders, grokVideoUrl, grokVideosUrl } from './types.ts'

const MAX_VIDEO_BYTES = 300 * 1024 * 1024
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024
const NESTED_KEYS = ['data', 'result', 'output', 'video', 'response'] as const
const VIDEO_MODELS = new Set(['grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video'])
export interface GrokVideoToolOptions { fetchFn?: typeof fetch; pollIntervalMs?: number; generationBudgetMs?: number; now?: () => number }

function safeDetail(value: string, token: string): string { return value.split(token).join('[redacted]').slice(0, 600) }
function requestId(records: readonly Record<string, unknown>[]): string | undefined {
  for (const record of records) {
    const id = nonEmptyTrimmed(record.request_id) ?? nonEmptyTrimmed(record.requestId) ?? nonEmptyTrimmed(record.id)
    if (id !== undefined) return id
  }
  return undefined
}
function videoUrl(records: readonly Record<string, unknown>[]): string | undefined {
  for (const record of records) {
    for (const key of ['video_url', 'videoUrl', 'download_url', 'downloadUrl', 'url']) {
      const value = nonEmptyTrimmed(record[key])
      if (value !== undefined && /^https?:\/\//.test(value)) return value
    }
  }
  return undefined
}
async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new HarnessError('Video generation aborted.', 'GROK_VIDEO_ABORTED')) }, { once: true })
  })
}
async function imageDataUrl(input: unknown): Promise<string | undefined> {
  if (typeof input !== 'string' || input.trim() === '') return undefined
  const resolved = path.resolve(input.trim())
  const stat = await fs.stat(resolved).catch(() => undefined)
  if (stat === undefined || !stat.isFile() || stat.size > MAX_REFERENCE_BYTES) throw new HarnessError('referenceImagePath must be a PNG/JPEG/WebP file under 10 MB.', 'GROK_VIDEO_REFERENCE_INVALID')
  const ext = path.extname(resolved).toLowerCase()
  const mediaType = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : undefined
  if (mediaType === undefined) throw new HarnessError('referenceImagePath must be PNG, JPEG or WebP.', 'GROK_VIDEO_REFERENCE_TYPE')
  return 'data:' + mediaType + ';base64,' + (await fs.readFile(resolved)).toString('base64')
}

export function createGrokVideoTool(ctx: Context, pool: GrokAccountPool, options: GrokVideoToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? Date.now
  return defineTool({
    name: GROK_VIDEO_TOOL_NAME,
    description: 'Generate a video with Grok Imagine through the configured Grok subscription or xAI API key. Submits once, polls the asynchronous request, then saves the video into the session workspace.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed video prompt including subject, action, camera and style.' },
      model: { type: 'string', description: 'Grok video model; defaults to grok-imagine-video-1.5.' },
      durationSeconds: { type: 'integer', description: 'Requested duration in seconds, validated by the upstream model.' },
      aspectRatio: { type: 'string', description: 'Aspect ratio such as 16:9 or 9:16.' },
      resolution: { type: 'string', enum: ['480p', '720p', '1080p'], description: 'Output resolution.' },
      referenceImagePath: { type: 'string', description: 'Optional local PNG/JPEG/WebP still to animate.' },
    },
    output: SHARED_VIDEO_TOOL_OUTPUT,
    timeoutMs: 15 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', kind: 'other', title: 'Generate video with Grok Imagine', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'Grok video generation failed' : 'Grok video generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Video prompt cannot be empty.', 'GROK_VIDEO_PROMPT_EMPTY')
      const { credentials } = await pool.getCredentialAccount(fetchFn)
      const subscription = credentials.mode === 'subscription'
      const token = subscription ? credentials.accessToken : credentials.apiKey
      if (token === null) throw new HarnessError('Grok credentials are incomplete.', 'GROK_VIDEO_NO_CREDENTIAL')
      const model = typeof args.model === 'string' ? args.model.trim() : 'grok-imagine-video-1.5'
      if (!VIDEO_MODELS.has(model)) throw new HarnessError('Unsupported Grok video model: ' + model, 'GROK_VIDEO_MODEL_UNKNOWN')
      const image = await imageDataUrl(args.referenceImagePath)
      const body: Record<string, unknown> = {
        model, prompt,
        ...(args.durationSeconds === undefined ? {} : { duration: args.durationSeconds }),
        ...(typeof args.aspectRatio === 'string' && args.aspectRatio.trim() !== '' ? { aspect_ratio: args.aspectRatio.trim() } : {}),
        ...(typeof args.resolution === 'string' ? { resolution: args.resolution } : {}),
        ...(image === undefined ? {} : { image: { url: image } }),
      }
      const submitted = await fetchFn(grokVideosUrl(subscription), { method: 'POST', headers: grokHeaders({ subscription, token, model }), body: JSON.stringify(body), signal: exec.signal })
      if (!submitted.ok) throw new HarnessError(safeDetail('Grok video submission returned HTTP ' + submitted.status + ': ' + (await submitted.text().catch(() => '')), token), 'GROK_VIDEO_SUBMIT_FAILED')
      const records = collectVideoRecords(await submitted.json() as unknown, NESTED_KEYS)
      const id = requestId(records)
      if (id === undefined) throw new HarnessError('Grok video submission returned no request id.', 'GROK_VIDEO_RESPONSE_EMPTY')
      let url = videoUrl(records)
      const deadline = now() + (options.generationBudgetMs ?? 600_000)
      while (url === undefined && now() <= deadline) {
        await sleep(options.pollIntervalMs ?? 5000, exec.signal)
        const response = await fetchFn(grokVideoUrl(subscription, id), { headers: grokHeaders({ subscription, token, model }), signal: exec.signal })
        if (!response.ok) throw new HarnessError('Grok video task returned HTTP ' + response.status + '.', 'GROK_VIDEO_POLL_FAILED')
        const stateRecords = collectVideoRecords(await response.json() as unknown, NESTED_KEYS)
        const phase = extractVideoState(stateRecords)
        if (['done', 'completed', 'complete', 'succeeded', 'success'].includes(phase)) { url = videoUrl(stateRecords); break }
        if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'expired'].includes(phase)) {
          throw new HarnessError(safeDetail(extractVideoFailure(stateRecords) ?? 'Grok video task ' + phase + '.', token), 'GROK_VIDEO_TASK_FAILED')
        }
      }
      if (url === undefined) throw new HarnessError('Grok video task did not finish before the local deadline.', 'GROK_VIDEO_TASK_TIMEOUT')
      const downloaded = await downloadGeneratedVideo({
        url, fetchFn, signal: exec.signal, maxBytes: MAX_VIDEO_BYTES, maxBytesLabel: '300 MB', codePrefix: 'GROK_VIDEO',
      })
      const stored = await saveGeneratedVideo({
        ctx, exec, data: downloaded.data, mediaType: downloaded.mediaType, taskId: id, now: now(),
        directoryName: 'grok-videos', filePrefix: 'grok', codePrefix: 'GROK_VIDEO',
        noWorkspaceMessage: 'Grok video generation needs a session working directory.',
      })
      return { videoPath: stored.relativePath, mediaType: downloaded.mediaType, bytes: stored.bytes, model, taskId: id, ...(args.durationSeconds === undefined ? {} : { durationSeconds: args.durationSeconds }) }
    },
  })
}
