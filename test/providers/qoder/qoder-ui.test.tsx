// @vitest-environment jsdom
/**
 * Qoder（订阅）设置卡片。
 *
 * 覆盖的是本线路在 UI 上必须成立的五件事，每一件都在别的线路里不成立：
 *
 *   1. 卡片能从自己的 /qoder/api 读口渲染出账号区、额度区与模型清单；
 *   2. 区域选择：全球区的账号区标题行有浏览器登录按钮，中国站**没有**（它没有设备流）；
 *   3. quota 为 null（没登录 / 没读到）时不崩，且说「还没有读到额度」而不是画 0%；
 *   4. 额度桶画**绝对量**（剩余/总额 + 单位），绝不画成一条「看起来一样」的进度条；
 *   5. 缓存区**只有 token 维度**：整页不出现任何金额，没样本就是占位符而不是 0%。
 *
 * 全程 mock fetch，且**只在本线路自己的前缀下应答**：越界的请求直接抛错。
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  QODER_PROVIDER_ID,
  QODER_ROUTE_PREFIX,
  type QoderAccountSummaryDto,
  type QoderModelOption,
  type QoderQuotaSnapshotDto,
  type QoderStatusDto,
} from '../../../src/shared/qoder-contracts.ts'
import { QoderPromotionBanner, QoderSection, qoderPromotionState } from '../../../src/client/providers/qoder/QoderSection.tsx'
import { zh } from '../../../src/client/providers/qoder/locales.ts'

const PREFIX = QODER_ROUTE_PREFIX
/** The plugin-level proxy snapshot every line card reads beside its own routes. */
const PROXY_ROUTE = '/api/dsh-chatgpt-subscription/proxy'

/** 一个池内账号。区域是凭据的属性。 */
function account(overrides: Partial<QoderAccountSummaryDto> = {}): QoderAccountSummaryDto {
  return {
    id: 'global:u-1',
    alias: 'me@qoder.com',
    isPrimary: true,
    region: 'global',
    origin: 'device',
    accountName: 'Qoder User',
    ...overrides,
  }
}

/** host 由运行时发现的目录给出的模型行；hint 由 host 生成，客户端一个字都不改写。 */
function model(id: string, overrides: Partial<QoderModelOption> = {}): QoderModelOption {
  return {
    id,
    name: id,
    hint: '',
    enabled: false,
    defaultContextWindow: 1_000_000,
    contextWindow: 1_000_000,
    defaultMaxTokens: 131_072,
    reasoningEfforts: ['low', 'high'],
    thinkingDisableable: true,
    supportsImages: false,
    regions: ['global'],
    description: null,
    ...overrides,
  }
}

/** 三桶齐备的快照。 */
function quota(overrides: Partial<QoderQuotaSnapshotDto> = {}): QoderQuotaSnapshotDto {
  return {
    buckets: [
      { kind: 'personal', total: 1500, used: 300, remaining: 1200, unit: 'Credits' },
      { kind: 'add-on', total: 500, used: null, remaining: 500, unit: 'Credits' },
    ],
    expiresAt: Date.now() + 20 * 24 * 3_600_000,
    quotaExceeded: false,
    upgradeUrl: null,
    fetchedAt: Date.now(),
    region: 'global',
    ...overrides,
  }
}

function status(overrides: Partial<QoderStatusDto> = {}): QoderStatusDto {
  return {
    enabled: true,
    authenticated: true,
    hasCredentials: true,
    providerId: QODER_PROVIDER_ID,
    storagePath: 'DPAPI: /tmp/qoder-credentials.json.dpapi',
    region: 'global',
    account: account(),
    quota: quota(),
    lastFetchedAt: Date.now(),
    quotaError: null,
    models: [
      model('Lite', { enabled: true }),
      model('Ultimate', { enabled: true, supportsImages: true }),
      model('Efficient'),
    ],
    // 出厂状态：不过滤（三态的中间那一格）。
    enabledModelIds: null,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    login: { status: 'idle' },
    accounts: [account()],
    activeAccountId: 'global:u-1',
    rotationStrategy: 'sequential',
    serving: true,
    conflict: null,
    ...overrides,
  }
}

let root: Root | null = null
let container: HTMLDivElement | null = null
let realFetch: typeof fetch | undefined

/**
 * 挂载卡片；只在本线路前缀下应答，越界请求当场抛错。
 *
 * `answered` 可以按路由给出不同的应答：目录补拉那两条用例需要 `/catalog/refresh`
 * 回一份**不同**的状态（真实目录），否则看不出「模型列表被替换了」。
 */
