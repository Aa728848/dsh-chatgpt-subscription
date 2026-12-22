import { describe, expect, it, vi } from 'vitest'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { createProvider } from '../../../src/host/providers/antigravity-acp/subagent.ts'
import { McpBridge } from '../../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { AcpError, type AcpClient, type AcpClientHandlers } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { defaultAntigravityAcpSettings, type AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { AcpSessionStateStore } from '../../../src/host/providers/antigravity-acp/session-state.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
const start = { provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: 'main', messages: [user('first')] }
const next = { ...start, messages: [...start.messages, { ...user('ok'), role: 'assistant' }, user('next')] }
const tool = { name: 'read_file', parameters: { type: 'object' } }

type Frame = { method: string; params: Record<string, unknown>; signal?: AbortSignal | undefined }
type Handle = (frame: Frame, handlers: AcpClientHandlers) => unknown

function harness(handle?: Handle) {
  const settings = defaultAntigravityAcpSettings()
  const frames: Frame[] = []
  const location = { cwd: 'C:/project-A', command: 'mock' }
  let count = 0
  let spawns = 0
  const state = {
    read: async () => undefined, readPending: async () => undefined,
    begin: vi.fn(async () => {}), write: vi.fn(async () => {}), settle: vi.fn(async () => {}),
    clear: vi.fn(async () => {}), delete: vi.fn(async () => {}),
  }
  const adapter = new AntigravityAcpAdapter({
    settings: { read: async () => settings } as unknown as AntigravityAcpSettingsStore,
    sessionState: state as AcpSessionStateStore,
    loadCatalog: async () => undefined,
    resolveLaunch: async () => ({ command: location.command, args: [] }),
    cwd: () => location.cwd,
    spawnClient: (_launch, _cwd, handlers) => {
      spawns++
      return {
        alive: true, supportsSessionClose: true, supportsSessionResume: true,
        rebind(h: AcpClientHandlers) { handlers = h },
        notify(method: string, params: Record<string, unknown>) { frames.push({ method, params }) },
        dispose: async () => {},
        async request(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
          const frame = { method, params, signal }
          frames.push(frame)
          const reply = handle?.(frame, handlers)
          if (reply !== undefined) return reply
          if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
          if (method === 'session/new') return { sessionId: 's' + ++count }
          if (method === 'session/prompt') {
            handlers.onSessionUpdate?.(String(params.sessionId), { sessionUpdate: 'agent_message_chunk', content: 'ok' })
            return { stopReason: 'end_turn' }
          }
          return {}
        },
      } as unknown as AcpClient
    },
  })
  const run = async (input: object = start) => {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream(input as never)) chunks.push(chunk)
    return chunks
  }
  return { adapter, run, settings, location, state, spawns: () => spawns,
    calls: (method: string) => frames.filter(f => f.method === method).map(f => f.params) }
}

