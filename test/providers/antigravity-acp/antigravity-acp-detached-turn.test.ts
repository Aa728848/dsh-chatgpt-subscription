import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'

const SERVER = String.raw`
import { appendFileSync } from 'node:fs'
const log = process.argv[2]
const record = (event) => appendFileSync(log, JSON.stringify(event) + '\n')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
const notify = (sessionId, text) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n')
let sessions = 0
let buffer = ''
const pending = new Map()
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
      const sessionId = request.params.sessionId
      record({ kind: 'cancel', sessionId })
      const original = pending.get(sessionId)
      if (original?.mode === 'CANCEL_DELAY') {
        setTimeout(() => reply(original.id, { stopReason: 'cancelled' }), 70)
      } else if (original?.mode === 'CANCEL_NEVER') {
        setTimeout(() => {
          notify(sessionId, 'stale-old-turn')
          reply(original.id, { stopReason: 'cancelled' })
        }, 120)
      }
      continue
    }
    if (request.method === 'initialize') {
      reply(request.id, { protocolVersion: 1, authMethods: [] })
      continue
    }
    if (request.method === 'session/new') {
      sessions += 1
      const sessionId = 'session-' + sessions
      record({ kind: 'session/new', sessionId })
      reply(request.id, { sessionId, configOptions: [] })
      continue
    }
    if (request.method === 'session/prompt') {
      const sessionId = request.params.sessionId
      const texts = request.params.prompt.map((block) => String(block.text || ''))
      const text = texts.join('\n')
      record({ kind: 'prompt', sessionId, texts })
      if (text.includes('DETACH')) {
        notify(sessionId, 'before')
        setTimeout(() => {
          notify(sessionId, 'after')
          reply(request.id, { stopReason: 'end_turn' })
        }, 180)
      } else if (text.includes('new safe turn')) {
        setTimeout(() => {
          notify(sessionId, 'new-answer')
          reply(request.id, { stopReason: 'end_turn' })
        }, 180)
      } else if (text.includes('CANCEL_DELAY') || text.includes('CANCEL_NEVER')) {
        const mode = text.includes('CANCEL_DELAY') ? 'CANCEL_DELAY' : 'CANCEL_NEVER'
        pending.set(sessionId, { id: request.id, mode })
        notify(sessionId, 'started')
      } else {
        notify(sessionId, 'new-answer')
        reply(request.id, { stopReason: 'end_turn' })
      }
      continue
    }
    reply(request.id, {})
  }
})
`

interface Event { kind: string; sessionId?: string; texts?: string[] }

async function harness(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-detach-test-'))
  const log = join(dir, 'events.jsonl')
  const server = join(dir, 'server.mjs')
  writeFileSync(server, SERVER, 'utf8')
  writeFileSync(log, '', 'utf8')
  const settings = new AntigravityAcpSettingsStore(join(dir, 'settings.json'))
  const adapter = new AntigravityAcpAdapter({
    settings,
    resolveLaunch: async () => ({ command: process.execPath, args: [server, log] }),
    loadCatalog: async () => ({ models: [], synced: true }),
    detachedTurnTimeoutMs: 1_000,
    cancelConfirmationTimeoutMs: 60,
    ...overrides,
  })
  return {
    adapter,
    settings,
    events: (): Event[] => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Event),
    dispose: async () => {
      await adapter.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }] })
