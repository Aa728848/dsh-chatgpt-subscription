import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PreviewBudget, ToolResultBlock } from '../../src/host/runtime/cache-warmup/contracts.ts'
import {
  CACHE_WARMUP_PTC_TRANSPORT_TOOLS,
  isPtcTransportName,
  projectToolResult,
} from '../../src/host/runtime/cache-warmup/projection.ts'
import { FileResultReferenceStore } from '../../src/host/runtime/cache-warmup/store.ts'

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cache-warmup-project-'))
  roots.push(root)
  return root
}

async function removeEntries(directory: string): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    const stats = await fs.lstat(full).catch(() => undefined)
    if (stats === undefined || stats.isSymbolicLink()) {
      await fs.rm(full, { force: true }).catch(() => undefined)
      continue
    }
    if (stats.isDirectory()) await removeEntries(full)
    else await fs.rm(full, { force: true }).catch(() => undefined)
  }
  await fs.rmdir(directory).catch(() => undefined)
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) await removeEntries(root)
  }
})

const WARMUP: PreviewBudget = { maxChars: 1200, warmup: true, consecutiveHits: 0, hitRatio: 0 }
const STEADY: PreviewBudget = { maxChars: 8000, warmup: false, consecutiveHits: 2, hitRatio: 0.99 }

async function readAllPages(
  store: FileResultReferenceStore,
  sessionId: string,
  refId: string,
): Promise<string> {
  let offset = 0
  let collected = ''
  for (;;) {
    const page = await store.page({ sessionId, refId, offset, limit: 512, maxBytes: 65_536 })
    collected += page.content
    if (page.complete) return collected
    expect(page.nextOffset).not.toBeNull()
    offset = page.nextOffset!
  }
}
const TIGHT: PreviewBudget = { maxChars: 700, warmup: true, consecutiveHits: 0, hitRatio: 0 }
const STARVED: PreviewBudget = { maxChars: 300, warmup: true, consecutiveHits: 0, hitRatio: 0 }

describe('1214 bounded parallel reads', () => {
  const success = { status: 'fulfilled', value: { path: 'src/one.ts', offset: 1, totalLines: 1,
    lines: [{ number: 1, text: 'some long text '.repeat(1100) }] } }
  const rejection = { status: 'rejected', reason: { message: 'private error' } }
  const base = { toolName: 'code_run', sessionId: 'batch-1214', budget: WARMUP, parallelReads: true, navigation: true }
  it('keeps the full result and all failed indices even when responses interleave', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = JSON.stringify([rejection, success, rejection])
    const out = await projectToolResult({ ...base, content, store })
    expect(out.metrics.strategy).toBe('batch-results')
    expect(out.preview!.length).toBeLessThanOrEqual(base.budget.maxChars)
    expect(out.preview).toContain('[0] rejected')
    expect(out.preview).toContain('[1] "src/one.ts"')
    expect(out.preview).toContain('[2] rejected')
    expect(out.preview).not.toContain('private error')
    expect(await readAllPages(store, base.sessionId, out.refId!)).toBe(content)
  })
  it('groups only text reads under one budget, losslessly preserving member boundaries', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const texts = [JSON.stringify(success.value, null, 2), JSON.stringify(rejection)]
    const blocks = texts.map(text => ({ type: 'text', text }))
    const out = await projectToolResult({ ...base, content: blocks, store })
    expect(out.content).toHaveLength(1)
    expect(out.metrics.outputChars).toBeLessThanOrEqual(base.budget.maxChars)
    expect(JSON.parse(await readAllPages(store, base.sessionId, out.refId!))).toEqual(texts)
    for (const flags of [{ navigation: false }, { parallelReads: false }, { preserveVerbatim: true }, { isError: true },
      { toolName: 'bash' }, { budget: { ...WARMUP, maxChars: 50 } }]) {
      expect((await projectToolResult({ ...base, content: blocks, store, ...flags })).content).toBe(blocks)
    }
    expect((await projectToolResult({ ...base, content: blocks })).content).toBe(blocks)
    for (const extra of [{ type: 'image' }, { type: 'text', text: 'unparsed' }, { type: 'text', text: '{"exitCode":1}' }]) {
      const content = [...blocks, extra]
      expect((await projectToolResult({ ...base, content, store })).content).toBe(content)
    }
  })
})

function failingTestLog(failures = 4): string {
  const lines = [' RUN  v4.1.8 C:/repo']
  for (let index = 0; index < 60; index += 1) lines.push(` ✓ test/case-${index}.test.ts > works ${index} (2ms)`)
  for (let index = 0; index < failures; index += 1) {
    lines.push(` FAIL  test/broken-${index}.test.ts > suite ${index} > case ${index}`)
  }
  lines.push(' AssertionError: expected 1 to be 2')
  lines.push('')
  lines.push(' Test Files  1 failed | 60 passed (61)')
  lines.push(`      Tests  ${failures} failed | 240 passed (244)`)
  return lines.join('\n')
}

function shellFailureLog(): string {
  const lines = ['$ npm run build']
  for (let index = 0; index < 60; index += 1) lines.push(`[build] compiled module ${index}`)
  lines.push('src/a.ts(12,3): error TS2322: Type string is not assignable to number')
  lines.push('src/b.ts(4,9): error TS1005: ; expected')
  lines.push('npm ERR! code ELIFECYCLE')
  lines.push('npm ERR! errno 1')
  lines.push('[exit code: 1]')
  return lines.join('\n')
}

function grepLog(): string {
  const lines: string[] = []
  for (let file = 0; file < 12; file += 1) {
    for (let hit = 0; hit < 5; hit += 1) {
      lines.push(`src/host/mod-${file}.ts:${hit + 1}: export function hit${hit}()`)
    }
  }
  return lines.join('\n')
}

function globLog(): string {
  const lines: string[] = []
  for (let index = 0; index < 200; index += 1) lines.push(`src/host/deep/mod-${index}.ts`)
  return lines.join('\n')
}

function jsonLinesLog(): string {
  const lines: string[] = []
  for (let index = 0; index < 100; index += 1) {
    lines.push(JSON.stringify({ id: index, status: index % 3 === 0 ? 'failed' : 'ok', ms: index * 3 }))
  }
  return lines.join('\n')
}

function tsvLog(): string {
  const lines = ['path\tbytes\tlevel']
  for (let index = 0; index < 90; index += 1) lines.push(`src/host/file-${index}.ts\t${100 + index}\terror`)
  return lines.join('\n')
}

function unknownLog(): string {
  const lines: string[] = []
  for (let index = 0; index < 120; index += 1) {
    lines.push(`alpha beta gamma delta epsilon ${index} zeta eta theta iota kappa`)
  }
  return lines.join('\n')
}

function sourceLog(): string {
  const lines = ['import fs from node:fs']
  for (let index = 0; index < 60; index += 1) {
    lines.push(`const value${index} = readSomething(${index})`)
    lines.push(`  return value${index} + 1`)
  }
  lines.push('}')
  return lines.join('\n')
}

