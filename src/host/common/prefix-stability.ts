/**
 * Stable bootstrap-prefix ordering. Only the initial harness bootstrap moves
 * ahead of the user task; dynamic updates keep their history position.
 */
import { types } from 'node:util'
import {
  leadingSystemEndIndex,
  type GenerateOptions,
  type Message,
} from './llm-compat.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from './prompt-cache-policy.ts'

// Capture the intrinsics used by the safety checks so later prototype mutation cannot weaken them.
const arrayIsArray = Array.isArray
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor
const getOwnPropertyNames = Object.getOwnPropertyNames
const getOwnPropertySymbols = Object.getOwnPropertySymbols
const getPrototypeOf = Object.getPrototypeOf
const objectHasOwn = Object.prototype.hasOwnProperty
const objectIsFrozen = Object.isFrozen
const isProxy = types.isProxy
const UNSAFE_PROPERTY = Symbol('unsafe-property')

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null
    && typeof value === 'object'
    && !arrayIsArray(value)
    && !isProxy(value)
    && getPrototypeOf(value) === Object.prototype
}

interface ToolPrefixSource {
  readonly tool: { readonly name: string; readonly description?: string; readonly parameters?: unknown }
  readonly stableFields: boolean
  readonly name: string
  readonly description: string | undefined
  readonly parameters: unknown
}

interface ToolsHashCacheEntry {
  readonly sources: readonly ToolPrefixSource[]
  readonly hash: string
}

const TOOLS_HASH_CACHE = new WeakMap<readonly ToolPrefixSource['tool'][], ToolsHashCacheEntry>()
const SYS_HASH_CACHE = new Map<string, string>()
const MAX_SYS_HASH_CACHE = 64
const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193
const MAX_PREFIX_TRAVERSAL_NODES = 30_000

interface PrefixTraversal {
  remaining: number
  exhausted: boolean
}

function createPrefixTraversal(): PrefixTraversal {
  return { remaining: MAX_PREFIX_TRAVERSAL_NODES, exhausted: false }
}

function spendTraversalNode(traversal: PrefixTraversal): boolean {
  if (traversal.remaining <= 0) {
    traversal.exhausted = true
    return false
  }
  traversal.remaining -= 1
  return true
}

function hasSafeArrayIndices(array: unknown[], traversal: PrefixTraversal): boolean {
  if (getPrototypeOf(array) !== Array.prototype) {
    traversal.exhausted = true
    return false
  }
  if (getOwnPropertySymbols(array).length > 0) {
    traversal.exhausted = true
    return false
  }
  for (const name of getOwnPropertyNames(array)) {
    if (!spendTraversalNode(traversal)) return false
    const descriptor = getOwnPropertyDescriptor(array, name)
    const index = Number(name)
    const isIndex = name !== 'length' && Number.isInteger(index) && index >= 0 && String(index) === name
    if (descriptor === undefined || !('value' in descriptor) || (name !== 'length' && !isIndex)) {
      traversal.exhausted = true
      return false
    }
  }
  for (let index = 0; index < array.length; index += 1) {
    if (!spendTraversalNode(traversal)) return false
    const descriptor = getOwnPropertyDescriptor(array, String(index))
    if (descriptor === undefined || !('value' in descriptor)) {
      traversal.exhausted = true
      return false
    }
  }
  return true
}

function hasSafeMessageShape(message: unknown, traversal: PrefixTraversal): boolean {
  if (!isRecordValue(message)) {
    traversal.exhausted = true
    return false
  }
  for (const key of ['role', 'source', 'content'] as const) {
    const descriptor = getOwnPropertyDescriptor(message, key)
    if (descriptor !== undefined && !('value' in descriptor)) {
      traversal.exhausted = true
      return false
    }
  }
  const role = getOwnPropertyDescriptor(message, 'role')
  const content = getOwnPropertyDescriptor(message, 'content')
  if (role === undefined || content === undefined) {
    traversal.exhausted = true
    return false
  }
  const source = getOwnPropertyDescriptor(message, 'source')?.value
  if (source === undefined || source === null) return true
  if (!isRecordValue(source)) {
    traversal.exhausted = true
    return false
  }
  const kind = getOwnPropertyDescriptor(source, 'kind')
  if (kind !== undefined && !('value' in kind)) {
    traversal.exhausted = true
    return false
  }
  return true
}

