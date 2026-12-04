// @vitest-environment node
/**
 * `code_run` 的参数容错：那 16 条 `codemode: invalid …` 报错里，一半是可以救回来的。
 *
 * 审计（`docs/codemode-code-run-error-audit.md`）里量到两种真实形态：
 *
 * 1. **两段 JSON 拼接**——模型想在一次调用里既汇报又执行，
 *    参数变成 `{"title":…,"message":…}{"code":…}`，整段解析必失败（实测 7/7 可救）；
 * 2. **别名键 / 纯程序文本**——源码被写进 `program` / `source`，或干脆只有一段源码。
 *
 * 这里钉住三件事：程序必须跑起来、简报要补发、拒绝时错误文本要带原始片段。
 *
 * @module test/codemode-argument-recovery
 */

import { describe, expect, it } from 'vitest'

import { createRules } from '../../src/host/runtime/codemode/rules.ts'
import { createTransportDefinition } from '../../src/host/runtime/codemode/transport.ts'

const rules = createRules({})

/** 一次调用看到的入参，测试用它断言「程序跑了什么、简报发了什么」。 */
interface Probe {
  readonly programs: string[]
  readonly progress: unknown[]
  readonly titles: (string | undefined)[]
}

/**
 * 造一个最小运行环境并跑一次程序传输。
 *
 * @param args - 工具收到的原始参数。
 * @param options - 工具清单与运行时行为。
 * @returns 传输输出与探针。
 */
async function runTransport(
  args: unknown,
  options: { catalog?: readonly { name: string; description?: string; parameters?: unknown }[]; failProgress?: boolean } = {},
): Promise<{ output: { result?: unknown; logs: string[] }; probe: Probe }> {
  const probe: Probe = { programs: [], progress: [], titles: [] }
  const host = {
    catalog: () => options.catalog ?? [{ name: 'progress_update', description: 'progress' }, { name: 'read' }],
    runtime: () => ({
      language: 'typescript',
      programFormat: 'function-body',
      async run(request: { program: string }) {
        probe.programs.push(request.program)
        return { value: 'ok', logs: [] }
      },
    }),
    stateOwner: () => ({}),
    releaseOwner: async () => undefined,
    async callTool(request: { name: string; args: unknown }) {
      if (request.name !== 'progress_update') return { value: 'tool' }
      if (options.failProgress === true) throw new Error('progress service unavailable')
      probe.progress.push(request.args)
      return { value: 'Progress update displayed.' }
    },
  }
  const definition = createTransportDefinition(host as never, rules)
  probe.titles.push((definition as { presentCall?: (value: unknown) => { title?: string } | undefined })
    .presentCall?.(args)?.title)
  const output = await (definition.execute as (args: unknown, exec: unknown) => Promise<{ result?: unknown; logs: string[] }>)(
    args,
    { callId: 'outer', signal: new AbortController().signal },
  )
  return { output, probe }
}

describe('参数容错：两段拼接', () => {
  it('救回第二段的程序，并把第一段当简报补发', async () => {
    const fused = JSON.stringify({ title: '已定位：竞态在 apply 时', message: '现在改 session-faces' })
      + JSON.stringify({ code: 'return 1', description: 'fix the race' })
    const { output, probe } = await runTransport(fused)
    expect(probe.programs).toEqual(['return 1'])
    expect(probe.progress).toEqual([{ title: '已定位：竞态在 apply 时', message: '现在改 session-faces' }])
    expect(probe.titles[0]).toBe('fix the race')
    expect(output.result).toBe('ok')
  })

  it('先执行顺序不受影响：简报先发，程序后跑', async () => {
    const order: string[] = []
    const host = {
      catalog: () => [{ name: 'progress_update' }, { name: 'read' }],
      runtime: () => ({
        language: 'typescript',
        programFormat: 'function-body',
        async run() {
          order.push('program')
          return { value: 'ok', logs: [] }
        },
      }),
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      async callTool() {
        order.push('narration')
        return { value: 'Progress update displayed.' }
      },
    }
    const definition = createTransportDefinition(host as never, rules)
    const fused = JSON.stringify({ title: 't', message: 'm' }) + JSON.stringify({ code: 'return 1', description: 'd' })
    await (definition.execute as (args: unknown, exec: unknown) => Promise<unknown>)(fused, {
      callId: 'outer', signal: new AbortController().signal,
    })
    expect(order).toEqual(['narration', 'program'])
  })

  it('简报发不出去时绝不影响程序', async () => {
    const fused = JSON.stringify({ title: 't', message: 'm' }) + JSON.stringify({ code: 'return 1', description: 'd' })
    const { output, probe } = await runTransport(fused, { failProgress: true })
    expect(probe.programs).toEqual(['return 1'])
    expect(output.result).toBe('ok')
  })

  it('清单里没有 progress_update 时静默跳过补发', async () => {
    const fused = JSON.stringify({ title: 't', message: 'm' }) + JSON.stringify({ code: 'return 1', description: 'd' })
    const { output, probe } = await runTransport(fused, { catalog: [{ name: 'read' }] })
    expect(probe.programs).toEqual(['return 1'])
    expect(probe.progress).toEqual([])
    expect(output.result).toBe('ok')
  })
})

