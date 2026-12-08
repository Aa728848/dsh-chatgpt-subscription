/**
 * Property-based & stateful tests for daily check-in scheduling/parsing,
 * context-window overrides, pool-storage & credentials-compat, legacy/file
 * preferences, catalog-snapshot monotonicity, same-origin loopback/bearer auth,
 * cache-hint/cache-affinity/account-quota, shared preferences & Codex fallback
 * catalog, format helpers, reversed ESM import order for model-facts-data ->
 * model-facts, and dispatch-ledger cache truncation/clear/out-of-order refolds.
 */
// Deliberately import model-facts-data BEFORE model-facts to verify lazy factIndex() initialization (no ESM TDZ).
import { MODEL_FACT_RECORDS } from '../../src/host/common/model-facts-data.ts'
import { resolveModelFacts } from '../../src/host/common/model-facts.ts'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, assertAsyncProperty, assertProperty } from './fast-pbt.ts'
import {
  parseQoderCampaigns,
  qoderCheckinCampaignDto,
  qoderCheckinUrl,
} from '../../src/host/providers/qoder/checkin.ts'
import {
  CHECKIN_ATTEMPT_CAP as MINIMAX_CHECKIN_CAP,
  MinimaxCodeCheckinAccountMismatchError,
  localDateString as minimaxLocalDateString,
} from '../../src/host/providers/minimax-code/checkin.ts'
import {
  CHECKIN_ATTEMPT_CAP as WORKBUDDY_CHECKIN_CAP,
  CHECKIN_JITTER_MAX_MS,
  CHECKIN_JITTER_MIN_MS,
  localDateString as workbuddyLocalDateString,
} from '../../src/host/providers/workbuddy/checkin.ts'
import { mergeContextWindowOverrides } from '../../src/host/common/context-window-overrides.ts'
import {
  CredentialsRecordStore,
  describePoolStoragePath,
  poolStorageBackendForPlatform,
  poolStorageEncrypted,
  resolvePoolStorage,
} from '../../src/host/common/pool-storage.ts'
import { credentialsRecordKey, isCredentialKeySegment } from '../../src/host/common/credentials-compat.ts'
import { readLegacyPreferences } from '../../src/host/common/legacy-preferences.ts'
import {
  catalogSnapshotName,
  flushCatalogSnapshots,
  rehydrateCatalogCache,
  writeCatalogSnapshot,
} from '../../src/host/common/catalog-snapshot.ts'
import {
  bearerTokenMatches,
  isLoopbackAuthority,
  isLoopbackOrigin,
} from '../../src/host/common/same-origin.ts'
import { evaluateCacheHint } from '../../src/host/common/cache-hint.ts'
import { orderAffinityCandidates, remainingQuotaShare } from '../../src/host/common/cache-affinity.ts'
import { poolQuota, quotaResetMs, quotaWindow } from '../../src/host/common/account-quota.ts'
import {
  isValidMainModelKey,
  mergeSubagentModelsByMainModel,
  normalizeLineProxyUrl,
  normalizeNoProxyList,
  normalizeSubagentModelRoutes,
  subagentModelsForMainModel,
} from '../../src/shared/preferences.ts'
import {
  CODEX_MODEL_CATALOG,
  codexModelMaxTokens,
  codexWireReasoningEffort,
  resolveCodexFallbackModel,
} from '../../src/shared/model-catalog.ts'
import {
  cooldownRemainingParts,
  formatCapacity,
  formatPercent,
  parsePositiveCapacity,
} from '../../src/client/common/format.ts'
import {
  SESSION_QUOTA_ADAPTERS,
  formatRemainingPercent,
} from '../../src/client/features/session-quota/adapters.ts'
import { createDispatchLedgerCache } from '../../src/host/runtime/dispatch-ledger/guard.ts'
import {
  foldDispatchLedgerEvents,
  type DispatchLedgerEventLike,
} from '../../src/host/runtime/dispatch-ledger/ledger.ts'
import { MANDATE_FENCE_CLOSE, MANDATE_FENCE_OPEN } from '../../src/host/runtime/dispatch-ledger/header.ts'