function hasOnlyDataProperties(value: object, traversal: PrefixTraversal): boolean {
  for (const key of [...getOwnPropertyNames(value), ...getOwnPropertySymbols(value)]) {
    if (!spendTraversalNode(traversal)) return false
    const descriptor = getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !('value' in descriptor)) {
      traversal.exhausted = true
      return false
    }
  }
  return true
}

function readOwnData(holder: object, key: PropertyKey, traversal: PrefixTraversal): unknown {
  const descriptor = getOwnPropertyDescriptor(holder, key)
  if (descriptor === undefined) return undefined
  if (!('value' in descriptor)) {
    traversal.exhausted = true
    return UNSAFE_PROPERTY
  }
  return descriptor.value
}

function firstTextOf(
  content: unknown,
  traversal = createPrefixTraversal(),
): string | undefined {
  if (typeof content === 'string') return content.trim() === '' ? undefined : content
  if (!arrayIsArray(content)) return undefined
  if (isProxy(content)) {
    traversal.exhausted = true
    return undefined
  }
  if (!hasSafeArrayIndices(content, traversal)) return undefined
  const ancestors = new Set<object>([content])
  const stack: Array<{ content: unknown[]; index: number }> = [{ content, index: 0 }]
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!
    if (frame.index >= frame.content.length) {
      ancestors.delete(frame.content)
      stack.pop()
      continue
    }
    if (!spendTraversalNode(traversal)) return undefined
    const block = frame.content[frame.index]
    frame.index += 1
    if (isProxy(block)) {
      traversal.exhausted = true
      return undefined
    }
    if (!isRecordValue(block)) continue
    const typeDescriptor = getOwnPropertyDescriptor(block, 'type')
    if (typeDescriptor !== undefined && !('value' in typeDescriptor)) {
      traversal.exhausted = true
      return undefined
    }
    const type = typeDescriptor?.value
    if (type === 'text') {
      const textDescriptor = getOwnPropertyDescriptor(block, 'text')
      if (textDescriptor !== undefined && !('value' in textDescriptor)) {
        traversal.exhausted = true
        return undefined
      }
      const text = textDescriptor?.value
      if (typeof text === 'string' && text !== '') return text
      continue
    }
    if (type !== 'tool-result') continue
    const contentDescriptor = getOwnPropertyDescriptor(block, 'content')
    if (contentDescriptor !== undefined && !('value' in contentDescriptor)) {
      traversal.exhausted = true
      return undefined
    }
    const nested = contentDescriptor?.value
    if (typeof nested === 'string') {
      if (nested.trim() !== '') return nested
      continue
    }
    if (isProxy(nested)) {
      traversal.exhausted = true
      return undefined
    }
    if (!arrayIsArray(nested) || ancestors.has(nested)) continue
    if (!hasSafeArrayIndices(nested, traversal)) return undefined
    ancestors.add(nested)
    stack.push({ content: nested, index: 0 })
  }
  return undefined
}

/** Match extractSystemText while charging every content block to the shared budget. */
function boundedSystemText(content: unknown, traversal: PrefixTraversal): string | undefined {
  if (typeof content === 'string') return content.trim()
  if (isProxy(content)) return undefined
  if (!arrayIsArray(content)) return ''
  if (!hasSafeArrayIndices(content, traversal)) return undefined
  const parts: string[] = []
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index]
    if (!spendTraversalNode(traversal) || isProxy(block)) return undefined
    if (!isRecordValue(block)) continue
    const typeDescriptor = getOwnPropertyDescriptor(block, 'type')
    const textDescriptor = getOwnPropertyDescriptor(block, 'text')
    if ((typeDescriptor !== undefined && !('value' in typeDescriptor))
      || (textDescriptor !== undefined && !('value' in textDescriptor))) return undefined
    if (typeDescriptor?.value !== 'text' || typeof textDescriptor?.value !== 'string') continue
    const text = textDescriptor.value.trim()
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

