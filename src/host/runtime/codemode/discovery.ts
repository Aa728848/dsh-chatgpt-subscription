// 发现工具是程序内的普通工具，走完整执行管线；零命中按 namespace 给清单，避免模型换词盲搜。

import type { CatalogEntry } from './transport.ts'
import type { CodemodeRules } from './rules.ts'

export interface ToolHit {
  readonly name: string
  readonly description: string
  readonly namespace: string
}

export function createDiscoveryDefinitions(
  rules: CodemodeRules,
  catalog: () => readonly CatalogEntry[],
  debug: () => unknown,
) {
  const [listTool, searchTool, describeTool, debugTool] = rules.options.metaTools
  const definitions: unknown[] = []
  if (listTool !== undefined) definitions.push(listDefinition(listTool, catalog))
  if (searchTool !== undefined) definitions.push(searchDefinition(searchTool, rules, catalog))
  if (describeTool !== undefined) definitions.push(describeDefinition(describeTool, catalog))
  if (rules.options.debug && debugTool !== undefined) {
    definitions.push(debugDefinition(debugTool, debug))
  }
  return definitions
}

function listDefinition(name: string, catalog: () => readonly CatalogEntry[]) {
  return {
    name,
    environment: 'independent' as const,
    description: 'List every tool this session can call from a program, including the ones hidden from the model list.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { namespace: { type: 'string', description: 'Only tools of this namespace (MCP server name, or "plugin").' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['tools'],
        properties: {
          tools: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'description', 'namespace'],
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                namespace: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args: unknown, value: { tools: readonly ToolHit[] }) => [{
        type: 'text',
        text: value.tools.map((hit) => hit.name + '  [' + hit.namespace + ']  ' + hit.description).join('\n'),
      }],
    },
    async execute(args: unknown): Promise<{ tools: ToolHit[] }> {
      const namespace = namespaceOf(args)
      const rows = catalog()
        .filter((entry) => namespace === undefined || namespaceOfName(entry.name) === namespace)
        .map((entry) => ({ name: entry.name, description: clip(entry.description), namespace: namespaceOfName(entry.name) }))
      return { tools: rows }
    },
  }
}

function searchDefinition(name: string, rules: CodemodeRules, catalog: () => readonly CatalogEntry[]) {
  return {
    name,
    environment: 'independent' as const,
    description: 'Rank callable tools against a free-text query and return their full parameter schemas. The intended first step before calling a hidden tool.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'What you need, in words.' },
        limit: { type: 'number', description: 'Maximum rows (default 8).' },
        namespace: { type: 'string', description: 'Only tools of this namespace.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['tools'],
        properties: {
          fallback: { type: 'boolean', description: 'True when nothing matched and the rows are a namespace browse instead.' },
          tools: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'namespace', 'description', 'parameters'],
              properties: {
                name: { type: 'string' },
                namespace: { type: 'string', description: 'Namespace of the tool: an MCP server name, or "plugin".' },
                description: { type: 'string' },
                parameters: {},
                output: { description: 'The tool\'s declared output schema, when it has one.' },
              },
            },
          },
        },
      },
      render: (_args: unknown, value: {
        tools: readonly { name: string; namespace: string; description: string; parameters: unknown; output?: unknown }[]
        fallback?: boolean
      }) => [{
        type: 'text',
        text: value.tools.length === 0
          ? 'No tool matched that query, and this session has no tools to browse.'
          : (value.fallback === true
            ? 'No exact match. These are the callable tools, grouped by namespace — call one by exact name, or refine the query:'
            : '')
            + value.tools.map((hit) => hit.name + '  [' + hit.namespace + ']\n  ' + hit.description
              + '\n  parameters: ' + safeJson(hit.parameters)
              + (hit.output === undefined ? '' : '\n  output: ' + safeJson(hit.output))).join('\n\n'),
      }],
    },
    async execute(args: unknown) {
      const record = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
      const query = typeof record['query'] === 'string' ? record['query'] : ''
      const rawLimit = record['limit']
      const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.floor(rawLimit)
        : 8
      const namespace = namespaceOf(args)
      const candidates = catalog().filter((entry) => namespace === undefined || namespaceOfName(entry.name) === namespace)
      const terms = [...new Set(tokenize(query))]
      const { indexed, documentFrequency } = buildIndex(candidates)
      const scored: { indexed: IndexedEntry; score: number }[] = []
      for (const item of indexed) {
        const score = scoreOf(item, terms, documentFrequency, indexed.length, query)
        if (terms.length > 0 && score <= 0) continue
        scored.push({ indexed: item, score })
      }
      scored.sort((left, right) => right.score - left.score || left.indexed.entry.name.localeCompare(right.indexed.entry.name))
      const hits = scored.slice(0, limit)
      if (hits.length > 0) {
        return {
          tools: hits.map((row) => ({
            name: row.indexed.entry.name,
            namespace: namespaceOfName(row.indexed.entry.name),
            description: clip(row.indexed.entry.description),
            parameters: row.indexed.entry.parameters,
            ...row.indexed.entry.output === undefined ? {} : { output: row.indexed.entry.output },
          })),
        }
      }
      // 零命中不留空手而归：把清单按 namespace 分组给出来，模型可以直接照名字调。
      const browse = browseByNamespace(candidates, limit)
      return { tools: browse, fallback: true }
    },
  }
}

