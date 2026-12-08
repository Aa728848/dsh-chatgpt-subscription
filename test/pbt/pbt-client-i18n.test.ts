/**
 * Exhaustive structural & property-based proofs for 3-language host i18n
 * (zh / en / ru) and client locale dictionaries across every registered
 * namespace: exact key parity, placeholder `{name}` parity, no empty values,
 * no unclosed `{` / `}` braces, and resilient Russian pack registration.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import { en as hostEn, interpolate, ru as hostRu, translate, zh as hostZh, type HostLocaleKey } from '../../src/host/common/i18n/index.ts'
import { RU_LOCALE, installRussianLocale } from '../../src/client/locales-ru/index.ts'

/** Extract `{name}` interpolation placeholders and validate all braces are balanced. */
function inspectPlaceholders(text: string): { placeholders: Set<string>; balanced: boolean } {
  const placeholders = new Set<string>()
  let depth = 0
  let tokenStart = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '{') {
      // Allow escaped double braces `{{`
      if (text[i + 1] === '{') { i++; continue }
      depth++
      if (depth === 1) tokenStart = i + 1
    } else if (ch === '}') {
      if (text[i + 1] === '}') { i++; continue }
      depth--
      if (depth < 0) return { placeholders, balanced: false }
      if (depth === 0 && tokenStart >= 0) {
        const inner = text.slice(tokenStart, i).trim()
        if (/^[a-zA-Z0-9_]+$/.test(inner)) placeholders.add(inner)
        tokenStart = -1
      }
    }
  }
  return { placeholders, balanced: depth === 0 }
}

function collectLocaleFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'locales-ru') continue
      collectLocaleFiles(full, out)
    } else if (entry.name === 'locales.ts' || entry.name === 'model-checklist-labels.ts') {
      out.push(full)
    }
  }
  return out
}

interface LoadedNamespace {
  file: string
  ns: string
  zh: Record<string, string>
  en: Record<string, string>
}

async function loadAllClientNamespaces(): Promise<LoadedNamespace[]> {
  const files = collectLocaleFiles(path.resolve('src/client')).sort()
  const result: LoadedNamespace[] = []
  for (const file of files) {
    const mod = await import(pathToFileURL(file).href) as Record<string, unknown>
    const nsKey = Object.keys(mod).find((k) => (k === 'NS' || k.startsWith('NS_')) && typeof mod[k] === 'string')
    if (nsKey === undefined) continue
    const ns = mod[nsKey] as string
    const dicts = mod.dictionaries as { zh?: Record<string, string>; en?: Record<string, string> } | undefined
    const zh = (mod.zh ?? dicts?.zh) as Record<string, string> | undefined
    const en = (mod.en ?? dicts?.en) as Record<string, string> | undefined
    if (zh && en && typeof zh === 'object' && typeof en === 'object') {
      result.push({ file: path.relative(process.cwd(), file).replace(/\\/g, '/'), ns, zh, en })
    }
  }
  return result
}

function collectRussianDictionaries(): Map<string, Record<string, string>> {
  const registered = new Map<string, Record<string, string>>()
  const fakeCtx = {
    locale: {
      addLanguage: () => () => {},
      register: (ns: string, lang: string, dict: Record<string, string>) => {
        expect(lang).toBe(RU_LOCALE)
        registered.set(ns, dict)
        return () => {}
      },
    },
    effect: (fn: () => unknown) => { fn() },
  }
  installRussianLocale(fakeCtx as never)
  return registered
}

