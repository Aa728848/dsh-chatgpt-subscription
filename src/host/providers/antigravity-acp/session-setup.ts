import { acpFeatures, type AcpFeatures } from './acp-client.ts'
import { acpError } from './errors.ts'
import type { AcpPrompt } from './history.ts'
import type { McpBridge } from './mcp-bridge.ts'
import type { SessionScope } from './session-identity.ts'

const MAX_SYSTEM_BYTES = 128 * 1024

export interface SessionSetup {
  params: Record<string, unknown>
  features: AcpFeatures
  systemInSession: boolean
}

/** Standard append has precedence. A restored vendor gateway already has its catalogue. */
export async function sessionSetup(
  init: unknown, scope: SessionScope, bridge: McpBridge, restoredGateway?: boolean,
): Promise<SessionSetup> {
  const features = acpFeatures(init)
  if (bridge.hasTools && !features.http) {
    throw acpError('ACP_PROTOCOL_UNSUPPORTED', 'HTTP MCP is required for DSH tools.')
  }
  const params: Record<string, unknown> = { cwd: scope.cwd, mcpServers: bridge.hasTools ? [await bridge.start()] : [] }
  const standard = features.system === 'standard'
  const instructions = standard && Buffer.byteLength(scope.system) <= MAX_SYSTEM_BYTES ? scope.system : ''
  const budget = MAX_SYSTEM_BYTES - Buffer.byteLength(instructions)
  const catalogue = bridge.selectGateway(features.system !== undefined, restoredGateway, budget)
  if (standard) {
    const text = [instructions, catalogue].filter(Boolean).join('\n\n')
    if (text) params.systemPrompt = { mode: 'append', content: [{ type: 'text', text }] }
  } else if (catalogue && restoredGateway === undefined) {
    params._meta = { antigravity: { systemPrompt: { append: catalogue } } }
  }
  return { params, features, systemInSession: instructions.length > 0 }
}

export function checkImages(prompt: AcpPrompt, features: AcpFeatures): void {
  if (!features.image && prompt.blocks.some(block => block.type === 'image')) {
    throw acpError('ACP_PROTOCOL_UNSUPPORTED', 'This Antigravity connection does not accept image prompts. Update the Antigravity CLI/agent, switch to another model line, or remove the image attachment(s) and retry.')
  }
}
