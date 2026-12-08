/**
 * Stable bootstrap-prefix ordering. Only the initial harness bootstrap moves
 * ahead of the user task; dynamic updates keep their history position.
 */
import {
  extractSystemText,
  leadingSystemEndIndex,
  type GenerateOptions,
  type Message,
} from './llm-compat.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from './prompt-cache-policy.ts'
import { isAuxiliaryRequest } from './prefix-request-coordinator.ts'

const TOOLS_HASH_CACHE = new WeakMap<readonly unknown[], string>()
const SYS_HASH_CACHE = new Map<string, string>()
const MAX_SYS_HASH_CACHE = 64
const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstTextOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() === '' ? undefined : content
  if (!Array.isArray(content)) return undefined
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') return block.text
    if (block.type === 'tool-result') {
      const nested = firstTextOf(block.content)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function isToolResultMessage(message: Message | undefined): boolean {
  return message?.source?.kind === 'tool'
}

export function classifyBootstrapUserMessage(message: Message): 1 | 2 | 3 | 4 | null {
  if (message.role !== 'user' || isToolResultMessage(message)) return null
  const source = isRecord(message.source) ? message.source : undefined
  const kind = source !== undefined && typeof source.kind === 'string' ? source.kind : undefined
  const text = firstTextOf(message.content)?.trimStart() ?? ''
  if (kind === 'progress-updates-language' || text.startsWith('Progress update output language override:')) return 1
  if (text.startsWith('<system-reminder>\nThe following workspace instructions') || (
    kind === 'agent-instructions'
    && !text.startsWith('<system-reminder>\nUpdated instructions')
    && !text.startsWith('<system-reminder>\nAdditional instructions')
    && !text.startsWith('<system-reminder>\nInstructions removed')
  )) return 2
  if (text.startsWith('<system-reminder>\nA skill is a reusable set of task-specific instructions.') || (
    kind === 'skill-catalog' && !text.startsWith('<system-reminder>\nThe available skill catalog changed.')
  )) return 3
  if (kind === 'runtime-context' || text.startsWith('Current runtime context. This snapshot supersedes')) return 4
  return null
}

function isCompactCheckpointMessage(message: Message | undefined): boolean {
  if (message === undefined || message.role !== 'user' || isToolResultMessage(message)) return false
  const source = isRecord(message.source) ? message.source : undefined
  if (source !== undefined && source.kind === 'compact-checkpoint') return true
  return firstTextOf(message.content)?.trimStart().startsWith('This is an automatically generated checkpoint condensing') === true
}

/** Global instructions precede workspace instructions without reordering equals. */
function normalizeAgentInstructionsMessage(message: Message): Message {
  if (!Array.isArray(message.content) || message.content.length !== 1) return message
  const first = message.content[0]
  if (!isRecord(first) || first.type !== 'text' || typeof first.text !== 'string') return message
  const raw = first.text
  const marker = '\n\nInstructions from: '
  const firstIdx = raw.indexOf(marker)
  if (firstIdx < 0) return message
  const closeTag = '\n</system-reminder>'
  const closeIdx = raw.lastIndexOf(closeTag)
  if (closeIdx <= firstIdx + marker.length) return message
  const header = raw.slice(0, firstIdx)
  // Skip the full marker so section[0] matches the same prefix-stripped shape as section[1..n].
  const body = raw.slice(firstIdx + marker.length, closeIdx)
  const tail = raw.slice(closeIdx)
  const sections = body.split(marker)
  if (sections.length < 2) return message
  const tagged = sections.map((sec, idx) => {
    const firstLineEnd = sec.indexOf('\n')
    const sourcePath = (firstLineEnd < 0 ? sec : sec.slice(0, firstLineEnd)).trim()
    const global = sourcePath.startsWith('~/') || sourcePath.startsWith('~\\') || sourcePath.includes('/.dsh/') || sourcePath.includes('\\.dsh\\')
    return { sec, idx, rank: global ? 0 : 1 }
  })
  if (!tagged.some((item, i) => i > 0 && item.rank < tagged[i - 1]!.rank)) return message
  tagged.sort((a, b) => a.rank - b.rank || a.idx - b.idx)
  const rebuilt = `${header}${marker}${tagged.map(item => item.sec).join(marker)}${tail}`
  return { ...message, content: [{ ...first, text: rebuilt }] as unknown as Message['content'] }
}

export function orderStaticPrefixMessages(messages: readonly Message[]): Message[] {
  try {
    if (messages.length <= 1) return [...messages]
    let leadEnd = 0
    while (leadEnd < messages.length && messages[leadEnd]!.role === 'user' && !isToolResultMessage(messages[leadEnd])) leadEnd += 1

    if (leadEnd > 0 && isCompactCheckpointMessage(messages[0])) {
      let seenMask = 0
      for (let i = 0; i < leadEnd; i++) {
        const tier = classifyBootstrapUserMessage(messages[i]!)
        if (tier !== null) seenMask |= 1 << tier
      }
      if ((seenMask & 0b0110) === 0) {
        let h1: { index: number; message: Message } | undefined
        let h2: { index: number; message: Message } | undefined
        let h3: { index: number; message: Message } | undefined
        for (let i = leadEnd; i < messages.length; i++) {
          const msg = messages[i]!
          const tier = classifyBootstrapUserMessage(msg)
          if (tier === null || tier === 4 || (seenMask & (1 << tier)) !== 0) continue
          if (tier === 1 && h1 === undefined) h1 = { index: i, message: msg }
          else if (tier === 2 && h2 === undefined) h2 = { index: i, message: normalizeAgentInstructionsMessage(msg) }
          else if (tier === 3 && h3 === undefined) h3 = { index: i, message: msg }
          if ((h1 !== undefined || (seenMask & 2) !== 0) && (h2 !== undefined || (seenMask & 4) !== 0) && (h3 !== undefined || (seenMask & 8) !== 0)) break
        }
        if (h1 !== undefined || h2 !== undefined || h3 !== undefined) {
          const out: Message[] = []
          if (h1 !== undefined) out.push(h1.message)
          if (h2 !== undefined) out.push(h2.message)
          if (h3 !== undefined) out.push(h3.message)
          for (let i = 0; i < messages.length; i++) {
            if (i === h1?.index || i === h2?.index || i === h3?.index) continue
            out.push(messages[i]!)
          }
          return out
        }
      }
    }

    if (leadEnd <= 1) return [...messages]
    let seenMask = 0
    const tagged: Array<{ message: Message; rank: number; index: number }> = []
    let hasBootstrap = false
    let needsReorder = false
    let prevRank = 0
    for (let i = 0; i < leadEnd; i++) {
      const raw = messages[i]!
      const tier = classifyBootstrapUserMessage(raw)
      let msg = raw
      let rank = 5
      if (tier !== null && (seenMask & (1 << tier)) === 0) {
        seenMask |= 1 << tier
        hasBootstrap = true
        rank = tier
        if (tier === 2) msg = normalizeAgentInstructionsMessage(raw)
      }
      if ((i > 0 && rank < prevRank) || msg !== raw) needsReorder = true
      prevRank = rank
      tagged.push({ message: msg, rank, index: i })
    }
    if (!hasBootstrap || !needsReorder) return [...messages]
    tagged.sort((a, b) => a.rank - b.rank || a.index - b.index)
    const out = messages.slice()
    for (let i = 0; i < leadEnd; i++) out[i] = tagged[i]!.message
    return out
  } catch {
    return [...messages]
  }
}

/** Disabled providers keep object identity. */
export function withStaticPrefixOrdering<T extends GenerateOptions>(
  provider: string,
  options: T,
  override?: PromptCacheOverride,
): T {
  if (!promptCachePolicyOf(provider, override).staticPrefix) return options
  const messages = orderStaticPrefixMessages(options.messages)
  const changed = messages.some((message, index) => message !== options.messages[index])
  return changed ? { ...options, messages } : options
}

function hashTextUpdate(hash: number, text: string): number {
  let h = hash
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, FNV_PRIME)
  }
  return h
}

