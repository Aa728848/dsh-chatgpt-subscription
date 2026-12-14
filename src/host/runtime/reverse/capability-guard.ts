import type { ReversePermission } from './tool-contract.ts'

export type ReverseMcpCapability = ReversePermission | 'unknown'

const READ_ONLY_OPERATIONS: ReadonlySet<string> = new Set([
  'decompile', 'decompile_function', 'disassemble', 'disassemble_function', 'analyze_function',
  'list_functions', 'search_functions', 'get_function_info', 'get_function_type', 'get_function_callers', 'get_function_callees',
  'list_strings', 'search_strings', 'list_imports', 'search_imports', 'list_exports', 'search_exports',
  'get_xrefs_to', 'get_xrefs_from', 'xrefs', 'get_disassembly', 'get_hlil', 'get_mlil', 'get_llil',
  'get_basic_blocks', 'list_sections', 'list_segments', 'list_methods', 'list_classes', 'list_binaries',
  'get_binary_status', 'binary_overview', 'binary_session', 'read_bytes', 'get_bytes', 'get_schema',
  'capabilities', 'providers', 'doctor', 'list_databases', 'list_targets', 'wait_for_analysis',
  'inspect_artifact', 'inspect_managed_artifact', 'inspect_go_binary', 'inspect_rust_binary',
])

const SENSITIVE_RULES: readonly { readonly permission: ReversePermission, readonly pattern: RegExp }[] = [
  { permission: 'target-patch', pattern: /(?:^|_)(?:patch|assemble|write_bytes|rebuild|repackage)(?:_|$)/ },
  { permission: 'debugger-write', pattern: /breakpoint|write_memory|set_register|execute_command|debugger|attach|detach|step_(?:into|over|out)|resume|pause|continue/ },
  { permission: 'analysis-database-write', pattern: /rename|set_comment|set_type|set_function_type|bookmark|create_function|define_data|save_database|close_database|open_database|open_binary|import_binary|apply_type/ },
  { permission: 'network-egress', pattern: /upload|download|fetch_url|http_request|virustotal|send_request|connect_remote/ },
  { permission: 'target-execute', pattern: /(?:^|_)(?:run|execute|spawn|launch|emulate|start_target|load_binary)(?:_|$)/ },
]

/** Classify a bounded MCP tool name; arbitrary scripting and unknown verbs fail closed. */
export function reverseMcpCapability(name: string): ReverseMcpCapability | undefined {
  if (!name.startsWith('mcp__')) return undefined
  if (name.length > 512) return 'unknown'
  const operation = name.split('__').at(-1)?.toLowerCase() ?? ''
  if (operation.length === 0 || /script|eval|pyghidra|idapython|shell|command/.test(operation)) return 'unknown'
  for (const rule of SENSITIVE_RULES) if (rule.pattern.test(operation)) return rule.permission
  for (const safe of READ_ONLY_OPERATIONS) {
    if (operation === safe || operation.endsWith(`_${safe}`)) return undefined
  }
  return 'unknown'
}
