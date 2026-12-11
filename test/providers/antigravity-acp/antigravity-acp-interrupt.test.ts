/**
 * Interrupted turns keep their conversation. When the idle watchdog gives up on a silent agent, the
 * turn is not cancelled: it keeps working, and the harness's retry re-attaches to it and replays the
 * step from its first chunk. When this line does cut a turn short - the caller stops it, the retry never
 * comes, or the conversation moves on - it cancels the prompt and waits for the agent to confirm with
 * `stopReason: "cancelled"`, as ACP specifies. A confirmed session is parked and the next generation
 * continues it with a note about the interruption; only a session whose cancellation was never
 * confirmed fails closed and is rebuilt from DSH history. A message a person writes while the agent
 * works reaches the agent on the tool result it is waiting for.
 *
 * The idle budgets stored here are below the line's 30-second floor on purpose: the store writes what
 * it is given (only the parser and the settings route enforce the bounds), which keeps these tests fast.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  AntigravityAcpAdapter,
  ARRIVED_DURING_TURN_NOTE,
  FROM_DSH_LABEL,
  FROM_USER_LABEL,
  type AntigravityAcpAdapterOptions,
} from '../../../src/host/providers/antigravity-acp/adapter.ts'
import {
  canContinueInterrupted,
  fingerprintMessages,
  interruptionNotice,
  isDeliverableMessage,
  isHumanMessage,
} from '../../../src/host/providers/antigravity-acp/history.ts'
import { McpBridge } from '../../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { AntigravityAcpSessionStateStore } from '../../../src/host/providers/antigravity-acp/session-state.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import type { Message } from '../../../src/host/common/llm-compat.ts'

const SERVER = join(process.cwd(), 'test/providers/antigravity-acp/fixtures/interrupt-server.mjs')
const MODEL = 'gemini-4-carbon'

interface Space {
  dir: string
  serverState: string
  log: string
  pointers: string
  dispose(): void
}

function space(): Space {
  const dir = mkdtempSync(join(tmpdir(), 'acp-interrupt-test-'))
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

interface Line {
  adapter: AntigravityAcpAdapter
  settings: AntigravityAcpSettingsStore
  state: AntigravityAcpSessionStateStore
}

function lineFor(where: Space, overrides: Partial<AntigravityAcpAdapterOptions> = {}): Line {
  const settings = new AntigravityAcpSettingsStore(join(where.dir, 'settings.json'))
  const state = new AntigravityAcpSessionStateStore(where.pointers)
  const adapter = new AntigravityAcpAdapter({
    settings,
    sessionState: state,
    resolveLaunch: async () => ({ command: process.execPath, args: [SERVER, where.serverState, where.log] }),
    loadCatalog: async () => ({ models: [{ id: MODEL, name: 'Gemini 4 Carbon', efforts: [] }], synced: true }),
    ...overrides,
  })
  return { adapter, settings, state }
}

interface Request {
  method: string
  params: Record<string, unknown>
}

function requests(where: Space): Request[] {
  if (!existsSync(where.log)) return []
  return readFileSync(where.log, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Request)
}

function count(where: Space, method: string): number {
  return requests(where).filter((request) => request.method === method).length
}

/** Every prompt the agent received: its session and its text. */
function prompts(where: Space): Array<{ sessionId: string; text: string }> {
  return requests(where)
    .filter((request) => request.method === 'session/prompt')
    .map((request) => ({
      sessionId: String(request.params.sessionId),
      text: (request.params.prompt as Array<{ text?: string }>).map((block) => block.text ?? '').join('\n'),
    }))
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Generated {
  text: string
  callIds: string[]
}

async function generate(
  adapter: AntigravityAcpAdapter,
  sessionId: string,
  messages: readonly Message[],
  extra: Record<string, unknown> = {},
): Promise<Generated> {
  const generated: Generated = { text: '', callIds: [] }
  for await (const chunk of adapter.stream({ provider: 'antigravity-acp', model: MODEL, sessionId, messages, ...extra } as never)) {
    const record = chunk as StreamChunk
    if (record.type === 'text-delta') generated.text += record.text
    if (record.type === 'tool-call-delta') generated.callIds.push(String(record.id))
  }
  return generated
}

/** Start a generation and stop it as soon as the agent has said something. */
async function stopAfterFirstWord(adapter: AntigravityAcpAdapter, sessionId: string, messages: readonly Message[]): Promise<void> {
  const controller = new AbortController()
  const run = (async () => {
    for await (const chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: MODEL,
      sessionId,
      messages,
      signal: controller.signal,
    } as never)) {
      if ((chunk as StreamChunk).type === 'text-delta') controller.abort()
    }
  })()
  await expect(run).rejects.toThrow()
}

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (text: string): Message => ({ role: 'assistant', content: [{ type: 'text', text }] })
const injected = (text: string, kind: string): Message => ({ role: 'user', content: [{ type: 'text', text }], source: { kind } })
/** A message DSH delivers on its own, with the context form its producer stamps on it. */
const delivered = (text: string, kind: string, form: string): Message =>
  ({ role: 'user', content: [{ type: 'text', text }], source: { kind, form } } as unknown as Message)

