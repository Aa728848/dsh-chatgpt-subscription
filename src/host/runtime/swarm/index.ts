/** Preset-mounted swarm coordinator registration and host-level role/scope guards. */
import { createSwarmBoardTool, SWARM_BOARD_TOOL } from './tool.ts'
import { matchesSwarmWriteScope } from './model.ts'
import { swarmRegistry, type SwarmRegistry } from './registry.ts'
import { strictSwarmLead } from './continuation-guard.ts'

export { installSwarmContinuationGuard } from './continuation-guard.ts'

interface ToolsRegistry {
  register(tool: unknown): unknown
  guard?(guard: (exec: { name?: unknown; agent?: unknown; args?: unknown; arguments?: unknown; input?: unknown }) => { reason: string } | undefined): unknown
}
interface SwarmHost { get(name: string): unknown; logger?: { info?(message: string): void } }

const WRITE_TOOL_NAMES = new Set([
  'write', 'edit', 'apply_patch', 'multi_edit', 'str_replace_editor',
  'create_file', 'delete_file', 'move_file', 'notebook_edit',
])
const SHELL_TOOL_NAMES = new Set([
  'bash', 'pwsh', 'win_bash', 'powershell', 'sh', 'cmd', 'shell', 'terminal', 'execute_command', 'exec',
])
const PATH_ARG_KEYS = ['file_path', 'filePath', 'path', 'target', 'target_path', 'targetPath', 'destination', 'dest', 'new_path', 'newPath', 'old_path', 'oldPath']

const SAFE_REDIRECT_RE = /(?:\d?>&[12]|(?:\d?>>?|&>)\s*(?:\/dev\/null|\$null|nul)\b)/gi
const SHELL_REDIRECT_WRITE_RE = /(?:^|[\s;&|])(?:\d?>>?|&>)\s*(?!&|\$null\b|\/dev\/null\b|nul\b)[^\s|&;]+/i
const SHELL_WRITE_CMD_RE = /(?:^|[;&|]\s*|\$\(\s*)(?:rm|mv|cp|touch|mkdir|rmdir|chmod|chown|ln|truncate|tee|install|patch|del|erase|move|copy|ren|rename|md|rd)\b/i
const SHELL_INPLACE_RE = /(?:^|[;&|]\s*)(?:sed|perl)\b[^\n;&|]*(?:\s-[a-z]*i\b|\s--in-place\b)/i
const SHELL_PS_WRITE_RE = /\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Clear-Content|Rename-Item|Set-Item)\b/i
const SHELL_GIT_WRITE_RE = /\bgit\s+(?:add|commit|checkout|switch|restore|reset|clean|rm|mv|apply|cherry-pick|revert|merge|rebase|stash|tag|push|am)\b/i
const SHELL_SCRIPT_WRITE_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|mkdirSync|renameSync|copyFileSync)\b|\bopen\([^)]*['"][wa+]/i
const PATCH_FILE_LINE_RE = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function commandTextOf(exec: { args?: unknown; arguments?: unknown; input?: unknown }): string {
  const raw = recordOf(exec.args) ?? recordOf(exec.arguments) ?? recordOf(exec.input)
  if (raw === undefined) return ''
  for (const key of ['command', 'cmd', 'script']) {
    const val = raw[key]
    if (typeof val === 'string' && val.trim() !== '') return val.slice(0, 8000)
  }
  return ''
}

/** Best-effort detection of mutating shell commands while leaving read-only inspection and tests alone. */
export function isMutatingShellCommand(command: string): boolean {
  const trimmed = command.slice(0, 8000).trim()
  if (trimmed === '') return false
  const stripped = trimmed.replace(SAFE_REDIRECT_RE, ' ')
  return SHELL_REDIRECT_WRITE_RE.test(stripped)
    || SHELL_WRITE_CMD_RE.test(stripped)
    || SHELL_INPLACE_RE.test(stripped)
    || SHELL_PS_WRITE_RE.test(stripped)
    || SHELL_GIT_WRITE_RE.test(stripped)
    || SHELL_SCRIPT_WRITE_RE.test(stripped)
}

function extractWritePaths(name: string, exec: { args?: unknown; arguments?: unknown; input?: unknown }): string[] {
  const raw = recordOf(exec.args) ?? recordOf(exec.arguments) ?? recordOf(exec.input)
  if (raw === undefined) return []
  const paths: string[] = []
  for (const key of PATH_ARG_KEYS) {
    const val = raw[key]
    if (typeof val === 'string' && val.trim() !== '') paths.push(val.trim())
  }
  if (name === 'apply_patch') {
    const patchBody = typeof raw.patch === 'string' ? raw.patch : typeof raw.input === 'string' ? raw.input : ''
    if (patchBody !== '') {
      const sample = patchBody.slice(0, 32_000)
      PATCH_FILE_LINE_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = PATCH_FILE_LINE_RE.exec(sample)) !== null) {
        const target = match[1]?.trim()
        if (target !== undefined && target !== '') paths.push(target)
      }
    }
  }
  return paths
}

