import { expect, it, vi } from 'vitest'
import { McpBridge } from '../../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { isBridgeToolCall } from '../../../src/host/providers/antigravity-acp/tool-policy.ts'

const tool = { name: 'read_file', description: 'Read a file.', parameters: { type: 'object' } }

it('requires an unambiguous live server identity and a published tool', async () => {
  const a = new McpBridge([tool])
  const b = new McpBridge([tool])
  try {
    const { name } = await a.start()
    const other = (await b.start()).name
    expect(other).not.toBe(name)
    const rawInput = { serverName: name, toolName: tool.name }
    expect(isBridgeToolCall({ rawInput }, a)).toBe(true)
    expect(isBridgeToolCall({ rawInput }, b)).toBe(false)
    expect(isBridgeToolCall({ rawInput, _meta: { serverName: other } }, a)).toBe(false)
    expect(isBridgeToolCall({ rawInput: { serverName: name } }, a)).toBe(false)
    expect(isBridgeToolCall({ rawInput, name: 'run_command' }, a)).toBe(false)
    expect(isBridgeToolCall({ title: name + ': hidden' }, a)).toBe(false)
    expect(isBridgeToolCall({ name: 'mcp_' + name + '_read_file', title: 'other-server: read_file' }, a)).toBe(false)
    expect(isBridgeToolCall({ name: 'mcp_' + name + '_read_file', title: name + ': write_file' }, a)).toBe(false)
    expect(isBridgeToolCall({ name: 'call_mcp_tool', rawInput, title: 'other-server: read_file' }, a)).toBe(false)
    expect(isBridgeToolCall({ name: 'mcp_' + name + '_read_file', title: name + ': read_file' }, a)).toBe(true)
    await a.close()
    expect(isBridgeToolCall({ rawInput }, a)).toBe(false)
  } finally {
    await Promise.all([a.close(), b.close()])
  }
})

it('allows a synchronous response and removes an abandoned HTTP request', async () => {
  const bridge = new McpBridge([tool])
  try {
    const desc = await bridge.start()
    const invoke = (id: number, signal?: AbortSignal) => fetch(desc.url, {
      method: 'POST', signal, headers: { Authorization: desc.headers[0]!.value },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool.name, arguments: {} } }),
    })
    bridge.activate(() => {
      const call = bridge.takeParked()[0]!
      bridge.settle(call.callId, { text: 'delivered', isError: false })
    })
    expect(await (await invoke(1)).text()).toContain('delivered')
    const controller = new AbortController()
    bridge.activate(() => controller.abort())
    await expect(invoke(2, controller.signal)).rejects.toThrow()
    await vi.waitFor(() => expect(bridge.pendingCount).toBe(0))
  } finally { await bridge.close() }
})

it('deduplicates repeated MCP request IDs so a transport retry never re-runs the tool', async () => {
  const bridge = new McpBridge([tool])
  let executions = 0
  try {
    const desc = await bridge.start()
    bridge.activate(() => {
      for (const call of bridge.takeParked()) {
        executions += 1
        bridge.settle(call.callId, { text: 'once-' + executions, isError: false })
      }
    })
    const post = () => fetch(desc.url, {
      method: 'POST',
      headers: { Authorization: desc.headers[0]!.value },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: tool.name, arguments: {} } }),
    })
    const [a, b] = await Promise.all([post(), post()])
    const [ra, rb] = await Promise.all([a.text(), b.text()])
    expect(ra).toContain('once-1')
    expect(rb).toContain('once-1')
    expect(executions).toBe(1)
    // A later repeat of the same RPC id after completion still returns the prior outcome, not a new run.
    const c = await (await post()).text()
    expect(c).toContain('once-1')
    expect(executions).toBe(1)
  } finally {
    await bridge.close()
  }
})
