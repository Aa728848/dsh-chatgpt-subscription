// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'

import { actionableProgramErrorHint } from '../../src/host/runtime/codemode/error-hints.ts'
import { createRules, buildCodemodeSectionText } from '../../src/host/runtime/codemode/rules.ts'
import { createRetention } from '../../src/host/runtime/codemode/retention.ts'

const ctxWin = { programFormat: 'scoped-repl', shellTools: ['win_bash'] } as const

function expectCleanSingleLineHint(hint: string): void {
  expect(hint.startsWith('\nHint: ')).toBe(true)
  for (const ch of hint) {
    const code = ch.charCodeAt(0)
    if (code < 32 && code !== 10) throw new Error('hint contains control character ' + code + ': ' + JSON.stringify(hint))
  }
}

describe('error-hints 规则与 Shell 工具适配', () => {
  it('静态 import / sourceType: module 报错给出动态 import 纠偏且无控制字符', () => {
    const hint = actionableProgramErrorHint("SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'", ctxWin)
    expectCleanSingleLineHint(hint)
    expect(hint).toContain('import(...)')
    expect(hint).toContain('SyntaxError')
  })

  it('grep 正则错误与 U+0008 退格符都提示 String.raw 且不输出退格控制符', () => {
    const h1 = actionableProgramErrorHint('ToolCallError: grep pattern rejected by ripgrep: unclosed group', ctxWin)
    const h2 = actionableProgramErrorHint('ToolCallError: regex parse error near ' + String.fromCharCode(8), ctxWin)
    expectCleanSingleLineHint(h1)
    expectCleanSingleLineHint(h2)
    expect(h1).toContain('String.raw')
    expect(h2).toContain('String.raw')
  })

  it('ENOENT 与 undefined\\temp 伪路径提示 process.env 为空且只推荐真实存在的 Shell', () => {
    const hTmp = actionableProgramErrorHint('ENOENT: no such file or directory, open undefined' + String.fromCharCode(92) + 'temp' + String.fromCharCode(92) + 'a.md', ctxWin)
    const hGen = actionableProgramErrorHint("ENOENT: no such file or directory, open '/missing/a.md'", ctxWin)
    for (const h of [hTmp, hGen]) {
      expectCleanSingleLineHint(h)
      expect(h).toContain('tools.win_bash')
      expect(h).not.toContain('tools.bash')
      expect(h).not.toContain('tools.pwsh')
    }
    expect(hTmp).toContain('bogus relative')
    const hTmpSlash = actionableProgramErrorHint('ENOENT: no such file or directory, open /x/undefined/temp/a.md', ctxWin)
    expect(hTmpSlash).toContain('bogus relative')
  })

  it('Shell 参数跟随传入 shellTools：bash 环境用 tools.bash / .stdout.text，不硬推 win_bash', () => {
    const hint = actionableProgramErrorHint('TypeError: r.split is not a function', { ...ctxWin, shellTools: ['bash'] })
    expectCleanSingleLineHint(hint)
    expect(hint).toContain('.body.content')
    expect(hint).toContain('.stdout.text')
    expect(hint).not.toContain('win_bash')

    const mod = actionableProgramErrorHint('Error: require is not defined', { shellTools: ['bash'] })
    expect(mod).toContain('tools.bash')
    expect(mod).not.toContain('tools.pwsh')
  })

  it('win_bash 的信封 Hint 用 .stdout 纯字符串、web_fetch 用 .body.content', () => {
    const hint = actionableProgramErrorHint('TypeError: k.body?.slice is not a function', ctxWin)
    expectCleanSingleLineHint(hint)
    expect(hint).toContain('.body.content')
    expect(hint).toContain('`.stdout`')
    expect(hint).not.toContain('`win_bash` → `.stdout.text`')
  })

  it('ReferenceError、非擦除 TS 导入、lossless JSON 数组元素各有对应提示', () => {
    const rRef = actionableProgramErrorHint('ReferenceError: rows is not defined', ctxWin)
    expectCleanSingleLineHint(rRef)
    expect(rRef).toContain('idle-released')

    const rTs = actionableProgramErrorHint('SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: TypeScript parameter property is not supported in strip-only mode', ctxWin)
    expectCleanSingleLineHint(rTs)
    expect(rTs).toContain('tools.read')

    const rJson = actionableProgramErrorHint('program failed (invalid-output): program completion must be lossless JSON', ctxWin)
    expectCleanSingleLineHint(rJson)
    expect(rJson).toContain('array items')
    expect(rJson).toContain('?? null')
  })

  it('未命中已知模式时仍返回空串、timeoutMs 上下文正常传递', () => {
    expect(actionableProgramErrorHint('AssertionError: expected 1 to be 2', ctxWin)).toBe('')
    expect(actionableProgramErrorHint('execution timed out', { kind: 'timeout', timeoutMaxMs: 600_000 })).toContain('600000')
  })
})

