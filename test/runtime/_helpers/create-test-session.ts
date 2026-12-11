import { createRequire } from 'node:module'
import * as dshSession from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'

const req = createRequire(import.meta.url)

/**
 * Test memory `Session` across DSH generations: `Session.fromData` on
 * >= 0.2.3-alpha.4, `Session.create` on <= 0.2.3-alpha.3, and the
 * `buildSessionHeader` fallback below 0.2.3.
 */
export function createTestSession(id: string, meta?: Record<string, unknown>): Session {
  const buildHeader = (dshSession as unknown as {
    buildSessionHeader?: (sessionId: unknown, headerMeta?: Record<string, unknown>) => unknown
  }).buildSessionHeader

  const legacyCtor = (dshSession as unknown as {
    Session?: { create?: (sessionId: unknown, seed?: unknown, hdr?: unknown) => Session }
  }).Session
  if (typeof legacyCtor?.create === 'function') {
    if (meta === undefined) return legacyCtor.create(id)
    const resolvedHeader = typeof buildHeader === 'function'
      ? buildHeader(id, meta)
      : { ...(legacyCtor.create(id).header as unknown as Record<string, unknown>), ...meta }
    return legacyCtor.create(id, undefined, resolvedHeader)
  }

  const storeMod = req('@deepseek-ai/dsh-session-store') as {
    Session: { fromData(data: unknown, options: { mode: 'create' }): Session }
  }
  const dataMod = req('@deepseek-ai/dsh-session-data') as {
    ArraySessionData: new (log: { header: unknown; inheritedEventCount: number; events: unknown[] }, service?: unknown) => unknown
  }
  const resolvedHeader = meta === undefined ? buildHeader!(id) : buildHeader!(id, meta)
  const log = {
    header: resolvedHeader,
    inheritedEventCount: 0,
    events: [],
  }
  if (dataMod.ArraySessionData.length >= 2) {
    const { Context } = req('@deepseek-ai/cordis') as typeof import('@deepseek-ai/cordis')
    const { MemorySessionDataService } = req('@deepseek-ai/dsh-agent-loop-testkit') as {
      MemorySessionDataService: new (ctx: InstanceType<typeof Context>) => object
    }
    const service = new MemorySessionDataService(new Context())
    const session = storeMod.Session.fromData(new dataMod.ArraySessionData(log, service), { mode: 'create' })
    testSessionServices.set(session, service)
    return session
  }
  return storeMod.Session.fromData(new dataMod.ArraySessionData(log), { mode: 'create' })
}

const testSessionServices = new WeakMap<object, object>()

export function testSessionDataFor(session: Session): unknown {
  return testSessionServices.get(session)
}

export async function mountTestSessionData(ctx: Context): Promise<unknown> {
  const testkitPkg = '@deepseek-ai/dsh-agent-loop-testkit'
  let testkit: { MemorySessionDataService?: new (ctx: Context) => unknown }
  try {
    testkit = await import(testkitPkg) as { MemorySessionDataService?: new (ctx: Context) => unknown }
  } catch {
    return undefined
  }
  if (typeof testkit.MemorySessionDataService !== 'function') return undefined
  await ctx.plugin(testkit.MemorySessionDataService)
  return ctx.get('sessionData')
}
