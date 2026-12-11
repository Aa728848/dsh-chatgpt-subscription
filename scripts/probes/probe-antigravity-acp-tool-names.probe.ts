/**
 * Live probe: which bridge tool names does the installed Antigravity ACP server accept?
 *
 * The agent renames every MCP tool to `mcp_<server>_<tool>` - with an extra 8-hex segment for each
 * later session of the same process - and drops, with only a line in its own log, every tool whose new
 * name breaks `^[a-zA-Z0-9_-]{1,64}$`. This probe opens four sessions on one agent process - two with a
 * raw server that exposes DSH's long names unchanged, then two with the real bridge - and reads the
 * agent's log for the tools it refused. No prompt is sent, so no model is called.
 *
 * Run: PROBE_ANTIGRAVITY_TOOL_NAMES=1 npx vitest run --config scripts/vitest.probe.config.ts \
 *   scripts/probes/probe-antigravity-acp-tool-names.probe.ts
 * Set PROBE_PROXY (for example http://127.0.0.1:7897) to send the agent's traffic through a proxy.
 */
import { describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { AcpClient } from '../../src/host/providers/antigravity-acp/acp-client.ts'
import { acpLaunchArgs, resolveAcpBinary } from '../../src/host/providers/antigravity-acp/binary.ts'
import { McpBridge, type BridgeDescriptor } from '../../src/host/providers/antigravity-acp/mcp-bridge.ts'

const enabled = process.env.PROBE_ANTIGRAVITY_TOOL_NAMES === '1'
const proxy = process.env.PROBE_PROXY
const env: Record<string, string> = proxy === undefined || proxy === ''
  ? {}
  : { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }
const LOG_DIR = join(homedir(), '.gemini', 'antigravity-cli', 'log')

const TOOLS: ToolSchema[] = [
  'read_file',
  'mcp__plugin_drawio_drawio__create_diagram',
  'mcp__plugin_drawio_drawio__create_semantic_diagram',
  'mcp__plugin_drawio_drawio__get_drawio_reference',
  'mcp__plugin_drawio_drawio__search_shapes',
].map((name) => ({ name, description: `probe tool ${name}`, parameters: { type: 'object', properties: {} } }))

/** A loopback MCP server that lists the tools under their DSH names, as the bridge used to. */
async function rawServer(): Promise<{ descriptor: BridgeDescriptor; close(): Promise<void> }> {
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
    request.on('end', () => {
      const message = body === '' ? {} : JSON.parse(body) as { id?: unknown; method?: string }
      if (message.id === undefined || message.id === null) {
        response.writeHead(202)
        response.end()
        return
      }
      const result = message.method === 'tools/list'
        ? { tools: TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })) }
        : message.method === 'initialize' || message.method === 'server/discover'
          ? { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'dsh-bridge', version: '1.0.0' } }
          : {}
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    descriptor: { name: 'dsh-bridge', type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer probe' }] },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/**
 * The agent's own log for this probe: named after its process id, or - when the launcher's id differs
 * from the server's - the only server log that saw exactly this probe's sessions.
 */
function probeLog(pid: number | undefined, since: number, sessions: number): string {
  const recent = readdirSync(LOG_DIR)
    .filter((file) => file.startsWith('acp-server-') && statSync(join(LOG_DIR, file)).mtimeMs >= since)
  const named = recent.find((file) => pid !== undefined && file.endsWith(`-${pid}.log`))
  if (named !== undefined) return join(LOG_DIR, named)
  const matching = recent.filter((file) =>
    readFileSync(join(LOG_DIR, file), 'utf8').split('Preloading 1 MCP servers').length - 1 === sessions)
  if (matching.length !== 1) throw new Error(`Cannot tell which agent log belongs to the probe: ${recent.join(', ')}`)
  return join(LOG_DIR, matching[0]!)
}

/** Refusal lines in one agent log, as the names the agent built. */
function refusedIn(path: string): string[] {
  const refused: string[] = []
  {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const match = /encountered invalid tool .*?: tool name (\S+) violates/.exec(line)
      if (match !== null) refused.push(match[1]!)
    }
  }
  return refused
}

describe.skipIf(!enabled)('Antigravity ACP tool names', () => {
  it('drops long raw names and accepts every name the bridge exposes, in a fresh and a reused process', async () => {
    const resolved = await resolveAcpBinary(null, { download: false })
    const binary = resolved.binary
    if (binary === undefined) throw new Error(resolved.diagnostics.error ?? 'No usable Antigravity executable.')
    const started = Date.now()
    const client = new AcpClient({ command: binary.path, args: acpLaunchArgs(binary), cwd: process.cwd(), env }, {})
    // Two raw servers: the agent adds its hash segment for a same-named server with a different
    // address, which is what every new bridge is.
    const raws = [await rawServer(), await rawServer()]
    const bridges = [new McpBridge(TOOLS), new McpBridge(TOOLS)]
    try {
      client.noteAgentCapabilities(await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-antigravity-tool-name-probe', version: '1.0.0' },
      }))
      // Sessions 1 and 2: DSH's names exactly as they are, on a fresh and then on a reused process.
      const pid = (client as unknown as { child?: { pid?: number } }).child?.pid
      await client.request('session/new', { cwd: process.cwd(), mcpServers: [raws[0]!.descriptor] })
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const fresh = refusedIn(probeLog(pid, started, 1))
      console.log(`[probe] raw names refused on a fresh process: ${fresh.join(', ') || 'none'}`)
      await client.request('session/new', { cwd: process.cwd(), mcpServers: [raws[1]!.descriptor] })
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const reused = refusedIn(probeLog(pid, started, 2)).slice(fresh.length)
      console.log(`[probe] raw names refused on a reused process: ${reused.join(', ') || 'none'}`)
      expect(fresh.length).toBeGreaterThan(0)
      expect(reused.length).toBeGreaterThan(fresh.length)

      // Sessions 3 and 4 on the same reused process: the bridge's names.
      for (const bridge of bridges) {
        await client.request('session/new', { cwd: process.cwd(), mcpServers: [await bridge.start()] })
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const log = probeLog(pid, started, 4)
      console.log(`[probe] agent log: ${log}`)
      const bridgeRefusals = refusedIn(log).slice(fresh.length + reused.length)
      console.log(`[probe] bridge names refused: ${bridgeRefusals.join(', ') || 'none'}`)
      expect(bridgeRefusals).toEqual([])
    } finally {
      await client.dispose()
      for (const raw of raws) await raw.close()
      for (const bridge of bridges) await bridge.close()
    }
  })
})
