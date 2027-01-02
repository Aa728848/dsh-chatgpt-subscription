import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { parse as parseYaml } from 'yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCodemodeSectionText, createRules } from '../../src/host/runtime/codemode/rules.ts'
import {
  CHILD_PRESET_SELECTION_SOURCE,
  DISPATCH_PRESET,
  DISPATCH_PRESET_ID,
  DIRECT_PRESET,
  DIRECT_PRESET_ID,
  REVERSE_PRESET,
  REVERSE_PRESET_ID,
  TOOL_CUA_PACKAGE,
  installReversePreset,
  resolveDirectPreset,
  resolveReversePreset,
  PRESET_REGISTRY_PACKAGE,
  PROGRESS_UPDATES_PACKAGE,
  WORKING_DIRECTORY_PACKAGE,
  installDispatchPreset,
  resolveDispatchPreset,
  type AgentPresetRegistry,
  type PresetDefinition,
  type PresetHost,
  type PresetInstall,
  type PresetRow,
} from '../../src/host/runtime/presets/agent-preset.ts'
import {
  bundledPresetsRoot,
  installBundledPresets,
  presetTargetRoot,
  resolvesFromHere,
} from '../../src/host/runtime/presets/preset-sync.ts'
import { dshHomeDir } from '../../src/host/common/home.ts'
import { mountTestSessionData } from './_helpers/create-test-session.ts'

function allRows(rows: readonly PresetRow[] = DISPATCH_PRESET.plugins): PresetRow[] {
  return rows.flatMap(row => [row, ...(Array.isArray(row.config) ? allRows(row.config as PresetRow[]) : [])])
}

function rowById(id: string): PresetRow {
  const found = allRows().find(row => row.id === id)
  if (found === undefined) throw new Error(`the definition has no row "${id}"`)
  return found
}

function nestedIds(id: string): string[] {
  const config = rowById(id).config
  if (!Array.isArray(config)) throw new Error(`row "${id}" is not a group`)
  return (config as PresetRow[]).map(row => row.id)
}

interface FakeHost {
  host: PresetHost
  effects: (() => Promise<() => Promise<void>>)[]
  warnings: string[]
  infos: string[]
}

function fakeHost(options: { agentPresets?: unknown; profileContext?: unknown; configEditor?: unknown; getThrows?: boolean } = {}): FakeHost {
  const effects: FakeHost['effects'] = []
  const warnings: string[] = []
  const infos: string[] = []
  const host: PresetHost = {
    get: (name) => {
      if (options.getThrows === true) throw new Error('the service lookup is broken')
      if (name === 'agentPresets') return options.agentPresets
      if (name === 'profileContext') return options.profileContext
      if (name === 'configEditor') return options.configEditor
      return undefined
    },
    effect: (execute) => {
      effects.push(execute)
      return () => undefined
    },
    logger: {
      info: message => { infos.push(message) },
      warn: message => { warnings.push(message) },
    },
  }
  return { host, effects, warnings, infos }
}

function fakeRegistry() {
  const unregister = vi.fn(async () => undefined)
  const register = vi.fn<(definition: PresetDefinition) => Promise<() => Promise<void>>>(async () => unregister)
  const registry: AgentPresetRegistry = { register }
  return { registry, register, unregister }
}

function copiedPresetDir(): string {
  return join(presetTargetRoot(dshHomeDir()), DISPATCH_PRESET_ID)
}

const tempDirs: string[] = []

function removeTempTree(root: string): void {
  if (!existsSync(root)) return
  const stat = lstatSync(root)
  if (stat.isSymbolicLink()) throw new Error(`temporary cleanup refused a symbolic link: ${root}`)
  if (stat.isFile()) { rmSync(root); return }
  for (const entry of readdirSync(root)) removeTempTree(join(root, entry))
  rmdirSync(root)
}

afterEach(() => {
  removeTempTree(presetTargetRoot(dshHomeDir()))
  for (const dir of tempDirs.splice(0)) removeTempTree(dir)
})

describe('编排预设的紧凑代码说明', () => {
  it.each([DISPATCH_PRESET, REVERSE_PRESET])('$id 保留必要的取证、顺序和失败语义', preset => {
    const config = preset.plugins.find(row => row.id === 'code-mode')!.config as Parameters<typeof createRules>[0]
    const { options } = createRules(config)
    const args = { ...options, language: 'typescript', programFormat: 'scoped-repl' }
    const text = buildCodemodeSectionText(args)
    expect(options.compactSection).toBe(true)
    expect(readFileSync(join(bundledPresetsRoot(), preset.id, 'agent.cordis.yml'), 'utf8')).toContain('    compactSection: true')
    expect(text).toBe(buildCodemodeSectionText(args))
    expect(text.length).toBeLessThan(2100)
    expect(text.length).toBeLessThan(buildCodemodeSectionText({ ...args, compactSection: false }).length * 0.35)
    for (const key of [...options.nativeTools, 'file_path', 'ref://', 'truncated: true', 'Promise.allSettled', 'exit code', 'not rolled back']) {
      expect(text).toContain(key)
    }
  })
})

