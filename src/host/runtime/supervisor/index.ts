import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createSupervisorTool } from './tool.ts'
import { delegatedRoleGuard } from './role-guard.ts'
import { supervisorProjection } from './projection.ts'
import { emptySupervisorState, type SupervisorState } from './types.ts'

interface ProjectionHandleLike {
  stateOf(session: unknown): SupervisorState
  dispose?(): Promise<void>
}

interface SessionProjectionsLike {
  register(definition: unknown): unknown
}

interface ToolsLike {
  register(definition: unknown): () => void
  guard?(guard: (execution: { name?: unknown; agent?: unknown }) => string | undefined): () => void
  get?(name: string, agent?: unknown): unknown
  execute(input: {
    calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[]
    signal: AbortSignal
    agent?: unknown
  }): Promise<{ results: readonly { result: { isError: boolean; value?: unknown; content?: unknown; error?: unknown } }[] }>
}

interface WorkingDirectoryLike {
  ensure(agent: unknown, signal: AbortSignal): Promise<string>
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map((block) => typeof block === 'object' && block !== null && !Array.isArray(block)
    && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
    ? (block as { text: string }).text : '').filter(Boolean).join('\n')
}

function logWarn(ctx: Context, message: string): void {
  try { ctx.logger.warn('[dsh-chatgpt-subscription] ' + message) } catch {  }
}

function within(root: string, target: string): boolean {
  const rest = relative(root, target)
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest))
}

async function resolveArtifactPath(ctx: Context, input: { path: string; signal: AbortSignal; agent: unknown }): Promise<string> {
  const directories = ctx.get('workingDirectory') as WorkingDirectoryLike | undefined
  const session = typeof input.agent === 'object' && input.agent !== null
    ? (input.agent as { session?: { header?: { cwd?: unknown } } }).session : undefined
  const headerCwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : undefined
  const cwd = typeof directories?.ensure === 'function'
    ? await directories.ensure(input.agent, input.signal)
    : headerCwd
  if (cwd === undefined) throw new Error('SUPERVISOR_REJECTED: the session has no working directory for Artifact verification')
  const lexicalRoot = resolve(cwd)
  const candidate = resolve(lexicalRoot, input.path)
  if (!within(lexicalRoot, candidate)) throw new Error('SUPERVISOR_REJECTED: Artifact path is outside the session working directory: ' + input.path)
  if (!existsSync(candidate)) return candidate
  const realRoot = realpathSync(lexicalRoot)
  const realTarget = realpathSync(candidate)
  if (!within(realRoot, realTarget)) throw new Error('SUPERVISOR_REJECTED: Artifact path resolves outside the session working directory: ' + input.path)
  return realTarget
}

/**
 * Install the supervisor tool when the host has the projection service. Publish
 * the tool synchronously so the first tool table contains it; the projection may
 * resolve later, and one disposer releases both.
 */
export function installSupervisor(ctx: Context): () => void {
  const projections = ctx.get('sessionProjections') as SessionProjectionsLike | undefined
  const tools = ctx.get('tools') as ToolsLike | undefined
  let disposeGuard: (() => void) | undefined
  if (typeof tools?.guard === 'function') {
    try {
      disposeGuard = tools.guard(execution => delegatedRoleGuard(execution, ctx))
    } catch (error) {
      logWarn(ctx, 'delegated role guard could not be installed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const releaseGuard = (): void => {
    const dispose = disposeGuard
    disposeGuard = undefined
    dispose?.()
  }
  if (projections === undefined || typeof projections.register !== 'function' || tools === undefined) {
    logWarn(ctx, 'supervisor tool is unavailable: sessionProjections or tools is missing')
    return releaseGuard
  }
  let disposed = false
  let projectionError: string | undefined
  let handle: ProjectionHandleLike | undefined
  let disposeTool: (() => void) | undefined
  let registration: unknown
  try {
    registration = projections.register(supervisorProjection())
  } catch (error) {
    logWarn(ctx, 'supervisor tool could not be installed: ' + (error instanceof Error ? error.message : String(error)))
    return releaseGuard
  }
  try {
    disposeTool = tools.register(createSupervisorTool({
      stateOf: (session) => {
        if (projectionError !== undefined) throw new Error('SUPERVISOR_UNAVAILABLE: ' + projectionError)
        try { return handle?.stateOf(session) ?? emptySupervisorState() } catch { return emptySupervisorState() }
      },
      runCommand: async ({ command, workdir, signal, agent }) => {
        const candidates = process.platform === 'win32' ? ['pwsh', 'win_bash', 'bash'] : ['bash', 'pwsh', 'win_bash']
        const shell = candidates.find((name) => {
          try { return tools.get?.(name, agent) !== undefined } catch { return false }
        }) ?? candidates[0]
        const batch = await tools.execute({
          calls: [{
            type: 'tool-call', id: randomUUID(), name: shell,
            arguments: JSON.stringify({ command, ...(workdir === undefined ? {} : { workdir }) }),
          }],
          signal,
          ...(agent === undefined ? {} : { agent }),
        })
        const result = batch.results[0]?.result
        if (result === undefined) return { exitCode: 1, output: 'the shell tool returned no result' }
        const text = contentText(result.content)
        const value = typeof result.value === 'object' && result.value !== null ? result.value as { exitCode?: unknown } : undefined
        const inferred = /(?:^|\r?\n)\[exit code: (\d+)\]\s*$/.exec(text)?.[1]
        const exitCode = typeof value?.exitCode === 'number' ? value.exitCode : inferred === undefined ? (result.isError ? 1 : 0) : Number(inferred)
        return { exitCode, output: text || JSON.stringify(result.value ?? result.error ?? '') }
      },
      resolveArtifactPath: (input) => resolveArtifactPath(ctx, input),
    }))
  } catch (error) {
    logWarn(ctx, 'supervisor tool could not be installed: ' + (error instanceof Error ? error.message : String(error)))
    void Promise.resolve(registration).then((candidate) => {
      if (typeof candidate === 'function') candidate()
      else (candidate as ProjectionHandleLike | undefined)?.dispose?.()
    }).catch(() => undefined)
    return releaseGuard
  }
  const start = async (): Promise<void> => {
    try {
      const candidate = await Promise.resolve(registration) as ProjectionHandleLike | (() => void)
      if (typeof candidate === 'function') {
        // Older projection registrations return a disposer; read through the registry's
        // legacy stateOf path for those hosts.
        const registry = projections as unknown as { stateOf?: (session: unknown, key: string) => unknown }
        handle = { stateOf: (session) => (registry.stateOf?.(session, 'supervisor') as SupervisorState | undefined) ?? emptySupervisorState() }
        const legacy = candidate as unknown as { dispose?: () => Promise<void> }
        legacy.dispose = async () => { candidate() }
      } else {
        handle = candidate
      }
      if (disposed) { await handle.dispose?.(); return }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      projectionError = 'supervisor projection failed to initialize: ' + reason
      // Keep the tool declaration stable to avoid mid-session prefix-cache invalidation;
      // calls surface SUPERVISOR_UNAVAILABLE instead, while the role guard stays released on dispose.
      logWarn(ctx, 'supervisor tool could not be installed: ' + reason)
    }
  }
  void start()
  return () => {
    disposed = true
    releaseGuard()
    const dispose = disposeTool
    disposeTool = undefined
    dispose?.()
    void handle?.dispose?.()
  }
}
