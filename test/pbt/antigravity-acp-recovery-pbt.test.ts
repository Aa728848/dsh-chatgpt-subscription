/**
 * Deterministic PBT (fixed seeds, shrinking) for ACP quota-warning filtering and
 * fork pointer-transfer atomicity and single-owner invariants.
 */
import { expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpPromptText } from '../../src/host/providers/antigravity-acp/prompt-text.ts'
import { AntigravityAcpSessionStateStore, type AcpSessionRef } from '../../src/host/providers/antigravity-acp/session-state.ts'
import { arb, assertAsyncProperty, assertProperty, type Arbitrary } from './fast-pbt.ts'

it('ACP quota warning classification is chunk-invariant and never swallows ordinary text (#anchor: acp-quota-warning-chunks)', () => {
  assertProperty(
    arb.record({
      symbol: arb.constantFrom('⚠', '⚠️'),
      widths: arb.array(arb.integer({ min: 1, max: 17 }), { minLength: 1, maxLength: 12 }),
      hours: arb.integer({ min: 0, max: 12 }),
      minutes: arb.integer({ min: 0, max: 59 }),
      seconds: arb.integer({ min: 0, max: 59 }),
      context: arb.constantFrom('plain', 'crlf', 'inline', 'followed', 'prose-warning', 'partial-only'),
      stopReason: arb.constantFrom('end_turn', 'cancelled', 'max_tokens'),
    }),
    ({ symbol, widths, hours, minutes, seconds, context, stopReason }) => {
      const reset = `${hours}h${minutes}m${seconds}s`
      const warning = `${symbol} Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${reset}.`
      const input = context === 'plain' ? warning
        : context === 'crlf' ? `Work done\n${warning}\r\n`
        : context === 'inline' ? `An example: ${warning}`
        : context === 'followed' ? `${warning}\nExplanation follows.`
        : context === 'prose-warning' ? `${symbol} Rate limits apply per minute`
        : `${symbol} Individual quota`

      const run = (reason: string): string => {
        const filter = new AcpPromptText()
        let out = ''
        for (let pos = 0, i = 0; pos < input.length; i++) {
          const width = widths[i % widths.length]!
          out += filter.push(input.slice(pos, pos + width))
          pos += width
        }
        return out + filter.finish(reason)
      }

      const isQuotaEndTurn = (context === 'plain' || context === 'crlf') && stopReason === 'end_turn'
      if (isQuotaEndTurn) {
        let thrown: unknown
        try { run('end_turn') } catch (error) { thrown = error }
        expect(thrown).toBeInstanceOf(Error)
        const err = thrown as Error & { code?: string }
        expect(err.code).toBe('ACP_UPSTREAM_BLOCKED')
        expect(err.message).toContain(`Resets in ${reset}`)
        expect(err.message).not.toContain('upgrade your subscription')
      } else {
        expect(run(stopReason)).toBe(input)
      }
      // Non-end_turn stop reasons must always pass the buffered tail through verbatim.
      expect(run('cancelled')).toBe(input)
    },
    { numRuns: 120, seed: 0x245244, maxShrinkSteps: 120 },
  )
})

type Step =
  | { kind: 'seed'; id: number; acp: number }
  | { kind: 'begin'; id: number; acp: number }
  | { kind: 'settle'; id: number; discard: boolean }
  | { kind: 'transfer'; from: number; to: number }
  | { kind: 'race'; from: number; toA: number; toB: number }

