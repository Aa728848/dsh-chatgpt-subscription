// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { apply } from '../../src/entries/codemode.ts'
import { LiveShareTurnState } from '../../src/host/runtime/codemode/live-share.ts'
import { buildCodemodeSectionText, createRules } from '../../src/host/runtime/codemode/rules.ts'
import { mountTestSessionData } from './_helpers/create-test-session.ts'

const viewerMessage = {
  role: 'user',
  content: [{ type: 'text', text: 'inspect this file' }],
  source: { kind: 'user', rpcId: 'rpc-1', principal: { kind: 'share-viewer', shareId: 'share-1', actor: { subjectId: 'guest' } } },
}
const ownerMessage = { role: 'user', content: [{ type: 'text', text: 'continue locally' }], source: { kind: 'user' } }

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
    const { Context } = await import('@deepseek-ai/cordis')
    const SystemPromptMod = await import('@deepseek-ai/dsh-system-prompt')
    const SystemPrompt = SystemPromptMod.default ?? SystemPromptMod.SystemPrompt
    const toolsMod = await import('@deepseek-ai/dsh-tools')
    const ToolRuntime = toolsMod.default ?? toolsMod.ToolRuntime
    const defineTool = toolsMod.defineTool
    const ctx = new Context()
    try {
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
        guard(fn: (exec: { name: string }) => string | undefined): () => void
        getAll(scope?: unknown): readonly { name: string }[]
        execute(input: unknown): Promise<{ results: readonly { result: { isError: boolean; value?: unknown } }[] }>
      }
      if (typeof tools.setRoot !== 'function') return
      let ownerOnlyRuns = 0
      let visitorPolicy = true
      let nestedResult: unknown
      let nestedDenial: string | undefined
      tools.register(defineTool({
        name: 'owner_only',
        description: 'Test stub outside the shared tool surface.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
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
      const pipelineMod = '@deepseek-ai/dsh-tools/pipeline'
      const { ToolStep } = await import(pipelineMod) as { ToolStep: { capture(tools: unknown, agent: unknown): unknown } }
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
})
