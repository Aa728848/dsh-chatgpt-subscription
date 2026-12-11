/**
 * Live probe: does what DSH delivers while the agent works reach the agent?
 *
 * DSH splices a background subagent's completion notice into the conversation at the next step. On this
 * line the next step of a running turn is the answer to the tool call the agent is waiting for, so the
 * notice has to ride on that tool result - the agent never sees DSH's history otherwise. The probe has
 * the model call one tool, answers it with the notice of a subagent that "finished" meanwhile, and asks
 * the model for the codeword only that notice carries. One prompt throughout: nothing is re-sent.
 *
 * Run: PROBE_ANTIGRAVITY_ARRIVALS=1 npx vitest run --config scripts/vitest.probe.config.ts \
 *   scripts/probes/probe-antigravity-acp-arrivals.probe.ts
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

const enabled = process.env.PROBE_ANTIGRAVITY_ARRIVALS === '1'
const MODEL = 'gemini-4-neon'
const proxy = process.env.PROBE_PROXY
const env: Record<string, string> = proxy === undefined || proxy === ''
  ? {}
  : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }

const READ_FILE = {
  name: 'read_file',
  description: 'Read a text file in the workspace.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}

describe.skipIf(!enabled)('Antigravity ACP arrivals during a turn', () => {
  it('hands a subagent notice that arrives mid-turn to the agent on the tool result', async () => {
    const binary = (await resolveAcpBinary(null, { download: false })).binary
    if (binary === undefined) throw new Error('No usable Antigravity executable.')
    const directory = mkdtempSync(join(tmpdir(), 'acp-arrivals-probe-'))
    const methods: string[] = []
    const adapter = new AntigravityAcpAdapter({
      settings: new AntigravityAcpSettingsStore(join(directory, 'settings.json')),
      resolveLaunch: async () => ({ command: binary.path, args: acpLaunchArgs(binary) }),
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
    const generate = async (messages: readonly unknown[]): Promise<{ text: string; calls: Array<{ id: string; arguments: string }> }> => {
      const answer = { text: '', calls: [] as Array<{ id: string; arguments: string }> }
      for await (const chunk of adapter.stream({ provider: 'antigravity-acp', model: MODEL, sessionId: 'probe-arrivals', messages, tools: [READ_FILE] } as never)) {
        const typed = chunk as StreamChunk
        if (typed.type === 'text-delta') answer.text += typed.text
        if (typed.type === 'block-end' && typed.block.type === 'tool-call') answer.calls.push({ id: String(typed.block.id), arguments: typed.block.arguments })
      }
      return answer
    }
    try {
      const request = {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Call read_file once with path notes.txt. When its result comes back, reply with the codeword that reached you while the tool ran, and nothing else. If no codeword reached you, reply NONE.' }],
      }
      const first = await generate([request])
      expect(first.calls).toHaveLength(1)
      const call = first.calls[0]!
      const second = await generate([
        request,
        { role: 'assistant', content: [{ type: 'tool-call', id: call.id, name: 'read_file', arguments: call.arguments }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: call.id, content: [{ type: 'text', text: 'notes body' }] }] },
        {
          role: 'user',
          source: { kind: 'subagent-settled', form: 'notice' },
          content: [{ type: 'text', text: 'Background subagent researcher finished and will do no further work unless you send it more input. Result: the codeword is HERON-58.' }],
        },
      ])
      console.log(`[probe] answer after the tool result: ${JSON.stringify(second.text.slice(0, 200))}`)
      console.log(`[probe] protocol: ${methods.join(',')}`)
      expect(second.text).toContain('HERON-58')
      expect(methods.filter((method) => method === 'session/prompt')).toHaveLength(1)
    } finally {
      await adapter.dispose()
      for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
      rmdirSync(directory)
    }
  })
})