describe('参数容错：别名与纯文本', () => {
  it('源码写在 program / source 等别名键上时照常执行', async () => {
    const { output, probe } = await runTransport({ program: 'return 1', description: 'alias key' })
    expect(probe.programs).toEqual(['return 1'])
    expect(output.result).toBe('ok')
  })

  it('源码写在 content 且明显是程序时照常执行（session-ab95c9b5 高频形态）', async () => {
    const program = 'const base = "C:/repo"\nconst r = await tools.read({ file_path: base })\nreturn r'
    const { output, probe } = await runTransport({ description: 'read repo', content: program })
    expect(probe.programs).toEqual([program])
    expect(output.result).toBe('ok')
  })

  it('源码写在 content 上时照常执行（Qoder 真机形态）', async () => {
    const { output, probe } = await runTransport({ content: 'return 1', description: 'content key' })
    expect(probe.programs).toEqual(['return 1'])
    expect(output.result).toBe('ok')
    expect(output.logs[0]).toContain('executed "content" as program source; next time put the program in "code"')
  })

  it('只有一段纯程序文本时当源码执行，标题从首行兜底', async () => {
    const program = '// count TODO markers\nconst r = await tools.read({ file_path: "a.ts" })\nreturn r.lines.length'
    const { output, probe } = await runTransport(program)
    expect(probe.programs).toEqual([program])
    expect(probe.titles[0]).toBe('count TODO markers')
    expect(output.result).toBe('ok')
  })

  it('漏发 description 时从 summary / 简报标题 / 首行三级兜底', async () => {
    const { probe } = await runTransport({ summary: 'from summary', code: 'return 1' })
    expect(probe.titles[0]).toBe('from summary')
    const bare = await runTransport({ code: '// from first line\nreturn 1' })
    expect(bare.probe.titles[0]).toBe('from first line')
  })
})

describe('参数容错：直接 Shell 调用', () => {
  it('win_bash 参数被误发成 code_run 时，自动包成嵌套 Shell 调用', async () => {
    const catalog = [{
      name: 'win_bash',
      description: 'shell',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, workdir: { type: 'string' }, timeoutMs: { type: 'number' } },
        required: ['command'],
      },
    }]
    const calls: { name: string; args: unknown }[] = []
    const programs: string[] = []
    const host = {
      catalog: () => catalog,
      runtime: () => ({
        language: 'typescript',
        programFormat: 'function-body',
        async run(request: {
          program: string
          bindings: readonly { functions: Record<string, (args: unknown) => Promise<unknown>> }[]
        }) {
          programs.push(request.program)
          const value = await request.bindings[0]!.functions['win_bash']!({
            command: 'gh pr view 152 --json title',
            workdir: 'C:/repo',
            timeoutMs: 120000,
          })
          return { value, logs: [] }
        },
      }),
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      async callTool(request: { name: string; args: unknown }) {
        calls.push({ name: request.name, args: request.args })
        return { value: { stdout: 'ok', stderr: '', exitCode: 0 } }
      },
    }
    const definition = createTransportDefinition(host as never, rules)
    const args = {
      description: 'Read PR details',
      command: 'gh pr view 152 --json title',
      workdir: 'C:/repo',
      timeoutMs: 120000,
    }
    const title = (definition as { presentCall?: (value: unknown) => { title?: string } | undefined })
      .presentCall?.(args)?.title
    const output = await (definition.execute as (args: unknown, exec: unknown) => Promise<{ result?: unknown; logs: string[] }>)(args, {
      callId: 'outer', signal: new AbortController().signal,
    })
    expect(title).toBe('Read PR details')
    expect(programs).toEqual([
      'return await tools.win_bash('
        + JSON.stringify({ command: 'gh pr view 152 --json title', workdir: 'C:/repo', timeoutMs: 120000 }) + ')',
    ])
    expect(calls).toEqual([{
      name: 'win_bash',
      args: { command: 'gh pr view 152 --json title', workdir: 'C:/repo', timeoutMs: 120000 },
    }])
    expect(output.result).toEqual({ stdout: 'ok', stderr: '', exitCode: 0 })
    expect(output.logs[0]).toBe('[codemode] executed as win_bash; next time put the program in "code"')
  })

  it('#159：command 中的 tools 程序在启动 Shell 前拒绝并指出正确字段', async () => {
    let runs = 0
    let shellCalls = 0
    const host = {
      catalog: () => [{ name: 'pwsh', description: 'shell', parameters: {} }],
      runtime: () => ({ async run() { runs += 1; return { value: 'ok', logs: [] } } }),
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      async callTool() { shellCalls += 1; return { value: 'unexpected' } },
    }
    const definition = createTransportDefinition(host as never, rules)
    await expect((definition.execute as (args: unknown, exec: unknown) => Promise<unknown>)({
      description: 'Read image',
      command: 'return tools.read_image({ file_path: "a.png" })',
    }, { callId: 'outer', signal: new AbortController().signal })).rejects.toThrow(/invalid command:.*"code".*not "command"/)
    expect(runs).toBe(0)
    expect(shellCalls).toBe(0)

    const exec = { callId: 'outer', signal: new AbortController().signal, agent: {} }
    await expect((definition.execute as (args: unknown, exec: unknown) => Promise<unknown>)({
      description: 'Read image', command: 'return tools.read_image({ file_path: "a.png" })',
    }, exec)).rejects.toThrow(/invalid command/)
    await expect((definition.execute as (args: unknown, exec: unknown) => Promise<unknown>)({
      description: 'placeholder', value: 'x',
    }, exec)).rejects.toThrow(/metadata-only call #2/)
  })

  it('Shell 字符串里提到工具程序字面量时不误拒', async () => {
    const args = { description: 'Print literal', command: 'echo "await tools.read_image()"' }
    const { probe } = await runTransport(args, { catalog: [{ name: 'win_bash' }] })
    expect(probe.programs).toEqual(['return await tools.win_bash(' + JSON.stringify({ command: args.command }) + ')'])
  })

  it('没有 Shell 工具或混入陌生键时不猜测，仍按原错误拒绝', async () => {
    await expect(runTransport(
      { description: 'run it', command: 'echo hi' },
      { catalog: [{ name: 'read' }] },
    )).rejects.toThrow(/invalid code: expected a non-empty string/)
    await expect(runTransport(
      { description: 'run it', command: 'echo hi', scratch: 'x' },
      { catalog: [{ name: 'win_bash' }] },
    )).rejects.toThrow(/invalid code: expected a non-empty string/)
  })
})

