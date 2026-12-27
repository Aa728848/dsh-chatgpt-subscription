import { describe, expect, it } from 'vitest'
import {
  absorbGoalMessages,
  classifyGoalIntake,
  compactGoalSummary,
  completionConditions,
  createGoalLedger,
  currentDoneWhen,
  currentGoal,
  currentGoalSource,
  isContinuationOnly,
  numberedGoalItems,
  isRealUserMessage,
  recoverGoalFromEvents,
} from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'
import { installDeepSeekV41FlashStateAnchor } from '../../src/host/runtime/deepseek-v41-flash/state-anchor.ts'
import { installOpenModelStateAnchor } from '../../src/host/runtime/open-models/index.ts'
import { matchOpenModelProfile, OPEN_MODEL_PROFILES } from '../../src/host/runtime/open-models/profiles.ts'

type Listener = (...args: unknown[]) => unknown

function createHost() {
  const listeners = new Map<string, Listener[]>()
  const ctx = {
    on(event: string, listener: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
  }
  const run = async (event: string, args: unknown[], terminal: () => unknown): Promise<unknown> => {
    const chain = listeners.get(event) ?? []
    let index = 0
    const dispatch = (): unknown => index >= chain.length ? terminal() : chain[index++]!(...args, dispatch)
    return await dispatch()
  }
  return { ctx, run }
}

function agentOf(provider: string, model: string, sessionId: string, events: unknown[] = []) {
  return { id: sessionId, model: { current: () => ({ provider, model }) }, session: { header: { id: sessionId }, events } }
}

const text = (value: string) => [{ type: 'text', text: value }]
const user = (value: string) => ({ role: 'user', content: text(value), source: { kind: 'user' } })
const goalRound = (objective: string, round: number) => ({
  role: 'user',
  content: text(`<goal_round>\nObjective: ${JSON.stringify(objective)}\nRound: ${round}/8\n\nContinue working toward the objective in this same session.\n</goal_round>`),
  source: { kind: 'goal', goalId: 'g1', revision: 1, round },
})
const agentMessage = (body: string) => ({
  role: 'user',
  content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text: body }],
  source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' },
})

