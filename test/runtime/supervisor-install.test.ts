import { describe, expect, it, vi } from 'vitest'
import { installSupervisor } from '../../src/host/runtime/supervisor/index.ts'
import { supervisorProjection } from '../../src/host/runtime/supervisor/projection.ts'
import { emptySupervisorState } from '../../src/host/runtime/supervisor/types.ts'

function fakeContext(withProjection = true) {
  const registered: { name?: string }[] = []
  const dispose = vi.fn()
  const ctx = {
    get: (name: string) => {
      if (name === 'tools') return { register: (tool: { name?: string }) => { registered.push(tool); return dispose }, execute: vi.fn() }
      if (name === 'sessionProjections' && withProjection) return {
        register: vi.fn(async () => ({ stateOf: () => emptySupervisorState(), dispose: vi.fn(async () => undefined) })),
      }
      return undefined
    },
    logger: { warn: vi.fn(), info: vi.fn() },
  }
  return { ctx, registered, dispose }
}

describe('supervisor installation', () => {
  it('registers the tool after the projection handle resolves', async () => {
    const fake = fakeContext()
    const release = installSupervisor(fake.ctx as never)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fake.registered.map(tool => tool.name)).toEqual(['supervisor'])
    release()
    expect(fake.dispose).toHaveBeenCalledTimes(1)
  })

  it('does not register a tool without the projection service', () => {
    const fake = fakeContext(false)
    installSupervisor(fake.ctx as never)()
    expect(fake.registered).toEqual([])
    expect(fake.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('supervisor tool is unavailable'))
  })

  it('defines a host-only projection with a versioned state schema', () => {
    const definition = supervisorProjection()
    expect(definition.key).toBe('supervisor')
    expect(definition.stateVersion).toBe(1)
    expect(definition.stateSchema.safeParse(emptySupervisorState()).success).toBe(true)
  })
})