describe('参数容错：直接文件工具调用', () => {
  const editCatalog = [{
    name: 'edit',
    description: 'edit a file',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  }]

  it('edit 参数被误发成 code_run 时，自动包成 tools.edit 调用', async () => {
    const args = {
      description: 'Measure newly rendered blocks',
      file_path: 'packages/client/src/feature.ts',
      old_string: 'const a = 1',
      new_string: 'const a = 2',
    }
    const { output, probe } = await runTransport(args, { catalog: editCatalog })
    expect(probe.titles[0]).toBe('Measure newly rendered blocks')
    expect(probe.programs).toEqual([
      'return await tools.edit(' + JSON.stringify({
        file_path: args.file_path,
        old_string: args.old_string,
        new_string: args.new_string,
      }) + ')',
    ])
    expect(output.result).toBe('ok')
    expect(output.logs[0]).toBe('[codemode] executed as edit; next time put the program in "code"')
  })

  it('write 的 file_path + content 被误发成 code_run 时，自动包成 tools.write 调用', async () => {
    const catalog = [{
      name: 'write',
      description: 'write a file',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
        required: ['file_path', 'content'],
      },
    }]
    const args = { description: 'Write notes', file_path: 'notes.md', content: 'plain text' }
    const { probe } = await runTransport(args, { catalog })
    expect(probe.programs).toEqual([
      'return await tools.write(' + JSON.stringify({ file_path: 'notes.md', content: 'plain text' }) + ')',
    ])
  })

  it('write 的 content 即使看起来像程序，也按写文件处理而不是执行', async () => {
    const catalog = [{
      name: 'write',
      description: 'write a file',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
        required: ['file_path', 'content'],
      },
    }]
    const { probe } = await runTransport({
      description: 'Write a script',
      file_path: 'scripts/probe.mjs',
      content: 'const answer = 42\nawait tools.read({ file_path: "a" })',
    }, { catalog })
    expect(probe.programs).toEqual([
      'return await tools.write(' + JSON.stringify({
        file_path: 'scripts/probe.mjs',
        content: 'const answer = 42\nawait tools.read({ file_path: "a" })',
      }) + ')',
    ])
  })

  it('DSH 扁平参数 schema（必填写在属性上）也能识别 edit', async () => {
    const catalog = [{
      name: 'edit',
      description: 'edit a file',
      parameters: {
        file_path: { type: 'string', required: true },
        old_string: { type: 'string', required: true },
        new_string: { type: 'string', required: true },
      },
    }]
    const { probe } = await runTransport({
      description: 'Edit a file',
      file_path: 'src/a.ts',
      old_string: 'a',
      new_string: 'b',
    }, { catalog })
    expect(probe.programs).toEqual([
      'return await tools.edit(' + JSON.stringify({
        file_path: 'src/a.ts', old_string: 'a', new_string: 'b',
      }) + ')',
    ])
  })

  it('文件工具参数使用 path / oldString 等别名时，先归一化再执行', async () => {
    const { probe } = await runTransport({
      description: 'Edit a file',
      path: 'src/a.ts',
      oldString: 'a',
      newString: 'b',
    }, { catalog: editCatalog })
    expect(probe.programs).toEqual([
      'return await tools.edit(' + JSON.stringify({
        file_path: 'src/a.ts', old_string: 'a', new_string: 'b',
      }) + ')',
    ])
  })

  it('参数里混入目标工具不认识的键时不猜测，仍按原错误拒绝', async () => {
    await expect(runTransport({
      description: 'Edit a file',
      file_path: 'src/a.ts',
      old_string: 'a',
      new_string: 'b',
      scratch: 'x',
    }, { catalog: editCatalog })).rejects.toThrow(/invalid code: expected a non-empty string/)
  })
})

