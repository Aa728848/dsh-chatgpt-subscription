import { describe, expect, it } from 'vitest'
import { TaskEvidence, checkpointData, encodeCheckpoint, startsNewTask } from '../../src/host/runtime/compaction/task-evidence.ts'
import { CompactionHandoff } from '../../src/host/runtime/compaction/handoff.ts'
import { planIdleExpiryCompaction } from '../../src/host/runtime/compaction-gate.ts'
import { replaceCompactionInstruction, SHIPPED_INSTRUCTION_OPENING_V2 } from '../../src/host/infra/hub/compaction-prompt.ts'

const user = (text: string, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const action = (id: string, name: string, args: object, value: object = {}) => [
  { role: 'assistant', content: [{ id, type: 'tool-call', name, arguments: JSON.stringify(args) }] },
  { role: 'tool', toolCallId: id, value },
]

describe('local compaction task evidence', () => {
  it('works without TODOs, ignores automatic noise and keeps later user corrections', () => {
    const evidence = new TaskEvidence()
    const facts = evidence.collect({}, [user('Use the red theme'), user('Actually use green'),
      user('ignore me', 'todo-reminder'), user('system info', 'runtime-context'),
      ...action('1', 'edit', { file_path: 'theme.ts' }), ...action('2', 'win_bash', { command: 'npm test' }, { exitCode: 1 })])
    expect(facts.requests).toEqual(['Use the red theme', 'Actually use green'])
    expect(facts.files).toEqual(['theme.ts (tool returned)'])
    expect(facts.checks).toEqual([expect.stringContaining('exit 1')])
  })
  it.each(['新任务：生成清单', '换个话题，检查界面', 'New task: check settings', 'Новая задача: список'])('resets old evidence for %s', text => {
    const facts = new TaskEvidence().collect({}, [user('old'), ...action('a', 'edit', { path: 'old.ts' }),
      ...action('b', 'bash', { command: 'npm test' }, { exitCode: 1 }), user(text)])
    expect(facts).toEqual({ requests: [text], files: [], checks: [] })
  })
  it('does not infer a task switch from corrections, quotes or system traffic', () => {
    for (const message of [user('继续'), user('把标题改成新任务：'), user('> New task: examine this'),
      user('New task: example', 'agent-message'), user('新任务：检查', 'runtime-context'),
      { ...user('New task: ignore'), source: { kind: 'user', form: 'snapshot' } }]) {
      expect(startsNewTask(message)).toBe(false)
    }
  })
  it('a late TODO or progress claim cannot mark a failing command complete', () => {
    const facts = new TaskEvidence().collect({}, [
      ...action('t', 'bash', { command: 'npm run build' }, { exitCode: 2 }),
      ...action('a', 'todo_write', { todos: [{ content: 'build', status: 'completed' }] }),
      ...action('b', 'progress_update', { message: 'Everything passed' }),
    ])
    expect(facts.checks).toEqual([expect.stringMatching(/build .*exit 2$/)])
    expect(JSON.stringify(facts)).not.toContain('Everything passed')
  })
  it('refreshes a retried check but preserves other failures across continuation checkpoints', () => {
    const evidence = new TaskEvidence()
    const prior = evidence.collect({}, [user('fix build'), ...action('a', 'edit', { path: 'a.ts' }),
      ...action('b', 'bash', { command: 'npm run build' }, { exitCode: 2 }),
      ...action('c', 'bash', { command: 'npm test' }, { exitCode: 1 })])
    const retried = evidence.collect({}, [user('继续'), ...action('d', 'bash', { command: 'npm run build' }, { exitCode: 0 })], prior)
    expect(retried.checks).toEqual([expect.stringMatching(/test .*exit 1/), expect.stringMatching(/build .*exit 0/)])
    expect(retried.files).toEqual(prior.files)
    expect(retried.requests).toEqual(prior.requests)
    expect(evidence.collect({}, [user('Start another task')], retried)).toEqual({ requests: ['Start another task'], files: [], checks: [] })
  })
  it('keeps Code Mode evidence scoped to the selected outer calls and owning session', () => {
    const evidence = new TaskEvidence()
    const session = {}
    const exec = { agent: { session }, rootCallId: 'selected', name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' } }
    evidence.record(exec, {}, {})
    expect(evidence.inProgress(session)).toBe(true)
    evidence.record({ ...exec, rootCallId: 'tail', arguments: { input: '*** Add File: unseen.ts' } }, {}, {})
    evidence.record({ ...exec, name: 'win_bash', arguments: { command: 'npm test --token=hide-secret' } }, { value: { exitCode: 0 } }, {})
    expect(evidence.inProgress(session)).toBe(false)
    const messages = action('selected', 'code_run', {})
    expect(evidence.collect(session, messages)).toEqual({ requests: [], files: ['src/a.ts (tool returned)'], checks: [expect.stringMatching(/^test #[0-9a-f]+: exit 0$/)] })
    expect(evidence.collect({}, messages).checks).toEqual([])
    expect(evidence.collect({}, messages).files).toEqual([])
  })
  it('does not infer test success from prose, missing exit codes, or an orphan result', () => {
    const facts = new TaskEvidence().collect({}, [user('token=abc123'), ...action('1', 'bash', { command: 'npm test' }, { stdout: 'success' }),
      { role: 'tool', toolCallId: 'no-match', value: { exitCode: 0 } }])
    expect(facts.requests).toEqual(['[redacted]'])
    expect(facts.checks).toEqual([expect.stringContaining('exit unconfirmed')])
  })
  it('does not turn incidental output or a stale success report into a successful check', () => {
    const evidence = new TaskEvidence()
    const session = {}
    const tool = { agent: { session }, rootCallId: 'outer', name: 'bash' }
    evidence.record({ ...tool, arguments: { command: 'npm test' } }, { value: { exitCode: 1 } }, {})
    evidence.record({ ...tool, arguments: { command: 'echo test' } }, { value: { exitCode: 0 } }, {})
    evidence.record({ ...tool, name: 'todo_write' }, { value: { ok: true } }, {})
    expect(evidence.inProgress(session)).toBe(true)
    expect(evidence.collect(session, action('outer', 'code_run', {})).checks).toEqual([expect.stringContaining('exit 1')])
  })
  it('recognizes only the host checkpoint, never a quoted handoff', () => {
    const text = encodeCheckpoint({ requests: ['x'], files: [], checks: [], roll: 2 })
    const message = { ...user(''), content: [{ text }, { text: '</compacted-summary>' }] }
    expect(checkpointData(message)).toBeUndefined()
    expect(checkpointData({ ...message, source: { kind: 'compact-checkpoint' } })?.roll).toBe(2)
  })
  it('skips unsafe growth, preserves raw output and does not retry rejected summaries', async () => {
    const handoff = new CompactionHandoff(() => false)
    const msg = { ...user('fix tests'), id: 'initial' }
    const session = { eventAt: () => ({}), deriveEventMessage: () => msg }
    const engine = { ctx: { get: () => ({ measure: () => ({ nodes: [{ seq: 0, tokens: 260 }] }), estimateMessage: () => 250 }) } }
    const original = { summary: [{ type: 'text', text: 'ok' }], llmStreamCall: true, rawOutput: [] }
    expect(await handoff.summarize(engine, { session }, [msg], 0, () => original)).toBe(original)
    let calls = 0
    await expect(handoff.summarize(engine, { session }, [msg], 0, () => { calls++; throw new Error('aborted') })).rejects.toThrow('aborted')
    expect(calls).toBe(1)
  })
  it('bounds the summary target by the actual output cap, retaining the handoff', () => {
    const inputs = [user('fix tests'), user(SHIPPED_INSTRUCTION_OPENING_V2)]
    const updated = replaceCompactionInstruction(inputs, 'check build', undefined, 700)
    expect(updated[0]).toBe(inputs[0])
    expect(updated[1]!.content[0]!.text).toContain('700 tokens')
    expect(updated[1]!.content[0]!.text).toContain('check build')
  })
  it('only postpones optional idle compression and never overrides pending work', () => {
    const facts = { enabled: true, pendingWork: false, contextTokens: 120_000, contextWindow: 200_000,
      cacheTtlMs: 1_800_000, cacheRemainingMs: 160_000, cacheAlive: true, softRatio: 0.6 }
    expect(planIdleExpiryCompaction(facts)).toEqual({ kind: 'compact-now' })
    expect(planIdleExpiryCompaction({ ...facts, unfinishedWork: true })).toEqual({ kind: 'schedule', delayMs: 100_000 })
    expect(planIdleExpiryCompaction({ ...facts, unfinishedWork: true, pendingWork: true })).toEqual({ kind: 'none' })
  })
})
