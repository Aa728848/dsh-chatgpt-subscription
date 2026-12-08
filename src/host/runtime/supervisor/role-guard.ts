
import { isDelegatedCaller } from '../guards/dispatch-execution-guard.ts'

const ROOT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'supervisor',
  'ask_user_question',
  'present',
  'ralph',
  'workflow',
  'plugin_manager',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
])

interface ToolExecutionLike {
  readonly name?: unknown
  readonly agent?: unknown
}

export function isDelegatedExploreAgent(agent: unknown, ctx?: unknown): boolean {
  return isDelegatedCaller(agent, ctx)
}

/**
 * Deny root-only tools for an explore child while leaving root sessions untouched.
 * Reuses the three-tier caller check (`origin`, `subagents.rootOf`, `agents.roots`)
 * across supported harness generations; `send_message` stays open for reports.
 */
export function delegatedRoleGuard(execution: ToolExecutionLike, ctx?: unknown): string | undefined {
  if (!isDelegatedExploreAgent(execution.agent, ctx)) return undefined
  const name = typeof execution.name === 'string' ? execution.name : ''
  if (!ROOT_ONLY_TOOLS.has(name) && !name.startsWith('subagent')) return undefined
  return `explore delegated child cannot use ${name}; finish the assigned leaf role and report through send_message`
}
