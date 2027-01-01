/**
 * The subscription's own agent tools — web search, page fetch, image and video generation — offered
 * as conversation tools. Each is registered only while its switch is on. This line has not measured
 * these endpoints against a live account. Every call goes through the account pool, so a
 * tool uses the same accounts, cooldowns and pauses as chat.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isRecord } from '../../common/json-utils.ts'
import {
  WORKBUDDY_IMAGE_TOOL_NAME,
  WORKBUDDY_RESTRICTED_ACCOUNT_CODE,
  WORKBUDDY_VIDEO_TOOL_NAME,
  WORKBUDDY_WEB_FETCH_TOOL_NAME,
  WORKBUDDY_WEB_SEARCH_TOOL_NAME,
} from '../../../shared/workbuddy-contracts.ts'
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
  SHARED_VIDEO_TOOL_OUTPUT,
  collectVideoRecords,
  downloadGeneratedVideo,
  extractVideoFailure,
  extractVideoState,
  nonEmptyTrimmed,
  saveGeneratedVideo,
} from '../_shared/video-tool-helpers.ts'
import type { WorkBuddyAccountPool } from './account-pool.ts'
import {
  MODEL_NOT_ENTITLED_CODE,
  MODEL_NOT_ENTITLED_PARK_MS,
  isAccountRestriction,
  isCreditExhausted,
  readQueueRetryAfter,
  untilNextCreditReset,
} from './adapter.ts'
import {
  envelopeError,
  envelopeOk,
  isIntlAccount,
  workBuddyEnvelopeCall,
  workBuddyGrowthBase,
  type WorkBuddyEnvelope,
} from './growth.ts'
import type { WorkBuddyCredentials } from './token-store.ts'

export const WEB_SEARCH_PATH = '/agenttool/v1/search'
export const WEB_FETCH_PATH = '/agenttool/v1/webfetch'
export const IMAGE_GENERATIONS_PATH = '/v2/images/generations'
export const IMAGE_EDITS_PATH = '/v2/images/edits'
export const VIDEO_GENERATIONS_PATH = '/v2/videos/generations'
export const VIDEO_TASKS_PATH = '/v2/videos/tasks'

/** Image models per region; the CN model has a separate edit variant. */
const IMAGE_MODELS = {
  cn: { generate: 'hunyuan-image-alpha', edit: 'hunyuan-image-alpha-edit' },
  intl: { generate: 'hy-image-3.5', edit: 'hy-image-3.5' },
} as const
const DEFAULT_VIDEO_MODEL = 'minimax-video-h3'
const MAX_VIDEO_BYTES = 300 * 1024 * 1024
const MAX_FETCH_CHARS = 60_000
/** Accounts tried before a tool gives up looking for one of the wanted region. */
const MAX_ACCOUNT_PICKS = 8

export interface WorkBuddyToolOptions {
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  generationBudgetMs?: number
  now?: () => number
}

type Region = 'cn' | 'intl'