function isToolResultMessage(message: Message | undefined, traversal: PrefixTraversal): boolean {
  if (message === undefined || !isRecordValue(message)) return false
  const source = readOwnData(message, 'source', traversal)
  if (source === UNSAFE_PROPERTY) return false
  if (source === undefined || !isRecordValue(source)) return false
  const kind = readOwnData(source, 'kind', traversal)
  return kind !== UNSAFE_PROPERTY && kind === 'tool'
}

export function classifyBootstrapUserMessage(
  message: Message,
  traversal = createPrefixTraversal(),
): 1 | 2 | 3 | 4 | null {
  if (!hasSafeMessageShape(message, traversal)) return null
  if (message.role !== 'user' || isToolResultMessage(message, traversal)) return null
  const source = readOwnData(message, 'source', traversal)
  if (source === UNSAFE_PROPERTY || (source !== undefined && !isRecordValue(source))) return null
  const kind = source === undefined ? undefined : readOwnData(source, 'kind', traversal)
  if (kind === UNSAFE_PROPERTY) return null
  const text = firstTextOf(message.content, traversal)?.trimStart() ?? ''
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

function isCompactCheckpointMessage(
  message: Message | undefined,
  traversal = createPrefixTraversal(),
): boolean {
  if (message === undefined || !hasSafeMessageShape(message, traversal)) return false
  if (message.role !== 'user' || isToolResultMessage(message, traversal)) return false
  const source = readOwnData(message, 'source', traversal)
  if (source === UNSAFE_PROPERTY || (source !== undefined && !isRecordValue(source))) return false
  const kind = source === undefined ? undefined : readOwnData(source, 'kind', traversal)
  if (kind === UNSAFE_PROPERTY) return false
  if (kind === 'compact-checkpoint') return true
  return firstTextOf(message.content, traversal)?.trimStart().startsWith('This is an automatically generated checkpoint condensing') === true
}

/** Global instructions precede workspace instructions without reordering equals. */
function normalizeAgentInstructionsMessage(message: Message, traversal: PrefixTraversal): Message {
  if (!hasOnlyDataProperties(message, traversal)) return message
  if (!arrayIsArray(message.content) || message.content.length !== 1) return message
  const first = message.content[0]
  if (!isRecordValue(first) || !hasOnlyDataProperties(first, traversal)) return message
  const type = getOwnPropertyDescriptor(first, 'type')?.value
  const raw = getOwnPropertyDescriptor(first, 'text')?.value
  if (type !== 'text' || typeof raw !== 'string') return message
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

export function orderStaticPrefixMessages(
  messages: readonly Message[],
  traversal = createPrefixTraversal(),
): readonly Message[] {
  if (isProxy(messages)) return messages
  if (!arrayIsArray(messages) || !hasSafeArrayIndices(messages, traversal)) return messages
  for (let index = 0; index < messages.length; index += 1) {
    if (!hasSafeMessageShape(messages[index], traversal)) return messages
  }
  const unchanged = (): Message[] => {
    const out: Message[] = []
    for (let index = 0; index < messages.length; index += 1) {
      if (!spendTraversalNode(traversal)) return messages as Message[]
      out.push(messages[index]!)
    }
    return out
  }
  const finish = (ordered: Message[]): readonly Message[] => traversal.exhausted ? messages : ordered
  try {
    if (messages.length <= 1) return finish(unchanged())
    let leadEnd = 0
    while (leadEnd < messages.length && messages[leadEnd]!.role === 'user' && !isToolResultMessage(messages[leadEnd], traversal)) {
      if (!spendTraversalNode(traversal)) return messages as Message[]
      leadEnd += 1
    }

    if (leadEnd > 0 && isCompactCheckpointMessage(messages[0], traversal)) {
      let seenMask = 0
      for (let i = 0; i < leadEnd; i++) {
        if (!spendTraversalNode(traversal)) return messages as Message[]
        const tier = classifyBootstrapUserMessage(messages[i]!, traversal)
        if (tier !== null) seenMask |= 1 << tier
      }
      if ((seenMask & 0b0110) === 0) {
        let h1: { index: number; message: Message } | undefined
        let h2: { index: number; message: Message } | undefined
        let h3: { index: number; message: Message } | undefined
        for (let i = leadEnd; i < messages.length; i++) {
          if (!spendTraversalNode(traversal)) return messages as Message[]
          const msg = messages[i]!
          const tier = classifyBootstrapUserMessage(msg, traversal)
          if (tier === null || tier === 4 || (seenMask & (1 << tier)) !== 0) continue
          if (tier === 1 && h1 === undefined) h1 = { index: i, message: msg }
          else if (tier === 2 && h2 === undefined) h2 = { index: i, message: normalizeAgentInstructionsMessage(msg, traversal) }
          else if (tier === 3 && h3 === undefined) h3 = { index: i, message: msg }
          if ((h1 !== undefined || (seenMask & 2) !== 0) && (h2 !== undefined || (seenMask & 4) !== 0) && (h3 !== undefined || (seenMask & 8) !== 0)) break
        }
        if (h1 !== undefined || h2 !== undefined || h3 !== undefined) {
          const out: Message[] = []
          if (h1 !== undefined) out.push(h1.message)
          if (h2 !== undefined) out.push(h2.message)
          if (h3 !== undefined) out.push(h3.message)
          for (let i = 0; i < messages.length; i++) {
            if (!spendTraversalNode(traversal)) return messages as Message[]
            if (i === h1?.index || i === h2?.index || i === h3?.index) continue
            out.push(messages[i]!)
          }
          return finish(out)
        }
      }
    }

    if (leadEnd <= 1) return finish(unchanged())
    let seenMask = 0
    const tagged: Array<{ message: Message; rank: number; index: number }> = []
    let hasBootstrap = false
    let needsReorder = false
    let prevRank = 0
    for (let i = 0; i < leadEnd; i++) {
      if (!spendTraversalNode(traversal)) return messages as Message[]
      const raw = messages[i]!
      const tier = classifyBootstrapUserMessage(raw, traversal)
      let msg = raw
      let rank = 5
      if (tier !== null && (seenMask & (1 << tier)) === 0) {
        seenMask |= 1 << tier
        hasBootstrap = true
        rank = tier
        if (tier === 2) msg = normalizeAgentInstructionsMessage(raw, traversal)
      }
      if ((i > 0 && rank < prevRank) || msg !== raw) needsReorder = true
      prevRank = rank
      tagged.push({ message: msg, rank, index: i })
    }
    if (!hasBootstrap || !needsReorder) return finish(unchanged())
    tagged.sort((a, b) => a.rank - b.rank || a.index - b.index)
    const out = unchanged()
    if (out === messages) return out
    for (let i = 0; i < leadEnd; i++) out[i] = tagged[i]!.message
    return finish(out)
  } catch {
    return messages
  }
}

/** Disabled providers keep object identity. */
export function withStaticPrefixOrdering<T extends GenerateOptions>(
  provider: string,
  options: T,
  override?: PromptCacheOverride,
): T {
  if (typeof provider !== 'string') return options
  if (isProxy(options) || isProxy(override)) return options
  try {
    const traversal = createPrefixTraversal()
    if (!isRecordValue(options) || !hasOnlyDataProperties(options, traversal)) return options
    if (override !== undefined
      && (!isRecordValue(override) || !hasOnlyDataProperties(override, traversal))) return options
    if (!promptCachePolicyOf(provider, override).staticPrefix) return options
    const source = options.messages
    const messages = orderStaticPrefixMessages(source)
    if (messages === source) return options
    let changed = false
    for (let index = 0; index < messages.length; index += 1) {
      if (messages[index] !== source[index]) {
        changed = true
        break
      }
    }
    return changed ? { ...options, messages } : options
  } catch {
    return options
  }
}

function hashTextUpdate(hash: number, text: string): number {
  let h = hash
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, FNV_PRIME)
  }
  return h
}