describe('projectToolResult 保持原样的判定', () => {
  it('小结果原样：不超过预算就不动', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = 'short result: everything fine'
    const result = await projectToolResult({ toolName: 'bash', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(content)
    expect(result.metrics.strategy).toBe('verbatim-small')
    expect(result.refId).toBeUndefined()
    expect(result.preview).toBeUndefined()
  })

  it('未知大文本原样，且不写入存储', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = unknownLog()
    const result = await projectToolResult({ toolName: 'mystery', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(content)
    expect(result.metrics.strategy).toBe('verbatim-unparsed')
    await expect(fs.readdir(path.join(store.rootDir(), 's'))).rejects.toThrow()
  })

  it('关键源码原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = sourceLog()
    const result = await projectToolResult({ toolName: 'mystery', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-source-code')
    expect(result.content).toBe(content)
  })

  it('读取类工具即使是结构化内容也原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = jsonLinesLog()
    const result = await projectToolResult({ toolName: 'read', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-source-code')
  })

  it('契约/类型定义原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = [
      'export interface ResultPageQuery {',
      '  sessionId: string',
      '  refId: string',
      '}',
      'export type ResultPageMode = "text" | "structured"',
      ...Array.from({ length: 80 }, (_, index) => `// filler line ${index} padding padding padding`),
    ].join('\n')
    const result = await projectToolResult({ toolName: 'grep', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-contract')
  })

  it('子代理报告原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = unknownLog()
    const result = await projectToolResult({
      toolName: 'subagent',
      sessionId: 's',
      content,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-subagent-report')
    expect(result.content).toBe(content)
  })

  it('非文本块逐字保留：混合块数组整体不动', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const imageBlock: ToolResultBlock = { type: 'image', mediaType: 'image/png', data: 'AAAA' }
    const blocks: ToolResultBlock[] = [{ type: 'text', text: failingTestLog() }, imageBlock]
    const result = await projectToolResult({ toolName: 'bash', sessionId: 's', content: blocks, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-non-text')
    expect(result.content).toBe(blocks)
    expect((result.content as readonly ToolResultBlock[])[1]).toBe(imageBlock)
    expect(result.metrics.inputChars).toBe(failingTestLog().length)
  })

  it('JSON 文档里的批量源码与错误字符串不会被误判为 shell 或 glob', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const source = Array.from({ length: 80 }, (_, index) => `const value${index} = "cannot find module ${index}"`).join('\n')
    const content = JSON.stringify({ providers: source, status: { stdout: 'error TS1005', exitCode: 1 } }, null, 2)
    const result = await projectToolResult({ toolName: 'run_code', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-unparsed')
    expect(result.content).toBe(content)
    await expect(fs.readdir(path.join(store.rootDir(), 's'))).rejects.toThrow()
  })

  it('被宿主截断的 JSON 混合证据同样保持原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const source = Array.from({ length: 80 }, (_, index) => `const value${index} = "cannot find module ${index}"`).join('\n')
    const content = '{\n  "providers": ' + JSON.stringify(source) + ',\n  "status": { "exitCode": 1 }'
    const result = await projectToolResult({ toolName: 'run_code', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-unparsed')
    expect(result.content).toBe(content)
  })

  it('源码中的 cannot/error 字符串不会被误判为 shell 日志', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = sourceLog() + '\nconst failure = "cannot find module"'
    const result = await projectToolResult({ toolName: 'run_code', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-source-code')
    expect(result.content).toBe(content)
  })

  it('run_code 内调用 tools.read 打印的带行号（1: / 1\\t / 1|）源码切片与 git diff 补丁保持原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const numberedTsx = Array.from(
      { length: 80 },
      (_, idx) => `${idx + 1}: <p className="dsh-notice--error">{failure ?? "line-${idx}"}</p>`,
    ).join('\n')
    const res1 = await projectToolResult({ toolName: 'run_code', sessionId: 's', content: numberedTsx, budget: WARMUP, store })
    expect(res1.changed).toBe(false)
    expect(res1.metrics.strategy).toBe('verbatim-source-code')

    const pipeNumbered = Array.from(
      { length: 60 },
      (_, idx) => `${idx + 1}|   if (!ok) throw new Error("missing item ${idx}")`,
    ).join('\n')
    const res2 = await projectToolResult({ toolName: 'run_code', sessionId: 's', content: pipeNumbered, budget: WARMUP, store })
    expect(res2.changed).toBe(false)
    expect(res2.metrics.strategy).toBe('verbatim-source-code')

    const gitDiff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 30a03a1..87b0704 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,6 +10,20 @@ const COPY = {',
      ...Array.from({ length: 60 }, (_, idx) => `+  lastError${idx}: { zh: "错误 ${idx}", en: "Error ${idx}" },`),
    ].join('\n')
    const res3 = await projectToolResult({ toolName: 'run_code', sessionId: 's', content: gitDiff, budget: WARMUP, store })
    expect(res3.changed).toBe(false)
    expect(res3.metrics.strategy).toBe('verbatim-source-code')
  })

  it('没有存储就不投影：拿不到 ref 的预览等于丢原文', async () => {
    const content = failingTestLog()
    const result = await projectToolResult({ toolName: 'bash', sessionId: 's', content, budget: WARMUP })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('store-unavailable')
    expect(result.content).toBe(content)
  })
})

describe('projectToolResult 结构化投影', () => {
  it('测试失败集完整提取，preview 带 ref 且能读回全文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = failingTestLog(4)
    const result = await projectToolResult({
      toolName: 'bash',
      sessionId: 'session-p',
      content,
      budget: TIGHT,
      store,
    })

    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-failure')
    expect(result.refId).toMatch(/^ref:\/\/session-p\/[0-9a-f]{64}$/)
    const preview = result.preview!
    expect(preview).toContain(result.refId!)
    expect(preview).toContain('failures: 4 (complete set)')
    for (let index = 0; index < 4; index += 1) expect(preview).toContain(`test/broken-${index}.test.ts`)
    expect(preview).toContain('4 failed | 240 passed')

    expect(result.metrics.inputChars).toBe(content.length)
    expect(result.metrics.outputChars).toBe(preview.length)
    expect(result.metrics.omittedChars).toBe(content.length - preview.length)

    const page = await store.page({ sessionId: 'session-p', refId: result.refId!, limit: 512, maxBytes: 65_536 })
    expect(page.complete).toBe(true)
    expect(page.content).toBe(content)
  })

  it('shell 失败：退出码与全部错误行都在预览里', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = shellFailureLog()
    const result = await projectToolResult({
      toolName: 'bash',
      sessionId: 's',
      content,
      budget: TIGHT,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('exit code: 1')
    expect(result.preview).toContain('errors: 4 (complete set)')
    expect(result.preview).toContain('error TS2322')
    expect(result.preview).toContain('error TS1005')
    expect(result.preview).toContain('ELIFECYCLE')
  })

  it('npm notice 文件清单不会把 stream-error.d.ts 误计为构建错误', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = ['$ npm pack --dry-run']
    for (let index = 0; index < 60; index += 1) lines.push(`npm notice ${index + 1}kB lib/types/host/mod-${index}.d.ts`)
    lines.push('npm notice 5.2kB lib/types/host/common/stream-error.d.ts')
    lines.push('npm notice 917B lib/types/host/common/stream-error.d.ts.map')
    lines.push('[exit code: 0]')
    const result = await projectToolResult({ toolName: 'run_code', sessionId: 's', content: lines.join('\n'), budget: WARMUP, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('exit code: 0')
    expect(result.preview).toContain('errors: 0 (complete set)')
    expect(result.preview).not.toContain('errors: 2 (complete set)')
  })

  it('TypeScript 多行诊断块：保留紧随其后的缩进类型差异详情，且错误计数按诊断块而非缩进行数累加', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = ['$ npm run typecheck']
    for (let index = 0; index < 60; index += 1) lines.push(`[tsc] checking module ${index}.ts`)
    lines.push('src/host/foo.ts(18,5): error TS2322: Type "{ a: string }" is not assignable to type "{ a: number }".')
    lines.push('  Types of property "a" are incompatible.')
    lines.push('    Type "string" is not assignable to type "number".')
    lines.push('[exit code: 2]')
    const content = lines.join('\n')
    const result = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 's',
      content,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('exit code: 2')
    expect(result.preview).toContain('errors: 1 (complete set)')
    expect(result.preview).toContain('error TS2322')
    expect(result.preview).toContain('Types of property "a" are incompatible.')
    expect(result.preview).toContain('Type "string" is not assignable to type "number".')
  })

  it('PTC run_code JSON envelope：只替换白名单日志字段（stdout/stderr/output），保留其余轻量字段并能读回完整 JSON 原文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const rawEnvelope = JSON.stringify({
      exitCode: 1,
      command: 'vitest run',
      stdout: failingTestLog(3),
    })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'session-env',
      content: rawEnvelope,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-failure')
    const parsed = JSON.parse(result.preview!) as { exitCode: number; command: string; stdout: string }
    expect(parsed.exitCode).toBe(1)
    expect(parsed.command).toBe('vitest run')
    expect(parsed.stdout).toContain('failures: 3 (complete set)')
    expect(parsed.stdout).toContain(result.refId!)

    const page = await store.page({ sessionId: 'session-env', refId: result.refId!, limit: 512, maxBytes: 65_536 })
    expect(page.complete).toBe(true)
    expect(page.content).toBe(rawEnvelope)
  })

  it('code_run（Code Mode 的程序传输）与 run_code 得到同一份预览，并能精确读回原文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const rawEnvelope = JSON.stringify({ exitCode: 1, command: 'vitest run', stdout: failingTestLog(3) })
    for (const toolName of ['run_code', 'code_run']) {
      const result = await projectToolResult({
        toolName,
        sessionId: 'session-transport',
        content: rawEnvelope,
        budget: WARMUP,
        store,
      })
      expect(result.changed, toolName).toBe(true)
      expect(result.metrics.strategy).toBe('test-failure')
      expect(result.refId, toolName).toBeDefined()
      const page = await store.page({
        sessionId: 'session-transport',
        refId: result.refId!,
        limit: 512,
        maxBytes: 65_536,
      })
      expect(page.complete).toBe(true)
      expect(page.content).toBe(rawEnvelope)
    }
  })

  it('PTC 传输族只认精确工具名：近似名与无关工具都不算', () => {
    expect(CACHE_WARMUP_PTC_TRANSPORT_TOOLS.has('run_code')).toBe(true)
    expect(CACHE_WARMUP_PTC_TRANSPORT_TOOLS.has('code_run')).toBe(true)
    expect(CACHE_WARMUP_PTC_TRANSPORT_TOOLS.size).toBe(2)
    expect(isPtcTransportName('run_code')).toBe(true)
    expect(isPtcTransportName('code_run')).toBe(true)
    expect(isPtcTransportName('code_runner')).toBe(false)
    expect(isPtcTransportName('run_code_v2')).toBe(false)
    expect(isPtcTransportName('read')).toBe(false)
  })

  it('含 ANSI 颜色码、Windows 路径反斜杠、双引号及双重 JSON 序列化的日志能被精确识别与预算装配', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const ansiLog = [
      '\x1b[32m RUN \x1b[0m v4.1.8 C:\\Users\\A\\repo',
      ...Array.from({ length: 50 }, (_, index) => `\x1b[32m ✓\x1b[0m test\\case-${index}.test.ts > "works" ${index}\r`),
      '\x1b[31m FAIL \x1b[0m test\\broken-quote.test.ts > "quoted \\"suite\\"" > case 1\r',
      ' Test Files  1 failed | 50 passed (51)',
      '      Tests  1 failed | 50 passed (51)',
    ].join('\n')

    const doubleStringified = JSON.stringify(JSON.stringify({ exitCode: 1, stdout: ansiLog }))
    const resA = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'session-ansi',
      content: doubleStringified,
      budget: WARMUP,
      store,
    })
    expect(resA.changed).toBe(true)
    expect(resA.metrics.strategy).toBe('test-failure')
    expect(resA.preview!.length).toBeLessThanOrEqual(WARMUP.maxChars)
    const parsedA = JSON.parse(resA.preview!) as { exitCode: number; stdout: string }
    expect(parsedA.exitCode).toBe(1)
    expect(parsedA.stdout).toContain('failures: 1 (complete set)')
    expect(parsedA.stdout).toContain('test\\broken-quote.test.ts > "quoted \\"suite\\"" > case 1')
    expect(resA.preview).not.toContain('\\u001b')

    const singleStringified = JSON.stringify(ansiLog)
    const resB = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'session-ansi',
      content: singleStringified,
      budget: WARMUP,
      store,
    })
    expect(resB.changed).toBe(true)
    expect(resB.metrics.strategy).toBe('test-failure')
    expect(resB.preview).toContain('failures: 1 (complete set)')
  })

  it('grep 结果按文件计数，总数与文件数都对得上', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = grepLog()
    const result = await projectToolResult({ toolName: 'grep', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('grep-results')
    expect(result.preview).toContain('matches: 60 across 12 files')
    expect(result.preview).toContain('src/host/mod-0.ts: 5')
  })

  it('glob 结果给出总数与扩展名分布', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = globLog()
    const result = await projectToolResult({ toolName: 'glob', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('glob-results')
    expect(result.preview).toContain('paths: 200')
    expect(result.preview).toContain('.ts: 200')
  })

  it('JSON Lines 投影成行数与字段', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = jsonLinesLog()
    const result = await projectToolResult({ toolName: 'run_code', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('structured-rows')
    expect(result.preview).toContain('rows: 100')
    expect(result.preview).toContain('fields: id, status, ms')
  })

  it('TSV 表格同样被可靠识别', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = tsvLog()
    const result = await projectToolResult({ toolName: 'run_code', sessionId: 's', content, budget: WARMUP, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('structured-rows')
    expect(result.preview).toContain('rows: 90')
    expect(result.preview).toContain('path, bytes, level')
  })

  it('单个文本块数组只改正文，块的其他字段逐字保留', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const block: ToolResultBlock = { type: 'text', text: failingTestLog(), title: 'build log' }
    const result = await projectToolResult({ toolName: 'bash', sessionId: 's', content: [block], budget: TIGHT, store })
    expect(result.changed).toBe(true)
    const rebuilt = (result.content as readonly ToolResultBlock[])[0]!
    expect(rebuilt.type).toBe('text')
    expect(rebuilt.title).toBe('build log')
    expect(rebuilt.text).toBe(result.preview)
  })
})

describe('projectToolResult 预算与保守边界', () => {
  it('同一内容，预算决定是否投影：宽预算原样，紧预算才投影', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = failingTestLog()
    const wide = await projectToolResult({
      toolName: 'bash',
      sessionId: 's',
      content,
      budget: { maxChars: 4000, warmup: true, consecutiveHits: 0, hitRatio: 0 },
      store,
    })
    expect(wide.changed).toBe(false)
    expect(wide.metrics.strategy).toBe('verbatim-small')

    const tight = await projectToolResult({ toolName: 'bash', sessionId: 's', content, budget: TIGHT, store })
    expect(tight.changed).toBe(true)
    expect(tight.preview!.length).toBeLessThanOrEqual(TIGHT.maxChars)
  })

  it('完整失败集装不进预算时保持原样，不输出半截清单', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = failingTestLog(40)
    const result = await projectToolResult({
      toolName: 'bash',
      sessionId: 's',
      content,
      budget: STARVED,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-budget')
    expect(result.content).toBe(content)
  })

  it('失败结果不会被压成计数型摘要', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = jsonLinesLog()
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 's',
      content,
      isError: true,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-unparsed')
  })

  it('非失败的 code_run 文本含 toolError/error 字样时不按 shell errors 统计误报', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = [
      'sub2api gpt-6.3-astra',
      ...Array.from({ length: 60 }, (_, i) => `  ${i}  return totals.toolError > 0 || totals.errorCount > 0 // normalizeToolErrorFamily ${i}`),
    ].join('\n')
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'code-nonerr-shell',
      content,
      isError: false,
      budget: STEADY,
      store,
    })
    expect(result.metrics.strategy).not.toBe('shell-output')
    expect(result.preview ?? '').not.toContain('errors:')
  })

  it('带显式退出码标记的 run_code Shell 文本仍可走 shell-output', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = ['$ npm run build', ...Array.from({ length: 400 }, (_, i) => `module ${i} compiled with normal informational output`), '[exit code: 0]'].join('\n')
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'code-shell-exit',
      content,
      isError: false,
      budget: STEADY,
      store,
    })
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('exit code: 0')
  })

  it('code_run 程序失败投影保留主异常与完整 Hint，不走 shell errors 计数且不截断 Hint 尾部', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const hintBody = 'Hint: Tool results are named-field objects rather than bare strings; use web_fetch body.content field here to finish the sentence completely.'
    const content = [
      'Error: program failed (exception): TypeError: k.body?.slice is not a function',
      '    at C:\\w\\.ptc-repl-9.js:1:99',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)',
      'Captured output:',
      ...Array.from({ length: 300 }, (_, i) => `line ${i} with error identifier filler ${i}`),
      'File sandbox: danger-full-access.',
      hintBody,
    ].join('\n')
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'code-prog-err',
      content,
      isError: true,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('program-error')
    expect(result.preview).toContain('TypeError: k.body?.slice is not a function')
    expect(result.preview).toContain(hintBody)
    expect(result.preview).not.toContain('errors:')
    expect(result.preview!.length).toBeLessThanOrEqual(STEADY.maxChars)
  })

  it('超紧预算下 code_run 失败的非可选 Hint 仍不被整段丢弃', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = [
      'Error: program failed (exception): Error: boom in program execution happened right here',
      ...Array.from({ length: 100 }, (_, i) => `captured output filler line ${i} with some length`),
      'Hint: Use String.raw for regex patterns in code_run programs.',
    ].join('\n')
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'code-prog-err-tight',
      content,
      isError: true,
      budget: WARMUP,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('program-error')
    expect(result.preview).toContain('Hint: Use String.raw')
  })

  it('Shell 日志末尾的 Hint 也不会被 tail 的 160 字截断切掉', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const hintLine = 'Hint: ' + 'x'.repeat(200) + 'END_OF_HINT_MARKER'
    const content = [
      '$ npm run build',
      ...Array.from({ length: 60 }, (_, i) => `src/mod-${i}.ts(1,1): error TS1005: missing token ${i} in a very long generated diagnostic message used to exceed the steady preview budget comfortably`),
      '[exit code: 2]',
      hintLine,
    ].join('\n')
    const result = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 'shell-with-hint',
      content,
      isError: true,
      budget: STEADY,
      store,
    })
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('END_OF_HINT_MARKER')
  })

  it('不写任何日志（原文不进日志）', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined))
    try {
      await projectToolResult({ toolName: 'bash', sessionId: 's', content: failingTestLog(), budget: TIGHT, store })
      await projectToolResult({ toolName: 'bash', sessionId: 's', content: unknownLog(), budget: TIGHT, store })
    } finally {
      spies.forEach((spy) => spy.mockRestore())
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('存储写入失败时降级为原样，不抛出', async () => {
    const failingStore = {
      put: async () => {
        throw new Error('disk full')
      },
      page: async () => {
        throw new Error('unused')
      },
      release: async () => false,
    }
    const content = failingTestLog()
    const result = await projectToolResult({
      toolName: 'bash',
      sessionId: 's',
      content,
      budget: TIGHT,
      store: failingStore,
    })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('store-unavailable')
    expect(result.content).toBe(content)
  })

  it('不修改入参内容', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = failingTestLog()
    const original = content
    await projectToolResult({ toolName: 'bash', sessionId: 's', content, budget: TIGHT, store })
    expect(content).toBe(original)
  })
})

