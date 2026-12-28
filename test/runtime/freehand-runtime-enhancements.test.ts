// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parse as parseYaml } from 'yaml'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

import {
  resolveCacheWarmupAllProviders,
  resolvePollingLoopGuardEnabled,
  resolveRuntimeMeterMode,
  resolveScaffoldingDecision,
  resolveScaffoldingMode,
} from '../../src/host/runtime/scaffolding-policy.ts'
import {
  evaluateSessionCacheLiveness,
  parseOllamaKeepAliveMs,
  resolveEffectiveCacheTtl,
} from '../../src/host/common/cache-liveness.ts'
import { KimiCacheWaitController } from '../../src/host/providers/kimi-code/cache-wait.ts'
import {
  effectiveModelCapabilityTier,
  resolveModelCapabilityTier,
} from '../../src/host/common/model-capability-tier.ts'
import {
  DEFAULT_SKIP_PROVIDERS,
  ToolResultPruner,
  formatLosslessPruneMarker,
} from '../../src/entries/tool-result-pruner.ts'
import {
  cacheExpiryLeadWindowMs,
  effectiveSoftWatermarkRatio,
  evaluateCompactionWatermarks,
  isSessionCacheWarm,
  planIdleExpiryCompaction,
  resolveCompactBeforeCacheExpiry,
  resolveCompactOnModelRequest,
  resolveCompactSoftRatio,
  resolveCompactionRouteSkipWarmCache,
  resolveDeferredBatchPruning,
  resolveDshCompactionCeiling,
} from '../../src/host/runtime/compaction-gate.ts'
import { installCompactionRoute } from '../../src/host/runtime/compaction-route/index.ts'
import {
  evaluateDeferredBatchWindow,
  installDeferredBatchPruner,
  isThinkingSignatureProtectedProvider,
  runDeferredBatchPrune,
  selectStaleToolResultSeqs,
} from '../../src/host/runtime/cache-warmup/deferred-batch-pruner.ts'
import { createCacheWarmupResultTool } from '../../src/host/runtime/cache-warmup/result-tool.ts'
import {
  METER_LARGE_TOOL_OUTPUT_CHARS,
  RUNTIME_METER_PREFIX,
  RuntimeMeterCollector,
  evaluateMeterEmission,
  formatRuntimeMeterLine,
  installRuntimeMeter,
} from '../../src/host/runtime/meter/index.ts'
import {
  analyzeSessionContextBreakdown,
  buildContextBreakdownResponse,
} from '../../src/host/runtime/meter/context-breakdown.ts'
import {
  POLLING_LOOP_PREFIX,
  PollingLoopTracker,
  extractPollingTargetKey,
  fingerprintPollingResult,
  installPollingLoopGuard,
} from '../../src/host/runtime/guards/polling-loop-guard.ts'
import { actionableProgramErrorHint } from '../../src/host/runtime/codemode/error-hints.ts'
import { buildCodemodeSectionText, createRules } from '../../src/host/runtime/codemode/rules.ts'
import { createDispatchLedgerTool } from '../../src/host/runtime/dispatch-ledger/tool.ts'
import { createDispatchLedgerCache } from '../../src/host/runtime/dispatch-ledger/guard.ts'
import { DISPATCH_GUIDES } from '../../src/host/runtime/dispatch-ledger/guides.ts'
import {
  DIRECT_PRESET,
  DIRECT_PRESET_ID,
  DISPATCH_PRESET,
  resolveDirectPreset,
} from '../../src/host/runtime/presets/agent-preset.ts'
import { DIRECT_PERSONA } from '../../src/host/runtime/presets/direct-persona.ts'
import { BUNDLED_PRESET_IDS, bundledPresetsRoot } from '../../src/host/runtime/presets/preset-sync.ts'
import { recordCacheWarmupUsage } from '../../src/host/runtime/cache-warmup/usage.ts'
import { CompactAfterTurnController } from '../../src/host/runtime/compact-after-turn/index.ts'
import {
  MILESTONE_HANDOFF_CLOSE_TAG,
  MILESTONE_HANDOFF_OPEN_TAG,
  SHIPPED_INSTRUCTION_OPENING,
  replaceCompactionInstruction,
} from '../../src/host/infra/hub/compaction-prompt.ts'

describe('WS-1: scaffolding-policy 分层退场', () => {
  it('A 类硬护栏在所有模式下恒为开启，minimal 剥离全部 B 类认知干预', () => {
    const minimal = resolveScaffoldingDecision({
      mode: 'minimal',
      meterMode: 'auto',
      provider: 'deepseek-account',
      model: 'deepseek-v4.1-flash',
    })
    expect(minimal.keepHardGuards).toBe(true)
    expect(minimal.allowModelCognitiveCrutches).toBe(false)
    expect(minimal.allowProgressNudge).toBe(false)
    expect(minimal.allowTurnSettlementSteering).toBe(false)
    expect(minimal.allowRuntimeMeter).toBe(true)
    expect(minimal.matchedModelProfile).toBe(true)

    const full = resolveScaffoldingDecision({
      mode: 'full',
      meterMode: 'off',
      presetId: 'direct',
    })
    expect(full.keepHardGuards).toBe(true)
    expect(full.allowModelCognitiveCrutches).toBe(true)
    expect(full.allowProgressNudge).toBe(true)
    expect(full.allowRuntimeMeter).toBe(false)
  })

  it('adaptive 模式下 direct 预设自动免除认知拐杖，未知/闭源模型不误判为开源画像', () => {
    const directAdaptive = resolveScaffoldingDecision({
      mode: 'adaptive',
      meterMode: 'auto',
      provider: 'claude',
      model: 'claude-opus-5-5',
      presetId: 'direct',
    })
    expect(directAdaptive.directPreset).toBe(true)
    expect(directAdaptive.matchedModelProfile).toBe(false)
    expect(directAdaptive.allowProgressNudge).toBe(false)
    expect(directAdaptive.allowModelCognitiveCrutches).toBe(false)
    expect(directAdaptive.allowRuntimeMeter).toBe(true)

    const frontierInDispatch = resolveScaffoldingDecision({
      mode: 'adaptive',
      meterMode: 'auto',
      provider: 'claude',
      model: 'claude-opus-5-5',
      presetId: 'dispatch',
    })
    expect(frontierInDispatch.matchedModelProfile).toBe(false)
    expect(frontierInDispatch.capabilityTier).toBe('frontier')
    expect(frontierInDispatch.effectiveCapabilityTier).toBe('frontier')
    expect(frontierInDispatch.allowProgressNudge).toBe(false)
    expect(frontierInDispatch.allowTurnSettlementSteering).toBe(false)
    expect(frontierInDispatch.allowModelCognitiveCrutches).toBe(false)

    const standardInDispatch = resolveScaffoldingDecision({
      mode: 'adaptive',
      meterMode: 'auto',
      provider: 'kimi-code',
      model: 'kimi-k3',
      presetId: 'dispatch',
    })
    expect(standardInDispatch.capabilityTier).toBe('standard')
    expect(standardInDispatch.allowProgressNudge).toBe(true)

    const unknownModel = resolveScaffoldingDecision({
      mode: 'adaptive',
      meterMode: 'auto',
      provider: 'custom-line',
      model: 'brand-new-model-2027',
      presetId: 'dispatch',
    })
    expect(unknownModel.capabilityTier).toBeUndefined()
    expect(unknownModel.effectiveCapabilityTier).toBe('standard')
    expect(unknownModel.allowProgressNudge).toBe(true)
  })

  it('支持 volatile 引用和裸值解析热配置', () => {
    expect(resolveScaffoldingMode({ scaffoldingMode: { get: () => 'minimal' } })).toBe('minimal')
    expect(resolveScaffoldingMode({})).toBe('adaptive')
    expect(resolveRuntimeMeterMode({ runtimeMeter: { get: () => 'always' } })).toBe('always')
    expect(resolveRuntimeMeterMode({})).toBe('auto')
    expect(resolvePollingLoopGuardEnabled({ pollingLoopGuard: { get: () => false } })).toBe(false)
    expect(resolvePollingLoopGuardEnabled({})).toBe(true)
    expect(resolveCacheWarmupAllProviders({ cacheWarmupAllProviders: { get: () => false } })).toBe(false)
    expect(resolveCacheWarmupAllProviders({})).toBe(true)
  })
})

