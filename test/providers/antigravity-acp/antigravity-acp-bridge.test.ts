/**
 * The MCP bridge: the trust boundary between an ACP agent and this harness.
 *
 * Each test talks to the real HTTP server the bridge starts, because the
 * properties that matter here are transport-level: which requests are admitted,
 * what a refusal looks like, and whether a parked call really stays open until
 * the harness answers it.
 */
import { describe, expect, it } from 'vitest'
import { McpBridge } from '../../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { ReceiptHistory, ToolReceipts } from '../../../src/host/providers/antigravity-acp/receipts.ts'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

const TOOLS: ToolSchema[] = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'weird name with spaces', description: 'Needs renaming', parameters: { type: 'object', properties: {} } },
]

/** One MCP JSON-RPC round trip against a descriptor. */
async function rpc(
  url: string,
  authorization: string,
  body: unknown,
  init: RpcInit = {},
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: init.method ?? 'POST',
    headers: { 'content-type': 'application/json', authorization, ...(init.headers ?? {}) },
    ...(init.method === 'GET' ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, json: text === '' ? null : JSON.parse(text) }
}

interface RpcInit {
  method?: string
  headers?: Record<string, string>
}

describe('McpBridge', () => {
  it('advertises readable aliases for names that agy cannot carry', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const listed = await rpc(descriptor.url, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const tools = (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      expect(tools[0]!.name).toBe('read_file')
      expect(tools[1]!.name).toBe('weird_name_with_spaces')
      expect(tools[1]!.description).toContain('DSH tool name: weird name with spaces')
    } finally {
      await bridge.close()
    }
  })

  it('keeps aliased tools legal after agy prefixes them and routes calls to the DSH name', async () => {
    const semantic = 'mcp__plugin_drawio_drawio__create_semantic_diagram'
    const tools: ToolSchema[] = [
      'create_diagram',
      'create_semantic_diagram',
      'get_drawio_reference',
      'search_shapes',
    ].map((name) => ({
      name: `mcp__plugin_drawio_drawio__${name}`,
      description: `Draw.io ${name}`,
      parameters: { type: 'object', properties: {} },
    }))
    const bridge = new McpBridge(tools)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const listed = await rpc(descriptor.url, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const advertised = (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      expect(advertised).toHaveLength(4)
      for (const tool of advertised) {
        expect(tool.name.length).toBeLessThanOrEqual(40)
        expect(`mcp_dsh-bridge_0088205d_${tool.name}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      }
      const alias = advertised.find((tool) => tool.description.endsWith(`DSH tool name: ${semantic}`))!.name
      expect(alias).toBe('drawio__create_semantic_diagram')
      const call = rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: alias, arguments: {} },
      })
      await bridge.waitForWork()
      const parked = bridge.takeParked()
      expect(parked[0]!.name).toBe(semantic)
      bridge.settle(parked[0]!.callId, { text: 'ok', isError: false })
      await call
    } finally {
      await bridge.close()
    }
  })

  it('reserves legal names and resolves aliases independently of registration order', async () => {
    const names = [
      'drawio__create_semantic_diagram',
      'mcp__plugin_drawio_drawio__create_semantic_diagram',
      'mcp__plugin_drawio_drawio__create semantic diagram',
    ]
    const list = async (orderedNames: string[]) => {
      const bridge = new McpBridge(orderedNames.map((name) => ({ name, description: name, parameters: { type: 'object' } })))
      const descriptor = await bridge.start()
      try {
        const listed = await rpc(descriptor.url, descriptor.headers[0]!.value, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        return (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      } finally {
        await bridge.close()
      }
    }
    const forward = await list(names)
    const reverse = await list([...names].reverse())
    expect(forward[0]!.name).toBe(names[0])
    const mapping = (tools: { name: string; description: string }[]) => Object.fromEntries(
      tools.map((tool) => [tool.description.replace(/^[\s\S]*DSH tool name: /, ''), tool.name]),
    )
    expect(mapping(forward)).toEqual(mapping(reverse))
    expect(new Set(forward.map((tool) => tool.name)).size).toBe(3)
  })

  it('refuses a request without the bearer token', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const denied = await rpc(descriptor.url, 'Bearer wrong', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      expect(denied.status).toBe(403)
    } finally {
      await bridge.close()
    }
  })

  it('exposes only dsh_call and keeps every original description and schema in the system prompt', async () => {
    const schema = { type: 'object', properties: { path: { type: 'string', minLength: 1 } }, required: ['path'] }
    const tools: ToolSchema[] = [
      { name: 'read_file', description: 'Read the complete file without truncation.', parameters: schema },
      { name: 'mcp__plugin_drawio_drawio__create_semantic_diagram', description: 'Draw the exact diagram.', parameters: { type: 'object', properties: { xml: { type: 'string' } } } },
    ]
    const bridge = new McpBridge(tools)
    const meta = bridge.configureSystemPrompt(true)
    const append = (meta as { _meta: { antigravity: { systemPrompt: { append: string } } } })._meta.antigravity.systemPrompt.append
    expect(append).toContain('Read the complete file without truncation.')
    expect(append).toContain(JSON.stringify(schema, null, 2))
    expect(append).toContain('mcp__plugin_drawio_drawio__create_semantic_diagram')
    expect(append).toContain('Draw the exact diagram.')
    const descriptor = await bridge.start()
    try {
      const listed = await rpc(descriptor.url, descriptor.headers[0]!.value, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const advertised = (listed.json as { result: { tools: { name: string; inputSchema: unknown }[] } }).result.tools
      expect(advertised).toHaveLength(1)
      expect(advertised[0]!.name).toBe('dsh_call')
      expect(advertised[0]!.inputSchema).toMatchObject({ required: ['tool', 'arguments'] })
    } finally {
      await bridge.close()
    }
  })

  it('answers gateway errors immediately and still routes the next valid call to the original tool', async () => {
    const bridge = new McpBridge(TOOLS)
    bridge.configureSystemPrompt(true)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const unknown = await rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'dsh_call', arguments: { tool: 'read_fiel', arguments: {} } },
      })
      expect(JSON.stringify(unknown.json)).toContain('read_file')
      expect(unknown.json).toMatchObject({ result: { isError: true } })
      expect(bridge.takeParked()).toHaveLength(0)
      const invalid = await rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'dsh_call', arguments: { tool: 'read_file', arguments: 'not-an-object' } },
      })
      expect(invalid.json).toMatchObject({ result: { isError: true } })
      expect(bridge.takeParked()).toHaveLength(0)
      const call = rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'dsh_call', arguments: { tool: 'read_file', arguments: { path: '/tmp/x' } } },
      })
      await bridge.waitForWork()
      const parked = bridge.takeParked()
      expect(parked).toHaveLength(1)
      expect(parked[0]).toMatchObject({ name: 'read_file', argumentsText: '{"path":"/tmp/x"}' })
      bridge.settle(parked[0]!.callId, { text: 'ok', isError: false })
      expect(await call).toMatchObject({ json: { result: { content: [{ type: 'text', text: 'ok' }] } } })
    } finally {
      await bridge.close()
    }
  })

  it('keeps a catalogue larger than the agy customization budget intact', () => {
    const tools: ToolSchema[] = Array.from({ length: 70 }, (_, index) => ({
      name: `large_tool_${index}`,
      description: `tool-${index}:` + 'x'.repeat(1500),
      parameters: { type: 'object', properties: { value: { type: 'string', description: `parameter-${index}` } } },
    }))
    const bridge = new McpBridge(tools)
    const meta = bridge.configureSystemPrompt(true)
    const append = (meta as { _meta: { antigravity: { systemPrompt: { append: string } } } })._meta.antigravity.systemPrompt.append
    expect(append.length).toBeGreaterThan(100_000)
    for (const tool of tools) {
      expect(append).toContain(`Tool: ${tool.name}\nDescription: ${tool.description}`)
      expect(append).toContain(`parameter-${tools.indexOf(tool)}`)
    }
  })

  it('refuses to restore a gateway without its extension and keeps legacy sessions on direct tools', async () => {
    const restored = new McpBridge(TOOLS)
    expect(() => restored.configureSystemPrompt(false, true)).toThrow('systemPrompt.append')
    const legacy = new McpBridge(TOOLS)
    expect(legacy.configureSystemPrompt(true, false)).toBeUndefined()
    expect(legacy.usesGateway).toBe(false)
  })

  it('refuses a browser origin even with the right token', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const denied = await rpc(
        descriptor.url,
        token,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { headers: { origin: 'https://evil.example' } },
      )
      expect(denied.status).toBe(403)
    } finally {
      await bridge.close()
    }
  })

  it('parks a tool call until the harness answers it, then returns the real result', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const call = rpc(descriptor.url, token, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: '/tmp/x' } },
      })
      await bridge.waitForWork()
      const parked = bridge.takeParked()
      expect(parked).toHaveLength(1)
      expect(parked[0]!.name).toBe('read_file')
      expect(parked[0]!.argumentsText).toBe('{"path":"/tmp/x"}')
      expect(bridge.settle(parked[0]!.callId, { text: 'file bytes', isError: false })).toBe(true)
      const answered = await call
      expect(answered.json).toMatchObject({ result: { content: [{ type: 'text', text: 'file bytes' }] } })
    } finally {
      await bridge.close()
    }
  })

  it('returns an image result as MCP image content, not as an empty text block', async () => {
    // read_image answers with pixels and no prose. Keeping only the text half of
    // that result told the agent the call returned nothing, which users reported
    // as the model being unable to read images at all.
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const call = rpc(descriptor.url, token, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'read_file', arguments: {} },
      })
      await bridge.waitForWork()
      const parked = bridge.takeParked()
      bridge.settle(parked[0]!.callId, {
        text: '',
        images: [{ mediaType: 'image/png', data: 'AAAA' }],
        isError: false,
      })
      const answered = await call
      const content = (answered.json as { result: { content: Record<string, unknown>[] } }).result.content
      expect(content).toHaveLength(2)
      // Never an empty content list: that is what an agent reports as "nothing".
      expect(content[0]).toMatchObject({ type: 'text' })
      expect(content[0]!.text).not.toBe('')
      expect(content[1]).toMatchObject({ type: 'image', data: 'AAAA', mimeType: 'image/png' })
    } finally {
      await bridge.close()
    }
  })

  it('answers a denial as isError rather than as an empty success', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const call = rpc(descriptor.url, token, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'read_file', arguments: {} },
      })
      await bridge.waitForWork()
      const parked = bridge.takeParked()
      bridge.settle(parked[0]!.callId, { text: 'The user denied this action.', isError: true })
      const answered = await call
      expect(answered.json).toMatchObject({ result: { isError: true } })
    } finally {
      await bridge.close()
    }
  })

  it('answers an unknown tool with an MCP error result, not a thrown request', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const answered = await rpc(descriptor.url, token, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'not_a_tool', arguments: {} },
      })
      expect(answered.json).toMatchObject({ result: { isError: true } })
    } finally {
      await bridge.close()
    }
  })

  it('keeps gateway receipt descriptions, blocked errors, and dsh_call polling consistent without exposing bare dsh_wait_result', async () => {
    const history = new ReceiptHistory()
    const bridge = new McpBridge(TOOLS)
    bridge.receipts = new ToolReceipts('scope-gw', history)
    const meta = bridge.configureSystemPrompt(true)
    const append = (meta as { _meta: { antigravity: { systemPrompt: { append: string } } } })._meta.antigravity.systemPrompt.append
    expect(append).toContain('call dsh_call with tool="dsh_wait_result" and arguments={"receipt":"ID"}')
    expect(append).not.toContain('call dsh_wait_result')

    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const listed = await rpc(descriptor.url, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const advertised = (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      expect(advertised).toHaveLength(1)
      expect(advertised[0]!.name).toBe('dsh_call')
      expect(advertised[0]!.description).toContain('call dsh_call with tool="dsh_wait_result" and arguments={"receipt":"ID"}')
      expect(advertised[0]!.description).not.toContain('call dsh_wait_result')
      expect(bridge.accepts('dsh_call')).toBe(true)
      expect(bridge.accepts('dsh_wait_result')).toBe(false)

      const receipt = 'acp-6e0bc2bb98c3c5e8'
      const finish = bridge.receipts.park(receipt)
      const blocked = await rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'dsh_call', arguments: { tool: 'read_file', arguments: { path: 'a.txt' } } },
      })
      const blockedText = (blocked.json as { result: { content: { text: string }[]; isError: boolean } }).result
      expect(blockedText.isError).toBe(true)
      expect(blockedText.content[0]!.text).toContain(`call dsh_call with tool="dsh_wait_result" and arguments={"receipt":"${receipt}"}`)
      expect(blockedText.content[0]!.text).not.toContain('call dsh_wait_result')

      const waitCall = rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'dsh_call', arguments: { tool: 'dsh_wait_result', arguments: { receipt } } },
      })
      finish({ text: 'settled-via-gateway', isError: false })
      expect(await waitCall).toMatchObject({
        json: { result: { content: [{ type: 'text', text: 'settled-via-gateway' }] } },
      })
    } finally {
      history.clear()
      await bridge.close()
    }
  })

  it('keeps non-gateway receipt tools/list and direct dsh_wait_result lookup unchanged', async () => {
    const history = new ReceiptHistory()
    const bridge = new McpBridge(TOOLS)
    bridge.receipts = new ToolReceipts('scope-direct', history)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const listed = await rpc(descriptor.url, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const advertised = (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      const waitTool = advertised.find((tool) => tool.name === 'dsh_wait_result')
      expect(waitTool).toBeDefined()
      expect(waitTool!.description).toContain('call dsh_wait_result with the returned receipt')
      expect(bridge.accepts('dsh_wait_result')).toBe(true)

      const receipt = 'acp-1111222233334444'
      const finish = bridge.receipts.park(receipt)
      const waitCall = rpc(descriptor.url, token, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'dsh_wait_result', arguments: { receipt } },
      })
      finish({ text: 'settled-direct', isError: false })
      expect(await waitCall).toMatchObject({
        json: { result: { content: [{ type: 'text', text: 'settled-direct' }] } },
      })
    } finally {
      history.clear()
      await bridge.close()
    }
  })

  it('accepts only POST on the MCP endpoint', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const denied = await rpc(descriptor.url, token, null, { method: 'GET' })
      expect(denied.status).toBe(405)
    } finally {
      await bridge.close()
    }
  })
})