const READ_FILE = { name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: {} } }

describe('an interrupted ACP turn keeps its conversation', () => {
  it('interrupts a timed-out turn nobody re-attaches to, then continues its session', async () => {
    const where = space()
    const { adapter, settings, state } = lineFor(where, { detachedTurnGraceMs: 50 })
    try {
      await settings.update({ streamIdleTimeoutMs: 200 })
      expect((await generate(adapter, 'dsh-timeout', [user('first')])).text).toBe('ok')

      const interrupted = [user('first'), assistant('ok'), user('HANG-timeout write the long document')]
      await expect(generate(adapter, 'dsh-timeout', interrupted)).rejects.toThrow(/idle timeout after 200ms/)
      await waitFor(() => count(where, 'session/cancel') === 1)

      // The same request again, after the grace period: it continues the session the agent holds.
      expect((await generate(adapter, 'dsh-timeout', interrupted)).text).toBe('ok')
      expect(count(where, 'session/new')).toBe(1)
      const last = prompts(where).at(-1)!
      expect(last.sessionId).toBe('s1')
      expect(last.text).toContain('[interrupted turn]')
      expect(last.text).toContain('no output from you for too long')
      expect(last.text).toContain('split the work into several smaller calls')
      // Nothing of the conversation is replayed: the agent has it.
      expect(last.text).not.toContain('first')
      expect(last.text).not.toContain('HANG-timeout')
      expect(adapter.recovery()).toMatchObject({ source: 'parked', outcome: 'restored' })
      await expect(state.readPending('dsh-timeout')).resolves.toBeUndefined()
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('continues the same session with the next message after the caller stops a turn', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      expect((await generate(adapter, 'dsh-stop', [user('first')])).text).toBe('ok')
      const stopped = [user('first'), assistant('ok'), user('HANG-stop investigate everything')]
      await stopAfterFirstWord(adapter, 'dsh-stop', stopped)
      await waitFor(() => count(where, 'session/cancel') === 1)

      // DSH keeps the partial answer of the stopped turn, then the person's next message.
      const output = await generate(adapter, 'dsh-stop', [...stopped, assistant('working'), user('second request')])
      expect(output.text).toBe('ok')
      expect(count(where, 'session/new')).toBe(1)
      const last = prompts(where).at(-1)!
      expect(last.sessionId).toBe('s1')
      expect(last.text).toContain('was stopped before it finished')
      expect(last.text).toContain('continues with the message below')
      expect(last.text).toContain('second request')
      expect(last.text).not.toContain('first')
      // The partial answer came from the agent itself; it is not echoed back to it.
      expect(last.text).not.toContain('working')
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('fails closed and rebuilds when the agent never confirms the cancellation', async () => {
    const where = space()
    const { adapter, settings } = lineFor(where, { cancelConfirmTimeoutMs: 300, detachedTurnGraceMs: 50 })
    try {
      await settings.update({ streamIdleTimeoutMs: 200 })
      expect((await generate(adapter, 'dsh-deaf', [user('first')])).text).toBe('ok')
      const interrupted = [user('first'), assistant('ok'), user('HANG-deaf DEAF write the long document')]
      await expect(generate(adapter, 'dsh-deaf', interrupted)).rejects.toThrow(/idle timeout/)
      await waitFor(() => count(where, 'session/cancel') >= 1)

      expect((await generate(adapter, 'dsh-deaf', interrupted)).text).toBe('ok')
      expect(count(where, 'session/new')).toBe(2)
      expect(prompts(where).at(-1)!.sessionId).toBe('s2')
      expect(prompts(where).at(-1)!.text).not.toContain('[interrupted turn]')
      expect(adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'interrupted' })
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('continues an interrupted session after the host restarts', async () => {
    const where = space()
    const interrupted = [user('first'), assistant('ok'), user('HANG-restart write the long document')]
    try {
      const first = lineFor(where, { detachedTurnGraceMs: 50 })
      try {
        await first.settings.update({ streamIdleTimeoutMs: 200 })
        expect((await generate(first.adapter, 'dsh-restart', [user('first')])).text).toBe('ok')
        await expect(generate(first.adapter, 'dsh-restart', interrupted)).rejects.toThrow(/idle timeout/)
        // Parking writes the interrupted pointer first and clears the uncertain marker second; a
        // restart between the two fails closed. Wait until both are on disk, read by a fresh store
        // the way the next host process would.
        await waitFor(async () => {
          const disk = new AntigravityAcpSessionStateStore(where.pointers)
          return (await disk.read('dsh-restart'))?.interrupted === 'timeout'
            && (await disk.readPending('dsh-restart')) === undefined
        })
        expect(await first.state.read('dsh-restart')).toMatchObject({ acpSessionId: 's1', covered: 3, interrupted: 'timeout' })
      } finally {
        await first.adapter.dispose()
      }

      const second = lineFor(where)
      try {
        expect((await generate(second.adapter, 'dsh-restart', interrupted)).text).toBe('ok')
        expect(count(where, 'session/new')).toBe(1)
        expect(count(where, 'session/resume')).toBe(1)
        const last = prompts(where).at(-1)!
        expect(last.sessionId).toBe('s1')
        expect(last.text).toContain('[interrupted turn]')
        expect(second.adapter.recovery()).toMatchObject({ source: 'resume', outcome: 'restored' })
        // The completed continuation replaces the interrupted pointer.
        await waitFor(async () => (await second.state.read('dsh-restart'))?.interrupted === undefined)
      } finally {
        await second.adapter.dispose()
      }
    } finally {
      where.dispose()
    }
  })
})

/** Retry a generation the way the harness does after an idle timeout, at most `attempts` times. */
async function withRetries(attempts: number, run: () => Promise<Generated>): Promise<{ result: Generated; timeouts: number }> {
  let timeouts = 0
  for (;;) {
    try {
      return { result: await run(), timeouts }
    } catch (error) {
      if (!/idle timeout/.test(String(error)) || timeouts + 1 >= attempts) throw error
      timeouts += 1
    }
  }
}

describe('a timed-out turn keeps working for the retry', () => {
  it('re-attaches the retry and replays the step from its first chunk', async () => {
    const where = space()
    const { adapter, settings, state } = lineFor(where)
    try {
      await settings.update({ streamIdleTimeoutMs: 400 })
      const messages = [user('SLOW-reattach-700 write the long document')]
      const { result, timeouts } = await withRetries(3, () => generate(adapter, 'dsh-reattach', messages))
      expect(timeouts).toBeGreaterThan(0)
      // The retry's answer is whole: what came before the silence, then what came after it.
      expect(result.text).toBe('BEFORE AFTER')
      // The agent was never cancelled and never asked again.
      expect(count(where, 'session/cancel')).toBe(0)
      expect(count(where, 'session/prompt')).toBe(1)
      // The finished turn is parked like any other, with no interruption on record.
      await waitFor(async () => (await state.read('dsh-reattach')) !== undefined)
      expect((await state.read('dsh-reattach'))?.interrupted).toBeUndefined()
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('picks up a turn that finished while nobody was attached', async () => {
    const where = space()
    const { adapter, settings } = lineFor(where)
    try {
      await settings.update({ streamIdleTimeoutMs: 200 })
      const messages = [user('SLOW-finished-400 write the long document')]
      await expect(generate(adapter, 'dsh-finished', messages)).rejects.toThrow(/idle timeout/)
      // The agent finishes while detached; the retry arrives afterwards.
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect((await generate(adapter, 'dsh-finished', messages)).text).toBe('BEFORE AFTER')
      expect(count(where, 'session/cancel')).toBe(0)
      expect(count(where, 'session/prompt')).toBe(1)
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('hands over a tool call the agent made after the silence', async () => {
    const where = space()
    const { adapter, settings } = lineFor(where)
    try {
      await settings.update({ streamIdleTimeoutMs: 400 })
      const request = user('SLOWTOOL-tool-700 read the file')
      const { result } = await withRetries(3, () => generate(adapter, 'dsh-slow-tool', [request], { tools: [READ_FILE] }))
      expect(result.text).toBe('BEFORE ')
      expect(result.callIds).toHaveLength(1)
      const callId = result.callIds[0]!

      const answered = await generate(adapter, 'dsh-slow-tool', [
        request,
        { role: 'assistant', content: [{ type: 'text', text: 'BEFORE ' }, { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }] } as never,
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: 'file body' }] }] } as never,
      ], { tools: [READ_FILE] })
      expect(answered.text).toBe('GOT=file body')
      expect(count(where, 'session/cancel')).toBe(0)
      expect(count(where, 'session/prompt')).toBe(1)
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('interrupts a detached turn when a new message arrives instead of a retry', async () => {
    const where = space()
    const { adapter, settings } = lineFor(where)
    try {
      await settings.update({ streamIdleTimeoutMs: 200 })
      const interrupted = [user('HANG-moved-on write the long document')]
      await expect(generate(adapter, 'dsh-moved-on', interrupted)).rejects.toThrow(/idle timeout/)
      expect(count(where, 'session/cancel')).toBe(0)

      const output = await generate(adapter, 'dsh-moved-on', [...interrupted, user('skip it, answer this instead')])
      expect(output.text).toBe('ok')
      expect(count(where, 'session/cancel')).toBe(1)
      expect(count(where, 'session/new')).toBe(1)
      const last = prompts(where).at(-1)!
      expect(last.sessionId).toBe('s1')
      expect(last.text).toContain('no output from you for too long')
      expect(last.text).toContain('continues with the message below')
      expect(last.text).toContain('skip it, answer this instead')
      expect(last.text).not.toContain('HANG-moved-on')
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('does not re-attach when a subagent finished in the meantime, and delivers its notice', async () => {
    const where = space()
    const { adapter, settings } = lineFor(where)
    try {
      await settings.update({ streamIdleTimeoutMs: 200 })
      const interrupted = [user('HANG-notice write the long document')]
      await expect(generate(adapter, 'dsh-notice-wake', interrupted)).rejects.toThrow(/idle timeout/)

      // Not a retry: the history grew by a notice the agent has to see.
      const notice = delivered('Background subagent researcher finished. Result: the codeword is HERON.', 'subagent-settled', 'notice')
      const output = await generate(adapter, 'dsh-notice-wake', [...interrupted, notice])
      expect(output.text).toBe('ok')
      expect(count(where, 'session/cancel')).toBe(1)
      expect(count(where, 'session/new')).toBe(1)
      const last = prompts(where).at(-1)!
      expect(last.sessionId).toBe('s1')
      expect(last.text).toContain('the codeword is HERON')
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })
})

describe('a message written while the agent works', () => {
  it('reaches the agent on the tool result it is waiting for', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const request = user('TOOL read the file')
      const first = await generate(adapter, 'dsh-steer', [request], { tools: [READ_FILE] })
      expect(first.callIds).toHaveLength(1)
      const callId = first.callIds[0]!

      const second = await generate(adapter, 'dsh-steer', [
        request,
        { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }] } as never,
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: 'file body' }] }] } as never,
        user('please also check the tests'),
        injected('Time sampled while preparing turn 1', 'time-context'),
      ], { tools: [READ_FILE] })

      expect(second.text).toContain('GOT=file body')
      expect(second.text).toContain(ARRIVED_DURING_TURN_NOTE)
      // In order, each under the label of who it is from: the next prompt would have carried both.
      expect(second.text).toContain(`${FROM_USER_LABEL}\nplease also check the tests\n${FROM_DSH_LABEL}\nTime sampled while preparing turn 1`)
      // Still one prompt: the message rode on the running turn instead of starting another.
      expect(count(where, 'session/prompt')).toBe(1)
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('delivers what DSH sends on its own - a subagent finishing, another agent, a reminder', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const request = user('TOOL read the file')
      const first = await generate(adapter, 'dsh-notices', [request], { tools: [READ_FILE] })
      const callId = first.callIds[0]!
      const second = await generate(adapter, 'dsh-notices', [
        request,
        { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }] } as never,
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: 'file body' }] }] } as never,
        delivered('Background subagent checker finished. Result: 17 + 25 = 42.', 'subagent-settled', 'notice'),
        delivered('Message from agent reviewer: the tests pass.', 'agent-message', 'relay'),
        injected('<system-reminder>progress nudge</system-reminder>', 'progress-updates-nudge'),
      ], { tools: [READ_FILE] })
      expect(second.text).toContain('GOT=file body')
      expect(second.text).toContain([
        ARRIVED_DURING_TURN_NOTE,
        FROM_DSH_LABEL, 'Background subagent checker finished. Result: 17 + 25 = 42.',
        FROM_DSH_LABEL, 'Message from agent reviewer: the tests pass.',
        FROM_DSH_LABEL, '<system-reminder>progress nudge</system-reminder>',
      ].join('\n'))
      // None of it is passed off as the user's words.
      expect(second.text).not.toContain(FROM_USER_LABEL)
      expect(count(where, 'session/prompt')).toBe(1)
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })

  it('leaves a tool result untouched when nothing arrived', async () => {
    const where = space()
    const { adapter } = lineFor(where)
    try {
      const request = user('TOOL read the file')
      const first = await generate(adapter, 'dsh-quiet', [request], { tools: [READ_FILE] })
      const callId = first.callIds[0]!
      const second = await generate(adapter, 'dsh-quiet', [
        request,
        { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }] } as never,
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: 'file body' }] }] } as never,
        // Bookkeeping with nothing to render reaches nobody, mid-turn or in the next prompt.
        injected('   ', 'tool-registry'),
      ], { tools: [READ_FILE] })
      expect(second.text).toBe('GOT=file body')
    } finally {
      await adapter.dispose()
      where.dispose()
    }
  })
})

