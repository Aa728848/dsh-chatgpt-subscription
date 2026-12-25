import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { extractSystemText, leadingSystemEndIndex, type GenerateOptions } from '../../common/llm-compat.ts'
import type { AcpLaunch } from './adapter.ts'
import { fingerprintTools } from './history.ts'

export interface SessionScope {
  id: string
  cwd: string
  launch: AcpLaunch
  generation: number
  connection: string
  proxyKey: string
  turnIdentity: string
  identity: string
  /** Digest of the conversation environment independent of the DSH session id; lets a fork prove compatibility. */
  profile: string
  tools: string
  system: string
  reusable: boolean
  auxiliary: boolean
  toolMode: 'bridge' | 'cooperative' | 'auto'
}

/** Older hosts have only the original session header, before the directory service. */
export function sessionDirectory(ctx: Context, id?: string): string {
  if (!id) return process.cwd()
  let original: string | undefined
  try {
    const sessions = ctx.get('sessions') as { get?(key: string): { header?: { cwd?: string } } | undefined } | undefined
    const session = sessions?.get?.(id)
    if (!session) return process.cwd()
    original = session.header?.cwd
    const directory = ctx.get('workingDirectory') as { get?(session: unknown): string } | undefined
    return directory?.get?.(session) ?? original ?? process.cwd()
  } catch {
    return original ?? process.cwd()
  }
}

function digest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function sessionScope(
  options: GenerateOptions, id: string, directory: string, launch: AcpLaunch, generation: number, reusable: boolean,
  toolMode: SessionScope['toolMode'],
): SessionScope {
  const cwd = resolve(directory)
  const tools = fingerprintTools(options.tools)
  const leading = options.messages.slice(0, leadingSystemEndIndex(options.messages))
  const system = [options.system, ...leading.map(m => extractSystemText(m.content))]
    .filter(Boolean).join('\n\n')
  // Preserve existing strict-session keys; never restore a different tool policy or Auto session.
  const turnIdentity = digest([id, cwd, launch.command, launch.args, launch.version, tools, system])
  const identity = toolMode === 'bridge' ? turnIdentity : digest([turnIdentity, toolMode])
  // An anonymous generation owns a unique session. Metadata-only calls on the same DSH
  // session can share an initialized process, but never a conversation or a tool bridge.
  const owner = reusable ? id : options.sessionId || id
  const proxyKey = digest([launch.proxyEnv])
  // Unlike identity and connection, profile omits the owner id so a fork whose environment
  // matches can adopt the native conversation instead of replaying a truncated history.
  const profile = digest([cwd, launch.command, launch.args, launch.version, tools, system, toolMode, proxyKey])
  const connection = digest([owner, cwd, launch.command, launch.args, launch.version, generation, tools, system, toolMode, proxyKey])
  const auxiliary = options.purpose !== undefined && options.purpose !== 'assistant'
  return { id, cwd, launch, generation, tools, system, reusable, auxiliary, connection, proxyKey, turnIdentity, identity, profile, toolMode }
}
