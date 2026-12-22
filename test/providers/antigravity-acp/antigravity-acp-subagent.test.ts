/**
 * The subagent backend: a whole agent in a child process, and the degradation
 * that has to happen on a harness without a `subagents` service.
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, registerAntigravityAcpSubagent } from '../../../src/host/providers/antigravity-acp/subagent.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'

const SERVER = `
let buffer = ''
process.stdin.setEncoding('utf8')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'initialize') { reply(request.id, { protocolVersion: 1, authMethods: [] }); continue }
    if (request.method === 'session/new') { reply(request.id, { sessionId: 's1' }); continue }
    if (request.method === 'session/prompt') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child answer' } } },
      }) + '\\n')
      reply(request.id, { stopReason: 'end_turn' })
      continue
    }
    reply(request.id, {})
  }
})
`

function harness(): { options: never; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'acp-subagent-test-'))
  const server = join(dir, 'server.mjs')
  writeFileSync(server, SERVER, 'utf8')
  const settings = new AntigravityAcpSettingsStore(join(dir, 'settings.json'))
  return {
    options: {
      resolveLaunch: async () => ({ command: process.execPath, args: [server] }),
      settings,
    } as never,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const PERMISSION_SERVER = String.raw`
let buffer = ''
let promptId = null
process.stdin.setEncoding('utf8')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
const notify = (params) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params }) + '\n')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') { reply(message.id, { protocolVersion: 1, authMethods: [] }); continue }
    if (message.method === 'session/new') { reply(message.id, { sessionId: 's1', configOptions: [] }); continue }
    if (message.method === 'session/set_config_option') { reply(message.id, {}); continue }
    if (message.method === 'session/prompt') {
      promptId = message.id
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: 900, method: 'session/request_permission',
        params: { sessionId: 's1', toolCall: { toolCallId: 'c1', title: 'run' }, options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }] },
      }) + '\n')
      continue
    }
    if (message.id === 900 && promptId !== null) {
      const outcome = (message.result && message.result.outcome) || {}
      notify({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERMISSION=' + (outcome.optionId || 'none') } } })
      reply(promptId, { stopReason: 'end_turn' })
      promptId = null
      continue
    }
    if (message.id !== undefined) reply(message.id, {})
  }
})
`

describe('Antigravity subagent provider', () => {
  it('advertises the one start-time capability it can honour', () => {
    const space = harness()
    try {
      const provider = createProvider(space.options)
      expect(provider.name).toBe('antigravity-acp')
      // `agentOptions` is claimed because a model and a thinking level are two
      // `session/set_config_option` calls. The rest stay false: ACP has no preset,
      // no output schema and no depth budget to enforce.
      expect(provider.capabilities).toEqual({ agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false })
      expect(provider.inheritsParentContext).toBe(false)
    } finally {
      space.dispose()
    }
  })

  it('runs one prompt in a child process and returns its text', async () => {
    const space = harness()
    try {
      const provider = createProvider(space.options)
      const run = await provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'do the thing' }] } as never)
      const result = await run.result
      expect(result.stopReason).toBe('completed')
      expect(result.output.map((block) => (block.type === 'text' ? block.text : '')).join('')).toContain('child answer')
      await run.dispose()
    } finally {
      space.dispose()
    }
  })

  it('refuses to start while the line is switched off', async () => {
    const space = harness()
    try {
      const settings = (space.options as { settings: AntigravityAcpSettingsStore }).settings
      await settings.update({ enabled: false })
      const provider = createProvider(space.options)
      // The registry outlives the switch, so this is the only gate between a
      // delegated task and a spawned `agy` process on a line the user turned off.
      await expect(provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'x' }] } as never))
        .rejects.toMatchObject({ failure: { code: 'ACP_DISABLED' } })
      await settings.update({ enabled: true })
      const run = await provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'do the thing' }] } as never)
      expect((await run.result).stopReason).toBe('completed')
      await run.dispose()
    } finally {
      space.dispose()
    }
  })

  it('refuses a switched-off line before it even resolves the executable', async () => {
    // The provider cannot unregister itself from the host's registry, so a disabled
    // line stays listed and refuses instead. What must never happen is a resolved
    // (let alone spawned) `agy` for a task the line will not run.
    const space = harness()
    try {
      const settings = (space.options as { settings: AntigravityAcpSettingsStore }).settings
      let launches = 0
      const provider = createProvider({
        resolveLaunch: async () => {
          launches += 1
          throw new Error('a disabled line must not resolve the executable')
        },
        settings,
      } as never)
      await settings.update({ enabled: false })
      await expect(provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'x' }] } as never))
        .rejects.toMatchObject({ failure: { code: 'ACP_DISABLED' } })
      expect(launches).toBe(0)
    } finally {
      space.dispose()
    }
  })

  it('reports a start failure as an error result rather than rejecting the run', async () => {
    const space = harness()
    try {
      const provider = createProvider({
        resolveLaunch: async () => { throw new Error('no agy') },
        settings: (space.options as { settings: AntigravityAcpSettingsStore }).settings,
      } as never)
      await expect(provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'x' }] } as never)).rejects.toThrow('no agy')
    } finally {
      space.dispose()
    }
  })
})

describe('registerAntigravityAcpSubagent', () => {
  it('registers when the host has a subagents service', () => {
    const registered: string[] = []
    const ctx = {
      get: (name: string) => (name === 'subagents'
        ? { registerProvider: (provider: { name: string }) => { registered.push(provider.name); return () => undefined } }
        : undefined),
      logger: { warn: vi.fn() },
    }
    const space = harness()
    try {
      const dispose = registerAntigravityAcpSubagent(ctx as never, space.options)
      expect(registered).toEqual(['antigravity-acp'])
      expect(typeof dispose).toBe('function')
    } finally {
      space.dispose()
    }
  })

  it('is a no-op on a host without a subagents service', () => {
    const ctx = { get: () => undefined, logger: { warn: vi.fn() } }
    const space = harness()
    try {
      expect(registerAntigravityAcpSubagent(ctx as never, space.options)).toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('does not take the plugin down when registration throws', () => {
    const ctx = {
      get: () => ({ registerProvider: () => { throw new Error('duplicate provider') } }),
      logger: { warn: vi.fn() },
    }
    const space = harness()
    try {
      expect(registerAntigravityAcpSubagent(ctx as never, space.options)).toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('runs standalone subagents under nativeToolPolicy cancel and answers native permissions by permissionPolicy', async () => {
    for (const [permissionPolicy, expectedChoice] of [['reject', 'deny-1'], ['allow', 'allow-1']] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'acp-sub-perm-'))
      const server = join(dir, 'server.mjs')
      writeFileSync(server, PERMISSION_SERVER, 'utf8')
      const settings = new AntigravityAcpSettingsStore(join(dir, 'settings.json'))
      await settings.update({ nativeToolPolicy: 'cancel', permissionPolicy })
      const provider = createProvider({
        resolveLaunch: async () => ({ command: process.execPath, args: [server] }),
        settings,
      })
      try {
        const run = await provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'inspect' }] } as never)
        const result = await run.result
        expect(result.stopReason).toBe('completed')
        expect(JSON.stringify(result.output)).toContain('PERMISSION=' + expectedChoice)
        await run.dispose()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})