describe('Host & Client i18n Completeness and Placeholder Invariants (PBT)', () => {
  it('PROVES host i18n zh / en / ru have identical key sets, identical {name} placeholders, non-empty values, and balanced braces', () => {
    const zhKeys = Object.keys(hostZh).sort()
    const enKeys = Object.keys(hostEn).sort()
    const ruKeys = Object.keys(hostRu).sort()
    expect(zhKeys.length).toBeGreaterThan(0)
    expect(enKeys).toEqual(zhKeys)
    expect(ruKeys).toEqual(zhKeys)

    const zhRec = hostZh as Record<string, string>
    const enRec = hostEn as Record<string, string>
    const ruRec = hostRu as Record<string, string>

    for (const key of zhKeys) {
      const z = zhRec[key]!
      const e = enRec[key]!
      const r = ruRec[key]!
      expect(z.trim().length, `host zh.${key} empty`).toBeGreaterThan(0)
      expect(e.trim().length, `host en.${key} empty`).toBeGreaterThan(0)
      expect(r.trim().length, `host ru.${key} empty`).toBeGreaterThan(0)

      const pz = inspectPlaceholders(z)
      const pe = inspectPlaceholders(e)
      const pr = inspectPlaceholders(r)
      expect(pz.balanced, `host zh.${key} unbalanced braces: ${z}`).toBe(true)
      expect(pe.balanced, `host en.${key} unbalanced braces: ${e}`).toBe(true)
      expect(pr.balanced, `host ru.${key} unbalanced braces: ${r}`).toBe(true)
      expect([...pe.placeholders].sort(), `host en.${key} placeholders mismatch`).toEqual([...pz.placeholders].sort())
      expect([...pr.placeholders].sort(), `host ru.${key} placeholders mismatch`).toEqual([...pz.placeholders].sort())
    }
  })

  it('PROVES host interpolate & translate substitute provided values cleanly without leaving literal markers or crashing on special characters', () => {
    const allKeys = Object.keys(hostZh) as HostLocaleKey[]
    const localeArb = arb.constantFrom<'zh' | 'en' | 'ru'>('zh', 'en', 'ru')
    const valArb = arb.string({ minLength: 1, maxLength: 12, alphabet: 'abcXYZ012_-$/' })

    assertProperty(
      arb.tuple(arb.constantFrom(...allKeys), localeArb, valArb),
      ([key, locale, replacement]) => {
        const template = (locale === 'zh' ? hostZh : locale === 'en' ? hostEn : hostRu)[key]
        const { placeholders } = inspectPlaceholders(template)
        const params: Record<string, string> = {}
        for (const p of placeholders) params[p] = `${p}=${replacement}`
        const rendered = translate(locale, key, params)
        expect(rendered.length).toBeGreaterThan(0)
        for (const p of placeholders) {
          expect(rendered).toContain(`${p}=${replacement}`)
        }
        // Dollar signs in replacement must not act as String.prototype.replace backreferences
        expect(interpolate('v={x}', { x: '$$&$1' })).toBe('v=$$&$1')
      },
      { numRuns: 150, seed: 6001 },
    )
  })

  it('PROVES every client locales.ts namespace has identical zh / en keys, complete Russian coverage (when registered), non-empty values, balanced braces, and matching placeholders', async () => {
    const namespaces = await loadAllClientNamespaces()
    expect(namespaces.length).toBeGreaterThanOrEqual(30)
    const ruDicts = collectRussianDictionaries()

    const seenNs = new Set<string>()
    for (const { file, ns, zh, en } of namespaces) {
      expect(seenNs.has(ns), `duplicate client namespace ${ns} in ${file}`).toBe(false)
      seenNs.add(ns)

      const zhKeys = Object.keys(zh).sort()
      const enKeys = Object.keys(en).sort()
      expect(zhKeys.length, `${file} empty zh dictionary`).toBeGreaterThan(0)
      expect(enKeys, `${file} (${ns}) en/zh key mismatch`).toEqual(zhKeys)

      const intentionallyEmpty = new Set(['dsh-qoder:quotaNoUnit'])
      for (const k of zhKeys) {
        const zv = zh[k]!
        const ev = en[k]!
        const allowEmpty = intentionallyEmpty.has(`${ns}:${k}`)
        expect(typeof zv).toBe('string')
        expect(typeof ev).toBe('string')
        if (allowEmpty) {
          expect(zv).toBe('')
          expect(ev).toBe('')
        } else {
          expect(zv.trim().length, `${file} zh.${k} empty`).toBeGreaterThan(0)
          expect(ev.trim().length, `${file} en.${k} empty`).toBeGreaterThan(0)
        }
        const pz = inspectPlaceholders(zv)
        const pe = inspectPlaceholders(ev)
        expect(pz.balanced, `${file} zh.${k} unbalanced braces: ${zv}`).toBe(true)
        expect(pe.balanced, `${file} en.${k} unbalanced braces: ${ev}`).toBe(true)
        expect([...pe.placeholders].sort(), `${file} en.${k} placeholder mismatch`).toEqual([...pz.placeholders].sort())
      }

      const ru = ruDicts.get(ns)
      if (ru !== undefined) {
        const ruKeys = Object.keys(ru).sort()
        expect(ruKeys, `locales-ru for ${ns} (${file}) key mismatch`).toEqual(zhKeys)
        for (const k of zhKeys) {
          const rv = ru[k]!
          const allowEmpty = intentionallyEmpty.has(`${ns}:${k}`)
          expect(typeof rv).toBe('string')
          if (allowEmpty) {
            expect(rv).toBe('')
          } else {
            expect(rv.trim().length, `locales-ru ${ns}.${k} empty`).toBeGreaterThan(0)
          }
          const pr = inspectPlaceholders(rv)
          const pz = inspectPlaceholders(zh[k]!)
          expect(pr.balanced, `locales-ru ${ns}.${k} unbalanced braces: ${rv}`).toBe(true)
          expect([...pr.placeholders].sort(), `locales-ru ${ns}.${k} placeholder mismatch`).toEqual([...pz.placeholders].sort())
        }
      }
    }

    // Every registered Russian dictionary must correspond to an existing client namespace
    for (const ruNs of ruDicts.keys()) {
      expect(seenNs.has(ruNs), `orphan Russian dictionary namespace ${ruNs}`).toBe(true)
    }
  })

  it('PROVES installRussianLocale tolerates an already-registered ru language and duplicate namespace registrations without aborting remaining dictionaries', () => {
    const registered: string[] = []
    let registerCalls = 0
    const fakeCtx = {
      locale: {
        addLanguage: () => { throw new Error('language ru already registered') },
        register: (ns: string) => {
          registerCalls++
          if (registerCalls === 1) throw new Error(`namespace ${ns} already registered`)
          registered.push(ns)
          return () => {}
        },
      },
      effect: (fn: () => unknown) => { fn() },
    }
    expect(() => installRussianLocale(fakeCtx as never)).not.toThrow()
    expect(registered.length).toBeGreaterThanOrEqual(30)
  })
})
