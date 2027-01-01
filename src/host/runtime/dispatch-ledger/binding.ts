// 头部可能位于首条用户消息、收件方 spliced 的第二块或 tool arguments；解析必须扫描全部文本块。

import { isRecord } from '../../common/json-utils.ts'
import {
  mandateNamespaceKey,
  parseMandateHeader,
  type MandateHeader,
  type MandateParseResult,
} from './header.ts'

export interface SessionEventLike {
  readonly type?: unknown
  readonly seq?: unknown
  readonly time?: unknown
  readonly data?: unknown
}

export interface SessionLike {
  readonly id?: unknown
  readonly header?: {
    readonly parentSession?: unknown
    readonly origin?: unknown
  }
  readonly events?: readonly SessionEventLike[]
  snapshotEvents?(): readonly SessionEventLike[]
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function eventsOf(session: SessionLike): readonly SessionEventLike[] {
  if (!isRecord(session)) return []
  if (Array.isArray(session.events)) return session.events
  const snapshot = (session as { snapshotEvents?: () => unknown }).snapshotEvents
  if (typeof snapshot !== 'function') return []
  try {
    const listed = snapshot.call(session)
    return Array.isArray(listed) ? listed as readonly SessionEventLike[] : []
  } catch {
    return []
  }
}

export function textBlocksOf(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block['type'] !== 'text') continue
    const text = asString(block['text'])
    if (text !== undefined) texts.push(text)
  }
  return texts
}

export function mandateFromTextBlocks(blocks: readonly unknown[]): MandateParseResult {
  let invalid: MandateParseResult | undefined
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block['type'] !== 'text') continue
    const text = asString(block['text'])
    if (text === undefined) continue
    const parsed = parseMandateHeader(text)
    if (parsed.state === 'ok') return parsed
    if (parsed.state === 'invalid' && invalid === undefined) invalid = parsed
  }
  return invalid ?? { state: 'none' }
}

export function mandateFromContent(content: unknown): MandateParseResult {
  return mandateFromTextBlocks(Array.isArray(content) ? content : [])
}

export function heldMandatesOfSession(session: SessionLike): MandateHeader[] {
  const found = new Map<string, MandateHeader>()
  const collect = (content: unknown): void => {
    const parsed = mandateFromContent(content)
    if (parsed.state !== 'ok' || parsed.header === undefined) return
    // A steer message shares the namespace of the held dispatch; never let it overwrite the dispatch header.
    if (parsed.header.kind !== 'dispatch') return
    found.set(mandateNamespaceKey(parsed.header), parsed.header)
  }
  for (const event of eventsOf(session)) {
    const data = event.data
    if (!isRecord(data)) continue
    if (event.type === 'user/message') {
      collect(data['content'])
      continue
    }
    if (event.type === 'agent/inbox/spliced') {
      const inserted = data['inserted']
      if (!Array.isArray(inserted)) continue
      for (const message of inserted) {
        if (!isRecord(message)) continue
        collect(message['content'])
      }
    }
  }
  return [...found.values()]
}

export function parentSessionIdOfSession(session: SessionLike): string | undefined {
  if (!isRecord(session)) return undefined
  const header = (session as Record<string, unknown>)['header']
  if (!isRecord(header)) return undefined
  return asString(header['parentSession'])
}

export function sessionIdOf(session: SessionLike): string | undefined {
  if (!isRecord(session)) return undefined
  return asString((session as Record<string, unknown>)['id'])
}

export interface CatalogChild {
  readonly childId: string
  readonly label?: string
}

export function catalogChildrenOfSession(session: SessionLike): CatalogChild[] {
  const children: CatalogChild[] = []
  const seen = new Set<string>()
  for (const event of eventsOf(session)) {
    if (event.type !== 'subagent/catalog') continue
    const data = event.data
    if (!isRecord(data)) continue
    const childId = asString(data['childId'])
    if (childId === undefined || seen.has(childId)) continue
    seen.add(childId)
    const label = asString(data['label'])
    children.push({ childId, ...label === undefined ? {} : { label } })
  }
  return children
}
