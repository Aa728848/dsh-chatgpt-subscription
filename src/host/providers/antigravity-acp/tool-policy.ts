import { asRecord } from '../../common/json-utils.ts'
import { BRIDGE_SERVER_NAME, type McpBridge } from './mcp-bridge.ts'

/** Verify the server identity and the tool actually advertised on this bridge. */
export function isBridgeToolCall(record: Record<string, unknown> | undefined, bridge: McpBridge): boolean {
  if (!record || !bridge.hasTools) return false
  const name = typeof record.name === 'string' ? record.name : ''
  const prefix = `mcp_${BRIDGE_SERVER_NAME}_`
  if (name.startsWith(prefix)) return bridge.accepts(name.slice(prefix.length))
  if (name !== '' && name !== 'call_mcp_tool') return false
  for (const fields of [asRecord(record.rawInput), asRecord(record._meta)]) {
    const server = fields?.ServerName ?? fields?.serverName ?? fields?.server_name ?? fields?.mcpServerName ?? fields?.mcp_server_name
    if (server === undefined) continue
    if (server !== BRIDGE_SERVER_NAME && server !== 'dsh_bridge') return false
    const tool = fields?.ToolName ?? fields?.toolName ?? fields?.tool_name
    return tool === undefined || (typeof tool === 'string' && bridge.accepts(tool))
  }
  // Some CLI versions emit the fully qualified title instead of name and rawInput.
  const title = typeof record.title === 'string' && record.title.length < 256 ? record.title : ''
  const tool = /^dsh[-_]bridge:\s*(\S+)$/.exec(title)?.[1]
  return tool !== undefined && bridge.accepts(tool)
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
