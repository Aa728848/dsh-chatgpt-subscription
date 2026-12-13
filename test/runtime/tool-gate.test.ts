import { describe, expect, it, vi } from 'vitest'
import { registerToolWhenEnabled } from '../../src/host/common/tool-gate.ts'

function host() {
  const disposers: Array<() => void> = []
  const names: string[] = []
  const warn = vi.fn()
  const ctx = {
    effect: (setup: () => () => void) => { disposers.push(setup()) },
    tools: {
      register(tool: { name: string }) {
        names.push(tool.name)
        return () => { names.splice(names.indexOf(tool.name), 1) }
      },
    },
    logger: { warn },
  }
  return { ctx: ctx as never, names, warn, dispose: () => { for (const dispose of disposers.reverse()) dispose() } }
}

const tool = { name: 'sub2api_generate_image' } as never

describe('tool gate', () => {
  it('registers synchronously when the gate is open and unregisters with the plugin', () => {
    const fake = host()
    registerToolWhenEnabled(fake.ctx, tool, true, 'test tool')
    expect(fake.names).toEqual(['sub2api_generate_image'])
    fake.dispose()
    expect(fake.names).toEqual([])
  })

  it('never registers when either the line or its switch is closed', () => {
    const fake = host()
    registerToolWhenEnabled(fake.ctx, tool, false, 'test tool')
    expect(fake.names).toEqual([])
  })

  it('waits for an asynchronous gate and stays closed when it resolves false', async () => {
    const fake = host()
    registerToolWhenEnabled(fake.ctx, tool, Promise.resolve(true), 'open tool')
    await Promise.resolve()
    expect(fake.names).toEqual(['sub2api_generate_image'])

    const closed = host()
    registerToolWhenEnabled(closed.ctx, tool, Promise.resolve(false), 'closed tool')
    await Promise.resolve()
    expect(closed.names).toEqual([])
  })

  it('fails closed and logs when the line state cannot be read', async () => {
    const fake = host()
    registerToolWhenEnabled(fake.ctx, tool, Promise.reject(new Error('unreadable settings')), 'broken gate')
    await Promise.resolve()
    await Promise.resolve()
    expect(fake.names).toEqual([])
    expect(fake.warn).toHaveBeenCalledWith('[broken gate] line gate could not be read: unreadable settings')
  })

  it('does not register a gate that resolves after plugin disposal', async () => {
    const fake = host()
    let resolve!: (value: boolean) => void
    const gate = new Promise<boolean>((done) => { resolve = done })
    registerToolWhenEnabled(fake.ctx, tool, gate, 'late gate')
    fake.dispose()
    resolve(true)
    await Promise.resolve()
    expect(fake.names).toEqual([])
  })
})
