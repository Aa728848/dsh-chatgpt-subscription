// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { apply } from '../../src/entries/codemode.ts'
import { createCodemodeRootRegistry } from '../../src/host/runtime/codemode/executor.ts'
import { LiveShareTurnState } from '../../src/host/runtime/codemode/live-share.ts'
import { buildCodemodeSectionText, createRules, DISABLED_VIEW } from '../../src/host/runtime/codemode/rules.ts'
import { mountTestSessionData } from './_helpers/create-test-session.ts'

const viewerMessage = {
  role: 'user',
  content: [{ type: 'text', text: 'inspect this file' }],
  source: { kind: 'user', rpcId: 'rpc-1', principal: { kind: 'share-viewer', shareId: 'share-1', actor: { subjectId: 'guest' } } },
}
const ownerMessage = { role: 'user', content: [{ type: 'text', text: 'continue locally' }], source: { kind: 'user' } }

type Deployment = { execute(args: unknown, exec: unknown): Promise<unknown> }

async function mountRealCodemodeRegistry() {
  const { Context } = await import('@deepseek-ai/cordis')
  const SystemPromptMod = await import('@deepseek-ai/dsh-system-prompt')
  const SystemPrompt = SystemPromptMod.default ?? SystemPromptMod.SystemPrompt
  const toolsMod = await import('@deepseek-ai/dsh-tools')
  const ToolRuntime = toolsMod.default ?? toolsMod.ToolRuntime
  const ctx = new Context()
  await mountTestSessionData(ctx)
  try {
    const sessionProjectionPkg = '@deepseek-ai/dsh-session-projection'
    const projections = (await import(sessionProjectionPkg)) as { default?: unknown; SessionProjections?: unknown }
    const SessionProjections = projections.default ?? projections.SessionProjections ?? projections
    if (SessionProjections) await (ctx.plugin as (plugin: unknown) => unknown)(SessionProjections)
  } catch {
  }
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const tools = ctx.tools as unknown as {
    setRoot?: unknown
    register(def: unknown): () => void
    get(name: string, scope?: unknown): unknown
    guard(fn: (exec: { name: string }) => string | undefined): () => void
    getAll(scope?: unknown): readonly { name: string }[]
    execute(input: unknown): Promise<{
      results: readonly { result: { isError: boolean; value?: unknown; error?: { info?: { code?: unknown } } } }[]
    }>
  }
  if (typeof tools.setRoot !== 'function') {
    await ctx.fiber.dispose()
    return undefined
  }
  const { createScope, scopeTarget } = await import('@deepseek-ai/dsh-scope')
  const defineTool = toolsMod.defineTool as unknown as (options: unknown) => unknown
  const pipelineMod = '@deepseek-ai/dsh-tools/pipeline'
  const { ToolStep } = await import(pipelineMod) as {
    ToolStep: { capture(tools: unknown, agent: unknown): unknown }
  }
  return { ctx, tools, defineTool, ToolStep, createScope, scopeTarget }
}