function textBlocks(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

interface PickedAccount {
  account: { id: string }
  credentials: WorkBuddyCredentials
}

/** One serving account, optionally of one region. */
async function pickCredentials(pool: WorkBuddyAccountPool, fetchFn: typeof fetch, region?: Region): Promise<PickedAccount> {
  const tried = new Set<string>()
  for (let attempt = 0; attempt < MAX_ACCOUNT_PICKS; attempt += 1) {
    let picked: PickedAccount
    try {
      picked = await pool.getEffectiveCredential(tried, fetchFn)
    } catch (error) {
      if (attempt === 0) throw new HarnessError(`No WorkBuddy account can serve this tool: ${error instanceof Error ? error.message : String(error)}`, 'WORKBUDDY_TOOL_NO_ACCOUNT')
      break
    }
    const accountRegion: Region = isIntlAccount(picked.credentials) ? 'intl' : 'cn'
    if (region === undefined || accountRegion === region) return picked
    tried.add(picked.account.id)
  }
  throw new HarnessError(`No ${region === 'intl' ? 'international' : 'China'} WorkBuddy account is available for this tool.`, 'WORKBUDDY_TOOL_NO_ACCOUNT')
}

/** A tool refusal with no account advice is retried at the next call, never inside a side-effecting one. */
const TOOL_COOLDOWN_MS = 5 * 60_000

/**
 * Record an account-level tool refusal in the same pool state chat uses. Deliberately no automatic
 * replay: image and video submissions can bill or enqueue twice, so the next call skips the account
 * instead of charging the user for a retry this function cannot prove idempotent.
 */
async function recordToolFailure(
  pool: WorkBuddyAccountPool,
  fetchFn: typeof fetch,
  picked: PickedAccount,
  envelope: WorkBuddyEnvelope,
  model?: string,
): Promise<void> {
  const detail = envelope.text
  if (envelope.status === 401) {
    // Only a positive token refusal may spend a rotating token; a bare 401 from an edge never does.
    if (/invalid_token|invalid_grant/i.test(detail)) {
      await pool.renewCredential(picked.account.id, fetchFn, picked.credentials).catch(() => undefined)
    }
    return
  }
  if (isAccountRestriction(detail)) {
    await pool.markAccountRestriction(picked.account.id, {
      code: WORKBUDDY_RESTRICTED_ACCOUNT_CODE,
      ...(detail === '' ? {} : { message: envelopeError(envelope, picked.credentials.accessToken) }),
    }).catch(() => undefined)
    return
  }
  if (isCreditExhausted(envelope.status, detail)) {
    await pool.markCooldown(picked.account.id, untilNextCreditReset(), 'WorkBuddy credits exhausted')
      .catch(() => undefined)
    return
  }
  if (envelope.code === MODEL_NOT_ENTITLED_CODE && model !== undefined) {
    pool.markModelCooldown(picked.account.id, model, MODEL_NOT_ENTITLED_PARK_MS)
    return
  }
  if (envelope.status === 429) {
    await pool.markCooldown(picked.account.id, readQueueRetryAfter(detail) ?? TOOL_COOLDOWN_MS, 'WorkBuddy tool 429')
      .catch(() => undefined)
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new HarnessError('WorkBuddy task aborted.', 'WORKBUDDY_TOOL_ABORTED'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new HarnessError('WorkBuddy task aborted.', 'WORKBUDDY_TOOL_ABORTED'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Image rows of a generation answer, whether or not the OpenAI body sits inside the envelope. */
export function imageRows(data: unknown): Record<string, unknown>[] {
  const list = Array.isArray(data) ? data : (isRecord(data) && Array.isArray(data.data) ? data.data : [])
  return list.filter(isRecord)
}

export function createWorkBuddyWebSearchTool(pool: WorkBuddyAccountPool, options: WorkBuddyToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: WORKBUDDY_WEB_SEARCH_TOOL_NAME,
    description: 'Search the web through the WorkBuddy subscription. Returns titles, URLs and snippets. Use for current facts; follow up with workbuddy_web_fetch to read a page.',
    parameters: {
      query: { type: 'string', required: true, description: 'Search query.' },
      maxResults: { type: 'integer', description: 'Number of results, 1 through 10 (default 5).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true },
                url: { type: 'string', required: true },
                snippet: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => textBlocks(value.results.length === 0
          ? `No results for "${value.query}".`
          : value.results.map((row, index) => `${index + 1}. ${row.title}\n   ${row.url}\n   ${row.snippet}`).join('\n')),
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', kind: 'other', title: 'Search the web with WorkBuddy', rawInput: args }),
    async execute(args, exec) {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query === '') throw new HarnessError('Search query cannot be empty.', 'WORKBUDDY_SEARCH_QUERY_EMPTY')
      const maxResults = args.maxResults === undefined ? 5 : Number(args.maxResults)
      if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10) throw new HarnessError('maxResults must be an integer from 1 through 10.', 'WORKBUDDY_SEARCH_LIMIT_INVALID')
      const picked = await pickCredentials(pool, fetchFn)
      const { credentials } = picked
      const result = await workBuddyEnvelopeCall(fetchFn, credentials, 'POST', workBuddyGrowthBase(credentials) + WEB_SEARCH_PATH, {
        body: { query, type: 'text2text', max_results: maxResults },
        signal: exec.signal,
      })
      if (!envelopeOk(result)) {
        await recordToolFailure(pool, fetchFn, picked, result)
        throw new HarnessError('WorkBuddy search failed: ' + envelopeError(result, credentials.accessToken), 'WORKBUDDY_SEARCH_FAILED')
      }
      const root = isRecord(result.data) ? result.data : {}
      const rows = (Array.isArray(root.results) ? root.results : []).filter(isRecord).map((row) => ({
        title: typeof row.title === 'string' ? row.title : '',
        url: typeof row.url === 'string' ? row.url : '',
        snippet: typeof row.snippet === 'string' ? row.snippet : '',
      }))
      return { query, results: rows }
    },
  })
}

export function createWorkBuddyWebFetchTool(pool: WorkBuddyAccountPool, options: WorkBuddyToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: WORKBUDDY_WEB_FETCH_TOOL_NAME,
    description: 'Fetch one public web page through the WorkBuddy subscription and return its readable text.',
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute http(s) URL of the page.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          content: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => textBlocks(`${value.url}\n\n${value.content}${value.truncated ? '\n\n[truncated]' : ''}`),
    },
    timeoutMs: 90_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', kind: 'other', title: 'Fetch a page with WorkBuddy', rawInput: args }),
    async execute(args, exec) {
      const url = typeof args.url === 'string' ? args.url.trim() : ''
      if (!/^https?:\/\//i.test(url)) throw new HarnessError('url must be an absolute http(s) URL.', 'WORKBUDDY_FETCH_URL_INVALID')
      const picked = await pickCredentials(pool, fetchFn)
      const { credentials } = picked
      const result = await workBuddyEnvelopeCall(fetchFn, credentials, 'POST', workBuddyGrowthBase(credentials) + WEB_FETCH_PATH, {
        body: { url },
        signal: exec.signal,
      })
      if (!envelopeOk(result)) {
        await recordToolFailure(pool, fetchFn, picked, result)
        throw new HarnessError('WorkBuddy page fetch failed: ' + envelopeError(result, credentials.accessToken), 'WORKBUDDY_FETCH_FAILED')
      }
      const root = isRecord(result.data) ? result.data : {}
      const content = typeof root.content === 'string' ? root.content : ''
      return {
        url,
        content: content.length > MAX_FETCH_CHARS ? content.slice(0, MAX_FETCH_CHARS) : content,
        truncated: content.length > MAX_FETCH_CHARS,
      }
    },
  })
}

export function createWorkBuddyImageTool(attachments: AttachmentStore, pool: WorkBuddyAccountPool, options: WorkBuddyToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  return defineTool({
    name: WORKBUDDY_IMAGE_TOOL_NAME,
    description: 'Generate or edit one image with the WorkBuddy subscription (Hunyuan image models). Pass referenceImagePaths to edit. Do not create a subagent for a bare image generation call.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed image prompt or edit instruction.' },
      size: { type: 'string', description: 'Output size such as 1024x1024, when the model accepts one.' },
      region: { type: 'string', enum: ['cn', 'intl'], description: 'Which deployment\'s image model to use; defaults to the China one.' },
      referenceImagePaths: { type: 'array', items: { type: 'string' }, description: 'Up to 5 local PNG/JPEG/WebP files to edit.' },
    },
    output: {
      schema: GENERATED_IMAGE_OUTPUT_SCHEMA,
      render: (_args, value) => renderGeneratedImages('WorkBuddy', value),
    },
    timeoutMs: 10 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', kind: 'other', title: 'Generate image with WorkBuddy', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'WorkBuddy image generation failed' : 'WorkBuddy image generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Image prompt cannot be empty.', 'WORKBUDDY_IMAGE_PROMPT_EMPTY')
      const region: Region = args.region === 'intl' ? 'intl' : 'cn'
      const references = await readLocalImageReferences(args.referenceImagePaths, 'WORKBUDDY_IMAGE')
      const edit = references.length > 0
      const model = edit ? IMAGE_MODELS[region].edit : IMAGE_MODELS[region].generate
      const picked = await pickCredentials(pool, fetchFn, region)
      const { credentials } = picked
      // The gateway produces one image per call, so n is not offered.
      const body: Record<string, unknown> = {
        model, prompt, n: 1,
        ...(typeof args.size === 'string' && args.size.trim() !== '' ? { size: args.size.trim() } : {}),
        ...(edit ? { image: references.map((reference) => `data:${reference.mediaType};base64,${Buffer.from(reference.data).toString('base64')}`) } : {}),
      }
      const result = await workBuddyEnvelopeCall(fetchFn, credentials, 'POST',
        workBuddyGrowthBase(credentials) + (edit ? IMAGE_EDITS_PATH : IMAGE_GENERATIONS_PATH), { body, signal: exec.signal })
      if (!envelopeOk(result)) {
        await recordToolFailure(pool, fetchFn, picked, result, model)
        throw new HarnessError('WorkBuddy image request failed: ' + envelopeError(result, credentials.accessToken), 'WORKBUDDY_IMAGE_REQUEST_FAILED')
      }
      const rawImages: Uint8Array[] = []
      for (const row of imageRows(result.data)) {
        const base64 = nonEmptyTrimmed(row.b64_json)
        if (base64 !== undefined) {
          const data = new Uint8Array(Buffer.from(base64, 'base64'))
          if (sniffImageMediaType(data) === undefined) throw new HarnessError('WorkBuddy returned invalid base64 image data.', 'WORKBUDDY_IMAGE_RESPONSE_TYPE')
          rawImages.push(data)
          continue
        }
        const url = nonEmptyTrimmed(row.url)
        if (url !== undefined) rawImages.push(await fetchPublicGeneratedImage(url, fetchFn, 'WORKBUDDY_IMAGE', exec.signal))
      }
      if (rawImages.length === 0) throw new HarnessError('WorkBuddy returned neither image data nor a URL.', 'WORKBUDDY_IMAGE_RESPONSE_EMPTY')
      const images = await saveGeneratedImageAttachments(attachments, rawImages, { errorPrefix: 'WORKBUDDY_IMAGE', fileStem: 'workbuddy-image' })
      if (exec.parent !== undefined) exec.deferContext(generatedImagesNotice('WorkBuddy', images))
      return { prompt, model, images: images as unknown as ImageAttachmentRef[] & typeof images }
    },
  })
}

