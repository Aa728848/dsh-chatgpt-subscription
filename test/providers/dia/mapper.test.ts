import { describe, expect, it } from 'vitest'
import { buildDiaIncoming, buildDiaWireBody, rewriteDiaToolFrame, sseRaw } from '../../../src/host/providers/dia/mapper.ts'

describe('Dia mapper', () => {
  it('keeps allowed tools, bridges unknown tools, and maps wire metadata', () => {
    const options = {
      model: 'claude-opus-5-5',
      system: 'You are concise.',
      maxTokens: 128,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      tools: [
        { name: 'Bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
        { name: 'custom_tool', description: 'Bridge me', parameters: { type: 'object', properties: {} } },
      ],
    } as any
    const built = buildDiaIncoming(options)
    expect(built.bridged).toBe(true)
    expect(built.incoming.model).toBe('claude-opus-5-5')
    expect(built.incoming.max_tokens).toBe(128)
    expect((built.incoming.tools as any[]).map(tool => tool.name)).toEqual(['Bash'])
    expect(String(built.incoming.system)).toContain('custom_tool')
    const wire = buildDiaWireBody(built.incoming, 'claude-opus-5-5', { telemetryId: 'f'.repeat(64), sessionId: 'session-1', accountUuid: 'account-1' })
    expect(wire.stream).toBe(true)
    expect(wire.anthropic_version).toBe('vertex-2023-10-16')
    expect(wire.feature).toBe('clia')
    expect(JSON.parse((wire.metadata as any).user_id)).toEqual({ device_id: 'f'.repeat(64), account_uuid: 'account-1', session_id: 'session-1' })
    expect(built.incoming.metadata).toBeUndefined()
  })

  it('translates tool history, repairs missing results, and emits raw SSE framing', () => {
    const built = buildDiaIncoming({
      model: 'claude-sonnet-5',
      tools: [{ name: 'Bash', description: 'Run shell', parameters: { type: 'object', properties: {} } }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'Bash', arguments: '{"command":"pwd"}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: '/tmp' }] }, { type: 'text', text: 'Continue' }] },
      ],
    } as any)
    const messages = built.incoming.messages as any[]
    expect(messages[0].content[0]).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'pwd' } })
    expect(messages[1].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1', content: '/tmp' })
    expect(built.bridged).toBe(false)
    expect(sseRaw('ping', '{"ok":true}')).toBe('event: ping\ndata: {"ok":true}\n\n')
  })
it('maps DSH lower-case tools to native names and restores them in responses', () => {
    const built = buildDiaIncoming({
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read a file and run code' }] }],
      tools: [
        { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'code_run', description: 'Run code', parameters: { type: 'object', properties: {} } },
      ],
    } as any)
    expect((built.incoming.tools as any[]).map(tool => tool.name)).toEqual(['Read'])
    expect(built.toolAliases).toEqual({ Read: 'read' })
    expect(built.bridged).toBe(true)
    expect(String(built.incoming.system)).toContain('code_run')
    expect(String(built.incoming.system)).not.toContain('- read:')
    const raw = { event: 'content_block_start', json: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } }) }
    expect(JSON.parse(rewriteDiaToolFrame(raw, built.toolAliases).json).content_block.name).toBe('read')
    expect(rewriteDiaToolFrame({ event: 'content_block_delta', json: raw.json }, built.toolAliases)).toEqual({ event: 'content_block_delta', json: raw.json })
  })

  it('replays signed thinking and native tool calls, but rewrites bridged calls as prompt text', () => {
    const tools = [
      { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
      { name: 'code_run', description: 'Run code', parameters: { type: 'object', properties: {} } },
    ]
    const base = { model: 'claude-opus-5-5', tools } as any
    const native = buildDiaIncoming({
      ...base,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Read and run' }] },
        { role: 'assistant', source: { kind: 'model', replayState: { response: { provider: 'dia', model: 'claude-opus-5-5' }, blocks: [
          { type: 'thinking', thinking: 'first think', signature: 'signed-1' },
          { type: 'tool_use', id: 'call_read', name: 'Read', input: { path: 'a.ts' } },
        ] } }, content: [{ type: 'reasoning', text: 'first think' }, { type: 'tool-call', id: 'call_read', name: 'read', arguments: '{"path":"a.ts"}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_read', content: [{ type: 'text', text: 'ok' }] }] },
      ],
    })
    const nativeMessages = native.incoming.messages as any[]
    expect(nativeMessages[1].content).toEqual([
      { type: 'thinking', thinking: 'first think', signature: 'signed-1' },
      { type: 'tool_use', id: 'call_read', name: 'Read', input: { path: 'a.ts' } },
    ])
    expect(nativeMessages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_read', content: 'ok' })

    const bridged = buildDiaIncoming({
      ...base,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Run code' }] },
        { role: 'assistant', source: { kind: 'model', replayState: { response: { provider: 'dia', model: 'claude-opus-5-5' }, blocks: [
          { type: 'tool_use', id: 'call_code', name: 'code_run', input: { code: '1+1' } },
        ] } }, content: [{ type: 'tool-call', id: 'call_code', name: 'code_run', arguments: '{"code":"1+1"}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_code', content: [{ type: 'text', text: '2' }] }] },
      ],
    })
    const bridgedMessages = bridged.incoming.messages as any[]
    expect(bridgedMessages[1].content).toEqual([{ type: 'text', text: '<client_tool_call>{"name":"code_run","input":{"code":"1+1"}}</client_tool_call>' }])
    expect(bridgedMessages[2].content).toEqual([{ type: 'text', text: 'Tool result for call_code:\n2' }])
    expect(JSON.stringify(bridgedMessages)).not.toContain('tool_result')
  })

  it('uses explicit then saved reasoning effort and leaves reasoning-disabled models alone', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'Think' }] }]
    const explicit = buildDiaIncoming({ model: 'claude-opus-5-5', reasoningEffort: 'high', messages } as any, undefined, 'low')
    expect((explicit.incoming.output_config as any).effort).toBe('high')
    expect(explicit.incoming.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    const fallback = buildDiaIncoming({ model: 'claude-opus-5-5', reasoningEffort: 'turbo', messages } as any, undefined, 'low')
    expect((fallback.incoming.output_config as any).effort).toBe('low')
    const haiku = buildDiaIncoming({ model: 'claude-haiku-5-5', reasoningEffort: 'high', messages } as any, undefined, 'high')
    expect(haiku.incoming.output_config).toBeUndefined()
  })
})