/** Enforce coordinator/worker separation across preset scopes, including the direct leaf preset. */
export function createSwarmReadOnlyGuard(
  registry: SwarmRegistry,
): (exec: { name?: unknown; agent?: unknown; args?: unknown; arguments?: unknown; input?: unknown }) => { reason: string } | undefined {
  return (exec) => {
    try {
      const agent = recordOf(exec.agent)
      const session = recordOf(agent?.session)
      const sessionId = typeof session?.id === 'string' ? session.id : typeof agent?.id === 'string' ? agent.id : ''
      if (sessionId === '') return undefined
      const name = typeof exec.name === 'string' ? exec.name : ''
      const workerAction = WRITE_TOOL_NAMES.has(name) || ['subagent', 'subagent_fork', 'spawn_teammate'].includes(name)
        || (SHELL_TOOL_NAMES.has(name) && isMutatingShellCommand(commandTextOf(exec)))
      if (registry.workerRoles?.has(sessionId) && ['subagent', 'subagent_fork', 'spawn_teammate'].includes(name)) {
        return { reason: 'Managed worker. Next: only an implementation member (builder or uiux) with remaining depth may delegate, via tools.swarm_board.' }
      }
      if (workerAction && !registry.workerRoles?.has(sessionId) && strictSwarmLead(agent, registry)) {
        return { reason: 'Strict swarm: the lead only coordinates and checks results. Next: use tools.swarm_board via code_run; assign writes to a scoped builder or uiux.' }
      }
      if (registry.controllers.has(sessionId) && (workerAction || name === 'enter_plan_mode')) {
        return { reason: 'A managed swarm owns this phase. Next: end your turn; wait for its settlement before writing or launching ordinary children.' }
      }
      const rec = registry.workerRoles?.get(sessionId)
      if (rec === undefined) return undefined
      if (rec.role !== 'builder' && rec.role !== 'uiux') {
        if (rec.enforceReadOnly === false) return undefined
        if (WRITE_TOOL_NAMES.has(name)) {
          return { reason: `Swarm ${rec.role} task ${rec.taskId} is read-only by policy: tool "${name}" is blocked. Return your findings in your final message instead.` }
        }
        if (SHELL_TOOL_NAMES.has(name) && isMutatingShellCommand(commandTextOf(exec))) {
          return { reason: `Swarm ${rec.role} task ${rec.taskId} is read-only by policy: mutating shell command via "${name}" is blocked. Run read-only checks only and return findings in your final message.` }
        }
        return undefined
      }
      if ((rec.role === 'builder' || rec.role === 'uiux') && WRITE_TOOL_NAMES.has(name)) {
        const scopes = rec.ancestorScopes ?? []
        const local = rec.enforceReadOnly !== false && rec.writeScope?.length ? [rec.writeScope] : []
        const targets = extractWritePaths(name, exec)
        for (const scope of [...scopes, ...local]) {
          const outside = targets.find(target => !matchesSwarmWriteScope(target, scope, rec.cwd))
          if (outside !== undefined) {
            return { reason: `Swarm ${rec.role} task ${rec.taskId} writeScope blocks "${outside}" via "${name}". Allowed writeScope: ${scope.join(', ')}.` }
          }
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }
}

/** Install on the host/root context so independently mounted `direct` leaf sessions inherit the gate too. */
export function installSwarmReadOnlyGuard(host: unknown, registry: SwarmRegistry = swarmRegistry()): () => void {
  let tools: Pick<ToolsRegistry, 'guard'> | undefined
  try {
    tools = (host as { tools?: Pick<ToolsRegistry, 'guard'> } | undefined)?.tools
  } catch {
    return () => undefined
  }
  if (tools === undefined || typeof tools.guard !== 'function') return () => undefined
  let dispose: unknown
  try {
    dispose = tools.guard(createSwarmReadOnlyGuard(registry))
  } catch {
    return () => undefined
  }
  registry.rootGuardCount = (registry.rootGuardCount ?? 0) + 1
  let released = false
  return () => {
    if (!released) {
      released = true
      registry.rootGuardCount = Math.max(0, (registry.rootGuardCount ?? 1) - 1)
    }
    if (typeof dispose === 'function') (dispose as () => void)()
  }
}

export function installSwarmBoard(host: SwarmHost): () => void {
  let tools: ToolsRegistry | undefined
  try { tools = host.get('tools') as ToolsRegistry | undefined } catch { tools = undefined }
  if (tools === undefined || typeof tools.register !== 'function') return () => undefined
  const registry = swarmRegistry()
  const dispose = tools.register(createSwarmBoardTool({ host, registry }))
  // Avoid double-registering the same guard when the plugin root already installed it.
  let disposeGuard: unknown
  if ((registry.rootGuardCount ?? 0) === 0 && typeof tools.guard === 'function') {
    try { disposeGuard = tools.guard(createSwarmReadOnlyGuard(registry)) } catch { disposeGuard = undefined }
  }
  host.logger?.info?.(`[dsh-chatgpt-subscription] ${SWARM_BOARD_TOOL} mounted by the dispatch preset`)
  return () => {
    if (typeof disposeGuard === 'function') (disposeGuard as () => void)()
    if (typeof dispose === 'function') (dispose as () => void)()
  }
}