describe('interruption helpers', () => {
  it('lets an interrupted session be asked for exactly what it already saw', () => {
    const messages = [user('first'), assistant('ok'), user('second')]
    const fingerprint = fingerprintMessages(messages, 0, 3)
    expect(canContinueInterrupted(messages, 3, fingerprint)).toBe(true)
    expect(canContinueInterrupted([...messages, user('third')], 3, fingerprint)).toBe(true)
    expect(canContinueInterrupted([user('first'), assistant('ok'), user('edited')], 3, fingerprint)).toBe(false)
    expect(canContinueInterrupted(messages.slice(0, 2), 3, fingerprint)).toBe(false)
  })

  it('delivers everything DSH appended except the agent\'s own answers and tool results', () => {
    expect(isDeliverableMessage(user('hello'))).toBe(true)
    expect(isDeliverableMessage(delivered('Background subagent x finished.', 'subagent-settled', 'notice'))).toBe(true)
    expect(isDeliverableMessage(delivered('hi', 'agent-message', 'relay'))).toBe(true)
    expect(isDeliverableMessage(injected('Time sampled', 'time-context'))).toBe(true)
    expect(isDeliverableMessage(injected('  ', 'tool-registry'))).toBe(false)
    expect(isDeliverableMessage(assistant('answer'))).toBe(false)
    expect(isDeliverableMessage({
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'r' }] }],
      source: { kind: 'tool' },
    })).toBe(false)
  })

  it('counts only what a person wrote as a human message', () => {
    expect(isHumanMessage(user('hello'))).toBe(true)
    expect(isHumanMessage({ role: 'user', content: [{ type: 'text', text: 'legacy' }] })).toBe(true)
    expect(isHumanMessage(injected('Time sampled', 'time-context'))).toBe(false)
    expect(isHumanMessage(injected('summary', 'compact-checkpoint'))).toBe(false)
    expect(isHumanMessage({
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'c1', content: [] }],
      source: { kind: 'tool' },
    })).toBe(false)
    expect(isHumanMessage(assistant('answer'))).toBe(false)
  })

  it('words the note for the cause and for what follows it', () => {
    expect(interruptionNotice('timeout', false)).toContain('split the work')
    expect(interruptionNotice('timeout', true)).not.toContain('split the work')
    expect(interruptionNotice('stopped', false)).toContain('Continue the task from where you stopped')
    expect(interruptionNotice('stopped', true)).toContain('continues with the message below')
  })

  it('refuses the calls an interrupted turn left waiting and keeps the bridge open', async () => {
    const bridge = new McpBridge([READ_FILE])
    try {
      const descriptor = await bridge.start()
      const headers = { 'content-type': 'application/json', authorization: descriptor.headers[0]!.value }
      const listed = await fetch(descriptor.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }).then((response) => response.json()) as { result: { tools: Array<{ name: string }> } }
      const name = listed.result.tools[0]!.name
      const call = fetch(descriptor.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } }),
      }).then((response) => response.json()) as Promise<{ result: { isError?: boolean; content: Array<{ text?: string }> } }>
      await waitFor(() => bridge.pendingCount === 1)

      bridge.refuseOutstanding('interrupted by the client')
      const answered = await call
      expect(answered.result.isError).toBe(true)
      expect(answered.result.content[0]?.text).toBe('interrupted by the client')
      expect(bridge.pendingCount).toBe(0)

      // The listener still answers: the session's tool list keeps pointing at it.
      const again = await fetch(descriptor.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      })
      expect(again.status).toBe(200)
    } finally {
      await bridge.close()
    }
  })
})