function prefixFingerprint(text: string): string {
  return (hashTextUpdate(FNV_OFFSET, text) >>> 0).toString(16)
}

function hashToken(hash: number, token: string): number {
  return hashTextUpdate(hash, `${token.length}:${token}`)
}

interface JsonValueFrame {
  readonly value: object
  readonly keys: readonly string[] | undefined
  index: number
}

/** Hash JSON-shaped values without recursion, accessors, prototype hooks, or cycles. */
function hashJsonValue(
  hash: number,
  value: unknown,
  traversal = createPrefixTraversal(),
): number | undefined {
  const ancestors = new Set<object>()
  const stack: JsonValueFrame[] = []
  let h = hash

  const open = (current: unknown): boolean => {
    if (!spendTraversalNode(traversal)) return false
    if (current === undefined) {
      h = hashToken(h, 'undefined')
      return true
    }
    if (current === null) {
      h = hashToken(h, 'null')
      return true
    }
    if (typeof current === 'string') {
      h = hashToken(h, `string:${current}`)
      return true
    }
    if (typeof current === 'number') {
      h = hashToken(h, `number:${String(current)}`)
      return true
    }
    if (typeof current === 'boolean') {
      h = hashToken(h, current ? 'boolean:true' : 'boolean:false')
      return true
    }
    if (typeof current !== 'object') return false
    if (isProxy(current)) return false
    if (ancestors.has(current)) return false
    if (getOwnPropertyDescriptor(current, 'toJSON') !== undefined) return false
    const prototype = getPrototypeOf(current) as object | null
    if (arrayIsArray(current)) {
      if (prototype !== Array.prototype) return false
      ancestors.add(current)
      h = hashToken(h, `array:${current.length}`)
      stack.push({ value: current, keys: undefined, index: 0 })
      return true
    }
    if (prototype !== null && prototype !== Object.prototype) return false
    const keys: string[] = []
    for (const key in current) {
      if (!spendTraversalNode(traversal)) return false
      if (objectHasOwn.call(current, key)) keys.push(key)
    }
    ancestors.add(current)
    h = hashToken(h, `object:${keys.length}`)
    stack.push({ value: current, keys, index: 0 })
    return true
  }

  if (!open(value)) return undefined
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!
    const length = frame.keys === undefined ? (frame.value as unknown[]).length : frame.keys.length
    if (frame.index >= length) {
      h = hashToken(h, 'end')
      ancestors.delete(frame.value)
      stack.pop()
      continue
    }
    const index = frame.index
    frame.index += 1
    if (frame.keys === undefined) {
      if (!spendTraversalNode(traversal)) return undefined
      const descriptor = getOwnPropertyDescriptor(frame.value, String(index))
      // Sparse indices depend on prototype state; fail closed instead of guessing.
      if (descriptor === undefined || !('value' in descriptor) || !open(descriptor.value)) return undefined
      continue
    }
    const key = frame.keys[index]!
    const descriptor = getOwnPropertyDescriptor(frame.value, key)
    if (descriptor === undefined || !('value' in descriptor)) return undefined
    h = hashToken(h, `key:${key}`)
    if (!open(descriptor.value)) return undefined
  }
  return traversal.exhausted ? undefined : h
}

