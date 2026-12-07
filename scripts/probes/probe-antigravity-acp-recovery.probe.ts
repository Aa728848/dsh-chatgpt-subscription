/**
 * Live probe: does the installed Antigravity ACP server really restore one conversation
 * after its process is replaced, through both `session/resume` and `session/load`?
 *
 * Run: PROBE_ANTIGRAVITY_RECOVERY=1 npx vitest run --config scripts/vitest.probe.config.ts \
 *   scripts/probes/probe-antigravity-acp-recovery.probe.ts
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpClient } from '../../src/host/providers/antigravity-acp/acp-client.ts'
import { acpLaunchArgs, resolveAcpBinary } from '../../src/host/providers/antigravity-acp/binary.ts'
import { AntigravityAcpSessionStateStore } from '../../src/host/providers/antigravity-acp/session-state.ts'
import { AntigravityAcpSettingsStore } from '../../src/host/providers/antigravity-acp/settings.ts'

const enabled = process.env.PROBE_ANTIGRAVITY_RECOVERY === '1'
const CODEWORD = 'AURORA-731'
const MODEL = 'gemini-4-neon'

interface Connection {
  client: AcpClient
  updates: Array<{ sessionId: string; update: Record<string, unknown> }>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function chunkText(update: Record<string, unknown>): string {
  const content = update.content
  if (typeof content === 'string') return content
  const text = record(content)?.text
  return typeof text === 'string' ? text : ''
}

function answerText(connection: Connection, from: number): string {
  return connection.updates
    .slice(from)
    .filter((entry) => entry.update.sessionUpdate === 'agent_message_chunk')
    .map((entry) => chunkText(entry.update))
    .join('')
}

async function connect(command: string, args: string[]): Promise<Connection> {
  const updates: Connection['updates'] = []
  const client = new AcpClient({ command, args, cwd: process.cwd() }, {
    onSessionUpdate: (sessionId, update) => updates.push({ sessionId, update }),
  })
  const initialized = await client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'dsh-antigravity-recovery-probe', version: '1.0.0' },
  })
  client.noteAgentCapabilities(initialized)
  if (!client.supportsSessionResume || !client.supportsSessionLoad) {
    throw new Error('The installed Antigravity ACP server does not advertise both session resume and load.')
  }
  return { client, updates }
}

async function prompt(connection: Connection, sessionId: string, text: string): Promise<string> {
  const from = connection.updates.length
  await connection.client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  })
  return answerText(connection, from)
}

function user(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }] }
}

function assistant(text: string) {
  return { role: 'assistant' as const, content: [{ type: 'text' as const, text }] }
}

async function adapterTurn(adapter: AntigravityAcpAdapter, sessionId: string, messages: readonly unknown[]): Promise<string> {
  let text = ''
  for await (const chunk of adapter.stream({
    provider: 'antigravity-acp',
    model: MODEL,
    sessionId,
    messages,
  } as never)) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text
}

describe.skipIf(!enabled)('Antigravity ACP recovery', () => {
  it('restores one conversation through resume and load after process replacement', async () => {
    const resolved = await resolveAcpBinary(null, { download: false })
    const binary = resolved.binary
    if (binary === undefined) throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity executable.')
    const args = acpLaunchArgs(binary)
    const cwd = process.cwd()

    const first = await connect(binary.path, args)
    const created = record(await first.client.request('session/new', { cwd, mcpServers: [] }))
    const sessionId = created?.sessionId
    expect(typeof sessionId).toBe('string')
    if (typeof sessionId !== 'string') throw new Error('session/new returned no session id.')
    expect(await prompt(first, sessionId, `Remember the codeword ${CODEWORD}. Reply only with OK.`)).toContain('OK')
    await first.client.dispose()

    const resumed = await connect(binary.path, args)
    const resumeResult = record(await resumed.client.request('session/resume', { sessionId, cwd, mcpServers: [] }))
    const resumedId = typeof resumeResult?.sessionId === 'string' ? resumeResult.sessionId : sessionId
    const resumeAnswer = await prompt(resumed, resumedId, 'Which codeword did I ask you to remember? Reply only with the codeword.')
    console.log(`[probe] resume answer: ${resumeAnswer.slice(0, 120)}`)
    expect(resumeAnswer).toContain(CODEWORD)
    await resumed.client.dispose()

    const loaded = await connect(binary.path, args)
    const replayFrom = loaded.updates.length
    await loaded.client.request('session/load', { sessionId, cwd, mcpServers: [] })
    const replay = loaded.updates.slice(replayFrom)
    const replayTypes = [...new Set(replay.map((entry) => String(entry.update.sessionUpdate ?? 'unknown')))]
    console.log(`[probe] load replay updates: ${replay.length}; types: ${replayTypes.join(', ')}`)
    expect(replay.length).toBeGreaterThan(0)
    const loadAnswer = await prompt(loaded, sessionId, 'Which codeword did I ask you to remember? Reply only with the codeword.')
    console.log(`[probe] load answer: ${loadAnswer.slice(0, 120)}`)
    expect(loadAnswer).toContain(CODEWORD)
    await loaded.client.dispose()
  })

  it('uses the adapter load fallback and verifies the replayed request', async () => {
    const resolved = await resolveAcpBinary(null, { download: false })
    const binary = resolved.binary
    if (binary === undefined) throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity executable.')
    const directory = mkdtempSync(join(tmpdir(), 'acp-adapter-recovery-'))
    const statePath = join(directory, 'state.json')
    const adapterFor = (hideResume: boolean): AntigravityAcpAdapter => new AntigravityAcpAdapter({
      settings: new AntigravityAcpSettingsStore(join(directory, 'settings.json')),
      sessionState: new AntigravityAcpSessionStateStore(statePath),
      resolveLaunch: async () => ({ command: binary.path, args: acpLaunchArgs(binary), version: binary.version }),
      loadCatalog: async () => ({ models: [{ id: MODEL, name: MODEL, efforts: [] }], synced: true }),
      dormantSessionTimeoutMs: 30,
      spawnClient: (launch, cwd, handlers) => {
        const client = new AcpClient({ command: launch.command, args: launch.args, cwd }, handlers)
        if (!hideResume) return client
        const request = client.request.bind(client)
        client.request = async (method, params, signal) => {
          const result = await request(method, params, signal)
          if (method !== 'initialize') return result
          const root = record(result)
          const agent = record(root?.agentCapabilities)
          const session = record(agent?.sessionCapabilities)
          if (session !== undefined) delete session.resume
          return result
        }
        return client
      },
    })
    try {
      const first = adapterFor(false)
      const firstAnswer = await adapterTurn(first, 'probe-adapter', [user(`Remember the codeword ${CODEWORD}. Reply only with OK.`)])
      await first.dispose()

      const second = adapterFor(true)
      const answer = await adapterTurn(second, 'probe-adapter', [
        user(`Remember the codeword ${CODEWORD}. Reply only with OK.`),
        assistant(firstAnswer),
        user('Which codeword did I ask you to remember? Reply only with the codeword.'),
      ])
      console.log(`[probe] adapter load answer: ${answer.slice(0, 120)}`)
      expect(answer).toContain(CODEWORD)
      expect(second.recovery()).toMatchObject({ source: 'load', outcome: 'restored' })
      await second.dispose()
    } finally {
      // The probe workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
      rmdirSync(directory)
    }
  })
})
