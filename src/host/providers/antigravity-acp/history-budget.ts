/**
 * UTF-8/JSON accounting and bounded selection for ACP prompt projection.
 * Text bytes are measured on serialized blocks because ACP carries JSON, not raw strings.
 */

import type { AcpPromptBlock } from './history.ts'

export interface PromptBudgetEntry {
  readonly blocks: readonly AcpPromptBlock[]
  /** Lower priorities are dropped first when the serialized text exceeds the budget. */
  readonly priority?: number
  /** Essential entries are kept (and shortened only as a last resort) before optional ones. */
  readonly essential?: boolean
}

export interface PromptBudgetResult {
  blocks: AcpPromptBlock[]
  lossy: boolean
}

type TextPromptBlock = Extract<AcpPromptBlock, { type: 'text' }>

interface SourceEntry {
  blocks: AcpPromptBlock[]
  priority: number
  essential: boolean
  bytes: number
}

interface TextItem {
  entryIndex: number
  block: TextPromptBlock
  bytes: number
  order: number
}

interface TruncatedText {
  text: string
  bytes: number
}

const PROMPT_TRUNCATION_MARKER = '\n…[truncated to fit the Antigravity request budget]…\n'
const OMISSION_NOTICE = '[history budget] Some earlier or lower-priority content was omitted to fit the ACP prompt size limit.'
const SHORT_OMISSION_NOTICE = '[history budget: content omitted]'

export function promptBlockBytes(block: AcpPromptBlock): number {
  if (block.type !== 'text') return 0
  return Buffer.byteLength(JSON.stringify(block), 'utf8')
}

export function promptTextBytes(blocks: readonly AcpPromptBlock[]): number {
  let total = 0
  for (const block of blocks) total += promptBlockBytes(block)
  return total
}

const MARKER_BLOCK_BYTES = promptBlockBytes({ type: 'text', text: PROMPT_TRUNCATION_MARKER })
const FULL_NOTICE_BLOCK_BYTES = promptBlockBytes({ type: 'text', text: OMISSION_NOTICE })
const SHORT_NOTICE_BLOCK_BYTES = promptBlockBytes({ type: 'text', text: SHORT_OMISSION_NOTICE })

/** Move a prefix cut back to the leading byte of a complete UTF-8 code point. */
function alignPrefixEnd(bytes: Buffer, requested: number): number {
  let index = Math.max(0, Math.min(requested, bytes.length))
  if (index === bytes.length) return index
  while (index > 0 && (bytes[index]! & 0xc0) === 0x80) index -= 1
  return index
}

/** Move a suffix cut forward to the leading byte of the next complete UTF-8 code point. */
function alignSuffixStart(bytes: Buffer, requested: number): number {
  let index = Math.max(0, Math.min(requested, bytes.length))
  while (index < bytes.length && (bytes[index]! & 0xc0) === 0x80) index += 1
  return index
}

/**
 * Shorten a text block to an exact serialized JSON byte target.
 *
 * Kept raw bytes are split between a prefix and suffix, both cut on UTF-8 boundaries.
 * Binary search measures the actually serialized candidate, so quotes, backslashes
 * and control characters are charged at their escaped byte cost instead of raw size.
 */
function truncateTextBlock(text: string, targetBytes: number): TruncatedText | undefined {
  if (targetBytes < MARKER_BLOCK_BYTES) return undefined
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length === 0) return undefined
  const candidate = (keptRaw: number): TruncatedText => {
    const prefixEnd = alignPrefixEnd(bytes, Math.floor(keptRaw * 0.6))
    const suffixBudget = Math.max(0, keptRaw - prefixEnd)
    const suffixStart = alignSuffixStart(bytes, bytes.length - Math.min(bytes.length - prefixEnd, suffixBudget))
    const shortened = `${bytes.subarray(0, prefixEnd).toString('utf8')}${PROMPT_TRUNCATION_MARKER}${bytes.subarray(suffixStart).toString('utf8')}`
    const block: AcpPromptBlock = { type: 'text', text: shortened }
    return { text: shortened, bytes: promptBlockBytes(block) }
  }
  const markerOnly = candidate(0)
  if (markerOnly.bytes > targetBytes) return undefined
  let low = 0
  // Serialized JSON is never shorter than the raw kept UTF-8 bytes, so the
  // target bounds the search range even when the original payload is enormous.
  let high = Math.min(bytes.length, targetBytes)
  let best = markerOnly
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const shortened = candidate(middle)
    if (shortened.bytes <= targetBytes) {
      best = shortened
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best
}

