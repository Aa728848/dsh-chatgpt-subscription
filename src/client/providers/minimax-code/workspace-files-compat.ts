/**
 * Dual-generation compatibility helper for `remote.workspaceFiles`.
 *
 * Harness <=0.4.0-alpha.1 passes a `string` path to `readBytes` and `list`.
 * Harness >=0.4.0-alpha.2 requires a `WorkspaceLocation` (`{ path, hostId? }`)
 * with an absolute path and rejects mismatched shapes with `gateway/bad-request`.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteBytes, RemoteResult } from './video-slots.ts'

export interface WorkspaceLocation {
  readonly path: string
  readonly hostId?: string
}

export interface SessionWorkspaceTarget {
  readonly cwd?: string
  readonly hostId?: string
  readonly prefersLocation: boolean
}

type ProtocolMode = 'location' | 'path'

interface WorkspaceFilesReaderLike {
  readBytes(
    sessionId: string,
    pathOrLocation: string | WorkspaceLocation,
    options: { readonly baseFile?: string; readonly range?: { readonly offset?: number; readonly length?: number } },
    signal?: AbortSignal,
  ): Promise<RemoteResult<{ readonly data: RemoteBytes }>>
  readAll?(
    sessionId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<{ readonly data: RemoteBytes }>>
}

interface WorkspaceFilesListLike {
  readonly list?: (
    sessionId: string,
    pathOrLocation: string | WorkspaceLocation,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<{ readonly path: string; readonly entries: readonly { name: string; type: string }[] }>>
}

interface ProjectionFaceLike {
  getSnapshot?: () => unknown
}

interface SessionObjectLike {
  readonly executionWorkingDirectory?: () => unknown
  readonly workingDirectory?: () => unknown
  readonly projections?: { readonly faceOf?: (name: string) => ProjectionFaceLike | undefined }
  readonly getSnapshot?: () => { readonly cwd?: unknown } | undefined
}

interface SessionBindingLike {
  readonly session?: SessionObjectLike
}

interface SessionsServiceLike {
  readonly binding?: (sessionId: string) => SessionBindingLike | undefined
  readonly list?: { readonly getSnapshot?: () => unknown }
}

const protocolModeCache = new WeakMap<object, ProtocolMode>()

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readSessionsService(ctx: ClientContext): SessionsServiceLike | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof get === 'function') {
    try {
      const service = get.call(ctx, 'sessions')
      if (typeof service === 'object' && service !== null) return service as SessionsServiceLike
    } catch {
      return undefined
    }
    return undefined
  }
  try {
    const direct = (ctx as unknown as { sessions?: unknown }).sessions
    if (typeof direct === 'object' && direct !== null) return direct as SessionsServiceLike
  } catch {
    return undefined
  }
  return undefined
}

function findListedCwd(snapshot: unknown, sessionId: string): string | undefined {
  const items = Array.isArray(snapshot)
    ? snapshot
    : typeof snapshot === 'object' && snapshot !== null && Array.isArray((snapshot as { items?: unknown }).items)
      ? (snapshot as { items: readonly unknown[] }).items
      : undefined
  if (items === undefined) return undefined
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as { id?: unknown; sessionId?: unknown; workingDirectory?: unknown; cwd?: unknown }
    if (record.id !== sessionId && record.sessionId !== sessionId) continue
    const dir = nonEmptyString(record.workingDirectory) ?? nonEmptyString(record.cwd)
    if (dir !== undefined) return dir
  }
  return undefined
}

function readProjectionSnapshot(session: SessionObjectLike | undefined, name: string): unknown {
  if (typeof session?.projections?.faceOf !== 'function') return undefined
  try {
    return session.projections.faceOf(name)?.getSnapshot?.()
  } catch {
    return undefined
  }
}

export function isAbsoluteWorkspacePath(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[/\\]|\\\\)/.test(path)
}

export function joinAbsoluteWorkspacePath(root: string, relative: string): string {
  const rel = relative.replaceAll('\\', '/')
  if (rel !== '' && isAbsoluteWorkspacePath(rel)) return rel
  const rawRoot = root.replaceAll('\\', '/')
  const isPosixRoot = /^\/+$/.test(rawRoot)
  const driveRootMatch = /^([A-Za-z]:)\/*$/.exec(rawRoot)
  const normalizedRoot = isPosixRoot
    ? '/'
    : driveRootMatch !== null
      ? `${driveRootMatch[1]}/`
      : rawRoot.replace(/\/+$/, '')
  const trimmedRel = rel.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
  if (trimmedRel === '') return normalizedRoot
  return normalizedRoot.endsWith('/') ? `${normalizedRoot}${trimmedRel}` : `${normalizedRoot}/${trimmedRel}`
}

export function resolveSessionWorkspaceTarget(ctx: ClientContext, sessionId: string): SessionWorkspaceTarget {
  const sessions = readSessionsService(ctx)
  if (sessions === undefined) return { prefersLocation: false }

  let binding: SessionBindingLike | undefined
  try {
    binding = sessions.binding?.(sessionId)
  } catch {
    binding = undefined
  }

  const session = binding?.session
  let prefersLocation = typeof session?.executionWorkingDirectory === 'function'

  const hostSnapshot = readProjectionSnapshot(session, 'workingDirectoryHost')
  if (typeof hostSnapshot === 'object' && hostSnapshot !== null) {
    const id = nonEmptyString((hostSnapshot as { id?: unknown }).id)
    const cwd = nonEmptyString((hostSnapshot as { cwd?: unknown }).cwd)
    if (id !== undefined && cwd !== undefined) {
      return { cwd, hostId: id, prefersLocation: true }
    }
  }

  let cwd: string | undefined
  if (typeof session?.executionWorkingDirectory === 'function') {
    try {
      cwd = nonEmptyString(session.executionWorkingDirectory())
    } catch {
      cwd = undefined
    }
  }
  if (cwd === undefined && typeof session?.workingDirectory === 'function') {
    try {
      cwd = nonEmptyString(session.workingDirectory())
    } catch {
      cwd = undefined
    }
  }
  if (cwd === undefined) {
    cwd = nonEmptyString(readProjectionSnapshot(session, 'workingDirectory'))
  }
  if (cwd === undefined && typeof session?.getSnapshot === 'function') {
    try {
      cwd = nonEmptyString(session.getSnapshot()?.cwd)
    } catch {
      cwd = undefined
    }
  }
  if (cwd === undefined && typeof sessions.list?.getSnapshot === 'function') {
    try {
      cwd = findListedCwd(sessions.list.getSnapshot(), sessionId)
    } catch {
      cwd = undefined
    }
  }

  return {
    ...(cwd === undefined ? {} : { cwd }),
    prefersLocation,
  }
}

function buildLocation(absPath: string | undefined, hostId: string | undefined): WorkspaceLocation | undefined {
  if (absPath === undefined || absPath === '') return undefined
  return hostId === undefined ? { path: absPath } : { path: absPath, hostId }
}

function isBadRequestResult(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false
  if ((result as { ok?: unknown }).ok !== false) return false
  const error = (result as { error?: unknown }).error
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'gateway/bad-request'
}

type AttemptOutcome<T> =
  | { readonly kind: 'result'; readonly value: T; readonly badRequest: boolean }
  | { readonly kind: 'thrown'; readonly error: unknown }

async function runAttempt<T>(call: () => Promise<T>): Promise<AttemptOutcome<T>> {
  try {
    const value = await call()
    return { kind: 'result', value, badRequest: isBadRequestResult(value) }
  } catch (error) {
    return { kind: 'thrown', error }
  }
}

async function callWithProtocolFallback<T>(
  service: object,
  target: SessionWorkspaceTarget,
  location: WorkspaceLocation | undefined,
  invoke: (mode: ProtocolMode) => Promise<T>,
): Promise<T> {
  const cached = protocolModeCache.get(service)
  let first: ProtocolMode = cached ?? (target.prefersLocation && location !== undefined ? 'location' : 'path')
  if (first === 'location' && location === undefined) first = 'path'
  const second: ProtocolMode = first === 'location' ? 'path' : 'location'
  const canRetry = second === 'path' || location !== undefined

  const primary = await runAttempt(() => invoke(first))
  if (primary.kind === 'result' && !primary.badRequest) {
    protocolModeCache.set(service, first)
    return primary.value
  }
  if (!canRetry) {
    if (primary.kind === 'thrown') throw primary.error
    return primary.value
  }

  const fallback = await runAttempt(() => invoke(second))
  if (fallback.kind === 'result' && !fallback.badRequest) {
    protocolModeCache.set(service, second)
    return fallback.value
  }
  if (primary.kind === 'thrown') {
    if (fallback.kind === 'result') return fallback.value
    throw primary.error
  }
  return primary.value
}

export async function readWorkspaceFileBytes(
  ctx: ClientContext,
  workspaceFiles: WorkspaceFilesReaderLike,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<RemoteResult<{ readonly data: RemoteBytes }>> {
  // Harness <=0.1.6 exposes whole-file reads as `readAll`; >=0.1.7 folds them into `readBytes` options. The older `readBytes` takes a byte window and would truncate.
  if (typeof workspaceFiles.readAll === 'function') {
    const readAll = workspaceFiles.readAll.bind(workspaceFiles)
    return readAll(sessionId, path, signal)
  }
  if (typeof workspaceFiles.readBytes !== 'function') {
    throw new Error('no remote workspaceFiles reader is mounted')
  }
  const readBytes = workspaceFiles.readBytes.bind(workspaceFiles)
  const target = resolveSessionWorkspaceTarget(ctx, sessionId)
  const absPath = isAbsoluteWorkspacePath(path)
    ? path
    : (target.cwd !== undefined ? joinAbsoluteWorkspacePath(target.cwd, path) : undefined)
  const location = buildLocation(absPath, target.hostId)
  return callWithProtocolFallback(
    workspaceFiles,
    target,
    location,
    (mode) => readBytes(sessionId, mode === 'location' ? location! : path, {}, signal),
  )
}

export async function listWorkspaceDirectory(
  ctx: ClientContext,
  workspaceFiles: WorkspaceFilesListLike,
  sessionId: string,
  relativePath: string,
  signal?: AbortSignal,
): Promise<RemoteResult<{ readonly path: string; readonly entries: readonly { name: string; type: string }[] }>> {
  const list = workspaceFiles.list?.bind(workspaceFiles)
  if (list === undefined) {
    throw new Error('no remote workspaceFiles lister is mounted')
  }
  const target = resolveSessionWorkspaceTarget(ctx, sessionId)
  const absPath = target.cwd !== undefined
    ? joinAbsoluteWorkspacePath(target.cwd, relativePath)
    : (isAbsoluteWorkspacePath(relativePath) ? relativePath : undefined)
  const location = buildLocation(absPath, target.hostId)
  return callWithProtocolFallback(
    workspaceFiles,
    target,
    location,
    (mode) => {
      const targetArg = mode === 'location' ? location! : relativePath
      return signal === undefined ? list(sessionId, targetArg) : list(sessionId, targetArg, signal)
    },
  )
}
