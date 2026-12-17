/**
 * Property-based & structural tests for runtime guards and policies:
 * open-models identity/discipline/observation-guard, deepseek-v41-flash
 * goal-intake/state-anchor/observation-tagger/reasoning-seed, subagent model
 * authorization & route audit, cache-wait & cache-warmup projection,
 * compaction-gate, advisor tool-visibility, codemode transport/discovery,
 * no-answer-resume, progress-updates nudge, presets & preset-sync,
 * compaction-prompt, plan-mode / plan-mode-pipeline, tool-result-pruner,
 * and widget-board line-quota normalizers.
 */
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import {
  bareOpenModelId,
  isAnyOpenModelFamily,
  matchOpenModelFamily,
} from '../../src/host/runtime/open-models/identity.ts'
import { OPEN_MODEL_DISCIPLINE_ORDER } from '../../src/host/runtime/open-models/discipline.ts'
import { OPEN_MODEL_PROFILES } from '../../src/host/runtime/open-models/profiles.ts'
import { classifyTrailingQuestion } from '../../src/host/runtime/turn-settlement/index.ts'
import { buildChatRequest as buildWorkBuddyChatRequest } from '../../src/host/providers/workbuddy/mapper.ts'
import { QODER_QUEUE_WAIT_CAP_MS, QODER_QUEUE_WAIT_TOTAL_CAP_MS, qoderQueueWaitMs } from '../../src/host/providers/qoder/adapter.ts'
import { stripEscAnsiSequences } from '../../src/host/runtime/open-models/observation-guard.ts'
import {
  DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER,
  DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT,
} from '../../src/host/runtime/deepseek-v41-flash/discipline.ts'
import {
  absorbGoalMessages,
  classifyGoalIntake,
  createGoalLedger,
  currentDoneWhen,
  currentGoal,
  isContinuationOnly,
} from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'
import {
  ANCHOR_TASK_STALE_STEP_THRESHOLD,
  ANCHOR_TIER_SPECS,
  deriveAnchorSchedule,
  effectivePeriodicInterval,
  hasOpenTaskLine,
  renderStateAnchorText,
  summarizeTodoItems,
} from '../../src/host/runtime/deepseek-v41-flash/state-anchor.ts'
import {
  OBSERVATION_HEADER_PREFIX,
  buildObservationHeader,
  summarizeToolTarget,
} from '../../src/host/runtime/deepseek-v41-flash/observation-tagger.ts'
import { insertReasoningSeed } from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import {
  delegationDenialReason,
  explicitRoutePair,
  liveSubagentModelSelectionPreference,
  parseAllowedRoutes,
  prefixedModelReason,
} from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import { auditChildRoutes } from '../../src/host/runtime/guards/subagent-route-audit.ts'
import { resolveTeamPolicyCacheGuardEnabled } from '../../src/host/runtime/guards/team-policy-cache-guard.ts'
import { resolveTimelineCacheGuardEnabled } from '../../src/host/runtime/guards/timeline-cache-guard.ts'
import {
  CACHE_WAIT_MARGIN_MS,
  cacheWaitDecisionMs,
  evaluateCacheWait,
} from '../../src/host/providers/kimi-code/cache-wait.ts'
import { isPtcTransportName } from '../../src/host/runtime/cache-warmup/projection.ts'
import {
  armedTaskDecision,
  belowThreshold,
  resolveCompactThreshold,
  taskCompleteSkipReason,
} from '../../src/host/runtime/compaction-gate.ts'
import { resolveCompactAgentProvider } from '../../src/host/runtime/compact-after-turn/index.ts'
import { projectAdvisorTranscript } from '../../src/host/runtime/advisor/transcript.ts'
import {
  isToolNameVisible,
  isToolVisible,
  removeToolVisibility,
  setToolVisibility,
} from '../../src/host/runtime/advisor/tool-visibility.ts'
import {
  normalizeSubCallArgs,
  sanitizeReplTopLevelReturn,
  validateEscalationArgs,
} from '../../src/host/runtime/codemode/transport.ts'
import { namespaceOfName } from '../../src/host/runtime/codemode/discovery.ts'
import { resolveNoAnswerResumeOptions } from '../../src/host/runtime/no-answer-resume/index.ts'
import { counterSessionIdOf, stepKeyOf } from '../../src/host/runtime/progress-updates/nudge.ts'
import { DISPATCH_PRESET, resolveDispatchPreset } from '../../src/host/runtime/presets/agent-preset.ts'
import { reconcilePackageNames, reconcilePreset } from '../../src/host/runtime/presets/preset-sync.ts'
import {
  COMPACTION_INSTRUCTION,
  SHIPPED_INSTRUCTION_OPENING,
  carriesShippedInstruction,
  replaceCompactionInstruction,
  summaryTargetTokens,
} from '../../src/host/infra/hub/compaction-prompt.ts'
import {
  PLAN_MODE_EVENT,
  createPlanProjectionDefinition,
  resolveConfig as resolvePlanModeConfig,
} from '../../src/entries/plan-mode.ts'
import { resolvePlanModePipelineEnabled } from '../../src/entries/plan-mode-pipeline.ts'
import { codePointLength, resolveConfig as resolvePrunerConfig } from '../../src/entries/tool-result-pruner.ts'
import {
  LINE_QUOTA_NORMALIZERS,
  normalizeClaudeQuota,
  normalizeCodexQuota,
  normalizeKimiCodeQuota,
} from '../../src/host/runtime/widget-board/line-quota.ts'