/** Only JSON-visible data properties can be proven stable enough for identity-based reuse. */
function isDeeplyFrozen(value: unknown, traversal = createPrefixTraversal()): boolean {
  const seen = new WeakSet<object>()
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const current = stack.pop()
    if (typeof current === 'function') return false
    if (current === null || typeof current !== 'object') continue
    if (isProxy(current)) return false
    if (!objectIsFrozen(current)) return false
    if (getOwnPropertyDescriptor(current, 'toJSON') !== undefined) return false
    const prototype = getPrototypeOf(current) as object | null
    if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) return false
    if (seen.has(current)) continue
    if (!spendTraversalNode(traversal)) return false
    seen.add(current)
    if (arrayIsArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        if (!spendTraversalNode(traversal)) return false
        const descriptor = getOwnPropertyDescriptor(current, String(index))
        // Sparse arrays depend on prototype indices, so never cache them.
        if (descriptor === undefined || !('value' in descriptor)) return false
        stack.push(descriptor.value)
      }
      continue
    }
    for (const key in current) {
      if (!spendTraversalNode(traversal)) return false
      if (!objectHasOwn.call(current, key)) continue
      const descriptor = getOwnPropertyDescriptor(current, key)
      if (descriptor === undefined) continue
      if (!('value' in descriptor)) return false
      stack.push(descriptor.value)
    }
  }
  return true
}