function hugeBuildLog(): string {
  const lines: string[] = []
  for (let index = 0; index < 420; index += 1) {
    lines.push(`[build] compiling module ${index} of the very large package graph with many transitive dependencies and type declarations`)
    if (index === 4) lines.push(' FAIL  test/broken.test.ts > suite > case')
  }
  lines.push(' Test Files  1 failed | 420 passed (421)')
  lines.push('      Tests  1 failed | 420 passed (421)')
  return lines.join('\n')
}

function spillNotice(filePath: string, omitted: number): string {
  return `\n\n(Omitted ${omitted} bytes. Full formatted result stored at: ${filePath}. Use read with offset/limit, or grep this path to search within it.)`
}

function canonicalMatches(): Array<{ path: string; lineNumber: number; line: string }> {
  const matches: Array<{ path: string; lineNumber: number; line: string }> = []
  for (let file = 0; file < 12; file += 1) {
    for (let hit = 0; hit < 5; hit += 1) {
      matches.push({
        path: `src/host/mod-${file}.ts`,
        lineNumber: hit + 1,
        line: `export function hit${hit}() { return ${hit} }`,
      })
    }
  }
  return matches
}

describe('projectToolResult 的 JSON 信封扩展', () => {
  it('job_output 的 { text, job } 信封：只替换 text，job 元数据原样保留', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({
      text: failingTestLog(3),
      job: { id: 'job-1', kind: 'final-output', status: 'completed' },
    })
    const result = await projectToolResult({
      toolName: 'job_output',
      sessionId: 'job-1',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-failure')
    const parsed = JSON.parse(result.preview!) as { text: string; job: Record<string, unknown> }
    expect(parsed.job).toEqual({ id: 'job-1', kind: 'final-output', status: 'completed' })
    expect(parsed.text).toContain('failures: 3 (complete set)')
    expect(parsed.text).toContain(result.refId!)
  })

  it('1 层嵌套的日志信封（{ testOutput: { text, job } }）：内层 text 被替换，外层与内层元数据都保留', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({
      testOutput: {
        text: failingTestLog(2),
        job: { id: 'job-2', status: 'completed' },
      },
      kind: 'run',
    })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'nested-1',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-failure')
    const parsed = JSON.parse(result.preview!) as {
      kind: string
      testOutput: { text: string; job: Record<string, unknown> }
    }
    expect(parsed.kind).toBe('run')
    expect(parsed.testOutput.job).toEqual({ id: 'job-2', status: 'completed' })
    expect(parsed.testOutput.text).toContain('failures: 2 (complete set)')
    expect(parsed.testOutput.text).toContain(result.refId!)
  })

  it('PTC 的 grep 信封（{ matches: [...] }）投影成 grep-results，并按行分页存回原文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({ matches: canonicalMatches() })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'grep-1',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('grep-results')
    const parsed = JSON.parse(result.preview!) as { matches: string }
    expect(parsed.matches).toContain('matches: 60 across 12 files')
    expect(parsed.matches).toContain('src/host/mod-0.ts: 5')
    const page = await store.page({ sessionId: 'grep-1', refId: result.refId!, limit: 512, maxBytes: 65_536 })
    expect(page.complete).toBe(true)
    expect(page.content).toContain('"lineNumber": 1')
    expect(page.content).toContain('"path": "src/host/mod-0.ts"')
  })

  it('PTC 的 grep 信封 1 层嵌套（{ batch: { matches } }）同样被投影', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({ batch: { matches: canonicalMatches() }, note: 'grep done' })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'grep-2',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('grep-results')
    const parsed = JSON.parse(result.preview!) as { batch: { matches: string }; note: string }
    expect(parsed.note).toBe('grep done')
    expect(parsed.batch.matches).toContain('matches: 60 across 12 files')
  })

  it('PTC 的 glob 信封（{ root, paths }）投影成 glob-results', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const paths = Array.from({ length: 200 }, (_, index) => `src/host/deep/mod-${index}.ts`)
    const raw = JSON.stringify({ root: 'src/host', paths })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'glob-1',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('glob-results')
    const parsed = JSON.parse(result.preview!) as { root: string; paths: string }
    expect(parsed.root).toBe('src/host')
    expect(parsed.paths).toContain('paths: 200')
    expect(parsed.paths).toContain('.ts: 200')
  })
})

