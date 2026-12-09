import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyCommand, applyResult, supervisorProjection } from '../../src/host/runtime/supervisor/projection.ts'
import { createSupervisorTool } from '../../src/host/runtime/supervisor/tool.ts'
import { emptySupervisorState, type SupervisorCommand, type SupervisorState } from '../../src/host/runtime/supervisor/types.ts'

const exec = { agent: { session: { id: 's1' } }, signal: new AbortController().signal } as never
const roots: string[] = []

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-supervisor-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    for (const entry of readdirSync(root)) rmSync(join(root, entry))
    rmdirSync(root)
  }
})

function createTool(
  stateOf: () => SupervisorState,
  root: string,
  runCommand: (input: { command: string; workdir?: string }) => Promise<{ exitCode: number; output: string }> = async () => ({ exitCode: 0, output: '' }),
) {
  return createSupervisorTool({
    stateOf,
    runCommand: async input => await runCommand(input),
    resolveArtifactPath: async ({ path }) => resolve(root, path),
  })
}

async function run(tool: ReturnType<typeof createSupervisorTool>, state: SupervisorState, command: SupervisorCommand) {
  const value = await tool.execute!(command as never, exec) as {
    data: { state: unknown; acceptance?: unknown; fingerprint?: string; manualConfirmationCode?: string }
  }
  const intent = applyCommand(state, command, 1)
  const next = value.data.acceptance === undefined ? intent : applyResult(intent, { ok: true, data: value.data })
  return { value, next, fingerprint: value.data.fingerprint }
}

const contract: SupervisorCommand = { action: 'contract', goal: 'g', deliverable: 'd', acceptance: 'a', constraints: [], budget: {} }
const action: SupervisorCommand = {
  action: 'action', actionText: 'write a file', basis: 'b', expectedArtifact: 'file exists',
  toolRequirements: ['fs'], stopWhen: 'once', alternative: 'use another path',
}

async function reportedState(
  tool: ReturnType<typeof createSupervisorTool>,
  state: SupervisorState,
  setState: (next: SupervisorState) => void,
  path: string,
  hash?: string,
) {
  state = (await run(tool, state, contract)).next
  setState(state)
  const started = await run(tool, state, action)
  state = started.next
  setState(state)
  const reported = await run(tool, state, {
    action: 'report', fingerprint: started.fingerprint, summary: 'written',
    artifacts: [{ path, ...(hash === undefined ? {} : { hash }) }],
  })
  return { state: reported.next, fingerprint: started.fingerprint as string }
}