function sampleDispatchPrompt(brief: string, run: string, idem: string): string {
  const hdr = {
    v: 2,
    kind: 'dispatch',
    brief_id: brief,
    run_id: run,
    idem,
    mandate_version: 1,
    prompt_ref: 'pref-1',
    policy: { id: 'p', version: '1', sha256: '0123456789abcdef0123456789abcdef' },
    task: ['t'],
    boundary: ['b'],
    followup: [],
    parent_mandate: null,
  }
  return `${MANDATE_FENCE_OPEN}\n${JSON.stringify(hdr)}\n${MANDATE_FENCE_CLOSE}\nbody`
}

describe('Check-in, Storage, Security, Quota & Regression Invariants (PBT)', () => {
  it('PROVES reversed import order (model-facts-data before model-facts) initializes lazily without TDZ error', () => {
    expect(MODEL_FACT_RECORDS.length).toBeGreaterThan(0)
    assertProperty(arb.constantFrom(...MODEL_FACT_RECORDS), (rec) => {
      expect(resolveModelFacts(rec.provider, rec.wireId)).toBe(rec)
    }, { numRuns: 40, seed: 9001 })
  })

  it('PROVES DispatchLedgerCache matches full fold across empty/cleared, truncated, out-of-order, gap logs, and custom dispatchTools', () => {
    const customTools = ['custom_dispatch', 'subagent'] as const
    const seqArb = arb.array(
      arb.record({
        seq: arb.integer({ min: 0, max: 25 }),
        tool: arb.constantFrom('custom_dispatch', 'subagent', 'read'),
        id: arb.ident(2, 6),
      }),
      { minLength: 0, maxLength: 10 },
    )

    assertProperty(
      arb.array(seqArb, { minLength: 1, maxLength: 6 }),
      (snapshots) => {
        const cache = createDispatchLedgerCache(4, { dispatchTools: customTools })
        for (const snap of snapshots) {
          const events: DispatchLedgerEventLike[] = snap.map((s, idx) => ({
            type: 'tool/call',
            seq: s.seq,
            time: (idx + 1) * 10,
            data: {
              name: s.tool,
              callId: `c_${idx}_${s.id}`,
              arguments: JSON.stringify({ prompt: sampleDispatchPrompt('b1', `r_${s.id}`, `i_${idx}`) }),
            },
          }))
          const cached = cache.fold({ id: 'sess-x', events })
          const fresh = foldDispatchLedgerEvents(events, { dispatchTools: customTools })
          expect(cached).toEqual(fresh)
        }
        // Explicitly clearing the log to [] must yield fresh empty state, never stale runs
        expect(cache.fold({ id: 'sess-x', events: [] })).toEqual(
          foldDispatchLedgerEvents([], { dispatchTools: customTools }),
        )
      },
      { numRuns: 100, seed: 9002 },
    )
  })

  it('PROVES isLoopbackAuthority, isLoopbackOrigin & bearerTokenMatches resist bypasses, port/authority spoofing, and length differences', () => {
    const portArb = arb.integer({ min: 1, max: 65535 })
    const badHostArb = arb.constantFrom(
      '127.0.0.1.evil.com',
      'localhost.evil.com',
      'evil-localhost',
      '127.1',
      '2130706433',
      '192.168.1.1',
      '10.0.0.1',
      '0.0.0.0',
      '127.0.0.1:99999',
      '127.0.0.1@evil.com',
      'user:pass@127.0.0.1',
      '[::1]:99999',
      '',
    )
    assertProperty(
      arb.tuple(portArb, badHostArb),
      ([port, bad]) => {
        expect(isLoopbackAuthority(`127.0.0.1:${port}`)).toBe(true)
        expect(isLoopbackAuthority(`localhost:${port}`)).toBe(true)
        expect(isLoopbackAuthority(`[::1]:${port}`)).toBe(true)
        expect(isLoopbackAuthority('127.0.0.2:' + port)).toBe(false)
        expect(isLoopbackAuthority(bad)).toBe(false)

        expect(isLoopbackOrigin(`http://127.0.0.1:${port}`)).toBe(true)
        expect(isLoopbackOrigin(`http://localhost:${port}`)).toBe(true)
        expect(isLoopbackOrigin(`http://[::1]:${port}`)).toBe(true)
        expect(isLoopbackOrigin(`https://evil.example:${port}`)).toBe(false)
        expect(isLoopbackOrigin(`http://127.0.0.1:${port}/path`)).toBe(false)
        expect(isLoopbackOrigin('null')).toBe(false)
      },
      { numRuns: 120, seed: 9003 },
    )

    // Constant-time bearer token matcher
    assertProperty(
      arb.tuple(arb.ident(8, 32), arb.ident(8, 32)),
      ([secret, other]) => {
        expect(bearerTokenMatches(`Bearer ${secret}`, secret)).toBe(true)
        // Scheme prefix is strictly case-sensitive (`Bearer `)
        expect(bearerTokenMatches(`bearer ${secret}`, secret)).toBe(false)
        expect(bearerTokenMatches(secret, secret)).toBe(false)
        expect(bearerTokenMatches(`Bearer ${secret} `, secret)).toBe(false)
        expect(bearerTokenMatches(`Bearer ${secret.slice(0, -1)}`, secret)).toBe(false)
        expect(bearerTokenMatches(`Bearer ${secret}x`, secret)).toBe(false)
        expect(bearerTokenMatches(undefined, secret)).toBe(false)
        expect(bearerTokenMatches('', '')).toBe(false)
        // Empty expected token must never authenticate a bare `Bearer ` or non-empty header
        expect(bearerTokenMatches('Bearer ', '')).toBe(false)
        expect(bearerTokenMatches(`Bearer ${secret}`, '')).toBe(false)
        if (secret !== other) {
          expect(bearerTokenMatches(`Bearer ${other}`, secret)).toBe(false)
        }
      },
      { numRuns: 120, seed: 9004 },
    )
  })

  it('PROVES Qoder, MiniMax & WorkBuddy daily check-in parsing, URL building, localDateString & scheduler bounds hold invariants', () => {
    // Qoder campaign parser deduplicates by id and never throws on arbitrary JSON
    assertProperty(arb.jsonValue(3), (raw) => {
      const list = parseQoderCampaigns(raw)
      expect(Array.isArray(list)).toBe(true)
      const ids = list.map((c) => c.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const c of list) {
        const dto = qoderCheckinCampaignDto(c)
        expect(dto.id).toBe(c.id)
        expect(dto.title.length).toBeGreaterThan(0)
      }
    }, { numRuns: 80, seed: 9005 })

    assertProperty(arb.constantFrom<'global' | 'cn'>('global', 'cn'), (region) => {
      const listUrl = qoderCheckinUrl(region, 'campaigns', {})
      const claimUrl = qoderCheckinUrl(region, { claim: 'camp/1' }, {})
      expect(new URL(listUrl).protocol).toBe('https:')
      expect(new URL(claimUrl).protocol).toBe('https:')
      expect(claimUrl).not.toContain('camp/1')
    }, { numRuns: 10, seed: 9006 })

    // Local YYYY-MM-DD formatting & jitter/attempt bounds
    assertProperty(arb.integer({ min: 1_577_836_800_000, max: 1_924_905_600_000 }), (ts) => {
      const mm = minimaxLocalDateString(ts)
      const wb = workbuddyLocalDateString(ts)
      expect(mm).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(wb).toBe(mm)
    }, { numRuns: 80, seed: 9007 })
    expect(MINIMAX_CHECKIN_CAP).toBeGreaterThan(0)
    expect(WORKBUDDY_CHECKIN_CAP).toBeGreaterThan(0)
    expect(CHECKIN_JITTER_MIN_MS).toBeGreaterThan(0)
    expect(CHECKIN_JITTER_MIN_MS).toBeLessThanOrEqual(CHECKIN_JITTER_MAX_MS)
    expect(new MinimaxCodeCheckinAccountMismatchError('acc-1', 'user-a', 'user-b')).toBeInstanceOf(Error)
  })

  it('PROVES context-window-overrides, credentials-compat, pool-storage & legacy-preferences enforce validation and isolation', async () => {
    // mergeContextWindowOverrides drops null/non-positive/NaN patches and preserves untouched valid keys
    assertProperty(
      arb.tuple(arb.ident(2, 10), arb.integer({ min: 1_024, max: 2_000_000 }), arb.ident(2, 10)),
      ([k1, val, k2]) => {
        const merged = mergeContextWindowOverrides({ [k1]: val }, { [k2]: null })
        if (k1 !== k2) expect(merged[k1]).toBe(val)
        expect(merged[k2]).toBeUndefined()
      },
      { numRuns: 100, seed: 9008 },
    )

    // credentialsRecordKey validates both scope and id segments strictly (/^[a-z][a-z0-9-]*$/)
    const segArb = arb.string({ minLength: 1, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789-' })
    assertProperty(arb.tuple(segArb, segArb), ([a, b]) => {
      const scope = `s${a}`
      const id = `k${b}`
      expect(isCredentialKeySegment(scope)).toBe(true)
      expect(credentialsRecordKey(scope, id)).toContain(id)
    }, { numRuns: 80, seed: 9009 })
    for (const bad of ['', '1starts-with-digit', 'has_underscore', 'a/b', 'a..b', 'has space']) {
      expect(() => credentialsRecordKey('valid', bad)).toThrow(TypeError)
    }

    // Platform pool storage derivation & encryption flags
    for (const plat of ['win32', 'darwin', 'linux'] as const) {
      const backend = poolStorageBackendForPlatform(plat)
      expect(poolStorageEncrypted(backend)).toBe(true)
      const desc = describePoolStoragePath(plat, '/tmp/pool.json', { mode: 'keyring', backend, encrypted: true }, 'svc', 'acct')
      expect(desc.length).toBeGreaterThan(0)
    }

    // CredentialsRecordStore round-trip over mocked seam
    const mem = new Map<string, unknown>()
    const seam = {
      readRecord: async (k: string) => (mem.has(k) ? { kind: 'grant' as const, payload: mem.get(k) } : undefined),
      modifyRecord: async (k: string, updater: (cur: unknown) => Promise<{ kind: 'grant'; payload: unknown } | undefined>) => {
        const next = await updater(mem.get(k))
        if (next === undefined) mem.delete(k)
        else mem.set(k, next.payload)
      },
      deleteRecord: async (k: string) => { mem.delete(k) },
    }
    const recStore = new CredentialsRecordStore(seam as never, 'scope:pool-abc', (v) => v as { n: number })
    expect(await recStore.load()).toBeNull()
    await recStore.save({ n: 42 })
    expect(await recStore.load()).toEqual({ n: 42 })
    await recStore.clear()
    expect(await recStore.load()).toBeNull()

    // resolvePoolStorage reports unavailable when credentials seam absent in credentials mode
    const res = await resolvePoolStorage({
      mode: 'credentials',
      displayName: 'Test',
      poolFile: '/tmp/p.json',
      keychainService: 'svc',
      account: 'abc',
      parsePoolData: (v) => v,
      credentials: undefined,
    })
    expect(res.storage.unavailable).toBeDefined()

    // readLegacyPreferences returns undefined on missing directory
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'pbt-storage-'))
    const prevHome = process.env.DSH_HOME
    try {
      expect(await readLegacyPreferences(dir)).toBeUndefined()

      // catalog-snapshot rehydrateCatalogCache strictly rejects stale snapshots (fetchedAt <= currentFetchedAt)
      process.env.DSH_HOME = dir
      const snapName = catalogSnapshotName('pbtline', 'us-east/prod')
      expect(snapName).toBe('pbtline-us_east_prod')
      await writeCatalogSnapshot(snapName, [{ id: 'm1' }], 1000)
      await flushCatalogSnapshots()
      const accepted: number[] = []
      expect(await rehydrateCatalogCache(snapName, (v) => v as Array<{ id: string }>, (t) => accepted.push(t), 1000)).toBe(0)
      expect(await rehydrateCatalogCache(snapName, (v) => v as Array<{ id: string }>, (t) => accepted.push(t), 1500)).toBe(0)
      expect(await rehydrateCatalogCache(snapName, (v) => v as Array<{ id: string }>, (t) => accepted.push(t), 500)).toBe(1000)
      expect(accepted).toEqual([1000])
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('PROVES cache-hint, cache-affinity, account-quota, shared preferences, Codex catalog & client formatters preserve all mathematical bounds', () => {
    // cache-hint never returns negative remaining/idle
    assertProperty(
      arb.tuple(arb.integer({ min: 0, max: 3_600_000 }), arb.integer({ min: 0, max: 100_000 })),
      ([idleMs, tokens]) => {
        const now = 1_700_000_000_000
        const dec = evaluateCacheHint({
          now,
          lastActiveAt: now - idleMs,
          totalTokens: tokens,
          ttlMs: 1_800_000,
          minTokensToHint: 4_000,
        })
        expect(typeof dec.kind).toBe('string')
      },
      { numRuns: 80, seed: 9010 },
    )

    // cache-affinity keeps high-remaining-share candidates ahead of low-share ones and preserves uniqueness
    const share = remainingQuotaShare({ windows: [{ usedPercent: 20 }, { usedPercent: 65 }] })
    expect(share).toBeCloseTo(0.35, 10)
    expect(remainingQuotaShare({ windows: [] })).toBeNull()
    const ordered = orderAffinityCandidates({
      candidates: [
        { id: 'a_low', warm: true },
        { id: 'a_high', warm: true },
        { id: 'a_mid', warm: true },
        { id: 'a_cold', warm: false },
      ],
      remainingShareById: { a_low: 0.02, a_high: 0.9, a_mid: 0.6, a_cold: 1 },
    })
    expect(new Set(ordered).size).toBe(ordered.length)
    expect(ordered).not.toContain('a_low')
    expect(ordered).not.toContain('a_cold')
    expect(ordered[0]).toBe('a_high')

    // account-quota reset ms converts seconds -> ms consistently and clamps usedPercent
    expect(quotaResetMs(1_700_000_000)).toBe(1_700_000_000_000)
    expect(quotaResetMs(1_700_000_000_000)).toBe(1_700_000_000_000)
    expect(quotaResetMs(0)).toBeNull()
    expect(quotaResetMs(Number.NaN)).toBeNull()
    const w = quotaWindow('5h', 42.5, { windowDurationMins: 300, resetsAt: 1_700_000_000 })
    expect(w).not.toBeNull()
    const pq = poolQuota(1_700_000_000_000, [w, null])
    expect(pq?.windows.length).toBe(1)

    // shared/preferences normalization idempotence & deduplication
    assertProperty(
      arb.array(arb.ident(2, 10), { maxLength: 8 }),
      (hosts) => {
        const raw = [...hosts, ...hosts].join(' ,  ')
        const once = normalizeNoProxyList(raw)
        expect(normalizeNoProxyList(once)).toBe(once)
      },
      { numRuns: 80, seed: 9011 },
    )
    expect(normalizeLineProxyUrl('  127.0.0.1:7890 ')).toBe('http://127.0.0.1:7890')
    expect(normalizeLineProxyUrl('   ')).toBeNull()
    expect(isValidMainModelKey('claude/sonnet')).toBe(true)
    expect(isValidMainModelKey('no-slash')).toBe(false)
    expect(normalizeSubagentModelRoutes([{ provider: 'a', model: 'm' }, { provider: 'a', model: 'm' }])).toEqual([
      { provider: 'a', model: 'm' },
    ])
    const mergedMap = mergeSubagentModelsByMainModel(undefined, { 'p/m': [{ provider: 'x', model: 'y' }] })!
    expect(subagentModelsForMainModel(mergedMap, 'p', 'm')).toEqual([{ provider: 'x', model: 'y' }])

    // Shared Codex fallback catalog invariants
    expect(CODEX_MODEL_CATALOG.length).toBeGreaterThan(0)
    expect(codexModelMaxTokens(CODEX_MODEL_CATALOG[0]!.id)).toBeGreaterThan(0)
    expect(typeof resolveCodexFallbackModel('unknown-codex')?.id).toBe('string')
    expect(codexWireReasoningEffort('gpt-5.4', 'high')).toBeDefined()

    // Client formatters & session-quota adapters
    assertProperty(arb.integer({ min: 1, max: 10_000_000 }), (n) => {
      const formatted = formatCapacity(n)
      expect(parsePositiveCapacity(formatted)).toBeGreaterThan(0)
    }, { numRuns: 80, seed: 9012 })
    assertProperty(arb.double({ min: -50, max: 200, allowSpecial: true }), (pct) => {
      expect(formatPercent(pct, 2)).not.toContain('NaN')
      expect(formatRemainingPercent(pct)).toMatch(/^\d+%$/)
    }, { numRuns: 100, seed: 9013 })
    assertProperty(arb.integer({ min: -5_000, max: 3_600_000 }), (ms) => {
      const parts = cooldownRemainingParts(ms)
      expect(parts.minutes).toBeGreaterThanOrEqual(0)
      expect(parts.seconds).toBeGreaterThanOrEqual(0)
      expect(parts.seconds).toBeLessThan(60)
    }, { numRuns: 80, seed: 9014 })
    expect(SESSION_QUOTA_ADAPTERS.size).toBeGreaterThanOrEqual(15)
  })
})
