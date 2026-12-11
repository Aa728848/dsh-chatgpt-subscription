/**
 * Live probe: does a turn the idle watchdog gives up on survive until the retry re-attaches?
 *
 * The agent sends nothing while the model writes one long tool call, which is exactly the silence the
 * idle watchdog cannot tell from a stuck agent. With a 3 s budget the model is asked to say one word
 * and then write an essay in a single tool call; every retry after a timeout must re-attach to the same
 * prompt, and the call must arrive whole - with no `session/cancel` and no second `session/prompt`.
 * The retries here are not capped at the harness's three: the point is what each re-attachment does.
 *
 * Run: PROBE_ANTIGRAVITY_REATTACH=1 npx vitest run --config scripts/vitest.probe.config.ts \
 *   scripts/probes/probe-antigravity-acp-reattach.probe.ts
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
import { AntigravityAcpSettingsStore } from '../../src/host/providers/antigravity-acp/settings.ts'

const enabled = process.env.PROBE_ANTIGRAVITY_REATTACH === '1'
const MODEL = 'gemini-4-neon'
const proxy = process.env.PROBE_PROXY
const env: Record<string, string> = proxy === undefined || proxy === ''
  ? {}
  : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }

const WRITE_FILE = {
  name: 'write_file',
  description: 'Write a text file in the workspace.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
  },
}

interface Attempt {
  text: string
  calls: Array<{ id: string; name: string; arguments: string }>
}

describe.skipIf(!enabled)('Antigravity ACP re-attachment', () => {
  it('keeps writing through idle timeouts and hands the whole tool call to the retry', async () => {
    const resolved = await resolveAcpBinary(null, { download: false })
    const binary = resolved.binary
    if (binary === undefined) throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity executable.')
    const directory = mkdtempSync(join(tmpdir(), 'acp-reattach-probe-'))
    const methods: string[] = []
    const settings = new AntigravityAcpSettingsStore(join(directory, 'settings.json'))
    await settings.update({ streamIdleTimeoutMs: 3_000 })
    const adapter = new AntigravityAcpAdapter({
      settings,
      resolveLaunch: async () => ({ command: binary.path, args: acpLaunchArgs(binary) }),
      loadCatalog: async () => ({ models: [{ id: MODEL, name: MODEL, efforts: [] }], synced: true }),
      spawnClient: (launched, cwd, handlers) => {
        const client = new AcpClient({ command: launched.command, args: launched.args, cwd, env }, handlers)
        const request = client.request.bind(client)
        client.request = async (method, params, signal) => {
          methods.push(method)
          return request(method, params, signal)
        }
        const notify = client.notify.bind(client)
        client.notify = (method, params) => {
          methods.push(method)
          notify(method, params)
        }
        return client
      },
    })
    const generate = async (messages: readonly unknown[]): Promise<Attempt> => {
      const attempt: Attempt = { text: '', calls: [] }
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: MODEL,
        sessionId: 'probe-reattach',
        messages,
        tools: [WRITE_FILE],
      } as never)) {
        const typed = chunk as StreamChunk
        if (typed.type === 'text-delta') attempt.text += typed.text
        if (typed.type === 'block-end' && typed.block.type === 'tool-call') {
          attempt.calls.push({ id: String(typed.block.id), name: typed.block.name, arguments: typed.block.arguments })
        }
      }
      return attempt
    }
    /** Retry after every idle timeout, the way the harness would, until the step completes. */
    const untilDone = async (messages: readonly unknown[]): Promise<{ result: Attempt; timeouts: number }> => {
      for (let timeouts = 0; ; timeouts += 1) {
        try {
          return { result: await generate(messages), timeouts }
        } catch (error) {
          if (!/idle timeout/.test(String(error)) || timeouts >= 60) throw error
        }
      }
    }
    const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }], source: { kind: 'user' } })
    const request = user([
      'First reply with the single word START.',
      'Then call write_file exactly once to save a 1000-word essay about the history of the printing press to essay.md,',
      'with the whole essay in that one call. Do not write anything else.',
    ].join(' '))
    try {
      const started = Date.now()
      const { result, timeouts } = await untilDone([request])
      const seconds = Math.round((Date.now() - started) / 1000)
      const content = (JSON.parse(result.calls[0]?.arguments ?? '{}') as { content?: string }).content ?? ''
      console.log(`[probe] ${timeouts} idle timeouts over ${seconds}s; retry text ${JSON.stringify(result.text.slice(0, 40))}; `
        + `tool calls ${result.calls.length}; essay ${content.length} chars / ${content.split(/\s+/).filter(Boolean).length} words`)
      console.log(`[probe] protocol: ${methods.join(',')}`)
      expect(timeouts).toBeGreaterThan(0)
      expect(result.calls).toHaveLength(1)
      expect(content.length).toBeGreaterThan(2_000)
      expect(methods.filter((method) => method === 'session/prompt')).toHaveLength(1)
      expect(methods).not.toContain('session/cancel')

      // Hand the result back: the same prompt continues to the end of the turn.
      const call = result.calls[0]!
      const closing = await untilDone([
        request,
        { role: 'assistant', content: [{ type: 'text', text: result.text }, { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: call.id, content: [{ type: 'text', text: 'Saved essay.md.' }] }] },
      ])
      const finished = closing.result
      console.log(`[probe] closing answer: ${JSON.stringify(finished.text.slice(0, 120))}`)
      expect(methods.filter((method) => method === 'session/prompt')).toHaveLength(1)
      expect(methods.filter((method) => method === 'session/new')).toHaveLength(1)
    } finally {
      await adapter.dispose()
      // The probe workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
      rmdirSync(directory)
    }
  })
})