describe('Runtime Guards & Policies (PBT)', () => {
  it('bounds the summary target by the priced span and output cap, monotonically in span size', () => {
    assertProperty(
      arb.tuple(arb.integer({ min: 1, max: 1000 }), arb.integer({ min: 1, max: 2_000_000 }), arb.integer({ min: 1, max: 80_000 })),
      ([messages, tokens, cap]) => {
        const target = summaryTargetTokens(messages, cap, tokens)!
        expect(Number.isSafeInteger(target)).toBe(true)
        expect(target).toBeGreaterThan(0)
        expect(target).toBeLessThanOrEqual(Math.min(cap, 6000, Math.max(1, Math.floor(tokens / 4))))
        expect(summaryTargetTokens(messages, cap, tokens + 1)).toBeGreaterThanOrEqual(target)
      },
      { numRuns: 160, seed: 7187 },
    )
  })

  it('PROVES open-models identity is conservative on unknown/dynamic/DeepSeek-V4.1-Flash IDs and discipline orders are finite', () => {
    expect(Number.isFinite(OPEN_MODEL_DISCIPLINE_ORDER)).toBe(true)
    expect(Number.isFinite(DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER)).toBe(true)
    expect(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT.length).toBeGreaterThan(0)

    // DeepSeek V4.1 Flash is explicitly excluded from open-models generic families
    expect(matchOpenModelFamily('deepseek-v4.1-flash')).toBeUndefined()
    expect(matchOpenModelFamily('deepseek-v4.1-flash-1017')).toBeUndefined()

    // State anchor schedules never invert minPeriodicTokens >= watermarks[0] or exceed contextWindow
    const tierArb = arb.constantFrom(...Object.values(ANCHOR_TIER_SPECS))
    assertProperty(
      arb.tuple(arb.integer({ min: 16, max: 10_000_000 }), tierArb),
      ([win, spec]) => {
        const schedule = deriveAnchorSchedule(win, spec)
        expect(schedule.watermarks.length).toBeGreaterThanOrEqual(1)
        expect(schedule.minPeriodicTokens).toBeGreaterThan(0)
        expect(schedule.minPeriodicTokens).toBeLessThan(schedule.watermarks[0]!)
        for (let i = 1; i < schedule.watermarks.length; i += 1) {
          expect(schedule.watermarks[i]!).toBeGreaterThan(schedule.watermarks[i - 1]!)
        }
        expect(schedule.watermarks.at(-1)!).toBeLessThan(win)
      },
      { numRuns: 120, seed: 7003 },
    )
    for (const profile of Object.values(OPEN_MODEL_PROFILES)) {
      expect(profile.anchorMinPeriodicTokens).toBeGreaterThan(0)
      expect(profile.anchorMinPeriodicTokens).toBeLessThan(profile.anchorWatermarks[0]!)
      expect(profile.anchorWatermarks.at(-1)!).toBeLessThan(profile.anchorReferenceWindow)
    }

    // Periodic anchor backoff is monotone in emitted count and bounded by 2.5x
    assertProperty(
      arb.tuple(arb.integer({ min: 2, max: 60 }), arb.integer({ min: 0, max: 20 }), arb.boolean()),
      ([base, count, unchanged]) => {
        const cur = effectivePeriodicInterval(base, count, unchanged)
        const next = effectivePeriodicInterval(base, count + 1, unchanged)
        expect(cur).toBeGreaterThanOrEqual(base)
        expect(next).toBeGreaterThanOrEqual(cur)
        expect(cur).toBeLessThanOrEqual(Math.ceil(base * 2.5))
      },
      { numRuns: 100, seed: 7004 },
    )

    // Long goals never starve HANDOFF tasks, recent files, or RULE, and never split surrogate pairs
    assertProperty(
      arb.integer({ min: 170, max: 2_800 }),
      (len) => {
        const goal = 'a'.repeat(len) + '😀'
        const text = renderStateAnchorText({
          step: 12,
          reason: 'periodic',
          goal,
          tasks: '1/3 done | NOW: Fix router',
          taskStaleSteps: ANCHOR_TASK_STALE_STEP_THRESHOLD,
          taskHandoff: true,
          activeFiles: ['src/router.ts'],
          consecutiveErrors: 0,
        })
        expect(text).toContain('HANDOFF: verify/update TASKS once after model change')
        expect(text).toContain('FILES: src/router.ts')
        expect(text).toContain('RULE:')
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false)
      },
      { numRuns: 40, seed: 7005 },
    )

    // Unknown / dynamic route IDs must never match a family
    assertProperty(
      arb.oneOf(
        arb.constantFrom('auto', 'latest', 'default', 'fast', 'balanced', 'stealth-alpha', ''),
        arb.map(arb.ident(3, 14), (s) => `unknown-vendor/${s}-v99`),
      ),
      (id) => {
        expect(matchOpenModelFamily(id)).toBeUndefined()
        expect(isAnyOpenModelFamily(id, ['kimi-k2', 'glm-5', 'qwen-open'])).toBe(false)
      },
      { numRuns: 100, seed: 7001 },
    )

    // bareOpenModelId strips provider namespace and lowercases idempotently
    assertProperty(
      arb.tuple(arb.ident(2, 8), arb.ident(2, 12)),
      ([ns, leaf]) => {
        const once = bareOpenModelId(`${ns.toUpperCase()}/${leaf.toUpperCase()}`)
        const twice = bareOpenModelId(once)
        expect(twice).toBe(once)
        expect(once).toBe(once.toLowerCase())
      },
      { numRuns: 100, seed: 7002 },
    )
  })

  it('PROVES stripEscAnsiSequences is idempotent and leaves plain ASCII/CJK untouched', () => {
    const plainArb = arb.string({ maxLength: 40, alphabet: 'abcXYZ012_- []():/\n中文' })
    const ansiArb = arb.constantFrom('\u001b[31m', '\u001b[0m', '\u001b[1;32m', '\u001b[2K', '\u001b[38;5;196m')
    assertProperty(
      arb.tuple(plainArb, ansiArb, plainArb),
      ([left, code, right]) => {
        expect(stripEscAnsiSequences(left)).toBe(left)
        const cleaned = stripEscAnsiSequences(`${left}${code}${right}`)
        expect(cleaned).toBe(`${left}${right}`)
        expect(stripEscAnsiSequences(cleaned)).toBe(cleaned)
      },
      { numRuns: 120, seed: 7003 },
    )
  })

  it('PROVES goal-intake keeps continuations & automated reminders from replacing the active goal, while a new real request overrides it', () => {
    const contArb = arb.constantFrom('继续', 'continue', 'ok', 'go on', '好的，继续')
    const taskArb = arb.map(arb.ident(3, 12), (s) => `Implement parser module ${s} with tests`)

    assertProperty(
      arb.tuple(taskArb, contArb, taskArb),
      ([firstGoal, cont, secondGoal]) => {
        expect(isContinuationOnly(cont)).toBe(true)
        const ledger = createGoalLedger()
        const msg1 = { role: 'user', content: [{ type: 'text', text: `${firstGoal}\nDone when: all unit tests pass.` }] }
        absorbGoalMessages(ledger, [msg1], 1)
        const recorded1 = currentGoal(ledger)
        expect(recorded1).toContain(firstGoal)

        // Continuation message must NOT overwrite the active goal
        const msgCont = { role: 'user', content: [{ type: 'text', text: cont }] }
        absorbGoalMessages(ledger, [msgCont], 2)
        expect(currentGoal(ledger)).toBe(recorded1)

        // Automated / plugin-injected user message must be ignored
        const autoMsg = { role: 'user', source: { kind: 'plugin' }, content: [{ type: 'text', text: 'system nudge override attempt' }] }
        expect(classifyGoalIntake(autoMsg).kind).toBe('ignore')
        absorbGoalMessages(ledger, [autoMsg], 3)
        expect(currentGoal(ledger)).toBe(recorded1)

        // New genuine user request supersedes earlier turn goal
        if (secondGoal !== firstGoal) {
          const msg2 = { role: 'user', content: [{ type: 'text', text: secondGoal }] }
          absorbGoalMessages(ledger, [msg2], 4)
          expect(currentGoal(ledger)).toContain(secondGoal)
        }
        expect(Array.isArray(currentDoneWhen(ledger))).toBe(true)
      },
      { numRuns: 80, seed: 7004 },
    )

    // Todo summary, open task line detection & anchor rendering
    const todoLine = summarizeTodoItems([
      { content: 'task a', status: 'completed' },
      { content: 'task b', status: 'in_progress' },
    ])
    expect(hasOpenTaskLine(todoLine)).toBe(true)
    expect(hasOpenTaskLine('2/2 done')).toBe(false)
    expect(hasOpenTaskLine('1/3 done')).toBe(true)
    const rendered = renderStateAnchorText({
      step: 5,
      reason: 'periodic',
      goal: 'Ship parser',
      doneWhen: ['tests green'],
      activeFiles: ['src/parser.ts'],
      consecutiveErrors: 0,
    })
    expect(rendered).toContain('Ship parser')
    expect(rendered).toContain('tests green')

    // Observation tagger always includes prefix & tool name
    assertProperty(
      arb.tuple(arb.ident(2, 10), arb.ident(2, 16), arb.boolean()),
      ([tool, file, isError]) => {
        const hdr = buildObservationHeader(tool, { path: `src/${file}.ts` }, isError)
        expect(hdr.startsWith(OBSERVATION_HEADER_PREFIX)).toBe(true)
        expect(hdr).toContain(`tool=${tool}`)
        expect(summarizeToolTarget(tool, { path: `src/${file}.ts` })).toContain(file)
      },
      { numRuns: 80, seed: 7005 },
    )
  })

  it('PROVES insertReasoningSeed preserves seed injection after compact-checkpoint / resume user turns', () => {
    const msgs = [
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'Prior summary checkpoint' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ]
    const seeded = insertReasoningSeed(msgs, 'codearts', 'deepseek-v4.1-flash')
    expect(seeded.length).toBeGreaterThan(msgs.length)
    expect(insertReasoningSeed(seeded, 'codearts', 'deepseek-v4.1-flash')).toBe(seeded)

    // Standalone bare continuation without prior context is not seeded
    const bare = [{ role: 'user', content: [{ type: 'text', text: 'continue' }] }]
    expect(insertReasoningSeed(bare, 'codearts', 'deepseek-v4.1-flash')).toBe(bare)
  })

  it('PROVES subagent-model-authorization handles Cordis proxy traps, explains provider-prefixed model IDs, and never vetoes an authorized pair', () => {
    // Cordis proxy whose property access throws must never crash liveSubagentModelSelectionPreference
    const throwingProxy = new Proxy({}, {
      get() { throw new Error('undeclared Cordis service read') },
    })
    expect(() => liveSubagentModelSelectionPreference(throwingProxy)).not.toThrow()
    expect(liveSubagentModelSelectionPreference(() => { throw new Error('boom') })).toBeUndefined()

    const idArb = arb.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789-' })
    assertProperty(
      arb.tuple(idArb, idArb, idArb, idArb),
      ([p1, m1, p2, m2]) => {
        const allowed = [{ provider: p1, model: m1 }]
        expect(parseAllowedRoutes({ allowedModels: allowed })).toEqual(allowed)
        expect(explicitRoutePair(p1, m1)).toEqual({ provider: p1, model: m1 })
        expect(explicitRoutePair('', m1)).toBeUndefined()

        // Authorized explicit pair passes delegationDenialReason even without live probe metadata
        const rootAgent = { session: { eventAt: () => undefined } }
        const pref = { enabled: true, liveService: true, allowedModels: allowed }
        const sessions = { get: () => undefined }
        const ok = delegationDenialReason(
          rootAgent,
          'subagent',
          { provider: p1, model: m1, prompt: 'work' },
          pref,
          sessions,
          undefined,
          'session',
          [],
          undefined,
          false,
        )
        expect(ok).toBeUndefined()

        // Provider-prefixed model id (e.g. model: "p1/m1" without provider) gives explicit guidance rather than blind refusal
        const prefixed = prefixedModelReason({ provider: p1, model: m1 }, allowed)
        expect(prefixed).toContain(p1)
        expect(prefixed).toContain(m1)
        expect(prefixed).toContain('subagent model selection:')

        // Unauthorized pair is denied with structured prefix
        if (p1 !== p2 || m1 !== m2) {
          const denied = delegationDenialReason(
            rootAgent,
            'subagent',
            { provider: p2, model: m2, prompt: 'work' },
            pref,
            sessions,
            undefined,
            'session',
            [],
            undefined,
            false,
          )
          expect(denied).toBeDefined()
          expect(denied).toContain('subagent model selection:')
        }
      },
      { numRuns: 100, seed: 7006 },
    )

    // auditChildRoutes reports zero violations when child routes stay within allowed set
    const parent = { id: 'p', events: [] }
    expect(auditChildRoutes(parent, { get: () => undefined }, [{ provider: 'claude', model: 'sonnet' }])).toEqual([])

    // Cache guard enablement defaults to true even if getter throws
    expect(resolveTeamPolicyCacheGuardEnabled(undefined)).toBe(true)
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: false })).toBe(false)
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: { get() { throw new Error('proxy') } } })).toBe(true)
    expect(resolveTimelineCacheGuardEnabled(undefined)).toBe(true)
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: false })).toBe(false)
  })

  it('PROVES evaluateCacheWait covers exact phase partition (none / schedule / warmup / cold) and cacheWaitDecisionMs enforces margin', () => {
    assertProperty(arb.integer({ min: 0, max: 3_600_000 }), (ttl) => {
      const dec = cacheWaitDecisionMs(ttl)
      if (ttl > CACHE_WAIT_MARGIN_MS) expect(dec).toBe(ttl - CACHE_WAIT_MARGIN_MS)
      else expect(dec).toBeUndefined()
    }, { numRuns: 120, seed: 7007 })

    assertProperty(
      arb.tuple(
        arb.boolean(),
        arb.boolean(),
        arb.integer({ min: 0, max: 2_000_000 }),
        arb.boolean(),
        arb.boolean(),
        arb.integer({ min: 0, max: 50_000 }),
      ),
      ([waiting, hasChildren, idleMs, warmupEnabled, warmupFailed, totalTokens]) => {
        const base = 1_700_000_000_000
        const ttlMs = 1_500_000
        const decisionMs = 1_200_000
        const minWarmupTokens = 10_000
        const res = evaluateCacheWait({
          waiting,
          hasChildren,
          now: base + idleMs,
          lastActiveAt: base,
          totalTokens,
          warmupEnabled,
          warmupFailed,
          decisionMs,
          ttlMs,
          minWarmupTokens,
        })
        if (!waiting || !hasChildren) {
          expect(res).toEqual({ kind: 'none' })
        } else if (idleMs >= ttlMs) {
          expect(res).toEqual({ kind: 'cold' })
        } else if (idleMs < decisionMs) {
          expect(res).toEqual({ kind: 'schedule', delayMs: decisionMs - idleMs })
        } else if (warmupEnabled && !warmupFailed && totalTokens >= minWarmupTokens) {
          expect(res).toEqual({ kind: 'warmup' })
        } else {
          expect(res).toEqual({ kind: 'cold' })
        }
      },
      { numRuns: 200, seed: 7008 },
    )
    // Non-finite timestamps safely return none
    expect(evaluateCacheWait({ waiting: true, hasChildren: true, now: Number.NaN, lastActiveAt: 1000, warmupEnabled: true })).toEqual({ kind: 'none' })
    expect(isPtcTransportName('code_run')).toBe(true)
    expect(isPtcTransportName('not_a_ptc_tool')).toBe(false)
  })

  it('PROVES compaction-gate thresholds, armedTaskDecision, taskCompleteSkipReason & resolveCompactAgentProvider obey state axioms', () => {
    assertProperty(
      arb.tuple(arb.integer({ min: -100, max: 500_000 }), arb.option(arb.integer({ min: 0, max: 500_000 }), 0.2)),
      ([rawThresh, tokens]) => {
        const t = resolveCompactThreshold({ compactAfterTasksThreshold: rawThresh })
        expect(Number.isFinite(t)).toBe(true)
        expect(t).toBeGreaterThanOrEqual(0)
        expect(belowThreshold(t, tokens)).toBe(t > 0 && tokens !== undefined && tokens < t)
      },
      { numRuns: 120, seed: 7009 },
    )
    // Throwing config getter falls back safely without aborting
    expect(() => resolveCompactThreshold({ compactAfterTasksThreshold: { get() { throw new Error('err') } } })).not.toThrow()

    // armedTaskDecision strictly partitions disabled -> normal, pendingWork -> hold, eligible -> compact
    expect(armedTaskDecision(undefined)).toBe('normal')
    expect(armedTaskDecision({ enabled: false, pendingWork: true, eligible: true })).toBe('normal')
    expect(armedTaskDecision({ enabled: true, pendingWork: true, eligible: true })).toBe('hold')
    expect(armedTaskDecision({ enabled: true, pendingWork: false, eligible: true })).toBe('compact')
    expect(taskCompleteSkipReason({ enabled: false, pendingWork: false, contextTokens: 100_000, threshold: 10_000 })).toBe('off')
    expect(taskCompleteSkipReason({ enabled: true, pendingWork: true, contextTokens: 100_000, threshold: 10_000 })).toBe('keepalive-pending')
    expect(resolveCompactAgentProvider(undefined)).toBeUndefined()
  })

  it('PROVES advisor tool-visibility fails closed on throwing predicates and cleans registry on removal', () => {
    assertProperty(arb.ident(3, 12), (suffix) => {
      const name = `pbt_adv_${suffix}`
      const tool = { name }
      // Unregistered tools default to visible
      expect(isToolVisible(tool, {})).toBe(true)

      setToolVisibility(tool, (agent) => (agent as { allow?: boolean } | null)?.allow === true)
      expect(isToolVisible(tool, { allow: true })).toBe(true)
      expect(isToolVisible(tool, { allow: false })).toBe(false)
      expect(isToolNameVisible(name, { allow: true })).toBe(true)
      expect(isToolNameVisible(name, { allow: false })).toBe(false)

      // Throwing predicate MUST fail closed (hidden)
      const broken = { name: `${name}_broken` }
      setToolVisibility(broken, () => { throw new Error('boom') })
      expect(isToolVisible(broken, {})).toBe(false)
      expect(isToolNameVisible(broken.name, {})).toBe(false)

      removeToolVisibility(tool)
      removeToolVisibility(broken)
      expect(isToolNameVisible(name, { allow: false })).toBe(true)
    }, { numRuns: 50, seed: 7010 })

    // projectAdvisorTranscript retains tool calls & evidence that fit inside the context budget and strips images when includeImages=false
    const history = [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      { role: 'user', content: [{ type: 'text', text: 'investigate bug' }, { type: 'image', data: 'AAAA', mediaType: 'image/png' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{"path":"a.ts"}' }] },
      { role: 'tool', toolCallId: 'tc1', content: [{ type: 'text', text: 'evidence line' }] },
    ]
    const proj = projectAdvisorTranscript(history as never, { contextTokenBudget: 100_000, maxTokens: 4_000, includeImages: false })
    expect(proj.sourceSystem).toContain('sys')
    expect(proj.omittedMessages).toBe(0)
    expect(proj.orphanedToolCalls).toBe(0)
    const serialized = JSON.stringify(proj.messages)
    expect(serialized).toContain('evidence line')
    expect(serialized).not.toContain('AAAA')
  })

  it('PROVES codemode helpers (namespaceOfName, validateEscalationArgs, sanitizeReplTopLevelReturn, normalizeSubCallArgs) preserve contracts', () => {
    // Server names without trailing/double underscores extract verbatim from mcp__<server>__<tool>
    const serverArb = arb.string({ minLength: 1, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789-' })
    assertProperty(arb.tuple(serverArb, arb.ident(1, 10)), ([server, tool]) => {
      expect(namespaceOfName(`mcp__${server}__${tool}`)).toBe(server)
      expect(namespaceOfName(tool)).toBe('plugin')
    }, { numRuns: 100, seed: 7011 })

    // Escalation requires explicit non-empty justification whenever sandboxPermissions is requested
    expect(validateEscalationArgs(undefined, undefined)).toEqual({})
    expect(() => validateEscalationArgs('workspace-write', '')).toThrow()
    expect(() => validateEscalationArgs('invalid-mode', 'need write')).toThrow()
    expect(validateEscalationArgs('workspace-write', 'edit src/a.ts')).toEqual({
      sandboxPermissions: 'workspace-write',
      justification: 'edit src/a.ts',
    })

    // Python / non-REPL code passes through sanitizeReplTopLevelReturn unchanged
    assertProperty(arb.string({ maxLength: 40 }), (code) => {
      expect(sanitizeReplTopLevelReturn(code, 'script', 'javascript')).toBe(code)
      expect(sanitizeReplTopLevelReturn(code, 'repl', 'python')).toBe(code)
    }, { numRuns: 80, seed: 7012 })

    // apply_patch bare string normalized to { input }
    expect(normalizeSubCallArgs({ name: 'apply_patch' } as never, '*** Begin Patch\n*** End Patch')).toEqual({
      input: '*** Begin Patch\n*** End Patch',
    })
  })

  it('PROVES no-answer-resume options, nudge keys, dispatch preset wiring, preset-sync, compaction-prompt, plan-mode, pruner & widget-board quota normalizers hold invariants', () => {
    // no-answer-resume rejects invalid budgets
    const nar = resolveNoAnswerResumeOptions()
    expect(nar.maxResumes).toBeGreaterThanOrEqual(1)
    expect(() => resolveNoAnswerResumeOptions({ maxResumes: 0 })).toThrow()
    expect(() => resolveNoAnswerResumeOptions({ maxResumes: -1 })).toThrow()

    // progress-updates nudge helpers are deterministic
    expect(counterSessionIdOf({ id: 's1' })).toBe('s1')
    expect(stepKeyOf({ session: { header: { id: 's1' } } }, { stateOf: () => ({ lastStepStartSeq: 3 }) })).toBe('step:3')

    // Dispatch preset includes codemode & exposes native consult_advisor, does not crash on absent optional packages
    expect(DISPATCH_PRESET.id).toBe('dispatch')
    const resolvedAll = resolveDispatchPreset(() => true)
    const resolvedNone = resolveDispatchPreset(() => false)
    expect(resolvedAll.id).toBe('dispatch')
    expect(resolvedNone.id).toBe('dispatch')
    expect(reconcilePackageNames('hello world', () => true)).toBe('hello world')
    expect(reconcilePreset('[]', () => false)).toBe('[]')

    // compaction-prompt replaces shipped instruction idempotently and ignores non-user / non-shipped messages
    const shippedMsg = { role: 'user', content: [{ type: 'text', text: `${SHIPPED_INSTRUCTION_OPENING}\nDetails here.` }] }
    expect(carriesShippedInstruction(shippedMsg)).toBe(true)
    const replaced = replaceCompactionInstruction([shippedMsg])
    expect((replaced[0]!.content![0] as { text: string }).text).toContain(COMPACTION_INSTRUCTION.slice(0, 24))
    const ordinary = [{ role: 'user', content: [{ type: 'text', text: 'summarize this file' }] }]
    expect(replaceCompactionInstruction(ordinary)).toBe(ordinary)

    // plan-mode & plan-mode-pipeline
    expect(() => resolvePlanModeConfig({} as never)).toThrow()
    const planProj = createPlanProjectionDefinition()
    let ps = planProj.init()
    expect(ps.active).toBe(false)
    ps = planProj.apply(ps, { type: PLAN_MODE_EVENT, data: { active: true } })
    expect(ps.active).toBe(true)
    ps = planProj.apply(ps, { type: PLAN_MODE_EVENT, data: { active: false } })
    expect(ps.active).toBe(false)
    expect(resolvePlanModePipelineEnabled(undefined)).toBe(true)
    expect(resolvePlanModePipelineEnabled({ planModePipeline: false })).toBe(false)

    // tool-result-pruner config validation + codePointLength non-negativity
    expect(() => resolvePrunerConfig({ thresholdChars: 10, headChars: 20, tailChars: 20 })).toThrow()
    expect(codePointLength('🚀中a')).toBe(3)

    // widget-board line-quota normalizers never throw on arbitrary malformed JSON values
    assertProperty(arb.jsonValue(2), (raw) => {
      for (const fn of [normalizeCodexQuota, normalizeKimiCodeQuota, normalizeClaudeQuota]) {
        const res = fn(raw)
        expect(res.signedIn === null || typeof res.signedIn === 'boolean').toBe(true)
        expect(res.quota === null || typeof res.quota === 'object').toBe(true)
      }
    }, { numRuns: 80, seed: 7013 })
    expect(Object.keys(LINE_QUOTA_NORMALIZERS).length).toBeGreaterThanOrEqual(10)
  })

  it('PROVES trailing-question risk classification, WorkBuddy minimax-m4 replay isolation, and Qoder queue env budget bounds', () => {
    const riskWords = ['删除', '重启', '发布', '授权', 'delete', 'restart', 'publish', 'production', 'approval', 'authorize'] as const
    const tailQuestions = ['要我继续吗？', '你希望我按哪种方式继续？', 'Shall I continue?', 'Would you like me to proceed?'] as const

    assertProperty(
      arb.tuple(
        arb.oneOf(...riskWords.map(w => arb.constant(w))),
        arb.oneOf(...tailQuestions.map(q => arb.constant(q))),
        arb.string({ minLength: 0, maxLength: 60 }),
      ),
      ([risk, question, filler]) => {
        const cleanFiller = filler.replace(/```|~~~/g, ' ')
        const text = `${cleanFiller} ${risk} ${cleanFiller}\n\n${question}`
        expect(classifyTrailingQuestion(text)).not.toBe('low-risk')
        const longText = `${'ok '.repeat(180)}\n\n${question}`
        expect(classifyTrailingQuestion(longText)).not.toBe('low-risk')
        expect(classifyTrailingQuestion(`code:\n\`\`\`\n${question}\n\`\`\``)).toBeUndefined()
      },
      { numRuns: 100, seed: 7021 },
    )

    const workbuddyEnabled = new Set([
      'minimax-m4', 'minimax-m3.1-flash', 'glm-5.4', 'glm-5.3', 'deepseek-v4.1-flash', 'mimo-v2.6-pro', 'hy4std',
    ])
    assertProperty(
      arb.tuple(
        arb.oneOf(
          arb.constant('minimax-m4'),
          arb.constant('minimax-m3.1-flash'),
          arb.constant('glm-5.4'),
          arb.constant('glm-5.3'),
          arb.constant('glm-5.2'),
          arb.constant('glm-5.0-turbo'),
          arb.constant('deepseek-v4.1-flash'),
          arb.constant('deepseek-v4-pro'),
          arb.constant('deepseek-v3-2-volc'),
          arb.constant('mimo-v2.6-pro'),
          arb.constant('hy4std'),
          arb.constant('kimi-k3.1-pro'),
          arb.constant('step-5'),
        ),
        arb.oneOf(
          arb.constant('qoder'),
          arb.constant('minimax-code'),
          arb.constant('opendesign'),
          arb.constant('workbuddy-subscription'),
        ),
        arb.oneOf(
          arb.constant('MiniMax-M4'),
          arb.constant('minimax-m4'),
          arb.constant('glm-5.4'),
          arb.constant('glm-5.3'),
          arb.constant('deepseek-v4.1-flash'),
          arb.constant('deepseek-v4-pro'),
          arb.constant('deepseek-v3-2-volc'),
          arb.constant('mimo-v2.6-pro'),
          arb.constant('hy4std'),
          arb.constant('kimi-k3.1-pro'),
          arb.constant('step-5'),
        ),
        arb.boolean(),
        arb.string({ minLength: 1, maxLength: 32 }),
      ),
      ([targetModel, srcProvider, srcModel, trailingUser, thought]) => {
        const expectReplay = workbuddyEnabled.has(targetModel)
          && srcProvider === 'workbuddy-subscription'
          && srcModel === targetModel
        const messages: unknown[] = [
          { role: 'user', content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: `trace-${thought}` },
              { type: 'text', text: 'a1' },
            ],
            source: {
              kind: 'model',
              provider: srcProvider,
              model: srcModel,
              replayState: {
                response: { provider: srcProvider, model: srcModel, form: 'plaintext' },
                blocks: [{}, null],
              },
            },
          },
        ]
        if (trailingUser) {
          messages.push({ role: 'user', content: [{ type: 'text', text: 'u2' }], source: { kind: 'user' } })
        }
        const body = buildWorkBuddyChatRequest({
          provider: 'workbuddy-subscription',
          model: targetModel,
          messages,
        } as never)
        const assistant = (body.messages as Array<Record<string, unknown>>).find(m => m.role === 'assistant')!
        expect(assistant.reasoning_content).toBeUndefined()
        if (expectReplay) expect(typeof assistant.reasoning).toBe('string')
        else expect(assistant.reasoning).toBeUndefined()
      },
      { numRuns: 160, seed: 7022 },
    )

    const prevBudget = process.env.DSH_QODER_QUEUE_BUDGET_MS
    try {
      assertProperty(
        arb.tuple(
          arb.oneOf(
            arb.constant(''),
            arb.constant('NaN'),
            arb.constant('-100'),
            arb.constant('1000'),
            arb.constant('240000'),
            arb.constant('9999999'),
          ),
          arb.boolean(),
          arb.integer({ min: 0, max: 3 }),
          arb.integer({ min: 1, max: 300 }),
        ),
        ([rawEnv, serviceAvailable, queueCount, retryAfterSeconds]) => {
          if (rawEnv === '') delete process.env.DSH_QODER_QUEUE_BUDGET_MS
          else process.env.DSH_QODER_QUEUE_BUDGET_MS = rawEnv
          const parsed = Number(rawEnv)
          const expectedCap = !Number.isFinite(parsed) || parsed <= 0
            ? QODER_QUEUE_WAIT_TOTAL_CAP_MS
            : Math.min(600_000, Math.max(30_000, Math.floor(parsed)))
          let waits = 0
          let waited = 0
          while (waits < 30) {
            const step = qoderQueueWaitMs({ isQueued: true, serviceAvailable, queueCount, retryAfterSeconds }, waits, waited)
            expect(step).toBeGreaterThanOrEqual(0)
            expect(step).toBeLessThanOrEqual(QODER_QUEUE_WAIT_CAP_MS)
            if (step === 0) break
            waits += 1
            waited += step
          }
          expect(waited).toBeLessThanOrEqual(expectedCap)
        },
        { numRuns: 120, seed: 7023 },
      )
    } finally {
      if (prevBudget === undefined) delete process.env.DSH_QODER_QUEUE_BUDGET_MS
      else process.env.DSH_QODER_QUEUE_BUDGET_MS = prevBudget
    }
  })
})
