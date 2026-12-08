import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type PoolAccountShape,
  type PoolData,
} from '../../src/host/common/account-pool.ts'
import type { PoolAccountSummaryDto } from '../../src/shared/account-pool-contracts.ts'
import {
  NO_RESOLVED_IMAGES,
  imageBlockToInline,
  offloadOldestRequestImages,
  requestImageKey,
  requestImagePayloadLengths,
  requestImageTarget,
} from '../../src/host/common/request-images.ts'
import { readRequestJson } from '../../src/host/common/route-http.ts'
import { foldDispatchLedger, initialDispatchLedgerState } from '../../src/host/runtime/dispatch-ledger/ledger.ts'
import { MANDATE_FENCE_CLOSE, MANDATE_FENCE_OPEN, type MandateHeader } from '../../src/host/runtime/dispatch-ledger/header.ts'
import { replayReverseEvents } from '../../src/host/runtime/reverse/store.ts'
import type { ReverseEvent } from '../../src/host/runtime/reverse/types.ts'
import { withGoalCriteria } from '../../src/host/runtime/reverse/templates.ts'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'

interface SimpleCred { user: string; token: string }
type SimpleAccount = PoolAccountShape<SimpleCred>

describe('Milestone 3 newly discovered counterexamples (PBT & regression proofs)', () => {
  it('PROVES requestImageTarget rejects edge < 1 / NaN / negative, INLINE_HASH_CACHE invalidates on mutation, circular tool-result never overflows stack, and imageBlockToInline handles parameterized data URLs', () => {
    assertProperty(
      arb.tuple(
        arb.integer({ min: 1, max: 8192 }),
        arb.integer({ min: 1, max: 8192 }),
        arb.oneOf(
          arb.integer({ min: -10_000, max: 0 }),
          arb.constantFrom(Number.NaN, Number.NEGATIVE_INFINITY, 0.5, 0.999),
        ),
      ),
      ([width, height, badEdge]) => {
        expect(requestImageTarget({ attachmentId: 'a', width, height, bytes: 100, mediaType: 'image/png' } as never, badEdge)).toBeUndefined()
      },
      { numRuns: 100, seed: 30301 },
    )

    // Mutating block.data in place must never return a stale WeakMap hash key
    const block: Record<string, unknown> = { type: 'image', data: 'AAAA' }
    const k1 = requestImageKey(block)
    block.data = 'BBBB'
    const k2 = requestImageKey(block)
    expect(k1).toBeDefined()
    expect(k2).toBeDefined()
    expect(k1).not.toBe(k2)

    // Cyclic tool-result nesting terminates without RangeError
    const cyclic: Record<string, unknown> = { type: 'tool-result', toolCallId: 'c1', content: [] }
    ;(cyclic.content as unknown[]).push(cyclic, { type: 'image', data: 'QUJD' })
    const opts = { model: 'm', messages: [{ role: 'user', content: [cyclic] }] } as unknown as GenerateOptions
    expect(() => requestImagePayloadLengths(opts)).not.toThrow()
    expect(() => offloadOldestRequestImages(opts, 0)).not.toThrow()

    // Parameterized data URL extracted zero-regex without losing MIME type
    const parsed = imageBlockToInline({ type: 'image', data: 'data:image/webp;charset=utf-8;base64,UklGRg==' }, NO_RESOLVED_IMAGES)
    expect(parsed).toEqual({ mediaType: 'image/webp', data: 'UklGRg==' })
  })

  it('PROVES AccountPoolCore.getEffectiveAccount fails over when selected account is deleted between refresh and bookkeeping', async () => {
    let doc: PoolData<SimpleAccount> | null = null
    let loadCount = 0
    const pool = new AccountPoolCore<SimpleCred, SimpleAccount, PoolAccountSummaryDto>({
      providerId: 'test-m3-failover',
      displayName: 'TestPool',
      poolFile: '/virtual/m3-failover-pool.json',
      keychainService: 'test-m3-failover',
      parsePoolData: (raw) => {
        const value = raw as PoolData<SimpleAccount>
        return {
          version: 1,
          ...(value.activeAccountId === undefined ? {} : { activeAccountId: value.activeAccountId }),
          rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
          accounts: Array.isArray(value.accounts) ? structuredClone(value.accounts) : [],
        }
      },
      defaultAlias: (c) => c.user,
      dedupeKey: (c) => c.user,
      accountId: (c) => `id_${c.user}`,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
        id,
        alias,
        credentials: structuredClone(credentials),
        addedAt,
        isPrimary,
      }),
      backend: {
        load: async () => {
          loadCount += 1
          // After the 2 addAccount writes, simulate concurrent deletion of u1 during getEffectiveAccount's bookkeeping updatePool read.
          if (loadCount === 4 && doc) {
            doc = { ...doc, accounts: doc.accounts.filter((a) => a.credentials.user !== 'u1') }
          }
          return doc ? structuredClone(doc) : null
        },
        save: async (next) => { doc = structuredClone(next) },
        clear: async () => { doc = null },
      },
    })
    await pool.addAccount({ user: 'u1', token: 'tok-1' }, 'first')
    await pool.addAccount({ user: 'u2', token: 'tok-2' }, 'second')
    loadCount = 2

    const picked = await pool.getEffectiveAccount()
    expect(picked.credentials.user).toBe('u2')
  })

  it('PROVES duplicate settled tool/ptc-dispatch event is idempotent and preserves attemptTotals conservation', () => {
    const header: MandateHeader = {
      v: 2,
      kind: 'dispatch',
      brief_id: 'b-m3',
      run_id: 'r-m3',
      idem: 'k-m3',
      mandate_version: 1,
      prompt_ref: 'ref-m3',
      policy: {
        id: 'dispatch-policy',
        version: '2',
        sha256: '0123456789abcdef0123456789abcdef',
      },
      task: ['verify'],
      boundary: ['src/'],
      followup: ['ctx-m3'],
      parent_mandate: null,
    }
    const prompt = `${MANDATE_FENCE_OPEN}\n${JSON.stringify(header)}\n${MANDATE_FENCE_CLOSE}\nExecute verification.`
    const ev = {
      seq: 1,
      type: 'tool/ptc-dispatch',
      data: {
        name: 'subagent',
        subCallId: 'sub-1',
        isError: false,
        content: [{ type: 'text', text: 'ok' }],
        arguments: { prompt },
      },
    }
    const once = foldDispatchLedger(initialDispatchLedgerState(), ev, { dispatchTools: ['subagent'] })
    expect(Object.keys(once.runs)).toHaveLength(1)
    const twice = foldDispatchLedger(once, { ...ev, seq: 2 }, { dispatchTools: ['subagent'] })
    expect(twice).toEqual(once)
    for (const run of Object.values(twice.runs)) {
      const t = run.attemptTotals
      expect(t.total).toBe(t.succeeded + t.unknown + t.toolError + t.guardDenied)
    }
  })

  it('PROVES reverse withGoalCriteria and replayReverseEvents tolerate non-string corrupted goal fields without throwing TypeError', () => {
    const goal = withGoalCriteria({ text: 123 as never, acceptance: null as never, engagement: 'local' as never, criteria: [] })
    expect(Array.isArray(goal.criteria)).toBe(true)

    const corrupted: ReverseEvent[] = [{
      v: 2,
      seq: 1,
      time: '2026-01-01T00:00:00.000Z',
      runId: 'corrupt',
      actor: 'test',
      kind: 'goal',
      prev: '0',
      hash: 'h1',
      payload: { goal: { text: 42 as never, acceptance: { bad: true } as never, criteria: [] } },
    }]
    expect(() => replayReverseEvents('corrupt', corrupted)).not.toThrow()
  })

  it('PROVES readRequestJson ignores trailing data/end events emitted after maxBytes rejection', async () => {
    const req = Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true } })
    const promise = readRequestJson(req as unknown as IncomingMessage, 8)
    req.emit('data', Buffer.from('0123456789'))
    req.emit('data', Buffer.from('{{{bad'))
    req.emit('end')
    await expect(promise).rejects.toThrow('Request body too large')
    expect(req.destroyed).toBe(true)
  })
})
