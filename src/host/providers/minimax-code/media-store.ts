
import fs from 'node:fs/promises'
import path from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/**
 * Disk-fill guard for downloaded generated videos; legitimate 2K clips stay far below 200 MB.
 */
export const MAX_GENERATED_VIDEO_BYTES = 200 * 1024 * 1024

/** Directory, under the workspace root, that generated videos land in. */
export const GENERATED_VIDEO_DIR = 'minimax-videos'

/** Raised when a write cannot produce a usable workspace path. */
export class MediaStoreError extends HarnessError {
  constructor(message: string, code: string) {
    super(message, code)
    this.name = 'MediaStoreError'
  }
}

/** The one place a generated video may be written, and how to name it. */
export interface MediaStoreTarget {
  /** Absolute workspace root. */
  readonly root: string
  /** Absolute directory the file is written into. */
  readonly directory: string
  /**
   * Whether the root came from the live working-directory service or the session header.
   */
  readonly fromWorkingDirectory: boolean
}

/**
 * Structural minimum for a tool execution, so tests can pass a plain object.
 */
export interface MediaStoreExec {
  readonly signal?: AbortSignal
  readonly agent?: {
    readonly session?: { readonly header?: { readonly cwd?: string } }
  }
}

/** The part of the harness `workingDirectory` service this module reads. */
export interface WorkingDirectoryLookup {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

/**
 * Resolve the session working directory, or undefined when no directory can be named.
 */
export async function resolveSessionRoot(
  ctx: { get(name: string): unknown },
  exec: MediaStoreExec,
): Promise<{ root: string; fromWorkingDirectory: boolean } | undefined> {
  const agent = exec.agent
  if (agent !== undefined) {
    const service = ctx.get('workingDirectory') as WorkingDirectoryLookup | undefined
    if (service !== undefined && typeof service.ensure === 'function') {
      try {
        const root = await service.ensure(agent, exec.signal)
        if (typeof root === 'string' && root.trim() !== '') {
          return { root: path.resolve(root), fromWorkingDirectory: true }
        }
      } catch {
        // If the working directory cannot be produced, fall back to the session header root.
        // It still names a usable location; failing the write would be worse.
      }
    }
    const headerCwd = agent.session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd.trim() !== '') {
      return { root: path.resolve(headerCwd), fromWorkingDirectory: false }
    }
  }
  return undefined
}

/**
 * Resolve where one generated video will be written for this execution.
 */
export async function resolveMediaStoreTarget(
  ctx: { get(name: string): unknown },
  exec: MediaStoreExec,
): Promise<MediaStoreTarget> {
  const resolved = await resolveSessionRoot(ctx, exec)
  if (resolved === undefined) {
    throw new MediaStoreError(
      'cannot write the generated video: this session has no working directory, and a generated '
      + 'video is written into the workspace so the preview panel can open it. Run the tool from a '
      + 'session opened on a project directory, or use the working-directory tool to select one, '
      + 'then retry.',
      'MINIMAX_VIDEO_NO_WORKSPACE',
    )
  }
  return {
    root: resolved.root,
    directory: path.join(resolved.root, GENERATED_VIDEO_DIR),
    fromWorkingDirectory: resolved.fromWorkingDirectory,
  }
}

/**
 * Build a collision-free leaf name from a timestamp, sanitized task id and fixed extension.
 * The caller supplies no path, so path traversal is impossible rather than filtered.
 */
export function generatedVideoFileName(
  taskId: string,
  extension: string,
  now: number = Date.now(),
): string {
  const safeTask = taskId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 64)
  const safeExt = /^\.[A-Za-z0-9]{1,8}$/.test(extension) ? extension.toLowerCase() : '.mp4'
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  return 'minimax-' + stamp + '-' + (safeTask === '' ? 'video' : safeTask) + safeExt
}

/** A file extension for one media type, defaulting to .mp4. */
export function extensionForMediaType(mediaType: string): string {
  const normalized = mediaType.trim().toLowerCase()
  if (normalized === 'video/webm') return '.webm'
  if (normalized === 'video/quicktime') return '.mov'
  if (normalized === 'video/x-matroska') return '.mkv'
  return '.mp4'
}

/** Result of one committed write. */
export interface StoredVideo {
  /** Path relative to the workspace root, always POSIX-separated. */
  readonly relativePath: string
  /** Absolute path on this machine. */
  readonly absolutePath: string
  /** Exact byte length written. */
  readonly bytes: number
}

/**
 * Write generated video bytes, refusing empty or oversized payloads.
 */
export async function writeGeneratedVideo(
  target: MediaStoreTarget,
  data: Uint8Array,
  options: { taskId: string; mediaType: string; now?: number },
): Promise<StoredVideo> {
  if (data.byteLength === 0) {
    throw new MediaStoreError(
      'cannot write the generated video: the service returned an empty file',
      'MINIMAX_VIDEO_EMPTY_FILE',
    )
  }
  if (data.byteLength > MAX_GENERATED_VIDEO_BYTES) {
    throw new MediaStoreError(
      'cannot write the generated video: it is ' + Math.round(data.byteLength / (1024 * 1024))
      + ' MB, above the ' + Math.round(MAX_GENERATED_VIDEO_BYTES / (1024 * 1024)) + ' MB limit this route stores',
      'MINIMAX_VIDEO_TOO_LARGE',
    )
  }
  const name = generatedVideoFileName(options.taskId, extensionForMediaType(options.mediaType), options.now)
  const absolutePath = path.join(target.directory, name)
  // Belt and braces: verify the joined path still sits directly inside the target directory.
  if (path.dirname(absolutePath) !== target.directory || path.basename(absolutePath) !== name) {
    throw new MediaStoreError(
      'cannot write the generated video: the derived file name did not resolve inside the video directory',
      'MINIMAX_VIDEO_BAD_PATH',
    )
  }
  await fs.mkdir(target.directory, { recursive: true })
  await fs.writeFile(absolutePath, data)
  const relativePath = path.relative(target.root, absolutePath).split(path.sep).join('/')
  return { relativePath, absolutePath, bytes: data.byteLength }
}