describe('WS-2: 前缀缓存友好的尾部量化 Meter', () => {
  it('纯客观格式化：零分母或缺失缓存时不伪造 0%，不含祈使词', () => {
    const noCache = formatRuntimeMeterLine({
      sessionId: 's1',
      contextTokens: 42_500,
      contextWindow: 200_000,
      contextPercent: 21,
      step: 5,
      elapsedMs: 14_000,
      at: 1000,
    })
    expect(noCache).toBe('[METER | ctx=42.5k/200k (21%) | step=5 | turn=14s]')
    expect(noCache).not.toContain('cache=')
    expect(noCache).not.toContain('RULE:')

    const withDrift = formatRuntimeMeterLine({
      sessionId: 's2',
      contextTokens: 120_000,
      contextWindow: 1_000_000,
      contextPercent: 12,
      cacheHitRatio: 0.14,
      driftCause: 'tools',
      step: 11,
      elapsedMs: 125_000,
      at: 2000,
    })
    expect(withDrift).toBe('[METER | ctx=120k/1M (12%) | cache=14% (drift:tools) | step=11 | turn=2m5s]')
  })

  it('按台阶与大输出静默触发，并与状态锚去重', async () => {
    let clock = 10_000
    const listeners = new Map<string, (...args: any[]) => unknown>()
    const fakeHost = {
      on(event: string, listener: (...args: any[]) => unknown) {
        listeners.set(event, listener)
        return () => { listeners.delete(event) }
      },
    }
    const handle = installRuntimeMeter(fakeHost, {
      mode: () => 'auto',
      now: () => clock,
      estimateContextTokens: () => 40_000,
      resolveContextWindow: () => 200_000,
    })

    const sessionId = 'meter-test-session'
    const agent = { id: sessionId, session: { id: sessionId, header: { id: sessionId } } }
    listeners.get('session/event')?.({ id: sessionId }, { type: 'turn/start' })
    clock += 5_000

    // First pre-step crosses 15% band (20% >= 15%) -> emits one meter notice.
    const preStep = listeners.get('agent/pre-step')!
    const empty = { kind: 'enter', messages: [] }
    expect(await preStep({ agent, step: 1 }, async () => empty)).toBe(empty)
    const first = await preStep({ agent, step: 2 }, async () => ({ kind: 'enter', messages: [] })) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }
    expect(first.kind).toBe('enter')
    expect(first.messages).toHaveLength(1)
    expect(first.messages[0]!.content[0]!.text.startsWith(RUNTIME_METER_PREFIX)).toBe(true)

    // Second step inside same band without large output -> stays silent.
    clock += 2_000
    const second = await preStep({ agent }, async () => ({ kind: 'continue', messages: [] })) as { messages: unknown[] }
    expect(second.messages).toHaveLength(0)

    // Large tool output triggers next step notice.
    const postTool = listeners.get('tools/post-execute')!
    await postTool(
      { name: 'bash', agent },
      { content: [{ type: 'text', text: 'x'.repeat(METER_LARGE_TOOL_OUTPUT_CHARS) }] },
      async () => ({ kind: 'accept' }),
    )
    // If an anchor already exists on the same step, meter deduplicates and skips adding a second notice.
    const deduped = await preStep({ agent }, async () => ({
      kind: 'continue',
      messages: [{ content: [{ type: 'text', text: '[V4.1-Flash State Anchor | step=3]' }] }],
    })) as { messages: unknown[] }
    expect(deduped.messages).toHaveLength(1)

    handle.dispose()
  })

  it('LRU 上限有界且复用 cacheWarmupUsageReports', () => {
    const collector = new RuntimeMeterCollector({ now: () => 5000, maxSessions: 2 })
    recordCacheWarmupUsage({
      sessionId: 'meter-cache-s1',
      provider: 'kimi-code',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 200,
      totalTokens: 10200,
      at: 5000,
    })
    const sampled = collector.sampleForPreStep({
      id: 'meter-cache-s1',
      options: { provider: 'kimi-code' },
    })
    expect(sampled?.snapshot.cacheHitRatio).toBeCloseTo(0.9, 4)
    expect(sampled?.snapshot.contextTokens).toBe(10_000)

    collector.onTurnStart('a')
    collector.onTurnStart('b')
    collector.onTurnStart('c')
    expect(collector.size()).toBe(2)

    const offCheck = evaluateMeterEmission(sampled!.state, sampled!.snapshot, 'off')
    expect(offCheck.emit).toBe(false)
  })

  it('多轮以真实用量为基准，只追加该请求之后的输出并在压缩后作废旧基准', () => {
    let clock = 10_000
    const collector = new RuntimeMeterCollector({
      now: () => clock,
      estimateContextTokens: () => 999_999,
    })
    const sessionId = 'meter-report-growth-s1'
    const provider = 'kimi-code'
    const model = 'meter-model'
    const agent = { id: sessionId, options: { provider, model } }
    const report = (inputTokens: number, cacheReadTokens: number) => recordCacheWarmupUsage({
      sessionId, provider, model, inputTokens, cacheReadTokens,
      outputTokens: 10, totalTokens: inputTokens + cacheReadTokens, at: clock,
    })

    collector.onTurnStart(sessionId)
    // No provider usage yet: only the visible-event estimator is available.
    expect(collector.sampleForPreStep(agent)?.snapshot.contextTokens).toBe(999_999)

    clock += 1000
    report(1000, 9000)
    collector.onToolResult(sessionId, 3500)
    clock += 1000
    expect(collector.sampleForPreStep(agent)?.snapshot.contextTokens).toBe(11_000)

    clock += 1000
    report(13_000, 7000)
    collector.onToolResult(sessionId, 7000)
    clock += 1000
    const secondTurn = collector.sampleForPreStep(agent)!.snapshot
    // 20,000 measured prompt + 2,000 estimated tokens of output after that request.
    expect(secondTurn.contextTokens).toBe(22_000)
    expect(secondTurn.elapsedMs).toBe(4000)
    expect(collector.sampleForPreStep(agent)?.snapshot.contextTokens).toBe(22_000)

    clock += 1000
    collector.onCompactionEnd(sessionId)
    expect(collector.sampleForPreStep(agent)?.snapshot.contextTokens).toBe(999_999)
    clock += 1000
    report(12_000, 0)
    expect(collector.sampleForPreStep(agent)?.snapshot.contextTokens).toBe(12_000)
  })

  it('大原始结果被投影时只计最终可见预览，忽略嵌套 PTC 输出', async () => {
    let clock = 20_000
    const listeners = new Map<string, (...args: any[]) => unknown>()
    const fakeHost = {
      on(event: string, listener: (...args: any[]) => unknown) {
        listeners.set(event, listener)
        return () => { listeners.delete(event) }
      },
    }
    const sessionId = 'meter-visible-tools-s2'
    const provider = 'kimi-code'
    const model = 'meter-model'
    recordCacheWarmupUsage({
      sessionId, provider, model, inputTokens: 1000, cacheReadTokens: 9000,
      outputTokens: 10, totalTokens: 10_000, at: clock,
    })
    const handle = installRuntimeMeter(fakeHost, {
      mode: () => 'auto',
      now: () => clock,
      estimateContextTokens: () => 999_999,
      resolveContextWindow: () => 200_000,
    })
    const agent = {
      id: sessionId,
      options: { provider, model },
      session: { id: sessionId, header: { id: sessionId } },
    }
    const preStep = listeners.get('agent/pre-step')!
    const postTool = listeners.get('tools/post-execute')!
    const empty = { kind: 'continue', messages: [] }
    const raw = { content: [{ type: 'text', text: 'r'.repeat(500_000) }] }

    expect(await preStep({ agent }, async () => empty)).toBe(empty)
    await postTool({ name: 'code_run', agent }, raw, async () => ({
      kind: 'accept',
      content: [{ type: 'text', text: 'p'.repeat(700) }],
    }))
    clock += 1000
    expect(await preStep({ agent }, async () => empty)).toBe(empty)
    expect(handle.collector.latestSnapshot(sessionId)?.contextTokens).toBe(10_200)

    await postTool(
      { name: 'browser_snapshot', agent, parent: { token: 'outer-code-run' } },
      { content: [{ type: 'text', text: 'nested'.repeat(100_000) }] },
      async () => ({ kind: 'accept' }),
    )
    expect(await preStep({ agent }, async () => empty)).toBe(empty)
    expect(handle.collector.latestSnapshot(sessionId)?.contextTokens).toBe(10_200)

    await postTool({ name: 'code_run', agent }, raw, async () => ({
      kind: 'accept',
      content: [{ type: 'text', text: 'v'.repeat(20_000) }],
    }))
    clock += 1000
    const emitted = await preStep({ agent }, async () => empty) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(emitted).not.toBe(empty)
    const meterLine = emitted.messages[0]!.content[0]!.text
    expect(meterLine).toContain('ctx=15.9k/')
    expect(meterLine).toContain('cache=90%')
    expect(meterLine).toContain('step=4 | turn=2s]')

    await postTool({ name: 'code_run', agent }, raw, async () => ({
      kind: 'block',
      feedback: [{ type: 'text', text: 'b'.repeat(700) }],
    }))
    clock += 1000
    expect(await preStep({ agent }, async () => empty)).toBe(empty)
    expect(handle.collector.latestSnapshot(sessionId)?.contextTokens).toBe(16_114)
    handle.dispose()
  })
})

