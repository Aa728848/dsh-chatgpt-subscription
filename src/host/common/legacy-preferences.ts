/**
 * One-time import of legacy preferences from `$DSH_HOME/settings.yaml`. Both the live and
 * `.imported` names are read; text parsing avoids adding a YAML dependency.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { PREFERENCES_NAMESPACE } from '../../shared/preferences.ts'
import { dshHomeDir } from './home.ts'

const LEGACY_DOCUMENTS = ['settings.yaml', 'settings.yaml.imported'] as const

/** Stored preference values, or undefined when no document has a non-empty section. */
export async function readLegacyPreferences(homeDir = dshHomeDir()): Promise<Record<string, unknown> | undefined> {
  for (const name of LEGACY_DOCUMENTS) {
    const document = await fs.readFile(path.join(homeDir, name), 'utf8').catch(() => undefined)
    if (document === undefined) continue
    const section = sectionOf(document, PREFERENCES_NAMESPACE)
    if (section !== undefined && Object.keys(section).length > 0) return section
  }
  return undefined
}

function contentLines(document: string): string[] {
  return document.split(/\r?\n/).filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

function entryOf(line: string): { key: string; inline: string } | undefined {
  const match = /^\s*("[^"]*"|'[^']*'|[^:\s][^:]*):(?:\s+(.*))?$/.exec(line)
  if (match === null) return undefined
  const rawKey = match[1]!.trim()
  const quoted = /^(["']).*\1$/.test(rawKey)
  return { key: quoted ? rawKey.slice(1, -1) : rawKey, inline: (match[2] ?? '').trim() }
}

function parseMap(lines: readonly string[], indent: number): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    const own = indentOf(line)
    if (own < indent) break
    index += 1
    if (own > indent) continue
    const entry = entryOf(line)
    if (entry === undefined) continue
    if (entry.inline !== '') {
      result[entry.key] = parseScalar(entry.inline)
      continue
    }
    const body: string[] = []
    while (index < lines.length && indentOf(lines[index]!) > own) body.push(lines[index++]!)
    if (body.length === 0) continue
    const childIndent = indentOf(body[0]!)
    const nested = body[0]!.trimStart().startsWith('-')
      ? parseSequence(body, childIndent)
      : parseMap(body, childIndent)
    if (nested !== undefined) result[entry.key] = nested
  }
  return result
}

function parseSequence(lines: readonly string[], indent: number): unknown[] | undefined {
  const result: unknown[] = []
  for (const line of lines) {
    const text = line.trimStart()
    if (indentOf(line) < indent) break
    if (!text.startsWith('-')) return undefined
    const item = text.slice(1).trim()
    if (item === '' || entryOf(item) !== undefined) return undefined
    result.push(parseScalar(item))
  }
  return result
}

function stripComment(raw: string): string {
  if (raw.startsWith('"') || raw.startsWith("'")) return raw
  const index = raw.search(/\s#/)
  return index === -1 ? raw : raw.slice(0, index).trimEnd()
}

function closingQuoteIndex(text: string, quote: string): number | undefined {
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]
    if (quote === '"' && char === '\\') {
      index += 1
      continue
    }
    if (char !== quote) continue
    if (quote === "'" && text[index + 1] === "'") {
      index += 1
      continue
    }
    return index
  }
  return undefined
}

function parseQuoted(text: string): unknown | undefined {
  const quote = text[0]
  if (quote !== '"' && quote !== "'") return undefined
  const end = closingQuoteIndex(text, quote)
  if (end === undefined) return undefined
  const value = text.slice(1, end)
  if (quote === "'") return value.replace(/''/g, "'")
  try {
    return JSON.parse(text.slice(0, end + 1)) as unknown
  } catch {
    return value
  }
}

function parseScalar(raw: string): unknown {
  const text = stripComment(raw)
  const quoted = parseQuoted(text)
  if (quoted !== undefined) return quoted
  if (text.startsWith('[') && text.endsWith(']')) {
    return text.slice(1, -1).split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '')
      .map((item) => parseScalar(item))
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === '' || text === 'null' || text === '~') return null
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text)
  return text
}

function sectionOf(document: string, id: string): Record<string, unknown> | undefined {
  const lines = contentLines(document)
  const start = lines.findIndex((line) => indentOf(line) === 0 && entryOf(line)?.key === id)
  if (start === -1) return undefined
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (indentOf(line) === 0) break
    body.push(line)
  }
  if (body.length === 0) return undefined
  return parseMap(body, indentOf(body[0]!))
}
