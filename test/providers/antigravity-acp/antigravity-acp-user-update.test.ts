import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Message } from '../../../src/host/common/llm-compat.ts'

const SERVER = String.raw`
import { appendFileSync } from 'node:fs'
const log = process.argv[2]
const record = (event) => appendFileSync(log, JSON.stringify(event) + '\n')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
const notify = (sessionId, text) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n')
let buffer = ''
let bridge
const pending = new Map()
const contentOf = (answered) => (((answered.result || {}).content) || []).map((block) => block.type === 'image' ? 'image:' + block.data : 'text:' + String(block.text || '')).join('|')
const callTool = async (id, name) => {
  record({ kind: 'bridge-call', id })
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: bridge.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }),
  })
  const content = contentOf(await response.json())
  record({ kind: 'bridge-answer', id, content })
  return content
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'session/cancel') {
      record({ kind: 'cancel', sessionId: request.params.sessionId })
      const id = pending.get(request.params.sessionId)
      if (id !== undefined) setTimeout(() => reply(id, { stopReason: 'cancelled' }), 40)
      continue
    }
    if (request.method === 'initialize') { reply(request.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } }, authMethods: [] }); continue }
    if (request.method === 'session/new') {
      bridge = (request.params.mcpServers || [])[0]
      record({ kind: 'session/new', sessionId: 's1' })
      reply(request.id, { sessionId: 's1', configOptions: [] })
      continue
    }
    if (request.method === 'session/prompt') {
      const sessionId = request.params.sessionId
      const text = request.params.prompt.map((block) => String(block.text || '')).join('\n')
      record({ kind: 'prompt', sessionId, text })
      if (text.includes('NO_TOOL')) {
        pending.set(sessionId, request.id)
        notify(sessionId, 'working')
      } else if (text.includes('start tools')) {
        void (async () => {
          const first = await callTool(11, 'read_file')
          notify(sessionId, 'FIRST=' + first)
          const second = await callTool(12, 'write_file')
          notify(sessionId, 'SECOND=' + second)
          reply(request.id, { stopReason: 'end_turn' })
        })().catch((error) => {
          notify(sessionId, 'ERROR=' + String(error))
          reply(request.id, { stopReason: 'end_turn' })
        })
      } else {
        notify(sessionId, 'after:' + text)
        reply(request.id, { stopReason: 'end_turn' })
      }
      continue
    }
    reply(request.id, {})
  }
})
`

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const TOOLS = [
  { name: 'read_file', description: 'read', parameters: { type: 'object' } },
  { name: 'write_file', description: 'write', parameters: { type: 'object' } },
]
const user = (text: string, source?: { kind: string }): Message => ({ role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) } as Message)
const toolResult = (toolCallId: string, text: string): Message => ({
  role: 'tool', content: [{ type: 'tool-result', toolCallId, content: [{ type: 'text', text }] }],
}) as unknown as Message

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'acp-user-update-test-'))
  const server = join(dir, 'server.mjs')
  const log = join(dir, 'events.jsonl')
  writeFileSync(server, SERVER, 'utf8')
  writeFileSync(log, '', 'utf8')
  const settings = new AntigravityAcpSettingsStore(join(dir, 'settings.json'))
  const adapter = new AntigravityAcpAdapter({
    settings,
    resolveLaunch: async () => ({ command: process.execPath, args: [server, log] }),
    loadCatalog: async () => ({ models: [], synced: true }),
    cancelConfirmationTimeoutMs: 500,
  })
  return {
    adapter,
    events: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; text?: string }),
    dispose: async () => {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
const textOf = (chunks: StreamChunk[]) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
const request = (messages: Message[]) => ({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: 'user-update', messages, tools: TOOLS })

describe('ACP user messages appended during work', () => {
  it('adds mid-turn user and DSH messages with images to the last tool result', async () => {
    const h = await harness()
    try {
      const first = await collect(h.adapter.stream(request([user('start tools')]) as never))
      const ids = first.filter((chunk) => chunk.type === 'tool-call-delta').map((chunk) => String(chunk.id))
      expect(ids).toHaveLength(1)
      const middle = await collect(h.adapter.stream(request([
        user('start tools'),
        { role: 'assistant', content: [{ type: 'tool-call', id: ids[0], name: 'read_file', arguments: '{}' }] } as Message,
        toolResult(ids[0]!, 'one'),
      ]) as never))
      const secondIds = middle.filter((chunk) => chunk.type === 'tool-call-delta').map((chunk) => String(chunk.id))
      expect(secondIds).toHaveLength(1)
      expect(textOf(middle)).toBe('FIRST=text:one')
      const second = await collect(h.adapter.stream(request([
        user('start tools'),
        { role: 'assistant', content: [{ type: 'tool-call', id: ids[0], name: 'read_file', arguments: '{}' }] } as Message,
        toolResult(ids[0]!, 'one'),
        { role: 'assistant', content: [{ type: 'tool-call', id: secondIds[0], name: 'write_file', arguments: '{}' }] } as Message,
        toolResult(secondIds[0]!, 'two'),
        user('automatic reminder', { kind: 'reminder' }),
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'release after this' }, { type: 'image', mediaType: 'image/png', data: PNG }] } as Message,
      ]) as never))
      const answer = textOf(second)
      expect(answer).toContain('SECOND=text:two')
      expect(answer).toContain('[from the user]')
      expect(answer).toContain('release after this')
      expect(answer).toContain('[from DSH]')
      expect(answer).toContain('automatic reminder')
      expect(answer).toContain('image:' + PNG)
      expect(answer.match(/arrived while you were working/g)).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  it('cancels and confirms a tool-free prompt before sending the new message on the same session', async () => {
    const h = await harness()
    try {
      const running = h.adapter.stream(request([user('NO_TOOL')]) as never)[Symbol.asyncIterator]()
      while (true) {
        const step = await running.next()
        if (step.done) throw new Error('tool-free prompt ended early')
        if (step.value.type === 'text-delta' && step.value.text === 'working') break
      }
      const next = await collect(h.adapter.stream(request([user('NO_TOOL'), { role: 'assistant', content: [{ type: 'text', text: 'working' }] } as Message, user('send after')]) as never))
      expect(textOf(next)).toContain('send after')
      const events = h.events()
      expect(events.filter((event) => event.kind === 'session/new')).toHaveLength(1)
      expect(events.filter((event) => event.kind === 'cancel')).toHaveLength(1)
      const prompts = events.filter((event) => event.kind === 'prompt')
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.text).toContain('previous ACP turn was interrupted')
      expect(prompts[1]?.text).toContain('send after')
      await running.return?.()
    } finally {
      await h.dispose()
    }
  })
})
