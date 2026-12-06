// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  STEP_CODE_CACHE_READ_FIELD_ORDER,
  STEP_CODE_CACHE_WRITE_NOTE,
  STEP_CODE_PROVIDER_ID,
  STEP_CODE_ROUTE_PREFIX,
  type StepCodeAccountSummaryDto,
  type StepCodeCacheStatsDto,
  type StepCodeModelOption,
  type StepCodeQuotaSnapshotDto,
  type StepCodeStatusDto,
} from '../../../src/shared/step-code-contracts.ts'
import { StepCodeSection } from '../../../src/client/providers/step-code/StepCodeSection.tsx'
import { zh } from '../../../src/client/providers/step-code/locales.ts'

const PREFIX = STEP_CODE_ROUTE_PREFIX
const PROXY_ROUTE = '/api/dsh-chatgpt-subscription/proxy'

const DAY = 24 * 3_600_000

/** 一个池内账号。区域是凭据的属性，所以与 profile 一起给出。 */
function account(overrides: Partial<StepCodeAccountSummaryDto> = {}): StepCodeAccountSummaryDto {
  return {
    id: 'cn:primary',
    alias: 'me@stepfun.com',
    isPrimary: true,
    profile: 'step_plan',
    region: 'cn',
    accountName: '控制台显示名',
    ...overrides,
  }
}

function model(id: string, overrides: Partial<StepCodeModelOption> = {}): StepCodeModelOption {
  return {
    id,
    name: id,
    hint: '思考档位 low / high · 上下文 200K',
    enabled: false,
    defaultContextWindow: 200_000,
    contextWindow: 200_000,
    defaultMaxTokens: 200_000,
    reasoningEfforts: ['low', 'high'],
    thinkingDisableable: true,
    supportsImages: false,
    maxInputTokens: 200_000,
    profiles: ['step_plan'],
    description: null,
    ...overrides,
  }
}

function windowedQuota(overrides: Partial<StepCodeQuotaSnapshotDto> = {}): StepCodeQuotaSnapshotDto {
  return {
    kind: 'windowed',
    planName: 'Step Plan Pro',
    planFamily: 1,
    windows: [
      { key: 'five-hour', usedPercent: 42, resetsAt: Date.now() + 2 * 3_600_000 },
      // 上游没给有界额度时 usedPercent 为 null：「不知道」与「一点没花」必须长得不一样。
      { key: 'weekly', usedPercent: null, resetsAt: null },
    ],
    creditBuckets: [],
    renewsAt: Date.now() + 30 * DAY,
    fetchedAt: Date.now(),
    sources: ['/api/user/quota'],
    region: 'cn',
    resetCards: null,
    ...overrides,
  }
}

function creditQuota(overrides: Partial<StepCodeQuotaSnapshotDto> = {}): StepCodeQuotaSnapshotDto {
  return {
    kind: 'credit',
    planName: 'Step Plan Credit',
    planFamily: 2,
    windows: [],
    creditBuckets: [
      { total: 1_000_000, remaining: 250_000, expiresAt: Date.now() + 20 * DAY, resetsAt: Date.now() + 20 * DAY },
    ],
    renewsAt: Date.now() + 30 * DAY,
    fetchedAt: Date.now(),
    sources: ['/api/user/credit'],
    region: 'cn',
    resetCards: null,
    ...overrides,
  }
}

function status(overrides: Partial<StepCodeStatusDto> = {}): StepCodeStatusDto {
  return {
    enabled: true,
    authenticated: true,
    hasCredentials: true,
    providerId: STEP_CODE_PROVIDER_ID,
    storagePath: 'DPAPI: /tmp/step-code-credentials.json.dpapi',
    profile: 'step_plan',
    account: account(),
    quota: windowedQuota(),
    lastFetchedAt: Date.now(),
    quotaError: null,
    models: [
      model('step-3.5-flash', { enabled: true }),
      model('step-3.5-pro', { enabled: true, supportsImages: true }),
      model('step-2-mini'),
    ],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    login: { status: 'idle' },
    accounts: [account()],
    activeAccountId: 'cn:primary',
    rotationStrategy: 'sequential',
    cacheRequestParams: false,
    campaign: {
      enabled: false,
      state: 'disabled',
      checkedAt: null,
      lastAttemptAt: null,
      retryAfterSeconds: null,
      verifyUrl: null,
    },
    serving: true,
    conflict: null,
    ...overrides,
  }
}

let root: Root | null = null
let container: HTMLDivElement | null = null
let realFetch: typeof fetch | undefined

/** 挂载卡片；只在本线路前缀下应答，越界请求当场抛错。 */
async function mountSection(payload: StepCodeStatusDto): Promise<{
  node: HTMLDivElement
  calls: Array<{ url: string; method: string }>
}> {
  realFetch ??= globalThis.fetch
  const calls: Array<{ url: string; method: string }> = []
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? 'GET' })
    if (url === PROXY_ROUTE) {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    if (!url.startsWith(PREFIX)) throw new Error(`unexpected request outside ${PREFIX}: ${url}`)
    return Response.json({ ok: true, value: payload })
  }) as typeof fetch
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(StepCodeSection, {})))
  return { node: container, calls }
}