async function anchorLines(host: ReturnType<typeof createHost>, agent: unknown, turn: number, messages: unknown[], steps = 1) {
  await host.run('agent/pre-step', [{ agent, turn, messages }], () => ({ kind: 'enter', messages }))
  let anchor = ''
  for (let step = 0; step < steps; step += 1) {
    const result = await host.run('agent/pre-step', [{ agent, turn, messages: [] }], () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    if (result.messages.length > 0) anchor = result.messages[0]!.content[0]!.text
  }
  const lines = anchor.split('\n')
  return {
    anchor,
    goal: lines.find(line => line.startsWith('GOAL')) ?? '',
    earlier: lines.find(line => line.startsWith('EARLIER')) ?? '',
  }
}

describe('状态锚目标采集：只有真人指令能改写 GOAL', () => {
  it('按消息来源分类，未知来源一律忽略', () => {
    expect(classifyGoalIntake(user('修复 auth.ts 的解析器'))).toEqual({ kind: 'instruction', text: '修复 auth.ts 的解析器' })
    expect(classifyGoalIntake({ role: 'user', content: 'Fix parser' }).kind).toBe('instruction')
    expect(classifyGoalIntake({ role: 'user', content: text('ship it'), source: { kind: 'webhook' } }).kind).toBe('instruction')
    expect(classifyGoalIntake(goalRound('把 auth.ts 修好', 2))).toEqual({ kind: 'objective', text: '把 auth.ts 修好' })
    expect(classifyGoalIntake(agentMessage('Review src/a.ts'))).toEqual({ kind: 'agent', text: 'Review src/a.ts' })
    expect(classifyGoalIntake({ role: 'user', content: text('Option A'), source: { kind: 'user-question-reply' } }).kind).toBe('reply')
    for (const kind of ['schedule', 'team-message', 'subagent-settled', 'tool-jobs', 'skill-invocation', 'some-future-kind']) {
      expect(classifyGoalIntake({ role: 'user', content: text('Continue please'), source: { kind } }).kind).toBe('ignore')
    }
    expect(classifyGoalIntake({ role: 'user', content: text('x'), source: { kind: 'user', form: 'notice' } }).kind).toBe('ignore')
    expect(classifyGoalIntake(user('<system-reminder>\nworkspace rules\n</system-reminder>')).kind).toBe('ignore')
    expect(classifyGoalIntake(user('[Open-Model State Anchor | step=8]\nGOAL: x')).kind).toBe('ignore')
  })

  it('识别纯接续短句，带实际要求的消息不算', () => {
    for (const value of ['继续', '继续。', '好的，继续', '可以，就这样改', 'OK, go on', 'Continue', 'keep going!', 'продолжай', '👍']) {
      expect(isContinuationOnly(value), value).toBe(true)
    }
    for (const value of ['继续写测试', '不行，换方案 B', '继续，但别改 config', 'continue with the migration', 'fix it']) {
      expect(isContinuationOnly(value), value).toBe(false)
    }
    expect(classifyGoalIntake(user('继续')).kind).toBe('continue')
  })

  it('#163：带对象的接续指令与独立约束并入当前目标，不降级原任务', () => {
    expect(classifyGoalIntake(user('继续修求解器直到跑通'))).toEqual({ kind: 'reply', text: '继续修求解器直到跑通' })
    expect(classifyGoalIntake(user('continue with the migration'))).toEqual({ kind: 'reply', text: 'continue with the migration' })
    expect(classifyGoalIntake(user('不要吝惜 Token，未完成不得停下'))).toEqual({ kind: 'reply', text: '不要吝惜 Token，未完成不得停下' })
    expect(classifyGoalIntake(user('Do not use approach A; switch to approach B')).kind).toBe('instruction')

    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user('修复求解器并补齐测试')], 1)
    absorbGoalMessages(ledger, [user('继续修求解器直到跑通')], 2)
    absorbGoalMessages(ledger, [user('不要吝惜 Token，未完成不得停下')], 3)
    expect(currentGoal(ledger)).toContain('修复求解器并补齐测试')
    expect(currentDoneWhen(ledger)).toEqual(['继续修求解器直到跑通', '不要吝惜 Token，未完成不得停下'])
    expect(ledger.turns).toHaveLength(1)

    const recovered = createGoalLedger()
    recoverGoalFromEvents(recovered, [
      { type: 'user/message', data: { content: text('修复求解器并补齐测试'), source: { kind: 'user' } } },
      { type: 'user/message', data: { content: text('继续修求解器直到跑通'), source: { kind: 'user' } } },
      { type: 'user/message', data: { content: text('不要吝惜 Token，未完成不得停下'), source: { kind: 'user' } } },
    ], 4)
    expect(currentGoal(recovered)).toContain('修复求解器并补齐测试')
    expect(currentDoneWhen(recovered)).toEqual(['继续修求解器直到跑通', '不要吝惜 Token，未完成不得停下'])
  })

  it('#167：长 GOAL 去掉链接，并优先保留全部完成条件与每个编号事项开头', () => {
    const raw = '继续完成任务：1.修复登录并补测试，可以参考 [项目A](https://github.com/owner/a) '
      + '[项目B](https://github.com/owner/b) https://example.com/spec；必须跑通且完善才能交付。'
      + '2.接入真实端点；必须完全完成才能交付。3.按计划完成；未完成不得中途停下交付。'
    const summary = compactGoalSummary(raw)

    expect(summary.length).toBeLessThanOrEqual(120)
    expect(summary).not.toMatch(/https?:\/\/|www\./)
    expect(summary).toContain('1.修复登录并补测试')
    expect(summary).toContain('2.接入真实端点')
    expect(summary).toContain('3.按计划完成')
    expect(summary).toContain('必须跑通且完善才能交付')
    expect(summary).toContain('必须完全完成才能交付')
    expect(summary).toContain('未完成不得中途停下交付')
    expect(compactGoalSummary('参考 [项目A](https://github.com/owner/a) 修复登录')).toBe('参考 项目A 修复登录')

    const criteria = compactGoalSummary(`${'背景'.repeat(70)}。完成标准：测试全绿，文档齐全，必须跑通且完善才能交付。`)
    expect(criteria).toContain('完成标准：测试全绿，文档齐全，必须跑通且完善才能交付')
    expect(criteria.length).toBeLessThanOrEqual(120)

    const longCondition = `必须${'逐项核对'.repeat(30)}才能交付`
    const required = compactGoalSummary(`背景。${longCondition}。`)
    expect(required).toContain(longCondition)
    expect(required.length).toBeGreaterThan(120)
    expect(required.length).toBeLessThanOrEqual(160)
  })

  it('长编号目标逐项保留，原始来源完整保存', () => {
    const raw = [
      '1. 用 `wc/recovery` 定义持久化恢复根，并记录每次尝试、幂等键、设备标记、未知状态与失败原因。',
      '2. 让 `QoderRegistrationProvider` 引入真实注册流程并暴露恢复入口。',
      '3. `request.cpp` 增加持久化恢复请求，同时保持现有注册行为不变。',
      '4. 为恢复路径补充单元测试，覆盖成功、失败、未知和重试场景。',
      '5. 运行 `cargo fmt --all -- --check` 与 `cargo test -p deepseek-backend-qoder-registration --no-fail-fast`。',
    ].join('\n')
    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user(raw)], 1)

    expect(numberedGoalItems(raw).map(item => item.id)).toEqual(['1.', '2.', '3.', '4.', '5.'])
    expect(currentGoalSource(ledger)).toBe(raw)
    for (const id of ['1.', '2.', '3.', '4.', '5.']) expect(currentGoal(ledger)).toContain(id)
    expect(compactGoalSummary('1. Fix parser')).toBe('1. Fix parser')
  })

  it('超过模型摘要上限的编号事项仍由确定性回退逐项保留', () => {
    const raw = Array.from({ length: 101 }, (_, index) => `${index + 1}. 执行 action${index + 1} 并记录结果。`).join('\n')
    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user(raw)], 1)
    const goal = currentGoal(ledger)
    for (let index = 1; index <= 101; index += 1) {
      expect(goal).toContain(`${index}.`)
      expect(goal).toContain(`action${index}`)
    }
  })

  it('同一回合补充会合并进原始来源', () => {
    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user('1. 修复登录'), user('2. 补测试')], 1)
    expect(currentGoalSource(ledger)).toBe('1. 修复登录\n2. 补测试')
  })

  it('纯完成条件事项仍保留编号，完整条件进入 DONE-WHEN', () => {
    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user('1. 必须跑通测试才能交付。')], 1)
    expect(currentGoal(ledger)).toContain('1.')
    expect(currentDoneWhen(ledger)).toEqual(['1. 必须跑通测试才能交付。'])
  })

  it('#170：禁止/不得类过程约束保留在 GOAL，不作为 DONE-WHEN 反复自证', () => {
    const raw = '1. 修改解析器；禁止改算法重试。2. 输出报告；不得输出原始密钥。'
    expect(completionConditions(raw)).toEqual([])
    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user(raw)], 1)
    expect(currentDoneWhen(ledger)).toEqual([])
    expect(currentGoal(ledger)).toContain('禁止改算法重试')
    expect(currentGoal(ledger)).toContain('不得输出原始密钥')
    expect(completionConditions('不要停止，未完成不得交付。')).toEqual(['不要停止，未完成不得交付。'])
  })

  it('把完成条件作为不可变契约保存，GOAL 只保留目标正文', () => {
    const raw = '1.修复登录并补测试；必须跑通且完善才能交付。2.接入真实端点；必须完全完成才能交付。3.按计划完成；未完成不得中途停下交付。'
    expect(completionConditions(raw)).toEqual([
      '必须跑通且完善才能交付。',
      '必须完全完成才能交付。',
      '未完成不得中途停下交付。',
    ])

    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [user(raw)], 1)
    expect(currentGoal(ledger)).toContain('1.修复登录并补测试')
    expect(currentGoal(ledger)).toContain('2.接入真实端点')
    expect(currentGoal(ledger)).toContain('3.按计划完成')
    expect(currentGoal(ledger)).not.toContain('才能交付')
    expect(currentDoneWhen(ledger)).toEqual(completionConditions(raw))

    absorbGoalMessages(ledger, [user('继续；未完成不得停下')], 1)
    expect(currentDoneWhen(ledger)).toEqual([...completionConditions(raw), '未完成不得停下'])
  })

  it('#161：子代理 mandate 只取 Goal 段，支持围栏、无围栏及 JSON 字符串花括号', () => {
    const header = JSON.stringify({ v: 2, kind: 'dispatch', note: 'literal } brace' })
    for (const body of [
      '```dsh-mandate-v2\n' + header + '\n```\n\n## Goal\n修复子代理目标采集\n\n## Boundary\nsrc only',
      'dsh-mandate-v2\n' + header + '\n\n## Goal\n修复子代理目标采集\n\n## Boundary\nsrc only',
    ]) {
      expect(classifyGoalIntake(agentMessage(body))).toEqual({ kind: 'agent', text: '修复子代理目标采集' })
    }
    expect(classifyGoalIntake(agentMessage('dsh-mandate-v2\n' + header + '\n\nReview the parser')))
      .toEqual({ kind: 'agent', text: 'Review the parser' })
  })

  it('#160：事件恢复保留事件级 source，忽略提醒与技能正文', () => {
    const ledger = createGoalLedger()
    recoverGoalFromEvents(ledger, [
      { type: 'user/message', data: { content: text('真实任务：修复登录'), source: { kind: 'user' } } },
      { type: 'user/message', data: { content: text('progress reminder'), source: { kind: 'progress-updates-nudge', form: 'notice' } } },
      { type: 'user/message', data: { content: text('skill body'), source: { kind: 'skill-invocation' } } },
      { type: 'user/message', data: { content: text('settled'), source: { kind: 'subagent-settled' } } },
    ], 3)
    expect(currentGoal(ledger)).toBe('真实任务：修复登录')

    const legacy = createGoalLedger()
    recoverGoalFromEvents(legacy, [{ type: 'user/message', data: { content: text('旧宿主任务') } }], 1)
    expect(currentGoal(legacy)).toBe('旧宿主任务')
  })

  it('#164：主会话恢复跳过代理汇报，子会话仍恢复委派任务', () => {
    const events = [
      { type: 'user/message', data: { content: text('主会话真实任务'), source: { kind: 'user' } } },
      { type: 'user/message', data: { content: text('Agent child sent a message: 子代理汇报'), source: { kind: 'agent-message' } } },
    ]
    const root = createGoalLedger()
    recoverGoalFromEvents(root, events, 2)
    expect(currentGoal(root)).toBe('主会话真实任务')
    const child = createGoalLedger()
    recoverGoalFromEvents(child, events, 2, { allowAgent: true })
    expect(currentGoal(child)).toBe('子代理汇报')
  })

  it('只有人或上级代理的消息才算新信息', () => {
    expect(isRealUserMessage(user('继续'))).toBe(true)
    expect(isRealUserMessage(agentMessage('re-scope'))).toBe(true)
    expect(isRealUserMessage(goalRound('x', 3))).toBe(false)
    expect(isRealUserMessage({ role: 'user', content: text('reminder'), source: { kind: 'schedule' } })).toBe(false)
  })

  it('开源模型：继续、目标续跑与子代理汇报都不会顶掉原目标', async () => {
    const host = createHost()
    installOpenModelStateAnchor(host.ctx, { stateAnchorEnabledOverride: true, stepIntervalOverride: 1, minPeriodicTokensOverride: 0, estimateContextTokens: () => 0 })
    const agent = agentOf('opendesign', 'glm-5', 'open-goal')
    const goal = 'GOAL: 把 auth.ts 的解析器边界问题修好并补测试'

    expect((await anchorLines(host, agent, 1, [user('把 auth.ts 的解析器边界问题修好并补测试')])).goal).toBe(goal)
    const continued = await anchorLines(host, agent, 2, [user('继续')])
    expect(continued.goal).toBe(goal)
    expect(continued.earlier).toBe('')
    expect((await anchorLines(host, agent, 3, [goalRound('把 auth.ts 的解析器边界问题修好并补测试', 2)])).goal).toBe(goal)
    expect((await anchorLines(host, agent, 4, [goalRound('把 auth.ts 的解析器边界问题修好并补测试', 3)])).goal).toBe(goal)
    const reported = await anchorLines(host, agent, 5, [agentMessage('继续，按上面的方案改')])
    expect(reported.goal).toBe(goal)
    expect(reported.anchor).not.toContain('Continue working')
  })

  it('开源模型保留最近三个目标回合并把更早目标合并到 EARLIER', async () => {
    const host = createHost()
    installOpenModelStateAnchor(host.ctx, { stateAnchorEnabledOverride: true, stepIntervalOverride: 1, minPeriodicTokensOverride: 0, estimateContextTokens: () => 0 })
    const agent = agentOf('opendesign', 'glm-5', 'open-goal-history')

    await anchorLines(host, agent, 1, [user('First goal')])
    await anchorLines(host, agent, 2, [user('Second goal')])
    await anchorLines(host, agent, 3, [user('Third goal')])
    const fourth = await anchorLines(host, agent, 4, [user('Fourth goal')])

    expect(fourth.goal).toBe('GOAL: Fourth goal')
    expect(fourth.earlier).toBe('EARLIER (context only): Second goal | Third goal')
    expect(fourth.anchor).toContain('GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled')
    expect(fourth.anchor).not.toContain('EARLIER is context only and loses on any conflict')
  })

  it('V4.1 Flash：目标续跑不会把用户目标挤出，子代理以任务说明为目标', async () => {
    const host = createHost()
    installDeepSeekV41FlashStateAnchor(host.ctx, { mode: 'full', stepInterval: 1, minPeriodicTokens: 0, contextWatermarks: [], estimateContextTokens: () => 0 })
    const agent = agentOf('opendesign', 'deepseek-v4.1-flash-1017', 'flash-goal')

    await anchorLines(host, agent, 1, [user('Migrate settings storage')])
    for (let round = 1; round <= 4; round += 1) {
      const lines = await anchorLines(host, agent, 1 + round, [goalRound('Migrate settings storage and keep old keys readable', round)])
      expect(lines.goal).toBe('GOAL: Migrate settings storage and keep old keys readable')
      expect(lines.earlier).toBe('EARLIER (context only): Migrate settings storage')
    }
    expect((await anchorLines(host, agent, 9, [user('继续')])).goal).toBe('GOAL: Migrate settings storage and keep old keys readable')

    const child = agentOf('opendesign', 'deepseek-v4.1-flash-1017', 'flash-child')
    expect((await anchorLines(host, child, 1, [agentMessage('Review src/a.ts for races')])).goal).toBe('GOAL: Review src/a.ts for races')
    expect((await anchorLines(host, child, 2, [agentMessage('继续')])).goal).toBe('GOAL: Review src/a.ts for races')
  })

  it('V4.1 Flash：完成条件进入锚点尾部，周期规则不再暗示交付', async () => {
    const host = createHost()
    installDeepSeekV41FlashStateAnchor(host.ctx, { mode: 'full', stepInterval: 1, minPeriodicTokens: 0, contextWatermarks: [], estimateContextTokens: () => 0 })
    const agent = agentOf('deepseek-official', 'deepseek-flash', 'flash-contract')
    const anchored = await anchorLines(host, agent, 1, [user('修复登录；必须跑通且完善才能交付。')])
    const lines = anchored.anchor.split('\n')

    expect(anchored.goal).toBe('GOAL: 修复登录；')
    expect(lines.findIndex(line => line.startsWith('DONE-WHEN'))).toBeGreaterThan(lines.findIndex(line => line.startsWith('GOAL')))
    expect(lines.at(-1)).toMatch(/^RULE:/)
    expect(anchored.anchor).toContain('- 必须跑通且完善才能交付。')
    expect(anchored.anchor).toContain('verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check')
    expect(anchored.anchor).not.toMatch(/deliver|finish/i)
  })

  it('显式周期档跨家族保留 GOAL 修复与 EARLIER 规则', async () => {
    const routes = [
      ['opendesign', 'glm-5'],
      ['glm-coding-plan', 'GLM-5.2'],
      ['glm-coding-plan', 'GLM-5.3-Flash'],
      ['glm-coding-plan', 'GLM-5.4'],
      ['sub2api', 'deepseek-v4-pro'],
      ['minimax-code', 'minimax-m2.7'],
      ['minimax-code', 'minimax-m3'],
      ['minimax-code', 'minimax-m4'],
      ['qianwen-token-plan', 'qwen3'],
      ['qianwen-token-plan', 'qwen3.5'],
      ['step-code', 'step-3.5-flash'],
      ['step-code', 'step-5'],
      ['xiaomi-mimo', 'mimo-v2.6'],
      ['command-code', 'ling-3.1-flash'],
      ['tencent-tokenhub', 'hy3'],
      ['tencent-tokenhub', 'hy4'],
      ['longcat', 'longcat-2.0'],
      ['ollama', 'gpt-oss'],
    ] as const
    expect(Object.values(OPEN_MODEL_PROFILES).every(profile => profile.stateAnchor === true)).toBe(true)
    expect(routes.every(([provider, model]) => matchOpenModelProfile(model, provider) !== undefined)).toBe(true)
    const host = createHost()
    installOpenModelStateAnchor(host.ctx, { stateAnchorMode: 'full', stepIntervalOverride: 1, minPeriodicTokensOverride: 0, estimateContextTokens: () => 0 })

    for (const [provider, model] of routes) {
      const agent = agentOf(provider, model, `open-${provider}-${model}`, [
        { type: 'user/message', data: { content: text('修复求解器并补齐测试'), source: { kind: 'user' } } },
        { type: 'user/message', data: { content: text('progress reminder'), source: { kind: 'progress-updates-nudge', form: 'notice' } } },
      ])
      const recovered = await anchorLines(host, agent, 1, [])
      expect(recovered.goal, `${provider}/${model}`).toBe('GOAL: 修复求解器并补齐测试')

      const continued = await anchorLines(host, agent, 2, [user('继续修求解器直到跑通')])
      expect(continued.goal, `${provider}/${model}`).toContain('GOAL (later parts override earlier): 修复求解器并补齐测试')
      expect(continued.anchor, `${provider}/${model}`).toContain('DONE-WHEN (task-stated):')
      expect(continued.anchor, `${provider}/${model}`).toContain('继续修求解器直到跑通')
      const constrained = await anchorLines(host, agent, 3, [user('不要吝惜 Token，未完成不得停下')])
      expect(constrained.goal, `${provider}/${model}`).toContain('GOAL (later parts override earlier): 修复求解器并补齐测试')
      expect(constrained.anchor, `${provider}/${model}`).toContain('不要吝惜 Token，未完成不得停下')

      const redirected = await anchorLines(host, agent, 4, [user('Do not use approach A; switch to approach B')])
      expect(redirected.goal, `${provider}/${model}`).toBe('GOAL: Do not use approach A; switch to approach B')
      expect(redirected.earlier, `${provider}/${model}`).toContain('修复求解器并补齐测试')
      expect(redirected.anchor, `${provider}/${model}`).toContain('GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled')

      const child = agentOf(provider, model, `open-child-${provider}-${model}`)
      const mandated = await anchorLines(host, child, 1, [agentMessage('dsh-mandate-v2\n{"v":2,"note":"literal } brace"}\n\n## Goal\n审查开源模型状态锚')])
      expect(mandated.goal, `${provider}/${model}`).toBe('GOAL: 审查开源模型状态锚')
    }
  })

  it('全量下两套状态锚只为确需压缩的原始目标申请摘要，已缓存时直接复用', async () => {
    const host = createHost()
    const requests: Array<[string | undefined, string, { provider?: string; model?: string }]> = []
    let cached = false
    const goalSummary = {
      request(sessionId: string | undefined, source: string, route: { provider?: string; model?: string }) { requests.push([sessionId, source, route]) },
      lookup(source: string, route: { provider?: string; model?: string }) {
        return cached && source.includes('Qoder') && route.model !== undefined ? '1. 摘要一 2. 摘要二' : undefined
      },
    }
    installDeepSeekV41FlashStateAnchor(host.ctx, {
      mode: 'full',
      scaffoldingMode: () => 'full',
      stepInterval: 1, minPeriodicTokens: 0, contextWatermarks: [], estimateContextTokens: () => 0, goalSummary,
    })
    installOpenModelStateAnchor(host.ctx, {
      stateAnchorMode: 'full',
      scaffoldingMode: () => 'full',
      stateAnchorEnabledOverride: true,
      stepIntervalOverride: 1, minPeriodicTokensOverride: 0, estimateContextTokens: () => 0, goalSummary,
    })
    const flashAgent = agentOf('deepseek-official', 'deepseek-flash', 'flash-summary')
    const openAgent = agentOf('minimax-code', 'MiniMax-M4', 'open-summary')
    const brief = '修复 Qoder 注册恢复。'
    expect((await anchorLines(host, flashAgent, 1, [user(brief)])).goal).toContain(brief)
    expect((await anchorLines(host, openAgent, 1, [user(brief)])).goal).toContain(brief)
    expect(requests).toEqual([])
    const raw = '修复 Qoder 注册恢复。' + '保留调用方约束与现有配置。'.repeat(40) + '补齐测试并运行验证。'
    const initialFlash = await anchorLines(host, flashAgent, 2, [user(raw)])
    const initialOpen = await anchorLines(host, openAgent, 2, [user(raw)])
    expect(initialFlash.goal).toContain('Qoder')
    expect(initialOpen.goal).toContain('Qoder')
    cached = true
    const flash = await anchorLines(host, flashAgent, 3, [user('继续')])
    const open = await anchorLines(host, openAgent, 3, [user('继续')])

    expect(requests.map(([sessionId, source]) => [sessionId, source])).toEqual([['flash-summary', raw], ['open-summary', raw]])
    expect(requests[0]?.[2]).toMatchObject({ provider: 'deepseek-official', model: 'deepseek-flash' })
    expect(requests[1]?.[2]).toMatchObject({ provider: 'minimax-code', model: 'MiniMax-M4' })
    expect(flash.goal).toBe('GOAL: 1. 摘要一 2. 摘要二')
    expect(open.goal).toBe('GOAL: 1. 摘要一 2. 摘要二')
  })

  it('没有目标时不做周期注入', async () => {
    const host = createHost()
    installOpenModelStateAnchor(host.ctx, { stateAnchorEnabledOverride: true, stepIntervalOverride: 1, estimateContextTokens: () => 0 })
    const agent = agentOf('kimi-code', 'k3.1-pro', 'open-empty')
    const lines = await anchorLines(host, agent, 1, [{ role: 'user', content: text('tick'), source: { kind: 'schedule' } }], 3)
    expect(lines.anchor).toBe('')
  })
})