const TOOL_PREFIX_FIELDS = ['name', 'description', 'parameters'] as const

function hasDataProperty(value: object, key: string, traversal: PrefixTraversal): boolean {
  let holder: object | null = value
  const seen = new Set<object>()
  while (holder !== null) {
    if (isProxy(holder)) return false
    if (seen.has(holder) || !spendTraversalNode(traversal)) return false
    seen.add(holder)
    const descriptor = getOwnPropertyDescriptor(holder, key)
    if (descriptor !== undefined) return 'value' in descriptor
    holder = getPrototypeOf(holder) as object | null
  }
  return true
}

function hasPropertyInChain(value: object, key: string, traversal: PrefixTraversal): boolean {
  let holder: object | null = value
  const seen = new Set<object>()
  while (holder !== null) {
    if (isProxy(holder)) return true
    // A cycle or exhausted budget is treated as present so callers fail closed.
    if (seen.has(holder) || !spendTraversalNode(traversal)) return true
    seen.add(holder)
    if (getOwnPropertyDescriptor(holder, key) !== undefined) return true
    holder = getPrototypeOf(holder) as object | null
  }
  return false
}

function hasStableToolFields(tool: ToolPrefixSource['tool'], traversal: PrefixTraversal): boolean {
  return TOOL_PREFIX_FIELDS.every(key => hasDataProperty(tool, key, traversal))
}

function hasJsonPrototypeHook(): boolean {
  return objectHasOwn.call(Object.prototype, 'toJSON')
    || objectHasOwn.call(Array.prototype, 'toJSON')
}

function cachedToolsHash(
  tools: readonly ToolPrefixSource['tool'][],
  cached: ToolsHashCacheEntry,
  traversal: PrefixTraversal,
): string | undefined {
  if (cached.sources.length !== tools.length) return undefined
  for (let index = 0; index < tools.length; index += 1) {
    if (!spendTraversalNode(traversal)) return undefined
    const tool = tools[index]!
    const source = cached.sources[index]!
    if (tool !== source.tool
      || hasPropertyInChain(tool, 'toJSON', traversal)
      || !hasStableToolFields(tool, traversal)
      || tool.name !== source.name
      || tool.description !== source.description
      || tool.parameters !== source.parameters) return undefined
  }
  return cached.hash
}

function hashToolSources(sources: readonly ToolPrefixSource[], traversal: PrefixTraversal): string | undefined {
  let h = FNV_OFFSET
  for (const source of sources) {
    for (const [field, value] of [['name', source.name], ['description', source.description], ['parameters', source.parameters]] as const) {
      if (!spendTraversalNode(traversal)) return undefined
      h = hashToken(h, `field:${field}`)
      h = hashToken(h, value === undefined ? 'omitted' : 'present')
      if (value === undefined) continue
      const hashed = hashJsonValue(h, value, traversal)
      if (hashed === undefined) return undefined
      h = hashed
    }
  }
  return (h >>> 0).toString(16)
}

