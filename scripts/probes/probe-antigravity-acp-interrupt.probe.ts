/**
 * Live probe: what does the installed Antigravity ACP server do with `session/cancel`?
 *
 * The adapter keeps an interrupted conversation only because ACP promises two things: the agent
 * answers the cancelled `session/prompt` with `stopReason: "cancelled"`, and the session stays usable,
 * with its context, for the next prompt. The first case checks both on the raw protocol; the second
 * drives the adapter through a caller stop and checks that the next message continues the same session.
 *
 * Run: PROBE_ANTIGRAVITY_INTERRUPT=1 npx vitest run --config scripts/vitest.probe.config.ts \
 *   scripts/probes/probe-antigravity-acp-interrupt.probe.ts
 * Set PROBE_PROXY (for example http://127.0.0.1:7897) to send the agent's traffic through a proxy.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { AntigravityAcpAdapter } from '../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpClient } from '../../src/host/providers/antigravity-acp/acp-client.ts'
import { acpLaunchArgs, resolveAcpBinary } from '../../src/host/providers/antigravity-acp/binary.ts'
import { AntigravityAcpSessionStateStore } from '../../src/host/providers/antigravity-acp/session-state.ts'
import { AntigravityAcpSettingsStore } from '../../src/host/providers/antigravity-acp/settings.ts'

const enabled = process.env.PROBE_ANTIGRAVITY_INTERRUPT === '1'
const CODEWORD = 'AURORA-731'
const MODEL = 'gemini-4-neon'
const LONG_TASK = 'Count from 1 to 300, one number per line, and write nothing else.'
const ASK_CODEWORD = 'Which codeword did I ask you to remember? Reply only with the codeword.'

const proxy = process.env.PROBE_PROXY
const env: Record<string, string> = proxy === undefined || proxy === ''
  ? {}
  : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }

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

async function launch(): Promise<{ command: string; args: string[] }> {
  const resolved = await resolveAcpBinary(null, { download: false })
  const binary = resolved.binary
  if (binary === undefined) throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity executable.')
  return { command: binary.path, args: acpLaunchArgs(binary) }
}

describe.skipIf(!enabled)('Antigravity ACP interruption', () => {
  it('confirms a cancellation and keeps the session usable with its context', async () => {
    const { command, args } = await launch()
    const updates: Array<{ sessionId: string; update: Record<string, unknown> }> = []
    const client = new AcpClient({ command, args, cwd: process.cwd(), env }, {
      onSessionUpdate: (sessionId, update) => updates.push({ sessionId, update }),
    })
    try {
      client.noteAgentCapabilities(await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-antigravity-interrupt-probe', version: '1.0.0' },
      }))
      const created = record(await client.request('session/new', { cwd: process.cwd(), mcpServers: [] }))
      const sessionId = String(created?.sessionId ?? '')
      expect(sessionId).not.toBe('')

      const answer = async (text: string): Promise<string> => {
        const from = updates.length
        await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
        return updates.slice(from)
          .filter((entry) => entry.update.sessionUpdate === 'agent_message_chunk')
          .map((entry) => chunkText(entry.update))
          .join('')
      }
      expect(await answer(`Remember the codeword ${CODEWORD}. Reply only with OK.`)).toContain('OK')

      const from = updates.length
      const long = client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: LONG_TASK }] })
      const started = Date.now()
      while (updates.length === from && Date.now() - started < 60_000) await new Promise((resolve) => setTimeout(resolve, 50))
      const before = updates.slice(from).filter((entry) => entry.update.sessionUpdate === 'agent_message_chunk').map((entry) => chunkText(entry.update)).join('')
      const cancelledAt = Date.now()
      client.notify('session/cancel', { sessionId })
      const settled = record(await long)
      const confirmMs = Date.now() - cancelledAt
      console.log(`[probe] stopReason=${String(settled?.stopReason)} after ${confirmMs} ms; output before cancel: ${JSON.stringify(before.slice(0, 60))}`)
      expect(settled?.stopReason).toBe('cancelled')

      const codeword = await answer(ASK_CODEWORD)
      console.log(`[probe] codeword after cancel: ${codeword.slice(0, 80)}`)
      expect(codeword).toContain(CODEWORD)

      const recalled = await answer('Before my previous question, what was the task you were working on when you were stopped? Answer in one short sentence.')
      console.log(`[probe] interrupted task as the agent remembers it: ${recalled.slice(0, 200)}`)
    } finally {
      await client.dispose()
    }
  })

  it('continues the same session after the adapter is stopped mid-answer', async () => {
    const { command, args } = await launch()
    const directory = mkdtempSync(join(tmpdir(), 'acp-interrupt-probe-'))
    const methods: string[] = []
    const state = new AntigravityAcpSessionStateStore(join(directory, 'state.json'))
    const adapter = new AntigravityAcpAdapter({
      settings: new AntigravityAcpSettingsStore(join(directory, 'settings.json')),
      sessionState: state,
      resolveLaunch: async () => ({ command, args }),
      loadCatalog: async () => ({ models: [{ id: MODEL, name: MODEL, efforts: [] }], synced: true }),
      spawnClient: (launched, cwd, handlers) => {
        const client = new AcpClient({ command: launched.command, args: launched.args, cwd, env }, handlers)
        const request = client.request.bind(client)
        client.request = async (method, params, signal) => {
          methods.push(method)
          return request(method, params, signal)
        }
        return client
      },
    })
    const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }], source: { kind: 'user' } })
    const assistant = (text: string) => ({ role: 'assistant' as const, content: [{ type: 'text' as const, text }] })
    const run = async (messages: readonly unknown[], signal?: AbortSignal, stopOnFirstOutput?: AbortController): Promise<string> => {
      let text = ''
      for await (const chunk of adapter.stream({ provider: 'antigravity-acp', model: MODEL, sessionId: 'probe-interrupt', messages, ...(signal ? { signal } : {}) } as never)) {
        const typed = chunk as StreamChunk
        if (typed.type === 'text-delta') text += typed.text
        if ((typed.type === 'text-delta' || typed.type === 'reasoning-delta') && stopOnFirstOutput !== undefined) stopOnFirstOutput.abort()
      }
      return text
    }
    try {
      const first = await run([user(`Remember the codeword ${CODEWORD}. Reply only with OK.`)])
      const stopper = new AbortController()
      const stopped = [user(`Remember the codeword ${CODEWORD}. Reply only with OK.`), assistant(first), user(LONG_TASK)]
      await expect(run(stopped, stopper.signal, stopper)).rejects.toThrow()
      const deadline = Date.now() + 30_000
      while ((await state.read('probe-interrupt'))?.interrupted !== 'stopped' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect((await state.read('probe-interrupt'))?.interrupted).toBe('stopped')

      const answer = await run([...stopped, assistant('1'), user(ASK_CODEWORD)])
      console.log(`[probe] adapter answer after stop: ${answer.slice(0, 120)}; methods: ${methods.join(',')}`)
      expect(answer).toContain(CODEWORD)
      expect(adapter.recovery()).toMatchObject({ source: 'parked', outcome: 'restored' })
      expect(methods.filter((method) => method === 'session/new')).toHaveLength(1)
    } finally {
      await adapter.dispose()
      // The probe workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
      rmdirSync(directory)
    }
  })
})
