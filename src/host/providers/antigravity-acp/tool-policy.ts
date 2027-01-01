import { asRecord } from '../../common/json-utils.ts'
import type { McpBridge } from './mcp-bridge.ts'

/** Verify the server identity and the tool actually advertised on this bridge. */
export function isBridgeToolCall(record: Record<string, unknown> | undefined, bridge: McpBridge): boolean {
  const owner = bridge.registeredName
  if (!owner || !record || !bridge.hasTools) return false
  const alias = owner.replace('-', '_')
  const name = record.name === undefined ? '' : record.name
  if (typeof name !== 'string') return false
  const prefix = [owner, alias].map(id => 'mcp_' + id + '_').find(p => name.startsWith(p))
  if (!prefix && name !== '' && name !== 'call_mcp_tool') return false
  let identified = !!prefix
  let tool = prefix ? name.slice(prefix.length) : undefined
  for (const fields of [asRecord(record.rawInput), asRecord(record._meta)]) {
    if (!fields) continue
    for (const key of ['ServerName', 'serverName', 'server_name', 'mcpServerName', 'mcp_server_name']) {
      if (fields[key] === undefined) continue
      if (fields[key] !== owner && fields[key] !== alias) return false
      identified = true
    }
    for (const key of ['ToolName', 'toolName', 'tool_name']) {
      const value = fields[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || (tool !== undefined && tool !== value)) return false
      tool = value
    }
  }
  const title = typeof record.title === 'string' && record.title.length < 256 ? record.title : ''
  // ACP MCP titles use "<server>: <tool>". Once any field identifies this bridge (or the title names it),
  // a title naming a different server or tool is a conflict, not free prose to ignore.
  const match = /^([^\s:]{1,80}):\s+(\S+)$/.exec(title)
  if (match && (identified || match[1] === owner || match[1] === alias)) {
    if (match[1] !== owner && match[1] !== alias) return false
    if (tool !== undefined && tool !== match[2]) return false
    identified = true
    tool = match[2]
  }
  return identified && tool !== undefined && bridge.accepts(tool)
}

export function permissionOption(params: Record<string, unknown>, allow: boolean): string | undefined {
  const options = readPermissionOptions(params)
  // An unattended decision is never a standing grant for future turns.
  return options.find(option => option.kind === (allow ? 'allow_once' : 'reject_once'))?.optionId
}

function readPermissionOptions(params: Record<string, unknown>): Array<{ optionId: string; kind: string }> {
  const raw = params.options
  if (!Array.isArray(raw)) return []
  const options: Array<{ optionId: string; kind: string }> = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.optionId !== 'string') continue
    options.push({ optionId: record.optionId, kind: typeof record.kind === 'string' ? record.kind : '' })
  }
  return options
}
