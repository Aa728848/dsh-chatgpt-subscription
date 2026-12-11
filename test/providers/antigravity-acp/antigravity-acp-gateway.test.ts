/**
 * The bridge gateway. The official agent fits skills, workflows, subagents and MCP tools into one
 * customization budget and silently drops the largest MCP tools that do not fit - with a typical DSH
 * preset, `bash`, `edit` and `subagent` among them. Where the agent can append to a session's system
 * prompt, the bridge therefore declares one tool, `dsh_call`, and the system prompt carries every DSH
 * tool unabridged. These tests drive a scripted server that lists and calls the bridge over HTTP.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpClient } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { BRIDGE_GATEWAY_TOOL } from '../../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { AntigravityAcpSessionStateStore } from '../../../src/host/providers/antigravity-acp/session-state.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { Message } from '../../../src/host/common/llm-compat.ts'

const SERVER = join(process.cwd(), 'test/providers/antigravity-acp/fixtures/gateway-server.mjs')
const MODEL = 'gemini-4-carbon'
const LONG_DESCRIPTION = 'Draw a diagram from a semantic description. '.repeat(60)

const TOOLS = [
  { name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'File to read.' } }, required: ['path'] } },
  { name: 'write_file', description: 'Write a file.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'mcp__plugin_drawio_drawio__create_semantic_diagram', description: LONG_DESCRIPTION, parameters: { type: 'object', properties: { nodes: { type: 'array', items: { type: 'object' } } } } },
]

interface Space {
  dir: string
  serverState: string
  log: string
  pointers: string
  dispose(): void
}

function space(): Space {
  const dir = mkdtempSync(join(tmpdir(), 'acp-gateway-test-'))
  return {
    dir,
    serverState: join(dir, 'server-state.json'),
    log: join(dir, 'requests.ndjson'),
    pointers: join(dir, 'pointers.json'),
    dispose: () => {
      // The workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry))
      rmdirSync(dir)
    },
  }
}

function lineFor(where: Space, env: Record<string, string> = {}): { adapter: AntigravityAcpAdapter; state: AntigravityAcpSessionStateStore } {
  const state = new AntigravityAcpSessionStateStore(where.pointers)
  const adapter = new AntigravityAcpAdapter({
    settings: new AntigravityAcpSettingsStore(join(where.dir, 'settings.json')),
    sessionState: state,
    resolveLaunch: async () => ({ command: process.execPath, args: [SERVER, where.serverState, where.log] }),
    spawnClient: (launch, cwd, handlers) => new AcpClient({ command: launch.command, args: launch.args, cwd, env }, handlers),
    loadCatalog: async () => ({ models: [{ id: MODEL, name: 'Gemini 4 Carbon', efforts: [] }], synced: true }),
  })
  return { adapter, state }
}

function requests(where: Space): Array<{ method: string; params: Record<string, unknown> }> {
  if (!existsSync(where.log)) return []
  return readFileSync(where.log, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

function appended(where: Space): string | undefined {
  const created = requests(where).find((request) => request.method === 'session/new')
  const meta = created?.params._meta as { antigravity?: { systemPrompt?: { append?: string } } } | undefined
  return meta?.antigravity?.systemPrompt?.append
}

interface Generated {
  text: string
  calls: Array<{ id: string; name: string; arguments: string }>
}

async function generate(adapter: AntigravityAcpAdapter, sessionId: string, messages: readonly Message[]): Promise<Generated> {
  const generated: Generated = { text: '', calls: [] }
  for await (const chunk of adapter.stream({ provider: 'antigravity-acp', model: MODEL, sessionId, messages, tools: TOOLS } as never)) {
    const typed = chunk as StreamChunk
    if (typed.type === 'text-delta') generated.text += typed.text
    if (typed.type === 'block-end' && typed.block.type === 'tool-call') {
      generated.calls.push({ id: String(typed.block.id), name: typed.block.name, arguments: typed.block.arguments })
    }
  }
  return generated
}

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

describe('the bridge gateway', () => {
  it('declares one tool and carries every DSH tool, unabridged, in the system prompt', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const listed = await generate(adapter, 'dsh-gateway-list', [user('LIST')])
      expect(listed.text).toBe(`TOOLS=${BRIDGE_GATEWAY_TOOL}`)
      const manual = appended(where) ?? ''
      expect(manual).toContain('# DSH tools')
      for (const tool of TOOLS) {
        // The DSH name as it is - no shortening is needed when nothing but the gateway is declared.
        expect(manual).toContain(`## ${tool.name}\n`)
        expect(manual).toContain(tool.description)
        expect(manual).toContain(JSON.stringify(tool.parameters))
      }
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('hands a gateway call to the harness as the DSH tool it names', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const request = user('CALL {"tool":"read_file","arguments":{"path":"a.txt"}}')
      const first = await generate(adapter, 'dsh-gateway-call', [request])
      expect(first.calls).toHaveLength(1)
      expect(first.calls[0]!.name).toBe('read_file')
      expect(JSON.parse(first.calls[0]!.arguments)).toEqual({ path: 'a.txt' })

      const callId = first.calls[0]!.id
      const second = await generate(adapter, 'dsh-gateway-call', [
        request,
        { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"a.txt"}' }] } as never,
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: 'file body' }] }] } as never,
      ])
      expect(second.text).toBe('GOT=file body')
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('accepts arguments given as JSON text', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const first = await generate(adapter, 'dsh-gateway-text', [user('CALL {"tool":"write_file","arguments":"{\\"path\\":\\"b.txt\\",\\"content\\":\\"x\\"}"}')])
      expect(first.calls.map((call) => [call.name, JSON.parse(call.arguments)])).toEqual([['write_file', { path: 'b.txt', content: 'x' }]])
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('answers a call to an unknown tool at once, with close matches', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const answered = await generate(adapter, 'dsh-gateway-unknown', [user('CALL {"tool":"read","arguments":{}}')])
      expect(answered.calls).toHaveLength(0)
      expect(answered.text).toContain('ERROR=Unknown DSH tool "read"')
      expect(answered.text).toContain('read_file')
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('keeps declaring tools one by one where the agent cannot extend its system prompt', async () => {
    const where = space()
    const { adapter } = lineFor(where, { ACP_NO_APPEND: '1' })
    try {
      const listed = await generate(adapter, 'dsh-gateway-native', [user('LIST')])
      expect(listed.text).toContain('read_file')
      expect(listed.text).not.toContain(BRIDGE_GATEWAY_TOOL)
      expect(appended(where)).toBeUndefined()
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('resumes a gateway session behind a gateway bridge', async () => {
    const where = space()
    try {
      const first = lineFor(where)
      try {
        expect((await generate(first.adapter, 'dsh-gateway-resume', [user('hello')])).text).toBe('ok')
        expect(await first.state.read('dsh-gateway-resume')).toMatchObject({ acpSessionId: 'g1', toolMode: 'gateway' })
      } finally {
        await first.adapter.dispose()
      }
      const second = lineFor(where)
      try {
        const listed = await generate(second.adapter, 'dsh-gateway-resume', [user('hello'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, user('LIST')])
        expect(requests(where).filter((request) => request.method === 'session/resume')).toHaveLength(1)
        expect(listed.text).toBe(`TOOLS=${BRIDGE_GATEWAY_TOOL}`)
      } finally {
        await second.adapter.dispose()
      }
    } finally {
      where.dispose()
    }
  })
})