describe('projectToolResult 的 spill 恢复', () => {
  it('DSH 的 spill 提示：读回临时文件全文，按全文投影，并把全文入库', async () => {
    const spillPath = path.join(await makeRoot(), 'da010ab69f2b-run_code.txt')
    const full = hugeBuildLog()
    await fs.writeFile(spillPath, full, 'utf8')
    const visible = full.slice(0, 2000)
    const content = visible + spillNotice(spillPath, full.length - visible.length)

    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'spill-1',
      content,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-failure')
    expect(result.metrics.inputChars).toBe(full.length)
    expect(await readAllPages(store, 'spill-1', result.refId!)).toBe(full)
  })

  it('spill 读回的多读 JSON 信封：即使全文不足 20_000 字符也投影成 file-outline', async () => {
    const spillPath = path.join(await makeRoot(), 'multi-read-run_code.txt')
    const lines = Array.from(
      { length: 120 },
      (_, index) => ({ number: index + 1, text: `const value${index} = readSomething(${index})` }),
    )
    const full = JSON.stringify({
      first: { path: 'src/a.ts', offset: 1, lines },
      second: { path: 'src/b.ts', offset: 1, lines: lines.slice(0, 60) },
    })
    expect(full.length).toBeLessThan(20_000)
    await fs.writeFile(spillPath, full, 'utf8')
    const visible = full.slice(0, 400)
    const content = visible + spillNotice(spillPath, full.length - visible.length)

    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'spill-3',
      content,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('file-outline')
    expect(result.preview).toContain('reads: 2 (complete set)')
    expect(result.preview).toContain('first: src/a.ts lines 1-120 (120)')
    const collected = await readAllPages(store, 'spill-3', result.refId!)
    expect(JSON.parse(collected)).toEqual(JSON.parse(full))
  })

  it('spill 文件读不到时：剥掉提示尾部，按可得的正文投影并入库', async () => {
    const missing = path.join(await makeRoot(), 'does-not-exist.txt')
    const body = hugeBuildLog()
    const visible = body.slice(0, 2000)
    const content = visible + spillNotice(missing, body.length - visible.length)

    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'spill-2',
      content,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-failure')
    expect(result.metrics.inputChars).toBe(visible.length)
    const page = await store.page({ sessionId: 'spill-2', refId: result.refId!, limit: 512, maxBytes: 65_536 })
    expect(page.content).toBe(visible)
    expect(page.content).not.toContain('Omitted')
  })

  it('识别带图片省略段和未知字节数的真实 DSH spill 提示', async () => {
    const full = hugeBuildLog()
    const visible = full.slice(0, 2000)
    for (const [sessionId, notice] of [
      ['spill-images', (filePath: string) => `\n\n(Omitted ${full.length - visible.length} bytes. Omitted 2 images. Full formatted result stored at: ${filePath}. Use read with offset/limit, or grep this path to search within it.)`],
      ['spill-unknown', (filePath: string) => `\n\n(More bytes were omitted. Full formatted result stored at: ${filePath}. Use read with offset/limit, or grep this path to search within it.)`],
    ] as const) {
      const spillPath = path.join(await makeRoot(), `${sessionId}.txt`)
      await fs.writeFile(spillPath, full, 'utf8')
      const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
      const result = await projectToolResult({
        toolName: 'run_code',
        sessionId,
        content: visible + notice(spillPath),
        budget: WARMUP,
        store,
      })
      expect(result.changed).toBe(true)
      expect(result.metrics.inputChars).toBe(full.length)
      const collected = await readAllPages(store, sessionId, result.refId!)
      expect(collected).toBe(full)
    }
  })
})