it('ACP session pointer transfer is atomic under races and adoptable() never returns busy or duplicated sessions (#anchor: acp-transfer-atomic)', async () => {
  await assertAsyncProperty(
    arb.array(
      arb.record({
        kind: arb.constantFrom('seed', 'begin', 'settle', 'transfer', 'race'),
        id: arb.integer({ min: 0, max: 2 }),
        acp: arb.integer({ min: 0, max: 2 }),
        from: arb.integer({ min: 0, max: 2 }),
        to: arb.integer({ min: 0, max: 2 }),
        toA: arb.integer({ min: 0, max: 2 }),
        toB: arb.integer({ min: 0, max: 2 }),
        discard: arb.boolean(),
      }) as unknown as Arbitrary<Step>,
      { minLength: 4, maxLength: 14 },
    ),
    async (steps) => {
      const dir = mkdtempSync(join(tmpdir(), 'acp-pbt-transfer-'))
      const file = join(dir, 'state.json')
      let clock = 1_000
      const store = new AntigravityAcpSessionStateStore(file, () => clock)
      const key = (n: number): string => `s${n}`
      const mkRef = (acp: number) => ({
        acpSessionId: key(acp), cwd: '/w', covered: 1, fingerprint: `f${acp}`,
        tools: 't', model: 'm', profile: 'prof',
      })

      const assertStoreInvariants = async (): Promise<void> => {
        let raw: { sessions: Record<string, AcpSessionRef>; pending: Record<string, { acpSessionId: string }> }
        try {
          raw = JSON.parse(readFileSync(file, 'utf8')) as typeof raw
        } catch {
          raw = { sessions: {}, pending: {} }
        }
        const list = await store.adoptable()
        const seenAcp = new Set<string>()
        for (const { dshSessionId, ref } of list) {
          expect(ref.unverified).not.toBe(true)
          expect(raw.pending[dshSessionId]).toBeUndefined()
          expect(seenAcp.has(ref.acpSessionId)).toBe(false)
          seenAcp.add(ref.acpSessionId)
          const owners = Object.values(raw.sessions).filter(entry => entry.acpSessionId === ref.acpSessionId)
          expect(owners).toHaveLength(1)
          for (const marker of Object.values(raw.pending)) {
            expect(marker.acpSessionId).not.toBe(ref.acpSessionId)
          }
        }
      }

      try {
        for (const step of steps) {
          clock += 10
          if (step.kind === 'seed') {
            await store.write(key(step.id), mkRef(step.acp))
          } else if (step.kind === 'begin') {
            await store.begin(key(step.id), {
              ...mkRef(step.acp), turnId: `turn-${clock}`,
            })
          } else if (step.kind === 'settle') {
            const marker = await store.readPending(key(step.id))
            if (marker) await store.settle(key(step.id), marker.turnId, step.discard ? 'discard' : 'keep')
          } else if (step.kind === 'transfer') {
            const fromKey = key(step.from)
            const toKey = key(step.to)
            const before = await store.read(fromKey)
            const beforeTo = await store.read(toKey)
            if (before && fromKey !== toKey) {
              const next = { ...before, profile: 'prof' }
              const ok = await store.transfer(fromKey, toKey, before, next, `t-${clock}`)
              if (ok) {
                expect(await store.read(fromKey)).toBeUndefined()
                expect((await store.read(toKey))?.acpSessionId).toBe(before.acpSessionId)
              } else {
                expect(await store.read(fromKey)).toEqual(before)
                expect(await store.read(toKey)).toEqual(beforeTo)
              }
            }
          } else {
            // Concurrent transfers from one source to two distinct targets: at most one wins,
            // and after any winner the source pointer is gone.
            const fromKey = key(step.from)
            const targets = step.toA === step.toB ? [key(step.toA), key(step.toA)] : [key(step.toA), key(step.toB)]
            const [toA, toB] = targets as [string, string]
            const results = await Promise.all([
              (async () => {
                const expected = await store.read(fromKey)
                if (!expected || fromKey === toA) return false
                return store.transfer(fromKey, toA, expected, { ...expected }, `ta-${clock}`)
              })(),
              (async () => {
                const expected = await store.read(fromKey)
                if (!expected || fromKey === toB) return false
                return store.transfer(fromKey, toB, expected, { ...expected }, `tb-${clock}`)
              })(),
            ])
            expect(results.filter(Boolean).length).toBeLessThanOrEqual(1)
            if (results.some(Boolean)) expect(await store.read(fromKey)).toBeUndefined()
          }
          await assertStoreInvariants()
        }
      } finally {
        for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry))
        rmdirSync(dir)
      }
    },
    { numRuns: 30, seed: 0x245245, maxShrinkSteps: 40 },
  )
})