function groupOf(node: HTMLElement, heading: string): HTMLElement {
  return [...node.querySelectorAll<HTMLElement>('.dsha-group')]
    .find((group) => group.querySelector('.dsha-grouphead')?.textContent?.includes(heading))!
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  await act(async () => {
    try {
      root?.unmount()
    } catch {

    }
  })
  root = null
  container?.remove()
  container = null
  if (realFetch !== undefined) globalThis.fetch = realFetch
  realFetch = undefined
})

describe('Step Code 设置卡片', () => {
  it('一个 /status 读口渲染出账号区、额度区与模型清单，且只在自己的前缀下说话', async () => {
    const { node, calls } = await mountSection(status())


    expect(node.querySelector('.dsha-account-card')).not.toBeNull()
    expect(node.querySelectorAll('.dsha-account-card')).toHaveLength(1)
    // 账号自己的凭据属性也画出来了：区域是凭据的属性，不是请求的属性。
    expect(node.textContent).toContain(zh.regionCn)
    expect(node.textContent).toContain('控制台显示名')

    // 额度区：套餐名、套餐形态与本线路的每个窗口行。
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain('Step Plan Pro')
    expect(quotaGroup.textContent).toContain(zh.quotaKindWindowed)


    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(3)


    expect(calls.length).toBeGreaterThan(0)

    expect(calls.every((call) => call.url.startsWith(PREFIX) || call.url === PROXY_ROUTE)).toBe(true)
  })

  it('账号区与 Claude / GLM 同一形态：登录入口全在标题行，下面没有独立的「登录授权」区', async () => {
    const { node } = await mountSection(status())

    const head = [...node.querySelectorAll<HTMLElement>('.dsha-grouphead')]
      .find((entry) => entry.querySelector('.dsha-account-add-actions'))!
    expect(head).toBeDefined()
    const actions = [...head.querySelectorAll<HTMLButtonElement>('button.dsha-btn')]

    expect(actions.map((button) => button.textContent)).toEqual([zh.addAccount, zh.adopt])
    // 护栏：第三个按钮会被 .dsha-account-add-actions 的 flex-wrap 挤到下一行（需求方实测反馈），
    // 所以手工粘贴兜底留在下面的兜底入口行，不进标题行。
    expect(actions).toHaveLength(2)


    expect(node.textContent).not.toContain('登录授权')
    const paste = node.querySelector<HTMLButtonElement>('.dshsc-paste button[aria-expanded]')
    expect(paste).not.toBeNull()
    expect(paste!.closest('.dsha-grouphead')).toBeNull()
  })

  it('quota 为 null 不崩，且说「暂无配额数据」而不是画一条 0% 的条', async () => {
    // 没登录没额度是本线路最常见的状态（旧 host 还没发这个字段也算）。
    const { node } = await mountSection(status({ quota: null }))


    expect(node.querySelector('.dsha-page')).not.toBeNull()
    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(3)

    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaEmpty)
    // 「没数据」不得被渲染成「用完了」。
    expect(quotaGroup.querySelector('[role="progressbar"]')).toBeNull()
    expect(quotaGroup.textContent).not.toContain('0%')
  })

  it('两代套餐各画各的：老式窗口画百分比，Credit 桶画绝对量', async () => {
    const windowed = await mountSection(status({ quota: windowedQuota() }))
    const windowedQuotaGroup = groupOf(windowed.node, zh.quotaSection)
    expect(windowedQuotaGroup.textContent).toContain(zh.quotaKindWindowed)
    const windowBar = windowedQuotaGroup.querySelector('[role="progressbar"]')
    expect(windowBar?.getAttribute('aria-valuenow')).toBe('42')
    // 没给百分比的窗口说「上游没给已用百分比」，不是 0%。
    expect(windowedQuotaGroup.textContent).toContain(zh.quotaUsedUnknown)

    expect(windowedQuotaGroup.textContent).not.toContain(zh.quotaBucketRemaining)
    await act(async () => root!.unmount())
    root = null
    container?.remove()
    container = null

    const credit = await mountSection(status({ quota: creditQuota() }))
    const creditQuotaGroup = groupOf(credit.node, zh.quotaSection)
    expect(creditQuotaGroup.textContent).toContain(zh.quotaKindCredit)
    expect(creditQuotaGroup.textContent).toContain(zh.quotaWindowCredit)
    expect(creditQuotaGroup.textContent).toContain(zh.quotaBucketRemaining)
    expect(creditQuotaGroup.querySelector('.dshsc-bucket')).not.toBeNull()

    expect(creditQuotaGroup.querySelector('[role="progressbar"]')).toBeNull()
    expect(creditQuotaGroup.textContent).not.toContain('25%')
  })

  it('缓存区只有 token 维度：不出现任何金额，写侧显式声明恒为 0', async () => {
    const cacheStats: StepCodeCacheStatsDto = {
      cacheReadTokens: 600,
      missedInputTokens: 400,
      // 本线路恒为 0：这不是「这次恰好没写缓存」，是线路事实。
      cacheWriteTokens: 0,
      requests: 3,
    }
    const { node } = await mountSection(status({ cacheStats }))
    const cacheGroup = groupOf(node, zh.cacheSection)
    const text = cacheGroup.textContent ?? ''


    expect(text).toContain(zh.cacheReadTokens)
    expect(text).toContain(zh.cacheMissedTokens)
    expect(text).toContain('600')
    expect(text).toContain('400')
    expect(text).toContain('60%')
    expect(text).toContain(STEP_CODE_CACHE_READ_FIELD_ORDER.join(' → '))

    // 写侧：标出线路事实，且显式带上那个常量本身，而不是画一条永远是 0 的条。
    expect(text).toContain(zh.cacheWriteNote)
    expect(text).toContain(zh.cacheWriteNoteValue)
    expect(text).toContain(STEP_CODE_CACHE_WRITE_NOTE)
    expect(text).toContain(zh.cacheWriteNoteHint)


    expect(text).not.toMatch(/[¥￥$€]|\b(?:USD|CNY|RMB)\b|元/)
    expect(text).toContain(zh.cachePricingNote)
    expect(cacheGroup.querySelector('[data-dsh-part="step-cache-hint"]')).toBeNull()
  })

  it('只在 host 给出 TTL 证据时显示缓存过期提示', async () => {
    const { node } = await mountSection(status({
      cacheHint: { idleMs: 6 * 60_000, totalTokens: 2_048 },
    }))
    const cacheGroup = groupOf(node, zh.cacheSection)
    const hint = cacheGroup.querySelector('[data-dsh-part="step-cache-hint"]')
    expect(hint).not.toBeNull()
    expect(hint?.textContent).toBe(zh.cacheExpiredHint.replace('{minutes}', '6'))
  })

  it('认不出套餐形状时只说「认不出」，一个进度条都不画', async () => {
    const { node } = await mountSection(status({
      quota: windowedQuota({ kind: 'unknown', windows: [], creditBuckets: [], planName: null }),
    }))
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaKindUnknown)
    expect(quotaGroup.querySelector('[role="progressbar"]')).toBeNull()
  })

  it('重置卡只展示明确读到的数量，零张与未知分开，且没有使用按钮', async () => {
    const zero = await mountSection(status({ quota: windowedQuota({ resetCards: 0 }) }))
    const zeroGroup = groupOf(zero.node, zh.quotaSection)
    expect(zeroGroup.textContent).toContain(zh.quotaResetCards)
    expect(zeroGroup.textContent).toContain(zh.quotaResetCardsValue.replace('{count}', '0'))
    expect(zeroGroup.textContent).toContain(zh.quotaResetCardsNote)
    expect([...zeroGroup.querySelectorAll('button')].some((button) => button.textContent === zh.quotaResetCards)).toBe(false)

    await act(async () => root!.unmount())
    root = null
    container?.remove()
    container = null

    const unknown = await mountSection(status({ quota: windowedQuota({ resetCards: null }) }))
    const unknownGroup = groupOf(unknown.node, zh.quotaSection)
    expect(unknownGroup.textContent).not.toContain(zh.quotaResetCards)
  })

  it('额度活动默认关闭，状态与认证入口分开渲染', async () => {
    const { node } = await mountSection(status({
      campaign: {
        enabled: false,
        state: 'verification_required',
        checkedAt: Date.now(),
        lastAttemptAt: null,
        retryAfterSeconds: null,
        verifyUrl: 'https://platform.stepfun.com/security',
      },
    }))
    const campaignGroup = groupOf(node, zh.campaignSection)
    const toggle = campaignGroup.querySelector<HTMLInputElement>(`input[aria-label="${zh.campaignAutoClaim}"]`)
    expect(toggle?.checked).toBe(false)
    expect(campaignGroup.textContent).toContain(zh.campaignStateVerificationRequired)
    expect(campaignGroup.querySelector<HTMLAnchorElement>(`a[href="https://platform.stepfun.com/security"]`)).not.toBeNull()
    expect(campaignGroup.textContent).toContain(zh.campaignScope)
  })

  it('旧 host 缺活动与重置卡字段时保持关闭且不提供操作', async () => {
    const legacy = status()
    delete (legacy as Partial<StepCodeStatusDto>).campaign
    const legacyQuota = windowedQuota()
    delete (legacyQuota as Partial<StepCodeQuotaSnapshotDto>).resetCards
    legacy.quota = legacyQuota

    const { node } = await mountSection(legacy)
    const campaignGroup = groupOf(node, zh.campaignSection)
    const toggle = campaignGroup.querySelector<HTMLInputElement>(`input[aria-label="${zh.campaignAutoClaim}"]`)
    expect(toggle?.checked).toBe(false)
    expect(toggle?.disabled).toBe(true)
    expect(groupOf(node, zh.quotaSection).textContent).not.toContain(zh.quotaResetCards)
  })
})
