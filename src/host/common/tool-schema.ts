/**
 * Provider gateways reject or ignore parts of JSON Schema, so normalize once and
 * send identical bytes from every line: drop `$schema`, inline `$ref`, give
 * enum/const an explicit type, and walk with cycle and expansion bounds.
 */

const MAX_DEREF_NODES = 8192
const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/
const EMPTY_SCHEMA: Record<string, unknown> = Object.freeze({ type: 'object', properties: Object.freeze({}) })
const SCHEMA_CACHE = new WeakMap<object, Record<string, unknown>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveLocalJsonPointer(root: Record<string, unknown>, ref: string): { found: true; value: unknown } | { found: false } {
  if (ref === '#') return { found: true, value: root }
  let current: unknown = root
  const parts = ref.slice(2).split('/')
  for (let i = 0; i < parts.length; i++) {
    const rawPart = parts[i]!
    const part = rawPart.includes('~') ? rawPart.replaceAll('~1', '/').replaceAll('~0', '~') : rawPart
    if (isRecord(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, part)) return { found: false }
      current = current[part]
    } else if (Array.isArray(current)) {
      const idx = Number(part)
      if (!ARRAY_INDEX_RE.test(part) || idx >= current.length) return { found: false }
      current = current[idx]
    } else {
      return { found: false }
    }
  }
  return { found: true, value: current }
}

interface DerefContext {
  readonly root: Record<string, unknown>
  readonly visitedRefs: Set<string>
  readonly activeObjects: WeakSet<object>
  readonly untouchedOriginals: WeakSet<object>
  remainingNodes: number
  budgetExhausted: boolean
  unresolvedDefs: boolean
  unresolvedDefinitions: boolean
}

function noteUnresolvedRef(ctx: DerefContext, ref: string, inDefsBucket: boolean, inDefinitionsBucket: boolean): void {
  if (!inDefsBucket && ref.startsWith('#/$defs/')) ctx.unresolvedDefs = true
  if (!inDefinitionsBucket && ref.startsWith('#/definitions/')) ctx.unresolvedDefinitions = true
}

function cloneAndDeref(
  node: unknown,
  ctx: DerefContext,
  isRoot: boolean,
  inDefsBucket: boolean,
  inDefinitionsBucket: boolean,
): unknown {
  if (typeof node !== 'object' || node === null) return node
  if (ctx.activeObjects.has(node)) return {}
  if (ctx.remainingNodes <= 0) {
    // Preserve $defs/definitions whenever expansion stops early so nested $refs never dangle,
    // and mark the returned original reference so normalization never mutates caller input.
    ctx.budgetExhausted = true
    ctx.untouchedOriginals.add(node)
    return node
  }
  ctx.remainingNodes -= 1

  if (Array.isArray(node)) {
    ctx.activeObjects.add(node)
    const out = new Array<unknown>(node.length)
    for (let i = 0; i < node.length; i++) {
      out[i] = cloneAndDeref(node[i], ctx, false, inDefsBucket, inDefinitionsBucket)
    }
    ctx.activeObjects.delete(node)
    return out
  }

  const rec = node as Record<string, unknown>
  const ref = rec.$ref
  if (typeof ref === 'string' && (ref === '#' || ref.startsWith('#/'))) {
    if (!ctx.visitedRefs.has(ref) && ctx.remainingNodes > 0) {
      const resolved = resolveLocalJsonPointer(ctx.root, ref)
      if (resolved.found) {
        ctx.visitedRefs.add(ref)
        const inlined = cloneAndDeref(resolved.value, ctx, false, inDefsBucket, inDefinitionsBucket)
        ctx.visitedRefs.delete(ref)
        if (isRecord(inlined)) {
          const merged: Record<string, unknown> = { ...inlined }
          ctx.activeObjects.add(rec)
          for (const k in rec) {
            if (!Object.prototype.hasOwnProperty.call(rec, k) || k === '$ref') continue
            if (isRoot && k === '$schema') continue
            merged[k] = cloneAndDeref(rec[k], ctx, false, inDefsBucket || k === '$defs', inDefinitionsBucket || k === 'definitions')
          }
          ctx.activeObjects.delete(rec)
          return merged
        }
        return inlined
      }
    }
    noteUnresolvedRef(ctx, ref, inDefsBucket, inDefinitionsBucket)
    ctx.activeObjects.add(rec)
    const kept: Record<string, unknown> = {}
    for (const k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) continue
      if (isRoot && k === '$schema') continue
      kept[k] = k === '$ref'
        ? ref
        : cloneAndDeref(rec[k], ctx, false, inDefsBucket || k === '$defs', inDefinitionsBucket || k === 'definitions')
    }
    ctx.activeObjects.delete(rec)
    return kept
  }

  ctx.activeObjects.add(rec)
  const res: Record<string, unknown> = {}
  for (const k in rec) {
    if (!Object.prototype.hasOwnProperty.call(rec, k)) continue
    if (isRoot && k === '$schema') continue
    res[k] = cloneAndDeref(
      rec[k],
      ctx,
      false,
      inDefsBucket || k === '$defs',
      inDefinitionsBucket || k === 'definitions',
    )
  }
  ctx.activeObjects.delete(rec)
  return res
}

