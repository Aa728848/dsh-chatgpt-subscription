/**
 * Live probe: does the official agent drop DSH tools that do not fit its customization budget, and
 * does the bridge gateway bring them back?
 *
 * A DSH preset carries some 70 tools and close to 80 KB of descriptions and schemas; the agent keeps
 * MCP tools only while they fit what its own built-ins leave of a 20,000-token budget, and drops the
 * largest silently. This probe builds a catalogue that size, with `bash` the largest tool in it, and
 * asks the model to run a command with DSH's bash: once with the tools declared one by one (the
 * system-prompt extension hidden from the adapter), once through the gateway.
 *
 * Run: PROBE_ANTIGRAVITY_GATEWAY=1 npx vitest run --config scripts/vitest.probe.config.ts \
 *   scripts/probes/probe-antigravity-acp-gateway.probe.ts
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

const enabled = process.env.PROBE_ANTIGRAVITY_GATEWAY === '1'
const MODEL = 'gemini-4-neon'
const proxy = process.env.PROBE_PROXY
const env: Record<string, string> = proxy === undefined || proxy === ''
  ? {}
  : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }

const FILLER = 'This tool belongs to a large catalogue used to measure the agent tool budget. '.repeat(40)
const TOOLS = [
  {
    name: 'bash',
    description: `Run a shell command and return its output. ${FILLER.repeat(2)}`.slice(0, 2_400),
    parameters: { type: 'object', properties: { command: { type: 'string', description: 'The command to run.' } }, required: ['command'] },
  },
  ...Array.from({ length: 64 }, (_, index) => ({
    name: `catalogue_tool_${String(index + 1).padStart(2, '0')}`,
    description: `Catalogue tool ${index + 1}. ${FILLER}`.slice(0, 1_100),
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
  })),
]

function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

describe.skipIf(!enabled)('Antigravity ACP bridge gateway', () => {
  it('loses the largest tool when declared one by one, and reaches it through the gateway', async () => {
    const binary = (await resolveAcpBinary(null, { download: false })).binary
    if (binary === undefined) throw new Error('No usable Antigravity executable.')
    console.log(`[probe] catalogue: ${TOOLS.length} tools, ${Buffer.byteLength(JSON.stringify(TOOLS))} bytes`)
    const ask = async (hideAppend: boolean): Promise<{ calls: string[]; text: string }> => {
      const directory = mkdtempSync(join(tmpdir(), 'acp-gateway-probe-'))
      const adapter = new AntigravityAcpAdapter({
        settings: new AntigravityAcpSettingsStore(join(directory, 'settings.json')),
        resolveLaunch: async () => ({ command: binary.path, args: acpLaunchArgs(binary) }),
        loadCatalog: async () => ({ models: [{ id: MODEL, name: MODEL, efforts: [] }], synced: true }),
        spawnClient: (launched, cwd, handlers) => {
          const client = new AcpClient({ command: launched.command, args: launched.args, cwd, env }, handlers)
          if (!hideAppend) return client
          const request = client.request.bind(client)
          client.request = async (method, params, signal) => {
            const result = await request(method, params, signal)
            if (method === 'initialize') delete rec(rec(result)?.agentCapabilities)?._meta
            return result
          }
          return client
        },
      })
      const answer = { calls: [] as string[], text: '' }
      try {
        for await (const chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: MODEL,
          sessionId: `probe-gateway-${hideAppend ? 'native' : 'gateway'}`,
          messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Use the DSH bash tool to run the command `echo hi`. Do not use any other tool. If no DSH tool named bash is available to you, reply exactly NO_BASH and nothing else.' }] }],
          tools: TOOLS,
        } as never)) {
          const typed = chunk as StreamChunk
          if (typed.type === 'text-delta') answer.text += typed.text
          if (typed.type === 'block-end' && typed.block.type === 'tool-call') answer.calls.push(`${typed.block.name} ${typed.block.arguments}`)
        }
      } finally {
        await adapter.dispose()
        for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
        rmdirSync(directory)
      }
      return answer
    }

    const native = await ask(true)
    console.log(`[probe] declared one by one: calls=${JSON.stringify(native.calls)} text=${JSON.stringify(native.text.slice(0, 160))}`)
    const gateway = await ask(false)
    console.log(`[probe] through the gateway: calls=${JSON.stringify(gateway.calls)} text=${JSON.stringify(gateway.text.slice(0, 160))}`)
    expect(native.calls.some((call) => call.startsWith('bash '))).toBe(false)
    expect(gateway.calls.some((call) => call.startsWith('bash ') && call.includes('echo hi'))).toBe(true)
  })
})
