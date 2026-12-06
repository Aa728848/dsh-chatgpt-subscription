
const ROOT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'supervisor',
  'ask_user_question',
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

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function isDelegatedExploreAgent(agent: unknown): boolean {
  const session = recordOf(recordOf(agent)?.session)
  return recordOf(session?.header)?.origin === 'subagent'
}

/**
 * Deny root-only tools for an explore child while leaving root sessions untouched.
 * Runs at the tool execution layer, so program-only sub-calls are covered too;
 * `send_message` remains available for the child's report.
 */
export function delegatedRoleGuard(execution: ToolExecutionLike): string | undefined {
  if (!isDelegatedExploreAgent(execution.agent)) return undefined
  const name = typeof execution.name === 'string' ? execution.name : ''
  if (!ROOT_ONLY_TOOLS.has(name) && !name.startsWith('subagent')) return undefined
  return `explore delegated child cannot use ${name}; finish the assigned leaf role and report through send_message`
}
