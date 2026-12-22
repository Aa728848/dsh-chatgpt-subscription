/**
 * Property-based regression for generalized lossless composite-manifest previews
 * and unrecovered-spill partial-spill previews across arbitrary member layouts.
 */
import { createHash } from 'node:crypto'
import { describe, it } from 'vitest'
import { assertAsyncProperty, type Arbitrary, type Rng } from './fast-pbt.ts'
import { projectToolResult } from '../../src/host/runtime/cache-warmup/projection.ts'
import type {
  ResultPage,
  ResultPageQuery,
  ResultPutInput,
  ResultReferenceStore,
  StoredResultReference,
} from '../../src/host/runtime/cache-warmup/contracts.ts'

class MemoryStore implements ResultReferenceStore {
  private readonly docs = new Map<string, { content: string; digest: string; at: number }>()

  async put(input: ResultPutInput): Promise<StoredResultReference> {
    const digest = createHash('sha256').update(input.content, 'utf8').digest('hex')
    const refId = digest
    const key = `${input.sessionId}:${refId}`
    const existing = this.docs.get(key)
    const at = input.at ?? 1_700_000_000_000
    if (existing === undefined) this.docs.set(key, { content: input.content, digest, at })
    return {
      refId,
      sessionId: input.sessionId,
      digest,
      bytes: Buffer.byteLength(input.content, 'utf8'),
      chars: input.content.length,
      at: existing?.at ?? at,
      created: existing === undefined,
    }
  }

  async page(input: ResultPageQuery): Promise<ResultPage> {
    const doc = this.docs.get(`${input.sessionId}:${input.refId}`)
    if (doc === undefined) throw new Error(`missing ref ${input.refId}`)
    const offset = input.offset ?? 0
    const limit = input.limit ?? 4096
    const slice = doc.content.slice(offset, offset + limit)
    const next = offset + slice.length
    return {
      sessionId: input.sessionId,
      refId: input.refId,
      mode: 'text',
      content: slice,
      offset,
      nextOffset: next < doc.content.length ? next : null,
      complete: next >= doc.content.length,
      omitted: {
      reason: 'none',
      chars: 0,
      lines: 0,
      rows: 0,
      bytes: 0,
      },
      totalChars: doc.content.length,
      totalBytes: Buffer.byteLength(doc.content, 'utf8'),
      limit,
      maxBytes: input.maxBytes ?? 65_536,
    }
  }

  async release(input: { sessionId: string; refId: string }): Promise<boolean> {
    return this.docs.delete(`${input.sessionId}:${input.refId}`)
  }

  async readAll(sessionId: string, refId: string): Promise<string> {
    let out = ''
    let offset: number | undefined = 0
    while (offset !== undefined) {
      const page: ResultPage = await this.page({ sessionId, refId, offset, limit: 1024, maxBytes: 65_536 })
      out += page.content
      if (page.content.length === 0 && page.nextOffset !== null) throw new Error('zero-progress page')
      offset = page.nextOffset ?? undefined
    }
    return out
  }
}

interface Case {
  memberCount: number
  padChars: number
  withHeader: boolean
  literalValue: boolean
  preserveVerbatim: boolean
  navigation: boolean
  budgetMax: number
}

function buildComposite(c: Case, salt: string): string {
  const pad = Array.from({ length: Math.max(1, Math.ceil(c.padChars / 120)) }, (_, i) => `段${i}-${salt}-` + 'x'.repeat(100)).join('\n')
  const lines: string[] = []
  if (c.withHeader) lines.push('[OBS | tool=code_run | target=probe | status=ok]')
  lines.push('{')
  for (let m = 0; m < c.memberCount; m += 1) {
    if (c.literalValue && m === 0) {
      lines.push(`  member${m}: ${JSON.stringify(pad)},`)
    } else if (m % 3 === 0) {
      lines.push(`  member${m}: {`, `    inner: ${JSON.stringify('body-' + salt + '-' + m)},`, '  },')
    } else if (m % 3 === 1) {
      lines.push(`  member${m}: [`, `    'arr-${salt}-${m}',`, '  ],')
    } else {
      lines.push(`  member${m}: ident${m}_${salt.length}Expr,`)
    }
  }
  lines.push('}')
  return lines.join('\n')
}

