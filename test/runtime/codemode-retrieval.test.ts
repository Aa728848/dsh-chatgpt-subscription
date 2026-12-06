import { describe, expect, it } from 'vitest'
import { createDiscoveryDefinitions } from '../../src/host/runtime/codemode/discovery.ts'
import { createRules } from '../../src/host/runtime/codemode/rules.ts'

const catalog = [
  { name: 'mcp__okx__get_ticker', description: 'Get the latest price ticker for an instrument', parameters: { type: 'object', properties: { instId: { type: 'string' } } } },
  { name: 'mcp__okx__get_candles', description: 'Get OHLC candlestick data for an instrument', parameters: { type: 'object', properties: { instId: { type: 'string' }, bar: { type: 'string' } } } },
  { name: 'mcp__okx__place_order', description: 'Place a spot or swap order', parameters: { type: 'object', properties: { instId: { type: 'string' }, side: { type: 'string' }, sz: { type: 'string' } } } },
  { name: 'mcp__okx__get_balance', description: 'Get the account balance of every currency', parameters: { type: 'object', properties: {} } },
  { name: 'mcp__slack__post_message', description: 'Post a message to a channel', parameters: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } } } },
  { name: 'mcp__slack__list_channels', description: 'List channels the token can see', parameters: { type: 'object', properties: {} } },
  { name: 'mcp__github__list_pull_requests', description: 'List pull requests in a repository', parameters: { type: 'object', properties: { repo: { type: 'string' } } } },
  { name: 'mcp__github__create_issue', description: 'Create an issue', parameters: { type: 'object', properties: { title: { type: 'string' } } } },
  { name: 'mcp__notion__create_page', description: 'Create a page in a database', parameters: { type: 'object', properties: { parent: { type: 'string' } } } },
  { name: 'mcp__fs__list_directory', description: 'List files in a directory', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'mcp__fs__move_file', description: 'Move or rename a file', parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } } },
  { name: 'mcp__db__run_query', description: 'Run a read-only SQL query', parameters: { type: 'object', properties: { sql: { type: 'string' } } } },
  { name: 'mcp__crm__search_contacts', description: 'Search contacts by name or email', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
  { name: 'mcp__crm__create_lead', description: 'Create a sales lead', parameters: { type: 'object', properties: { email: { type: 'string' } } } },
]

const queries: [string, string | undefined][] = [
  ['查币价 BTC', 'mcp__okx__get_ticker'],
  ['BTC 现在多少钱', 'mcp__okx__get_ticker'],
  ['看一下 K 线', 'mcp__okx__get_candles'],
  ['下单买 100 USDT', 'mcp__okx__place_order'],
  ['账户余额还剩多少', 'mcp__okx__get_balance'],
  ['发消息到频道', 'mcp__slack__post_message'],
  ['把文件挪到别处', 'mcp__fs__move_file'],
  ['列一下目录', 'mcp__fs__list_directory'],
  ['未合并的 PR', 'mcp__github__list_pull_requests'],
  ['建一个 issue', 'mcp__github__create_issue'],
  ['查数据库', 'mcp__db__run_query'],
  ['找联系人', 'mcp__crm__search_contacts'],
  ['instId', 'mcp__okx__get_ticker'],
  ['sql', 'mcp__db__run_query'],
  ['ticker', 'mcp__okx__get_ticker'],
  ['order', 'mcp__okx__place_order'],
]

const englishQueries: [string, string][] = [
  ['ticker BTC', 'mcp__okx__get_ticker'],
  ['candles kline', 'mcp__okx__get_candles'],
  ['place order', 'mcp__okx__place_order'],
  ['account balance', 'mcp__okx__get_balance'],
  ['post message channel', 'mcp__slack__post_message'],
  ['move file', 'mcp__fs__move_file'],
  ['list directory', 'mcp__fs__list_directory'],
  ['pull requests', 'mcp__github__list_pull_requests'],
  ['create issue', 'mcp__github__create_issue'],
  ['sql query', 'mcp__db__run_query'],
  ['search contacts', 'mcp__crm__search_contacts'],
  ['instId', 'mcp__okx__get_ticker'],
  ['git repo', 'mcp__github__list_pull_requests'],
  ['notion page', 'mcp__notion__create_page'],
  ['slack channels', 'mcp__slack__list_channels'],
  ['mcp__okx__get_ticker', 'mcp__okx__get_ticker'],
]

