import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GROK_VIDEO_TOOL_NAME } from '../../../shared/grok-contracts.ts'
import { assertPublicFetchTarget, lookupHostAddresses } from '../../infra/network/fetch-address-policy.ts'
import type { GrokAccountPool } from './pool.ts'
import { grokHeaders, grokVideoUrl, grokVideosUrl } from './types.ts'

const MAX_VIDEO_BYTES = 300 * 1024 * 1024
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024
const MAX_REDIRECTS = 3
const VIDEO_MODELS = new Set(['grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite', 'grok-imagine-video'])
export interface GrokVideoToolOptions { fetchFn?: typeof fetch; pollIntervalMs?: number; generationBudgetMs?: number; now?: () => number }
interface VideoOutput { videoPath: string; mediaType: string; bytes: number; model: string; taskId: string; durationSeconds?: number }

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function text(value: unknown): string | undefined { return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined }
function safeDetail(value: string, token: string): string { return value.split(token).join('[redacted]').slice(0, 600) }
function deepRecords(value: unknown, depth = 0): Record<string, unknown>[] {
  const root = isRecord(value) ? value : null
  if (root === null || depth > 7) return []
  const result = [root]
  for (const key of ['data', 'result', 'output', 'video', 'response']) {
    const child = root[key]
    if (Array.isArray(child)) for (const item of child) result.push(...deepRecords(item, depth + 1))
    else result.push(...deepRecords(child, depth + 1))
  }
  return result
}
function requestId(payload: unknown): string | undefined {
  for (const record of deepRecords(payload)) {
    const id = text(record.request_id) ?? text(record.requestId) ?? text(record.id)
    if (id !== undefined) return id
  }
  return undefined
}
function stateOf(payload: unknown): string {
  for (const record of deepRecords(payload)) {
    const state = text(record.status) ?? text(record.state)
    if (state !== undefined) return state.toLowerCase()
  }
  return ''
}
function failureOf(payload: unknown): string | undefined {
  for (const record of deepRecords(payload)) {
    const message = text(record.error_message) ?? text(record.errorMessage) ?? text(record.error) ?? text(record.message)
    if (message !== undefined) return message
  }
  return undefined
}
function videoUrl(payload: unknown): string | undefined {
  for (const record of deepRecords(payload)) {
    for (const key of ['video_url', 'videoUrl', 'download_url', 'downloadUrl', 'url']) {
      const value = text(record[key])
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
async function downloadVideo(url: string, fetchFn: typeof fetch, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string }> {
  let current = new URL(url)
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') throw new HarnessError('Generated video URL must be HTTP(S).', 'GROK_VIDEO_URL_INVALID')
    const addresses = await lookupHostAddresses(current.hostname).catch(() => [])
    assertPublicFetchTarget(current.hostname, addresses)
    const response = await fetchFn(current, { redirect: 'manual', signal })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (location === null) throw new HarnessError('Generated video redirect omitted Location.', 'GROK_VIDEO_REDIRECT_INVALID')
      current = new URL(location, current)
      continue
    }
    if (!response.ok) throw new HarnessError('Generated video download returned HTTP ' + response.status + '.', 'GROK_VIDEO_DOWNLOAD_FAILED')
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength === 0 || data.byteLength > MAX_VIDEO_BYTES) throw new HarnessError('Generated video is empty or exceeds 300 MB.', 'GROK_VIDEO_TOO_LARGE')
    const header = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
    const mediaType = header.startsWith('video/') ? header : /\.webm(?:$|\?)/i.test(current.pathname) ? 'video/webm' : /\.mov(?:$|\?)/i.test(current.pathname) ? 'video/quicktime' : 'video/mp4'
    return { data, mediaType }
  }
  throw new HarnessError('Generated video exceeded the redirect limit.', 'GROK_VIDEO_REDIRECT_LIMIT')
}
async function workspaceRoot(ctx: Context, exec: { agent?: unknown; signal?: AbortSignal }): Promise<string> {
  const agent = exec.agent as { session?: { header?: { cwd?: string } } } | undefined
  if (agent !== undefined) {
    const service = ctx.get('workingDirectory') as { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> } | undefined
    if (typeof service?.ensure === 'function') {
      const root = await service.ensure(agent, exec.signal).catch(() => undefined)
      if (typeof root === 'string' && root.trim() !== '') return path.resolve(root)
    }
    const cwd = agent.session?.header?.cwd
    if (typeof cwd === 'string' && cwd.trim() !== '') return path.resolve(cwd)
  }
  throw new HarnessError('Grok video generation needs a session working directory.', 'GROK_VIDEO_NO_WORKSPACE')
}
async function saveVideo(ctx: Context, exec: { agent?: unknown; signal?: AbortSignal }, data: Uint8Array, mediaType: string, taskId: string, now: number): Promise<{ relativePath: string; bytes: number }> {
  const root = await workspaceRoot(ctx, exec)
  const directory = path.join(root, 'grok-videos')
  const safeTask = taskId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 64) || 'video'
  const extension = mediaType === 'video/webm' ? '.webm' : mediaType === 'video/quicktime' ? '.mov' : '.mp4'
  const name = 'grok-' + new Date(now).toISOString().replace(/[:.]/g, '-') + '-' + safeTask + extension
  const absolute = path.join(directory, name)
  if (path.dirname(absolute) !== directory || path.basename(absolute) !== name) throw new HarnessError('Generated video path escaped its workspace directory.', 'GROK_VIDEO_BAD_PATH')
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(absolute, data, { flag: 'wx' })
  return { relativePath: path.relative(root, absolute).split(path.sep).join('/'), bytes: data.byteLength }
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
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        videoPath: { type: 'string', required: true }, mediaType: { type: 'string', required: true }, bytes: { type: 'integer', required: true },
        model: { type: 'string', required: true }, taskId: { type: 'string', required: true }, durationSeconds: { type: 'integer' },
      } },
      render: (_args, value): ContentBlock[] => {
        const output = value as unknown as VideoOutput
        return [{ type: 'text', text: 'Generated video written to ' + output.videoPath + ' (' + output.mediaType + ', ' + output.bytes + ' bytes).' }]
      },
      presentationMeta: (_args, value) => { const output = value as unknown as VideoOutput; return { videoPath: output.videoPath, mediaType: output.mediaType, bytes: output.bytes, model: output.model, taskId: output.taskId, ...(output.durationSeconds === undefined ? {} : { durationSeconds: output.durationSeconds }) } },
    },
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
      const payload = await submitted.json() as unknown
      const id = requestId(payload)
      if (id === undefined) throw new HarnessError('Grok video submission returned no request id.', 'GROK_VIDEO_RESPONSE_EMPTY')
      let url = videoUrl(payload)
      const deadline = now() + (options.generationBudgetMs ?? 600_000)
      while (url === undefined && now() <= deadline) {
        await sleep(options.pollIntervalMs ?? 5000, exec.signal)
        const response = await fetchFn(grokVideoUrl(subscription, id), { headers: grokHeaders({ subscription, token, model }), signal: exec.signal })
        if (!response.ok) throw new HarnessError('Grok video task returned HTTP ' + response.status + '.', 'GROK_VIDEO_POLL_FAILED')
        const state = await response.json() as unknown
        const phase = stateOf(state)
        if (['done', 'completed', 'complete', 'succeeded', 'success'].includes(phase)) { url = videoUrl(state); break }
        if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'expired'].includes(phase)) throw new HarnessError(safeDetail(failureOf(state) ?? 'Grok video task ' + phase + '.', token), 'GROK_VIDEO_TASK_FAILED')
      }
      if (url === undefined) throw new HarnessError('Grok video task did not finish before the local deadline.', 'GROK_VIDEO_TASK_TIMEOUT')
      const downloaded = await downloadVideo(url, fetchFn, exec.signal)
      const stored = await saveVideo(ctx, exec, downloaded.data, downloaded.mediaType, id, now())
      return { videoPath: stored.relativePath, mediaType: downloaded.mediaType, bytes: stored.bytes, model, taskId: id, ...(args.durationSeconds === undefined ? {} : { durationSeconds: args.durationSeconds }) }
    },
  })
}
