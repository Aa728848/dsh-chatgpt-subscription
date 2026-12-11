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
  it('advertises the request\'s tools, renaming only what the agent cannot carry', async () => {
    const bridge = new McpBridge(TOOLS)
    const descriptor = await bridge.start()
    try {
      const token = descriptor.headers[0]!.value
      const listed = await rpc(descriptor.url, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const tools = (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      expect(tools[0]!.name).toBe('read_file')
      expect(tools[0]!.description).toBe('Read a file')
      // Illegal characters are replaced rather than the whole name hashed away, and the description
      // says which DSH tool it is.
      expect(tools[1]!.name).toBe('weird_name_with_spaces')
      expect(tools[1]!.description).toBe('Needs renaming\n\n(DSH tool name: weird name with spaces)')
    } finally {
      await bridge.close()
    }
  })

  it('keeps every exposed name short enough for the agent\'s longest tool prefix', async () => {
    // The agent names a tool `mcp_dsh-bridge_<8 hex>_<tool>` on a reused process and drops any name
    // that ends up longer than 64 characters. These are the DSH tools it silently dropped.
    const names = [
      'mcp__plugin_drawio_drawio__create_diagram',
      'mcp__plugin_drawio_drawio__create_semantic_diagram',
      'mcp__plugin_drawio_drawio__get_drawio_reference',
      'mcp__plugin_drawio_drawio__search_shapes',
      'a_tool_whose_name_is_far_too_long_to_fit_into_the_budget_at_all',
      'a_tool_whose_name_is_far_too_long_to_fit_into_the_budget_at_all_too',
      'drawio__create_diagram',
    ]
    const bridge = new McpBridge(names.map((name) => ({ name, description: `does ${name}`, parameters: { type: 'object', properties: {} } })))
    const descriptor = await bridge.start()
    try {
      const listed = await rpc(descriptor.url, descriptor.headers[0]!.value, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const tools = (listed.json as { result: { tools: { name: string; description: string }[] } }).result.tools
      expect(tools).toHaveLength(names.length)
      for (const tool of tools) {
        expect(`mcp_dsh-bridge_c4cb3eeb_${tool.name}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      }
      expect(new Set(tools.map((tool) => tool.name)).size).toBe(names.length)
      // Forwarded MCP tools keep their server and tool names.
      expect(tools[1]!.name).toBe('drawio__create_semantic_diagram')
      expect(tools[1]!.description).toContain('(DSH tool name: mcp__plugin_drawio_drawio__create_semantic_diagram)')
      // A name that already fits is left alone.
      expect(tools[3]!.name).toBe('mcp__plugin_drawio_drawio__search_shapes')
      // A real tool that already owns the shortened name keeps it; the forwarded one takes a digest.
      expect(tools[6]!.name).toBe('drawio__create_diagram')
      expect(tools[0]!.name).toMatch(/^.+_[0-9a-f]{6}$/)
      // The shortened name still routes the call to the DSH tool.
      const call = rpc(descriptor.url, descriptor.headers[0]!.value, {
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tools[1]!.name, arguments: {} },
      })
      let parked: Array<{ name: string; callId: string }> = []
      for (let tries = 0; tries < 100 && parked.length === 0; tries += 1) {
        parked = bridge.takeParked()
        if (parked.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(parked[0]!.name).toBe('mcp__plugin_drawio_drawio__create_semantic_diagram')
      bridge.settle(parked[0]!.callId, { text: 'done', isError: false })
      await call
    } finally {
      await bridge.close()
    }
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