const caseArb: Arbitrary<Case> = {
  generate(rng: Rng) {
    return {
      memberCount: rng.int(0, 7),
      padChars: rng.int(0, 18_000),
      withHeader: rng.bool(),
      literalValue: rng.bool(0.8),
      preserveVerbatim: rng.bool(0.2),
      navigation: rng.bool(),
      budgetMax: rng.pick([1200, 4000, 8000] as const),
    }
  },
  *shrink(c: Case): Iterable<Case> {
    if (c.memberCount > 0) yield { ...c, memberCount: Math.floor(c.memberCount / 2) }
    if (c.padChars > 0) yield { ...c, padChars: Math.floor(c.padChars / 2) }
    if (c.preserveVerbatim) yield { ...c, preserveVerbatim: false }
  },
}

function missingSpillNotice(filePath: string, omittedBytes: number): string {
  return `\n\n(Omitted ${omittedBytes} bytes. Full formatted result stored at: ${filePath}. Use read with offset/limit, or grep this path to search within it.)`
}

describe('PBT composite-manifest and partial-spill invariants', () => {
  it('never exceeds budget, keeps refs byte-exact, is deterministic, and respects preserveVerbatim', async () => {
    await assertAsyncProperty(caseArb, async (c) => {
      const budget = { maxChars: c.budgetMax, warmup: false, consecutiveHits: 1, hitRatio: 0.5 }
      const store = new MemoryStore()
      for (const spillMode of ['none', 'missing'] as const) {
        const full = buildComposite(c, `${c.memberCount}-${spillMode}`)
        const missingPath = `C:/nonexistent-cache-warmup-pbt/missing-${c.memberCount}-${c.budgetMax}.txt`
        const makeInput = (body: string) => ({
          toolName: 'code_run',
          provider: 'open-models-test',
          sessionId: 'pbt-session',
          content: spillMode === 'missing' ? body + missingSpillNotice(missingPath, 12345) : body,
          navigation: c.navigation,
          preserveVerbatim: c.preserveVerbatim,
          budget,
          store,
        })
        const visible = spillMode === 'missing' ? full.slice(0, Math.max(1, Math.floor(full.length * 0.6))) : full
        const input = makeInput(visible)
        const r1 = await projectToolResult(input)
        const r2 = await projectToolResult(input)
        if (r1.preview !== r2.preview || r1.refId !== r2.refId || r1.metrics.strategy !== r2.metrics.strategy) {
          throw new Error(`non-deterministic projection for ${JSON.stringify(c)} / ${spillMode}`)
        }
        if (r1.changed) {
          if (r1.preview === undefined || r1.refId === undefined) throw new Error('changed without preview/refId')
          if (r1.preview.length > c.budgetMax) {
            throw new Error(`preview exceeds budget: ${r1.preview.length} > ${c.budgetMax} (${r1.metrics.strategy})`)
          }
          if (r1.metrics.strategy === 'composite-manifest' || r1.metrics.strategy === 'partial-spill') {
            const stored = await store.readAll('pbt-session', r1.refId)
            if (stored !== visible) throw new Error(`stored ref for ${r1.metrics.strategy} is not byte-identical to projection source`)
          }
          if (r1.metrics.strategy === 'partial-spill') {
            if (!r1.preview.includes('partial source')) throw new Error('partial-spill missing partial source label')
            if (r1.preview.includes(missingPath)) throw new Error('partial-spill leaked dead spill path')
            if (spillMode !== 'missing') throw new Error('partial-spill emitted for non-unrecovered-spill input')
          }
          if (c.preserveVerbatim && (r1.metrics.strategy === 'composite-manifest' || r1.metrics.strategy === 'partial-spill')) {
            throw new Error(`preserveVerbatim violated via ${r1.metrics.strategy}`)
          }
        }
        // Content sensitivity of the stored body: inserting a char before the spill footer must change the stored ref
        const alteredBody = visible + 'X'
        const altered = await projectToolResult(makeInput(alteredBody))
        if (r1.changed && altered.changed && altered.refId === r1.refId) {
          throw new Error('ref collision across distinct stored sources')
        }
      }
    }, { numRuns: 120, seed: 0x4b325f01 })
  })
})
