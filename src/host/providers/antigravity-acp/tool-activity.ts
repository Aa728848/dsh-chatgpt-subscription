import type { AntigravityAcpToolActivityDto } from '../../../shared/antigravity-acp-contracts.ts'
import { GATEWAY_TOOL_NAME } from './mcp-bridge.ts'

interface Report {
  bridge: boolean
  native: boolean
  read: boolean
  denied: boolean
}

/** One ACP prompt can span several DSH tool rounds. Never retain arguments or wait for completion. */
export class ToolActivity {
  private readonly reports = new Map<string, Report>()
  private truncated = false
  private readonly autoMode: AntigravityAcpToolActivityDto['autoMode']
  bridge = 0

  constructor(autoMode: AntigravityAcpToolActivityDto['autoMode']) {
    this.autoMode = autoMode
  }

  observe(call: Record<string, unknown> | undefined, bridged: boolean, denied = false): void {
    const id = call?.toolCallId
    if (!call || typeof id !== 'string' || !id || id.length > 256) {
      this.truncated = true
      return
    }
    let report = this.reports.get(id)
    if (!report) {
      if (this.reports.size >= 512) {
        this.truncated = true
        return
      }
      report = { bridge: false, native: false, read: false, denied: false }
      this.reports.set(id, report)
    }
    // The first notification may be nameless. Later evidence is for display only, never authorization.
    report.bridge ||= bridged
    report.read ||= call.kind === 'read'
    report.denied ||= denied
    const name = call.name
    report.native ||= typeof name === 'string' && !!name && name !== 'call_mcp_tool'
      && name !== GATEWAY_TOOL_NAME && !name.startsWith('mcp_')
  }

  snapshot(): AntigravityAcpToolActivityDto {
    const result: AntigravityAcpToolActivityDto = { bridge: this.bridge, native: 0, unknown: 0, reads: 0, denied: 0 }
    if (this.autoMode) result.autoMode = this.autoMode
    if (this.truncated) result.truncated = true
    for (const r of this.reports.values()) {
      // Only actual MCP handoffs count as DSH calls. Do not double-count their ACP notifications.
      if (r.bridge && !r.native && !r.denied) continue
      if (r.native && !r.bridge) result.native++
      else result.unknown++
      if (r.read) result.reads++
      if (r.denied) result.denied++
    }
    return result
  }
}
