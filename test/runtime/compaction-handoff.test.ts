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
  it('resets evidence only on actual user switches, independently of the summary lifecycle', () => {
    const handoff = new CompactionHandoff(() => false)
    const session = {}
    let event!: (owner: object, item: unknown) => void
    let removed = false
    const dispose = handoff.bindTaskBoundary({ on: (name: string, fn: typeof event) => {
      expect(name).toBe('session/event')
      event = fn
      return () => { removed = true }
    } })
    handoff.evidence.record({ agent: { session }, name: 'bash', arguments: { command: 'npm test' } }, { value: { exitCode: 1 } }, {})
    event(session, { type: 'user/message', data: user('New task: look here', 'runtime-context') })
    event(session, { type: 'user/message', data: user('继续') })
    expect(handoff.evidence.inProgress(session)).toBe(true)
    event(session, { type: 'user/message', data: user('新任务：修复登录') })
    expect(handoff.evidence.inProgress(session)).toBe(false)
    dispose()
    expect(removed).toBe(true)
  })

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
    // The unseen edit is still unverified, even though another call already passed a check.
    expect(evidence.inProgress(session)).toBe(true)
    const messages = action('selected', 'code_run', {})
    expect(evidence.collect(session, messages)).toEqual({ requests: [], files: ['src/a.ts (tool returned)'], checks: [expect.stringMatching(/^test #[0-9a-f]+: exit 0$/)] })
    expect(evidence.collect({}, messages).checks).toEqual([])
    expect(evidence.collect({}, messages).files).toEqual([])
  })
  it('keeps independent check failures across record order and clears only the same check in a later batch', () => {
    for (const failFirst of [true, false]) {
      const evidence = new TaskEvidence()
      const session = {}
      const record = (command: string, exitCode: number) =>
        evidence.record({ agent: { session }, rootCallId: 'batch', name: 'win_bash', arguments: { command } }, { value: { exitCode } }, {})
      if (failFirst) {
        record('npm test', 1)
        record('npm run typecheck', 0)
      } else {
        record('npm run typecheck', 0)
        record('npm test', 1)
      }
      expect(evidence.inProgress(session)).toBe(true)
      const checks = evidence.collect(session, action('batch', 'code_run', {})).checks
      expect(checks.filter(check => check.includes('exit 1'))).toHaveLength(1)
      expect(checks.filter(check => check.includes('exit 0'))).toHaveLength(1)
    }
    const evidence = new TaskEvidence()
    const session = {}
    const record = (rootCallId: string, command: string, exitCode: number, workdir = 'repo') =>
      evidence.record({ agent: { session }, rootCallId, name: 'win_bash', arguments: { command, workdir } }, { value: { exitCode } }, {})
    record('one', 'npm test', 1)
    record('two', 'npm run typecheck', 0)
    expect(evidence.inProgress(session)).toBe(true)
    record('three', 'npm test', 0, 'other-repo')
    expect(evidence.inProgress(session)).toBe(true)
    record('four', 'npm test', 0)
    expect(evidence.inProgress(session)).toBe(false)
    record('five', 'npm run typecheck', 1)
    record('six', 'npm test', 0)
    expect(evidence.inProgress(session)).toBe(true)
  })
  it('treats edits as unresolved across unrelated batches and resets only the named session on demand', () => {
    const evidence = new TaskEvidence()
    const session = {}
    const other = {}
    const edit = (target: object) =>
      evidence.record({ agent: { session: target }, rootCallId: 'edit', name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' } }, {}, {})
    edit(session)
    expect(evidence.inProgress(session)).toBe(true)
    expect(evidence.inProgress(other)).toBe(false)
    evidence.record({ agent: { session }, rootCallId: 'verify', name: 'win_bash', arguments: { command: 'npm test', workdir: 'repo' } }, { value: { exitCode: 0 } }, {})
    expect(evidence.inProgress(session)).toBe(true)
    edit(other)
    expect(evidence.inProgress(other)).toBe(true)
    expect(evidence.collect(session, [user('新任务：检查另一个仓库')])).toEqual({ requests: ['新任务：检查另一个仓库'], files: [], checks: [] })
    expect(evidence.inProgress(session)).toBe(true)
    evidence.reset(session)
    expect(evidence.inProgress(session)).toBe(false)
    expect(evidence.inProgress(other)).toBe(true)
    evidence.reset(other)
    expect(evidence.inProgress(other)).toBe(false)
  })
  it('merges outer observations without losing confirmed child evidence', () => {
    const evidence = new TaskEvidence()
    const session = {}
    const exec = { agent: { session }, rootCallId: 'outer', name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' } }
    evidence.record(exec, {}, {})
    evidence.record({ ...exec, name: 'win_bash', arguments: { command: 'npm test', workdir: 'repo' } }, { value: { exitCode: 0 } }, {})
    evidence.record({ ...exec, name: 'code_run', arguments: {} }, { isError: true }, {})
    const messages = action('outer', 'code_run', {}).map((message, index) => index === 1 ? { ...message, isError: true } : message)
    const facts = evidence.collect(session, messages)
    expect(facts.files).toEqual(['src/a.ts (tool returned)'])
    expect(facts.checks).toEqual(['code_run: failed', expect.stringContaining('exit 0')])
    expect(evidence.inProgress(session)).toBe(true)
    const confirmed = new TaskEvidence()
    const only = {}
    confirmed.record({ agent: { session: only }, rootCallId: 'same', name: 'win_bash', arguments: { command: 'npm test', workdir: 'repo' } }, { value: { exitCode: 0 } }, {})
    expect(confirmed.inProgress(only)).toBe(false)
    expect(confirmed.collect(only, action('same', 'win_bash', { command: 'npm test', workdir: 'repo' }, { stdout: 'no exit' })).checks)
      .toEqual([expect.stringMatching(/exit 0$/)])
    expect(confirmed.inProgress(only)).toBe(false)
  })
  it('keeps a newly failing check in a full window and chooses one deterministic failure label', () => {
    const evidence = new TaskEvidence()
    const session = {}
    const record = (command: string, result: object) =>
      evidence.record({ agent: { session }, rootCallId: 'batch', name: 'win_bash', arguments: { command } }, result, {})
    for (let i = 0; i < 16; i++) record('npm run typecheck --project ' + i, { value: { exitCode: 0 } })
    expect(evidence.inProgress(session)).toBe(false)
    record('npm test', { value: { exitCode: 1 } })
    expect(evidence.inProgress(session)).toBe(true)
    for (let i = 0; i < 20; i++) record('npm run typecheck --later ' + i, { value: { exitCode: 0 } })
    expect(evidence.inProgress(session)).toBe(true)
    const handoff = evidence.collect(session, action('batch', 'code_run', {}))
    expect(handoff.checks).toHaveLength(5)
    expect(handoff.checks).toContainEqual(expect.stringMatching(/^test .*: exit 1$/))

    const failures: object[] = [{ value: { exitCode: 1 } }, { value: { exitCode: 2 } }, { value: { exitCode: 0 }, isError: true }, { stdout: 'no exit' }]
    const snapshot = (order: readonly number[]) => {
      const sample = new TaskEvidence()
      const own = {}
      for (const index of order) sample.record({ agent: { session: own }, rootCallId: 'same', name: 'win_bash', arguments: { command: 'npm test', workdir: 'repo' } }, failures[index]!, {})
      return sample.collect(own, action('same', 'win_bash', { command: 'npm test', workdir: 'repo' })).checks
    }
    const baseline = snapshot([0, 1, 2, 3])
    expect(baseline).toEqual([expect.stringMatching(/: failed$/)])
    expect(snapshot([3, 2, 1, 0])).toEqual(baseline)
    expect(snapshot([1, 3, 0, 2])).toEqual(baseline)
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
    expect(planIdleExpiryCompaction({ ...facts, serverCompactionAvailable: true })).toEqual({ kind: 'none' })
    expect(planIdleExpiryCompaction({ ...facts, unfinishedWork: true })).toEqual({ kind: 'schedule', delayMs: 100_000 })
    expect(planIdleExpiryCompaction({ ...facts, unfinishedWork: true, pendingWork: true })).toEqual({ kind: 'none' })
  })
})