function hashTools(tools: readonly { name: string; description?: string; parameters?: unknown }[] | undefined): string | undefined {
  if (isProxy(tools)) return undefined
  if (tools === undefined) return 'none'
  if (!arrayIsArray(tools) || getPrototypeOf(tools) !== Array.prototype) return undefined
  if (tools.length === 0) return 'none'
  if (hasJsonPrototypeHook()) return undefined
  const cacheTraversal = createPrefixTraversal()
  if (!hasSafeArrayIndices(tools, cacheTraversal)) return undefined
  if (hasPropertyInChain(tools, 'toJSON', cacheTraversal)) return undefined
  const cached = TOOLS_HASH_CACHE.get(tools)
  if (cached !== undefined) {
    const hash = cachedToolsHash(tools, cached, cacheTraversal)
    if (hash !== undefined) return hash
  }
  const traversal = createPrefixTraversal()
  if (!hasSafeArrayIndices(tools, traversal)) return undefined
  if (hasPropertyInChain(tools, 'toJSON', traversal)) return undefined
  const sources: ToolPrefixSource[] = []
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index]!
    if (!spendTraversalNode(traversal)) return undefined
    if (!isRecordValue(tool)) return undefined
    const stableTool = tool as ToolPrefixSource['tool']
    if (!hasStableToolFields(stableTool, traversal)) return undefined
    if (hasPropertyInChain(stableTool, 'toJSON', traversal)) return undefined
    sources.push({
      tool: stableTool,
      stableFields: true,
      name: stableTool.name,
      description: stableTool.description,
      parameters: stableTool.parameters,
    })
  }
  const computed = hashToolSources(sources, traversal)
  if (computed === undefined) return undefined
  // Mutable callers must recompute; the normal loop freezes its tool schemas deeply.
  if (!traversal.exhausted
    && sources.every(source => source.stableFields && objectIsFrozen(source.tool) && isDeeplyFrozen(source.parameters, traversal))) {
    TOOLS_HASH_CACHE.set(tools, { sources, hash: computed })
  }
  return computed
}

/** Return only the ordered head that can contribute to the static-prefix fingerprint. */
function orderedStaticPrefixHead(
  messages: readonly Message[],
  traversal: PrefixTraversal,
): readonly Message[] {
  try {
    const len = messages.length
    let leadEnd = 0
    while (leadEnd < len && messages[leadEnd]!.role === 'user' && !isToolResultMessage(messages[leadEnd], traversal)) {
      if (!spendTraversalNode(traversal)) return messages
      leadEnd += 1
    }
    if (leadEnd === 0) return []

    if (isCompactCheckpointMessage(messages[0], traversal)) {
      let seenMask = 0
      for (let index = 0; index < leadEnd; index += 1) {
        if (!spendTraversalNode(traversal)) return messages
        const tier = classifyBootstrapUserMessage(messages[index]!, traversal)
        if (tier !== null) seenMask |= 1 << tier
      }
      if ((seenMask & 0b0110) === 0) {
        let tier1: Message | undefined
        let tier2: Message | undefined
        let tier3: Message | undefined
        for (let index = leadEnd; index < len; index += 1) {
          if (!spendTraversalNode(traversal)) return messages
          const message = messages[index]!
          const tier = classifyBootstrapUserMessage(message, traversal)
          if (tier === null || tier === 4 || (seenMask & (1 << tier)) !== 0) continue
          if (tier === 1 && tier1 === undefined) tier1 = message
          else if (tier === 2 && tier2 === undefined) tier2 = normalizeAgentInstructionsMessage(message, traversal)
          else if (tier === 3 && tier3 === undefined) tier3 = message
          if (tier1 !== undefined && tier2 !== undefined && tier3 !== undefined) break
        }
        const hoisted = [tier1, tier2, tier3].filter((message): message is Message => message !== undefined)
        if (hoisted.length > 0) return hoisted
      }
    }

    // Ordering only depends on the leading user run; later history cannot extend the hash.
    const head: Message[] = []
    for (let index = 0; index < leadEnd; index += 1) {
      if (!spendTraversalNode(traversal)) return messages
      head.push(messages[index]!)
    }
    return orderStaticPrefixMessages(head, traversal)
  } catch {
    return messages
  }
}

/** Hash every ordered leading tier 1/2/3 message without cloning the later history. */
function hashStaticBootstrapPrefix(
  messages: readonly Message[],
  traversal: PrefixTraversal,
): string | undefined {
  let h = FNV_OFFSET
  let count = 0
  const ordered = orderedStaticPrefixHead(messages, traversal)
  for (let index = 0; index < ordered.length; index += 1) {
    if (!spendTraversalNode(traversal)) return undefined
    const message = ordered[index]!
    const tier = classifyBootstrapUserMessage(message, traversal)
    if (tier !== 1 && tier !== 2 && tier !== 3) break
    // A fixed-width per-message digest keeps message boundaries unambiguous.
    const hashed = hashJsonValue(FNV_OFFSET, message.content, traversal)
    if (hashed === undefined) return undefined
    const messageHash = hashed >>> 0
    h = hashTextUpdate(h, messageHash.toString(16).padStart(8, '0'))
    count += 1
  }
  if (traversal.exhausted) return undefined
  return count === 0 ? 'none' : (h >>> 0).toString(16)
}

