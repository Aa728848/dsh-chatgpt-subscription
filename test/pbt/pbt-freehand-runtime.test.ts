/**
 * Deterministic property-based tests for FreeHand-inspired runtime modules:
 * scaffolding-policy, runtime-meter, polling-loop-guard, codemode error hints,
 * and context-breakdown bucket conservation.
 */
import { describe, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import { resolveScaffoldingDecision } from '../../src/host/runtime/scaffolding-policy.ts'
import { formatRuntimeMeterLine } from '../../src/host/runtime/meter/formatter.ts'
import { RuntimeMeterCollector } from '../../src/host/runtime/meter/collector.ts'
import { recordCacheWarmupUsage } from '../../src/host/runtime/cache-warmup/usage.ts'
import { PollingLoopTracker } from '../../src/host/runtime/guards/polling-loop-guard.ts'
import { actionableProgramErrorHint } from '../../src/host/runtime/codemode/error-hints.ts'
import { analyzeSessionContextBreakdown } from '../../src/host/runtime/meter/context-breakdown.ts'
import { resolveModelCapabilityTier } from '../../src/host/common/model-capability-tier.ts'
import { evaluateSessionCacheLiveness } from '../../src/host/common/cache-liveness.ts'
import { cacheActivityAt } from '../../src/host/providers/kimi-code/session-cache-state.ts'
import {
  cacheExpiryLeadWindowMs,
  effectiveSoftWatermarkRatio,
  evaluateCompactionWatermarks,
  planIdleExpiryCompaction,
} from '../../src/host/runtime/compaction-gate.ts'
import { evaluateDeferredBatchWindow } from '../../src/host/runtime/cache-warmup/deferred-batch-pruner.ts'

describe('PBT: FreeHand 启发运行时不变量', () => {
  it('scaffolding-policy: A 类硬护栏恒开启，minimal 模式下 B 类认知干预恒关闭', () => {
    const inputArb = arb.record({
      mode: arb.constantFrom('adaptive' as const, 'full' as const, 'minimal' as const),
      meterMode: arb.constantFrom('auto' as const, 'always' as const, 'off' as const),
      provider: arb.constantFrom('claude', 'kimi-code', 'deepseek-account', 'codex-chatgpt', 'unknown-provider'),
      model: arb.constantFrom('claude-opus-5-5', 'gpt-6-astra', 'deepseek-v4.1-flash', 'kimi-k3', 'unknown-model-x'),
      presetId: arb.constantFrom('dispatch', 'custom', 'reverse', 'direct', undefined),
    })

    assertProperty(inputArb, (input) => {
      const decision = resolveScaffoldingDecision(input)
      if (decision.keepHardGuards !== true) throw new Error('hard guards were disabled')
      if (input.mode === 'minimal') {
        if (decision.allowModelCognitiveCrutches || decision.allowProgressNudge || decision.allowTurnSettlementSteering) {
          throw new Error('minimal mode leaked cognitive crutch')
        }
      }
      if (input.meterMode === 'off' && decision.allowRuntimeMeter) {
        throw new Error('meter enabled when meterMode=off')
      }
      if (input.mode === 'adaptive' && input.presetId === 'direct' && decision.allowProgressNudge) {
        throw new Error('direct preset leaked progress nudge in adaptive mode')
      }
    }, { seed: 20261209, numRuns: 300 })
  })

  it('runtime-meter: 任意数值边界输出不含 NaN/Infinity/祈使规则，缺缓存时不伪造 0%', () => {
    const snapArb = arb.record({
      sessionId: arb.string({ minLength: 1, maxLength: 12 }),
      contextTokens: arb.constantFrom<number | undefined>(undefined, -5, 0, 1, 999, 15_432, 1_500_000, Number.NaN, Number.POSITIVE_INFINITY),
      contextWindow: arb.constantFrom<number | undefined>(undefined, -1, 0, 128_000, 200_000, 1_000_000, Number.NaN),
      cacheHitRatio: arb.constantFrom<number | undefined>(undefined, -0.5, 0, 0.5, 0.96, 1, 1.5, Number.NaN),
      driftCause: arb.constantFrom<string | undefined>(undefined, '', 'stable', 'first-request', 'tools', 'system'),
      step: arb.integer({ min: -2, max: 500 }),
      elapsedMs: arb.integer({ min: -100, max: 10_000_000 }),
      at: arb.integer({ min: 0, max: 100_000 }),
    })

    assertProperty(snapArb, (snap) => {
      const line = formatRuntimeMeterLine(snap)
      if (!line.startsWith('[METER | ') || !line.endsWith(']')) {
        throw new Error(`malformed meter line: ${line}`)
      }
      if (line.includes('NaN') || line.includes('Infinity') || line.includes('RULE:')) {
        throw new Error(`invalid token or directive in meter line: ${line}`)
      }
      const validRatio = typeof snap.cacheHitRatio === 'number'
        && Number.isFinite(snap.cacheHitRatio)
        && snap.cacheHitRatio >= 0
        && snap.cacheHitRatio <= 1
      if (!validRatio && line.includes('cache=')) {
        throw new Error(`fabricated cache hit ratio in meter line: ${line}`)
      }
    }, { seed: 20261210, numRuns: 300 })
  })

  it('runtime-meter: 每轮只累计最新报告后的可见输出，不把历史输出带入下一轮', () => {
    const runsArb = arb.array(arb.record({
      prompt: arb.integer({ min: 1, max: 500_000 }),
      visibleChars: arb.integer({ min: 0, max: 200_000 }),
    }), { minLength: 1, maxLength: 12 })
    let instance = 0

    assertProperty(runsArb, (runs) => {
      const sessionId = 'pbt-meter-' + String(instance++)
      const provider = 'kimi-code'
      const model = 'meter-model'
      let clock = 1000
      const collector = new RuntimeMeterCollector({
        now: () => clock,
        estimateContextTokens: () => 900_000,
      })
      const agent = { id: sessionId, options: { provider, model } }
      collector.sampleForPreStep(agent)
      for (const run of runs) {
        clock += 1
        recordCacheWarmupUsage({
          sessionId, provider, model, inputTokens: 0, cacheReadTokens: run.prompt,
          outputTokens: 10, totalTokens: run.prompt, at: clock,
        })
        collector.onToolResult(sessionId, run.visibleChars)
        clock += 1
        const expected = run.prompt + Math.floor(run.visibleChars / 3.5)
        if (collector.sampleForPreStep(agent)?.snapshot.contextTokens !== expected) {
          throw new Error('meter leaked historical output into the current context estimate')
        }
        if (collector.sampleForPreStep(agent)?.snapshot.contextTokens !== expected) {
          throw new Error('meter double-counted output without a new API usage report')
        }
      }
    }, { seed: 20261213, numRuns: 120 })
  })

  it('polling-loop-guard: 状态机槽位严格有界、终态与变化输出立即重置', () => {
    const opArb = arb.array(arb.record({
      session: arb.constantFrom('s1', 's2', 's3', 's4', 's5'),
      target: arb.constantFrom('job:1', 'job:2', 'list_agents'),
      fp: arb.constantFrom('fpA', 'fpB'),
      terminal: arb.boolean(),
      dt: arb.integer({ min: 0, max: 200_000 }),
    }), { minLength: 1, maxLength: 60 })

    assertProperty(opArb, (ops) => {
      const cap = 3
      const tracker = new PollingLoopTracker({ maxSessions: cap, repeatThreshold: 3, windowMs: 60_000 })
      let clock = 1000
      for (const op of ops) {
        clock += op.dt
        const res = tracker.observe({
          sessionId: op.session,
          toolName: 'job_output',
          targetKey: op.target,
          fingerprint: op.fp,
          terminal: op.terminal,
          at: clock,
        })
        if (tracker.size() > cap) {
          throw new Error(`session cap exceeded: ${tracker.size()} > ${cap}`)
        }
        if (op.terminal && (res.shouldHint || res.repeats !== 0)) {
          throw new Error('terminal result did not reset polling state')
        }
        if (res.shouldHint && res.repeats < 3) {
          throw new Error(`premature polling hint at repeats=${res.repeats}`)
        }
      }
    }, { seed: 20261211, numRuns: 200 })
  })

  it('codemode error-hints: 任意文本含超大噪声永不抛出且返回单行合法提示或空串', () => {
    const textArb = arb.record({
      prefix: arb.constantFrom('', 'SyntaxError: Expected unicode escape ', 'TypeError: x.split is not a function ', 'normal error '),
      noise: arb.string({ minLength: 0, maxLength: 500 }),
      kind: arb.constantFrom<string | undefined>(undefined, 'runtime', 'timeout', 'syntax'),
    })

    assertProperty(textArb, ({ prefix, noise, kind }) => {
      const hint = actionableProgramErrorHint(prefix + noise, { kind, programFormat: 'scoped-repl' })
      if (hint !== '' && !hint.startsWith('\nHint: ')) {
        throw new Error(`unexpected hint format: ${hint}`)
      }
    }, { seed: 20261212, numRuns: 200 })
  })

  it('context-breakdown: 分桶 share 恒在 [0, 1] 且非空上下文分桶守恒等于 1', () => {
    const eventsArb = arb.array(arb.record({
      kind: arb.constantFrom('user' as const, 'tool' as const, 'image' as const),
      len: arb.integer({ min: 1, max: 2000 }),
    }), { minLength: 0, maxLength: 25 })

    assertProperty(eventsArb, (items) => {
      const events = items.map((item, idx) => {
        if (item.kind === 'tool') {
          return {
            type: 'tool/result',
            seq: idx + 1,
            time: 1000 + idx,
            data: { message: { role: 'tool', toolCallId: `c${idx}`, content: [{ type: 'text', text: 'x'.repeat(item.len) }] } },
          }
        }
        if (item.kind === 'image') {
          return {
            type: 'user/message',
            seq: idx + 1,
            time: 1000 + idx,
            data: { message: { role: 'user', content: [{ type: 'image', data: 'a'.repeat(Math.min(100, item.len)) }] } },
          }
        }
        return {
          type: 'user/message',
          seq: idx + 1,
          time: 1000 + idx,
          data: { message: { role: 'user', content: [{ type: 'text', text: 'y'.repeat(item.len) }] } },
        }
      })

      const detail = analyzeSessionContextBreakdown({ id: 'pbt-ctx', events }, {})
      if (detail === undefined) throw new Error('expected detail')
      let sum = 0
      for (const bucket of detail.buckets) {
        if (!Number.isFinite(bucket.share) || bucket.share < 0 || bucket.share > 1) {
          throw new Error(`out-of-range bucket share: ${bucket.share}`)
        }
        sum += bucket.share
      }
      if (detail.totalEstimatedTokens === 0) {
        if (sum !== 0) throw new Error(`expected 0 share sum for empty context, got ${sum}`)
      } else if (Math.abs(sum - 1) > 1e-6) {
        throw new Error(`bucket share conservation violated: sum=${sum}`)
      }
    }, { seed: 20261213, numRuns: 200 })
  })

  it('model-capability-tier: 未知后缀与随机未登记 ID 永不错误继承 frontier/lightweight', () => {
    const suffixArb = arb.record({
      base: arb.constantFrom('claude-opus-5-5', 'gpt-6-astra', 'deepseek-v4.1-flash', 'gemini-3.1-pro', 'unknown'),
      extra: arb.constantFrom(':free', '-turbo-v99', '-custom-2099', '-exp-unverified', '_fork'),
      provider: arb.constantFrom('claude', 'openai', 'kimi-code', 'unknown-line'),
    })
    assertProperty(suffixArb, ({ base, extra, provider }) => {
      const tier = resolveModelCapabilityTier(base + extra, provider)
      if (tier !== undefined) {
        throw new Error(`unregistered suffixed model ${base + extra} inherited tier ${tier}`)
      }
    }, { seed: 20261214, numRuns: 200 })
  })

  it('compaction-watermarks: 扣除输出预留后软/硬水位恒不倒挂于 DSH 上限，且随 token 增长单调不降', () => {
    const rank = (status: string): number => {
      if (status === 'normal') return 0
      if (status === 'soft-milestone') return 1
      if (status === 'soft-cache-expiring') return 2
      return 3
    }
    const pairArb = arb.record({
      window: arb.constantFrom(128_000, 200_000, 262_144, 272_000, 500_000, 1_000_000),
      reservedOutput: arb.constantFrom(0, 16_384, 32_768, 64_000, 128_000, 393_216),
      t1: arb.integer({ min: 0, max: 1_200_000 }),
      t2: arb.integer({ min: 0, max: 1_200_000 }),
      softRatio: arb.constantFrom(0, 0.5, 0.6, 0.7, 0.8),
      tier: arb.constantFrom('frontier' as const, 'standard' as const, 'lightweight' as const),
      expiring: arb.boolean(),
    })
    assertProperty(pairArb, ({ window, reservedOutput, t1, t2, softRatio, tier, expiring }) => {
      const low = Math.min(t1, t2)
      const high = Math.max(t1, t2)
      const common = {
        contextWindow: window,
        reservedOutputTokens: reservedOutput,
        capabilityTier: tier,
        softRatio,
        cacheTtlMs: 25 * 60_000,
        cacheRemainingMs: expiring ? 60_000 : 1_200_000,
        compactBeforeCacheExpiry: true,
      }
      const rLow = evaluateCompactionWatermarks({ ...common, contextTokens: low })
      const rHigh = evaluateCompactionWatermarks({ ...common, contextTokens: high })
      if (rLow.effectiveCeilingTokens === undefined || rLow.effectiveCeilingTokens <= 0) {
        throw new Error(`missing effectiveCeilingTokens for window=${window}, reserved=${reservedOutput}`)
      }
      if (rLow.softThresholdTokens !== undefined && rLow.softThresholdTokens >= rLow.effectiveCeilingTokens) {
        throw new Error(`soft threshold ${rLow.softThresholdTokens} inverted past DSH ceiling ${rLow.effectiveCeilingTokens}`)
      }
      if (rLow.hardThresholdTokens !== undefined && rLow.hardThresholdTokens > rLow.effectiveCeilingTokens) {
        throw new Error(`hard threshold ${rLow.hardThresholdTokens} exceeded DSH ceiling ${rLow.effectiveCeilingTokens}`)
      }
      if (rank(rHigh.status) < rank(rLow.status)) {
        throw new Error(`watermark regressed from ${rLow.status} to ${rHigh.status} as tokens grew ${low} -> ${high}`)
      }
      const sLight = effectiveSoftWatermarkRatio(softRatio, 'lightweight')
      const sStd = effectiveSoftWatermarkRatio(softRatio, 'standard')
      const sFront = effectiveSoftWatermarkRatio(softRatio, 'frontier')
      if (!(sLight <= sStd && sStd <= sFront)) {
        throw new Error(`tier soft ratio order violated: ${sLight}, ${sStd}, ${sFront}`)
      }
    }, { seed: 20261215, numRuns: 300 })
  })

  it('custom pressure thresholds match both generations and the idle planner', () => {
    assertProperty(arb.record({
      contextWindow: arb.constantFrom(200_000, 256_000, 1_000_000),
      thresholdRatio: arb.constantFrom(0.45, 0.65, 0.85, 0.95),
      headroomTokens: arb.constantFrom(0, 32_768, 65_536),
      reservedOutputTokens: arb.integer({ min: 1, max: 115_000 }),
      deductsOutputReservation: arb.boolean(),
    }), input => {
      const headroomCap = input.contextWindow - input.headroomTokens
      const cap = Math.floor(Math.min(input.contextWindow * input.thresholdRatio,
        input.deductsOutputReservation ? headroomCap - input.reservedOutputTokens : headroomCap))
      const budget = { ...input, retainTokens: 8192, contextTokens: Math.floor(cap * 0.6), softRatio: 0.6 }
      const watermark = evaluateCompactionWatermarks(budget)
      if (watermark.effectiveCeilingTokens !== cap) throw new Error(`unexpected cap ${cap}`)
      const plan = planIdleExpiryCompaction({ ...budget, enabled: true, pendingWork: false,
        cacheAlive: true, cacheRemainingMs: 100, cacheTtlMs: 300_000 })
      if ((plan.kind === 'compact-now') !== watermark.shouldCompactAtMilestone) throw new Error('idle policy diverged')
    }, { seed: 20261217, numRuns: 200 })
  })

  it('deferred-batch-pruner: Claude/Anthropic 线路恒拒绝，热缓存且未切路由恒拒绝', () => {
    const winArb = arb.record({
      enabled: arb.boolean(),
      provider: arb.constantFrom('claude', 'claude-subscription', 'claude-api', 'anthropic', 'kimi-code', 'deepseek', 'openai'),
      cacheWarm: arb.boolean(),
      routeSwitched: arb.boolean(),
      forcedCold: arb.boolean(),
    })
    assertProperty(winArb, (input) => {
      const decision = evaluateDeferredBatchWindow(input)
      if (['claude', 'claude-subscription', 'claude-api', 'anthropic'].includes(input.provider) && decision.eligible) {
        throw new Error(`thinking-signature provider ${input.provider} was allowed into deferred batch prune`)
      }
      if (!input.enabled && decision.eligible) {
        throw new Error('disabled deferred batch pruner returned eligible')
      }
      if (input.cacheWarm && !input.routeSwitched && !input.forcedCold && decision.eligible) {
        throw new Error('warm cache session was pruned without route switch')
      }
    }, { seed: 20261216, numRuns: 250 })
  })

  it('Kimi: 续热后的冷热边界只由最近一次成功时间决定，不受旧主请求时钟或重启影响', () => {
    const ttlMs = 25 * 60_000
    const main = 1_700_000_000_000
    assertProperty(arb.record({
      count: arb.integer({ min: 0, max: 6 }),
      age: arb.integer({ min: 0, max: 2 * ttlMs }),
      restarted: arb.boolean(),
    }), ({ count, age, restarted }) => {
      const at = main + count * 20 * 60_000
      const record = { lastActiveAt: main, ...(count > 0 ? { idleWarmupSuccess: { at, count } } : {}) }
      const state = evaluateSessionCacheLiveness({
        ttl: { ttlMs, source: 'policy' }, now: at + age,
        lastActiveAt: cacheActivityAt(record, restarted ? undefined : main),
      })
      return state.remainingMs === Math.max(0, ttlMs - age) && (state.state === 'cold') === (age >= ttlMs)
    }, { seed: 20261219, numRuns: 200 })
  })

  it('cache-liveness: 固定 TTL 下随空闲时间增加严格按 warm -> expiring -> cold 单调演进，切路由恒为 cold', () => {
    const rank = (state: string): number => {
      if (state === 'warm') return 0
      if (state === 'expiring') return 1
      return 2
    }
    const caseArb = arb.record({
      ttlMs: arb.constantFrom(5 * 60_000, 25 * 60_000, 30 * 60_000, 60 * 60_000),
      age1: arb.integer({ min: 0, max: 90 * 60_000 }),
      age2: arb.integer({ min: 0, max: 90 * 60_000 }),
      routeSwitched: arb.boolean(),
    })
    assertProperty(caseArb, ({ ttlMs, age1, age2, routeSwitched }) => {
      const ttl = { ttlMs, source: 'official-provider' as const }
      const base = 1_000_000
      if (routeSwitched) {
        const res = evaluateSessionCacheLiveness({ ttl, lastActiveAt: base, now: base + age1, routeSwitched: true })
        if (res.state !== 'cold') throw new Error(`routeSwitched returned ${res.state}`)
        return
      }
      const low = Math.min(age1, age2)
      const high = Math.max(age1, age2)
      const rLow = evaluateSessionCacheLiveness({ ttl, lastActiveAt: base, now: base + low })
      const rHigh = evaluateSessionCacheLiveness({ ttl, lastActiveAt: base, now: base + high })
      if (rank(rHigh.state) < rank(rLow.state)) {
        throw new Error(`liveness regressed from ${rLow.state} to ${rHigh.state} as age grew ${low} -> ${high}`)
      }
      if (high >= ttlMs && rHigh.state !== 'cold') {
        throw new Error(`expired age ${high} >= ${ttlMs} did not report cold`)
      }
    }, { seed: 20261217, numRuns: 250 })
  })

  it('idle-expiry-watchdog: 排程延迟严格落在缓存过期前热窗内，disabled/pendingWork/未达软水位恒返回 none', () => {
    const planArb = arb.record({
      enabled: arb.boolean(),
      pendingWork: arb.boolean(),
      ttlMs: arb.constantFrom(5 * 60_000, 25 * 60_000, 30 * 60_000, 60 * 60_000),
      remainingMs: arb.integer({ min: 0, max: 60 * 60_000 }),
      tokens: arb.integer({ min: 0, max: 900_000 }),
      tier: arb.constantFrom('frontier' as const, 'standard' as const, 'lightweight' as const),
    })
    assertProperty(planArb, ({ enabled, pendingWork, ttlMs, remainingMs, tokens, tier }) => {
      const clampedRem = Math.min(remainingMs, ttlMs)
      const plan = planIdleExpiryCompaction({
        enabled,
        pendingWork,
        contextTokens: tokens,
        contextWindow: 1_000_000,
        reservedOutputTokens: 128_000,
        capabilityTier: tier,
        softRatio: 0.6,
        cacheTtlMs: ttlMs,
        cacheRemainingMs: clampedRem,
        cacheAlive: clampedRem > 0,
      })
      if ((!enabled || pendingWork || clampedRem <= 0) && plan.kind !== 'none') {
        throw new Error(`expected none when gated out, got ${plan.kind}`)
      }
      if (plan.kind === 'schedule') {
        const lead = cacheExpiryLeadWindowMs(ttlMs)
        if (plan.delayMs <= 0 || plan.delayMs >= clampedRem) {
          throw new Error(`invalid schedule delay ${plan.delayMs} for remaining ${clampedRem}`)
        }
        const remainingAtFire = clampedRem - plan.delayMs
        if (remainingAtFire <= 0 || remainingAtFire > lead) {
          throw new Error(`fire point remaining ${remainingAtFire} outside (0, ${lead}]`)
        }
      }
    }, { seed: 20261218, numRuns: 300 })
  })
})
