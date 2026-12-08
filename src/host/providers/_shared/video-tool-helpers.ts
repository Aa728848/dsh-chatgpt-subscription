/**
 * Shared SSRF-safe video download, workspace persistence, payload traversal, and output schema helpers.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../../common/json-utils.ts'
import { assertPublicFetchTarget, lookupHostAddresses } from '../../infra/network/fetch-address-policy.ts'

export interface SharedVideoOutput {
  videoPath: string
  mediaType: string
  bytes: number
  model: string
  taskId: string
  durationSeconds?: number
}

export interface DownloadVideoOptions {
  readonly url: string
  readonly fetchFn: typeof fetch
  readonly signal?: AbortSignal
  readonly maxBytes: number
  readonly maxBytesLabel: string
  readonly maxRedirects?: number
  readonly codePrefix: string
  readonly onHttpError?: (response: Response) => Promise<Error>
}

export interface SaveVideoOptions {
  readonly ctx: Context
  readonly exec: { agent?: unknown; signal?: AbortSignal }
  readonly data: Uint8Array
  readonly mediaType: string
  readonly taskId: string
  readonly now: number
  readonly directoryName: string
  readonly filePrefix: string
  readonly codePrefix: string
  readonly noWorkspaceMessage: string
}

export function nonEmptyTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function collectVideoRecords(
  value: unknown,
  nestedKeys: readonly string[],
  includeArtifacts = false,
  depth = 0,
): Record<string, unknown>[] {
  if (!isRecord(value) || depth > 7) return []
  const result = [value]
  for (const key of nestedKeys) {
    const child = value[key]
    if (Array.isArray(child)) {
      for (const item of child) result.push(...collectVideoRecords(item, nestedKeys, includeArtifacts, depth + 1))
    } else if (child !== undefined) {
      result.push(...collectVideoRecords(child, nestedKeys, includeArtifacts, depth + 1))
    }
  }
  if (includeArtifacts && Array.isArray(value.artifacts) && depth < 7) {
    for (const item of value.artifacts) result.push(...collectVideoRecords(item, nestedKeys, includeArtifacts, depth + 1))
  }
  return result
}

export function extractVideoState(records: readonly Record<string, unknown>[]): string {
  for (const record of records) {
    const state = nonEmptyTrimmed(record.status) ?? nonEmptyTrimmed(record.state)
    if (state !== undefined) return state.toLowerCase()
  }
  return ''
}

export function extractVideoFailure(records: readonly Record<string, unknown>[]): string | undefined {
  for (const record of records) {
    const message = nonEmptyTrimmed(record.error_message)
      ?? nonEmptyTrimmed(record.errorMessage)
      ?? nonEmptyTrimmed(record.error)
      ?? nonEmptyTrimmed(record.message)
    if (message !== undefined) return message
  }
  return undefined
}

export async function downloadGeneratedVideo(
  options: DownloadVideoOptions,
): Promise<{ data: Uint8Array; mediaType: string }> {
  const maxRedirects = options.maxRedirects ?? 3
  let current = new URL(options.url)
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') {
      throw new HarnessError('Generated video URL must be HTTP(S).', options.codePrefix + '_URL_INVALID')
    }
    const addresses = await lookupHostAddresses(current.hostname).catch(() => [])
    assertPublicFetchTarget(current.hostname, addresses)
    const response = await options.fetchFn(current, { redirect: 'manual', signal: options.signal })
    if (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (location === null) {
        throw new HarnessError('Generated video redirect omitted Location.', options.codePrefix + '_REDIRECT_INVALID')
      }
      current = new URL(location, current)
      continue
    }
    if (!response.ok) {
      if (options.onHttpError !== undefined) throw await options.onHttpError(response)
      throw new HarnessError('Generated video download returned HTTP ' + response.status + '.', options.codePrefix + '_DOWNLOAD_FAILED')
    }
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new HarnessError('Generated video exceeds ' + options.maxBytesLabel + '.', options.codePrefix + '_TOO_LARGE')
    }
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength === 0 || data.byteLength > options.maxBytes) {
      throw new HarnessError('Generated video is empty or exceeds ' + options.maxBytesLabel + '.', options.codePrefix + '_TOO_LARGE')
    }
    const header = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    const mediaType = header.startsWith('video/') ? header
      : /\.webm(?:$|\?)/i.test(current.pathname) ? 'video/webm'
        : /\.mov(?:$|\?)/i.test(current.pathname) ? 'video/quicktime' : 'video/mp4'
    return { data, mediaType }
  }
  throw new HarnessError('Generated video exceeded the redirect limit.', options.codePrefix + '_REDIRECT_LIMIT')
}

async function resolveWorkspaceRoot(
  ctx: Context,
  exec: { agent?: unknown; signal?: AbortSignal },
  noWorkspaceMessage: string,
  codePrefix: string,
): Promise<string> {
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
  throw new HarnessError(noWorkspaceMessage, codePrefix + '_NO_WORKSPACE')
}

export async function saveGeneratedVideo(options: SaveVideoOptions): Promise<{ relativePath: string; bytes: number }> {
  const root = await resolveWorkspaceRoot(options.ctx, options.exec, options.noWorkspaceMessage, options.codePrefix)
  const directory = path.join(root, options.directoryName)
  const safeTask = options.taskId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 64) || 'video'
  const extension = options.mediaType === 'video/webm' ? '.webm' : options.mediaType === 'video/quicktime' ? '.mov' : '.mp4'
  const name = options.filePrefix + '-' + new Date(options.now).toISOString().replace(/[:.]/g, '-') + '-' + safeTask + extension
  const absolute = path.join(directory, name)
  if (path.dirname(absolute) !== directory || path.basename(absolute) !== name) {
    throw new HarnessError('Generated video path escaped its workspace directory.', options.codePrefix + '_BAD_PATH')
  }
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(absolute, options.data, { flag: 'wx' })
  return { relativePath: path.relative(root, absolute).split(path.sep).join('/'), bytes: options.data.byteLength }
}

export const SHARED_VIDEO_TOOL_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      videoPath: { type: 'string', required: true },
      mediaType: { type: 'string', required: true },
      bytes: { type: 'integer', required: true },
      model: { type: 'string', required: true },
      taskId: { type: 'string', required: true },
      durationSeconds: { type: 'integer' },
    },
  } as const,
  render: (_args: unknown, value: unknown): ContentBlock[] => {
    const output = value as SharedVideoOutput
    return [{ type: 'text', text: 'Generated video written to ' + output.videoPath + ' (' + output.mediaType + ', ' + output.bytes + ' bytes).' }]
  },
  presentationMeta: (_args: unknown, value: unknown) => {
    const output = value as SharedVideoOutput
    return {
      videoPath: output.videoPath,
      mediaType: output.mediaType,
      bytes: output.bytes,
      model: output.model,
      taskId: output.taskId,
      ...(output.durationSeconds === undefined ? {} : { durationSeconds: output.durationSeconds }),
    }
  },
}