function hashContentUpdate(hash: number, content: unknown): number {
  if (typeof content === 'string') return hashTextUpdate(hash, content)
  if (!Array.isArray(content)) return hash
  let h = hash
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') h = hashTextUpdate(h, block.text)
    else if (block.type === 'tool-result') h = hashContentUpdate(h, block.content)
  }
  return h
}

function prefixFingerprint(text: string): string {
  return (hashTextUpdate(FNV_OFFSET, text) >>> 0).toString(16)
}

function hashTools(tools: readonly { name: string; description?: string; parameters?: unknown }[] | undefined): string {
  if (tools === undefined || tools.length === 0) return 'none'
  const cached = TOOLS_HASH_CACHE.get(tools)
  if (cached !== undefined) return cached
  const computed = prefixFingerprint(JSON.stringify(tools.map(tool => [tool.name, tool.description ?? '', tool.parameters ?? {}])))
  TOOLS_HASH_CACHE.set(tools, computed)
  return computed
}

/** Extract the ordered leading tier 1/2/3 messages without cloning the entire history. */
function hashStaticBootstrapPrefix(messages: readonly Message[]): string {
  const len = messages.length
  if (len === 0) return 'none'
  let t1: Message | undefined
  let t2: Message | undefined
  let t3: Message | undefined
  let leadEnd = 0
  while (leadEnd < len && messages[leadEnd]!.role === 'user' && !isToolResultMessage(messages[leadEnd])) leadEnd += 1

  if (leadEnd > 0 && isCompactCheckpointMessage(messages[0])) {
    let seenMask = 0
    for (let i = 0; i < leadEnd; i++) {
      const tier = classifyBootstrapUserMessage(messages[i]!)
      if (tier !== null) seenMask |= 1 << tier
    }
    if ((seenMask & 0b0110) === 0) {
      for (let i = leadEnd; i < len; i++) {
        const msg = messages[i]!
        const tier = classifyBootstrapUserMessage(msg)
        if (tier === 1 && t1 === undefined) t1 = msg
        else if (tier === 2 && t2 === undefined) t2 = normalizeAgentInstructionsMessage(msg)
        else if (tier === 3 && t3 === undefined && (seenMask & 8) === 0) t3 = msg
        if (t1 && t2 && (t3 || (seenMask & 8) !== 0)) break
      }
    }
    if (!t1 && !t2 && !t3 && leadEnd > 1) {
      for (let i = 0; i < leadEnd; i++) {
        const msg = messages[i]!
        const tier = classifyBootstrapUserMessage(msg)
        if (tier === 1 && !t1) t1 = msg
        else if (tier === 2 && !t2) t2 = normalizeAgentInstructionsMessage(msg)
        else if (tier === 3 && !t3) t3 = msg
      }
    }
  } else if (leadEnd === 1) {
    const msg = messages[0]!
    const tier = classifyBootstrapUserMessage(msg)
    if (tier === 1) t1 = msg
    else if (tier === 2) t2 = msg
    else if (tier === 3) t3 = msg
  } else if (leadEnd > 1) {
    for (let i = 0; i < leadEnd; i++) {
      const msg = messages[i]!
      const tier = classifyBootstrapUserMessage(msg)
      if (tier === 1 && !t1) t1 = msg
      else if (tier === 2 && !t2) t2 = normalizeAgentInstructionsMessage(msg)
      else if (tier === 3 && !t3) t3 = msg
    }
  }

  let h = FNV_OFFSET
  let count = 0
  for (const m of [t1, t2, t3]) {
    if (m === undefined) continue
    if (count > 0) h = hashTextUpdate(h, '\n\n')
    h = hashContentUpdate(h, m.content)
    count += 1
  }
  return count === 0 ? 'none' : (h >>> 0).toString(16)
}