describe('projectToolResult 的复合 JSON 信封', () => {
  it('grep 与 read 混在一份信封里：逐个成员摘要，不再退回 verbatim-budget', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = Array.from(
      { length: 400 },
      (_, index) => ({ number: index + 1, text: `const value${index} = readSomething(${index})` }),
    )
    const raw = JSON.stringify({
      batch: { matches: canonicalMatches() },
      note: { path: 'src/a.ts', offset: 1, lines },
    })
    expect(raw.length).toBeGreaterThanOrEqual(20_000)
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'composite-1',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('file-outline')
    expect(result.preview).toContain('results: 2 (complete set)')
    expect(result.preview).toContain('batch: grep matches=60 across 12 files')
    expect(result.preview).toContain('note: src/a.ts lines 1-400 (400)')
    expect(result.preview).toContain('const value0 = readSomething(0)')
    expect(result.preview!.length).toBeLessThanOrEqual(STEADY.maxChars)
  })

  it('单键 grep 信封旁边压着一个超重字段：外壳闸门挡住单键路，改走复合摘要', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({ matches: canonicalMatches(), payload: 'x'.repeat(25_000) })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'composite-2',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('file-outline')
    expect(result.preview).toContain('results: 1 (complete set)')
    expect(result.preview).toContain('grep matches=60 across 12 files')
    expect(result.preview!.length).toBeLessThanOrEqual(STEADY.maxChars)
  })

  it('复合信封中的源码仍逐字保留，不退化为日志摘要', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({ stdout: sourceLog() })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'composite-source',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(raw)
    expect(result.metrics.strategy).toBe('verbatim-unparsed')
  })

  it('复合信封中的契约仍逐字保留，不退化为日志摘要', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const contract = [
      'export interface First { id: string }',
      'export type Second = First',
      ...Array.from({ length: 100 }, (_, index) => `// filler line ${index} padding padding padding`),
    ].join('\n')
    const raw = JSON.stringify({ stdout: contract })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'composite-contract',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(raw)
    expect(result.metrics.strategy).toBe('verbatim-unparsed')
  })
})

describe('projectToolResult 的 OBS 复合清单', () => {
  function obsInspectComposite(extraPdf = ''): string {
    const pdf = Array.from(
      { length: 160 },
      (_, index) => `    stdoutLine${index}: 'PDF page ${index} with enough text to make the result large',`,
    )
    const grep = Array.from(
      { length: 100 },
      (_, index) => `      { path: 'src/file-${index}.ts', lineNumber: ${index + 1}, line: 'const value${index} = readSomething(${index})' },`,
    )
    const read = Array.from(
      { length: 140 },
      (_, index) => `      { number: ${index + 1}, text: 'const value${index} = readSomething(${index})' },`,
    )
    return [
      '[OBS | tool=code_run | target=提取报告开头并定位早停相关实现 | status=ok]',
      '{',
      '  pdf: {',
      ...pdf,
      ...(extraPdf === '' ? [] : [extraPdf]),
      "    stderr: '',",
      '    exitCode: 0',
      '  },',
      '  grep: {',
      '    matches: [',
      ...grep,
      '    ]',
      '  },',
      '  read: {',
      "    path: 'docs/architecture.md',",
      '    offset: 1,',
      '    lines: [',
      ...read,
      '    ],',
      '    totalLines: 220',
      '  }',
      '}',
    ].join('\n')
  }

  it('spill 全文恢复后：按成员清单投影，原文可精确读回，成员可按 key 定位', async () => {
    const full = obsInspectComposite()
    const spillPath = path.join(await makeRoot(), 'obs-code-run.txt')
    await fs.writeFile(spillPath, full, 'utf8')
    const visible = full.slice(0, 1600)
    const content = visible + spillNotice(spillPath, full.length - visible.length)
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-spill',
      content,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('composite-manifest')
    expect(result.preview).toContain('obs composite: 3 members')
    expect(result.preview).toContain('pdf: object')
    expect(result.preview).toContain('query="  <member>:"')
    expect(result.preview!.length).toBeLessThanOrEqual(STEADY.maxChars)
    expect(result.metrics.inputChars).toBe(full.length)
    expect(await readAllPages(store, 'obs-spill', result.refId!)).toBe(full)
    const page = await store.page({ sessionId: 'obs-spill', refId: result.refId!, query: '  pdf:', limit: 16, maxBytes: 16_384 })
    expect(page.matched).toBe(true)
    expect(page.content).toContain('pdf: {')
  })

  it('明确导航任务即使没有 spill 也可以按成员清单投影', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-nav',
      content: obsInspectComposite(),
      navigation: true,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('composite-manifest')
  })

  it('run_code 与 code_run 两种 PTC 传输名都走同一份复合清单', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = obsInspectComposite().replace('[OBS | tool=code_run', '[OBS | tool=run_code')
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'obs-kernel-ptc',
      content: raw,
      navigation: true,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('composite-manifest')
  })

  it('spill 文件读不到时不猜全文，存可用原文到持久 ref 并标注部分清单', async () => {
    const full = obsInspectComposite()
    const missing = path.join(await makeRoot(), 'missing-obs.txt')
    const visible = full.slice(0, 12000)
    const content = visible + spillNotice(missing, full.length - visible.length)
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-missing-spill',
      content,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('partial-spill')
    expect(result.preview).toContain('partial source')
    expect(result.preview).not.toContain(missing)
    expect(await readAllPages(store, 'obs-missing-spill', result.refId!)).toBe(visible)
  })

  it('导航任务遇到不可恢复 spill 同样只给标注清楚的部分清单', async () => {
    const full = obsInspectComposite()
    const missing = path.join(await makeRoot(), 'missing-nav-obs.txt')
    const visible = full.slice(0, 12000)
    const content = visible + spillNotice(missing, full.length - visible.length)
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-nav-missing-spill',
      content,
      navigation: true,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('partial-spill')
    expect(result.preview).toContain('partial source')
    expect(await readAllPages(store, 'obs-nav-missing-spill', result.refId!)).toBe(visible)
  })

  it('已恢复 spill 但明确要求审查时保持原文', async () => {
    const full = obsInspectComposite()
    const spillPath = path.join(await makeRoot(), 'obs-review-spill.txt')
    await fs.writeFile(spillPath, full, 'utf8')
    const visible = full.slice(0, 1600)
    const content = visible + spillNotice(spillPath, full.length - visible.length)
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-review',
      content,
      preserveVerbatim: true,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).not.toBe('composite-manifest')
  })

  it('单成员 OBS 结果不换成清单', async () => {
    const body = Array.from({ length: 120 }, (_, index) => `    stdoutLine${index}: 'long single member ${index}',`)
    const raw = [
      '[OBS | tool=code_run | target=single | status=ok]',
      '{',
      '  pdf: {',
      ...body,
      '  }',
      '}',
    ].join('\n')
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-single',
      content: raw,
      navigation: true,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(false)
  })

  it('未截断的非导航普通任务出无损成员清单，显式审查意图保持原文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-edit',
      content: obsInspectComposite(),
      navigation: false,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('composite-manifest')
    expect(await readAllPages(store, 'obs-edit', result.refId!)).toBe(obsInspectComposite())
    const review = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-edit-review',
      content: obsInspectComposite(),
      navigation: false,
      preserveVerbatim: true,
      budget: STEADY,
      store,
    })
    expect(review.changed).toBe(false)
  })

  it('嵌套同名键不增加顶层成员数', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'obs-nested',
      content: obsInspectComposite('    pdf: { nested: true },'),
      navigation: true,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.preview).toContain('obs composite: 3 members')
    expect((result.preview!.match(/pdf: object/g) ?? []).length).toBe(1)
  })
})