function inferValueType(val: unknown): string | undefined {
  if (val === null) return 'null'
  if (Array.isArray(val)) return 'array'
  switch (typeof val) {
    case 'string': return 'string'
    case 'number': return Number.isInteger(val) ? 'integer' : 'number'
    case 'boolean': return 'boolean'
    case 'object': return 'object'
    default: return undefined
  }
}

function inferTypeFromValues(values: unknown[]): string | undefined {
  let seen: string | undefined
  for (let i = 0; i < values.length; i++) {
    const t = inferValueType(values[i])
    if (!t) continue
    if (seen === undefined) {
      seen = t
    } else if (seen !== t) {
      if ((seen === 'integer' && t === 'number') || (seen === 'number' && t === 'integer')) {
        seen = 'number'
      } else {
        return undefined
      }
    }
  }
  return seen
}

function normalizeSchemaProperties(node: unknown, seen: WeakSet<object>, untouched: WeakSet<object>): void {
  if (!isRecord(node) || seen.has(node) || untouched.has(node)) return
  seen.add(node)

  const props = node.properties
  if (isRecord(props) && !untouched.has(props)) {
    for (const key in props) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) continue
      const propSchema = props[key]
      if (!isRecord(propSchema) || untouched.has(propSchema)) continue
      if (!propSchema.type && !propSchema.$ref) {
        if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
          propSchema.type = inferTypeFromValues(propSchema.enum) ?? 'string'
        } else if (propSchema.const !== undefined) {
          propSchema.type = inferValueType(propSchema.const) ?? 'string'
        } else if (isRecord(propSchema.properties)) {
          propSchema.type = 'object'
        } else if (propSchema.items) {
          propSchema.type = 'array'
        }
      }
      normalizeSchemaProperties(propSchema, seen, untouched)
    }
  }
  const items = node.items
  if (isRecord(items)) {
    normalizeSchemaProperties(items, seen, untouched)
  } else if (Array.isArray(items) && !untouched.has(items)) {
    for (let i = 0; i < items.length; i++) normalizeSchemaProperties(items[i], seen, untouched)
  }
}

export function normalizeKimiToolSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) return { ...EMPTY_SCHEMA, properties: {} }
  const cached = SCHEMA_CACHE.get(schema)
  if (cached !== undefined) return cached

  const ctx: DerefContext = {
    root: schema,
    visitedRefs: new Set<string>(),
    activeObjects: new WeakSet<object>(),
    untouchedOriginals: new WeakSet<object>(),
    remainingNodes: MAX_DEREF_NODES,
    budgetExhausted: false,
    unresolvedDefs: false,
    unresolvedDefinitions: false,
  }
  const dereffed = cloneAndDeref(schema, ctx, true, false, false) as Record<string, unknown>
  if ('$defs' in dereffed && !ctx.unresolvedDefs && !ctx.budgetExhausted) delete dereffed.$defs
  if ('definitions' in dereffed && !ctx.unresolvedDefinitions && !ctx.budgetExhausted) delete dereffed.definitions

  normalizeSchemaProperties(dereffed, new WeakSet<object>(), ctx.untouchedOriginals)
  SCHEMA_CACHE.set(schema, dereffed)
  return dereffed
}

export function stripMetaSchema(schema: unknown): Record<string, unknown> {
  return normalizeKimiToolSchema(schema)
}
