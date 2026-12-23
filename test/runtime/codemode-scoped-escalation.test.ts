// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { apply as applyCodemode } from '../../src/entries/codemode.ts'
import {
  SandboxEscalationError,
  createTransportDefinition,
} from '../../src/host/runtime/codemode/transport.ts'
import { createRules } from '../../src/host/runtime/codemode/rules.ts'
import { mountTestSessionData } from './_helpers/create-test-session.ts'

interface SandboxPolicyStub {
  sessionMode: string
  overrides: Map<unknown, string>
  resolveRequests: Array<{ session?: unknown; parent?: unknown }>
  registrations: Array<{ token: unknown; mode: string }>
  disposals: unknown[]
  service: {
    resolve: (request?: { session?: unknown; parent?: unknown }) => Record<string, unknown>
    registerExecutionMode?: (token: unknown, mode: string) => () => void
  }
}

function makeSandboxPolicy(initialMode = 'read-only', withScopedModes = true): SandboxPolicyStub {
  const stub: SandboxPolicyStub = {
    sessionMode: initialMode,
    overrides: new Map(),
    resolveRequests: [],
    registrations: [],
    disposals: [],
    service: {
      resolve(request = {}) {
        stub.resolveRequests.push({ ...request })
        const parentMode = request.parent === undefined ? undefined : stub.overrides.get(request.parent)
        const mode = parentMode ?? stub.sessionMode
        return {
          mode,
          workspaceRoot: '/workspace',
          ...(request.session !== undefined && typeof (request.session as { id?: unknown }).id === 'string'
            ? { sessionId: (request.session as { id: string }).id }
            : {}),
        }
      },
    },
  }
  if (withScopedModes) {
    stub.service.registerExecutionMode = (token: unknown, mode: string) => {
      stub.registrations.push({ token, mode })
      stub.overrides.set(token, mode)
      let released = false
      return () => {
        if (released) return
        released = true
        if (stub.overrides.get(token) === mode) stub.overrides.delete(token)
        stub.disposals.push(token)
      }
    }
  }
  return stub
}

interface ChildObservation {
  name: string
  mode: string
  childApprovalAsked: boolean
}

interface MountedCodemode {
  root: { dispose?: () => Promise<void>; fiber?: { dispose(): Promise<void> } }
  runCode: (
    args: Record<string, unknown>,
    execOverrides?: Record<string, unknown>,
    runtimeBehavior?: (bindings: Record<string, (args: unknown) => Promise<unknown>>) => Promise<unknown>,
  ) => Promise<{ output?: unknown; logs?: readonly string[] }>
  policy: SandboxPolicyStub
  approvals: Array<Record<string, unknown>>
  childObservations: ChildObservation[]
  specs: Array<Record<string, unknown>>
  approvalDecisions: Array<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}

