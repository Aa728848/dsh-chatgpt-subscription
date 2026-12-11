/**
 * The stream idle budget is the line's setting, not a constant. The agent sends nothing while the
 * model writes a long tool call or runs a long command; a budget shorter than that silence cancels
 * the agent's turn and throws away what the model was writing (the conversation itself survives, see
 * antigravity-acp-interrupt.test.ts). These tests drive a fake ACP server that answers, then goes
 * quiet, and check that the watchdog uses the stored budget.
 *
 * The budgets stored here are below the line's 30-second floor on purpose: the store writes what it
 * is given (only the parser and the settings route enforce the bounds), which keeps these tests fast.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** A server that answers at once, stays silent for `silenceMs`, then finishes the turn. */
const quietServer = (silenceMs: number): string => `
let buffer = ''
process.stdin.setEncoding('utf8')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const notify = (params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params }) + '\\n')
const say = (text) => notify({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'initialize') { reply(request.id, { protocolVersion: 1, authMethods: [] }); continue }
    if (request.method === 'session/new') { reply(request.id, { sessionId: 's1', models: { availableModels: [] }, configOptions: [] }); continue }
    if (request.method === 'session/set_config_option') { reply(request.id, {}); continue }
    if (request.method === 'session/prompt') {
      say('BEFORE ')
      setTimeout(() => { say('AFTER'); reply(request.id, { stopReason: 'end_turn' }) }, ${silenceMs})
      continue
    }
    if (request.id !== undefined) reply(request.id, {})
  }
})
`

interface Harness {
  adapter: AntigravityAcpAdapter
  settings: AntigravityAcpSettingsStore
  dispose(): void
}

function harness(serverSource: string): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'acp-idle-timeout-test-'))
  const server = join(dir, 'server.mjs')
  writeFileSync(server, serverSource, 'utf8')
  const settings = new AntigravityAcpSettingsStore(join(dir, 'settings.json'))
  const adapter = new AntigravityAcpAdapter({
    settings,
    resolveLaunch: async () => ({ command: process.execPath, args: [server] }),
    loadCatalog: async () => ({ models: [{ id: 'gemini-4-carbon', name: 'G', efforts: [] }], synced: true }),
  })
  return { adapter, settings, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

async function collectText(stream: AsyncIterable<StreamChunk>): Promise<string> {
  let text = ''
  for await (const chunk of stream) {
    const record = chunk as { type?: string; text?: string; delta?: string }
    if (typeof record.text === 'string') text += record.text
    else if (typeof record.delta === 'string') text += record.delta
  }
  return text
}

const REQUEST = {
  provider: 'antigravity-acp',
  model: 'gemini-4-carbon',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'write the long document' }] }],
  tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
}

describe('stream idle budget', () => {
  it('gives up after the stored budget, not the built-in one', async () => {
    const h = harness(quietServer(1_500))
    try {
      await h.settings.update({ streamIdleTimeoutMs: 200 })
      await expect(collectText(h.adapter.stream(REQUEST as never))).rejects.toThrow(/idle timeout after 200ms/)
    } finally {
      h.dispose()
    }
  })

  it('lets a turn through a silence shorter than the stored budget', async () => {
    const h = harness(quietServer(600))
    try {
      await h.settings.update({ streamIdleTimeoutMs: 5_000 })
      const text = await collectText(h.adapter.stream(REQUEST as never))
      expect(text).toContain('BEFORE')
      expect(text).toContain('AFTER')
    } finally {
      h.dispose()
    }
  })
})