describe('WS-5: 高频空轮询守卫', () => {
  it('同一后台任务连续 3 次无增量读取时在尾部提示，有新输出或终态即清零', async () => {
    let clock = 1_000
    const listeners = new Map<string, (...args: any[]) => unknown>()
    const dispose = installPollingLoopGuard(
      {
        on(event: string, listener: (...args: any[]) => unknown) {
          listeners.set(event, listener)
          return () => { listeners.delete(event) }
        },
      },
      { now: () => clock, enabled: () => true },
    )
    const postTool = listeners.get('tools/post-execute')!
    const agent = { id: 'poll-s1', session: { id: 'poll-s1' } }
    const unchanged = { content: [{ type: 'text', text: '{"status":"running","stdout":""}' }] }

    const d1 = await postTool({ name: 'job_output', args: { jobId: 'job-9' }, agent }, unchanged, async () => ({ kind: 'accept', content: unchanged.content })) as { content: Array<{ text: string }> }
    expect(d1.content[0]!.text).not.toContain(POLLING_LOOP_PREFIX)

    clock += 4_000
    const d2 = await postTool({ name: 'job_output', args: { jobId: 'job-9' }, agent }, unchanged, async () => ({ kind: 'accept', content: unchanged.content })) as { content: Array<{ text: string }> }
    expect(d2.content[0]!.text).not.toContain(POLLING_LOOP_PREFIX)

    clock += 4_000
    const d3 = await postTool({ name: 'job_output', args: { jobId: 'job-9' }, agent }, unchanged, async () => ({ kind: 'accept', content: unchanged.content })) as { content: Array<{ text: string }> }
    expect(d3.content[0]!.text).toContain(POLLING_LOOP_PREFIX)
    expect(d3.content[0]!.text).toContain('unchanged x3')

    // New output resets counter.
    clock += 3_000
    const changed = { content: [{ type: 'text', text: '{"status":"running","stdout":"built 50%"}' }] }
    const d4 = await postTool({ name: 'job_output', args: { jobId: 'job-9' }, agent }, changed, async () => ({ kind: 'accept', content: changed.content })) as { content: Array<{ text: string }> }
    expect(d4.content[0]!.text).not.toContain(POLLING_LOOP_PREFIX)

    dispose()
  })

  it('识别纯 sleep 命令但不误伤普通 shell 命令', () => {
    expect(extractPollingTargetKey('bash', { command: 'sleep 10' })).toBe('bash:sleep')
    expect(extractPollingTargetKey('pwsh', { command: 'Start-Sleep -Seconds 5' })).toBe('pwsh:sleep')
    expect(extractPollingTargetKey('bash', { command: 'npm test' })).toBeUndefined()
    expect(fingerprintPollingResult([{ type: 'text', text: '{"status":"completed"}' }]).terminal).toBe(true)
    const tracker = new PollingLoopTracker({ maxSessions: 2 })
    tracker.observe({ sessionId: 's1', toolName: 'job_list', targetKey: 'job_list', fingerprint: 'a', terminal: false, at: 1 })
    tracker.observe({ sessionId: 's2', toolName: 'job_list', targetKey: 'job_list', fingerprint: 'a', terminal: false, at: 2 })
    tracker.observe({ sessionId: 's3', toolName: 'job_list', targetKey: 'job_list', fingerprint: 'a', terminal: false, at: 3 })
    expect(tracker.size()).toBe(2)
  })
})

describe('WS-3: Code Mode 报错自解释、精简段、dispatch_ledger 指南与 direct 预设', () => {
  it('actionableProgramErrorHint 精准匹配常见陷阱且对普通错误零误伤', () => {
    expect(actionableProgramErrorHint('SyntaxError: Expected unicode escape')).toContain('String.raw')
    expect(actionableProgramErrorHint('SyntaxError: Illegal return statement', { programFormat: 'scoped-repl' })).toContain('inspect(...)')
    expect(actionableProgramErrorHint('TypeError: cannot serialize undefined value')).toContain('?? null')
    expect(actionableProgramErrorHint('TypeError: r.split is not a function')).toContain('.lines[].text')
    expect(actionableProgramErrorHint('execution timed out after 30000ms', { kind: 'timeout', timeoutMaxMs: 600_000 })).toContain('600000')
    expect(actionableProgramErrorHint('AssertionError: expected 1 to be 2')).toBe('')
  })

  it('compactSection 逐字节恒定且体积远小于默认系统段', () => {
    const rules = createRules({ compactSection: true, nativeToolsOnly: true, nativeTools: ['cache_warmup_result', 'structured_output'] })
    const fullText = buildCodemodeSectionText({
      runToolName: rules.options.runToolName,
      metaTools: rules.options.metaTools,
      programFormat: 'scoped-repl',
      nativeToolsOnly: true,
      nativeTools: rules.options.nativeTools,
    })
    const compact1 = buildCodemodeSectionText({
      runToolName: rules.options.runToolName,
      metaTools: rules.options.metaTools,
      programFormat: 'scoped-repl',
      nativeToolsOnly: true,
      nativeTools: rules.options.nativeTools,
      compactSection: true,
    })
    const compact2 = buildCodemodeSectionText({
      runToolName: rules.options.runToolName,
      metaTools: rules.options.metaTools,
      programFormat: 'scoped-repl',
      nativeToolsOnly: true,
      nativeTools: rules.options.nativeTools,
      compactSection: true,
    })
    expect(compact1).toBe(compact2)
    expect(compact1.length).toBeLessThan(fullText.length * 0.45)
    expect(compact1).toContain('timeoutMs')
  })

  it('dispatch_ledger 支持按需 guide 话题下发细则', async () => {
    const tool = createDispatchLedgerTool({ cache: createDispatchLedgerCache() })
    const exec = { agent: { session: { id: 'ledger-s1', events: [] } } } as unknown as ToolRunContext
    for (const topic of ['interview', 'review', 'wayfinding'] as const) {
      const value = await tool.execute({ action: 'guide', topic } as never, exec) as unknown as Record<string, unknown>
      expect(value['action']).toBe('guide')
      expect(value['topic']).toBe(topic)
      expect(value['guide']).toBe(DISPATCH_GUIDES[topic])
    }
  })

  it('direct 随包预设与 YAML、preset.yml 对齐且常驻前缀严格满足极简预算', () => {
    expect(BUNDLED_PRESET_IDS).toContain(DIRECT_PRESET_ID)
    expect(DIRECT_PRESET.id).toBe('direct')
    expect(DIRECT_PERSONA.length).toBeLessThan(1800)

    const metaYml = parseYaml(readFileSync(join(bundledPresetsRoot(), 'direct', 'preset.yml'), 'utf8')) as Record<string, unknown>
    expect(metaYml['name']).toBe(DIRECT_PRESET.name)
    expect(metaYml['description']).toBe(DIRECT_PRESET.description)
    expect(metaYml['order']).toBe(DIRECT_PRESET.order)

    const rawAgentYml = readFileSync(join(bundledPresetsRoot(), 'direct', 'agent.cordis.yml'), 'utf8')
    expect(rawAgentYml).toContain('compactSection: true')
    expect(rawAgentYml).toContain('You operate in Direct Mode:')
    expect(rawAgentYml).not.toContain('dispatch_ledger')

    const resolved = resolveDirectPreset(() => true)
    expect(resolved.id).toBe('direct')
    const codemodeRow = resolved.plugins.find(row => row.id === 'code-mode')
    expect(codemodeRow?.config).toEqual({
      nativeToolsOnly: true,
      compactSection: true,
      nativeTools: ['cache_warmup_result', 'structured_output'],
    })

    // Budget guard on dispatch preset to prevent silent prompt bloat.
    const dispatchPersona = (DISPATCH_PRESET.plugins.find(r => r.id === 'persona')?.config as { prefix?: string } | undefined)?.prefix ?? ''
    expect(dispatchPersona.length).toBeLessThanOrEqual(18_500)
  })
})