async function runQueries(queries: readonly [string, string][]) {
  const rules = createRules({})
  const defs = createDiscoveryDefinitions(rules, () => catalog, () => null) as {
    name: string
    execute: (args: unknown) => Promise<{ tools: { name: string }[]; fallback?: boolean }>
  }[]
  const search = defs.find((definition) => definition.name === 'code_tools_search')!
  let zero = 0
  let top1 = 0
  let top8 = 0
  const rows: string[] = []
  for (const [query, expected] of queries) {
    const { tools, fallback } = await search.execute({ query, limit: 8 })
    const names = tools.map((tool) => tool.name)
    const anyHit = names.includes(expected)
    const first = names[0] === expected
    if (names.length === 0) zero += 1
    if (first) top1 += 1
    if (anyHit) top8 += 1
    rows.push((first ? 'TOP1 ' : anyHit ? 'TOP8 ' : 'MISS ') + query
      + ' -> ' + (names[0] ?? '(empty)') + (fallback === true ? ' [browse]' : '') + ' [' + expected + ']')
  }
  return { zero, top1, top8, rows }
}

describe('程序内检索的行为基线', () => {
  it('英文关键词：top1 ≥ 14/16，top8 全中', async () => {
    const { top1, top8, rows } = await runQueries(englishQueries)
    expect(top8, rows.join('\n')).toBe(englishQueries.length)
    expect(top1, rows.join('\n')).toBeGreaterThanOrEqual(14)
  })

  it('中文口语：不空手而归——零命中时退化为按 namespace 分组的浏览清单', async () => {
    const rules = createRules({})
    const defs = createDiscoveryDefinitions(rules, () => catalog, () => null) as {
      name: string
      execute: (args: unknown) => Promise<{ tools: { name: string }[]; fallback?: boolean }>
    }[]
    const search = defs.find((definition) => definition.name === 'code_tools_search')!
    for (const query of ['查币价 BTC', '找联系人', '把文件挪到别处', '下单买 100 USDT']) {
      const { tools, fallback } = await search.execute({ query, limit: 8 })
      expect(tools.length, query).toBeGreaterThan(0)
      if (fallback === true) expect(tools.length, query).toBeLessThanOrEqual(8)
    }
  })
})

describe('程序内检索结果的形状', () => {
  const shapedCatalog = [
    {
      name: 'mcp__fs__read_file',
      description: 'Read a file from disk',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      output: { type: 'object', properties: { lines: { type: 'array' } } },
    },
    { name: 'todo_write', description: 'Write the task list', parameters: { type: 'object' } },
  ]

  function definitions(catalogEntries: typeof shapedCatalog) {
    const rules = createRules({})
    return createDiscoveryDefinitions(rules, () => catalogEntries, () => null) as {
      name: string
      execute: (args: unknown) => Promise<{
        tools: { name: string; namespace?: string; output?: unknown; parameters?: unknown }[]
        fallback?: boolean
        found?: boolean
        namespace?: string
        output?: unknown
      }>
    }[]
  }

  it('命中带 namespace 与工具声明的 output schema，未声明的就不给', async () => {
    const search = definitions(shapedCatalog).find((definition) => definition.name === 'code_tools_search')!
    const hit = await search.execute({ query: 'read file disk' })
    expect(hit.tools[0]).toMatchObject({ name: 'mcp__fs__read_file', namespace: 'fs' })
    expect(hit.tools[0]!.output).toEqual({ type: 'object', properties: { lines: { type: 'array' } } })
    const plain = await search.execute({ query: 'write task list' })
    expect(plain.tools[0]).toMatchObject({ name: 'todo_write', namespace: 'plugin' })
    expect(plain.tools[0]!.output).toBeUndefined()
  })

  it('零命中的浏览兜底同样带 namespace', async () => {
    const search = definitions(shapedCatalog).find((definition) => definition.name === 'code_tools_search')!
    const browse = await search.execute({ query: 'zzzzz' })
    expect(browse.fallback).toBe(true)
    expect(browse.tools.length).toBeGreaterThan(0)
    for (const row of browse.tools) expect(typeof row.namespace).toBe('string')
  })

  it('describe 给出 namespace 与 output schema', async () => {
    const describe = definitions(shapedCatalog).find((definition) => definition.name === 'code_tools_describe')!
    const found = await describe.execute({ name: 'mcp__fs__read_file' })
    expect(found).toMatchObject({ found: true, name: 'mcp__fs__read_file', namespace: 'fs' })
    expect(found.output).toEqual({ type: 'object', properties: { lines: { type: 'array' } } })
    const plain = await describe.execute({ name: 'todo_write' })
    expect(plain).toMatchObject({ found: true, name: 'todo_write', namespace: 'plugin' })
    expect(plain.output).toBeUndefined()
    expect(await describe.execute({ name: 'nope' })).toEqual({ found: false })
  })
})
