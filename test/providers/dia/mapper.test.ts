import { describe, expect, it } from 'vitest'
import { buildDiaIncoming, buildDiaWireBody, sseRaw } from '../../../src/host/providers/dia/mapper.ts'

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
})
