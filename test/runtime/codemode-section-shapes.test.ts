// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { buildCodemodeSectionText, createRules } from '../../src/host/runtime/codemode/rules.ts'

const rules = createRules({})
const base = { runToolName: rules.options.runToolName, metaTools: rules.options.metaTools } as const

function section(language?: string): string {
  return buildCodemodeSectionText({ ...base, language, programFormat: 'function-body' })
}

describe('结果形状索引', () => {
  it('要求每次 code_run 带非空 code，元数据不是程序', () => {
    const text = section()
    expect(text).toContain('Every `code_run` call must include a non-empty `code` program')
    expect(text).toContain('a metadata-only call is rejected and executes nothing')
  })

  it('覆盖到真实会被误用的信封：glob / grep / read / edit / write / bash / pwsh / win_bash', () => {
    const text = section()
    expect(text).toContain('named-field objects, never bare strings')
    expect(text).toContain('`glob` → `{ root, paths }`')
    expect(text).toContain('`grep` → `{ matches: [{ path, lineNumber, line }] }`')
    expect(text).toContain('`read` → `{ path, offset, lines: [{ number, text }], totalLines }`')
    expect(text).toContain('`edit` → `{ path, before, after }`')
    expect(text).toContain('`write` → `{ path, operation, before, after }`')
    expect(text).toContain('`bash` / `pwsh` → foreground `{ kind, cwd, exitCode, stdout: { text, truncated }, stderr: { text, truncated } }`')
    expect(text).toContain('`subagent` → `{ kind, name }`')
    expect(text).toContain('`win_bash` → `{ exitCode, stdout, stderr }` with plain-string streams')
    // 两个「顶层就是数组」的工具必须点名，否则模型会照旧 `list.map(...)`。
    expect(text).toContain('`job_list` and `list_agents` are the only bare arrays')
  })

  it('截断结果不能被当成完整 JSON 负载', () => {
    const text = section()
    expect(text).toContain('`truncated: true`')
    expect(text).toContain('do not `JSON.parse` it as a complete payload')
  })

  it('清单外的一律指向 describe，而不是让模型猜', () => {
    const text = section()
    expect(text).toContain('Anything not listed above (MCP tools, hidden plugin tools)')
    expect(text).toContain('`code_tools_describe({ name })`')
  })

  it('逐字节恒定，且不含遮蔽计数', () => {
    const first = section()
    const second = section()
    expect(second).toBe(first)
    expect(first).not.toMatch(/\d+ tool/)
    expect(first).not.toContain('mcp__')
  })
})

describe('程序文本陷阱（仅 TypeScript 形态）', () => {
  it('Windows 路径与正则反斜杠有专门一行', () => {
    const text = section()
    expect(text).toContain('Paths and regexes')
    expect(text).toContain('String.raw')
    expect(text).toContain('Expected unicode escape')
  })

  it('程序不是模块：点名 import .ts 与 import vscode', () => {
    const text = section()
    expect(text).toContain("import('./src/x.ts')")
    expect(text).toContain("import('vscode')")
  })

  it('常驻 scoped-repl 形态对齐 #8275：禁早退顶层 return、声明动态 import 基准目录与顶层作用域拷贝规则且逐字节恒定', () => {
    const first = buildCodemodeSectionText({ ...base, language: 'typescript', programFormat: 'scoped-repl' })
    const second = buildCodemodeSectionText({ ...base, language: 'typescript', programFormat: 'scoped-repl' })
    expect(second).toBe(first)
    expect(first).toContain('early `return` inside `if` is a SyntaxError')
    expect(first).toContain("await import('./src/x.ts')` resolves relative to the session's initial working directory")
    expect(first).toContain('let x = x + 1')
    expect(first).toContain('__$binding_*')
    expect(first).toContain('`subagent` → `{ kind, name }`')
  })

  it('Python 形态换成自己的读法，且不出现 TS 专属条目', () => {
    const py = section('python')
    expect(py).toContain('page["lines"]')
    expect(py).not.toContain('r.lines.map')
    expect(py).not.toContain('String.raw')
    expect(py).not.toContain("import('./src/x.ts')")
    expect(py).toContain('`glob` → `{ root, paths }`')
  })
})
