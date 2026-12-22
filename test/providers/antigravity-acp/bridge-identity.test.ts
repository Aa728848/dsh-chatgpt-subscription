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
    const invoke = (signal?: AbortSignal) => fetch(desc.url, {
      method: 'POST', signal, headers: { Authorization: desc.headers[0]!.value },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: {} } }),
    })
    bridge.activate(() => {
      const call = bridge.takeParked()[0]!
      bridge.settle(call.callId, { text: 'delivered', isError: false })
    })
    expect(await (await invoke()).text()).toContain('delivered')
    const controller = new AbortController()
    bridge.activate(() => controller.abort())
    await expect(invoke(controller.signal)).rejects.toThrow()
    await vi.waitFor(() => expect(bridge.pendingCount).toBe(0))
  } finally { await bridge.close() }
})