describe('参数容错：损坏负载', () => {
  it('对象头被 DSML 残留污染时，补读 "code" 并照常执行', async () => {
    // 真实形态（session-b3b7b035 turn3/step15）：网关把对象头切坏，`"code"` 的值仍是完整程序。
    const program = 'const r = await tools.read({ file_path: "a.ts" })\nreturn r.lines.length'
    const damaged = '{"code_badge_none">\n</｜｜DSML｜｜: "Check for now-unused imports after deletion", "code": '
      + JSON.stringify(program) + '}'
    const { output, probe } = await runTransport(damaged)
    expect(probe.programs).toEqual([program])
    // 描述键本身也被切坏了，标题退回源码首行——比整段拒绝多给一轮，标题只是降级。
    expect(probe.titles[0]).toBe('const r = await tools.read({ file_path: "a.ts" })')
    expect(output.result).toBe('ok')
  })

  it('尾部被截断时也补得回来（整段 JSON 本身不合法）', async () => {
    const { output, probe } = await runTransport('{"code": "return 1", "description": "truncated tail"')
    expect(probe.programs).toEqual(['return 1'])
    expect(probe.titles[0]).toBe('truncated tail')
    expect(output.result).toBe('ok')
  })

  it('源码里写 HTML 的普通程序不受影响', async () => {
    const program = 'const html = "</div>"\nreturn html'
    const { output, probe } = await runTransport(program)
    expect(probe.programs).toEqual([program])
    expect(output.result).toBe('ok')
  })
})

describe('参数容错：拒绝时给回显', () => {
  const fail = async (args: unknown): Promise<string> => {
    const host = {
      catalog: () => [{ name: 'read' }],
      runtime: () => ({ language: 'typescript', programFormat: 'function-body', async run() { return { value: 'ok', logs: [] } } }),
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      callTool: async () => ({ value: 'x' }),
    }
    const definition = createTransportDefinition(host as never, rules)
    try {
      await (definition.execute as (args: unknown, exec: unknown) => Promise<unknown>)(args, {
        callId: 'outer', signal: new AbortController().signal,
      })
    } catch (error) {
      return (error as Error).message
    }
    return ''
  }

  it('只有 description 时按参数错误拒绝，不执行', async () => {
    const error = await runTransport({ description: '检查 proxy-manager 现状' })
      .then(() => undefined, (failure: unknown) => failure as Error)
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).toContain('no program executed')
    expect(error?.message).toContain('metadata-only calls are rejected')
    expect(error?.message).toContain('received keys: description')
  })

  it('content 只是普通文本时不会被误当源码执行', async () => {
    const message = await fail({ description: 'write notes', content: 'plain text body' })
    expect(message).toContain('received keys: description, content')
    expect(message).toContain('pass program source in "code"')
  })

  it('完全不成形的字符串带原始片段', async () => {
    const message = await fail('{"description": "only a description"')
    expect(message).toContain('not a JSON object')
    expect(message).toContain('{"description"')
  })

  it('损坏负载补不出程序时明确拒绝，不把整段当源码', async () => {
    // 真实形态（session-b3b7b035 turn3/step26）：对象头与键名都被切坏，`"code"` 无值可补。
    const message = await fail('{"code_edit_note: "Record real full-suite numbers in CHANGELOG"}')
    expect(message).toContain('codemode: invalid arguments')
    expect(message).toContain('looks damaged')
    expect(message).toContain('code_edit_note')
  })

  it('null 与数字各说各的', async () => {
    expect(await fail(null)).toContain('received null')
    expect(await fail(42)).toContain('received number')
  })
})
