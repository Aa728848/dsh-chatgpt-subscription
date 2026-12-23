// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { apply as applyCodemode } from '../../src/entries/codemode.ts'
import { createDiscoveryDefinitions } from '../../src/host/runtime/codemode/discovery.ts'
import { createRules } from '../../src/host/runtime/codemode/rules.ts'
import {
  createTransportDefinition,
  currentCatalogSnapshot,
  omitSandboxParameters,
  type CatalogEntry,
} from '../../src/host/runtime/codemode/transport.ts'
import { withToolEnvironment } from '../../src/host/common/tool-environment-compat.ts'
import { mountTestSessionData } from './_helpers/create-test-session.ts'

function canonicalFields(subject: 'command' | 'operation' | 'program') {
  if (subject === 'program') {
    return {
      sandbox_permissions: {
        type: 'string' as const,
        enum: ['workspace-write', 'danger-full-access'],
        description: 'Wider sandbox mode for this complete program execution; requires justification and approval.',
      },
      justification: {
        type: 'string' as const,
        description: 'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user’s current request.',
      },
    }
  }
  const noun = subject === 'command' ? 'command' : 'file operation'
  return {
    sandbox_permissions: {
      type: 'string' as const,
      enum: ['workspace-write', 'danger-full-access'],
      description: `The narrowest wider sandbox mode for a one-shot retry of the exact ${subject} the sandbox just denied; the retry asks the user for approval.`,
    },
    justification: {
      type: 'string' as const,
      description: `Required with sandbox_permissions: one sentence for the user explaining why this exact ${noun} needs the wider access. Use the language of the user’s current request.`,
    },
  }
}

describe('omitSandboxParameters 规范结构匹配', () => {
  it('command/operation/program 三个规范族都省略两字段并从 required 移除，不改写原对象', () => {
    for (const kind of ['command', 'operation', 'program'] as const) {
      const fields = canonicalFields(kind)
      const params = {
        type: 'object',
        properties: { path: { type: 'string' }, ...fields },
        required: ['path', 'sandbox_permissions', 'justification'],
      }
      const out = omitSandboxParameters(params) as Record<string, unknown>
      const props = out['properties'] as Record<string, unknown>
      expect(props).toEqual({ path: { type: 'string' } })
      expect(out['required']).toEqual(['path'])
      expect((params.properties as Record<string, unknown>)['sandbox_permissions']).toBeDefined()
      // Removing the only required field drops `required` entirely (upstream parity).
      const onlyPair = omitSandboxParameters({ type: 'object', properties: fields, required: ['sandbox_permissions', 'justification'] }) as Record<string, unknown>
      expect('required' in onlyPair).toBe(false)
    }
  })

  it('同名但非规范的业务参数绝不误删，非 object schema 原引用返回', () => {
    const canon = canonicalFields('command')
    const businessEnum = {
      type: 'object',
      properties: {
        sandbox_permissions: { ...canon.sandbox_permissions, enum: ['fast', 'safe'] },
        justification: { ...canon.justification },
      },
    }
    const businessDesc = {
      type: 'object',
      properties: {
        ...canon,
        justification: { ...canon.justification, description: 'Business review note' },
      },
    }
    const extraKey = {
      type: 'object',
      properties: {
        ...canon,
        sandbox_permissions: { ...canon.sandbox_permissions, required: true },
      },
    }
    const onlyOne = { type: 'object', properties: { sandbox_permissions: canon.sandbox_permissions } }
    const nonObject = { type: 'string', properties: { ...canon } }
    for (const input of [businessEnum, businessDesc, extraKey, onlyOne, nonObject, null, 'str']) {
      expect(omitSandboxParameters(input)).toBe(input)
    }
  })
})

interface RealMountOptions {
  sessionMode?: string
  withScopedModes?: boolean
  runtimeSandboxMode?: string | undefined
  omitRuntimeSandboxMode?: boolean
  withApproval?: boolean
  withExecHosts?: boolean
}