/** Length-prefixed encoding prevents delimiter injection when fields contain `:`. */
function encodeKeyPart(value: string): string {
  return `${value.length}:${value}`
}

export function sharedPrefixGroupKey(
  provider: string,
  options: GenerateOptions,
  namespace: string,
  accountScope: string,
): string | undefined {
  if (isAuxiliaryRequest(options)) return undefined
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const hasTopSystem = typeof options.system === 'string' && options.system.trim() !== ''
  let systemHash: string
  if (leadingEnd === 0) {
    if (!hasTopSystem) return undefined
    const sys = options.system as string
    const cached = SYS_HASH_CACHE.get(sys)
    if (cached !== undefined) {
      systemHash = cached
    } else {
      systemHash = prefixFingerprint(sys)
      if (SYS_HASH_CACHE.size >= MAX_SYS_HASH_CACHE) SYS_HASH_CACHE.clear()
      SYS_HASH_CACHE.set(sys, systemHash)
    }
  } else {
    let sysHash = FNV_OFFSET
    let sysCount = 0
    if (hasTopSystem) {
      sysHash = hashTextUpdate(sysHash, options.system as string)
      sysCount += 1
    }
    for (let index = 0; index < leadingEnd; index += 1) {
      const text = extractSystemText(options.messages[index]!.content)
      if (text !== '') {
        if (sysCount > 0) sysHash = hashTextUpdate(sysHash, '\n\n')
        sysHash = hashTextUpdate(sysHash, text)
        sysCount += 1
      }
    }
    if (sysCount === 0) return undefined
    systemHash = (sysHash >>> 0).toString(16)
  }
  const toolsHash = hashTools(options.tools)
  const staticHash = hashStaticBootstrapPrefix(options.messages)
  return `${encodeKeyPart(provider)}|${encodeKeyPart(namespace)}|${encodeKeyPart(options.model)}|${systemHash}|${toolsHash}|${staticHash}|${encodeKeyPart(accountScope)}`
}

export interface SharedPrefixSnapshot {
  readonly systemPromptHash: string | null
  readonly toolsHash: string | null
  readonly cacheKey: string | null
}

export type SharedPrefixDriftCause = 'first-request' | 'stable' | 'system-prompt' | 'tools' | 'cache-key' | 'cold-key'

export function classifyPrefixDrift(
  previous: SharedPrefixSnapshot | undefined,
  current: SharedPrefixSnapshot,
): SharedPrefixDriftCause {
  if (previous === undefined || (previous.systemPromptHash === null && previous.toolsHash === null && previous.cacheKey === null)) return 'first-request'
  if (current.cacheKey === null) return 'cold-key'
  if (previous.cacheKey !== current.cacheKey) return 'cache-key'
  if (previous.systemPromptHash !== current.systemPromptHash) return 'system-prompt'
  if (previous.toolsHash !== current.toolsHash) return 'tools'
  return 'stable'
}