describe('the dispatch definition', () => {
  it('carries the identity the bundled preset.yml declares', () => {
    expect(DISPATCH_PRESET.id).toBe('dispatch')
    expect(DISPATCH_PRESET_ID).toBe(DISPATCH_PRESET.id)
    expect(DISPATCH_PRESET.name?.trim().length).toBeGreaterThan(0)
    expect(DISPATCH_PRESET.order).toBe(5)
    expect(DISPATCH_PRESET.description?.trim().length).toBeGreaterThan(0)
    expect(DISPATCH_PRESET.description).toContain('日常软件开发')
    expect(DISPATCH_PRESET.description).toContain('跨模块改动')
  })

  it('keeps the ordered Dispatch rows including the managed swarm engine, in order, and omits time-context', () => {
    const ids = DISPATCH_PRESET.plugins.map(row => row.id)
    expect(ids).toEqual([
      'persona',
      'progress-updates',
      'agent-instructions',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'tool-fs-search',
      'tool-jobs',
      'tool-cua',
      'tool-schedule',
      'skill-filesystem',
      'tool-skill',
      'command-goal',
      'tool-goal',
      'planning',
      'compaction',
      'delegation',
      'tool-ask-user',
      'tool-todo',
      'tool-web',
      'code-mode',
      'present',
      'tool-document',
      'tool-plugin-manager',
      'swarm-board',
    ])
    expect(ids).not.toContain('time-context')
  })

  it('mounts the package name each row carries', () => {
    const names = DISPATCH_PRESET.plugins.map(row => row.name)
    expect(names).toEqual([
      '@deepseek-ai/dsh-persona',
      '@deepseek-ai/dsh-progress-updates',
      '@deepseek-ai/dsh-agent-instructions',
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-pwsh',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
      '@deepseek-ai/dsh-tool-jobs',
      '@deepseek-ai/dsh-tool-cua',
      '@deepseek-ai/dsh-tool-schedule',
      '@deepseek-ai/dsh-skill-filesystem',
      '@deepseek-ai/dsh-tool-skill',
      '@deepseek-ai/dsh-command-goal',
      '@deepseek-ai/dsh-tool-goal',
      'cordis:group',
      'cordis:group',
      'cordis:group',
      '@deepseek-ai/dsh-tool-ask-user',
      '@deepseek-ai/dsh-tool-todo',
      '@deepseek-ai/dsh-tool-web',
      '@eddyskywalker/dsh-chatgpt-subscription/codemode',
      '@deepseek-ai/dsh-tool-present',
      '@deepseek-ai/dsh-tool-document',
      '@deepseek-ai/dsh-plugin-manager/tools',
      '@eddyskywalker/dsh-chatgpt-subscription/swarm-board',
    ])
    expect(names).not.toContain('@deepseek-ai/dsh-time-context')
  })

  it('mounts the official progress prompt in all three presets when the harness ships it', () => {
    const expected = { id: 'progress-updates', name: PROGRESS_UPDATES_PACKAGE }
    for (const preset of [DISPATCH_PRESET, REVERSE_PRESET, DIRECT_PRESET]) {
      expect(preset.plugins.find(row => row.id === expected.id)).toEqual(expected)
    }
    for (const preset of [
      resolveDispatchPreset(() => true),
      resolveReversePreset(() => true),
      resolveDirectPreset(() => true),
    ]) {
      expect(preset.plugins.find(row => row.id === expected.id)).toEqual(expected)
    }
    for (const preset of [
      resolveDispatchPreset(specifier => specifier !== PROGRESS_UPDATES_PACKAGE),
      resolveReversePreset(specifier => specifier !== PROGRESS_UPDATES_PACKAGE),
      resolveDirectPreset(specifier => specifier !== PROGRESS_UPDATES_PACKAGE),
    ]) {
      expect(preset.plugins.some(row => row.id === expected.id)).toBe(false)
    }
  })

  it('names the group rows and their nested rows as the bundle does', () => {
    expect(nestedIds('planning')).toEqual(['plan-mode', 'plan-mode-pipeline'])
    // The pruner row is this plugin's own fork, not the harness package: it
    // skips cache-prefix providers whole-session, so the rewrite that would
    // invalidate the provider's content-prefix cache never happens on them.
    expect(nestedIds('compaction')).toEqual(['compaction-basic', 'command-compact', 'tool-result-pruner'])
    expect(nestedIds('delegation')).toEqual([
      'tool-subagent-control',
      'tool-subagent-list-agents',
      'tool-subagent',
      'tool-subagent-fork',
      'tool-subagent-codex',
      'tool-subagent-claude-code',
      'workflow-worker-thread',
      'tool-workflow',
      'tool-ralph',
    ])
  })

  it('leaves Dispatch and Reverse local delegation on the host recursive-depth setting', () => {
    for (const [id, preset] of [[DISPATCH_PRESET_ID, DISPATCH_PRESET], [REVERSE_PRESET_ID, REVERSE_PRESET]] as const) {
      const delegation = preset.plugins.find(row => row.id === 'delegation')
      const delegationRows = Array.isArray(delegation?.config) ? delegation.config as PresetRow[] : []
      for (const rowId of ['tool-subagent', 'tool-subagent-fork']) {
        const row = delegationRows.find(item => item.id === rowId)
        expect(row?.config).not.toHaveProperty('maxDepth')
      }
      const yml = readFileSync(join(bundledPresetsRoot(), id, 'agent.cordis.yml'), 'utf8')
      expect(yml).not.toMatch(/maxDepth: \d/)
    }
  })

  it('lets a delegated Dispatch lead coordinate its own subtree without granting root authority', () => {
    const persona = DISPATCH_PRESET.plugins.find(row => row.id === 'persona')?.config as { prefix?: string } | undefined
    const prefix = persona?.prefix ?? ''
    expect(prefix).toContain('when delegation remains it coordinates and accepts its children before reporting')
    expect(prefix).toContain('delegated acceptance never replaces parent acceptance')
    expect(prefix).not.toContain('If you are a subagent, coordinator rules')
    const yml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(yml).toContain('when delegation remains it coordinates and accepts its children before reporting')
  })

  it('mounts the plan-mode pipeline row inside the planMode realm, in both copies', () => {
    // The row calls ctx.planMode.set, so it must stay inside the `planning`
    // group: outside that realm it would resolve no planMode at all and quietly
    // register nothing. Its specifier is this plugin's own subpath export, so no
    // harness generation ships it — which is why the id/name pair, not the
    // package, is what the two copies must agree on.
    const specifier = '@eddyskywalker/dsh-chatgpt-subscription/plan-mode-pipeline'
    const declared = rowById('plan-mode-pipeline')
    expect(declared.id).toBe('plan-mode-pipeline')
    expect(declared.name).toBe(specifier)
    expect(declared.config).toBeUndefined()
    expect(nestedIds('planning')).toContain(declared.id)

    const yml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(yml).toContain(`    - id: plan-mode-pipeline\n      name: '${specifier}'`)
  })

  it('mounts the forked plan-mode and pruner rows, in both copies', () => {
    // Both rows are this plugin's own subpath exports, so no harness
    // generation ships them: the id/name pair is what the two copies must
    // agree on, and the preset sync disables a row whose export is absent.
    const planMode = '@eddyskywalker/dsh-chatgpt-subscription/plan-mode'
    const pruner = '@eddyskywalker/dsh-chatgpt-subscription/tool-result-pruner'
    expect(rowById('plan-mode').name).toBe(planMode)
    expect(rowById('tool-result-pruner').name).toBe(pruner)
    expect(rowById('tool-result-pruner').config).toEqual({
      thresholdChars: 8192,
      headChars: 4096,
      tailChars: 1024,
    })

    const yml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(yml).toContain(`    - id: plan-mode\n      name: '${planMode}'`)
    expect(yml).toContain(`    - id: tool-result-pruner\n      name: '${pruner}'`)
  })

  it('keeps every group row behind the isolate realms its rows need', () => {
    expect(rowById('planning')).toMatchObject({ group: true, isolate: { planMode: true } })
    expect(rowById('compaction')).toMatchObject({ group: true })
    // `toolResultPruner` shares the realm because `compaction-basic` reads
    // the pruner through `ctx.get`; an instance outside the realm is
    // invisible to it.
    expect(rowById('compaction').isolate).toEqual({ compaction: true, toolResultPruner: true })
    expect(rowById('delegation')).toMatchObject({ group: true, isolate: { workflowEngine: true } })
  })

  it('keeps the rows the dispatch contract depends on', () => {
    // The route rules in the persona exist only because the delegation tools
    // expose a model choice; the PTC presentation is the mode this preset is for.
    // Released Harnesses through 0.2.1-rc.3 read `modelSelectionSettings`; later
    // generations read `modelSelection` + `modelDiscovery`. Keep both contracts.
    expect(rowById('tool-subagent').config).toMatchObject({
      modelSelectionSettings: true,
      modelSelection: true,
      modelDiscovery: true,
    })
    // Code Mode carries its own executor row and keeps only the minimal native
    // whitelist; every other registered tool stays reachable inside code_run.
    expect(rowById('code-mode')).toEqual({
      id: 'code-mode',
      name: '@eddyskywalker/dsh-chatgpt-subscription/codemode',
      config: {
        nativeToolsOnly: true,
        compactSection: true,
        nativeTools: ['cache_warmup_result', 'dispatch_ledger', 'structured_output', 'consult_advisor'],
      },
    })
    const yml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(yml).toContain("    nativeToolsOnly: true\n    compactSection: true\n    nativeTools:\n      - cache_warmup_result\n      - dispatch_ledger\n      - structured_output\n      - consult_advisor")
    expect(yml).not.toContain('      - win_bash')
    const personaPrefix = (rowById('persona').config as { prefix: string }).prefix
    expect(personaPrefix).toContain('including shell tools')
    expect(personaPrefix).not.toContain('win_bash')
    expect(yml).not.toContain('win_bash')
    expect(rowById('tool-ask-user')).toEqual({
      id: 'tool-ask-user',
      name: '@deepseek-ai/dsh-tool-ask-user',
    })
    expect(rowById('persona').config).toMatchObject({ suffix: 'Your working directory is {{cwd}}.' })
    expect((rowById('persona').config as { prefix: string }).prefix).not.toContain('{{cwd}}')
  })

  it('strips persona.config.suffix on >=0.2.1 where @deepseek-ai/dsh-working-directory replaces {{cwd}}', async () => {
    expect(resolveDispatchPreset(specifier => specifier === '@deepseek-ai/dsh-tool-subagent-control/list-agents'
      || specifier === '@deepseek-ai/dsh-tool-executor-native'
      || specifier === '@deepseek-ai/dsh-progress-updates'
      || specifier === '@deepseek-ai/dsh-tool-schedule'
      || specifier === '@deepseek-ai/dsh-tool-cua'
      || specifier === '@deepseek-ai/dsh-tool-present'
      || specifier === '@deepseek-ai/dsh-tool-document'
      || specifier === '@deepseek-ai/dsh-plugin-manager/tools'
      || specifier === '@deepseek-ai/dsh-workflow-ptc')).toBe(DISPATCH_PRESET)
    const resolved021 = resolveDispatchPreset(specifier => specifier === WORKING_DIRECTORY_PACKAGE)
    const personaRow = resolved021.plugins.find(row => row.id === 'persona')
    expect(personaRow?.config).toBeDefined()
    expect('suffix' in (personaRow!.config as Record<string, unknown>)).toBe(false)
    expect(JSON.stringify(resolved021)).not.toContain('{{cwd}}')

    const SystemPromptModule = await import('@deepseek-ai/dsh-system-prompt')
    const SystemPrompt = SystemPromptModule.default ?? SystemPromptModule.SystemPrompt
    const { Context } = await import('@deepseek-ai/cordis')
    const ctx = new Context()
    try {
      await mountTestSessionData(ctx)
      try {
        const sessionProjectionPkg = '@deepseek-ai/dsh-session-projection'
        const projections = (await import(sessionProjectionPkg)) as {
          default?: unknown
          SessionProjections?: unknown
        }
        const SessionProjections = projections.default ?? projections.SessionProjections ?? projections
        if (SessionProjections) await (ctx.plugin as (plugin: unknown) => unknown)(SessionProjections)
      } catch {
        // Older harness generations without a standalone session-projection plugin.
      }
      const config = personaRow!.config as { prefix: string; suffix?: string }
      await ctx.plugin(SystemPrompt, {
        personaPrefix: config.prefix,
        personaSuffix: config.suffix ?? '',
      })
      ctx.systemPrompt.variable('provider', () => 'codex-chatgpt')
      let model = 'gpt-5.4'
      ctx.systemPrompt.variable('model', () => model)
      const rendered = SystemPromptModule.renderPrompt(await ctx.systemPrompt.assemble())
      expect(rendered).not.toContain('{{cwd}}')
      // The persona names no prompt variable: switching models must not rewrite
      // the head of the system prompt — and with it the content-prefix cache.
      expect(rendered).not.toContain('You are powered by')
      model = 'kimi-for-coding'
      const afterSwitch = SystemPromptModule.renderPrompt(await ctx.systemPrompt.assemble())
      expect(afterSwitch).toBe(rendered)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('drops the standalone list-agents row only when its export is absent', () => {
    const legacyEntry = '@deepseek-ai/dsh-tool-subagent-control/list-agents'
    const legacy = resolveDispatchPreset(specifier => specifier === WORKING_DIRECTORY_PACKAGE || specifier === legacyEntry)
    expect(allRows(legacy.plugins).map(row => row.id)).toContain('tool-subagent-list-agents')

    const current = resolveDispatchPreset(specifier => specifier === WORKING_DIRECTORY_PACKAGE)
    const ids = allRows(current.plugins).map(row => row.id)
    expect(ids).not.toContain('tool-subagent-list-agents')
    expect(ids).toContain('tool-subagent-control')
    expect(ids).toContain('tool-subagent')
  })

  it('falls back from Code Mode to PTC on generations without the native executor', () => {
    const legacy = resolveDispatchPreset(() => false)
    expect(legacy.plugins.find(row => row.id === 'tool-presentation')).toMatchObject({
      name: '@deepseek-ai/dsh-agent-tool-presentation',
      config: { mode: 'ptc' },
    })
    expect(legacy.plugins.find(row => row.id === 'code-mode')).toBeUndefined()

    const ptc = resolveDispatchPreset(specifier => specifier === '@deepseek-ai/dsh-tool-executor-ptc')
    expect(ptc.plugins.find(row => row.id === 'tool-executor-ptc')).toEqual({
      id: 'tool-executor-ptc',
      name: '@deepseek-ai/dsh-tool-executor-ptc',
    })
    expect(ptc.plugins.find(row => row.id === 'tool-presentation')).toBeUndefined()
    expect(ptc.plugins.find(row => row.id === 'code-mode')).toBeUndefined()

    for (const nativePkg of ['@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/dsh-tool-registry-native']) {
      const codemode = resolveDispatchPreset(specifier => specifier === nativePkg)
      expect(codemode.plugins.find(row => row.id === 'code-mode')).toEqual({
        id: 'code-mode',
        name: '@eddyskywalker/dsh-chatgpt-subscription/codemode',
        config: {
          nativeToolsOnly: true,
          compactSection: true,
          nativeTools: ['cache_warmup_result', 'dispatch_ledger', 'structured_output', 'consult_advisor'],
        },
      })
      expect(codemode.plugins.find(row => row.id === 'tool-executor-ptc')).toBeUndefined()
      expect(codemode.plugins.find(row => row.id === 'tool-registry-ptc')).toBeUndefined()
      expect(codemode.plugins.find(row => row.id === 'tool-presentation')).toBeUndefined()
    }

    const ptcRegistry = resolveDispatchPreset(specifier => specifier === '@deepseek-ai/dsh-tool-registry-ptc')
    expect(ptcRegistry.plugins.find(row => row.id === 'tool-registry-ptc')).toEqual({
      id: 'tool-registry-ptc',
      name: '@deepseek-ai/dsh-tool-registry-ptc',
    })
    expect(ptcRegistry.plugins.find(row => row.id === 'code-mode')).toBeUndefined()
  })

  it('mounts the harness 0.1.7 spelling of the renamed workflow package', () => {
    expect(rowById('workflow-worker-thread').name).toBe('@deepseek-ai/dsh-workflow-ptc')
    expect(allRows().map(row => row.name)).not.toContain('@deepseek-ai/dsh-workflow-worker-thread')
  })

  it('disables the shell tool of the platform this harness does not run on', () => {
    expect(rowById('tool-bash').disabled).toBe(process.platform === 'win32')
    expect(rowById('tool-pwsh').disabled).toBe(process.platform !== 'win32')
  })

  it('carries real booleans where the YAML carried a javascript expression', () => {
    for (const row of allRows()) {
      if ('disabled' in row) expect(typeof row.disabled).toBe('boolean')
    }
    // Nothing evaluates a declaration, so an expression surviving as text would
    // reach the registry as a truthy string and disable the row on every platform.
    expect(JSON.stringify(DISPATCH_PRESET)).not.toContain('process.platform')
    expect(JSON.stringify(DISPATCH_PRESET)).not.toContain('__jsExpr')
  })

  it('keeps the rows the bundle ships disabled disabled, and no others', () => {
    const disabled = allRows().filter(row => row.disabled === true).map(row => row.id)
    expect(disabled).toEqual([
      process.platform === 'win32' ? 'tool-bash' : 'tool-pwsh',
      'tool-subagent-codex',
      'tool-subagent-claude-code',
      'tool-workflow',
      'tool-ralph',
    ])
  })

  it('drops optional present when absent and renames workflow row to legacy spelling when needed', () => {
    const withoutPresent = resolveDispatchPreset(specifier => specifier === '@deepseek-ai/dsh-tool-executor-native')
    expect(withoutPresent.plugins.find(row => row.id === 'present')).toBeUndefined()
    const withPresent = resolveDispatchPreset(specifier => specifier === '@deepseek-ai/dsh-tool-executor-native'
      || specifier === '@deepseek-ai/dsh-tool-present')
    expect(withPresent.plugins.find(row => row.id === 'present')).toBeDefined()

    const legacyWorkflow = resolveDispatchPreset(specifier => specifier === '@deepseek-ai/dsh-workflow-worker-thread')
    const delegation = legacyWorkflow.plugins.find(row => row.id === 'delegation')
    const workflowRow = (delegation?.config as PresetRow[]).find(row => row.id === 'workflow-worker-thread')
    expect(workflowRow?.name).toBe('@deepseek-ai/dsh-workflow-worker-thread')
  })

  it('omits the workflow row from dispatch and reverse after both package spellings are removed', () => {
    const withoutWorkflow = (specifier: string) => specifier !== '@deepseek-ai/dsh-workflow-ptc'
      && specifier !== '@deepseek-ai/dsh-workflow-worker-thread'
    for (const resolve of [resolveDispatchPreset, resolveReversePreset]) {
      const preset = resolve(withoutWorkflow)
      const delegation = preset.plugins.find(row => row.id === 'delegation')
      const workflowRow = (delegation?.config as PresetRow[]).find(row => row.id === 'workflow-worker-thread')
      expect(workflowRow).toBeUndefined()
    }
  })
})

describe('declaring the preset to the running harness', () => {
  it('registers the definition unchanged when every legacy row is still available, and suffix-stripped otherwise', async () => {
    const pre021 = fakeRegistry()
    const pre021Host = fakeHost({ agentPresets: pre021.registry, profileContext: {} })

    // Code Mode requires the native executor and the optional 0.2.3-alpha.4 rows
    // must also resolve (with profileContext present) to keep the declaration unchanged.
    expect(installDispatchPreset(pre021Host.host, specifier => specifier === PRESET_REGISTRY_PACKAGE
      || specifier === '@deepseek-ai/dsh-tool-subagent-control/list-agents'
      || specifier === '@deepseek-ai/dsh-tool-executor-native'
      || specifier === '@deepseek-ai/dsh-progress-updates'
      || specifier === '@deepseek-ai/dsh-tool-schedule'
      || specifier === '@deepseek-ai/dsh-tool-cua'
      || specifier === '@deepseek-ai/dsh-tool-present'
      || specifier === '@deepseek-ai/dsh-tool-document'
      || specifier === '@deepseek-ai/dsh-plugin-manager/tools'
      || specifier === '@deepseek-ai/dsh-workflow-ptc')).toBe('registered')
    expect(pre021Host.effects).toHaveLength(1)
    expect(pre021.register).not.toHaveBeenCalled()

    const disposer = await pre021Host.effects[0]!()
    expect(pre021.register).toHaveBeenCalledTimes(1)
    expect(pre021.register.mock.calls[0]?.[0]).toBe(DISPATCH_PRESET)
    expect(disposer).toBe(pre021.unregister)
    expect(pre021Host.warnings).toEqual([])
    expect(pre021Host.infos.join('\n')).toContain('dispatch')

    const post021 = fakeRegistry()
    const post021Host = fakeHost({ agentPresets: post021.registry, profileContext: {} })
    expect(installDispatchPreset(post021Host.host, () => true)).toBe('registered')
    await post021Host.effects[0]!()
    expect(post021.register).toHaveBeenCalledTimes(1)
    expect(post021.register.mock.calls[0]?.[0]).toEqual(resolveDispatchPreset(() => true))
    expect(JSON.stringify(post021.register.mock.calls[0]?.[0])).not.toContain('{{cwd}}')

    const withoutProfile = fakeRegistry()
    const withoutProfileHost = fakeHost({ agentPresets: withoutProfile.registry })
    expect(installDispatchPreset(withoutProfileHost.host, () => true)).toBe('registered')
    await withoutProfileHost.effects[0]!()
    const registeredWithoutProfile = withoutProfile.register.mock.calls[0]?.[0]
    expect(registeredWithoutProfile?.plugins.find(row => row.id === 'tool-plugin-manager')?.disabled).toBe(true)
  })

  it('retires the declaration through the harness unregisterer when the plugin unloads', async () => {
    const { registry, unregister } = fakeRegistry()
    const { host, effects } = fakeHost({ agentPresets: registry })

    installDispatchPreset(host, () => true)
    const disposer = await effects[0]!()
    expect(unregister).not.toHaveBeenCalled()

    await disposer()
    expect(unregister).toHaveBeenCalledTimes(1)
  })

  it('never registers and reports the legacy mechanism when the row package does not resolve', () => {
    const { registry, register } = fakeRegistry()
    const { host, effects } = fakeHost({ agentPresets: registry })

    expect(installDispatchPreset(host, () => false)).toBe('legacy')
    expect(effects).toEqual([])
    expect(register).not.toHaveBeenCalled()
  })

  it('never registers and reports the legacy mechanism without the agentPresets service', () => {
    const { host, effects, warnings } = fakeHost()

    expect(installDispatchPreset(host, () => true)).toBe('legacy')
    expect(effects).toEqual([])
    // The package is there and the service is not: that combination is worth a
    // diagnostic, because it is how a late-provided registry would look.
    expect(warnings.join('\n')).toContain('no agentPresets service')
  })

  it('never registers against a service that cannot register definitions', () => {
    const { host, effects } = fakeHost({ agentPresets: { something: 'else' } })

    expect(installDispatchPreset(host, () => true)).toBe('legacy')
    expect(effects).toEqual([])
  })

  it('falls back to the legacy mechanism when the service lookup itself throws', () => {
    const { host, effects, warnings } = fakeHost({ getThrows: true })

    expect(installDispatchPreset(host, () => true)).toBe('legacy')
    expect(effects).toEqual([])
    expect(warnings.join('\n')).toContain('could not be registered')
  })

  it('never lets a rejected registration escape the effect it owns', async () => {
    const register = vi.fn<(definition: PresetDefinition) => Promise<() => Promise<void>>>(async () => {
      throw new Error('row 3 names no plugin')
    })
    const { host, effects, warnings } = fakeHost({ agentPresets: { register } as AgentPresetRegistry })

    expect(installDispatchPreset(host, () => true)).toBe('registered')

    // The effect body must settle on a disposer instead of rejecting: a plugin
    // entry whose body throws has no fiber, which fails the whole boot.
    const disposer = await effects[0]!()
    expect(typeof disposer).toBe('function')
    await expect(disposer()).resolves.toBeUndefined()
    expect(warnings.join('\n')).toContain('was not mounted')
    expect(warnings.join('\n')).toContain('row 3 names no plugin')
  })

  it('removes legacy profile declarations before registering the runtime preset', async () => {
    const rows = [{
      options: { id: 'preset-dispatch', name: PRESET_REGISTRY_PACKAGE, config: { id: DISPATCH_PRESET_ID } },
    }]
    const remove = vi.fn(async (entry: unknown) => {
      const index = rows.indexOf(entry as (typeof rows)[number])
      if (index >= 0) rows.splice(index, 1)
    })
    const unregister = vi.fn(async () => undefined)
    const register = vi.fn(async (definition: PresetDefinition) => {
      if (rows.some(row => row.options.config.id === definition.id)) {
        throw new Error(`Duplicate agent preset: ${definition.id}`)
      }
      expect(rows).toEqual([])
      expect(definition.id).toBe(DISPATCH_PRESET_ID)
      return unregister
    })
    const { host, effects, warnings, infos } = fakeHost({
      agentPresets: { register } as AgentPresetRegistry,
      configEditor: { entries: () => rows, remove },
    })

    expect(installDispatchPreset(host, () => true)).toBe('registered')
    const disposer = await effects[0]!()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledTimes(1)
    expect(await disposer).toBe(unregister)
    expect(warnings).toEqual([])
    expect(infos.join('\n')).toContain('removed legacy agent preset declarations: preset-dispatch')
  })

  it('shares one cleanup pass when several bundled presets register together', async () => {
    const rows = [
      { options: { id: 'preset-dispatch', name: PRESET_REGISTRY_PACKAGE, config: { id: DISPATCH_PRESET_ID } } },
      { options: { id: 'preset-reverse', name: PRESET_REGISTRY_PACKAGE, config: { id: REVERSE_PRESET_ID } } },
      { options: { id: 'preset-standard', name: PRESET_REGISTRY_PACKAGE, config: { id: 'standard' } } },
    ]
    const remove = vi.fn(async (entry: unknown) => {
      const index = rows.indexOf(entry as (typeof rows)[number])
      if (index >= 0) rows.splice(index, 1)
    })
    const register = vi.fn(async (definition: PresetDefinition) => {
      if (rows.some(row => row.options.config.id === definition.id)) {
        throw new Error(`Duplicate agent preset: ${definition.id}`)
      }
      return async () => undefined
    })
    const { host, effects, warnings, infos } = fakeHost({
      agentPresets: { register } as AgentPresetRegistry,
      configEditor: { entries: () => rows, remove },
    })

    expect(installDispatchPreset(host, () => true)).toBe('registered')
    expect(installReversePreset(host, () => true)).toBe('registered')
    await Promise.all(effects.map(effect => effect()))
    expect(remove).toHaveBeenCalledTimes(2)
    expect(register).toHaveBeenCalledTimes(2)
    expect(rows.map(row => row.options.config.id)).toEqual(['standard'])
    expect(warnings).toEqual([])
    expect(infos.join('\n')).toContain('removed legacy agent preset declarations: preset-dispatch, preset-reverse')
  })

  it('probes the package the harness 0.1.7 row ships', () => {
    expect(PRESET_REGISTRY_PACKAGE).toBe('@deepseek-ai/dsh-agent-preset')
  })
})

describe('the effect body both mechanisms are wired through', () => {
  function wire(host: PresetHost, resolves: (specifier: string) => boolean): () => void {
    return installBundledPresets(host, installDispatchPreset(host, resolves))
  }

  it('copies the bundled tree and registers nothing on a generation without the mechanism', () => {
    const { host, effects, warnings } = fakeHost()

    const disposer = wire(host, () => false)
    expect(typeof disposer).toBe('function')
    expect(effects).toEqual([])
    expect(warnings).toEqual([])

    expect(existsSync(join(copiedPresetDir(), 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(join(copiedPresetDir(), 'preset.yml'))).toBe(true)
    // The legacy copy is reconciled with resolvesFromHere against the real installation,
    // not the `resolves` stub passed to installDispatchPreset. Installations shipping
    // dsh-tool-present keep the row enabled; installations lacking it get disabled: true.
    const rows = parseYaml(readFileSync(join(copiedPresetDir(), 'agent.cordis.yml'), 'utf8')) as Array<{
      id?: string
      name?: string
      disabled?: boolean
    }>
    const presentRow = rows.find(row => row.id === 'present')
    expect(presentRow?.name).toBe('@deepseek-ai/dsh-tool-present')
    expect(presentRow?.disabled === true).toBe(!resolvesFromHere('@deepseek-ai/dsh-tool-present'))
  })

  it('registers and writes nothing into the discovery root on 0.1.7 and later', async () => {
    const { registry, register, unregister } = fakeRegistry()
    const { host, effects, warnings, infos } = fakeHost({ agentPresets: registry })

    const disposer = wire(host, () => true)
    expect(existsSync(presetTargetRoot(dshHomeDir()))).toBe(false)
    expect(warnings).toEqual([])
    expect(infos).toEqual([])

    const registered = await effects[0]!()
    expect(register).toHaveBeenCalledTimes(1)
    expect(await registered).toBe(unregister)
    expect(disposer).toBeTypeOf('function')
  })

  it('sweeps retired preset directories on declaration hosts when discovery root already exists', () => {
    const root = presetTargetRoot(dshHomeDir())
    for (const retired of ['team', 'worker', 'verifier']) {
      mkdirSync(join(root, retired), { recursive: true })
      writeFileSync(join(root, retired, 'preset.yml'), 'name: old\n')
    }
    mkdirSync(join(root, 'custom'), { recursive: true })
    writeFileSync(join(root, 'custom', 'preset.yml'), 'name: keep\n')
    const { registry } = fakeRegistry()
    const { host, warnings, infos } = fakeHost({ agentPresets: registry })
    wire(host, () => true)
    expect(warnings).toEqual([])
    expect(infos.join('\n')).toContain('retired agent presets removed')
    expect(existsSync(join(root, 'team'))).toBe(false)
    expect(existsSync(join(root, 'worker'))).toBe(false)
    expect(existsSync(join(root, 'verifier'))).toBe(false)
    expect(existsSync(join(root, 'custom', 'preset.yml'))).toBe(true)
  })

  it('reports nothing when the copied tree is already current', () => {
    wire(fakeHost().host, () => false)
    const { host, warnings, infos } = fakeHost()
    wire(host, () => false)
    expect(warnings).toEqual([])
    expect(infos).toEqual([])
  })

  it('never lets a failing copy escape plugin load', () => {
    // A home that cannot hold a directory — a file where the root belongs — is
    // the read-only-home failure the sync must survive.
    const dir = mkdtempSync(join(tmpdir(), 'dsh-preset-host-'))
    tempDirs.push(dir)
    const blocker = join(dir, 'not-a-directory')
    writeFileSync(blocker, '')
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = blocker
    try {
      const { host, warnings } = fakeHost()
      expect(() => wire(host, () => false)).not.toThrow()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('agent preset sync skipped')
    } finally {
      process.env.DSH_HOME = previous
    }
  })

  it('accepts the real plugin context as its host', () => {
    // Compile-time contract for the one line src/index.ts calls this with.
    const install: (ctx: Context) => void = ctx => { wire(ctx, () => false) }
    expect(typeof install).toBe('function')
  })

  it('hands back the disposer shape ctx.effect accepts', () => {
    const install: PresetInstall = installDispatchPreset(fakeHost().host, () => false)
    expect(install).toBe('legacy')
    expect(typeof installBundledPresets(fakeHost().host, install)).toBe('function')
  })
})

describe('the persona block the declaration transcribes', () => {
  function personaBlockOf(yml: string): string {
    const lines = yml.split('\n')
    const start = lines.findIndex(line => line.trim() === 'prefix: |')
    if (start < 0) throw new Error('agent.cordis.yml carries no "prefix: |" block')
    const block: string[] = []
    for (const line of lines.slice(start + 1)) {
      if (line.trim() === '') { block.push(''); continue }
      if (!line.startsWith('      ')) break
      block.push(line.slice(6))
    }
    return block.join('\n').replace(/\n+$/, '')
  }

  function declaredPrefix(): string {
    const found = allRows().find(row => row.id === 'persona')
    const config = found?.config as { prefix?: unknown } | undefined
    if (typeof config?.prefix !== 'string') throw new Error('the declaration carries no persona prefix')
    return config.prefix.replace(/\n+$/, '')
  }

  function blockOf(yml: string, marker: string, indent: number): string {
    const ymlLines = yml.split('\n')
    const start = ymlLines.findIndex(line => line.trim() === marker)
    if (start < 0) throw new Error(`agent.cordis.yml carries no "${marker}" block`)
    const block: string[] = []
    for (const line of ymlLines.slice(start + 1)) {
      if (line.trim() === '') { block.push(''); continue }
      if (!line.startsWith(' '.repeat(indent))) break
      block.push(line.slice(indent))
    }
    return block.join('\n').replace(/\n+$/, '')
  }

  function declaredPlanModeSection(): string {
    const found = allRows().find(row => row.id === 'plan-mode')
    const config = found?.config as { section?: unknown } | undefined
    if (typeof config?.section !== 'string') throw new Error('the declaration carries no plan-mode section')
    return config.section.replace(/\n+$/, '')
  }

  it('keeps persona and plan-mode sections byte-identical between YAML and declaration', () => {
    const yml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    const prefix = declaredPrefix()
    const section = declaredPlanModeSection()
    expect(prefix.length).toBeGreaterThan(1000)
    // Heavyweight governance checklists live in on-demand `dispatch_ledger { action: "guide" }`,
    // keeping the static dispatch prefix compact (<9000 chars) for prefix-cache economy.
    expect(prefix.length).toBeLessThan(9000)
    expect(prefix).toBe(personaBlockOf(yml))
    expect(section).toBe(blockOf(yml, 'section: |', 14))
  })

  it('keeps prompt cache invariants and stays vendor-agnostic', () => {
    const prefix = declaredPrefix()
    const section = declaredPlanModeSection()
    for (const text of [prefix, section]) {
      expect(text).not.toContain('{{model}}')
      expect(text).not.toContain('{{cwd}}')
      expect(text).not.toContain('You are powered by')
      expect(text).not.toMatch(/k3\.1-pro|kimi-code|Kimi Code|gpt-5|claude-opus|deepseek-v/i)
    }
  })

  it('references required dispatch tools and execution topologies', () => {
    const prefix = declaredPrefix()
    const section = declaredPlanModeSection()
    for (const token of ['code_run', 'list_subagent_models', 'enter_plan_mode', 'leave_plan_mode', 'exit_plan_mode', 'hand_back']) {
      expect(prefix).toContain(token)
    }
    for (const topology of ['Lead-Core', 'Hybrid', 'Fan-out']) {
      expect(prefix).toContain(topology)
      expect(section).toContain(topology)
    }
    expect(prefix).not.toContain('subagentModelAuthorization')
  })

  it('ships both released and current model-selection switches in agent.cordis.yml', () => {
    const yml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(/^ {8}modelSelectionSettings: true$/mu.test(yml)).toBe(true)
    expect(/^ {8}modelSelection: true$/mu.test(yml)).toBe(true)
    expect(/^ {8}modelDiscovery: true$/mu.test(yml)).toBe(true)
  })
})

describe('the bundled files the declaration transcribes', () => {
  it('parses every shipped agent.cordis.yml as YAML', () => {
    // The harness-only `!!js` tag is stripped exactly as a YAML consumer must;
    // duplicate or orphaned keys then fail the parse instead of hiding behind
    // the persona block-slicing assertions above.
    for (const id of [DISPATCH_PRESET_ID, REVERSE_PRESET_ID, DIRECT_PRESET_ID]) {
      const yml = readFileSync(join(bundledPresetsRoot(), id, 'agent.cordis.yml'), 'utf8')
      expect(() => parseYaml(yml.replace(/!!js\s+/g, '')), id).not.toThrow()
    }
  })

  it('still ships the preset the declaration stands in for', () => {
    expect(existsSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'preset.yml'))).toBe(true)
  })
})


describe('the reverse definition', () => {
  function personaBlockOf(yml: string): string {
    const lines = yml.split('\n')
    const start = lines.findIndex(line => line.trim() === 'prefix: |')
    if (start < 0) throw new Error('the reverse preset carries no "prefix: |" block')
    const block: string[] = []
    for (const line of lines.slice(start + 1)) {
      if (line.trim() === '') { block.push(''); continue }
      if (!line.startsWith('      ')) break
      block.push(line.slice(6))
    }
    return block.join('\n').replace(/\n+$/, '')
  }

  function reversePrefix(): string {
    const row = REVERSE_PRESET.plugins.find(entry => entry.id === 'persona')
    const prefix = (row?.config as { prefix?: unknown } | undefined)?.prefix
    if (typeof prefix !== 'string') throw new Error('the reverse definition carries no persona prefix')
    return prefix.replace(/\n+$/, '')
  }

  it('carries the identity presets/reverse/preset.yml declares', () => {
    expect(REVERSE_PRESET.id).toBe('reverse')
    expect(REVERSE_PRESET_ID).toBe(REVERSE_PRESET.id)
    expect(REVERSE_PRESET.name?.trim().length).toBeGreaterThan(0)
    expect(REVERSE_PRESET.order).toBe(6)
    expect(REVERSE_PRESET.description?.trim().length).toBeGreaterThan(0)
    expect(REVERSE_PRESET.description).toContain('逆向工程')
    expect(REVERSE_PRESET.description).toContain('协议分析')
  })

  it('mounts the reverse rows and only the reverse-board tool, without time-context', () => {
    const ids = REVERSE_PRESET.plugins.map(row => row.id)
    expect(ids).toEqual([
      'persona',
      'progress-updates',
      'agent-instructions',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'tool-fs-search',
      'tool-jobs',
      'tool-cua',
      'tool-schedule',
      'skill-filesystem',
      'tool-skill',
      'compaction',
      'delegation',
      'tool-ask-user',
      'tool-todo',
      'tool-web',
      'code-mode',
      'tool-document',
      'tool-plugin-manager',
      'reverse-board',
    ])
    expect(ids).not.toContain('time-context')
    expect(REVERSE_PRESET.plugins.find(row => row.id === 'code-mode')).toEqual({
      id: 'code-mode',
      name: '@eddyskywalker/dsh-chatgpt-subscription/codemode',
      config: {
        nativeToolsOnly: true,
        compactSection: true,
        nativeTools: ['cache_warmup_result', 'reverse_board', 'structured_output', 'consult_advisor'],
      },
    })
    expect(REVERSE_PRESET.plugins.find(row => row.id === 'persona')?.config)
      .toMatchObject({ suffix: 'Your working directory is {{cwd}}.' })
    const locked = resolveReversePreset(specifier => specifier === CHILD_PRESET_SELECTION_SOURCE || specifier === WORKING_DIRECTORY_PACKAGE)
    const lockedDelegation = locked.plugins.find(row => row.id === 'delegation')
    const lockedSubagent = (lockedDelegation?.config as PresetRow[]).find(row => row.id === 'tool-subagent')
    expect(lockedSubagent?.config).toMatchObject({ agentPreset: 'reverse' })
    expect('suffix' in (locked.plugins.find(row => row.id === 'persona')?.config as Record<string, unknown>)).toBe(false)
    expect(REVERSE_PRESET.plugins.find(row => row.id === 'reverse-board')?.name)
      .toBe('@eddyskywalker/dsh-chatgpt-subscription/reverse-board')
    expect(REVERSE_PRESET.plugins.find(row => row.id === 'reverse-board')?.config)
      .toEqual({ stewardWakeSeconds: 60 })
    expect(DISPATCH_PRESET.plugins.some(row => row.id === 'reverse-board')).toBe(false)
    const delegation = REVERSE_PRESET.plugins.find(row => row.id === 'delegation')
    expect((delegation?.config as Array<{ id: string }>).map(row => row.id)).toEqual([
      'tool-subagent-control',
      'tool-subagent-list-agents',
      'tool-subagent',
      'tool-subagent-fork',
    ])
  })

  it('ships the reverse row in the bundled YAML and keeps it out of dispatch', () => {
    const reverseYml = readFileSync(join(bundledPresetsRoot(), REVERSE_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(reverseYml).toContain('- id: reverse-board')
    expect(reverseYml).toContain('stewardWakeSeconds: 60')
    const dispatchYml = readFileSync(join(bundledPresetsRoot(), DISPATCH_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(dispatchYml).not.toContain('- id: reverse-board')
  })

  it('mounts and ships five deferred reverse skills without new top-level tools', () => {
    const resolved = resolveReversePreset(() => true, { builtinSkillsDir: '/builtin/skills' })
    const skillRow = resolved.plugins.find(row => row.id === 'skill-filesystem')
    const directories = (skillRow?.config as { customSkillDirs?: string[] } | undefined)?.customSkillDirs ?? []
    expect(directories).toHaveLength(2)
    expect(directories[0]).toBe('/builtin/skills')
    expect(directories[1]).toBe(join(bundledPresetsRoot(), REVERSE_PRESET_ID, 'skills'))
    expect(existsSync(directories[1])).toBe(true)
    const reverseYml = readFileSync(join(bundledPresetsRoot(), REVERSE_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(reverseYml).toContain("@eddyskywalker/dsh-chatgpt-subscription/package.json")
    const names = ['reverse-triage', 'native-static', 'managed-mobile', 'dynamic-analysis', 'rebuild-verify']
    for (const name of names) {
      const text = readFileSync(join(bundledPresetsRoot(), REVERSE_PRESET_ID, 'skills', name, 'SKILL.md'), 'utf8')
      expect(text.charCodeAt(0)).not.toBe(0xfeff)
      const frontmatter = parseYaml(text.split('---')[1]!) as { name: string, description: string }
      expect(frontmatter.name).toBe(name)
      expect(frontmatter.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      expect(frontmatter.description.length).toBeGreaterThan(40)
      expect(text).not.toContain('Top-level:')
    }
  })

  it('uses a standalone reverse persona, not the dispatch pipeline', () => {
    const persona = reversePrefix()
    for (const section of ['## R-0 · Human Boundary', '## R-1 · Planes', '## R-2 · Graph and Evidence', '## R-3 · Frontier, Claims and Timeboxes', '## R-4 · Explicit Orthogonal Routes', '## R-5 · Acceptance Gate', '## R-6 · Locks, Handoff, Watchdog and Stop', '## R-7 · Report']) {
      expect(persona).toContain(section)
    }
    for (const forbidden of ['## R0 · Complexity Triage', '## R1 · Execution Topology', '## R-T · Blackboard Protocol', '## R9 · Plan Pipeline']) {
      expect(persona).not.toContain(forbidden)
    }
    for (const marker of ['reverse_board', 'frontier', 'claimToken', 'fencing', 'evidence', 'criteria', 'timebox', 'stop', 'Steward', 'Cell', 'Worker', 'Subworker', 'lease']) {
      expect(persona).toContain(marker)
    }
    expect(persona).toContain('never edit graph.jsonl')
    expect(persona.length).toBeLessThan(5500)
  })

  it('keeps agent.cordis.yml byte-identical to the declared persona', () => {
    const yml = readFileSync(join(bundledPresetsRoot(), REVERSE_PRESET_ID, 'agent.cordis.yml'), 'utf8')
    expect(personaBlockOf(yml)).toBe(reversePrefix())
  })

  it('declares through the same probe as the dispatch preset', () => {
    const { host } = fakeHost({ agentPresets: fakeRegistry().registry })
    expect(installReversePreset(host, () => true)).toBe('registered')
    expect(installReversePreset(fakeHost().host, () => false)).toBe('legacy')
    expect(resolveReversePreset(() => true).id).toBe('reverse')
  })

  it('mounts tool-cua with exposedTool: cua in all three presets when available and omits it on older hosts', () => {
    for (const preset of [DISPATCH_PRESET, REVERSE_PRESET, DIRECT_PRESET]) {
      expect(preset.plugins.some(row => row.id === 'tool-cua' && row.name === TOOL_CUA_PACKAGE)).toBe(true)
    }
    const withCua = [
      resolveDispatchPreset(() => true),
      resolveReversePreset(() => true),
      resolveDirectPreset(() => true),
    ]
    for (const resolved of withCua) {
      const row = resolved.plugins.find(item => item.id === 'tool-cua')
      expect(row?.name).toBe(TOOL_CUA_PACKAGE)
      expect((row?.config as { exposedTool?: string } | undefined)?.exposedTool).toBe('cua')
    }
    const withoutCua = [
      resolveDispatchPreset(spec => spec !== TOOL_CUA_PACKAGE),
      resolveReversePreset(spec => spec !== TOOL_CUA_PACKAGE),
      resolveDirectPreset(spec => spec !== TOOL_CUA_PACKAGE),
    ]
    for (const resolved of withoutCua) {
      expect(resolved.plugins.some(item => item.id === 'tool-cua')).toBe(false)
    }
  })
})