function describeDefinition(name: string, catalog: () => readonly CatalogEntry[]) {
  return {
    name,
    environment: 'independent' as const,
    description: 'Describe one callable tool by exact name: its description and complete parameter schema.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: { name: { type: 'string', description: 'Exact tool name.' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found'],
        properties: {
          found: { type: 'boolean' },
          name: { type: 'string' },
          namespace: { type: 'string' },
          description: { type: 'string' },
          parameters: {},
          output: { description: 'The tool\'s declared output schema, when it has one.' },
        },
      },
      render: (_args: unknown, value: {
        found: boolean
        name?: string
        namespace?: string
        description?: string
        parameters?: unknown
        output?: unknown
      }) => [{
        type: 'text',
        text: value.found !== true
          ? 'No tool named that is callable from this session.'
          : String(value.name) + '  [' + String(value.namespace) + ']\n' + String(value.description)
            + '\nparameters: ' + safeJson(value.parameters)
            + (value.output === undefined ? '' : '\noutput: ' + safeJson(value.output)),
      }],
    },
    async execute(args: unknown) {
      const record = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
      const wanted = typeof record['name'] === 'string' ? record['name'] : ''
      const entry = catalog().find((row) => row.name === wanted)
      if (entry === undefined) return { found: false }
      return {
        found: true,
        name: entry.name,
        namespace: namespaceOfName(entry.name),
        description: clip(entry.description),
        parameters: entry.parameters,
        ...entry.output === undefined ? {} : { output: entry.output },
      }
    },
  }
}

function debugDefinition(name: string, debug: () => unknown) {
  return {
    name,
    environment: 'independent' as const,
    description: 'Read the last few catalog decisions of this preset (visible vs hidden tool names). Diagnostics only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'number', description: 'Maximum entries (default 5).' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['entries'],
        properties: { entries: { type: 'array', items: {} } },
      },
      render: (_args: unknown, value: { entries: readonly unknown[] }) => [{ type: 'text', text: safeJson(value.entries) }],
    },
    async execute(args: unknown) {
      const record = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
      const limit = typeof record['limit'] === 'number' && record['limit'] > 0 ? Math.floor(record['limit']) : 5
      const all = debug()
      const entries = Array.isArray(all) ? all.slice(-limit) : [all]
      return { entries }
    },
  }
}

function namespaceOf(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, unknown>)['namespace']
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function browseByNamespace(
  entries: readonly CatalogEntry[],
  limit: number,
): { name: string; namespace: string; description: string; parameters: unknown; output?: unknown }[] {
  const groups = new Map<string, CatalogEntry[]>()
  for (const entry of entries) {
    const namespace = namespaceOfName(entry.name)
    const bucket = groups.get(namespace)
    if (bucket === undefined) groups.set(namespace, [entry])
    else bucket.push(entry)
  }
  const ordered = [...groups.entries()].sort((left, right) => right[1].length - left[1].length
    || left[0].localeCompare(right[0]))
  const rows: { name: string; namespace: string; description: string; parameters: unknown; output?: unknown }[] = []
  for (const [namespace, bucket] of ordered) {
    for (const entry of bucket.slice(0, 2)) {
      if (rows.length >= limit) return rows
      rows.push({
        name: entry.name,
        namespace,
        description: clip(namespace + ': ' + entry.description),
        parameters: entry.parameters,
        ...entry.output === undefined ? {} : { output: entry.output },
      })
    }
  }
  return rows
}

export function namespaceOfName(name: string): string {
  if (!name.startsWith('mcp__')) return 'plugin'
  const rest = name.slice('mcp__'.length)
  const cut = rest.indexOf('__')
  return cut < 0 ? rest : rest.slice(0, cut)
}

