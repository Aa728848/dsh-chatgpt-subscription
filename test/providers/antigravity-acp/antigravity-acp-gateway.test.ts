import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpClient } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import { AntigravityAcpSessionStateStore } from '../../../src/host/providers/antigravity-acp/session-state.ts'
import type { Message } from '../../../src/host/common/llm-compat.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const SERVER = String.raw`
import { appendFileSync } from 'node:fs'
const log = process.argv[2]
const record = (event) => appendFileSync(log, JSON.stringify(event) + '\n')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
const notify = (sessionId, text) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n')
let buffer = ''
let bridge
const gateway = process.env.ACP_GATEWAY === '1'
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'initialize') {
      reply(request.id, {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {} },
          ...(gateway ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
        },
        authMethods: [],
      })
      continue
    }
    if (request.method === 'session/new' || request.method === 'session/resume') {
      bridge = (request.params.mcpServers || [])[0]
      record({ kind: request.method, sessionId: request.params.sessionId || 's1', meta: request.params._meta })
      reply(request.id, { sessionId: request.params.sessionId || 's1', modes: { availableModes: [{ id: 'auto' }] } })
      continue
    }
    if (request.method === 'session/set_mode') record({ kind: request.method })
    if (request.method === 'session/prompt') {
      const sessionId = request.params.sessionId
      const text = request.params.prompt.map((block) => String(block.text || '')).join('\n')
      const tool = text.includes('CALL_READ') ? 'read_file' : 'subagent'
      const args = tool === 'subagent' ? { provider: 'kimi-code', model: 'k3.1-pro', prompt: 'verify' } : { path: 'README.md' }
      const mixed = text.includes('MIXED')
      const report = (update) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }) + '\n')
      if (mixed) {
        for (let i = 0; i < 5; i++) report({ sessionUpdate: 'tool_call', toolCallId: 'i' + i, kind: 'read',
          name: i ? undefined : 'view_file', rawInput: { file_path: 'private.png' } })
        report({ sessionUpdate: 'tool_call', toolCallId: 'bridge', rawInput: { arguments: args, tool } })
      }
      void (async () => {
        const response = await fetch(bridge.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: bridge.headers[0].value },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
            name: gateway ? 'dsh_call' : tool,
            arguments: gateway ? { tool, arguments: args } : args,
          } }),
        })
        const answered = await response.json()
        if (mixed) report({ sessionUpdate: 'tool_call_update', toolCallId: 'bridge', title: bridge.name + ': dsh_call' })
        const content = (((answered.result || {}).content) || []).map((block) => String(block.text || '')).join('\n')
        if (text.trimEnd().endsWith('TEXT_400')) {
          notify(sessionId, '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.')
        } else {
          notify(sessionId, 'ok:' + content)
        }
        reply(request.id, { stopReason: 'end_turn' })
      })().catch((error) => {
        notify(sessionId, String(error))
        reply(request.id, { stopReason: 'end_turn' })
      })
      continue
    }
    reply(request.id, {})
  }
})
`

const SUBAGENT = {
  name: 'subagent',
  description: 'Delegate a complete task with an explicitly selected provider and model.',
  parameters: {
    type: 'object',
    properties: { provider: { type: 'string' }, model: { type: 'string' }, prompt: { type: 'string' } },
    required: ['provider', 'model', 'prompt'],
  },
}
const READ_FILE = { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }] })

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'acp-gateway-test-'))
  const server = join(dir, 'server.mjs')
  writeFileSync(server, SERVER, 'utf8')
  writeFileSync(join(dir, 'events.jsonl'), '', 'utf8')
  return {
    dir,
    server,
    dispose: () => {
      for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry))
      rmdirSync(dir)
    },
  }
}

function adapterFor(space: { dir: string; server: string }, gateway: boolean) {
  const state = new AntigravityAcpSessionStateStore(join(space.dir, 'pointers.json'))
  const settings = new AntigravityAcpSettingsStore(join(space.dir, 'settings.json'))
  const adapter = new AntigravityAcpAdapter({
    settings,
    sessionState: state,
    resolveLaunch: async () => ({ command: process.execPath, args: [space.server, join(space.dir, 'events.jsonl')] }),
    spawnClient: (launch, cwd, handlers) => new AcpClient({
      command: launch.command, args: launch.args, cwd, env: { ACP_GATEWAY: gateway ? '1' : '0' },
    }, handlers),
    loadCatalog: async () => ({ models: [], synced: true }),
  })
  return { adapter, state, settings }
}

async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function callTool(
  adapter: AntigravityAcpAdapter, sessionId: string | undefined, messages: Message[],
  tool: typeof SUBAGENT | typeof READ_FILE, beforeReply?: () => Promise<void>,
) {
  const base = { provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId, tools: [tool] }
  const first = await collect(adapter.stream({ ...base, messages } as never))
  expect(first.filter(chunk => chunk.type === 'text-delta')).toEqual([])
  expect(first.filter(chunk => chunk.type === 'tool-call-delta')).toHaveLength(1)
  await beforeReply?.()
  const delta = first.find((chunk) => chunk.type === 'tool-call-delta')
  expect(delta?.type).toBe('tool-call-delta')
  if (delta?.type !== 'tool-call-delta') throw new Error('missing tool call')
  const continued = [
    ...messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: delta.id, name: tool.name, arguments: '{}' }] } as Message,
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: delta.id, content: [{ type: 'text', text: 'done:' + tool.name }] }] } as unknown as Message,
  ]
  const second = await collect(adapter.stream({ ...base, messages: continued } as never))
  return {
    text: second.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''),
    messages: continued,
  }
}

function events(space: { dir: string }): Array<{ kind: string; meta?: { antigravity?: { systemPrompt?: { append?: string } } } }> {
  return readFileSync(join(space.dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

describe('ACP dsh_call gateway', () => {
  it('keeps the live MCP handoff across an Auto toggle without replay, then negotiates on open and resume', async () => {
    const space = workspace()
    const h = adapterFor(space, true)
    const session = 'cooperative'
    try {
      await h.settings.update({ autoMode: false })
      const first = await callTool(h.adapter, session, [user('MIXED CALL_READ')], READ_FILE, async () => {
        await h.settings.update({ autoMode: true })
      })
      expect(first.text).toBe('ok:done:read_file')
      expect(h.adapter.toolActivity()).toEqual({ bridge: 1, native: 1, unknown: 4, reads: 5, denied: 0 })
      expect(events(space).map(e => e.kind)).toEqual(['session/new'])
      const second = await callTool(h.adapter, session, [...first.messages, assistant(first.text), user('CALL_READ')], READ_FILE)
      expect(h.adapter.toolActivity()?.autoMode).toBe('active')
      await h.adapter.dispose()
      const restored = adapterFor(space, true)
      try {
        const last = await callTool(restored.adapter, session, [...second.messages, assistant(second.text), user('CALL_READ')], READ_FILE)
        expect(last.text).toBe('ok:done:read_file')
        expect(restored.adapter.toolActivity()?.autoMode).toBe('active')
        expect(events(space).map(e => e.kind)).toEqual([
          'session/new', 'session/new', 'session/set_mode', 'session/resume', 'session/set_mode',
        ])
      } finally { await restored.adapter.dispose() }
    } finally {
      await h.adapter.dispose()
      space.dispose()
    }
  })

  it('rejects a textual 400 after a bridge call without parking or replaying the tool', async () => {
    const space = workspace()
    const { adapter, state } = adapterFor(space, true)
    const session = 'gateway-session'
    try {
      const initial = await callTool(adapter, session, [user('CALL_SUBAGENT')], SUBAGENT)
      const history = [...initial.messages, assistant(initial.text), user('TEXT_400')]
      await expect(callTool(adapter, session, history, SUBAGENT)).rejects.toMatchObject({
        code: 'ACP_INVALID_PARAMS',
      })
      expect(await state.read(session)).toBeUndefined()
      expect(await state.readPending(session)).toBeUndefined()
      await callTool(adapter, session, [...history, user('continue')], SUBAGENT)
      expect(events(space).map(event => event.kind)).toEqual(['session/new', 'session/set_mode', 'session/new', 'session/set_mode'])
    } finally {
      await adapter.dispose()
      space.dispose()
    }
  })

  it('keeps subagent available and preserves gateway routing after a process resume', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space, true)
      const initial = await callTool(first.adapter, 'gateway-session', [user('CALL_SUBAGENT')], SUBAGENT)
      expect(initial.text).toBe('ok:done:subagent')
      expect(await first.state.read('gateway-session')).toMatchObject({ gateway: true })
      await first.adapter.dispose()
      const second = adapterFor(space, true)
      const restored = await callTool(second.adapter, 'gateway-session', [
        ...initial.messages, assistant(initial.text), user('CALL_AGAIN'),
      ], SUBAGENT)
      expect(restored.text).toBe('ok:done:subagent')
      await second.adapter.dispose()
      const recorded = events(space)
      expect(recorded.filter((event) => event.kind === 'session/new')).toHaveLength(1)
      expect(recorded.filter((event) => event.kind === 'session/resume')).toHaveLength(1)
      const append = recorded.find((event) => event.kind === 'session/new')?.meta?.antigravity?.systemPrompt?.append ?? ''
      expect(append).toContain('Delegate a complete task with an explicitly selected provider and model.')
      expect(append).toContain(JSON.stringify(SUBAGENT.parameters, null, 2))
      expect(recorded.find((event) => event.kind === 'session/resume')?.meta).toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('uses only the outstanding random tool id for an anonymous continuation', async () => {
    const space = workspace()
    const h = adapterFor(space, false)
    try {
      const answer = await callTool(h.adapter, undefined, [user('CALL_READ')], READ_FILE)
      expect(answer.text).toBe('ok:done:read_file')
      expect(events(space).filter(e => e.kind === 'session/new')).toHaveLength(1)
    } finally {
      await h.adapter.dispose()
      space.dispose()
    }
  })

  it('falls back to the original direct tool when the extension is absent', async () => {
    const space = workspace()
    try {
      const h = adapterFor(space, false)
      expect((await callTool(h.adapter, 'legacy-session', [user('CALL_READ')], READ_FILE)).text).toBe('ok:done:read_file')
      expect(await h.state.read('legacy-session')).not.toMatchObject({ gateway: true })
      await h.adapter.dispose()
      const created = events(space).find((event) => event.kind === 'session/new')
      expect(created?.meta).toBeUndefined()
    } finally {
      space.dispose()
    }
  })
})