async function mountSection(payload: QoderStatusDto, options: {
  answered?: (input: { url: string; method: string }) => QoderStatusDto
} = {}): Promise<{
  node: HTMLDivElement
  calls: Array<{ url: string; method: string; body?: unknown }>
}> {
  realFetch ??= globalThis.fetch
  // body 也记下来：模型勾选的三态（null / [] / 白名单）就是靠请求体区分的。
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({
      url,
      method,
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
    })
    // The per-line proxy card reads the plugin-level snapshot; it is the one
    // request this tab makes outside its own prefix, and it is deliberate.
    if (url === PROXY_ROUTE) {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    if (!url.startsWith(PREFIX)) throw new Error('unexpected request outside ' + PREFIX + ': ' + url)
    const value = options.answered?.({ url, method }) ?? payload
    return Response.json({ ok: true, value })
  }) as typeof fetch
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(QoderSection, {})))
  return { node: container, calls }
}

/** 按组标题取出本线路的某个区块（卡片是一串 .dsha-group）。 */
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
      // 已经卸载过。
    }
  })
  root = null
  container?.remove()
  container = null
  if (realFetch !== undefined) globalThis.fetch = realFetch
  realFetch = undefined
})

describe('Qoder 设置卡片', () => {
  it('一个 /status 读口渲染出账号区、额度区与模型清单，且只在自己的前缀下说话', async () => {
    const { node, calls } = await mountSection(status())

    // 账号区：共享账号池卡片；账号的区域与显示名画出来了。
    expect(node.querySelector('.dsha-account-card')).not.toBeNull()
    expect(node.textContent).toContain(zh.regionGlobal)
    expect(node.textContent).toContain('Qoder User')

    // 额度区：个人桶与加购桶各一行，绝对量与单位。
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaBucketPersonal)
    expect(quotaGroup.textContent).toContain(zh.quotaBucketAddOn)
    expect(quotaGroup.textContent).toContain('Credits')

    // 模型区：目录里的每一行都在。
    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(3)

    // 一个网络包都不许发到本线路的前缀之外。
    expect(calls.length).toBeGreaterThan(0)
    // Every call is either this line's own route or the shared proxy snapshot.
    expect(calls.every((call) => call.url.startsWith(PREFIX) || call.url === PROXY_ROUTE)).toBe(true)
  })

  it('上游说额度已用尽时，额度区先说这件事，并给出上游给的升级页', async () => {
    const payload = status({
      quota: quota({
        // 三只桶都是 0：数字上看不出「用尽了」，只有上游明说的那个事实能说清。
        buckets: [{ kind: 'personal', total: 0, used: 0, remaining: 0, unit: 'Credits' }],
        quotaExceeded: true,
        upgradeUrl: 'https://qoder.com/pricing?client=qoder',
      }),
    })
    const { node } = await mountSection(payload)
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaExceeded)
    const link = quotaGroup.querySelector<HTMLAnchorElement>('a[href="https://qoder.com/pricing?client=qoder"]')
    expect(link).not.toBeNull()
    expect(link!.textContent).toBe(zh.quotaUpgradeLink)
  })

  it('上游没说额度用尽时，额度区不多这句话', async () => {
    const { node } = await mountSection(status())
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).not.toContain(zh.quotaExceeded)
    expect(quotaGroup.querySelector('a')).toBeNull()
  })

  it('每一行模型都带能力摘要：窗口 · 输入模态 · 档位 · 输出预算', async () => {
    const payload = status({
      models: [
        model('Lite', { enabled: true }),
        model('Ultimate', { enabled: true, supportsImages: true }),
        model('Efficient', { reasoningEfforts: [], thinkingDisableable: false }),
        // 用户覆盖过的窗口按覆盖值显示（defaultContextWindow 仍是目录值）。
        model('Overridden', { defaultContextWindow: 1_000_000, contextWindow: 200_000 }),
      ],
    })
    const { node } = await mountSection(payload)
    const rows = [...node.querySelectorAll<HTMLElement>('.dsh-mcl-option')]
    const hintOf = (id: string) => rows.find((row) => row.title === id)!.querySelector('.dsh-mcl-hint')?.textContent
    // 文本模型：窗口 1M、单模态、两档、输出 131k。
    expect(hintOf('Lite')).toBe('1M · text · 档位 low/high · 输出 131k')
    // 收图的模型如实写 text+image；不按模型名推断。
    expect(hintOf('Ultimate')).toBe('1M · text+image · 档位 low/high · 输出 131k')
    // 目录没给档位的模型说「无档位」，不是留空也不是套默认三档。
    expect(hintOf('Efficient')).toBe('1M · text · 无档位 · 输出 131k')
    expect(hintOf('Overridden')).toContain('200k ·')
  })

  it('模型行尾显示目录倍率；0 显示免费，未声明不补 1×', async () => {
    const payload = status({
      models: [
        model('Lite', { enabled: true, priceFactor: 0.16 }),
        model('Ultimate', { enabled: true, priceFactor: 0 }),
        model('Efficient'),
      ],
    })
    const { node } = await mountSection(payload)
    const rows = [...node.querySelectorAll<HTMLElement>('.dsh-mcl-option')]
    const metaOf = (id: string) => rows.find((row) => row.title === id)!.querySelector('.dsh-mcl-meta')?.textContent
    expect(metaOf('Lite')).toBe('0.16×')
    expect(metaOf('Ultimate')).toBe('免费')
    expect(metaOf('Efficient')).toBeUndefined()
    const banner = node.querySelector<HTMLElement>('.dshq-promotion')
    expect(banner).not.toBeNull()
    expect(banner!.getAttribute('title')).toBe(zh.promotionWindow)
    expect(banner!.textContent).toContain('错峰折扣')
  })

  it('错峰时段按 UTC+8 的 22:00–08:00 计算', () => {
    // 21:41:43（UTC+8）到 22:00 还有 18 分 17 秒。
    expect(qoderPromotionState(Date.UTC(2026, 11, 5, 13, 41, 43)))
      .toEqual({ live: false, countdown: '00:18:17' })
    // 22:00 起生效，08:00 整点退出。
    expect(qoderPromotionState(Date.UTC(2026, 11, 5, 14, 0, 0)))
      .toEqual({ live: true, countdown: '00:00:00' })
    expect(qoderPromotionState(Date.UTC(2026, 11, 5, 23, 59, 59)).live).toBe(true)
    expect(qoderPromotionState(Date.UTC(2026, 11, 6, 0, 0, 0)))
      .toEqual({ live: false, countdown: '14:00:00' })
  })

  it('错峰横幅分别渲染倒计时与已生效文案', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(createElement(QoderPromotionBanner, {
      t: zh,
      now: Date.UTC(2026, 11, 5, 13, 41, 43),
    })))
    expect(container.querySelector('.dshq-promotion')?.textContent).toBe('错峰折扣 00:18:17 后开启！22:00–08:00（UTC+8）')
    expect(container.querySelector('.dshq-promotion')?.getAttribute('data-live')).toBe('false')

    await act(async () => root!.render(createElement(QoderPromotionBanner, {
      t: zh,
      now: Date.UTC(2026, 11, 5, 14, 30, 0),
    })))
    expect(container.querySelector('.dshq-promotion')?.textContent).toBe('错峰折扣已生效！22:00–08:00（UTC+8）')
    expect(container.querySelector('.dshq-promotion')?.getAttribute('data-live')).toBe('true')
  })

  it('模型勾选走三态：「全不选」提交空数组（全关），「全选」提交全部 id', async () => {
    // 出厂 null = 不过滤：目录里的每一行都勾着，所以「全不选」必须可点。
    const payload = status({ models: ['Lite', 'Ultimate', 'Efficient'].map((id) => model(id, { enabled: true })) })
    const { node, calls } = await mountSection(payload)
    const actions = [...node.querySelectorAll<HTMLButtonElement>('.dsh-mcl-action')]
    const clear = actions.find((button) => button.textContent === zh.unselectAll)!
    const select = actions.find((button) => button.textContent === zh.selectAll)!

    expect(clear.disabled).toBe(false)
    expect(select.disabled).toBe(true)

    await act(async () => clear.click())
    const cleared = calls.filter((call) => call.url === PREFIX + '/settings')
    // 空数组是「全部模型都不可用」，不是「回到不过滤」。
    expect(cleared[cleared.length - 1]?.body).toEqual({ enabledModelIds: [] })

  })

  it('「全选」在「全关」状态下提交全部 id，把模型全部恢复', async () => {
    // host 回的是「全关」：状态里的每一行都不勾，此时「全选」才是可点的那一个。
    const payload = status({
      enabledModelIds: [],
      models: ['Lite', 'Ultimate', 'Efficient'].map((id) => model(id, { enabled: false })),
    })
    const { node, calls } = await mountSection(payload)
    const select = [...node.querySelectorAll<HTMLButtonElement>('.dsh-mcl-action')]
      .find((button) => button.textContent === zh.selectAll)!
    expect(select.disabled).toBe(false)
    await act(async () => select.click())
    const posts = calls.filter((call) => call.url === PREFIX + '/settings')
    expect(posts[posts.length - 1]?.body).toEqual({ enabledModelIds: payload.models.map((model) => model.id) })
  })

  it('模型行的单勾在「不过滤」时先物化成显式白名单，否则这一勾会被读回全开', async () => {
    const payload = status()
    const { node, calls } = await mountSection(payload)
    await act(async () => node.querySelector<HTMLButtonElement>('.dsh-mcl-option[title="Lite"]')?.click())
    const posts = calls.filter((call) => call.url === PREFIX + '/settings')
    // Lite 原本是勾着的，这一下把它关掉：结果是「其余两个」的显式白名单。
    expect(posts[posts.length - 1]?.body).toEqual({ enabledModelIds: ['Ultimate'] })
  })

  it('账号区标题行最多两个按钮：浏览器登录（仅全球区）+ 导入', async () => {
    const { node } = await mountSection(status())
    const head = [...node.querySelectorAll<HTMLElement>('.dsha-grouphead')]
      .find((entry) => entry.querySelector('.dsha-account-add-actions'))!
    expect(head).toBeDefined()
    const actions = [...head.querySelectorAll<HTMLButtonElement>('button.dsha-btn')]
    expect(actions.map((button) => button.textContent)).toEqual([zh.addAccount, zh.adopt])
    // 护栏：第三个按钮会被挤到下一行，所以 PAT 粘贴留在下面的兜底入口行。
    expect(actions).toHaveLength(2)
    // idle 时不渲染登录流程块（临时内容不占版面）。
    expect(node.querySelector('.dshq-flow')).toBeNull()
    const paste = node.querySelector<HTMLButtonElement>('.dshq-paste button[aria-expanded]')
    expect(paste).not.toBeNull()
    expect(paste!.closest('.dsha-grouphead')).toBeNull()
  })

  it('中国站没有浏览器登录按钮（它没有设备流），只剩导入', async () => {
    // 账号与「下一次登录」都在中国站。
    const { node } = await mountSection(status({
      region: 'cn',
      account: account({ region: 'cn' }),
      accounts: [account({ region: 'cn' })],
    }))
    const head = [...node.querySelectorAll<HTMLElement>('.dsha-grouphead')]
      .find((entry) => entry.querySelector('.dsha-account-add-actions'))!
    const actions = [...head.querySelectorAll<HTMLButtonElement>('button.dsha-btn')]
    expect(actions.map((button) => button.textContent)).toEqual([zh.adopt])
  })

  it('quota 为 null 不崩，且说「还没有读到额度」而不是画 0%', async () => {
    const { node } = await mountSection(status({ quota: null }))
    expect(node.querySelector('.dsha-page')).not.toBeNull()
    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(3)
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaEmpty)
    // 「没数据」不得被渲染成「用完了」。
    expect(quotaGroup.textContent).not.toContain('0%')
    expect(quotaGroup.querySelector('[role="progressbar"]')).toBeNull()
  })

  it('额度桶画绝对量而不是进度条：剩余/总额 + 单位；used 缺失时不画百分比', async () => {
    const { node } = await mountSection(status({ quota: quota() }))
    const quotaGroup = groupOf(node, zh.quotaSection)
    // 个人桶：1200 / 1500 Credits，已用 20%。
    expect(quotaGroup.textContent).toContain('1,200')
    expect(quotaGroup.textContent).toContain('1,500')
    expect(quotaGroup.textContent).toContain('20%')
    // 加购桶的 used 缺失：那一行没有百分比。
    const rows = [...quotaGroup.querySelectorAll<HTMLElement>('.dshq-quota-row')]
    const addOnRow = rows.find((row) => row.textContent?.includes(zh.quotaBucketAddOn))!
    expect(addOnRow.textContent).not.toContain('%')
    // 没有任何 progressbar：桶是绝对量，折成百分比需要发明一个分母。
    expect(quotaGroup.querySelector('[role="progressbar"]')).toBeNull()
  })

  /**
   * 「进来就自动拿到账号真实可用的模型」的客户端一半。
   *
   * host 的 /status 只读缓存，首屏因此常常拿到随包兜底表；它同时用
   * catalogRefreshing 告诉卡片「真实目录马上到」。卡片要做的不是等 60 秒轮询，
   * 而是静默补拉一次。三条一起钉住：确实补拉了、模型列表被替换了、而且这条
   * 路径上没有 busy 也没有错误。
   */
  it('首屏拿到兜底目录时静默补拉一次，并用真实目录替换模型列表', async () => {
    const bundled = ['Lite', 'Ultimate', 'Efficient'].map((id) => model(id, { enabled: true }))
    const real = ['Qwen3.8-Max', 'Qwen3.7-Plus'].map((id) => model(id, { enabled: true }))
    const { node, calls } = await mountSection(
      status({ models: bundled, catalogRefreshing: true }),
      {
        answered: ({ url }) => (url.endsWith('/catalog/refresh')
          ? status({ models: real, catalogRefreshing: false })
          : status({ models: bundled, catalogRefreshing: true })),
      },
    )

    // 补拉发生了，而且是本线路的目录刷新路由。
    const pulls = calls.filter((call) => call.url === PREFIX + '/catalog/refresh')
    expect(pulls).toHaveLength(1)

    // 模型列表被真实目录替换了。
    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(2)
    expect(node.textContent).toContain('Qwen3.8-Max')

    // 静默：没有弹出任何错误块（这条路径不设 busy、不报错）。
    expect(node.querySelector('.dsha-error')).toBeNull()
  })

  it('已经拉过就不再拉：catalogRefreshing 一直是 true 也只补一次', async () => {
    // 上游目录一直取不到的情形：host 每一拍都说「还在刷新」，而缓存仍然是空的。
    // 没有「只试一次」的护栏，这里会变成每一拍都补拉一次。
    const bundled = [model('Lite', { enabled: true })]
    const { node, calls } = await mountSection(
      status({ models: bundled, catalogRefreshing: true }),
      {
        answered: () => status({ models: bundled, catalogRefreshing: true }),
      },
    )
    expect(calls.filter((call) => call.url === PREFIX + '/catalog/refresh')).toHaveLength(1)

    // 让 60 秒轮询与可见性切换各走一拍：补拉次数必须还是 1。
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    vi.useFakeTimers()
    try {
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
    } finally {
      vi.useRealTimers()
    }
    // 这一条断言是上一句的前提：没有它，一次都没轮询过的测试同样「只拉了 1 次」，
    // 那就什么也没证明。
    expect(calls.filter((call) => call.url === PREFIX + '/status').length).toBeGreaterThan(1)
    expect(calls.filter((call) => call.url === PREFIX + '/catalog/refresh')).toHaveLength(1)
    // 卡片没有因为「目录没到」而报错：兜底表继续渲染。
    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(1)
  })

  it('缓存区只有 token 维度：不出现任何金额，没样本就是占位符', async () => {
    const withStats = await mountSection(status({
      cacheStats: {
        cacheReadTokens: 600,
        missedInputTokens: 400,
        cacheWriteTokens: 0,
        requests: 3,
        recent: [{
          at: 1,
          model: 'Step-5',
          account: 'acct1234',
          session: 'sess1234',
          system: 'sys12345',
          tools: 'tool1234',
          messages: 4,
          bodyChars: 1024,
          inputTokens: 1000,
          cacheReadTokens: 600,
          cacheWriteTokens: 0,
        }],
      },
    }))
    const cacheGroup = groupOf(withStats.node, zh.cacheSection)
    const text = cacheGroup.textContent ?? ''
    expect(text).toContain(zh.cacheReadTokens)
    expect(text).toContain('600')
    expect(text).toContain('400')
    expect(text).toContain('60%')
    expect(text).toContain(zh.cacheRecentTitle)
    expect(text).toContain('Step-5')
    expect(text).toContain('acct1234')
    // 整页没有金额：订阅没有公开的 token 单价，$ 符号一个都不该出现。
    expect(text).not.toContain('$')
    await act(async () => root!.unmount())
    root = null
    container?.remove()
    container = null

    const noStats = await mountSection(status())
    const emptyGroup = groupOf(noStats.node, zh.cacheSection)
    expect(emptyGroup.textContent).toContain(zh.cacheEmpty)
    expect(emptyGroup.textContent).not.toContain('0%')
  })
})