describe('rules.ts 形状表与 Common mappings 可用工具过滤', () => {
  const rules = createRules({})
  const base = { runToolName: rules.options.runToolName, metaTools: rules.options.metaTools }

  it('web_fetch 写明嵌套 body.content 结构，win_bash 写明纯字符串流与 jobId', () => {
    const full = buildCodemodeSectionText({ ...base, language: 'typescript', programFormat: 'scoped-repl' })
    expect(full).toContain('body: { kind:')
    expect(full).toContain('content: string')
    expect(full).toContain('jobId')
    expect(full).not.toContain('`web_fetch` → `{ url, statusCode, body, truncated }`')
  })

  it('只装 win_bash 时不再在 Common mappings / 紧凑段 / Shell 说明里推 tools.bash 或 tools.pwsh', () => {
    const args = {
      ...base,
      language: 'typescript',
      programFormat: 'scoped-repl',
      nativeToolsOnly: true,
      nativeTools: ['win_bash', 'cache_warmup_result'],
      availableTools: ['read', 'glob', 'grep', 'win_bash', 'cache_warmup_result'],
    } as const
    const full = buildCodemodeSectionText(args)
    const compact = buildCodemodeSectionText({ ...args, compactSection: true })
    expect(full).not.toContain('`bash` → `tools.bash`')
    expect(full).not.toContain('`pwsh` → `tools.pwsh`')
    expect(full).not.toContain('tools.bash')
    expect(compact).not.toContain('tools.bash')
    expect(compact).not.toContain('tools.pwsh')
    expect(full).toContain('`tools.win_bash`')
    expect(compact).toContain('.body.content')
    expect(compact).toContain('`tools.win_bash`')
    expect(buildCodemodeSectionText(args)).toBe(full)
  })

  it('同时注册 bash/pwsh 的部署仍保留对应映射与形状说明', () => {
    const full = buildCodemodeSectionText({
      ...base,
      language: 'typescript',
      programFormat: 'scoped-repl',
      nativeToolsOnly: true,
      nativeTools: [],
      availableTools: ['bash', 'pwsh', 'read'],
    })
    expect(full).toContain('`bash` → `tools.bash`')
    expect(full).toContain('`pwsh` → `tools.pwsh`')
    expect(full).toContain('tools.bash')
  })

  it('紧凑段只说明实际可用的 Shell 及其返回字段，缺少 Shell 时回退泛化文案', () => {
    const compact = (availableTools: readonly string[]): string => buildCodemodeSectionText({
      ...base,
      language: 'typescript',
      programFormat: 'scoped-repl',
      nativeToolsOnly: true,
      nativeTools: [],
      availableTools,
      compactSection: true,
    })
    const bash = compact(['read', 'bash'])
    expect(bash).toContain('`tools.bash`')
    expect(bash).toContain('`bash` → `.stdout.text`')
    expect(bash).not.toContain('pwsh')
    expect(bash).not.toContain('win_bash')
    const pwsh = compact(['read', 'pwsh'])
    expect(pwsh).toContain('`tools.pwsh`')
    expect(pwsh).toContain('`pwsh` → `.stdout.text`')
    expect(pwsh).not.toContain('tools.bash')
    expect(pwsh).not.toContain('win_bash')
    const win = compact(['read', 'win_bash'])
    expect(win).toContain('`tools.win_bash`')
    expect(win).toContain('`win_bash` → `.stdout`')
    expect(win).not.toContain('tools.bash')
    expect(win).not.toContain('tools.pwsh')
    expect(win).not.toContain('.stdout.text')
    const none = compact(['read'])
    expect(none).toContain('a registered shell tool')
    expect(none).not.toContain('tools.bash')
    expect(none).not.toContain('tools.pwsh')
    expect(none).not.toContain('tools.win_bash')
  })

  it('常驻 REPL 段写明静态 import 拒绝、非擦除 .ts 限制与默认 30 分钟空闲释放', () => {
    const text = buildCodemodeSectionText({ ...base, language: 'typescript', programFormat: 'scoped-repl' })
    expect(text).toContain('sourceType: module')
    expect(text).toContain('erasable TypeScript only')
    expect(text).toContain('default 30 minutes')
  })
})