describe('WS-4: 上下文构成分析与里程碑保留清单协同', () => {
  it('prices official 1214 images via the host and falls back without exporting the attachment', () => {
    const provider = 'deepseek-official'
    const model = 'deepseek-flash'
    const shot = { type: 'image', attachment: { id: 'raw-screenshot', width: 1080, height: 720 } }
    const session = {
      id: 'image-meter', requestHeader: () => ({ config: { provider, model } }),
      events: [
        { type: 'tool/result', data: { message: { role: 'tool', content: [shot, { ...shot, offloaded: true }] } } },
        { type: 'user/message', data: { role: 'user', content: [shot] } },
      ],
    }
    const imagePrice = (llm: unknown) => analyzeSessionContextBreakdown(session, { llm })!
    const detail = imagePrice({ imageRequestPricing: (route: string, id: string) => {
      expect([route, id]).toEqual([provider, model])
      return { priceImages: () => [{ visualTokens: 450 }, { visualTokens: 0 }, { visualTokens: 450 }] }
    } })
    expect(detail.buckets.find(bucket => bucket.kind === 'images')?.estimatedTokens).toBe(900)
    expect(detail.topTools[0]?.estimatedTokens).toBe(450)
    expect(JSON.stringify(detail)).not.toContain('raw-screenshot')
    for (const llm of [undefined, { imageRequestPricing: () => { throw new Error() } },
      { imageRequestPricing: () => ({ priceImages: () => Array(3).fill({ visualTokens: NaN }) }) }]) {
      expect(imagePrice(llm).totalEstimatedTokens).toBe(2048)
    }
    const other = { ...session, requestHeader: () => ({ config: { provider: 'qoder', model: 'deepseek-v4.1-flash-1214' } }) }
    expect(analyzeSessionContextBreakdown(other, {})?.totalEstimatedTokens).toBe(3200)
    const priced = analyzeSessionContextBreakdown(other, { llm: { imageRequestPricing: () => ({
      priceImages: (blocks: unknown[]) => {
        expect(blocks).toEqual([shot, { ...shot, offloaded: true }, shot])
        return [{ visualTokens: 1800 }, { visualTokens: 0, text: 'image' }, { visualTokens: 122 }]
      },
    }) } })!
    expect(priced.totalEstimatedTokens).toBe(1924)
    expect(priced.topTools[0]?.estimatedTokens).toBe(1802)
    expect(JSON.stringify(priced)).not.toContain('raw-screenshot')
    const misaligned = { imageRequestPricing: () => ({ priceImages: () => [{ visualTokens: 10 }] }) }
    expect(analyzeSessionContextBreakdown(other, { llm: misaligned })?.totalEstimatedTokens).toBe(3200)
  })

  it('按最近一次 compaction/end 后分桶估算并排序 Top 工具，不泄漏原文', () => {
    const secretMarker = 'SUPER_SECRET_RAW_PAYLOAD_DO_NOT_LEAK'
    const session = {
      id: 'ctx-s1',
      header: { id: 'ctx-s1', title: '重构任务', updatedAt: 5000 },
      requestHeader: () => ({ config: { provider: 'claude', model: 'claude-opus-5-5', contextWindow: 200_000 } }),
      events: [
        { type: 'user/message', seq: 1, time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: 'old before compaction' }] } } },
        { type: 'compaction/end', seq: 2, time: 2000, data: { summary: 'previous summary' } },
        { type: 'tool/call', seq: 3, time: 3000, data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'src/app.ts' }) } },
        { type: 'tool/result', seq: 4, time: 3500, data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: secretMarker + 'a'.repeat(6400) }] } } },
        { type: 'tool/call', seq: 5, time: 4000, data: { callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } },
        { type: 'tool/result', seq: 6, time: 4500, data: { message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'base64data' }] } } },
      ],
    }

    const detail = analyzeSessionContextBreakdown(session, {})
    expect(detail).toBeDefined()
    expect(detail!.topTools).toHaveLength(2)
    expect(detail!.topTools[0]!.toolName).toBe('read')
    expect(detail!.topTools[0]!.target).toBe('src/app.ts')
    expect(JSON.stringify(detail)).not.toContain(secretMarker)
    const shareSum = detail!.buckets.reduce((sum, bucket) => sum + bucket.share, 0)
    expect(shareSum).toBeCloseTo(1, 5)

    const response = buildContextBreakdownResponse({ listSessions: () => [session] })
    expect(response.selectedSessionId).toBe('ctx-s1')
    expect(response.sessions).toHaveLength(1)
  })

  it('里程碑保留清单通过 compact-after-turn 保存并只拼入最后一条压缩指令，compaction/end 后清空', () => {
    const controller = new CompactAfterTurnController({
      compactor: () => async () => ({}),
    })
    const armed = controller.setArmed('h-s1', true, 'Keep src/index.ts contract intact.')
    expect(armed.phase).toBe('armed')
    expect(armed.handoffNotes).toBe('Keep src/index.ts contract intact.')

    const originalFirst = { role: 'user', content: [{ type: 'text', text: 'earlier history' }] }
    const shippedLast = { role: 'user', content: [{ type: 'text', text: SHIPPED_INSTRUCTION_OPENING + ' ...' }] }
    const replaced = replaceCompactionInstruction([originalFirst, shippedLast], controller.handoffNotes('h-s1'))
    // Earlier message keeps reference identity so prefix cache stays intact.
    expect(replaced[0]).toBe(originalFirst)
    const lastText = replaced[1]!.content![0]!.text!
    expect(lastText).toContain(MILESTONE_HANDOFF_OPEN_TAG)
    expect(lastText).toContain('Keep src/index.ts contract intact.')
    expect(lastText).toContain(MILESTONE_HANDOFF_CLOSE_TAG)

    controller.observe({ id: 'h-s1' }, { type: 'compaction/end' })
    expect(controller.handoffNotes('h-s1')).toBeUndefined()
  })
})