/** Length-prefixed encoding prevents delimiter injection when fields contain `:`. */
function encodeKeyPart(value: string): string {
  return `${value.length}:${value}`
}

function buildSharedPrefixGroupKey(
  provider: string,
  options: GenerateOptions,
  namespace: string,
  accountScope: string,
): string | undefined {
  const traversal = createPrefixTraversal()
  if (!isRecordValue(options) || !hasOnlyDataProperties(options, traversal)) return undefined
  const messages = readOwnData(options, 'messages', traversal)
  const system = readOwnData(options, 'system', traversal)
  const tools = readOwnData(options, 'tools', traversal)
  const model = readOwnData(options, 'model', traversal)
  const purpose = readOwnData(options, 'purpose', traversal)
  if (messages === UNSAFE_PROPERTY || system === UNSAFE_PROPERTY || tools === UNSAFE_PROPERTY
    || model === UNSAFE_PROPERTY || purpose === UNSAFE_PROPERTY) return undefined
  if (isProxy(messages) || isProxy(system) || isProxy(tools) || isProxy(model) || isProxy(purpose)) return undefined
  if (typeof model !== 'string' || (system !== undefined && typeof system !== 'string')) return undefined
  if (!arrayIsArray(messages) || messages.length > MAX_PREFIX_TRAVERSAL_NODES) return undefined
  if (!hasSafeArrayIndices(messages, traversal)) return undefined
  for (let index = 0; index < messages.length; index += 1) {
    if (!hasSafeMessageShape(messages[index], traversal)) return undefined
  }
  if (hasPropertyInChain(options, 'toJSON', traversal)
    || hasPropertyInChain(messages, 'toJSON', traversal)) return undefined
  if (purpose !== undefined) return undefined
  const leadingEnd = leadingSystemEndIndex(messages)
  const hasTopSystem = typeof system === 'string' && system.trim() !== ''
  let systemHash: string
  if (leadingEnd === 0) {
    if (!hasTopSystem) return undefined
    const sys = system as string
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
      sysHash = hashTextUpdate(sysHash, system as string)
      sysCount += 1
    }
    for (let index = 0; index < leadingEnd; index += 1) {
      if (!spendTraversalNode(traversal)) return undefined
      const text = boundedSystemText(messages[index]!.content, traversal)
      if (text === undefined) return undefined
      if (text !== '') {
        if (sysCount > 0) sysHash = hashTextUpdate(sysHash, '\n\n')
        sysHash = hashTextUpdate(sysHash, text)
        sysCount += 1
      }
    }
    if (sysCount === 0) return undefined
    systemHash = (sysHash >>> 0).toString(16)
  }
  const toolsHash = hashTools(tools as GenerateOptions['tools'])
  if (toolsHash === undefined) return undefined
  const staticHash = hashStaticBootstrapPrefix(messages, traversal)
  if (staticHash === undefined) return undefined
  return `${encodeKeyPart(provider)}|${encodeKeyPart(namespace)}|${encodeKeyPart(model as string)}|${systemHash}|${toolsHash}|${staticHash}|${encodeKeyPart(accountScope)}`
}

/** Group-key derivation fails closed when hostile or malformed inputs cannot be bounded. */
export function sharedPrefixGroupKey(
  provider: string,
  options: GenerateOptions,
  namespace: string,
  accountScope: string,
): string | undefined {
  if (typeof provider !== 'string' || typeof namespace !== 'string' || typeof accountScope !== 'string') return undefined
  try {
    return buildSharedPrefixGroupKey(provider, options, namespace, accountScope)
  } catch {
    return undefined
  }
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
