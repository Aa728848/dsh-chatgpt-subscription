import { mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { installSupervisor } from '../../src/host/runtime/supervisor/index.ts'
import { applyCommand, supervisorProjection } from '../../src/host/runtime/supervisor/projection.ts'
import { emptySupervisorState, type SupervisorState } from '../../src/host/runtime/supervisor/types.ts'

function fakeContext(withProjection = true, state: SupervisorState = emptySupervisorState()) {
  const registered: { name?: string }[] = []
  const dispose = vi.fn()
  const disposeGuard = vi.fn()
  const guard = vi.fn(() => disposeGuard)
  const ctx = {
    get: (name: string) => {
      if (name === 'tools') return {
        register: (tool: { name?: string }) => { registered.push(tool); return dispose },
        execute: vi.fn(),
        guard,
      }
      if (name === 'sessionProjections' && withProjection) return {
        register: vi.fn(async () => ({ stateOf: () => state, dispose: vi.fn(async () => undefined) })),
      }
      return undefined
    },
    logger: { warn: vi.fn(), info: vi.fn() },
  }
  return { ctx, registered, dispose, disposeGuard, guard }
}

describe('supervisor installation', () => {
  it('registers the tool synchronously and binds the projection handle when it resolves', async () => {
    const fake = fakeContext()
    const release = installSupervisor(fake.ctx as never)
    expect(fake.registered.map(tool => tool.name)).toEqual(['supervisor'])
    expect(fake.guard).toHaveBeenCalledTimes(1)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fake.registered.map(tool => tool.name)).toEqual(['supervisor'])
    release()
    expect(fake.dispose).toHaveBeenCalledTimes(1)
    expect(fake.disposeGuard).toHaveBeenCalledTimes(1)
  })

  it('does not register a tool without the projection service', () => {
    const fake = fakeContext(false)
    installSupervisor(fake.ctx as never)()
    expect(fake.registered).toEqual([])
    expect(fake.disposeGuard).toHaveBeenCalledTimes(1)
    expect(fake.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('supervisor tool is unavailable'))
  })

  it('defines a host-only projection with a versioned state schema', () => {
    const definition = supervisorProjection()
    expect(definition.key).toBe('supervisor')
    expect(definition.stateVersion).toBe(3)
    expect(definition.stateSchema.safeParse(emptySupervisorState()).success).toBe(true)
  })

  it('rejects an Artifact outside the session working directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-supervisor-install-'))
    const contract = { action: 'contract', goal: 'g', deliverable: 'd', acceptance: 'a', constraints: [], budget: {} }
    const action = {
      action: 'action', actionText: 'write', basis: 'b', expectedArtifact: 'file', toolRequirements: [], stopWhen: 'once',
    }
    const state = applyCommand(applyCommand(emptySupervisorState(), contract, 1), action, 2)
    const fake = fakeContext(true, state)
    const release = installSupervisor(fake.ctx as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    const tool = fake.registered[0] as { execute: (args: unknown, exec: unknown) => Promise<unknown> }
    const exec = { agent: { session: { id: 's1', header: { cwd: root } } }, signal: new AbortController().signal }
    await expect(tool.execute({
      action: 'report', fingerprint: state.open[0], summary: 'outside', artifacts: [{ path: '../outside.txt' }],
    }, exec)).rejects.toThrow('outside the session working directory')
    writeFileSync(join(root, 'inside.txt'), 'ok')
    await expect(tool.execute({
      action: 'report', fingerprint: state.open[0], summary: 'inside', artifacts: [{ path: 'inside.txt' }],
    }, exec)).resolves.toMatchObject({ ok: true })
    release()
    rmSync(join(root, 'inside.txt'))
    rmdirSync(root)
  })

  it('rejects a path whose link target resolves outside the session working directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-supervisor-link-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-supervisor-outside-'))
    const outsideFile = join(outside, 'proof.txt')
    const link = join(root, 'linked')
    writeFileSync(outsideFile, 'outside')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      const contract = { action: 'contract', goal: 'g', deliverable: 'd', acceptance: 'a', constraints: [], budget: {} }
      const action = {
        action: 'action', actionText: 'write', basis: 'b', expectedArtifact: 'file', toolRequirements: [], stopWhen: 'once',
      }
      const state = applyCommand(applyCommand(emptySupervisorState(), contract, 1), action, 2)
      const fake = fakeContext(true, state)
      const release = installSupervisor(fake.ctx as never)
      await new Promise(resolve => setTimeout(resolve, 0))
      const tool = fake.registered[0] as { execute: (args: unknown, exec: unknown) => Promise<unknown> }
      const exec = { agent: { session: { id: 's1', header: { cwd: root } } }, signal: new AbortController().signal }
      await expect(tool.execute({
        action: 'report', fingerprint: state.open[0], summary: 'linked', artifacts: [{ path: 'linked/proof.txt' }],
      }, exec)).rejects.toThrow('resolves outside the session working directory')
      release()
    } finally {
      rmSync(link)
      rmSync(outsideFile)
      rmdirSync(outside)
      rmdirSync(root)
    }
  })

  it('publishes a callable tool before the projection handle resolves', async () => {
    let current = emptySupervisorState()
    let resolveProjection: ((handle: unknown) => void) | undefined
    const registered: { name?: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }[] = []
    const ctx = {
      get: (name: string) => {
        if (name === 'tools') return {
          register: (tool: { name?: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => {
            registered.push(tool)
            return vi.fn()
          },
          execute: vi.fn(),
        }
        if (name === 'sessionProjections') return {
          register: () => new Promise(resolve => { resolveProjection = resolve }),
        }
        return undefined
      },
      logger: { warn: vi.fn(), info: vi.fn() },
    }
    const release = installSupervisor(ctx as never)
    const tool = registered[0]
    expect(tool?.name).toBe('supervisor')
    const exec = { agent: { session: { id: 's1', header: { cwd: process.cwd() } } }, signal: new AbortController().signal }
    await expect(tool!.execute({ action: 'status' }, exec)).resolves.toMatchObject({ ok: true })
    resolveProjection?.({ stateOf: () => current, dispose: vi.fn(async () => undefined) })
    await new Promise(resolve => setTimeout(resolve, 0))
    current = applyCommand(emptySupervisorState(), {
      action: 'contract', goal: 'bound', deliverable: 'd', acceptance: 'a', constraints: [], budget: {},
    }, 1)
    await expect(tool!.execute({ action: 'status' }, exec)).resolves.toMatchObject({
      data: { state: { contract: { goal: 'bound' } } },
    })
    release()
  })

  it('releases the delegated role guard when projection registration throws synchronously', () => {
    const disposeGuard = vi.fn()
    const ctx = {
      get: (name: string) => {
        if (name === 'tools') return { register: vi.fn(), execute: vi.fn(), guard: () => disposeGuard }
        if (name === 'sessionProjections') return { register: () => { throw new Error('boom') } }
        return undefined
      },
      logger: { warn: vi.fn(), info: vi.fn() },
    }
    const release = installSupervisor(ctx as never)
    release()
    expect(disposeGuard).toHaveBeenCalledTimes(1)
  })

  it('keeps the tool registered and reports SUPERVISOR_UNAVAILABLE if projection registration rejects', async () => {
    const disposeTool = vi.fn()
    const disposeGuard = vi.fn()
    const registered: { execute: (args: unknown, exec: unknown) => Promise<unknown> }[] = []
    const ctx = {
      get: (name: string) => {
        if (name === 'tools') return {
          register: (tool: { execute: (args: unknown, exec: unknown) => Promise<unknown> }) => { registered.push(tool); return disposeTool },
          execute: vi.fn(),
          guard: () => disposeGuard,
        }
        if (name === 'sessionProjections') return { register: () => Promise.reject(new Error('late failure')) }
        return undefined
      },
      logger: { warn: vi.fn(), info: vi.fn() },
    }
    const release = installSupervisor(ctx as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(disposeTool).not.toHaveBeenCalled()
    const exec = { agent: { session: { id: 's1', header: { cwd: process.cwd() } } }, signal: new AbortController().signal }
    await expect(registered[0]!.execute({ action: 'status' }, exec)).rejects.toThrow('SUPERVISOR_UNAVAILABLE')
    release()
    expect(disposeTool).toHaveBeenCalledTimes(1)
    expect(disposeGuard).toHaveBeenCalledTimes(1)
  })

  it('only infers shell exit codes from the trailing marker line when value.exitCode is absent', async () => {
    const contract = { action: 'contract', goal: 'g', deliverable: 'd', acceptance: 'a', constraints: [], budget: {} }
    const action = { action: 'action', actionText: 'w', basis: 'b', expectedArtifact: 'f', toolRequirements: [], stopWhen: 'once' }
    const open = applyCommand(applyCommand(emptySupervisorState(), contract, 1), action, 2)
    const state = applyCommand(open, { action: 'report', fingerprint: open.open[0], summary: 'ok', artifacts: [{ path: 'a.txt' }] }, 3)
    const registered: { execute: (args: unknown, exec: unknown) => Promise<unknown> }[] = []
    const ctx = {
      get: (name: string) => {
        if (name === 'tools') return {
          register: (tool: { execute: (args: unknown, exec: unknown) => Promise<unknown> }) => { registered.push(tool); return vi.fn() },
          execute: async () => ({
            results: [{ result: { isError: true, content: [{ type: 'text', text: 'stdout contained [exit code: 0] in log\nactual failure' }] } }],
          }),
        }
        if (name === 'sessionProjections') return { register: async () => ({ stateOf: () => state }) }
        return undefined
      },
      logger: { warn: vi.fn(), info: vi.fn() },
    }
    const release = installSupervisor(ctx as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    const exec = { agent: { session: { id: 's1', header: { cwd: process.cwd() } } }, signal: new AbortController().signal }
    const result = await registered[0]!.execute({ action: 'accept', kind: 'command', command: 'check' }, exec)
    expect(result).toMatchObject({ data: { acceptance: { status: 'fail' }, exitCode: 1 } })
    release()
  })
})