interface RealMount {
  root: { fiber?: { dispose(): Promise<void> } }
  codeRun: { execute(args: Record<string, unknown>, exec: unknown): Promise<unknown>; description: string; output: { render(args: unknown, value: unknown): Array<{ text: string }> }; projectContent(exec: unknown, result: unknown): unknown }
  innerEntries: readonly CatalogEntry[][]
  approvals: Array<Record<string, unknown>>
  approvalDecisions: Array<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
  registrations: Array<{ token: unknown; mode: string }>
  overrides: Map<unknown, string>
  childSeen: Array<{ name: string; mode: string; hostId: string | undefined }>
  specs: Array<Record<string, unknown>>
  innerCatalogSnapshots: Array<Record<string, { properties?: Record<string, unknown> } | undefined>>
  execHostsCalls: { handle: number; get: number; capabilities: number }
  setRuntimeResult(value: Record<string, unknown> | undefined): void
}

async function mountReal(options: RealMountOptions = {}): Promise<RealMount> {
  const { Context } = await import('@deepseek-ai/cordis')
  const SystemPromptMod = await import('@deepseek-ai/dsh-system-prompt')
  const SystemPrompt = SystemPromptMod.default ?? SystemPromptMod.SystemPrompt
  const toolsMod = await import('@deepseek-ai/dsh-tools')
  const ToolRuntime = toolsMod.default ?? toolsMod.ToolRuntime
  const defineTool = toolsMod.defineTool

  const root = new Context()
  await mountTestSessionData(root)
  try {
    const sessionProjectionPkg = '@deepseek-ai/dsh-session-projection'
    const projections = (await import(sessionProjectionPkg)) as { default?: unknown; SessionProjections?: unknown }
    const SessionProjections = projections.default ?? projections.SessionProjections ?? projections
    if (SessionProjections) await (root.plugin as unknown as (plugin: unknown) => Promise<unknown>)(SessionProjections)
  } catch {
  }
  const plugin = root.plugin as unknown as (plugin: unknown) => Promise<unknown>
  await plugin(SystemPrompt)
  await plugin(ToolRuntime)

  const sessionMode = options.sessionMode ?? 'read-only'
  const overrides = new Map<unknown, string>()
  const registrations: Array<{ token: unknown; mode: string }> = []
  const sandboxService: {
    resolve: (request?: { session?: unknown; parent?: unknown }) => Record<string, unknown>
    registerExecutionMode?: (token: unknown, mode: string) => () => void
  } = {
    resolve(request = {}) {
      const parentMode = request.parent === undefined ? undefined : overrides.get(request.parent)
      return {
        mode: parentMode ?? sessionMode,
        workspaceRoot: '/local/work',
        ...(request.session !== undefined ? { sessionId: (request.session as { id?: string }).id } : {}),
      }
    },
  }
  if (options.withScopedModes !== false) {
    sandboxService.registerExecutionMode = (token, mode) => {
      registrations.push({ token, mode })
      overrides.set(token, mode)
      return () => { if (overrides.get(token) === mode) overrides.delete(token) }
    }
  }

  const approvals: Array<Record<string, unknown>> = []
  const approvalDecisions: Array<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> = []
  const execHostsCalls = { handle: 0, get: 0, capabilities: 0 }
  root.provide('sandboxPolicy' as never, sandboxService as never)
  if (options.withApproval !== false) {
    root.provide('approval' as never, {
      async request(req: Record<string, unknown>) {
        approvals.push(req)
        return approvalDecisions.length > 0 ? approvalDecisions.shift()! : 'allowed-once'
      },
    } as never)
  }
  if (options.withExecHosts !== false) {
    const handleObj = { token: 'h1' }
    root.provide('execHosts' as never, {
      handle(id: unknown) {
        execHostsCalls.handle += 1
        expect(id).toBe('ssh-box')
        return handleObj
      },
      get(handle: unknown) {
        execHostsCalls.get += 1
        expect(handle).toBe(handleObj)
        return { displayName: 'SSH Build Box' }
      },
      async capabilities(handle: unknown, opts: { signal?: AbortSignal }) {
        execHostsCalls.capabilities += 1
        expect(handle).toBe(handleObj)
        expect(opts.signal).toBeDefined()
        return { cwd: '/srv/from-capabilities' }
      },
    } as never)
  }
  root.provide('workingDirectory' as never, { async ensure() { return '/local/work' } } as never)

  const tools = root.get('tools') as { register(def: unknown): () => void; get(name: string): unknown }
  const childSeen: Array<{ name: string; mode: string; hostId: string | undefined }> = []
  const canon = canonicalFields('command')
  tools.register(withToolEnvironment(defineTool({
    name: 'confined_remote_write',
    description: 'Confined write with canonical escalation fields',
    host: 'bound',
    parameters: {
      text: { type: 'string' },
      sandbox_permissions: canon.sandbox_permissions,
      justification: canon.justification,
    },
    output: { schema: { type: 'string' }, render: (_a: unknown, v: unknown) => [{ type: 'text' as const, text: String(v) }] },
    async execute(args: { text?: string }, exec: { parent?: { token?: unknown }; host?: { id?: string } }) {
      const resolved = sandboxService.resolve({
        ...(exec.parent?.token !== undefined ? { parent: exec.parent.token } : {}),
      }) as { mode: string }
      childSeen.push({ name: 'confined_remote_write', mode: resolved.mode, hostId: exec.host?.id })
      return `ok:${resolved.mode}`
    },
  }), 'bound'))
  tools.register(defineTool({
    name: 'biz_param_tool',
    description: 'Tool with same-name business parameters',
    parameters: {
      sandbox_permissions: { type: 'string', enum: ['fast', 'safe'], description: 'Business speed tier' },
      justification: { type: 'string', description: 'Business reason' },
    },
    output: { schema: { type: 'string' }, render: (_a: unknown, v: unknown) => [{ type: 'text' as const, text: String(v) }] },
    async execute() { return 'biz-ok' },
  }))

  const specs: Array<Record<string, unknown>> = []
  const innerCatalogSnapshots: RealMount['innerCatalogSnapshots'] = []
  const innerEntries: CatalogEntry[][] = []
  let runtimeResult: Record<string, unknown> | undefined
  const runtime: Record<string, unknown> = {
    language: 'typescript',
    programFormat: 'function-body',
    retainsState: true,
    resolve(request: Record<string, unknown>) { return { ...request, timeoutMs: 30_000 } },
    async run(spec: Record<string, unknown>) {
      specs.push(spec)
      innerEntries.push([...(currentCatalogSnapshot() ?? [])])
      innerCatalogSnapshots.push({
        confined: currentCatalogSnapshot()?.find(e => e.name === 'confined_remote_write')?.parameters as Record<string, unknown>,
        biz: currentCatalogSnapshot()?.find(e => e.name === 'biz_param_tool')?.parameters as Record<string, unknown>,
      })
      if (runtimeResult !== undefined) return runtimeResult
      const fns = (spec.bindings as Array<{ functions: Record<string, (args: unknown) => Promise<unknown>> }>)[0]!.functions
      await fns['confined_remote_write']!({ text: 'a' })
      await fns['confined_remote_write']!({ text: 'b' })
      return { value: 'done', logs: [] }
    },
  }
  if (!options.omitRuntimeSandboxMode) runtime['sandboxMode'] = options.runtimeSandboxMode === undefined ? 'read-only' : options.runtimeSandboxMode
  root.provide('ptcRuntime' as never, runtime as never)

  applyCodemode(root.extend(), {})
  const codeRun = tools.get('code_run') as RealMount['codeRun']
  return {
    root: root as never,
    codeRun,
    innerEntries,
    approvals,
    approvalDecisions,
    registrations,
    overrides,
    childSeen,
    specs,
    innerCatalogSnapshots,
    execHostsCalls,
    setRuntimeResult(value: Record<string, unknown> | undefined) { runtimeResult = value },
  }
}