describe('projectToolResult 的多节输出不再被契约判定挡住', () => {
  function oversizedSectionsWithContract(): string {
    const rules = Array.from(
      { length: 600 },
      (_, index) => `${index + 1}: rule ${index} about how the package must be laid out`,
    )
    const extension = Array.from(
      { length: 600 },
      (_, index) => `${index + 1}: extension detail line ${index} with quite a lot of text to make it long`,
    )
    return [
      'PACKAGE RULES',
      ...rules,
      '',
      'EXTENSION REST',
      '300: export interface First { id: string }',
      '301: export interface Second { name: string }',
      ...extension,
    ].join('\n')
  }

  it('超长的多节输出先于契约判定：分节摘要生效，不再是 verbatim-contract', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = oversizedSectionsWithContract()
    expect(raw.length).toBeGreaterThanOrEqual(20_000)
    // 两行 interface 声明足以触发契约判定：契约必须让位给多节摘要。
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'sections-1',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('structured-rows')
    expect(result.metrics.strategy).not.toBe('verbatim-contract')
    expect(result.preview).toContain('sections: 2 (complete set)')
    expect(result.preview).toContain('PACKAGE RULES: 600 lines')
    expect(result.preview).toContain('EXTENSION REST:')
  })
})

describe('projectToolResult 的 job_output 退出码在元数据里', () => {
  function chineseBuildLog(): string {
    const lines: string[] = []
    for (let index = 0; index < 60; index += 1) {
      lines.push(`  Shared -> C:/repo/build/out${index}.dll`)
      lines.push('  72 个警告')
      lines.push('  0 个错误')
      lines.push('  已用时间 12 秒')
    }
    return lines.join('\n')
  }

  it('退出码在 job.detail 里：按 shell 输出投影，并把退出码补进预览', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({
      text: chineseBuildLog(),
      job: { id: 'win-bash-1', status: 'completed', detail: 'exit code: 1' },
    })
    const result = await projectToolResult({
      toolName: 'job_output',
      sessionId: 'job-shell-1',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    const parsed = JSON.parse(result.preview!) as { text: string; job: Record<string, unknown> }
    expect(parsed.text).toContain('exit code: 1')
    expect(parsed.text).toContain('status: completed')
    expect(parsed.job).toEqual({ id: 'win-bash-1', status: 'completed', detail: 'exit code: 1' })
  })

  it('1 层嵌套的 job_output 信封同样按 shell 输出投影', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify({
      testOutput: {
        text: chineseBuildLog(),
        job: { id: 'win-bash-2', status: 'completed', detail: 'exit code: 1' },
      },
    })
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'job-shell-2',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    const parsed = JSON.parse(result.preview!) as { testOutput: { text: string; job: Record<string, unknown> } }
    expect(parsed.testOutput.text).toContain('exit code: 1')
    expect(parsed.testOutput.job).toEqual({ id: 'win-bash-2', status: 'completed', detail: 'exit code: 1' })
  })
})

describe('projectToolResult 的错误集不再撑爆预算', () => {
  function manyErrorBuildLog(): string {
    const lines = ['$ npm run build']
    for (let index = 0; index < 50; index += 1) {
      lines.push(
        `src/host/mod-${index}.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number' in property field${index} of the very long descriptive type name used in this particular declaration`,
      )
    }
    lines.push('[exit code: 2]')
    return lines.join('\n')
  }

  it('50 条错误行：错误集被截断并写明余量，预览不再退回 verbatim-budget', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = manyErrorBuildLog()
    const result = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 'shell-1',
      content,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.metrics.strategy).not.toBe('verbatim-budget')
    expect(result.preview).toContain('exit code: 2')
    expect(result.preview).toContain('errors: 50 (first 25 shown; full set via ref)')
    expect(result.preview).toContain('more error lines (full list via ref)')
    expect(result.preview!.length).toBeLessThanOrEqual(STEADY.maxChars)
  })

  it('错误行不多时仍然是完整错误集', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = ['$ npm run build']
    // 大量普通输出把日志顶过稳态预算，错误行仍然只有 4 条。
    for (let index = 0; index < 150; index += 1) {
      lines.push(`[build] compiled module ${index} of the package graph with many transitive dependencies`)
    }
    for (let index = 0; index < 4; index += 1) {
      lines.push(`src/host/mod-${index}.ts(12,3): error TS2322: Type A is not assignable to type B`)
    }
    lines.push('[exit code: 2]')
    const result = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 'shell-2',
      content: lines.join('\n'),
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('errors: 4 (complete set)')
    for (let index = 0; index < 4; index += 1) {
      expect(result.preview).toContain(`src/host/mod-${index}.ts(12,3): error TS2322`)
    }
    expect(result.preview).not.toContain('more error lines')
  })
})