async function mountCodemode(options: {
  initialMode?: string
  withScopedModes?: boolean
  children?: readonly string[]
  defaultRun?: (bindings: Record<string, (args: unknown) => Promise<unknown>>, spec: Record<string, unknown>) => Promise<unknown>
}): Promise<MountedCodemode> {
  const { Context } = await import('@deepseek-ai/cordis')
  const SystemPromptMod = await import('@deepseek-ai/dsh-system-prompt')
  const SystemPrompt = SystemPromptMod.default ?? SystemPromptMod.SystemPrompt
  const toolsPkg = '@deepseek-ai/dsh-tools'
  const toolsMod = await import(toolsPkg)
  const ToolRuntime = toolsMod.default ?? toolsMod.ToolRuntime
  const defineTool = toolsMod.defineTool

  const root = new Context()
  await mountTestSessionData(root)
  try {
    const sessionProjectionPkg = '@deepseek-ai/dsh-session-projection'
    const projections = (await import(sessionProjectionPkg)) as {
      default?: unknown
      SessionProjections?: unknown
    }
    const SessionProjections = projections.default ?? projections.SessionProjections ?? projections
    if (SessionProjections) await (root.plugin as (plugin: unknown) => unknown)(SessionProjections)
  } catch {
  }
  const plugin = root.plugin as unknown as (plugin: unknown) => Promise<unknown>
  await plugin(SystemPrompt)
  await plugin(ToolRuntime)

  const tools = root.get('tools') as {
    register(def: unknown): () => void
    setRoot?(reg: unknown): () => void
    get(name: string, scope?: object): unknown
  }
  const policy = makeSandboxPolicy(options.initialMode ?? 'read-only', options.withScopedModes ?? true)
  const approvals: Array<Record<string, unknown>> = []
  const approvalDecisions: Array<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> = []
  const childObservations: ChildObservation[] = []
  const specs: Array<Record<string, unknown>> = []

  root.provide('sandboxPolicy' as never, policy.service as never)
  root.provide('approval' as never, {
    async request(req: Record<string, unknown>) {
      approvals.push(req)
      return approvalDecisions.length > 0 ? approvalDecisions.shift()! : 'allowed-once'
    },
  } as never)
  root.provide('workingDirectory' as never, {
    async ensure() { return '/workspace' },
  } as never)

  const childNames = options.children ?? ['write_note']
  for (const name of childNames) {
    tools.register(defineTool({
      name,
      description: `Sandbox-aware ${name}`,
      parameters: {
        text: { type: 'string' as const },
        sandbox_permissions: { type: 'string' as const },
        justification: { type: 'string' as const },
      },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }] },
      async execute(
        args: { text?: string; sandbox_permissions?: string; justification?: string },
        exec: { parent?: { token?: unknown }; agent?: { session?: unknown } },
      ) {
        const resolved = policy.service.resolve({
          ...(exec.agent?.session === undefined ? {} : { session: exec.agent.session }),
          ...(exec.parent?.token === undefined ? {} : { parent: exec.parent.token }),
        }) as { mode: string }
        let mode = resolved.mode
        let childApprovalAsked = false
        const order: Record<string, number> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
        if (args.sandbox_permissions !== undefined && (order[args.sandbox_permissions] ?? 0) > (order[mode] ?? 0)) {
          childApprovalAsked = true
          const outcome = await (root.get('approval') as { request(req: unknown): Promise<string> }).request({
            toolName: name,
            callId: 'child-approval',
            reason: args.sandbox_permissions,
          })
          if (outcome === 'allowed-once') mode = args.sandbox_permissions
          else throw new Error(`child escalation ${outcome}`)
        }
        childObservations.push({ name, mode, childApprovalAsked })
        return `ok:${mode}:${args.text ?? ''}`
      },
    }))
  }

  let runtimeBehavior: ((bindings: Record<string, (args: unknown) => Promise<unknown>>) => Promise<unknown>) | undefined
  root.provide('ptcRuntime' as never, {
    language: 'typescript',
    programFormat: 'function-body',
    sandboxMode: 'read-only',
    retainsState: true,
    resolve(request: Record<string, unknown>) {
      return { ...request, timeoutMs: 30_000 }
    },
    async run(spec: Record<string, unknown>) {
      specs.push(spec)
      const bindings = (spec.bindings as Array<{ functions: Record<string, (args: unknown) => Promise<unknown>> }>)[0]!.functions
      if (runtimeBehavior !== undefined) {
        await runtimeBehavior(bindings)
        return { value: 'done', logs: [] }
      }
      if (options.defaultRun !== undefined) {
        await options.defaultRun(bindings, spec)
        return { value: 'done', logs: [] }
      }
      for (const name of childNames) {
        await bindings[name]!({ text: name })
      }
      return { value: 'done', logs: ['ok'] }
    },
  } as never)

  applyCodemode(root.extend(), {})
  const codeRun = tools.get('code_run') as {
    execute(args: Record<string, unknown>, exec: unknown): Promise<{ value?: unknown; result?: unknown; logs?: readonly string[] }>
  }

  return {
    root: root as never,
    policy,
    approvals,
    childObservations,
    specs,
    approvalDecisions,
    async runCode(args, execOverrides = {}, behavior) {
      runtimeBehavior = behavior
      try {
        return await codeRun.execute(
          { code: 'return 1', description: 'scoped escalation test', ...args },
          {
            callId: `outer-${Math.random().toString(36).slice(2, 10)}`,
            rootCallId: 'root-1',
            signal: new AbortController().signal,
            agent: { session: { id: 'session-scoped-1', header: { cwd: '/workspace' } } },
            ...execOverrides,
          },
        ) as { output?: unknown; logs?: readonly string[] }
      } finally {
        runtimeBehavior = undefined
      }
    },
  }
}

async function disposeContext(root: MountedCodemode['root']): Promise<void> {
  await root.fiber?.dispose()
}

