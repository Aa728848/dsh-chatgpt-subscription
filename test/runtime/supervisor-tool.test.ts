import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createSupervisorTool } from '../../src/host/runtime/supervisor/tool.ts'
import { applyCommand, applyResult } from '../../src/host/runtime/supervisor/projection.ts'
import { emptySupervisorState, type SupervisorCommand, type SupervisorState } from '../../src/host/runtime/supervisor/types.ts'

const exec = { agent: { session: { id: 's1' } }, signal: new AbortController().signal } as never

async function run(tool: ReturnType<typeof createSupervisorTool>, state: SupervisorState, command: SupervisorCommand) {
  const value = await tool.execute!(command as never, exec) as { data: { state: unknown; acceptance?: unknown; fingerprint?: string } }
  const next = applyResult(applyCommand(state, command, 1), value.data.acceptance === undefined ? undefined : { ok: true, data: value.data })
  return { value, next, fingerprint: value.data.fingerprint }
}

const contract: SupervisorCommand = { action: 'contract', goal: 'g', deliverable: 'd', acceptance: 'a', constraints: [], budget: {} }
const action: SupervisorCommand = {
  action: 'action', actionText: 'write a file', basis: 'b', expectedArtifact: 'file exists',
  toolRequirements: ['fs'], stopWhen: 'once', alternative: 'use another path',
}

describe('supervisor tool', () => {
  it('registers an Action and reports its fingerprint', async () => {
    let state = emptySupervisorState()
    const tool = createSupervisorTool({ stateOf: () => state, runCommand: async () => ({ exitCode: 0, output: '' }) })
    const first = await run(tool, state, contract)
    state = first.next
    const second = await run(tool, state, action)
    expect(second.fingerprint).toBeTruthy()
    expect(second.next.open).toContain(second.fingerprint)
  })

  it('checks a real artifact and keeps manual acceptance pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-supervisor-'))
    const path = join(dir, 'proof.txt')
    writeFileSync(path, 'ok')
    let state = applyCommand(emptySupervisorState(), contract, 1)
    const tool = createSupervisorTool({ stateOf: () => state, runCommand: async () => ({ exitCode: 0, output: '' }) })
    const artifact = await run(tool, state, { action: 'accept', kind: 'artifact', path })
    expect(artifact.value.data.acceptance).toMatchObject({ kind: 'artifact', status: 'pass' })
    state = artifact.next
    const manual = await run(tool, state, { action: 'accept', kind: 'manual' })
    expect(manual.value.data.acceptance).toMatchObject({ status: 'pending' })
    state = manual.next
    const confirmed = await run(tool, state, { action: 'confirm', pass: false })
    expect(confirmed.next.acceptance?.status).toBe('fail')
  })

  it('runs command acceptance through the injected shell adapter', async () => {
    let state = applyCommand(emptySupervisorState(), contract, 1)
    const calls: { command: string; workdir?: string }[] = []
    const tool = createSupervisorTool({
      stateOf: () => state,
      runCommand: async ({ command, workdir }) => { calls.push({ command, workdir }); return { exitCode: 0, output: 'test passed' } },
    })
    const result = await run(tool, state, { action: 'accept', kind: 'command', command: 'npm test', workdir: '/tmp' })
    expect(calls).toEqual([{ command: 'npm test', workdir: '/tmp' }])
    expect(result.value.data.acceptance).toMatchObject({ kind: 'command', status: 'pass' })
  })

  it('refuses completion before a passing acceptance and duplicates without progress', async () => {
    let state = applyCommand(emptySupervisorState(), contract, 1)
    const tool = createSupervisorTool({ stateOf: () => state, runCommand: async () => ({ exitCode: 0, output: '' }) })
    await expect(tool.execute!({ action: 'complete' } as never, exec)).rejects.toThrow('passing Acceptance')
    const started = await run(tool, state, action)
    state = started.next
    const reported = await run(tool, state, { action: 'report', fingerprint: started.fingerprint, summary: 'no artifact', artifacts: [] })
    state = reported.next
    await expect(tool.execute!(action as never, exec)).rejects.toThrow('same Action')
  })
})