describe('projectToolResult 的超长多读/多节输出', () => {
  function multiReadEnvelope(): string {
    const lines = Array.from(
      { length: 400 },
      (_, index) => ({ number: index + 1, text: `const value${index} = readSomething(${index})` }),
    )
    return JSON.stringify({
      first: { path: 'src/a.ts', offset: 1, lines },
      second: { path: 'src/b.ts', offset: 1, lines: lines.slice(0, 200) },
    })
  }

  it('超过 20_000 字符的多读 JSON 信封投影成 file-outline 摘要', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = multiReadEnvelope()
    expect(raw.length).toBeGreaterThanOrEqual(20_000)
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'multi-1',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('file-outline')
    expect(result.preview).toContain('reads: 2 (complete set)')
    expect(result.preview).toContain('first: src/a.ts lines 1-400 (400)')
    expect(result.preview).toContain('second: src/b.ts lines 1-200 (200)')
    expect(result.preview).toContain('const value0 = readSomething(0)')
  })

  it('不到 20_000 字符的读取结果逐字保留：源码原样、契约原样', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const source = Array.from({ length: 80 }, (_, index) => `${index + 1}: const value${index} = readSomething(${index})`).join('\n')
    expect(source.length).toBeLessThan(20_000)
    const readResult = await projectToolResult({
      toolName: 'read',
      sessionId: 'small-1',
      content: source,
      budget: WARMUP,
      store,
    })
    expect(readResult.changed).toBe(false)
    expect(readResult.metrics.strategy).toBe('verbatim-source-code')
    expect(readResult.content).toBe(source)

    const contract = [
      'export interface First { id: string }',
      'export type Second = First',
      ...Array.from({ length: 80 }, (_, index) => `// filler line ${index} padding padding padding`),
    ].join('\n')
    expect(contract.length).toBeLessThan(20_000)
    const contractResult = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'small-2',
      content: contract,
      budget: WARMUP,
      store,
    })
    expect(contractResult.changed).toBe(false)
    expect(contractResult.metrics.strategy).toBe('verbatim-contract')
    expect(contractResult.content).toBe(contract)
  })

  it('不到 20_000 字符的读取 JSON 信封也逐字保留', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const lines = Array.from(
      { length: 20 },
      (_, index) => ({ number: index + 1, text: `const value${index} = readSomething(${index})` }),
    )
    const raw = JSON.stringify({ path: 'src/a.ts', offset: 1, lines })
    expect(raw.length).toBeLessThan(20_000)
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'small-3',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(raw)
  })

  it('超长的多节输出（PACKAGE FILES / PACKAGE RULES）投影成分节摘要', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const files = Array.from({ length: 500 }, (_, index) => `src/host/deep/module-${index}.ts`)
    const rules = Array.from(
      { length: 500 },
      (_, index) => `${index + 1}: rule ${index} about how the package must be laid out`,
    )
    const raw = ['PACKAGE FILES', ...files, '', 'PACKAGE RULES', ...rules].join('\n')
    expect(raw.length).toBeGreaterThanOrEqual(20_000)
    const result = await projectToolResult({
      toolName: 'run_code',
      sessionId: 'multi-2',
      content: raw,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('structured-rows')
    expect(result.preview).toContain('sections: 2 (complete set)')
    expect(result.preview).toContain('PACKAGE FILES: 500 lines')
    expect(result.preview).toContain('PACKAGE RULES: 500 lines (1-500)')
  })

  it('带 npm 脚本头与退出码的构建/测试日志即使内嵌 diff --git 也能投影为 shell-output', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const logWithEmbeddedDiff = [
      '> dsh-claude-style@0.19.10 checks:numbers',
      '> node packages/testing/check-numbers.mjs',
      '',
      'check-numbers: recorded 348 checks and 487 numbers from 31 files',
      'diff --git a/packages/testing/data/check-numbers.json b/packages/testing/data/check-numbers.json',
      'index 1111111..2222222 100644',
      '--- a/packages/testing/data/check-numbers.json',
      '+++ b/packages/testing/data/check-numbers.json',
      '@@ -1,5 +1,5 @@',
      ...Array.from({ length: 80 }, (_, idx) => `+  "check-${idx}": ${idx},`),
      'stderr | packages/testing/specs/mechanism/frame-pipeline/frame.spec.ts > a task that throws',
      '[Error: Uncaught Error: boom]',
      '[exit code: 1]',
    ].join('\n')
    const result = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 'embedded-diff-1',
      content: logWithEmbeddedDiff,
      budget: WARMUP,
      store,
    })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('shell-output')
    expect(result.preview).toContain('exit code: 1')
    expect(result.preview).toContain('[Error: Uncaught Error: boom]')
  })

  it('PTC 工具目录保留完整名称索引，重 schema 通过 ref 精确回读', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const tools = Array.from({ length: 18 }, (_, index) => ({
      name: `tool_${index}`,
      namespace: 'plugin',
      description: `Tool ${index} discovers a resource and returns bounded metadata for the caller.`,
      parameters: { type: 'object', properties: { payload: { type: 'string', description: 'x'.repeat(700) } } },
      output: { type: 'object', description: 'y'.repeat(300) },
    }))
    const raw = JSON.stringify({ tools }, null, 2)
    expect(raw.length).toBeGreaterThan(STEADY.maxChars)
    const result = await projectToolResult({ toolName: 'code_run', sessionId: 'catalog-1', content: raw, budget: STEADY, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('tool-catalog')
    expect(result.preview).toContain('tools: 18 (complete name index; descriptions clipped)')
    for (let index = 0; index < 18; index += 1) expect(result.preview).toContain(`plugin/tool_${index}:`)
    expect(result.preview).not.toContain('parameters')
    expect(await readAllPages(store, 'catalog-1', result.refId!)).toBe(raw)
  })

  it('工具目录只认严格 PTC 根形状；额外成员、非 PTC 与预算不足都保持原文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const tools = Array.from({ length: 12 }, (_, index) => ({
      name: `tool_${index}`, namespace: 'plugin', description: `description ${index}`,
      parameters: { type: 'object', description: 'z'.repeat(800) },
    }))
    const valid = JSON.stringify({ tools })
    const extra = JSON.stringify({ tools, unexpected: true })
    const extraResult = await projectToolResult({ toolName: 'code_run', sessionId: 'catalog-extra', content: extra, budget: STEADY, store })
    expect(extraResult.changed).toBe(false)
    expect(extraResult.content).toBe(extra)
    const readResult = await projectToolResult({ toolName: 'read', sessionId: 'catalog-read', content: valid, budget: STEADY, store })
    expect(readResult.changed).toBe(false)
    expect(readResult.content).toBe(valid)
    const tightResult = await projectToolResult({ toolName: 'code_run', sessionId: 'catalog-tight', content: valid, budget: STARVED, store })
    expect(tightResult.changed).toBe(false)
    expect(tightResult.metrics.strategy).toBe('verbatim-budget')
    expect(tightResult.content).toBe(valid)
  })

  it('成功 Vitest 日志保留零失败集合与完整汇总，原文可回读', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = [
      '> npm test',
      ' RUN  v4.1.12 C:/repo',
      ...Array.from({ length: 300 }, (_, index) => ` ✓ test/example-${index % 12}.test.ts > successful case ${index}`),
      'stdout | test/example.test.ts > expected diagnostic > cannot use credentials after logout',
      'stderr | test/example.test.ts > expected diagnostic > reports an error payload',
      '(node:123) [EXPECTED] Warning: model cannot disable thinking; using max instead.',
      'Test Files  12 passed (12)',
      'Tests  300 passed (300)',
      'Duration  1.23s',
      '[exit code: 0]',
    ].join('\n')
    expect(content.length).toBeGreaterThan(STEADY.maxChars)
    const result = await projectToolResult({ toolName: 'win_bash', sessionId: 'test-success-1', content, budget: STEADY, store })
    expect(result.changed).toBe(true)
    expect(result.metrics.strategy).toBe('test-success')
    expect(result.preview).toContain('failures: 0 (complete set)')
    expect(result.preview).toContain('Test Files  12 passed (12)')
    expect(result.preview).toContain('Tests  300 passed (300)')
    const page = await store.page({ sessionId: 'test-success-1', refId: result.refId!, limit: 512, maxBytes: 65_536 })
    expect(page.complete).toBe(true)
    expect(page.content).toBe(content)
  })

  it('成功测试策略同样适用于 PTC 日志信封，非零退出不会误判为成功', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const passing = [
      ...Array.from({ length: 300 }, (_, index) => ` ✓ test/example.test.ts > case ${index}`),
      'Test Files  1 passed (1)',
      'Tests  300 passed (300)',
    ].join('\n')
    const envelope = JSON.stringify({ exitCode: 0, command: 'vitest run', stdout: passing })
    const success = await projectToolResult({ toolName: 'run_code', sessionId: 'test-success-env', content: envelope, budget: STEADY, store })
    expect(success.changed).toBe(true)
    expect(success.metrics.strategy).toBe('test-success')
    const parsed = JSON.parse(success.preview!) as { exitCode: number, command: string, stdout: string }
    expect(parsed.exitCode).toBe(0)
    expect(parsed.command).toBe('vitest run')
    expect(parsed.stdout).toContain('failures: 0 (complete set)')

    const failedExitLog = [...passing, '[exit code: 1]'].join('\n')
    const failedExit = await projectToolResult({ toolName: 'win_bash', sessionId: 'test-success-exit', content: failedExitLog, budget: STEADY, store })
    expect(failedExit.metrics.strategy).not.toBe('test-success')
    const explicitError = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 'test-success-error',
      content: [...passing, 'Error: boom'].join('\n'),
      budget: STEADY,
      store,
    })
    expect(explicitError.metrics.strategy).not.toBe('test-success')
  })

  it('当前预算装得下的成功日志仍然逐字保留', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const content = 'Test Files  1 passed (1)\nTests  2 passed (2)\n[exit code: 0]'
    const result = await projectToolResult({ toolName: 'win_bash', sessionId: 'test-success-small', content, budget: STEADY, store })
    expect(result.changed).toBe(false)
    expect(result.metrics.strategy).toBe('verbatim-small')
    expect(result.content).toBe(content)
  })
})