describe('retention onIdleRelease 回调契约', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('空闲到期后触发一次且发生在 awaitIdleRelease 完成之前；reset/dispose 不触发', async () => {
    vi.useFakeTimers()
    const events: string[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release() { events.push('release') } }
    const retention = createRetention(() => runtime, {
      retainedIdleTimeoutMs: 1_000,
      onIdleRelease: (owner) => { events.push('notify:' + (owner === agent ? 'owner' : 'other')) },
    })
    const agent = { session: { id: 'idle-notify-1' } }
    retention.owner(agent)
    const stop = retention.trackRun({ agent, controller: new AbortController() })
    stop()
    await vi.advanceTimersByTimeAsync(1_000)
    await retention.awaitIdleRelease(agent)
    expect(events).toEqual(['release', 'notify:owner'])

    retention.owner(agent)
    await retention.reset(agent)
    retention.owner(agent)
    await retention.dispose()
    expect(events).toEqual(['release', 'notify:owner', 'release', 'release'])
  })

  it('显式 release 不触发 onIdleRelease', async () => {
    vi.useFakeTimers()
    const seen: object[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release() {} }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: 1_000, onIdleRelease: (o) => seen.push(o) })
    const agent = { session: { id: 'idle-notify-explicit' } }
    retention.owner(agent)
    await retention.release(agent)
    expect(seen).toEqual([])
    await retention.dispose()
  })

  it('回调抛异常不破坏释放收尾与 awaitIdleRelease', async () => {
    vi.useFakeTimers()
    const released: object[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release(o: object) { released.push(o) } }
    const retention = createRetention(() => runtime, {
      retainedIdleTimeoutMs: 500,
      onIdleRelease: () => { throw new Error('listener boom') },
    })
    const agent = { session: { id: 'idle-notify-throw' } }
    retention.owner(agent)
    await vi.advanceTimersByTimeAsync(500)
    await retention.awaitIdleRelease(agent)
    expect(released).toEqual([agent])
    await retention.dispose()
  })

  it('释放途中重新 owner 复活时不误报状态丢失', async () => {
    vi.useFakeTimers()
    const seen: object[] = []
    const resolvers: Array<() => void> = []
    let deferredFirst = true
    const runtime = {
      retainsState: true,
      run: async () => ({ logs: [] }),
      release: async () => {
        if (!deferredFirst) return
        deferredFirst = false
        await new Promise<void>((resolve) => { resolvers.push(resolve) })
      },
    }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: 500, onIdleRelease: (o) => seen.push(o) })
    const agent = { session: { id: 'idle-notify-revive' } }
    retention.owner(agent)
    await vi.advanceTimersByTimeAsync(500)
    expect(resolvers).toHaveLength(1)
    retention.owner(agent)
    resolvers[0]!()
    await vi.advanceTimersByTimeAsync(0)
    await retention.awaitIdleRelease(agent)
    expect(seen).toEqual([])
    await retention.dispose()
  })
})