/**
 * Fit prompt blocks into a serialized UTF-8 text budget.
 *
 * Optional entries are removed from the lowest priority upward, then essential empty
 * blocks are discarded and remaining essential text is shortened largest-first. One
 * explicit omission notice accounts for the loss; tiny budgets too small for that notice
 * still stay bounded and report `lossy`.
 */
export function fitPromptEntries(
  entries: readonly PromptBudgetEntry[],
  maxBytes: number,
): PromptBudgetResult {
  const limit = maxBytes === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
  const source: SourceEntry[] = []
  const textItems: TextItem[] = []
  let total = 0
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]
    if (entry === undefined) continue
    let bytes = 0
    const blocks: AcpPromptBlock[] = []
    for (const block of entry.blocks) {
      if (block.type !== 'text') {
        blocks.push(block)
        continue
      }
      const clone: TextPromptBlock = { ...block }
      const blockBytes = promptBlockBytes(clone)
      bytes += blockBytes
      textItems.push({ entryIndex, block: clone, bytes: blockBytes, order: textItems.length })
      blocks.push(clone)
    }
    total += bytes
    source.push({
      blocks,
      priority: entry.priority ?? 0,
      essential: entry.essential === true,
      bytes,
    })
  }
  if (total <= limit) return { blocks: source.flatMap((entry) => entry.blocks), lossy: false }

  let notice = ''
  let reserve = 0
  // The long explanation is kept only when at least a truncation marker still
  // fits beside it; tighter budgets use the short notice so the task survives.
  if (FULL_NOTICE_BLOCK_BYTES + MARKER_BLOCK_BYTES <= limit) {
    notice = OMISSION_NOTICE
    reserve = FULL_NOTICE_BLOCK_BYTES
  } else if (SHORT_NOTICE_BLOCK_BYTES <= limit) {
    notice = SHORT_OMISSION_NOTICE
    reserve = SHORT_NOTICE_BLOCK_BYTES
  }
  const contentLimit = limit === Number.POSITIVE_INFINITY ? limit : Math.max(0, limit - reserve)

  const dropped = new Set<number>()
  const optional = source
    .map((entry, index) => ({ entry, index }))
    .filter((item) => !item.entry.essential && item.entry.bytes > 0)
    .sort((left, right) => left.entry.priority - right.entry.priority || left.index - right.index)
  for (const item of optional) {
    if (total <= contentLimit) break
    total -= item.entry.bytes
    dropped.add(item.index)
  }

  const removedBlocks = new Set<AcpPromptBlock>()
  if (total > contentLimit) {
    const texts: TextItem[] = []
    for (const item of textItems) {
      if (dropped.has(item.entryIndex)) continue
      if (item.block.text === '') {
        removedBlocks.add(item.block)
        total -= item.bytes
        continue
      }
      texts.push(item)
    }
    // Sizes were measured once above; sorting never re-serializes escaped payloads.
    texts.sort((left, right) => right.bytes - left.bytes || left.order - right.order)
    for (const item of texts) {
      if (total <= contentLimit) break
      const current = item.bytes
      const excess = total - contentLimit
      const shortened = truncateTextBlock(item.block.text, current - excess)
      if (shortened === undefined) {
        removedBlocks.add(item.block)
        total -= current
        continue
      }
      item.block.text = shortened.text
      if (shortened.bytes >= current) {
        removedBlocks.add(item.block)
        total -= current
        continue
      }
      total -= current - shortened.bytes
    }
    for (const entry of source) {
      entry.blocks = entry.blocks.filter((block) => !removedBlocks.has(block))
    }
  }

  const noticeBlock: AcpPromptBlock | undefined = notice === '' ? undefined : { type: 'text', text: notice }
  let firstDropped = -1
  for (const index of dropped) {
    if (firstDropped === -1 || index < firstDropped) firstDropped = index
  }
  const blocks: AcpPromptBlock[] = []
  let inserted = false
  for (let index = 0; index < source.length; index += 1) {
    if (dropped.has(index)) {
      if (!inserted && noticeBlock !== undefined) {
        blocks.push(noticeBlock)
        inserted = true
      }
      continue
    }
    blocks.push(...(source[index]?.blocks ?? []))
    if (firstDropped === -1 && index === source.length - 1 && noticeBlock !== undefined && !inserted) {
      // No entry was dropped; place the notice before the trailing protected block when possible.
      if (blocks.length > 1) {
        blocks.splice(blocks.length - 1, 0, noticeBlock)
      } else {
        blocks.push(noticeBlock)
      }
      inserted = true
    }
  }
  if (!inserted && noticeBlock !== undefined) blocks.push(noticeBlock)
  return { blocks, lossy: true }
}
