/**
 * Meta-tests validating `test/pbt/fix-commit-ledger.json` schema integrity,
 * commit uniqueness, total count (437), accurate summary tallies, existing
 * `propertyRef` file targets, and UTF-8 BOM-free encoding across `test/pbt/`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ALLOWED_STATUSES = new Set([
  'covered',
  'pending',
  'static-or-meta',
  'static-invariant',
  'external-or-superseded',
])

interface LedgerEntry {
  hash: string
  short: string
  date: string
  kind: string
  scope: string | null
  subject: string
  category: string
  status: string
  propertyRef: string | null
  reason?: string
  srcFiles: string[]
}

interface LedgerDocument {
  baselineHead: string
  totalCommits: number
  summary: Record<string, number>
  entries: LedgerEntry[]
}

const LEDGER_PATH = path.resolve('test/pbt/fix-commit-ledger.json')

describe('PBT fix-commit-ledger integrity', () => {
  it('enforces exact count (437), unique hashes/short hashes, complete schema, and accurate summary tallies', () => {
    const raw = fs.readFileSync(LEDGER_PATH)
    expect(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, 'ledger must be BOM-free').toBe(false)

    const doc = JSON.parse(raw.toString('utf8')) as LedgerDocument
    expect(typeof doc.baselineHead).toBe('string')
    expect(doc.baselineHead.length).toBeGreaterThanOrEqual(7)
    expect(doc.totalCommits).toBe(437)
    expect(Array.isArray(doc.entries)).toBe(true)
    expect(doc.entries.length).toBe(437)

    const seenHash = new Set<string>()
    const seenShort = new Set<string>()
    const computed: Record<string, number> = {}

    for (const entry of doc.entries) {
      expect(entry.hash).toMatch(/^[0-9a-f]{40}$/)
      expect(entry.short).toBe(entry.hash.slice(0, 8))
      expect(seenHash.has(entry.hash), `duplicate hash ${entry.hash}`).toBe(false)
      expect(seenShort.has(entry.short), `duplicate short ${entry.short}`).toBe(false)
      seenHash.add(entry.hash)
      seenShort.add(entry.short)

      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(typeof entry.kind === 'string' && entry.kind.length > 0).toBe(true)
      expect(entry.scope === null || typeof entry.scope === 'string').toBe(true)
      expect(typeof entry.subject === 'string' && entry.subject.length > 0).toBe(true)
      expect(typeof entry.category === 'string' && entry.category.length > 0).toBe(true)
      expect(ALLOWED_STATUSES.has(entry.status), `unknown status ${entry.status} on ${entry.short}`).toBe(true)
      expect(Array.isArray(entry.srcFiles)).toBe(true)
      for (const f of entry.srcFiles) {
        expect(typeof f === 'string' && f.length > 0).toBe(true)
      }

      computed[entry.status] = (computed[entry.status] ?? 0) + 1
    }

    expect(doc.summary).toEqual(computed)
    const sumTotal = Object.values(doc.summary).reduce((a, b) => a + b, 0)
    expect(sumTotal).toBe(437)
  })

  it('verifies every covered / static-invariant propertyRef points to a real existing file and external-or-superseded carries a reason', () => {
    const doc = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8')) as LedgerDocument
    for (const entry of doc.entries) {
      if (entry.status === 'covered' || entry.status === 'static-invariant') {
        expect(typeof entry.propertyRef, `${entry.short} missing propertyRef`).toBe('string')
        const ref = entry.propertyRef!
        const hashIdx = ref.indexOf('#')
        expect(hashIdx, `${entry.short} propertyRef must contain #<anchor>: ${ref}`).toBeGreaterThan(0)
        const filePart = ref.slice(0, hashIdx)
        const anchorPart = ref.slice(hashIdx + 1)
        expect(anchorPart.trim().length, `${entry.short} empty anchor: ${ref}`).toBeGreaterThan(0)
        expect(fs.existsSync(path.resolve(filePart)), `${entry.short} target file missing: ${filePart}`).toBe(true)
      }
      if (entry.status === 'static-invariant' || entry.status === 'external-or-superseded') {
        expect(typeof entry.reason === 'string' && entry.reason.trim().length > 0, `${entry.short} missing reason`).toBe(true)
      }
      if (entry.status === 'pending' || entry.status === 'external-or-superseded') {
        expect(entry.propertyRef, `${entry.short} should have null propertyRef`).toBeNull()
      }
    }
  })

  it('verifies every file in test/pbt/ is UTF-8 BOM-free', () => {
    const dir = path.resolve('test/pbt')
    const files = fs.readdirSync(dir)
    expect(files.length).toBeGreaterThanOrEqual(8)
    for (const name of files) {
      const full = path.join(dir, name)
      if (!fs.statSync(full).isFile()) continue
      const buf = fs.readFileSync(full)
      expect(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, `${name} contains UTF-8 BOM`).toBe(false)
    }
  })
})
