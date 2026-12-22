/** Native actions are reported outside the answer. ACP permission replies remain independent. */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter, BRIDGE_ONLY_INSTRUCTION } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** A server that reports a native tool call instead of using the bridge. */
const NATIVE_SERVER = `
let buffer = ''
process.stdin.setEncoding('utf8')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const notify = (params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params }) + '\\n')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'initialize') { reply(request.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } }, authMethods: [] }); continue }
    if (request.method === 'session/new') { reply(request.id, { sessionId: 's1', models: { availableModels: [] }, configOptions: [] }); continue }
    if (request.method === 'session/set_config_option') { reply(request.id, {}); continue }
    if (request.method === 'session/prompt') {
      notify({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'n1', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'echo hi' }, title: 'echo hi' } })
      notify({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'n1', status: 'completed' } })
      reply(request.id, { stopReason: 'end_turn' })
      continue
    }
    reply(request.id, {})
  }
})
`

/**
 * A server that asks permission for one tool, then reports the answer it got.
 *
 * The answer is echoed back as an agent message chunk because that is the only
 * channel this test can read without reaching into the child's stderr.
 */
const permissionServer = (toolName: string, extraFields = '', includeName = true): string => `
let buffer = ''
process.stdin.setEncoding('utf8')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const notify = (params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params }) + '\\n')
let registered = ''
let promptId = null
let toolName = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') { reply(message.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } }, authMethods: [] }); continue }
    if (message.method === 'session/new') { registered = message.params.mcpServers[0]?.name; reply(message.id, { sessionId: 's1', models: { availableModels: [] }, configOptions: [] }); continue }
    if (message.method === 'session/set_config_option') { reply(message.id, {}); continue }
    if (message.method === 'session/prompt') {
      promptId = message.id
      toolName = ${JSON.stringify(toolName)}
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: 900, method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'c1'${includeName ? ', name: ' + JSON.stringify(toolName).replace('dsh-bridge', '" + registered + "') : ''}${extraFields.replace('dsh-bridge', "' + registered + '")} },
          options: [
            { optionId: 'allow-1', kind: 'allow_once' },
            { optionId: 'deny-1', kind: 'reject_once' },
          ],
        },
      }) + '\\n')
      continue
    }
    if (message.id === 900 && promptId !== null) {
      const outcome = message.result && message.result.outcome ? message.result.outcome : {}
      const shown = outcome.outcome === 'selected' ? 'selected:' + outcome.optionId : 'cancelled'
      notify({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERMISSION=' + shown } } })
      reply(promptId, { stopReason: 'end_turn' })
      promptId = null
      continue
    }
    reply(message.id, {})
  }
})
`

interface Harness {
  adapter: AntigravityAcpAdapter
  settings: AntigravityAcpSettingsStore
  dispose(): void
}

function harness(serverSource = NATIVE_SERVER): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'acp-native-tool-test-'))
  const server = join(dir, 'server.mjs')
  writeFileSync(server, serverSource, 'utf8')
  const file = join(dir, 'settings.json')
  const settings = new AntigravityAcpSettingsStore(file)
  const adapter = new AntigravityAcpAdapter({
    settings,
    resolveLaunch: async () => ({ command: process.execPath, args: [server] }),
    loadCatalog: async () => ({ models: [{ id: 'gemini-4-carbon', name: 'G', efforts: [] }], synced: true }),
  })
  return { adapter, settings, dispose: () => {
    unlinkSync(server)
    if (existsSync(file)) unlinkSync(file)
    rmdirSync(dir)
  } }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const REQUEST = {
  provider: 'antigravity-acp',
  model: 'gemini-4-carbon',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'run a command' }] }],
  tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
}