describe('二期进阶闭环：能力档位、无损降级、双水位、热缓存路由保护、延迟瘦身与协同检查点', () => {
  it('精确模型能力三档严格按 2026-12 权威实测梯队查表，绝不按宽泛前缀或未知后缀盲猜', () => {
    // Frontier (passes all 4 cross-source gates): Claude 5.x + Opus 4.8, GPT Astra/Sol + 5.5, Gemini 4
    expect(resolveModelCapabilityTier('claude-fable-5-2', 'claude')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-fable-5.2', 'opendesign')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-opus-5-5', 'claude')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-opus-5-6', 'claude')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-sonnet-5-6', 'claude-api')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-opus-5-6', 'command-code')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-opus-5.6', 'relayone')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-sonnet-5.6', 'relayone')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-opus-5.5', 'opendesign')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-opus-4-8', 'claude')).toBe('frontier')
    expect(resolveModelCapabilityTier('anthropic/claude-sonnet-5-5[1m]', 'claude-api')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-6.2-astra', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-6.3-astra', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-6-astra', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-6.1-sol', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-6-sol', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-5.6-sol', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gpt-5.5', 'codex-chatgpt')).toBe('frontier')
    expect(resolveModelCapabilityTier('gemini-4-neon', 'antigravity-acp')).toBe('frontier')
    expect(resolveModelCapabilityTier('gemini-4-carbon', 'antigravity-acp')).toBe('frontier')
    expect(resolveModelCapabilityTier('gemini-4-hydrogen', 'opendesign')).toBe('standard')
    expect(resolveModelCapabilityTier('gemini-helium', 'antigravity-acp')).toBe('standard')
    expect(resolveModelCapabilityTier('gemini-helium', 'command-code')).toBe('standard')

    // Standard (AA Index v5 35-51): Terra, prior-gen 4.x/5.x, Grok 4.7, MiniMax M4, Qwen4-Max, GLM-5.4, Kimi K3.1, DeepSeek V4.1 Flash
    expect(resolveModelCapabilityTier('gpt-6.1-terra', 'codex-chatgpt')).toBe('standard')
    expect(resolveModelCapabilityTier('anthropic/claude-sonnet-4-6[1m]', 'claude-api')).toBe('standard')
    expect(resolveModelCapabilityTier('gemini-3.1-pro', 'antigravity-acp')).toBe('standard')
    expect(resolveModelCapabilityTier('grok-4.7', 'grok')).toBe('standard')
    expect(resolveModelCapabilityTier('minimax-m4', 'minimax-code')).toBe('standard')
    expect(resolveModelCapabilityTier('qwen4-max', 'qianwen-token-plan')).toBe('standard')
    expect(resolveModelCapabilityTier('glm-5.4', 'glm-coding-plan')).toBe('standard')
    expect(resolveModelCapabilityTier('k3.1-pro', 'kimi-code')).toBe('standard')
    expect(resolveModelCapabilityTier('k3.1-pro', 'other-line')).toBeUndefined()
    expect(resolveModelCapabilityTier('deepseek-v4.1-flash', 'deepseek-account')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek-v4.1-flash-1214', 'opencode-go')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek/deepseek-v4.1-flash-fast', 'opencode-zen')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek/deepseek-v4.1-flash-ultra-fast', 'opencode-zen')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek/deepseek-v4.1-flash-ultrafast', 'command-code')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek/deepseek-v4.1-flash-ultrafast', 'other-line')).toBeUndefined()
    expect(resolveModelCapabilityTier('deepseek/deepseek-v4.1-flash-ultra-fast', 'other-line')).toBeUndefined()
    expect(resolveModelCapabilityTier('deepseek/deepseek-flash', 'tencent-tokenhub')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek/deepseek-flash', 'other-line')).toBeUndefined()

    // Lightweight (AA Index v5 < 35): OpenAI Luna & mini/nano, Haiku, Flash/edge small models
    expect(resolveModelCapabilityTier('gpt-6-luna', 'codex-chatgpt')).toBe('lightweight')
    expect(resolveModelCapabilityTier('gpt-5.6-luna', 'codex-chatgpt')).toBe('lightweight')
    expect(resolveModelCapabilityTier('claude-haiku-5-5', 'claude')).toBe('lightweight')
    expect(resolveModelCapabilityTier('claude-haiku-5.5', 'opendesign')).toBe('lightweight')
    expect(resolveModelCapabilityTier('claude-haiku-4-5', 'claude')).toBe('lightweight')
    expect(resolveModelCapabilityTier('gpt-5.4-mini', 'openai')).toBe('lightweight')
    expect(resolveModelCapabilityTier('qwen4-35b-a3b', 'ollama')).toBe('lightweight')
    expect(resolveModelCapabilityTier('glm-5.3-flash', 'glm-coding-plan')).toBe('lightweight')
    expect(resolveModelCapabilityTier('muse-ember-1.0', 'opendesign')).toBe('lightweight')
    expect(resolveModelCapabilityTier('muse-ember-1.1', 'opendesign')).toBe('lightweight')

    // 禁止靠前缀或剥离未知后缀做推断
    expect(resolveModelCapabilityTier('claude-opus-99-unknown', 'claude')).toBeUndefined()
    for (const bad of ['claude-opus-5-6-fast', 'claude-opus-5-6:free', 'claude-opus-5-60', 'claude-opus-5.6:free', 'claude-sonnet-5-6-preview']) {
      expect(resolveModelCapabilityTier(bad, 'claude')).toBeUndefined()
    }
    expect(resolveModelCapabilityTier('gpt-6-astra:free', 'openai')).toBeUndefined()
    expect(resolveModelCapabilityTier('gemini-helium-latest', 'antigravity-acp')).toBeUndefined()
    expect(resolveModelCapabilityTier('gemini-4-helium', 'antigravity-acp')).toBeUndefined()
    expect(resolveModelCapabilityTier('custom-flash-model', 'custom')).toBeUndefined()
    expect(effectiveModelCapabilityTier('custom-flash-model', 'custom')).toBe('standard')
  })

  it('无损 ref:// 降级在未跳过线路上先落盘原文再替换中段，并保持幂等与失败兜底', async () => {
    expect(DEFAULT_SKIP_PROVIDERS).toContain('anthropic')
    expect(DEFAULT_SKIP_PROVIDERS).toContain('openai')
    expect(DEFAULT_SKIP_PROVIDERS).toContain('deepseek')
    expect(DEFAULT_SKIP_PROVIDERS).toContain('gemini')

    const storedPayloads: Array<{ sessionId: string; content: string; toolName?: string }> = []
    const pruner = new ToolResultPruner(new Context(), { thresholdChars: 400, headChars: 80, tailChars: 40 })
    const bigText = 'HEAD_LINE\n' + 'x'.repeat(1200) + '\nTAIL_LINE'
    const events: Record<number, { type: string; seq: number; data: Record<string, unknown> }> = {
      1: {
        type: 'tool/result',
        seq: 1,
        data: {
          name: 'bash',
          message: { role: 'tool', source: { callId: 'call-1', toolName: 'bash' }, content: [{ type: 'text', text: bigText }] },
        },
      },
      2: {
        type: 'tool/result',
        seq: 2,
        data: {
          name: 'run_code',
          message: { role: 'tool', source: { callId: 'call-2' }, content: [{ type: 'text', text: 'already has ref://s1/abc ' + 'y'.repeat(800) }] },
        },
      },
    }
    let nextSeq = 10
    const appended: Array<{ type: string; data: unknown }> = []
    const session = {
      id: 'sess-lossless',
      provider: 'unmanaged-custom',
      surface: { nodes: [1, 2] },
      eventAt: (seq: number) => events[seq],
      deriveEventMessage: (ev: { data?: unknown }) => (ev.data as { message?: unknown })?.message,
      append: (type: string, data: unknown) => {
        appended.push({ type, data })
        return { seq: nextSeq++ }
      },
    }

    const res = await pruner.pruneSessionLossless(session, {
      refStore: {
        put: async (input) => {
          storedPayloads.push(input)
          return { refId: 'ref://sess-lossless/deadbeef', sessionId: input.sessionId, digest: 'deadbeef', bytes: input.content.length, chars: input.content.length, at: 1, created: true }
        },
      },
    })
    expect(res.pruned).toHaveLength(1)
    expect(res.pruned[0]!.refId).toBe('ref://sess-lossless/deadbeef')
    expect(storedPayloads).toHaveLength(1)
    expect(storedPayloads[0]!.content).toBe(bigText)
    const replacementText = ((appended[1]!.data as { message: { content: Array<{ text: string }> } }).message.content[0]!.text)
    expect(replacementText).toContain('ref://sess-lossless/deadbeef')
    expect(replacementText).toContain('cache_warmup_result')
    expect(formatLosslessPruneMarker('ref://s/1', 100, 200)).toContain('ref://s/1')

    // 存储异常时安全回退为确定性头尾裁剪而不抛出
    const fallback = await pruner.pruneSessionLossless(session, {
      refStore: { put: async () => { throw new Error('disk full') } },
    })
    expect(fallback.pruned).toHaveLength(1)
    expect(fallback.pruned[0]!.refId).toBeUndefined()
  })

  it('双水位评估严格对齐当前与旧代 DSH 的压缩上限，绝不倒挂', () => {
    expect(resolveCompactSoftRatio({ compactSoftRatio: { get: () => 0.7 } })).toBe(0.7)
    expect(resolveCompactSoftRatio({ compactSoftRatio: { get: () => 0 } })).toBe(0)
    expect(resolveCompactSoftRatio({ compactSoftRatio: { get: () => Number.NaN } })).toBe(0.6)
    expect(resolveCompactBeforeCacheExpiry({})).toBe(true)
    expect(resolveCompactOnModelRequest({})).toBe(true)
    expect(resolveCompactOnModelRequest({ compactOnModelRequest: false })).toBe(false)
    expect(resolveCompactionRouteSkipWarmCache({})).toBe(true)
    expect(resolveDeferredBatchPruning({})).toBe(false)

    expect(effectiveSoftWatermarkRatio(0.6, 'frontier')).toBe(0.65)
    expect(effectiveSoftWatermarkRatio(0.6, 'standard')).toBe(0.6)
    expect(effectiveSoftWatermarkRatio(0.6, 'lightweight')).toBe(0.5)
    expect(cacheExpiryLeadWindowMs(25 * 60_000)).toBe(225_000)
    expect(isSessionCacheWarm(10_000, 60_000, 40_000)).toBe(true)
    expect(isSessionCacheWarm(10_000, 60_000, 80_000)).toBe(false)

    // 当前 DSH 默认口径：0.9 / 32,768，且压力上限不扣输出预留。
    expect(resolveDshCompactionCeiling({ contextWindow: 272_000, reservedOutputTokens: 128_000 })).toBe(239_232)
    expect(resolveDshCompactionCeiling({ contextWindow: 200_000, reservedOutputTokens: 64_000 })).toBe(167_232)
    expect(resolveDshCompactionCeiling({ contextWindow: 1_000_000, reservedOutputTokens: 128_000 })).toBe(900_000)
    expect(resolveDshCompactionCeiling({ contextWindow: 1_000_000, reservedOutputTokens: 393_216 })).toBe(900_000)

    // 旧代显式携带扣除规则时仍保持 0.8 / 65,536 与输出预留扣除。
    expect(resolveDshCompactionCeiling({ contextWindow: 272_000, reservedOutputTokens: 128_000, deductsOutputReservation: true })).toBe(78_464)
    expect(resolveDshCompactionCeiling({ contextWindow: 200_000, reservedOutputTokens: 64_000, deductsOutputReservation: true })).toBe(70_464)
    expect(resolveDshCompactionCeiling({ contextWindow: 1_000_000, reservedOutputTokens: 128_000, deductsOutputReservation: true })).toBe(800_000)
    expect(resolveDshCompactionCeiling({ contextWindow: 1_000_000, reservedOutputTokens: 393_216, deductsOutputReservation: true })).toBe(541_248)

    // 旧代 272K/128K 输出：上限 78,464，frontier 软水位 51,001，硬水位 74,540
    const gpt6Soft = evaluateCompactionWatermarks({
      contextTokens: 52_000,
      contextWindow: 272_000,
      reservedOutputTokens: 128_000,
      deductsOutputReservation: true,
      capabilityTier: 'frontier',
      softRatio: 0.6,
    })
    expect(gpt6Soft.effectiveCeilingTokens).toBe(78_464)
    expect(gpt6Soft.softThresholdTokens).toBe(51_001)
    expect(gpt6Soft.status).toBe('soft-milestone')

    const gpt6Hard = evaluateCompactionWatermarks({
      contextTokens: 76_000,
      contextWindow: 272_000,
      reservedOutputTokens: 128_000,
      deductsOutputReservation: true,
      capabilityTier: 'frontier',
      softRatio: 0.6,
    })
    expect(gpt6Hard.status).toBe('hard-limit')
    expect(gpt6Hard.shouldCompactImmediately).toBe(true)

    // 旧代 1M 窗 + 128K 输出（上限 800K）：440K（占上限 55%）对 lightweight(50%) 已过软水位，对 frontier(65%) 仍正常
    const light = evaluateCompactionWatermarks({
      contextTokens: 440_000,
      contextWindow: 1_000_000,
      reservedOutputTokens: 128_000,
      deductsOutputReservation: true,
      capabilityTier: 'lightweight',
      softRatio: 0.6,
    })
    expect(light.status).toBe('soft-milestone')
    expect(light.shouldCompactAtMilestone).toBe(true)

    const frontier = evaluateCompactionWatermarks({
      contextTokens: 440_000,
      contextWindow: 1_000_000,
      reservedOutputTokens: 128_000,
      deductsOutputReservation: true,
      capabilityTier: 'frontier',
      softRatio: 0.6,
    })
    expect(frontier.status).toBe('normal')

    // 软水位之上且缓存剩余 2 分钟 (< 225s 提前窗) → 触发缓存到期前顺手压缩
    const expiring = evaluateCompactionWatermarks({
      contextTokens: 500_000,
      contextWindow: 1_000_000,
      reservedOutputTokens: 128_000,
      deductsOutputReservation: true,
      capabilityTier: 'standard',
      softRatio: 0.6,
      cacheTtlMs: 25 * 60_000,
      cacheRemainingMs: 120_000,
      compactBeforeCacheExpiry: true,
    })
    expect(expiring.status).toBe('soft-cache-expiring')
    expect(expiring.shouldCompactBeforeExpiry).toBe(true)
    expect(expiring.shouldCompactImmediately).toBe(false)

    // Meter 格式化在压缩上限显著小于总窗口时客观展示 cap 与 win
    const capLine = formatRuntimeMeterLine({
      sessionId: 's-cap',
      contextTokens: 52_000,
      contextWindow: 272_000,
      reservedOutputTokens: 128_000,
      compactionCeiling: 78_464,
      step: 4,
      elapsedMs: 12_000,
      at: 1000,
    })
    expect(capLine).toBe('[METER | ctx=52k/78.5k cap (66%, win=272k) | step=4 | turn=12s]')
  })

  it('热缓存压缩路由保护在原缓存仍热时跳过异构改派，缓存变冷后再改派', async () => {
    let listener: ((options: Record<string, unknown>, next: () => AsyncIterable<{ type: string }>) => AsyncIterable<{ type: string }>) | undefined
    let warm = true
    let reroutedCalls = 0
    const handle = installCompactionRoute(
      {
        on: (_event, fn) => {
          listener = fn as never
          return () => undefined
        },
      },
      {
        readTarget: () => ({ provider: 'deepseek-account', model: 'deepseek-v4.1-flash' }),
        skipWhenOriginCacheWarm: () => true,
        isOriginCacheWarm: () => warm,
        now: () => 5000,
        stream: async function* () {
          reroutedCalls += 1
          yield { type: 'text' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    )!

    const nextStream = async function* () {
      yield { type: 'origin' }
    }
    const warmChunks: string[] = []
    for await (const chunk of listener!({ purpose: 'compaction', provider: 'kimi-code', model: 'k3', sessionId: 's1' }, nextStream)) {
      warmChunks.push(chunk.type)
    }
    expect(warmChunks).toEqual(['origin'])
    expect(reroutedCalls).toBe(0)
    expect(handle.status()).toEqual({ kind: 'skipped', at: 5000, reason: 'origin-cache-warm' })

    warm = false
    const coldChunks: string[] = []
    for await (const chunk of listener!({ purpose: 'compaction', provider: 'kimi-code', model: 'k3', sessionId: 's1' }, nextStream)) {
      coldChunks.push(chunk.type)
    }
    expect(coldChunks).toEqual(['text', 'finish'])
    expect(reroutedCalls).toBe(1)
    expect(handle.status()?.kind).toBe('routed')
  })

  it('批量延迟瘦身严格排除 Claude/Anthropic 线路、跳过热缓存，冷窗口下仅瘦身陈旧结果并保留最近 2 轮', async () => {
    expect(isThinkingSignatureProtectedProvider('claude')).toBe(true)
    expect(isThinkingSignatureProtectedProvider('claude-subscription')).toBe(true)
    expect(isThinkingSignatureProtectedProvider('claude-api')).toBe(true)
    expect(isThinkingSignatureProtectedProvider('anthropic')).toBe(true)
    expect(isThinkingSignatureProtectedProvider('kimi-code')).toBe(false)

    expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'claude-subscription', cacheWarm: false })).toEqual({
      eligible: false,
      reason: 'thinking-signature-protected',
    })
    expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'kimi-code', cacheWarm: true })).toEqual({
      eligible: false,
      reason: 'cache-still-warm',
    })
    expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'glm-coding-plan', hasKnownTtl: false, cacheWarm: false })).toEqual({
      eligible: false,
      reason: 'unknown-cache-ttl',
    })
    expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'glm-coding-plan', hasKnownTtl: false, cacheWarm: false, routeSwitched: true })).toEqual({
      eligible: true,
      reason: 'route-switched',
    })
    expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'kimi-code', cacheWarm: true, routeSwitched: true })).toEqual({
      eligible: true,
      reason: 'route-switched',
    })

    const pruner = new ToolResultPruner(new Context(), { thresholdChars: 300, headChars: 60, tailChars: 30 })
    const makeEv = (seq: number) => ({
      type: 'tool/result',
      seq,
      data: { message: { role: 'tool', source: { callId: `c${seq}` }, content: [{ type: 'text', text: `R${seq}:` + 'z'.repeat(800) }] } },
    })
    const events: Record<number, ReturnType<typeof makeEv>> = { 1: makeEv(1), 2: makeEv(2), 3: makeEv(3), 4: makeEv(4) }
    let nextSeq = 20
    const session = {
      id: 'sess-defer',
      provider: 'kimi-code',
      surface: { nodes: [1, 2, 3, 4] },
      eventAt: (seq: number) => events[seq],
      deriveEventMessage: (ev: { data?: unknown }) => (ev.data as { message?: unknown })?.message,
      append: () => ({ seq: nextSeq++ }),
    }
    expect([...selectStaleToolResultSeqs(session, 2)]).toEqual([1, 2])

    const claudeOutcome = await runDeferredBatchPrune(pruner, session, {
      enabled: true,
      provider: 'claude',
      sessionId: 'sess-defer',
      cacheWarm: false,
    })
    expect(claudeOutcome.eligible).toBe(false)
    expect(claudeOutcome.pruned).toHaveLength(0)

    const coldOutcome = await runDeferredBatchPrune(pruner, session, {
      enabled: true,
      provider: 'kimi-code',
      sessionId: 'sess-defer',
      cacheWarm: false,
      refStore: {
        put: async (input) => ({ refId: `ref://${input.sessionId}/hash`, sessionId: input.sessionId, digest: 'hash', bytes: input.content.length, chars: input.content.length, at: 1, created: true }),
      },
    })
    expect(coldOutcome.eligible).toBe(true)
    expect(coldOutcome.reason).toBe('cache-cold')
    expect(coldOutcome.pruned.map(p => p.originalSeq)).toEqual([1, 2])
    expect(coldOutcome.pruned.every(p => p.refId === 'ref://sess-defer/hash')).toBe(true)
  })

  it('cache_warmup_result 复用静态入口支持 action: "checkpoint" 且日志绝不泄露交接正文', async () => {
    const logged: Array<Record<string, unknown>> = []
    const controller = new CompactAfterTurnController({ compactor: () => async () => ({}) })
    const tool = createCacheWarmupResultTool({
      provider: 'kimi-code',
      routeOf: () => ({ provider: 'openai', sessionId: 'sess-cp' }),
      store: () => undefined,
      onCheckpoint: ({ sessionId, arm, handoffNotes }) => {
        const next = controller.setArmed(sessionId, arm, handoffNotes)
        return { armed: next.phase === 'armed', ...(next.handoffNotes === undefined ? {} : { handoffNotes: next.handoffNotes }) }
      },
      log: (ev) => { logged.push(ev as unknown as Record<string, unknown>) },
    })

    const secretNote = 'SECRET_HANDOFF_BODY: preserve src/host/runtime/compaction-gate.ts'
    const armedRes = await tool.execute(
      { action: 'checkpoint', handoffNotes: secretNote, armCompaction: true },
      {} as never,
    ) as { ok: boolean; armed?: boolean; notesChars?: number }
    expect(armedRes.ok).toBe(true)
    expect(armedRes.armed).toBe(true)
    expect(armedRes.notesChars).toBe(secretNote.length)
    expect(controller.handoffNotes('sess-cp')).toBe(secretNote)
    expect(logged.some(entry => entry.event === 'checkpoint')).toBe(true)
    expect(JSON.stringify(logged)).not.toContain('SECRET_HANDOFF_BODY')

    const disarmedRes = await tool.execute(
      { action: 'checkpoint', armCompaction: false },
      {} as never,
    ) as { ok: boolean; armed?: boolean }
    expect(disarmedRes.ok).toBe(true)
    expect(disarmedRes.armed).toBe(false)
    expect(controller.state('sess-cp').phase).toBe('off')

    // page 缺少 refId 返回稳定 BAD_ARGUMENT
    const kimiTool = createCacheWarmupResultTool({
      provider: 'kimi-code',
      routeOf: () => ({ provider: 'kimi-code', sessionId: 'sess-cp' }),
      store: () => undefined,
    })
    const missingRef = await kimiTool.execute({ action: 'page' }, {} as never) as { ok: boolean; error?: { code: string } }
    expect(missingRef.ok).toBe(false)
    expect(missingRef.error?.code).toBe('BAD_ARGUMENT')
  })

  it('context-breakdown 补充输出模型能力档位、DSH 实际压缩上限与双水位状态', () => {
    const session = {
      id: 'ctx-tier-1',
      requestHeader: () => ({ config: { provider: 'codex-chatgpt', model: 'gpt-6.1-sol', contextWindow: 272_000, maxTokens: 128_000 } }),
      events: [
        // 176_000 chars / 3.2 = 55_000 tokens; current DSH ceiling = 239_232 (~23%, below the frontier soft watermark)
        { type: 'user/message', seq: 1, time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: 'a'.repeat(176_000) }] } } },
      ],
    }
    const detail = analyzeSessionContextBreakdown(session, { softRatio: () => 0.6 })
    expect(detail?.summary.capabilityTier).toBe('frontier')
    expect(detail?.summary.reservedOutputTokens).toBe(128_000)
    expect(detail?.summary.compactionCeiling).toBe(239_232)
    expect(detail?.summary.compactionPercent).toBe(23)
    expect(detail?.summary.watermarkStatus).toBe('normal')
  })

  it('多源有效 TTL 解析覆盖官方保底、Ollama keep_alive、聚合网关按模型参考与命中率自感知', () => {
    // 1. Ollama OLLAMA_KEEP_ALIVE 解析
    expect(parseOllamaKeepAliveMs(undefined)).toBe(5 * 60_000)
    expect(parseOllamaKeepAliveMs('30m')).toBe(30 * 60_000)
    expect(parseOllamaKeepAliveMs('1h30m')).toBe(90 * 60_000)
    expect(parseOllamaKeepAliveMs('120')).toBe(120_000)
    expect(parseOllamaKeepAliveMs('-1')).toBe('infinite')
    expect(parseOllamaKeepAliveMs('0')).toBe(0)
    expect(parseOllamaKeepAliveMs('invalid')).toBe(5 * 60_000)

    // 2. 官方 TTL、DSH 内置线别名与聚合网关按模型参考
    expect(resolveEffectiveCacheTtl({ provider: 'codex-chatgpt', model: 'gpt-6-astra' })).toEqual({
      ttlMs: 30 * 60_000,
      source: 'official-provider',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'chatgpt-api', model: 'gpt-6.3-astra' })).toEqual({
      ttlMs: 30 * 60_000,
      source: 'official-provider',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'openai', model: 'gpt-5.4' })).toEqual({
      ttlMs: 5 * 60_000,
      source: 'official-provider',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'anthropic', model: 'claude-opus-5-5' })).toEqual({
      ttlMs: 5 * 60_000,
      source: 'official-provider',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'anthropic', model: 'claude-opus-5-5', recordedTtlMs: 60 * 60_000 })).toEqual({
      ttlMs: 60 * 60_000,
      source: 'recorded',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'kimi', model: 'kimi-k3' }).ttlMs).toBe(25 * 60_000)
    expect(resolveEffectiveCacheTtl({ provider: 'minimax', model: 'MiniMax-M4' }).ttlMs).toBe(30 * 60_000)
    expect(resolveEffectiveCacheTtl({ provider: 'gemini', model: 'gemini-4-carbon' }).ttlMs).toBe(60 * 60_000)
    expect(resolveEffectiveCacheTtl({ provider: 'alibaba-token-plan', model: 'qwen4-max' }).ttlMs).toBe(5 * 60_000)
    expect(resolveEffectiveCacheTtl({ provider: 'ollama', env: { OLLAMA_KEEP_ALIVE: '-1' } })).toEqual({
      infinite: true,
      source: 'ollama-keep-alive',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'copilot', model: 'claude-sonnet-5-5' })).toEqual({
      ttlMs: 5 * 60_000,
      source: 'gateway-model',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'relayone', model: 'openai/gpt-6.1-sol' })).toEqual({
      ttlMs: 30 * 60_000,
      source: 'gateway-model',
    })
    // DeepSeek 磁盘 LRU 与 GLM 动态缓存不硬猜固定 TTL
    expect(resolveEffectiveCacheTtl({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }).source).toBe('unknown')
    expect(resolveEffectiveCacheTtl({ provider: 'glm-coding-plan', model: 'glm-5.4' }).source).toBe('unknown')

    // 3. 双轨冷热自感知：动态 LRU 线路按真实命中率识别热态与提前淘汰
    const unknownTtl = resolveEffectiveCacheTtl({ provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    expect(evaluateSessionCacheLiveness({
      ttl: unknownTtl,
      now: 100_000,
      latestHitRatio: 0.91,
      latestPromptTokens: 20_000,
    })).toEqual({ state: 'warm', reason: 'observed-warm-hit' })

    expect(evaluateSessionCacheLiveness({
      ttl: unknownTtl,
      now: 100_000,
      previousHitRatio: 0.88,
      latestHitRatio: 0.08,
      latestPromptTokens: 20_000,
    })).toEqual({ state: 'cold', reason: 'observed-miss-drop' })

    // 即使在已知 TTL 内，若服务端真实命中率暴跌也立刻识别为提前失效
    expect(evaluateSessionCacheLiveness({
      ttl: { ttlMs: 60 * 60_000, source: 'official-provider' },
      lastActiveAt: 90_000,
      now: 100_000,
      previousHitRatio: 0.9,
      latestHitRatio: 0.1,
      latestPromptTokens: 30_000,
    }).state).toBe('cold')
  })

  it('等待缓存续热支持扩展至所有有效 TTL > 5 分钟的其他线路，自动跳过 5 分钟短档与显式禁用', () => {
    let now = 1_000_000
    let lastActiveAt = now
    const timers: Array<{ delayMs: number; fn: () => void }> = []
    const steered: unknown[] = []
    const makeController = (overrides?: Record<string, { waitWarmup?: boolean }>) => new KimiCacheWaitController({
      warmup: true,
      ...(overrides === undefined ? {} : { overrides }),
      now: () => now,
      timer: {
        set: (fn, delayMs) => {
          const entry = { delayMs, fn }
          timers.push(entry)
          return entry
        },
        clear: () => undefined,
      },
      agents: { get: () => ({ id: 'parent', steer: (msg) => { steered.push(msg) } }) },
      activity: () => ({ lastActiveAt, totalTokens: 50_000 }),
      resolveFallbackWaitPolicy: (_session, provider, model) => {
        const effective = resolveEffectiveCacheTtl({ provider, model })
        if (effective.infinite === true || effective.ttlMs === undefined || effective.ttlMs <= 5 * 60_000) {
          return undefined
        }
        return { ttlMs: effective.ttlMs, waitJobs: true }
      },
    })

    // 1. Codex GPT-6 (30m TTL) -> 在第 25m 排程续热，到期触发 steer
    const codexCtrl = makeController()
    const codexSession = {
      id: 'parent',
      requestHeader: () => ({ config: { provider: 'codex-chatgpt', model: 'gpt-6-astra' } }),
    }
    codexCtrl.observe(codexSession, { type: 'subagent/catalog', data: { childId: 'child-1' } })
    codexCtrl.observe(codexSession, { type: 'turn/end' })
    expect(timers).toHaveLength(1)
    expect(timers[0]!.delayMs).toBe(25 * 60_000)
    now += 25 * 60_000
    timers[0]!.fn()
    expect(steered).toHaveLength(1)

    // 2. 聚合网关 Copilot 跑 GPT-6.1 Sol (30m TTL) -> 支持后台任务续热
    timers.length = 0
    lastActiveAt = now
    const copilotCtrl = makeController()
    const copilotSession = {
      id: 'parent',
      requestHeader: () => ({ config: { provider: 'copilot', model: 'gpt-6.1-sol' } }),
    }
    copilotCtrl.observe(copilotSession, { type: 'job/registered', data: { jobId: 'job-1' } })
    copilotCtrl.observe(copilotSession, { type: 'turn/end' })
    expect(timers).toHaveLength(1)
    expect(timers[0]!.delayMs).toBe(25 * 60_000)

    // 3. 5 分钟短档（OpenAI GPT-5.4）与无固定 TTL（DeepSeek）自动不排程
    timers.length = 0
    const shortCtrl = makeController()
    const shortSession = {
      id: 'parent',
      requestHeader: () => ({ config: { provider: 'openai', model: 'gpt-5.4' } }),
    }
    shortCtrl.observe(shortSession, { type: 'subagent/catalog', data: { childId: 'child-2' } })
    shortCtrl.observe(shortSession, { type: 'turn/end' })
    expect(timers).toHaveLength(0)

    // 4. 显式 overrides.waitWarmup = false 严格禁止回退续热
    timers.length = 0
    const disabledCtrl = makeController({ 'codex-chatgpt': { waitWarmup: false } })
    disabledCtrl.observe(codexSession, { type: 'subagent/catalog', data: { childId: 'child-3' } })
    disabledCtrl.observe(codexSession, { type: 'turn/end' })
    expect(timers).toHaveLength(0)
  })

  it('闲置临期看门狗：回合结束不打断连续追问，新回合立即撤钟，真正闲置到期前趁热压缩一次', async () => {
    let now = 1_000_000
    let lastActiveAt = now
    let contextTokens = 160_000 // GPT-6 272K/128K -> current DSH ceiling 239,232, frontier soft watermark 155,500
    let enabled = true
    let compacted = 0
    const activeTimers = new Map<number, { delayMs: number; fn: () => void }>()
    let nextTimerId = 1

    const controller = new CompactAfterTurnController({
      compactor: () => async () => {
        compacted += 1
        contextTokens = 10_000
        return { compacted: true }
      },
      now: () => now,
      defer: (task) => { task() },
      timer: {
        set: (fn, delayMs) => {
          const id = nextTimerId++
          activeTimers.set(id, { delayMs, fn })
          return id
        },
        clear: (handle) => { activeTimers.delete(handle as number) },
      },
      idleExpiryPolicy: () => {
        const ttlMs = 5 * 60_000
        const remainingMs = Math.max(0, ttlMs - (now - lastActiveAt))
        return planIdleExpiryCompaction({
          enabled,
          pendingWork: false,
          contextTokens,
          contextWindow: 272_000,
          reservedOutputTokens: 128_000,
          capabilityTier: 'frontier',
          softRatio: 0.6,
          cacheTtlMs: ttlMs,
          cacheRemainingMs: remainingMs,
          cacheAlive: remainingMs > 0,
        })
      },
    })

    const agent = { id: 'a1', session: { id: 's-idle' } }
    // 1. 回合刚结束（剩余 5m）：不立即压，挂起 4 分钟后的一次性看门狗
    controller.observe({ id: 's-idle' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    controller.onStatus(agent, 'idle')
    await Promise.resolve()
    expect(compacted).toBe(0)
    expect(activeTimers.size).toBe(1)
    expect([...activeTimers.values()][0]!.delayMs).toBe(4 * 60_000)

    // 2. 用户 30 秒后追问（turn/start）-> 闹钟立刻撤掉，零打扰
    now += 30_000
    controller.observe({ id: 's-idle' }, { type: 'turn/start' })
    controller.onStatus(agent, 'running')
    expect(activeTimers.size).toBe(0)
    expect(compacted).toBe(0)

    // 3. 第二轮结束，用户真的切出去 4 分钟 -> 看门狗醒来趁最后 1 分钟热缓存压缩一次
    lastActiveAt = now
    controller.observe({ id: 's-idle' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    controller.onStatus(agent, 'idle')
    await Promise.resolve()
    expect(activeTimers.size).toBe(1)
    const [timerId, entry] = [...activeTimers.entries()][0]!
    activeTimers.delete(timerId)
    now += entry.delayMs
    entry.fn()
    await Promise.resolve()
    await Promise.resolve()
    expect(compacted).toBe(1)
    expect(activeTimers.size).toBe(0)

    // 4. 新回合再次越过软水位才排程；中途关开关后即使到点醒来也会二次复核放弃
    contextTokens = 160_000
    lastActiveAt = now
    controller.observe({ id: 's-idle' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    controller.onStatus(agent, 'idle')
    await Promise.resolve()
    expect(activeTimers.size).toBe(1)
    enabled = false
    const [timerId2, entry2] = [...activeTimers.entries()][0]!
    activeTimers.delete(timerId2)
    now += entry2.delayMs
    entry2.fn()
    await Promise.resolve()
    await Promise.resolve()
    expect(activeTimers.size).toBe(0)
    expect(compacted).toBe(1)
  })

  it('边界与竞态回归：无损标记位数进位、看门狗重排上限与用户输入抢占、延迟瘦身串行前置于流式、压缩后清空陈旧水位快照', async () => {
    // 1. 无损标记在 head+tail 缩减引发 omitted 位数进位（如 999 -> 1005）时仍稳定满足 <= thresholdChars
    const tightPruner = new ToolResultPruner(new Context(), { thresholdChars: 240, headChars: 90, tailChars: 90 })
    for (const totalLen of [1170, 1179, 1180, 1185, 250, 241]) {
      const result = tightPruner.pruneContentWithRef([{ type: 'text', text: 'x'.repeat(totalLen) }], 'ref://sess-1/abcdef0123456789')
      expect(result).not.toBeNull()
      expect(tightPruner.measureContent(result!)).toBeLessThanOrEqual(240)
      expect(tightPruner.measureContent(result!)).toBeLessThan(totalLen)
    }

    // 2. 聚合网关 gpt-5.5 遵循 1h 官方缓存档；超长 OLLAMA_KEEP_ALIVE 安全回退 5m
    expect(resolveEffectiveCacheTtl({ provider: 'relayone', model: 'openai/gpt-5.5' })).toEqual({
      ttlMs: 60 * 60_000,
      source: 'gateway-model',
    })
    expect(parseOllamaKeepAliveMs('1s'.repeat(40))).toBe(5 * 60_000)

    // 3. 看门狗重排有界终止（防止异常静止时钟死循环）+ 用户输入抢占时不设 autoDeferred 强压
    const timers: Array<{ id: number; fn: () => void }> = []
    let nextId = 1
    let compacted = 0
    let hasInput = false
    const skewedController = new CompactAfterTurnController({
      compactor: () => async () => { compacted += 1; return { compacted: true } },
      pendingInput: () => hasInput,
      defer: (fn) => { fn() },
      timer: {
        set: (fn) => {
          const id = nextId++
          timers.push({ id, fn })
          return id
        },
        clear: (handle) => {
          const idx = timers.findIndex(t => t.id === handle)
          if (idx >= 0) timers.splice(idx, 1)
        },
      },
      // 模拟异常时钟始终返回 schedule
      idleExpiryPolicy: () => ({ kind: 'schedule', delayMs: 1000 }),
    })
    const skewedAgent = { id: 'a-skew', session: { id: 's-skew' } }
    skewedController.observe({ id: 's-skew' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    skewedController.onStatus(skewedAgent, 'idle')
    await Promise.resolve()
    // 初始 1 次 + 最多 3 次顺延重排 = 4 次触发后自动停止
    let fires = 0
    while (timers.length > 0 && fires < 10) {
      const next = timers.shift()!
      fires += 1
      next.fn()
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(fires).toBe(4)
    expect(timers).toHaveLength(0)

    // 到点恰好遇到用户新消息（hasInput = true）-> 静默放弃，且不污染 autoDeferred
    hasInput = true
    const preemptController = new CompactAfterTurnController({
      compactor: () => async () => { compacted += 1; return { compacted: true } },
      pendingInput: () => hasInput,
      defer: (fn) => { fn() },
      idleExpiryPolicy: () => ({ kind: 'compact-now' }),
    })
    const preemptAgent = { id: 'a-pre', session: { id: 's-pre' } }
    preemptController.observe({ id: 's-pre' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    preemptController.onStatus(preemptAgent, 'idle')
    await Promise.resolve()
    expect(compacted).toBe(0)
    // 没有被置为 deferred，后续仅状态抖动不会凭空触发压缩
    hasInput = false
    preemptController.onStatus(preemptAgent, 'idle')
    await Promise.resolve()
    expect(compacted).toBe(0)

    // 4. 延迟瘦身先完成瘦身再打开流（无流式并发写竞争），且丢弃未迭代的 generator 不锁死 inFlight
    let streamListener: ((req: unknown, next: () => unknown) => unknown) | undefined
    const order: string[] = []
    let now = 1_000_000
    const disposeDefer = installDeferredBatchPruner(
      {
        on: (_ev, fn) => {
          streamListener = fn as (req: unknown, next: () => unknown) => unknown
          return () => undefined
        },
      },
      {
        enabled: () => true,
        getSession: () => ({
          id: 's-stream',
          provider: 'kimi-code',
          surface: { nodes: [1, 2, 3] },
          eventAt: (seq) => ({
            type: 'tool/result',
            seq,
            data: { message: { role: 'tool', source: { callId: `c${seq}` }, content: [{ type: 'text', text: 'z'.repeat(600) }] } },
          }),
          deriveEventMessage: (ev) => (ev.data as { message?: unknown })?.message as never,
          append: () => ({ seq: 99 }),
        }),
        getPruner: () => ({
          pruneSessionLossless: async () => {
            order.push('pruned')
            return { pruned: [{ originalSeq: 1, replacementSeq: 99, callId: 'c1', charsBefore: 600, charsAfter: 100 }], charsRemoved: 500 }
          },
        }),
        getRefStore: () => undefined,
        cacheTtlMs: () => 5 * 60_000,
        lastActiveAt: () => now - 10 * 60_000,
        now: () => now,
      },
    )
    // 先登记活跃路由，再丢弃一个未迭代的冷窗 generator，验证不锁死后续请求
    streamListener!({ provider: 'kimi-code', model: 'k3', sessionId: 's-stream' }, () => 'init')
    now += 10 * 60_000
    void streamListener!({ provider: 'kimi-code', model: 'k3', sessionId: 's-stream' }, async function* () { yield 'unused' })
    const iter = streamListener!(
      { provider: 'kimi-code', model: 'k3', sessionId: 's-stream' },
      async function* () {
        order.push('stream')
        yield 'chunk'
      },
    ) as AsyncIterable<string>
    const out: string[] = []
    for await (const chunk of iter) out.push(chunk)
    expect(out).toEqual(['chunk'])
    expect(order).toEqual(['pruned', 'stream'])
    disposeDefer()

    // 5. RuntimeMeterCollector.onCompactionEnd 清空压缩前陈旧 token 计数，保留路由与窗口上限元信息
    const collector = new RuntimeMeterCollector({
      now: () => 50_000,
      estimateContextTokens: () => 65_000,
      resolveContextWindow: () => 272_000,
      resolveReservedOutputTokens: () => 128_000,
    })
    const meterAgent = {
      session: { id: 's-meter', requestHeader: () => ({ config: { provider: 'codex-chatgpt', model: 'gpt-6.1-sol' } }) },
    }
    collector.sampleForPreStep(meterAgent)
    expect(collector.latestSnapshot('s-meter')?.contextTokens).toBe(65_000)
    collector.onCompactionEnd('s-meter')
    const afterCompact = collector.latestSnapshot('s-meter')
    expect(afterCompact?.contextTokens).toBeUndefined()
    expect(afterCompact?.contextPercent).toBeUndefined()
    expect(afterCompact?.model).toBe('gpt-6.1-sol')
    expect(afterCompact?.contextWindow).toBe(272_000)
  })
})
