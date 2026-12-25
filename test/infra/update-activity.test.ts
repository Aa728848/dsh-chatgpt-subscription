import { describe, expect, it } from 'vitest'
import { readUpdateActiveSessions } from '../../src/host/infra/hub/update-activity.ts'

describe('update activity reader', () => {
  it('counts every running live Agent, including child Agents, without treating open history as active', async () => {
    const agents = { list: () => [{ status: 'idle' }, { status: 'running' }, { status: 'running' }, { status: 'idle' }] }
    await expect(readUpdateActiveSessions({ get: () => agents })).resolves.toBe(2)
  })

  it('returns zero for an empty live registry', async () => {
    await expect(readUpdateActiveSessions({ get: () => ({ list: () => [] }) })).resolves.toBe(0)
  })

  it('fails closed for unknown statuses, malformed registries and read failures', async () => {
    await expect(readUpdateActiveSessions({ get: () => ({ list: () => [{ status: 'paused' }] }) })).resolves.toBeUndefined()
    await expect(readUpdateActiveSessions({ get: () => ({ list: () => null }) })).resolves.toBeUndefined()
    await expect(readUpdateActiveSessions({ get: () => { throw new Error('not mounted') } })).resolves.toBeUndefined()
    await expect(readUpdateActiveSessions({})).resolves.toBeUndefined()
  })

  it('resolves the registry lazily as the Host mounts it', async () => {
    let agents: { list: () => readonly { status: string }[] } | undefined
    const ctx = { get: () => agents }
    await expect(readUpdateActiveSessions(ctx)).resolves.toBeUndefined()
    agents = { list: () => [] }
    await expect(readUpdateActiveSessions(ctx)).resolves.toBe(0)
  })
})