describe('ACP lifecycle invariants', () => {
  it('keeps nameless reports off the stream, refines identities by id and never waits for a status', async () => {
    let owner = ''
    const h = harness(({ method, params }, handlers) => {
      if (method === 'session/new') owner = (params.mcpServers as { name: string }[])[0]!.name
      if (method !== 'session/prompt') return
      return (async () => {
        const emit = (id: string, fields: object, sessionUpdate = 'tool_call') =>
          handlers.onSessionUpdate?.('s1', { sessionUpdate, toolCallId: id, ...fields })
        const options = [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }]
        for (let i = 0; i < 5; i++) {
          emit(`i${i}`, { kind: 'read', rawInput: { file_path: `private/${i}.png`, start_line: 0, end_line: 799 } })
        }
        emit('b', { rawInput: { arguments: { code: 'secret' } } })
        const answer = await handlers.onPermissionRequest?.('s1', { toolCall: { toolCallId: 'b', title: owner + ': read_file' }, options })
        expect(answer).toBe('allow')
        emit('i0', { name: 'view_file' }, 'tool_call_update')
        emit('i0', { status: 'completed' }, 'tool_call_update')
        expect(await handlers.onPermissionRequest?.('s1', { toolCall: { toolCallId: 'i1' }, options })).toBe('deny')
        handlers.onSessionUpdate?.('foreign', { sessionUpdate: 'tool_call', toolCallId: 'a', name: 'run_command' })
        handlers.onSessionUpdate?.('s1', { sessionUpdate: 'agent_message_chunk', content: 'ok' })
        return { stopReason: 'end_turn' }
      })()
    })
    try {
      h.settings.nativeToolPolicy = 'cancel'
      const result = await h.run({ ...start, tools: [tool] })
      expect(result.filter(c => c.type === 'text-delta').map(c => c.text)).toEqual(['ok'])
      expect(JSON.stringify(result)).not.toMatch(/private|secret/)
      expect(h.adapter.toolActivity()).toEqual({ bridge: 0, native: 1, unknown: 4, denied: 1, reads: 5 })
      await h.adapter.forgetConversations()
      expect(h.adapter.toolActivity()).toBeUndefined()
    } finally { await h.adapter.dispose() }
  })

  it('chooses cooperative guidance only with both grants and never leaks it into strict sessions', async () => {
    const h = harness()
    try {
      await h.run({ ...start, tools: [tool] })
      expect(JSON.stringify(h.calls('session/prompt')[0])).not.toContain('NOT available')
      h.settings.permissionPolicy = 'reject'
      await h.run({ ...next, tools: [tool] })
      expect(h.calls('session/new')).toHaveLength(2)
      expect(JSON.stringify(h.calls('session/prompt')[1])).toContain('NOT available')
    } finally { await h.adapter.dispose() }
  })

  it.each(['config', 'legacy', 'current', 'missing', 'rejected', 'unconfirmed', 'stale'] as const)('negotiates Auto once per session (%s)', async variant => {
    const mode = { id: 'mode', type: 'select', currentValue: variant === 'current' ? 'auto' : 'default', options: [{ value: 'auto' }] }
    const h = harness(({ method, params }) => {
      if (method === 'session/new') {
        if (variant === 'legacy') return { sessionId: 's1', modes: { currentModeId: 'default', availableModes: [{ id: 'auto' }] } }
        if (variant === 'missing') return { sessionId: 's1', configOptions: [{ ...mode, options: [{ value: 'auto-edit' }] }] }
        return { sessionId: 's1', configOptions: [mode] }
      }
      if (method !== 'session/set_config_option') return
      if (variant === 'stale' && params.configId === 'model') return { configOptions: [{ ...mode, options: [] }] }
      if (params.configId !== 'mode') return
      if (variant === 'rejected') throw new AcpError('mode not permitted', -32602)
      return { configOptions: [{ ...mode, currentValue: variant === 'unconfirmed' ? 'default' : 'auto' }] }
    })
    try {
      await h.run()
      await h.run(next)
      expect(h.calls('session/new')).toHaveLength(1)
      expect(h.calls('session/prompt')).toHaveLength(2)
      expect(h.calls('session/set_mode')).toEqual(variant === 'legacy' ? [{ sessionId: 's1', modeId: 'auto' }] : [])
      const requested = ['config', 'rejected', 'unconfirmed'].includes(variant)
      expect(h.calls('session/set_config_option').filter(p => p.configId === 'mode')).toEqual(requested
        ? [{ sessionId: 's1', configId: 'mode', value: 'auto' }] : [])
      const expected = ['missing', 'stale'].includes(variant) ? 'unavailable'
        : ['rejected', 'unconfirmed'].includes(variant) ? 'rejected' : 'active'
      expect(h.adapter.toolActivity()?.autoMode).toBe(expected)
    } finally { await h.adapter.dispose() }
  })

  it.each(['legacy', 'config'] as const)('distinguishes independent modes from withdrawn config when changing effort (%s)', async source => {
    const mode = { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] }
    const level = { id: 'thought_level', options: [{ value: 'high' }] }
    const h = harness(({ method, params }) => {
      if (method === 'session/new') return source === 'legacy'
        ? { sessionId: 's1', modes: { availableModes: [{ id: 'auto' }] } }
        : { sessionId: 's1', configOptions: [mode] }
      if (method === 'session/set_config_option' && params.configId === 'thought_level') return { configOptions: [level] }
    })
    try {
      await h.run()
      expect(h.adapter.toolActivity()?.autoMode).toBe('active')
      await h.run({ ...next, reasoningEffort: 'high' })
      expect(h.calls('session/new')).toHaveLength(1)
      expect(h.calls('session/set_mode')).toHaveLength(source === 'legacy' ? 1 : 0)
      expect(h.calls('session/set_config_option')).toContainEqual({ sessionId: 's1', configId: 'thought_level', value: 'high' })
      expect(h.adapter.toolActivity()?.autoMode).toBe(source === 'legacy' ? 'active' : 'unavailable')
    } finally { await h.adapter.dispose() }
  })

  it('never switches auxiliary or strict calls, and cannot park Auto into a default session', async () => {
    const h = harness(({ method }) => method === 'session/new'
      ? { sessionId: 's1', modes: { availableModes: [{ id: 'auto' }] } } : undefined)
    try {
      h.settings.nativeToolPolicy = 'cancel'
      await h.run()
      h.settings.nativeToolPolicy = 'allow'
      await h.run({ ...start, purpose: 'session-title' })
      expect(h.calls('session/set_mode')).toHaveLength(0)
      await h.run(next)
      expect(h.calls('session/set_mode')).toHaveLength(1)
      h.settings.autoMode = false
      await h.run({ ...next, messages: [...next.messages, { ...user('ok'), role: 'assistant' }, user('final')] })
      expect(h.calls('session/new')).toHaveLength(4)
      expect(h.calls('session/set_mode')).toHaveLength(1)
      expect(h.adapter.toolActivity()?.autoMode).toBeUndefined()
    } finally { await h.adapter.dispose() }
  })

  it('does not turn an abort or a broken transport into an Auto fallback prompt', async () => {
    for (const abort of [true, false]) {
      const owner = new AbortController()
      const h = harness(({ method }) => {
        if (method === 'session/new') return { sessionId: 's1', modes: { availableModes: [{ id: 'auto' }] } }
        if (method === 'session/set_mode') {
          if (abort) owner.abort()
          throw new AcpError('connection closed')
        }
      })
      try {
        await expect(h.run({ ...start, signal: owner.signal })).rejects.toMatchObject({
          code: abort ? 'ABORTED' : 'ACP_DISCONNECTED',
        })
        expect(h.calls('session/prompt')).toHaveLength(0)
      } finally { await h.adapter.dispose() }
    }
  })

  it('does not dispatch after caller cancellation during config', async () => {
    const cancel = new AbortController()
    const h = harness(({ method }) => { if (method === 'session/set_config_option') cancel.abort() })
    try {
      await expect(h.run({ ...start, signal: cancel.signal })).rejects.toMatchObject({ code: 'ABORTED' })
      await new Promise(resolve => setImmediate(resolve))
      expect(h.calls('session/prompt')).toHaveLength(0)
      expect(h.state.write).not.toHaveBeenCalled()
    } finally { await h.adapter.dispose() }
  })

  it.each(['refusal', 'unknown', 'max_turn_requests', undefined])('does not retain failed terminal %s', async stopReason => {
    const h = harness(({ method }) => method === 'session/prompt' ? { stopReason } : undefined)
    try {
      await expect(h.run()).rejects.toThrow()
      expect(h.state.write).not.toHaveBeenCalled()
      expect(h.calls('session/close')).toHaveLength(1)
    } finally { await h.adapter.dispose() }
  })

  it('steers only new input on capability evidence, without another tool call or cancellation', async () => {
    let finish!: (result: object) => void
    let prompts = 0
    const h = harness(({ method }, handlers) => {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { steering: {} } } }
      if (method !== 'session/prompt') return
      if (++prompts === 1) {
        handlers.onSessionUpdate?.('s1', { sessionUpdate: 'agent_message_chunk', content: 'ok' })
        return new Promise(resolve => { finish = resolve })
      }
      handlers.onSessionUpdate?.('s1', { sessionUpdate: 'agent_message_chunk', content: 'steered' })
      finish({ stopReason: 'end_turn' })
      return {}
    })
    const first = h.adapter.stream(start as never)[Symbol.asyncIterator]()
    try {
      await first.next()
      await first.next()
      const output = await h.run(next)
      expect(output.filter(c => c.type === 'text-delta').map(c => c.text)).toEqual(['steered'])
      expect(h.calls('session/new')).toHaveLength(1)
      expect(h.calls('session/cancel')).toEqual([])
      expect(h.calls('session/prompt')[1]?.prompt).toEqual([{ type: 'text', text: 'next' }])
    } finally {
      await first.return?.()
      await h.adapter.dispose()
    }
  })

  it('stops delegated setup and never starts a prompt after cancellation during model selection', async () => {
    const controller = new AbortController()
    const methods: string[] = []
    let controls: AbortSignal | undefined
    const provider = createProvider({
      settings: { read: async () => defaultAntigravityAcpSettings() } as unknown as AntigravityAcpSettingsStore,
      resolveLaunch: async () => ({ command: 'mock', args: [] }),
      spawnClient: () => ({
        alive: true, dispose: async () => {},
        async request(method: string, _params: unknown, signal?: AbortSignal) {
          methods.push(method)
          if (method === 'initialize') return { protocolVersion: 1 }
          if (method === 'session/new') return { sessionId: 'child' }
          if (method === 'session/set_config_option') { controls = signal; controller.abort() }
          return {}
        },
      }) as unknown as AcpClient,
    })
    const run = await provider.start({
      cwd: process.cwd(), prompt: [{ type: 'text', text: 'task' }], agentOptions: { model: 'm' }, signal: controller.signal,
    })
    try {
      expect((await run.result).stopReason).toBe('aborted')
      expect(controls?.aborted).toBe(true)
      expect(methods).not.toContain('session/prompt')
    } finally { await run.dispose() }
  })

  it('keeps a live user prompt independent of title and compaction work', async () => {
    let finish!: (result: object) => void
    let ready!: () => void
    const dispatched = new Promise<void>(resolve => { ready = resolve })
    const h = harness(({ method, params }) => {
      if (method !== 'session/prompt' || params.sessionId !== 's1') return
      ready()
      return new Promise(resolve => { finish = resolve })
    })
    const main = h.run()
    try {
      await dispatched
      await h.run({ ...start, purpose: 'session-title', tools: [tool] })
      await h.run({ ...start, purpose: 'compaction', tools: [tool] })
      expect(h.calls('session/cancel')).toEqual([])
      expect(h.calls('session/new').map(p => p.mcpServers)).toEqual([[], [], []])
      expect(h.calls('session/close')).toEqual([{ sessionId: 's2' }, { sessionId: 's3' }])
    } finally {
      finish({ stopReason: 'end_turn' })
      await main
      await h.adapter.dispose()
    }
  })

  it('binds the system prefix and tool catalogue only once in standard mode', async () => {
    const h = harness(({ method }) => method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {
      sessionCapabilities: { systemPrompt: {} }, mcpCapabilities: { http: true }, promptCapabilities: { image: true },
    } } : undefined)
    try {
      await h.run({ ...start, system: 'Be concise', tools: [tool] })
      await h.run({ ...next, system: 'Be concise', tools: [tool] })
      expect(h.calls('session/new')).toHaveLength(1)
      expect(JSON.stringify(h.calls('session/new')[0]?.systemPrompt)).toContain('dsh_call')
      expect(JSON.stringify(h.calls('session/prompt'))).not.toContain('Be concise')
      expect((await h.adapter.resolveModel(start.provider, start.model)).inputModalities).toEqual(['text', 'image'])
    } finally { await h.adapter.dispose() }
  })

  it('returns the delegated result before process EOF but lets disposal await cleanup', async () => {
    let release!: () => void
    const cleanup = new Promise<void>(resolve => { release = resolve })
    const dispose = vi.fn(() => cleanup)
    const calls: string[] = []
    const provider = createProvider({
      settings: { read: async () => defaultAntigravityAcpSettings() } as unknown as AntigravityAcpSettingsStore,
      resolveLaunch: async () => ({ command: 'mock', args: [] }),
      spawnClient: () => ({
        alive: true, dispose,
        async request(method: string) {
          calls.push(method)
          if (method === 'initialize') return { protocolVersion: 1 }
          if (method === 'session/new') return { sessionId: 'delegate' }
          return { stopReason: 'end_turn' }
        },
      }) as unknown as AcpClient,
    })
    const run = await provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'task' }] })
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(dispose).toHaveBeenCalledOnce()
      expect(calls.at(-1)).toBe('session/prompt')
    } finally { release(); await run.dispose() }
  })

  it('checks cancellation again after journaling but before the first prompt', async () => {
    const controller = new AbortController()
    const h = harness()
    h.state.begin.mockImplementation(async () => { controller.abort() })
    try {
      await expect(h.run({ ...start, signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' })
      expect(h.calls('session/prompt')).toEqual([])
      expect(h.state.settle).toHaveBeenCalledOnce()
      expect(h.state.write).not.toHaveBeenCalled()
    } finally { await h.adapter.dispose() }
  })

  it.each([-32603, -32002])('does not retry a post-dispatch error %i or reissue its pointer', async code => {
    const h = harness(({ method }) => { if (method === 'session/prompt') throw new AcpError('server fault', code) })
    try {
      const expected = code === -32603 ? 'ACP_RPC_ERROR' : 'ACP_SESSION_EXPIRED'
      await expect(h.run()).rejects.toMatchObject({ code: expected })
      const policy = h.adapter.providerRetryPolicy()
      if (policy.mode === 'normal') expect(policy.retryableCodes).not.toContain(expected)
      expect(h.state.write).not.toHaveBeenCalled()
      expect(h.state.settle).toHaveBeenCalledTimes(code === -32603 ? 0 : 1)
    } finally { await h.adapter.dispose() }
  })

  it('fails closed before session creation on an incompatible initialize response', async () => {
    const h = harness(({ method }) => method === 'initialize' ? { protocolVersion: 9 } : undefined)
    try {
      await expect(h.run()).rejects.toMatchObject({ code: 'ACP_METHOD_UNSUPPORTED' })
      expect(h.calls('session/new')).toEqual([])
    } finally { await h.adapter.dispose() }
  })

  it('does not create an unusable bridge on a non-HTTP agent', async () => {
    const h = harness(({ method }) => method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } } } : undefined)
    try {
      await expect(h.run({ ...start, tools: [tool] })).rejects.toMatchObject({ code: 'ACP_PROTOCOL_UNSUPPORTED' })
      expect(h.calls('session/new')).toEqual([])
    } finally { await h.adapter.dispose() }
  })

  it('does not retain bridge waiters between hundreds of incremental updates', async () => {
    const wait = vi.spyOn(McpBridge.prototype, 'waitForWork')
    const h = harness(({ method }, handlers) => {
      if (method !== 'session/prompt') return
      return (async () => {
        for (let i = 0; i < 300; i++) {
          await new Promise(resolve => setImmediate(resolve))
          handlers.onSessionUpdate?.('s1', { sessionUpdate: 'agent_message_chunk', content: 'x' })
        }
        return { stopReason: 'end_turn' }
      })()
    })
    try {
      const chunks = await h.run({ ...start, tools: [tool] })
      expect(chunks.filter(c => c.type === 'text-delta')).toHaveLength(300)
      expect(wait).not.toHaveBeenCalled()
    } finally { wait.mockRestore(); await h.adapter.dispose() }
  })

  it('resets occupancy on compaction without echoing native summaries or foreign updates', async () => {
    const h = harness(({ method }, handlers) => {
      if (method !== 'session/prompt') return
      handlers.onSessionUpdate?.('s1', { sessionUpdate: 'usage_update', used: 123, size: 1000 })
      handlers.onSessionUpdate?.('s1', { sessionUpdate: 'compaction_summary_chunk', content: 'private summary' })
      handlers.onSessionUpdate?.('s1', { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'completed' })
      handlers.onSessionUpdate?.('s2', { sessionUpdate: 'agent_message_chunk', content: 'foreign' })
    })
    try {
      const chunks = await h.run()
      expect(h.calls('initialize')[0]).toMatchObject({ clientCapabilities: { session: { compaction: {} } } })
      expect(chunks.filter(c => c.type === 'text-delta').map(c => c.text)).toEqual(['ok'])
      expect(h.adapter.occupancy()).toBeUndefined()
    } finally { await h.adapter.dispose() }
  })

  it('denies unqualified or nameless calls in strict mode and cancels foreign requests', async () => {
    const outcomes: unknown[] = []
    let owner = ''
    const h = harness(({ method, params }, handlers) => {
      if (method === 'session/new') owner = (params.mcpServers as { name: string }[])[0]!.name
      if (method !== 'session/prompt') return
      return (async () => {
        const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]
        for (const toolCall of [{}, { name: 'call_mcp_tool' }, { name: 'mcp_' + owner + '_unlisted' }, { name: 'mcp_dsh-bridge_read_file' }, { name: 'mcp_' + owner + '_read_file' }]) {
          outcomes.push(await handlers.onPermissionRequest?.('s1', { toolCall, options }))
        }
        outcomes.push(await handlers.onPermissionRequest?.('s2', { toolCall: { name: 'mcp_' + owner + '_read_file' }, options }))
        return { stopReason: 'end_turn' }
      })()
    })
    try {
      h.settings.nativeToolPolicy = 'cancel'
      await h.run({ ...start, tools: [tool] })
      expect(outcomes).toEqual(['no', 'no', 'no', 'no', 'yes', undefined])
    } finally { await h.adapter.dispose() }
  })

  it('joins simultaneous identical title work, but neither reuses its result nor confuses later work', async () => {
    const h = harness()
    const request = { ...start, purpose: 'session-title', system: 'make a title' }
    try {
      const [one, two] = await Promise.all([h.run(request), h.run(request)])
      expect(one).toEqual(two)
      expect(h.calls('session/new')).toHaveLength(1)
      await h.run(request)
      expect(h.calls('session/new')).toHaveLength(2)
      expect(h.calls('initialize')).toHaveLength(1)
    } finally { await h.adapter.dispose() }
  })

  it('does not resume an old system prompt even on a matching DSH prefix', async () => {
    const h = harness()
    try {
      await h.run({ ...start, system: 'A' })
      await h.run({ ...next, system: 'B' })
      expect(h.calls('session/new')).toHaveLength(2)
      expect(h.calls('session/prompt')[1]?.prompt).toContainEqual({ type: 'text', text: '[system]\nB' })
    } finally { await h.adapter.dispose() }
  })

  it.each(['cwd', 'command'] as const)('isolates session and idle processes when %s changes', async field => {
    const h = harness()
    try {
      await h.run()
      h.location[field] += '-new'
      await h.run(next)
      expect(h.calls('session/new')).toHaveLength(2)
      expect(h.spawns()).toBe(2)
    } finally { await h.adapter.dispose() }
  })

  it('does not attach unrelated anonymous callers even with identical prefixes', async () => {
    const h = harness()
    try {
      await h.run({ ...start, sessionId: undefined })
      await h.run({ ...next, sessionId: undefined })
      expect(h.calls('session/new')).toHaveLength(2)
      expect(h.state.begin).not.toHaveBeenCalled()
    } finally { await h.adapter.dispose() }
  })

  it('enforces disabled status on execution, not just listModels', async () => {
    const h = harness()
    h.settings.enabled = false
    try {
      await expect(h.run()).rejects.toMatchObject({ code: 'ACP_DISABLED' })
      expect(h.spawns()).toBe(0)
    } finally { await h.adapter.dispose() }
  })

  it('negotiates standard system prompts and sends no tools for an auxiliary request', async () => {
    const h = harness(({ method }) => method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { systemPrompt: {} } } } : undefined)
    try {
      await h.run({ ...start, purpose: 'session-title', system: 'Use a short title', tools: [tool] })
      expect(h.calls('session/new')[0]).toMatchObject({ mcpServers: [], systemPrompt: { mode: 'append', content: [{ text: 'Use a short title' }] } })
      expect(JSON.stringify(h.calls('session/prompt'))).not.toContain('Use a short title')
    } finally { await h.adapter.dispose() }
  })
})