describe('supervisor tool', () => {
  it('registers an Action and reports its fingerprint', async () => {
    let state = emptySupervisorState()
    const tool = createTool(() => state, workspace())
    state = (await run(tool, state, contract)).next
    const started = await run(tool, state, action)
    expect(started.fingerprint).toBeTruthy()
    expect(started.next.open).toContain(started.fingerprint)
    expect(started.next.actionCount).toBe(1)
  })

  it('verifies a real Artifact hash and keeps manual acceptance human-owned', async () => {
    const root = workspace()
    const path = join(root, 'proof.txt')
    writeFileSync(path, 'ok')
    const hash = createHash('sha256').update('ok').digest('hex')
    let state = emptySupervisorState()
    const tool = createTool(() => state, root)
    state = (await reportedState(tool, state, next => { state = next }, path, hash)).state
    const artifact = await run(tool, state, { action: 'accept', kind: 'artifact', path })
    expect(artifact.value.data.acceptance).toMatchObject({ kind: 'artifact', status: 'pass' })
    state = artifact.next
    const manual = await run(tool, state, { action: 'accept', kind: 'manual' })
    expect(manual.value.data.acceptance).toMatchObject({ status: 'pending' })
    expect(manual.value.data.manualConfirmationCode).toBeTruthy()
    expect(manual.value.data).not.toHaveProperty('state')
    state = manual.next
    expect(state.manualConfirmationCode).toBe(manual.value.data.manualConfirmationCode)
    await expect(tool.execute!({ action: 'confirm', pass: true } as never, exec)).rejects.toThrow('invalid arguments')
    const confirmed = supervisorProjection().apply(state, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `supervisor confirm ${manual.value.data.manualConfirmationCode} pass` }] },
    })
    expect(confirmed.acceptance?.status).toBe('pass')
  })

  it('rejects missing files and mismatched Artifact hashes', async () => {
    const root = workspace()
    let state = emptySupervisorState()
    const tool = createTool(() => state, root)
    state = (await run(tool, state, contract)).next
    const started = await run(tool, state, action)
    state = started.next
    await expect(run(tool, state, {
      action: 'report', fingerprint: started.fingerprint, summary: 'missing', artifacts: [{ path: 'missing.txt' }],
    })).rejects.toThrow('not an existing file')
    writeFileSync(join(root, 'proof.txt'), 'ok')
    await expect(run(tool, state, {
      action: 'report', fingerprint: started.fingerprint, summary: 'wrong hash', artifacts: [{ path: 'proof.txt', hash: '0'.repeat(64) }],
    })).rejects.toThrow('hash does not match')
  })

  it('rechecks the latest reported hash when an Artifact path is updated', async () => {
    const root = workspace()
    const path = join(root, 'proof.txt')
    writeFileSync(path, 'v1')
    let state = emptySupervisorState()
    const tool = createTool(() => state, root)
    state = (await reportedState(tool, state, next => { state = next }, path, createHash('sha256').update('v1').digest('hex'))).state
    const reopened = await run(tool, state, action)
    state = reopened.next
    writeFileSync(path, 'v2')
    const updated = await run(tool, state, {
      action: 'report', fingerprint: reopened.fingerprint, summary: 'updated',
      artifacts: [{ path, hash: createHash('sha256').update('v2').digest('hex') }],
    })
    state = updated.next
    expect(state.artifacts).toHaveLength(2)
    const accepted = await run(tool, state, { action: 'accept', kind: 'artifact', path })
    expect(accepted.value.data.acceptance).toMatchObject({ status: 'pass' })
  })

  it('runs command acceptance only after reported progress', async () => {
    const root = workspace()
    const path = join(root, 'proof.txt')
    writeFileSync(path, 'ok')
    let state = emptySupervisorState()
    const calls: { command: string; workdir?: string }[] = []
    const tool = createTool(() => state, root, async ({ command, workdir }) => {
      calls.push({ command, workdir })
      return { exitCode: 0, output: 'test passed' }
    })
    state = applyCommand(emptySupervisorState(), contract, 1)
    await expect(run(tool, state, {
      action: 'accept', kind: 'command', command: 'npm test', workdir: '/tmp',
    })).rejects.toThrow('reported progress')
    state = emptySupervisorState()
    state = (await reportedState(tool, emptySupervisorState(), next => { state = next }, path)).state
    const result = await run(tool, state, { action: 'accept', kind: 'command', command: 'npm test', workdir: '/tmp' })
    expect(calls).toEqual([{ command: 'npm test', workdir: '/tmp' }])
    expect(result.value.data.acceptance).toMatchObject({ kind: 'command', status: 'pass' })
  })

  it('refuses completion before acceptance and duplicates without progress', async () => {
    let state = applyCommand(emptySupervisorState(), contract, 1)
    const tool = createTool(() => state, workspace())
    await expect(tool.execute!({ action: 'complete' } as never, exec)).rejects.toThrow('passing Acceptance')
    const started = await run(tool, state, action)
    state = started.next
    const reported = await run(tool, state, {
      action: 'report', fingerprint: started.fingerprint, summary: 'no artifact', artifacts: [],
    })
    state = reported.next
    await expect(tool.execute!(action as never, exec)).rejects.toThrow('same Action')
  })

  it('requires artifact acceptance to name a reported Artifact', async () => {
    const root = workspace()
    const path = join(root, 'proof.txt')
    writeFileSync(path, 'ok')
    let state = emptySupervisorState()
    const tool = createTool(() => state, root)
    state = (await reportedState(tool, state, next => { state = next }, path)).state
    await expect(run(tool, state, { action: 'accept', kind: 'artifact', path: join(root, 'other.txt') }))
      .rejects.toThrow('reported by an Action')
  })

  it('requires evidence for external progress', async () => {
    let state = applyCommand(emptySupervisorState(), contract, 1)
    const tool = createTool(() => state, workspace())
    const started = await run(tool, state, action)
    state = started.next
    await expect(run(tool, state, {
      action: 'report', fingerprint: started.fingerprint, summary: 'external', artifacts: [], externalChange: true,
    })).rejects.toThrow('externalEvidence')
  })

  it('closes the sole open Action when report omits fingerprint and replays identically', async () => {
    const root = workspace()
    const path = join(root, 'audit.md')
    writeFileSync(path, 'evidence')
    let state = emptySupervisorState()
    const tool = createTool(() => state, root)
    state = (await run(tool, state, contract)).next
    const started = await run(tool, state, action)
    state = started.next
    const omitReport: SupervisorCommand = { action: 'report', summary: 'done', artifacts: [{ path }] }
    const result = await tool.execute!(omitReport as never, exec) as { data: { state: { open: unknown[] } } }
    expect(result.data.state.open).toEqual([])
    const replayed = supervisorProjection().apply(state, {
      type: 'tool/ptc-dispatch',
      seq: 3,
      data: { name: 'supervisor', arguments: JSON.stringify(omitReport), isError: false, content: [{ type: 'text', text: JSON.stringify(result) }] },
    })
    expect(replayed.open).toEqual([])
    expect(replayed.actions[started.fingerprint as string]?.status).toBe('reported')
    expect(replayed.artifacts.map(item => item.path)).toEqual([path])
  })

  it('serves on-demand guide checklists without mutating state and attaches actionable Next hints on rejection', async () => {
    const state = emptySupervisorState()
    const tool = createTool(() => state, workspace())
    for (const topic of ['contract', 'worker', 'verifier', 'acceptance'] as const) {
      const result = await tool.execute!({ action: 'guide', topic } as never, exec) as {
        ok: boolean
        data: { topic: string; guide: string }
      }
      expect(result.ok).toBe(true)
      expect(result.data.topic).toBe(topic)
      expect(result.data.guide.length).toBeGreaterThan(80)
    }
    expect(applyCommand(state, { action: 'guide', topic: 'worker' }, 1)).toEqual(state)
    await expect(tool.execute!(action as never, exec)).rejects.toThrow('Next: call supervisor { action: "contract"')
  })
})