async function disposeMount(m: RealMount): Promise<void> {
  await m.root.fiber?.dispose()
}

const session = { id: 'session-review', header: { cwd: '/local/work' } }

describe('内层 schema 省略与 nestedInheritance 分发条件（回归审查 1）', () => {
  it('受限 runtime + 覆盖接口 + 真实管线 parent.token 分发：规范内层字段省略、同名业务字段保留、新引导文案', async () => {
    const m = await mountReal({ sessionMode: 'read-only' })
    try {
      // Warm one run so rootPipelineModule and snapshot are observed inside a real program run.
      await m.codeRun.execute(
        { code: 'await tools.confined_remote_write({})' },
        { callId: 'c1', token: Symbol('tok-1'), signal: new AbortController().signal, agent: { session } },
      )
      const snap = m.innerCatalogSnapshots[0]!
      const confinedProps = (snap.confined as { properties: Record<string, unknown> }).properties
      expect(confinedProps).not.toHaveProperty('sandbox_permissions')
      expect(confinedProps).not.toHaveProperty('justification')
      expect(confinedProps).toHaveProperty('text')
      const bizProps = (snap.biz as { properties: Record<string, unknown> }).properties
      expect(bizProps).toHaveProperty('sandbox_permissions')
      expect(bizProps).toHaveProperty('justification')

      const discoveryDefs = createDiscoveryDefinitions(createRules({}), () => m.innerEntries[0]!, () => []) as Array<{
        name: string
        execute(args: unknown): Promise<unknown>
        output: { render(args: unknown, value: unknown): Array<{ text: string }> }
      }>
      const describeDef = discoveryDefs.find(d => d.name === 'code_tools_describe')!
      const described = await describeDef.execute({ name: 'confined_remote_write' })
      expect((described as { parameters: { properties: Record<string, unknown> } }).parameters.properties).not.toHaveProperty('sandbox_permissions')
      expect(describeDef.output.render({}, described)[0]!.text).not.toContain('sandbox_permissions')
      const bizDescribed = await describeDef.execute({ name: 'biz_param_tool' })
      expect((bizDescribed as { parameters: { properties: Record<string, unknown> } }).parameters.properties).toHaveProperty('sandbox_permissions')
      expect(describeDef.output.render({}, bizDescribed)[0]!.text).toContain('sandbox_permissions')
      expect(m.codeRun.description).toContain('approves this complete program and its nested tool calls for one execution only')
      expect(m.codeRun.description).not.toContain('Nested tools retain their own policies')
    } finally {
      await disposeMount(m)
    }
  })

  it('旧接口（无 registerExecutionMode）与非受限 runtime：内层保留规范字段且引导文案保持旧版', async () => {
    const legacy = await mountReal({ withScopedModes: false })
    try {
      await legacy.codeRun.execute(
        { code: 'noop' },
        { callId: 'c-old', token: Symbol('tok-old'), signal: new AbortController().signal, agent: { session } },
      )
      expect((legacy.innerCatalogSnapshots[0]!.confined as { properties: Record<string, unknown> }).properties)
        .toHaveProperty('sandbox_permissions')
      expect(legacy.codeRun.description).toContain('Nested tools retain their own policies and approvals.')
    } finally {
      await disposeMount(legacy)
    }

    const unconfined = await mountReal({ omitRuntimeSandboxMode: true })
    try {
      await unconfined.codeRun.execute(
        { code: 'noop' },
        { callId: 'c-unconf', token: Symbol('tok-unconf'), signal: new AbortController().signal, agent: { session } },
      )
      expect((unconfined.innerCatalogSnapshots[0]!.confined as { properties: Record<string, unknown> }).properties)
        .toHaveProperty('sandbox_permissions')
      expect(unconfined.codeRun.description).not.toContain('approves this complete program and its nested tool calls')
    } finally {
      await disposeMount(unconfined)
    }
  })

  it('pipeline/rootRegistry 缺失回退 tools.execute：即使 sandboxPolicy 有覆盖接口也用旧文案、保留字段、不登记覆盖、不传 parent', async () => {
    const canon = canonicalFields('command')
    const writeDef = {
      name: 'fallback_write',
      description: 'write',
      parameters: { type: 'object', properties: { text: { type: 'string' }, ...canon } },
    }
    const registered: Array<{ name: string; description: string; execute(args: unknown, exec: unknown): Promise<unknown> }> = []
    const executeInputs: Array<Record<string, unknown>> = []
    const registrations: unknown[] = []
    const resolveRequests: Array<Record<string, unknown>> = []
    let innerCatalogProps: Record<string, unknown> | undefined
    const policyService = {
      resolve(req: Record<string, unknown> = {}) {
        resolveRequests.push(req)
        return { mode: 'read-only', workspaceRoot: '/w' }
      },
      registerExecutionMode(token: unknown, mode: string) {
        registrations.push({ token, mode })
        return () => undefined
      },
    }
    const runtime = {
      language: 'typescript',
      programFormat: 'function-body',
      sandboxMode: 'read-only',
      resolve: (req: Record<string, unknown>) => req,
      async run(spec: Record<string, unknown>) {
        innerCatalogProps = (currentCatalogSnapshot()?.[0]?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
        const fns = (spec.bindings as Array<{ functions: Record<string, (args: unknown) => Promise<unknown>> }>)[0]!.functions
        await fns['fallback_write']!({ text: 'hi' })
        return { value: 'ran', logs: [] }
      },
    }
    const ctx = {
      tools: {
        register(def: { name: string }) { registered.push(def as never); return () => undefined },
        get: () => undefined,
        definitions: () => [writeDef],
        execute: async (input: Record<string, unknown>) => {
          executeInputs.push(input)
          const call = (input['calls'] as Array<{ id: string }>)[0]!
          return { results: [{ callId: call.id, result: { isError: false, value: 'child-ok', content: [{ type: 'text', text: 'child-ok' }] } }] }
        },
      },
      systemPrompt: { section: () => () => undefined },
      get: (name: string) => {
        if (name === 'sandboxPolicy') return policyService
        if (name === 'ptcRuntime') return runtime
        if (name === 'approval') return { request: async () => 'allowed-once' }
        return undefined
      },
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
      on: () => () => undefined,
      effect: () => undefined,
    }
    applyCodemode(ctx, {})
    const codeRun = registered.find(d => d.name === 'code_run')!
    expect(codeRun.description).toContain('Nested tools retain their own policies and approvals.')
    expect(codeRun.description).not.toContain('approves this complete program and its nested tool calls')

    const token = Symbol('fallback-token')
    const out = await codeRun.execute(
      { code: 'return await tools.fallback_write({ text: "hi" })', description: 'fallback run', sandbox_permissions: 'workspace-write', justification: 'outer only' },
      { callId: 'fb-1', token, signal: new AbortController().signal, agent: { session } },
    )
    expect(out).toMatchObject({ result: 'ran' })
    // Inner schema kept canonical fields, child ran through bare tools.execute with NO parent, no override registered.
    expect(innerCatalogProps).toHaveProperty('sandbox_permissions')
    expect(innerCatalogProps).toHaveProperty('justification')
    expect(executeInputs).toHaveLength(1)
    expect('parent' in executeInputs[0]!).toBe(false)
    expect(registrations).toEqual([])
    expect(resolveRequests.every(r => r.parent === undefined)).toBe(true)
  })
})

describe('远程 exec.host 分支隔离、审批命名与拒绝引导（回归审查 2）', () => {
  const remoteTarget = { id: 'ssh-box', cwd: '/srv/remote' }

  it('声明同时带 environment: bound 与 host: bound；远程提权只覆盖远程子工具、本地 runtime 保持 standingPolicy 与 stateOwner', async () => {
    const rules = createRules({})
    const pure = createTransportDefinition({ runtime: () => undefined, catalog: () => [], stateOwner: () => ({}), releaseOwner: async () => undefined, callTool: async () => ({}) } as never, rules)
    expect((pure as { environment?: string }).environment).toBe('bound')
    expect((pure as { host?: string }).host).toBe('bound')

    const m = await mountReal({ sessionMode: 'read-only' })
    try {
      expect((m.codeRun as { environment?: string }).environment).toBe('bound')
      expect((m.codeRun as { host?: string }).host).toBe('bound')
      const outerToken = Symbol('outer-remote-tok')
      await m.codeRun.execute(
        { code: 'run', description: 'remote build', sandbox_permissions: 'workspace-write', justification: 'write remote artifacts' },
        { callId: 'remote-1', rootCallId: 'remote-1', token: outerToken, host: remoteTarget, signal: new AbortController().signal, agent: { session } },
      )
      expect(m.approvals).toHaveLength(1)
      const approval = m.approvals[0]!
      expect(approval['reason']).toBe('escalate sandbox to workspace-write on SSH Build Box in /srv/remote: write remote artifacts')
      const dr = approval['displayReason'] as Record<string, string>
      expect(dr['en']).toBe('Allow this operation on SSH Build Box in /srv/remote with workspace-write permissions: write remote artifacts')
      expect(dr['zh']).toBe('允许本次操作在 SSH Build Box 的 /srv/remote 中使用 workspace-write 权限：write remote artifacts')
      expect(dr['ru']).toBe('Разрешить эту операцию на SSH Build Box в /srv/remote с правами workspace-write: write remote artifacts')
      expect(Object.keys(dr).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
      // target.cwd present -> capabilities never needed for directory lookup.
      expect(m.execHostsCalls.capabilities).toBe(0)
      expect(m.execHostsCalls.handle).toBe(1)

      // Local runtime keeps session standing policy and stateOwner; remote child tools inherited the grant on exec.host.
      expect(m.specs[0]?.['sandboxPolicy']).toMatchObject({ mode: 'read-only' })
      expect(m.specs[0]?.['stateOwner']).toBeDefined()
      expect(m.childSeen).toEqual([
        { name: 'confined_remote_write', mode: 'workspace-write', hostId: 'ssh-box' },
        { name: 'confined_remote_write', mode: 'workspace-write', hostId: 'ssh-box' },
      ])
      expect(m.overrides.size).toBe(0)
      expect(m.registrations).toEqual([{ token: outerToken, mode: 'workspace-write' }])
      expect(m.codeRun.description).toContain('approves this complete program and its nested tool calls')
    } finally {
      await disposeMount(m)
    }
  })

  it('远程 target.cwd 缺省时才调用 execHosts.capabilities 取目录填入 reason 与 displayReason', async () => {
    const m = await mountReal({ sessionMode: 'read-only' })
    try {
      await m.codeRun.execute(
        { code: 'run', description: 'remote no cwd', sandbox_permissions: 'workspace-write', justification: 'need dir' },
        { callId: 'remote-cwd', token: Symbol('tok-cwd'), host: { id: 'ssh-box' }, signal: new AbortController().signal, agent: { session } },
      )
      expect(m.execHostsCalls.capabilities).toBe(1)
      expect(m.approvals[0]?.['reason']).toBe('escalate sandbox to workspace-write on SSH Build Box in /srv/from-capabilities: need dir')
      expect((m.approvals[0]?.['displayReason'] as Record<string, string>)['en'])
        .toBe('Allow this operation on SSH Build Box in /srv/from-capabilities with workspace-write permissions: need dir')
    } finally {
      await disposeMount(m)
    }
  })

  it('只在确需审批时读取远程主机信息：相等/更窄不读；无 approval 或无 agent 时不读且抛 UNAVAILABLE', async () => {
    // Equal / narrower effective mode on session standing danger-full-access -> no approval, no execHosts lookup.
    const narrow = await mountReal({ sessionMode: 'danger-full-access' })
    try {
      await narrow.codeRun.execute(
        { code: 'run', description: 'narrow', sandbox_permissions: 'workspace-write', justification: 'narrower than session' },
        { callId: 'r-narrow', token: Symbol('t'), host: remoteTarget, signal: new AbortController().signal, agent: { session } },
      )
      expect(narrow.approvals).toHaveLength(0)
      expect(narrow.execHostsCalls).toEqual({ handle: 0, get: 0, capabilities: 0 })
    } finally {
      await disposeMount(narrow)
    }

    // Strictly wider but no approval service -> UNAVAILABLE before touching execHosts.
    const noApproval = await mountReal({ sessionMode: 'read-only', withApproval: false })
    try {
      await expect(noApproval.codeRun.execute(
        { code: 'run', description: 'no approval', sandbox_permissions: 'workspace-write', justification: 'wider' },
        { callId: 'r-noapp', token: Symbol('t'), host: remoteTarget, signal: new AbortController().signal, agent: { session } },
      )).rejects.toMatchObject({ code: 'SANDBOX_ESCALATION_UNAVAILABLE' })
      expect(noApproval.execHostsCalls).toEqual({ handle: 0, get: 0, capabilities: 0 })
    } finally {
      await disposeMount(noApproval)
    }

    // Strictly wider with approval service but agent-less call -> UNAVAILABLE before touching execHosts.
    const noAgent = await mountReal({ sessionMode: 'read-only' })
    try {
      await expect(noAgent.codeRun.execute(
        { code: 'run', description: 'no agent', sandbox_permissions: 'workspace-write', justification: 'wider' },
        { callId: 'r-noag', token: Symbol('t'), host: remoteTarget, signal: new AbortController().signal },
      )).rejects.toMatchObject({ code: 'SANDBOX_ESCALATION_UNAVAILABLE' })
      expect(noAgent.approvals).toHaveLength(0)
      expect(noAgent.execHostsCalls).toEqual({ handle: 0, get: 0, capabilities: 0 })
    } finally {
      await disposeMount(noAgent)
    }
  })

  it('确需审批但 execHosts 服务缺失时按上游抛 HOST_UNAVAILABLE，不发起 approval、不运行 runtime', async () => {
    const m = await mountReal({ sessionMode: 'read-only', withExecHosts: false })
    try {
      await expect(m.codeRun.execute(
        { code: 'run', description: 'missing execHosts', sandbox_permissions: 'workspace-write', justification: 'remote write' },
        { callId: 'r-nohosts', token: Symbol('t'), host: remoteTarget, signal: new AbortController().signal, agent: { session } },
      )).rejects.toSatisfy((err: unknown) => {
        const e = err as { code?: string; name?: string; host?: unknown; message?: string }
        return e?.code === 'HOST_UNAVAILABLE'
          && e.name === 'HostUnavailableError'
          && e.host === 'ssh-box'
          && e.message === 'host "ssh-box" is unavailable: no execution host registry is loaded'
      })
      expect(m.approvals).toHaveLength(0)
      expect(m.specs).toHaveLength(0)
      expect(m.registrations).toEqual([])
    } finally {
      await disposeMount(m)
    }
  })

  it('远程本地沙箱拒绝使用 remoteDenialGuidance（错误/render/projectContent 三出口不引导重跑 code_run），本地拒绝仍用本地引导', async () => {
    const m = await mountReal({ sessionMode: 'read-only' })
    const remoteMarker = 'Remote-host escalation approves only bound tools on that host; this program stays in its local standing sandbox mode, so re-escalating run_code will not widen local access.'
    try {
      // 1. Error branch (runtime error + sandbox.denied).
      m.setRuntimeResult({
        logs: ['partial'],
        error: { kind: 'sandbox', message: 'local EPERM denied' },
        sandbox: { mode: 'read-only', denied: true },
      })
      const remoteErrExec = { callId: 'rd-err', token: Symbol('tr'), host: remoteTarget, signal: new AbortController().signal, agent: { session } }
      await expect(m.codeRun.execute({ code: 'x', description: 'remote deny' }, remoteErrExec)).rejects.toSatisfy((err: unknown) => {
        const msg = (err as Error).message
        return msg.includes(remoteMarker) && !msg.includes('approves this complete program')
      })
      await expect(m.codeRun.execute(
        { code: 'x', description: 'local deny' },
        { callId: 'ld-err', token: Symbol('tl'), signal: new AbortController().signal, agent: { session } },
      )).rejects.toSatisfy((err: unknown) => {
        const msg = (err as Error).message
        return msg.includes('A sandbox escalation approves this complete program') && !msg.includes('Remote-host escalation')
      })

      // 2. Success-with-sandbox-denied result -> render() and projectContent() paths.
      const imgRef = { kind: 'image-attachment' as const, attachmentId: 'sha256:img1', mediaType: 'image/png', width: 10, height: 10, bytes: 100 }
      m.setRuntimeResult({
        output: [{ type: 'text', text: 'partial' }, { type: 'image', attachment: imgRef }],
        logs: ['partial'],
        sandbox: { mode: 'read-only', denied: true },
      })
      const remoteExecObj = { callId: 'rd-render', token: Symbol('tr2'), host: remoteTarget, signal: new AbortController().signal, agent: { session } }
      const out = await m.codeRun.execute({ code: 'x', description: 'remote denied out' }, remoteExecObj) as Record<string, unknown>
      const renderedText = m.codeRun.output.render({}, out).map(b => b.text).join('\n')
      expect(renderedText).toContain(remoteMarker)
      expect(renderedText).not.toContain('approves this complete program')

      const projected = m.codeRun.projectContent(remoteExecObj, { isError: false, value: out, content: [{ type: 'text', text: 'partial' }] }) as Array<{ text?: string }> | undefined
      expect(projected).toBeDefined()
      const projectedText = projected!.map(b => b.text ?? '').join('\n')
      expect(projectedText).toContain(remoteMarker)
      expect(projectedText).not.toContain('approves this complete program')
      // Local sandbox denial did not escalate local runtime.
      expect(m.specs.at(-1)?.['sandboxPolicy']).toMatchObject({ mode: 'read-only' })
      expect(m.specs.at(-1)?.['stateOwner']).toBeDefined()
    } finally {
      await disposeMount(m)
    }
  })
})