describe('Code Mode 单次提权覆盖嵌套调用树（0.4.0-alpha.1 接口探测）', () => {
  it('新接口：一次批准后整棵子调用经 parent.token 继承提权模式，结束后释放且不改会话模式', async () => {
    const m = await mountCodemode({
      initialMode: 'read-only',
      children: ['write_a', 'write_b', 'bash_c'],
    })
    try {
      const outerToken = Symbol('outer-token')
      const out = await m.runCode(
        { code: 'program', sandbox_permissions: 'workspace-write', justification: 'write artifacts' },
        { token: outerToken },
      )
      expect(out).toBeDefined()
      expect(m.approvals).toHaveLength(1)
      expect(m.approvals[0]).toMatchObject({ toolName: 'code_run', reason: 'escalate sandbox to workspace-write: write artifacts' })
      expect(m.childObservations).toEqual([
        { name: 'write_a', mode: 'workspace-write', childApprovalAsked: false },
        { name: 'write_b', mode: 'workspace-write', childApprovalAsked: false },
        { name: 'bash_c', mode: 'workspace-write', childApprovalAsked: false },
      ])
      expect(m.specs[0]?.['sandboxPolicy']).toMatchObject({ mode: 'workspace-write' })
      expect(m.policy.sessionMode).toBe('read-only')
      expect(m.policy.registrations).toEqual([{ token: outerToken, mode: 'workspace-write' }])
      expect(m.policy.disposals).toEqual([outerToken])
      expect(m.policy.overrides.size).toBe(0)
    } finally {
      await disposeContext(m.root)
    }
  })

  it('新接口：runtime.run 提前返回后仍在飞的子调用在 drain 完成前保持继承提权', async () => {
    const rules = createRules({})
    const token = Symbol('drain-token')
    const overrides = new Map<unknown, string>()
    let releaseChild!: () => void
    const childGate = new Promise<void>((resolve) => { releaseChild = resolve })
    let childStarted = false
    let childModeDuringDrain: string | undefined
    let runSettled = false
    const order: string[] = []

    const host = {
      catalog: () => [{ name: 'slow_write', description: 'slow write', parameters: {}, isConcurrencySafe: () => true }],
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      runtime: () => ({
        sandboxMode: 'read-only',
        resolve: (request: Record<string, unknown>) => request,
        async run(spec: Record<string, unknown>) {
          const fns = (spec.bindings as Array<{ functions: Record<string, (args: unknown) => Promise<unknown>> }>)[0]!.functions
          void fns['slow_write']!({}).catch(() => undefined)
          return { value: 'early', logs: [] }
        },
      }),
      runAuthority: async () => ({ sandboxPolicy: { mode: 'read-only' }, supportsExecutionModeScope: true }),
      escalateSandbox: async (input: { requestedMode: string }) => ({ mode: input.requestedMode }),
      registerExecutionMode: (execToken: unknown, mode: string) => {
        overrides.set(execToken, mode)
        return () => {
          order.push('dispose')
          overrides.delete(execToken)
        }
      },
      callTool: async () => {
        childStarted = true
        await childGate
        order.push('child-end')
        childModeDuringDrain = overrides.get(token)
        return { value: 'ok' }
      },
    }
    const def = createTransportDefinition(host as never, rules)
    const run = def.execute as (args: unknown, exec: unknown) => Promise<unknown>
    const pending = run(
      { code: 'tools.slow_write({})', description: 'd', sandbox_permissions: 'danger-full-access', justification: 'tree' },
      { callId: 'c-drain', token, signal: new AbortController().signal, agent: {} },
    ).then((value) => {
      runSettled = true
      return value
    })

    for (let i = 0; i < 50 && !childStarted; i += 1) await Promise.resolve()
    expect(childStarted).toBe(true)
    // Program already returned; drain is blocked on the child and must still hold the override.
    expect(runSettled).toBe(false)
    expect(overrides.get(token)).toBe('danger-full-access')

    releaseChild()
    await pending
    expect(childModeDuringDrain).toBe('danger-full-access')
    expect(order).toEqual(['child-end', 'dispose'])
    expect(overrides.size).toBe(0)
    expect(runSettled).toBe(true)
  })

  it('新接口：嵌套程序继承父令牌授权且不重复弹审批，按自身令牌再传递给下一层', async () => {
    const m = await mountCodemode({ initialMode: 'read-only', children: ['write_inner'] })
    try {
      const parentToken = Symbol('parent-program-token')
      m.policy.overrides.set(parentToken, 'workspace-write')
      const innerToken = Symbol('inner-program-token')

      await m.runCode(
        { code: 'nested program' },
        { token: innerToken, parent: { token: parentToken, host: undefined } },
        async (bindings) => {
          const childResult = await bindings['write_inner']!({ text: 'inner-child' })
          expect(childResult).toContain('workspace-write')
          return { value: childResult }
        },
      )

      // Inner run had no parent override for its own token before run; its child received inner token via pipeline.
      expect(m.approvals).toHaveLength(0)
      expect(m.childObservations).toEqual([{ name: 'write_inner', mode: 'workspace-write', childApprovalAsked: false }])
      expect(m.specs[0]?.['sandboxPolicy']).toMatchObject({ mode: 'workspace-write' })
      expect(m.policy.registrations).toEqual([{ token: innerToken, mode: 'workspace-write' }])
      expect(m.policy.disposals).toEqual([innerToken])
      // Parent grant survives inner cleanup; inner token is gone.
      expect(m.policy.overrides.get(parentToken)).toBe('workspace-write')
      expect(m.policy.overrides.has(innerToken)).toBe(false)
    } finally {
      await disposeContext(m.root)
    }
  })

  it('新接口：嵌套程序请求比继承更宽的档位需重新审批，且只在自身子树生效', async () => {
    const m = await mountCodemode({ initialMode: 'read-only', children: ['write_inner'] })
    try {
      const parentToken = Symbol('parent-tok')
      m.policy.overrides.set(parentToken, 'workspace-write')
      const innerToken = Symbol('inner-tok')

      await m.runCode(
        { code: 'nested wider', sandbox_permissions: 'danger-full-access', justification: 'full access needed inside' },
        { token: innerToken, parent: { token: parentToken } },
      )

      expect(m.approvals).toHaveLength(1)
      expect(m.childObservations[0]).toMatchObject({ name: 'write_inner', mode: 'danger-full-access' })
      expect(m.policy.overrides.get(parentToken)).toBe('workspace-write')
      expect(m.policy.overrides.has(innerToken)).toBe(false)

      // Repeating the inherited mode does not ask approval again, yet still scopes the override to inner's token.
      m.approvals.length = 0
      await m.runCode(
        { code: 'nested same', sandbox_permissions: 'workspace-write', justification: 'already covered' },
        { token: innerToken, parent: { token: parentToken } },
      )
      expect(m.approvals).toHaveLength(0)
      expect(m.childObservations.at(-1)).toMatchObject({ mode: 'workspace-write' })
    } finally {
      await disposeContext(m.root)
    }
  })

  it('权限边界：更窄目标不缩窄也不弹审批，未偏离会话模式时不登记执行令牌覆盖', async () => {
    const m = await mountCodemode({ initialMode: 'danger-full-access', children: ['write_safe'] })
    try {
      const token = Symbol('narrowing-token')
      await m.runCode(
        { code: 'narrow request', sandbox_permissions: 'workspace-write', justification: 'narrower than session' },
        { token },
      )
      expect(m.approvals).toHaveLength(0)
      expect(m.specs[0]?.['sandboxPolicy']).toMatchObject({ mode: 'danger-full-access' })
      expect(m.policy.registrations).toEqual([])
      expect(m.policy.overrides.size).toBe(0)
      expect(m.childObservations[0]?.mode).toBe('danger-full-access')
    } finally {
      await disposeContext(m.root)
    }
  })

  it('异常与拒绝清理：审批拒绝不登记覆盖；运行抛错与释放器异常都在 finally 清理且不影响后续调用', async () => {
    const m = await mountCodemode({ initialMode: 'read-only', children: ['write_x'] })
    try {
      m.approvalDecisions.push('rejected')
      await expect(m.runCode(
        { code: 'denied', sandbox_permissions: 'workspace-write', justification: 'denied once' },
        { token: Symbol('rejected-token') },
      )).rejects.toSatisfy((err: unknown) => err instanceof SandboxEscalationError && err.code === 'SANDBOX_ESCALATION_REJECTED')
      expect(m.policy.registrations).toEqual([])
      expect(m.specs).toHaveLength(0)

      const failToken = Symbol('failing-token')
      await expect(m.runCode(
        { code: 'throws', sandbox_permissions: 'workspace-write', justification: 'will throw' },
        { token: failToken },
        async () => { throw new Error('program blew up') },
      )).rejects.toThrow()
      expect(m.policy.overrides.size).toBe(0)
      expect(m.policy.disposals).toContain(failToken)

      // A later ordinary call on the same session runs at the session standing mode, not the old grant.
      await m.runCode({ code: 'after failure' }, { token: Symbol('clean-token') })
      expect(m.childObservations.at(-1)?.mode).toBe('read-only')
      expect(m.policy.overrides.size).toBe(0)
    } finally {
      await disposeContext(m.root)
    }
  })

  it('旧接口：sandboxPolicy 无 registerExecutionMode 时保持逐子调用审批，resolve 不收到 parent 覆盖请求', async () => {
    const m = await mountCodemode({
      initialMode: 'read-only',
      withScopedModes: false,
      children: ['legacy_write'],
    })
    try {
      // Children explicitly ask for workspace-write inside their own args: on legacy policy
      // they resolve session standing mode and must run their own approval flow.
      await m.runCode(
        { code: 'legacy run', sandbox_permissions: 'workspace-write', justification: 'outer legacy grant' },
        { token: Symbol('legacy-outer') },
        async (bindings) => {
          await bindings['legacy_write']!({
            text: 'child',
            sandbox_permissions: 'workspace-write',
            justification: 'child asks on its own',
          })
          return { value: 'done' }
        },
      )
      expect(m.specs[0]?.['sandboxPolicy']).toMatchObject({ mode: 'workspace-write' })
      expect(m.policy.registrations).toEqual([])
      expect(m.policy.overrides.size).toBe(0)
      // Pipeline still forwards parent.token for correlation, but with no override registered
      // and legacy resolve ignoring parent, the child baseline stayed read-only and asked itself.
      expect(m.policy.resolveRequests.some(req => req.session !== undefined && req.parent === undefined)).toBe(true)
      expect(m.childObservations).toEqual([
        { name: 'legacy_write', mode: 'workspace-write', childApprovalAsked: true },
      ])
      // One approval for code_run itself, one separate child approval.
      expect(m.approvals).toHaveLength(2)
      expect(m.approvals[1]).toMatchObject({ toolName: 'legacy_write' })
      expect(m.policy.sessionMode).toBe('read-only')
    } finally {
      await disposeContext(m.root)
    }
  })

  it('传输层直测：释放器抛错不会掩盖结果或泄漏其他清理步骤', async () => {
    const rules = createRules({})
    const token = Symbol('transport-token')
    let disposedCalled = false

    const host = {
      catalog: () => [],
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      runtime: () => ({
        sandboxMode: 'read-only',
        resolve: (request: Record<string, unknown>) => request,
        async run() { return { value: 'clean-value', logs: [] } },
      }),
      runAuthority: async () => ({ sandboxPolicy: { mode: 'read-only' }, supportsExecutionModeScope: true }),
      escalateSandbox: async (input: { requestedMode: string }) => ({ mode: input.requestedMode }),
      registerExecutionMode: () => () => {
        disposedCalled = true
        throw new Error('disposer failed')
      },
      callTool: async () => ({ value: 'unused' }),
    }
    const def = createTransportDefinition(host as never, rules)
    const run = def.execute as (args: unknown, exec: unknown) => Promise<{ result?: unknown }>
    const out = await run(
      { code: 'return 1', description: 'd', sandbox_permissions: 'workspace-write', justification: 'tree' },
      { callId: 'c1', token, signal: new AbortController().signal, agent: {} },
    )
    expect(disposedCalled).toBe(true)
    expect(out.result).toBe('clean-value')
  })
})

describe('Code Mode 提权引导文案与接口能力一致', () => {
  it('新接口说明嵌套子调用一并获权；旧接口逐字保留子调用各自审批的旧说明', () => {
    const rules = createRules({})
    const base = {
      catalog: () => [],
      stateOwner: () => ({}),
      releaseOwner: async () => undefined,
      runtime: () => ({ sandboxMode: 'read-only', async run() { return { logs: [] } } }),
      async callTool() { return { value: null } },
    }
    const modern = createTransportDefinition({
      ...base,
      registerExecutionMode: () => () => undefined,
      supportsExecutionModeScope: () => true,
    } as never, rules)
    const legacy = createTransportDefinition({
      ...base,
      supportsExecutionModeScope: () => false,
    } as never, rules)
    const noHostFlag = createTransportDefinition(base as never, rules)

    expect(modern.description).toContain('approves this complete program and its nested tool calls for one execution only')
    expect(modern.description).not.toContain('Nested tools retain their own policies')
    expect(legacy.description).toContain('approves this complete program for one execution only. Nested tools retain their own policies and approvals.')
    expect(noHostFlag.description).toBe(legacy.description)
  })
})