export function createWorkBuddyVideoTool(ctx: Context, pool: WorkBuddyAccountPool, options: WorkBuddyToolOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? Date.now
  return defineTool({
    name: WORKBUDDY_VIDEO_TOOL_NAME,
    description: 'Generate a video with the WorkBuddy subscription. Submits once, polls the task, then saves the video into the session workspace. Video generation costs many credits and takes minutes.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Detailed video prompt including subject, action, camera and style.' },
      model: { type: 'string', enum: ['minimax-video-h3', 'kling-video-v3'], description: 'Video model; defaults to minimax-video-h3.' },
    },
    output: SHARED_VIDEO_TOOL_OUTPUT,
    timeoutMs: 20 * 60_000,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', kind: 'other', title: 'Generate video with WorkBuddy', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic', title: result.isError ? 'WorkBuddy video generation failed' : 'WorkBuddy video generated', content: result.content }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new HarnessError('Video prompt cannot be empty.', 'WORKBUDDY_VIDEO_PROMPT_EMPTY')
      const model = args.model === 'kling-video-v3' ? 'kling-video-v3' : DEFAULT_VIDEO_MODEL
      const picked = await pickCredentials(pool, fetchFn)
      const { credentials } = picked
      const base = workBuddyGrowthBase(credentials)
      const submitted = await workBuddyEnvelopeCall(fetchFn, credentials, 'POST', base + VIDEO_GENERATIONS_PATH, { body: { model, prompt }, signal: exec.signal })
      if (!envelopeOk(submitted)) {
        await recordToolFailure(pool, fetchFn, picked, submitted, model)
        throw new HarnessError('WorkBuddy video submission failed: ' + envelopeError(submitted, credentials.accessToken), 'WORKBUDDY_VIDEO_SUBMIT_FAILED')
      }
      const nested = ['data', 'result', 'output', 'video'] as const
      const first = collectVideoRecords(submitted.data, nested)
      const taskId = first.map((record) => nonEmptyTrimmed(record.id) ?? nonEmptyTrimmed(record.task_id)).find((id) => id !== undefined)
      if (taskId === undefined) throw new HarnessError('WorkBuddy video submission returned no task id.', 'WORKBUDDY_VIDEO_RESPONSE_EMPTY')
      const urlOf = (records: readonly Record<string, unknown>[]): string | undefined => {
        for (const record of records) {
          for (const key of ['video_url', 'url']) {
            const value = nonEmptyTrimmed(record[key])
            if (value !== undefined && /^https?:\/\//.test(value)) return value
          }
        }
        return undefined
      }
      let url: string | undefined
      const deadline = now() + (options.generationBudgetMs ?? 15 * 60_000)
      while (url === undefined && now() <= deadline) {
        await sleep(options.pollIntervalMs ?? 5_000, exec.signal)
        const polled = await workBuddyEnvelopeCall(fetchFn, credentials, 'POST', base + VIDEO_TASKS_PATH, { body: { task_id: taskId }, signal: exec.signal })
        if (!envelopeOk(polled)) {
          await recordToolFailure(pool, fetchFn, picked, polled, model)
          throw new HarnessError('WorkBuddy video task query failed: ' + envelopeError(polled, credentials.accessToken), 'WORKBUDDY_VIDEO_POLL_FAILED')
        }
        const records = collectVideoRecords(polled.data, nested)
        const phase = extractVideoState(records)
        if (['completed', 'complete', 'succeeded', 'success', 'done'].includes(phase)) {
          url = urlOf(records)
          if (url === undefined) throw new HarnessError('WorkBuddy video task finished without a video URL.', 'WORKBUDDY_VIDEO_RESPONSE_EMPTY')
          break
        }
        if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'expired'].includes(phase)) {
          // The task answer may carry its reason as `error: {message}`, which the shared reader does not cover.
          const nestedError = records.map((record) => (isRecord(record.error) ? nonEmptyTrimmed(record.error.message) : undefined)).find((text) => text !== undefined)
          throw new HarnessError(extractVideoFailure(records) ?? nestedError ?? `WorkBuddy video task ${phase}.`, 'WORKBUDDY_VIDEO_TASK_FAILED')
        }
      }
      if (url === undefined) throw new HarnessError('WorkBuddy video task did not finish before the local deadline; it was not resubmitted.', 'WORKBUDDY_VIDEO_TASK_TIMEOUT')
      const downloaded = await downloadGeneratedVideo({ url, fetchFn, signal: exec.signal, maxBytes: MAX_VIDEO_BYTES, maxBytesLabel: '300 MB', codePrefix: 'WORKBUDDY_VIDEO' })
      const stored = await saveGeneratedVideo({
        ctx, exec, data: downloaded.data, mediaType: downloaded.mediaType, taskId, now: now(),
        directoryName: 'workbuddy-videos', filePrefix: 'workbuddy', codePrefix: 'WORKBUDDY_VIDEO',
        noWorkspaceMessage: 'WorkBuddy video generation needs a session working directory.',
      })
      return { videoPath: stored.relativePath, mediaType: downloaded.mediaType, bytes: stored.bytes, model, taskId }
    },
  })
}