describe('LiveShare-aware program transport', () => {
  it('keeps a viewer turn sticky and restores the owner transport on the next turn', () => {
    const state = new LiveShareTurnState()
    const agent = { session: { id: 'session-1' } }
    expect(state.isViewerDriven(agent)).toBe(false)
    state.note(agent, 1, [viewerMessage])
    expect(state.isViewerDriven(agent)).toBe(true)
    expect(state.isViewerDriven({ session: { id: 'session-1' } })).toBe(true)
    state.note(agent, 1, [ownerMessage])
    expect(state.isViewerDriven(agent)).toBe(true)
    state.note(agent, 2, [ownerMessage])
    expect(state.isViewerDriven(agent)).toBe(false)
    state.note(agent, 3, [ownerMessage])
    state.note(agent, 3, [viewerMessage])
    expect(state.isViewerDriven(agent)).toBe(true)
    state.note(agent, 4, [{ role: 'user', content: [{ type: 'text', text: 'not a host source' }] }])
    expect(state.isViewerDriven(agent)).toBe(false)
  })

  it('fails closed for malformed program-only deployments and keeps the original receiver for nested calls', async () => {
    let receiver: unknown
    const raw = {
      name: 'read',
      description: 'read stub',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      execute(this: unknown, _args: unknown, _exec: unknown) {
        receiver = this
        return Promise.resolve('ok')
      },
    }
    const registry = createCodemodeRootRegistry(createRules({ nativeToolsOnly: true }), {
      view: () => DISABLED_VIEW,
      viewForName: () => DISABLED_VIEW,
    })
    registry.include({
      get: (name) => name === 'read' ? raw : name === 'write' ? { name: 'write' } : name === 'edit' ? 42 : undefined,
      getAll: () => [raw],
    })
    const read = registry.get('read', {}) as Deployment
    expect(registry.get('write', {})).toBeUndefined()
    expect(registry.get('edit', {})).toBeUndefined()
    let refusal: unknown
    try {
      read.execute({}, {})
    } catch (error) {
      refusal = error
    }
    expect(refusal).toMatchObject({ code: 'UNKNOWN_TOOL' })
    await expect(read.execute({}, { parent: { token: Symbol('parent') } })).resolves.toBe('ok')
    expect(receiver).toBe(raw)
  })

  it('keeps the normal native list unchanged for owner turns', () => {
    const rules = createRules()
    expect(rules.native.has('code_run')).toBe(true)
    expect(rules.native.has('run_code')).toBe(false)
    expect(rules.options.runToolName).toBe('code_run')
    expect(rules.options.nativeTools).not.toContain('run_code')
  })

  it('changes only the viewer section to the admitted name and explains the shared-turn limits', () => {
    const base = {
      runToolName: 'code_run',
      metaTools: ['code_tools_list', 'code_tools_search', 'code_tools_describe'],
      nativeToolsOnly: true,
      nativeTools: ['progress_update'],
      compactSection: true,
    }
    const owner = buildCodemodeSectionText(base)
    const visitor = buildCodemodeSectionText({ ...base, liveShareViewer: true })
    expect(owner).toContain('`code_run`')
    expect(owner).not.toContain('LiveShare visitor turn')
    expect(visitor).toMatch(/native whitelist: `run_code`/)
    expect(visitor).toContain('replaces every `code_run` reference')
    expect(visitor).toContain('not a preset load failure')
    expect(visitor).toContain('host owner must run locally')
  })

  it('offers run_code only to a viewer turn in the real tool registry and executes it', async () => {
    const mounted = await mountRealCodemodeRegistry()
    if (mounted === undefined) return
    const { ctx, tools, defineTool, ToolStep } = mounted
    try {
      let ownerOnlyRuns = 0
      let visitorPolicy = true
      let nestedResult: unknown
      let nestedDenial: string | undefined
      tools.register(defineTool({
        name: 'owner_only',
        description: 'Test stub outside the shared tool surface.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }] },
        execute: () => {
          ownerOnlyRuns += 1
          return Promise.resolve('owner-only-ok')
        },
      }))
      tools.guard((execution) => {
        if (!visitorPolicy || execution.name === 'run_code') return undefined
        return `a shared session may not use ${execution.name}`
      })
      ctx.provide('ptcRuntime' as never, {
        language: 'typescript',
        programFormat: 'function-body',
        resolve: (request: Record<string, unknown>) => ({ ...request, sandboxPolicy: { mode: 'read-only' }, timeoutMs: 60_000 }),
        run: async (spec: { bindings?: readonly { functions?: Record<string, (args: unknown) => Promise<unknown>> }[] }) => {
          try {
            nestedResult = await spec.bindings?.[0]?.functions?.['owner_only']?.({})
          } catch (error) {
            nestedDenial = error instanceof Error ? error.message : String(error)
          }
          return { value: 'visitor-program-ok', logs: [] }
        },
      } as never)
      apply(ctx, { nativeToolsOnly: true, nativeTools: ['progress_update'] })
      const agent = { id: 'agent-1', session: { id: 'session-1', append: () => undefined } }
      const names = () => tools.getAll(agent as never).map(definition => definition.name)
      expect(names()).toContain('code_run')
      expect(names()).not.toContain('run_code')
      const enter = async (turn: number, message: object) => ctx.waterfall(
        'agent/pre-step' as never,
        { agent, turn, step: 1, messages: [message], signal: new AbortController().signal } as never,
        async () => ({ kind: 'enter', messages: [message] }) as never,
      )
      await enter(1, viewerMessage)
      expect(names()).toContain('run_code')
      expect(names()).not.toContain('code_run')
      const viewerStep = ToolStep.capture(tools, agent)
      const assembled = await ctx.systemPrompt.assemble({ scope: agent, toolStep: viewerStep } as never)
      const sdk = assembled.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
      expect(sdk).toContain('LiveShare visitor turn')
      expect(sdk).toMatch(/native whitelist: `run_code`/)
      const ran = await tools.execute({
        calls: [{ type: 'tool-call', id: 'call-viewer', name: 'run_code', arguments: JSON.stringify({ code: 'return 1', description: 'viewer test' }) }],
        signal: new AbortController().signal,
        agent,
        toolStep: viewerStep,
      })
      expect(ran.results[0]?.result.isError).toBe(false)
      expect(ran.results[0]?.result.value).toMatchObject({ result: 'visitor-program-ok' })
      // A program admitted under the transport name does not widen its nested tools past the share guard.
      expect(nestedResult).toBeUndefined()
      expect(nestedDenial).toContain('a shared session may not use owner_only')
      expect(ownerOnlyRuns).toBe(0)
      await enter(2, ownerMessage)
      visitorPolicy = false
      expect(names()).toContain('code_run')
      expect(names()).not.toContain('run_code')
      const ownerStep = ToolStep.capture(tools, agent)
      const ownerAssembly = await ctx.systemPrompt.assemble({ scope: agent, toolStep: ownerStep } as never)
      const ownerSdk = ownerAssembly.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
      expect(ownerSdk).not.toContain('LiveShare visitor turn')
      nestedResult = undefined
      nestedDenial = undefined
      const ownerRan = await tools.execute({
        calls: [{ type: 'tool-call', id: 'call-owner', name: 'code_run', arguments: JSON.stringify({ code: 'return 1', description: 'owner test' }) }],
        signal: new AbortController().signal,
        agent,
        toolStep: ownerStep,
      })
      expect(ownerRan.results[0]?.result.isError).toBe(false)
      expect(nestedResult).toBe('owner-only-ok')
      expect(nestedDenial).toBeUndefined()
      expect(ownerOnlyRuns).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tracks claimed inbox messages before tool capture, assembly and pre-step across owner and viewer turns', async () => {
    const mounted = await mountRealCodemodeRegistry()
    if (mounted === undefined) return
    const { ctx, tools, ToolStep, scopeTarget } = mounted
    try {
      let programRuns = 0
      ctx.provide('ptcRuntime' as never, {
        language: 'typescript',
        programFormat: 'function-body',
        resolve: (request: Record<string, unknown>) => ({ ...request, sandboxPolicy: { mode: 'read-only' }, timeoutMs: 60_000 }),
        run: async () => {
          programRuns += 1
          return { value: 'program-ok', logs: [] }
        },
      } as never)
      apply(ctx, { nativeToolsOnly: true, nativeTools: ['progress_update'] })
      const agent = { id: 'agent-1', session: { id: 'session-1', append: () => undefined } }
      // Reproduce the agent loop order, including both directions of same-turn steering.
      const steps = [
        [1, ownerMessage, 'code_run'],
        [2, viewerMessage, 'run_code'],
        [2, ownerMessage, 'run_code'],
        [3, ownerMessage, 'code_run'],
        [3, viewerMessage, 'run_code'],
        [4, ownerMessage, 'code_run'],
      ] as const
      for (const [turn, message, name] of steps) {
        ctx.events.emit(scopeTarget(agent, agent), 'agent/inbox/claimed', { agent, message, turn })
        const toolStep = ToolStep.capture(tools, agent)
        const assembled = await ctx.systemPrompt.assemble({ scope: agent, toolStep } as never)
        const sdk = assembled.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
        expect(tools.getAll(agent).map(tool => tool.name).filter(n => n === 'run_code' || n === 'code_run')).toEqual([name])
        expect(sdk.includes('LiveShare visitor turn')).toBe(name === 'run_code')
        expect(sdk).toContain('`' + name + '`')
        await ctx.waterfall(
          'agent/pre-step' as never,
          { agent, turn, step: 1, messages: [message], signal: new AbortController().signal } as never,
          async () => ({ kind: 'enter', messages: [message] }) as never,
        )
        const result = await tools.execute({
          calls: [{ type: 'tool-call', id: 'call-' + turn + '-' + name, name, arguments: JSON.stringify({ code: 'return 1', description: 'timing test' }) }],
          signal: new AbortController().signal, agent, toolStep,
        })
        expect(result.results[0]?.result.isError).toBe(false)
      }
      expect(programRuns).toBe(steps.length)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('exposes read/write/edit deployment templates to LiveShare before pre-step while keeping direct calls hidden and nested calls confined', async () => {
    const mounted = await mountRealCodemodeRegistry()
    if (mounted === undefined) return
    const { ctx, tools, defineTool, ToolStep, createScope } = mounted
    try {
      const originals: { name: string; args: Record<string, unknown> }[] = []
      const params: Record<string, Record<string, unknown>> = {
        read: { file_path: { type: 'string', required: true } },
        write: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
        edit: { file_path: { type: 'string', required: true }, old_string: { type: 'string', required: true }, new_string: { type: 'string', required: true } },
        glob: { pattern: { type: 'string', required: true } },
      }
      for (const name of ['read', 'write', 'edit', 'glob']) {
        const definition = defineTool({
          name,
          description: name + ' test stub',
          parameters: params[name],
          output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }] },
          execute: (args: Record<string, unknown>) => {
            originals.push({ name, args: { ...args } })
            return Promise.resolve(name + '-ok')
          },
        })
        tools.register(name === 'read' ? Object.freeze(definition) : definition)
      }
      let programCalls: { name: string; args: Record<string, unknown> }[] = []
      const programResults: { name: string; value?: unknown; error?: string }[] = []
      const fakeRuntime = {
        language: 'typescript',
        programFormat: 'function-body',
        resolve: (request: Record<string, unknown>) => ({ ...request, sandboxPolicy: { mode: 'read-only' }, timeoutMs: 60_000 }),
        run: async (spec: { bindings?: readonly { functions?: Record<string, (args: unknown) => Promise<unknown>> }[] }) => {
          for (const call of programCalls) {
            try {
              const value = await spec.bindings?.[0]?.functions?.[call.name]?.(call.args)
              programResults.push({ name: call.name, value })
            } catch (error) {
              programResults.push({ name: call.name, error: error instanceof Error ? error.message : String(error) })
            }
          }
          return { value: 'program-ok', logs: [] }
        },
      }
      ctx.provide('ptcRuntime' as never, fakeRuntime as never)
      apply(ctx, { nativeToolsOnly: true, nativeTools: ['progress_update'] })

      const agent: { id: string; session: { id: string; append: () => undefined }; ctx?: unknown } = {
        id: 'agent-1',
        session: { id: 'session-1', append: () => undefined },
      }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      const scopedTools = scope.ctx.get('tools') as unknown as { register(def: unknown): () => void }
      const names = () => tools.getAll(agent).map(definition => definition.name)

      // LiveShare's source-session enforcement resolves these definitions from the registry before
      // any pre-step, then registers its confined replacements into the session's own scope.
      const readDeployment = tools.get('read', agent) as Deployment
      const writeDeployment = tools.get('write', agent) as Deployment
      const editDeployment = tools.get('edit', agent) as Deployment
      expect(readDeployment).toBeDefined()
      expect(writeDeployment).toBeDefined()
      expect(editDeployment).toBeDefined()
      expect(tools.get('glob', agent)).toBeUndefined()
      expect(tools.get('read')).toBe(readDeployment)
      expect(names()).not.toContain('read')
      expect(names()).not.toContain('write')
      expect(names()).not.toContain('edit')

      // A top-level call with no model step also resolves through root.get(). A forged program-call
      // id is not trusted: only the host's parent token marks a nested program call.
      const direct = await tools.execute({
        calls: [{ type: 'tool-call', id: 'call-direct:ptc:1', name: 'read', arguments: JSON.stringify({ file_path: 'direct.txt' }) }],
        signal: new AbortController().signal,
        agent,
      })
      expect(direct.results[0]?.result.isError).toBe(true)
      expect(direct.results[0]?.result.error?.info?.code).toBe('UNKNOWN_TOOL')
      expect(originals).toEqual([])

      let viewerTurn = false
      const enforced: string[] = []
      for (const [name, deployment] of [['read', readDeployment], ['write', writeDeployment], ['edit', editDeployment]] as const) {
        scopedTools.register({
          ...(deployment as object),
          execute: async (args: Record<string, unknown>, exec: unknown) => {
            if (viewerTurn) {
              enforced.push(name + ':' + String(args['file_path']))
              const path = String(args['file_path'] ?? '')
              if (!path.startsWith('granted/')) throw new Error('outside granted workspace')
              return await deployment.execute({ ...args, file_path: path.replace('granted/', 'granted/canon-') }, exec)
            }
            return await deployment.execute(args, exec)
          },
        })
      }

      const enter = async (turn: number, message: object) => ctx.waterfall(
        'agent/pre-step' as never,
        { agent, turn, step: 1, messages: [message], signal: new AbortController().signal } as never,
        async () => ({ kind: 'enter', messages: [message] }) as never,
      )
      const runProgram = async (toolName: string, toolStep: unknown, calls: { name: string; args: Record<string, unknown> }[]) => {
        programCalls = calls
        programResults.length = 0
        return await tools.execute({
          calls: [{ type: 'tool-call', id: 'call-' + toolName, name: toolName, arguments: JSON.stringify({ code: 'return 1', description: 'live-share test' }) }],
          signal: new AbortController().signal,
          agent,
          toolStep,
        })
      }

      await enter(1, viewerMessage)
      viewerTurn = true
      expect(names()).toContain('run_code')
      const viewerStep = ToolStep.capture(tools, agent)
      const viewerRun = await runProgram('run_code', viewerStep, [
        { name: 'read', args: { file_path: 'granted/a.txt' } },
        { name: 'write', args: { file_path: 'granted/b.txt', content: 'x' } },
        { name: 'edit', args: { file_path: 'granted/c.txt', old_string: 'a', new_string: 'b' } },
        { name: 'read', args: { file_path: 'outside.txt' } },
      ])
      expect(viewerRun.results[0]?.result.isError).toBe(false)
      expect(enforced).toEqual(['read:granted/a.txt', 'write:granted/b.txt', 'edit:granted/c.txt', 'read:outside.txt'])
      expect(originals).toEqual([
        { name: 'read', args: { file_path: 'granted/canon-a.txt' } },
        { name: 'write', args: { file_path: 'granted/canon-b.txt', content: 'x' } },
        { name: 'edit', args: { file_path: 'granted/canon-c.txt', old_string: 'a', new_string: 'b' } },
      ])
      expect(programResults.slice(0, 3)).toEqual([
        { name: 'read', value: 'read-ok' },
        { name: 'write', value: 'write-ok' },
        { name: 'edit', value: 'edit-ok' },
      ])
      expect(programResults[3]?.error).toContain('outside granted workspace')

      await enter(2, ownerMessage)
      viewerTurn = false
      expect(names()).toContain('code_run')
      expect(names()).not.toContain('run_code')
      const ownerStep = ToolStep.capture(tools, agent)
      const ownerRun = await runProgram('code_run', ownerStep, [{ name: 'read', args: { file_path: 'outside.txt' } }])
      expect(ownerRun.results[0]?.result.isError).toBe(false)
      expect(programResults).toEqual([{ name: 'read', value: 'read-ok' }])
      expect(originals.at(-1)).toEqual({ name: 'read', args: { file_path: 'outside.txt' } })
      expect(enforced).toHaveLength(4)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