function options(messages: Message[], signal?: AbortSignal): GenerateOptions {
  return { provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: 'detached', messages, signal } as GenerateOptions
}
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}
function textOf(chunks: StreamChunk[]): string {
  return chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('Antigravity ACP detached turns', () => {
  it('reattaches after an idle timeout without cancelling, repeating, or losing output', async () => {
    const h = await harness()
    try {
      await h.settings.update({ streamIdleTimeoutMs: 40 })
      const request = options([user('DETACH')])
      await expect(collect(h.adapter.stream(request as never))).rejects.toMatchObject({ code: 'TIMEOUT' })
      const live = (h.adapter as unknown as { live: Map<string, { detached: boolean; closed: boolean; settled?: { stopReason?: string }; queue: { items: unknown[] } }> }).live.get('detached')
      expect({ detached: live?.detached, closed: live?.closed }).toEqual({ detached: true, closed: false })
      await delay(220)
      expect({ stopReason: live?.settled?.stopReason, queued: live?.queue.items.length }).toEqual({ stopReason: 'end_turn', queued: 2 })
      const retried = await collect(h.adapter.stream(request as never))
      expect(textOf(retried)).toBe('beforeafter')
      expect(retried.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.index)).toEqual([0, 0])
      expect(h.events().filter((event) => event.kind === 'prompt')).toHaveLength(1)
      expect(h.events().filter((event) => event.kind === 'cancel')).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  })

  it('reuses a session only after the cancelled prompt acknowledges termination', async () => {
    const h = await harness({ cancelConfirmationTimeoutMs: 200 })
    try {
      const controller = new AbortController()
      const abandoned = h.adapter.stream(options([user('CANCEL_DELAY')], controller.signal) as never)[Symbol.asyncIterator]()
      while (true) {
        const step = await abandoned.next()
        if (step.done) throw new Error('prompt ended before cancellation')
        if (step.value.type === 'text-delta' && step.value.text === 'started') break
      }
      controller.abort()
      await expect(abandoned.next()).rejects.toMatchObject({ code: 'ABORTED' })
      const chunks = await collect(h.adapter.stream(options([
        user('CANCEL_DELAY'), assistant('started'), user('continue after cancellation'),
      ]) as never))
      expect(textOf(chunks)).toBe('new-answer')
      const events = h.events()
      expect(events.filter((event) => event.kind === 'session/new')).toHaveLength(1)
      const prompts = events.filter((event) => event.kind === 'prompt')
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.sessionId).toBe(prompts[0]?.sessionId)
      expect(prompts[1]?.texts?.join('\n')).toContain('previous ACP turn was interrupted')
      expect(prompts[1]?.texts?.join('\n')).toContain('continue after cancellation')
    } finally {
      await h.dispose()
    }
  })

  it('routes newly added user input through the continuation path instead of dropping it on reattach', async () => {
    const h = await harness({ cancelConfirmationTimeoutMs: 300 })
    try {
      await h.settings.update({ streamIdleTimeoutMs: 40 })
      await expect(collect(h.adapter.stream(options([user('DETACH')]) as never))).rejects.toMatchObject({ code: 'TIMEOUT' })
      const chunks = await collect(h.adapter.stream(options([
        user('DETACH'), assistant('before'), user('new instruction after timeout'),
      ]) as never))
      expect(textOf(chunks)).toBe('new-answer')
      const events = h.events()
      expect(events.filter((event) => event.kind === 'session/new')).toHaveLength(1)
      const prompts = events.filter((event) => event.kind === 'prompt')
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.texts?.join('\n')).toContain('new instruction after timeout')
    } finally {
      await h.dispose()
    }
  })

  it('fails closed when cancellation is unconfirmed and drops late old-session output', async () => {
    const h = await harness()
    try {
      const controller = new AbortController()
      const abandoned = h.adapter.stream(options([user('CANCEL_NEVER')], controller.signal) as never)[Symbol.asyncIterator]()
      while (true) {
        const step = await abandoned.next()
        if (step.done) throw new Error('prompt ended before cancellation')
        if (step.value.type === 'text-delta' && step.value.text === 'started') break
      }
      controller.abort()
      await expect(abandoned.next()).rejects.toMatchObject({ code: 'ABORTED' })
      const chunks = await collect(h.adapter.stream(options([
        user('CANCEL_NEVER'), assistant('started'), user('new safe turn'),
      ]) as never))
      expect(textOf(chunks)).toBe('new-answer')
      expect(h.events().filter((event) => event.kind === 'session/new')).toHaveLength(2)
    } finally {
      await h.dispose()
    }
  })
})