describe('native tool policy', () => {
  it.each(['allow', 'cancel'] as const)('reports a native action once outside the answer (%s)', async nativeToolPolicy => {
    const h = harness()
    try {
      await h.settings.update({ nativeToolPolicy })
      const chunks = await collect(h.adapter.stream(REQUEST as never))
      expect(chunks.filter(chunk => chunk.type === 'text-delta' || chunk.type === 'tool-call-delta')).toEqual([])
      expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(h.adapter.toolActivity()).toEqual({ bridge: 0, native: 1, reads: 0, unknown: 0, denied: 0, ...(nativeToolPolicy === 'allow' ? { autoMode: 'unavailable' } : {}) })
    } finally {
      await h.adapter.dispose()
      h.dispose()
    }
  })

  it('allows a native request once and continues by default', async () => {
    const h = harness(permissionServer('run_command'))
    try {
      const chunks = await collect(h.adapter.stream(REQUEST as never))
      const text = chunks
        .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
        .map((chunk) => chunk.text)
        .join('')
      expect(text).toContain('PERMISSION=selected:allow-1')
      expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    } finally {
      await h.adapter.dispose()
      h.dispose()
    }
  })

  it('states in the prompt that the agent must use the provided tools', () => {
    // The sentence itself is the contract; the prompt assembly test would pass
    // even if the string were empty, so assert its content directly.
    expect(BRIDGE_ONLY_INSTRUCTION).toMatch(/NOT available/)
    expect(BRIDGE_ONLY_INSTRUCTION).toMatch(/provided tools/)
  })
})

describe('permission requests', () => {
  it('always approves a bridge call, even when the policy rejects', async () => {
    // The bridge hands the call to DSH, which applies its own permission preset.
    // Answering "cancelled" here refused the route instead of governing it, and a
    // default install therefore never completed a single tool round.
    const h = harness(permissionServer('mcp_dsh-bridge_read_file'))
    try {
      await h.settings.update({ nativeToolPolicy: 'cancel' })
      const text = await collect(h.adapter.stream(REQUEST as never)).then((chunks) => chunks
        .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
        .map((chunk) => chunk.text)
        .join(''))
      expect(text).toContain('PERMISSION=selected:allow-1')
    } finally {
      await h.adapter.dispose()
      h.dispose()
    }
  })

  it('agy 1.5.20 缺 name：从 title 认出桥工具并放行', async () => {
    const h = harness(permissionServer('', ", title: 'dsh-bridge: read_file'", false))
    try {
      await h.settings.update({ nativeToolPolicy: 'cancel' })
      const text = await collect(h.adapter.stream(REQUEST as never)).then((chunks) => chunks
        .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
        .map((chunk) => chunk.text)
        .join(''))
      expect(text).toContain('PERMISSION=selected:allow-1')
    } finally {
      await h.adapter.dispose()
      h.dispose()
    }
  })

  it('agy 1.5.20 缺 name：从 rawInput.ServerName 认出桥工具并放行', async () => {
    const h = harness(permissionServer('', ", rawInput: { ServerName: 'dsh-bridge', ToolName: 'read_file' }", false))
    try {
      await h.settings.update({ nativeToolPolicy: 'cancel' })
      const text = await collect(h.adapter.stream(REQUEST as never)).then((chunks) => chunks
        .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
        .map((chunk) => chunk.text)
        .join(''))
      expect(text).toContain('PERMISSION=selected:allow-1')
    } finally {
      await h.adapter.dispose()
      h.dispose()
    }
  })

  it('native 工具的 rawInput 里出现 dsh-bridge 字样仍按原生工具处理', async () => {
    const h = harness(permissionServer('run_command', ", rawInput: { CommandLine: 'echo dsh-bridge' }"))
    try {
      await h.settings.update({ nativeToolPolicy: 'cancel' })
      const text = await collect(h.adapter.stream(REQUEST as never)).then((chunks) => chunks
        .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
        .map((chunk) => chunk.text)
        .join(''))
      expect(text).toContain('PERMISSION=selected:deny-1')
    } finally {
      await h.adapter.dispose()
      h.dispose()
    }
  })

  it.each([{ nativeToolPolicy: 'cancel' }, { permissionPolicy: 'reject' }] as const)(
    'respects explicit refusal %o even when other defaults allow', async policy => {
      const h = harness(permissionServer('run_command'))
      try {
        await h.settings.update(policy)
        const chunks = await collect(h.adapter.stream(REQUEST as never))
        expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text.includes('PERMISSION=selected:deny-1'))).toBe(true)
        expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      } finally {
        await h.adapter.dispose()
        h.dispose()
      }
    },
  )
})