const CJK_RUN = new RegExp(
  '['
  + String.fromCharCode(0x3400) + '-' + String.fromCharCode(0x4dbf)
  + String.fromCharCode(0x4e00) + '-' + String.fromCharCode(0x9fff)
  + String.fromCharCode(0xf900) + '-' + String.fromCharCode(0xfaff)
  + String.fromCharCode(0x3040) + '-' + String.fromCharCode(0x30ff)
  + String.fromCharCode(0xac00) + '-' + String.fromCharCode(0xd7af)
  + ']+',
  'g',
)

const WORD_RUN = /[a-z0-9]+/g

function tokenize(text: string): string[] {
  const value = String(text ?? '').toLowerCase()
  const tokens: string[] = []
  for (const word of value.match(WORD_RUN) ?? []) tokens.push(word)
  for (const run of value.match(CJK_RUN) ?? []) {
    if (run.length === 1) tokens.push(run)
    for (let index = 0; index + 1 < run.length; index += 1) tokens.push(run.slice(index, index + 2))
  }
  return tokens
}
function parameterTokens(parameters: unknown): string[] {
  const tokens: string[] = []
  for (const key of propertiesOf(parameters)) tokens.push(...tokenize(key))
  return tokens
}

function propertiesOf(parameters: unknown): string[] {
  if (typeof parameters !== 'object' || parameters === null) return []
  const properties = (parameters as { properties?: unknown }).properties
  if (typeof properties !== 'object' || properties === null) return []
  return Object.keys(properties)
}

function rawParameterHit(indexed: IndexedEntry, term: string): number {
  return indexed.parameterNames.has(term) ? 1 : 0
}

interface IndexedEntry {
  readonly entry: CatalogEntry
  readonly name: ReadonlyMap<string, number>
  readonly description: ReadonlyMap<string, number>
  readonly parameters: ReadonlySet<string>
  readonly parameterNames: ReadonlySet<string>
}

function buildIndex(entries: readonly CatalogEntry[]): {
  readonly indexed: readonly IndexedEntry[]
  readonly documentFrequency: ReadonlyMap<string, number>
} {
  const documentFrequency = new Map<string, number>()
  const indexed: IndexedEntry[] = []
  for (const entry of entries) {
    const name = countOf(tokenize(entry.name))
    const description = countOf(tokenize(entry.description))
    const parameters = new Set(parameterTokens(entry.parameters))
    const parameterNames = new Set(propertiesOf(entry.parameters).map((key) => key.toLowerCase()))
    indexed.push({ entry, name, description, parameters, parameterNames })
    const seen = new Set([...name.keys(), ...description.keys(), ...parameters])
    for (const token of seen) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1)
  }
  return { indexed, documentFrequency }
}

function countOf(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}

function scoreOf(
  indexed: IndexedEntry,
  terms: readonly string[],
  documentFrequency: ReadonlyMap<string, number>,
  total: number,
  query: string,
): number {
  if (terms.length === 0) return 1
  let score = 0
  for (const term of terms) {
    const inName = indexed.name.get(term) ?? 0
    const inDescription = indexed.description.get(term) ?? 0
    const inParameters = indexed.parameters.has(term) ? 1 : 0
    // 参数名与查询词完全相等时再加一点：`instId` 这类词在多个工具里都是参数，
    // 只有「参数就叫这个」才说明这是用户要的那一个。
    const exactParameter = Math.max(0, rawParameterHit(indexed, term))
    if (inName === 0 && inDescription === 0 && inParameters === 0) continue
    const df = documentFrequency.get(term) ?? 1
    const weight = Math.log(1 + total / (1 + df))
    score += weight * (inName > 0 ? 6 + Math.min(inName, 3) : 0)
    score += weight * (inParameters === 1 ? 3 + exactParameter : 0)
    score += weight * (inDescription > 0 ? 1 + Math.min(inDescription, 2) * 0.5 : 0)
  }
  const name = indexed.entry.name.toLowerCase()
  const wanted = query.trim().toLowerCase()
  // 精确名字命中压过一切（模型常常已经知道名字，只是不确定是否被遮蔽）。
  if (wanted.length > 0 && (name === wanted || name.endsWith('__' + wanted))) score += 50
  else if (wanted.length > 1 && name.includes(wanted)) score += 12
  return score
}

function clip(text: string, max = 240): string {
  const value = String(text ?? '')
  return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