describe('projectToolResult 的批量程序返回（code_run 数组与路径映射）', () => {
  function batchMatches(): Array<{ path: string, lineNumber: number, line: string }> {
    return Array.from({ length: 60 }, (_, index) => ({
      path: 'packages/client/src/feature/file' + (index % 12) + '.ts',
      lineNumber: 100 + index,
      line: '  const slot' + index + ' = "[data-slot=\\"conversation.input.right\\"]"',
    }))
  }

  function batchReads(files: number, linesPerFile: number): Array<Record<string, unknown>> {
    return Array.from({ length: files }, (_, file) => ({
      path: 'packages/engine/src/module' + file + '.ts',
      offset: 1,
      lines: Array.from({ length: linesPerFile }, (_, line) => ({
        number: line + 1,
        text: 'export const symbol' + line + ' = ' + 'x'.repeat(40),
      })),
      totalLines: linesPerFile,
    }))
  }

  it('批量 grep 命中数组换成按文件计数，原文可整份补读', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify(batchMatches(), null, 2)
    expect(raw.length).toBeGreaterThan(STEADY.maxChars)
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-grep',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('grep-results')
    expect(result.preview).toContain('matches: 60 across 12 files')
    expect(result.preview!.length).toBeLessThanOrEqual(STEADY.maxChars)
    expect(await readAllPages(store, 'batch-grep', result.refId!)).toBe(raw)
  })

  it('批量改写数组只保留路径与前后篇幅，正文不再回显第二遍', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const edits = Array.from({ length: 6 }, (_, index) => ({
      path: 'packages/client/src/edit' + index + '.ts',
      before: 'import a\n'.repeat(600),
      after: 'import b\n'.repeat(600),
    }))
    const raw = JSON.stringify(edits, null, 2)
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-edit',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('batch-results')
    expect(result.preview).toContain('edits: 6 (complete set')
    expect(result.preview).toContain('packages/client/src/edit0.ts before 5400ch')
    expect(result.preview).not.toContain('import b')
    expect(await readAllPages(store, 'batch-edit', result.refId!)).toBe(raw)
  })

  it('批量读取只在明确导航任务里换成大纲；编辑任务保持原文', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify(batchReads(10, 90), null, 2)
    const editing = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-read-edit',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(editing.changed).toBe(false)
    expect(editing.content).toBe(raw)
    expect(editing.metrics.strategy).toBe('verbatim-unparsed')

    const navigating = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-read-nav',
      content: raw,
      budget: STEADY,
      navigation: true,
      store,
    })
    expect(navigating.changed, JSON.stringify(navigating.metrics)).toBe(true)
    expect(navigating.metrics.strategy).toBe('batch-results')
    expect(navigating.preview).toContain('reads: 10 (complete set')
    expect(navigating.preview).toContain('packages/engine/src/module0.ts lines 1-90 (90)')
    expect(await readAllPages(store, 'batch-read-nav', navigating.refId!)).toBe(raw)
  })

  it('被宿主截断的批量读取同样换成大纲：半截正文不如完整索引加全文引用', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const full = JSON.stringify(batchReads(10, 90), null, 2)
    const visible = full.slice(0, 30_000)
    const spillPath = path.join(await makeRoot(), 'batch-read-spill.txt')
    await fs.writeFile(spillPath, full, 'utf8')
    const notice = '\n\n(Omitted ' + (full.length - visible.length) + ' bytes. Full formatted result stored at: ' + spillPath
      + '. Use read with offset/limit, or grep this path to search within it.)'
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-read-spill',
      content: visible + notice,
      budget: STEADY,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('batch-results')
    expect(result.metrics.inputChars).toBe(full.length)
    expect(await readAllPages(store, 'batch-read-spill', result.refId!)).toBe(full)
  })

  it('「路径 → 带行号正文」映射在导航任务里换成大纲', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const map: Record<string, string> = {}
    for (let file = 0; file < 6; file += 1) {
      map['packages/client/src/feature' + file + '.ts'] = Array.from(
        { length: 120 },
        (_, line) => line + 1 + ': const value' + line + ' = ' + 'y'.repeat(50),
      ).join('\n')
    }
    const raw = JSON.stringify(map, null, 2)
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-map',
      content: raw,
      budget: STEADY,
      navigation: true,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('batch-results')
    expect(result.preview).toContain('reads: 6 (complete set')
    expect(await readAllPages(store, 'batch-map', result.refId!)).toBe(raw)
  })

  it('形状不完整的数组仍然逐字保留：不是所有 JSON 都值得换预览', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify(
      Array.from({ length: 40 }, (_, index) => ({ path: 'src/a' + index + '.ts', before: 'x'.repeat(1500) })),
      null,
      2,
    )
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'batch-shape',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(raw)
  })

  it('非 PTC 工具的同形数组不受影响', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const raw = JSON.stringify(batchMatches(), null, 2)
    const result = await projectToolResult({
      toolName: 'win_bash',
      sessionId: 'batch-other',
      content: raw,
      budget: STEADY,
      store,
    })
    expect(result.changed).toBe(false)
    expect(result.content).toBe(raw)
  })
})

describe('general lossless composite manifests for util.inspect outputs', () => {
  function plainInspect(tag = 'A'): string {
    const blob = Array.from({ length: 80 }, (_, i) => `line ${i} of ${tag} markdown content with details ${i}`).join('\n')
    return [
      '{',
      '  alpha: ' + JSON.stringify(blob) + ',',
      '  beta: [',
      ...Array.from({ length: 200 }, (_, i) => `    'item-${tag}-${i}-value',`),
      '  ],',
      '  gamma: 42,',
      '}',
    ].join('\n')
  }

  it('indexes headerless util.inspect composites on non-navigation prompts by default while storing full text verbatim', async () => {
    const full = plainInspect()
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const result = await projectToolResult({
      toolName: 'code_run',
      sessionId: 'general-plain',
      content: full,
      navigation: false,
      budget: WARMUP,
      store,
    })
    expect(result.changed, JSON.stringify(result.metrics)).toBe(true)
    expect(result.metrics.strategy).toBe('composite-manifest')
    expect(result.preview!.length).toBeLessThanOrEqual(WARMUP.maxChars)
    expect(result.preview).toContain('alpha:')
    expect(await readAllPages(store, 'general-plain', result.refId!)).toBe(full)
  })

  it('applies equally across open-model routes (K3.1 Pro, K3.2 Flash, MiniMax, GLM) and run_code/code_run', async () => {
    const full = plainInspect()
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const routes: Array<[string, string, string]> = [
      ['kimi-code', 'k3.1-pro', 'code_run'],
      ['kimi-code', 'k3.2-flash', 'code_run'],
      ['minimax-code', 'MiniMax-M4', 'run_code'],
      ['glm-coding-plan', 'GLM-5.4', 'code_run'],
    ]
    for (const [provider, model, toolName] of routes) {
      const sid = `route-${provider}-${model}`
      const result = await projectToolResult({
        toolName, provider, sessionId: sid, content: full, navigation: false, budget: STEADY, store,
      })
      expect(result.changed, `${provider}/${model}`).toBe(true)
      expect(result.metrics.strategy).toBe('composite-manifest')
      expect(await readAllPages(store, sid, result.refId!)).toBe(full)
    }
  })

  it('still honors preserveVerbatim and single-member rules without leaking bodies into the index', async () => {
    const full = plainInspect()
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const review = await projectToolResult({
      toolName: 'code_run', sessionId: 'general-review', content: full, navigation: false, preserveVerbatim: true, budget: STEADY, store,
    })
    expect(review.changed).toBe(false)
    const single = ['{', `  only: ${JSON.stringify('z'.repeat(20000))}`, '}'].join('\n')
    const singleRes = await projectToolResult({
      toolName: 'code_run', sessionId: 'general-single', content: single, budget: STEADY, store,
    })
    expect(singleRes.changed).toBe(false)
    expect(singleRes.metrics.strategy).not.toBe('composite-manifest')
  })

  it('produces byte-identical previews for identical inputs and never reuses refs across changed sources', async () => {
    const store = new FileResultReferenceStore({ rootDir: await makeRoot() })
    const a1 = await projectToolResult({ toolName: 'code_run', sessionId: 'det', content: plainInspect('A'), budget: STEADY, store })
    const a2 = await projectToolResult({ toolName: 'code_run', sessionId: 'det', content: plainInspect('A'), budget: STEADY, store })
    const b1 = await projectToolResult({ toolName: 'code_run', sessionId: 'det', content: plainInspect('B'), budget: STEADY, store })
    expect(a1.preview).toBe(a2.preview)
    expect(a1.refId).toBe(a2.refId)
    expect(b1.refId).not.toBe(a1.refId)
    expect(await readAllPages(store, 'det', a1.refId!)).toBe(plainInspect('A'))
    expect(await readAllPages(store, 'det', b1.refId!)).toBe(plainInspect('B'))
  })
})
