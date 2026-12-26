// @vitest-environment jsdom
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
import { formatDate } from '../../../src/client/common/format.ts'

const PREFIX = QODER_ROUTE_PREFIX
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
  failManual?: string
} = {}): Promise<{
  node: HTMLDivElement
  calls: Array<{ url: string; method: string; body?: unknown }>
}> {
  realFetch ??= globalThis.fetch
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({
      url,
      method,
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
    })
    if (url === PROXY_ROUTE) {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    if (url === PREFIX + '/login/manual' && options.failManual !== undefined) {
      return Response.json({ ok: false, error: options.failManual })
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

describe('Qoder 设置卡片', () => {
  it('一个 /status 读口渲染出账号区、额度区与模型清单，且只在自己的前缀下说话', async () => {
    const { node, calls } = await mountSection(status())

    expect(node.querySelector('.dsha-account-card')).not.toBeNull()
    expect(node.textContent).toContain(zh.regionGlobal)
    expect(node.textContent).toContain('Qoder User')

    // 额度区：个人桶与加购桶各一行，绝对量与单位。
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaBucketPersonal)
    expect(quotaGroup.textContent).toContain(zh.quotaBucketAddOn)
    expect(quotaGroup.textContent).toContain('Credits')

    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(3)

    expect(calls.length).toBeGreaterThan(0)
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

  it('SOTA 专属积分逐包显示余额与到期时间', async () => {
    const expiresAt = Date.UTC(2026, 11, 7, 12)
    const payload = status({
      quota: quota({
        buckets: [{
          kind: 'sota', total: 10_000, used: 0, remaining: 10_000, unit: 'credits',
          expiresAt, available: true,
        }],
      }),
    })
    const { node } = await mountSection(payload)
    const quotaGroup = groupOf(node, zh.quotaSection)
    expect(quotaGroup.textContent).toContain(zh.quotaBucketSota)
    expect(quotaGroup.textContent).toContain('10,000')
    expect(quotaGroup.textContent).toContain(zh.quotaBucketExpiresAt.replace('{time}', formatDate(expiresAt)))
  })

  it('SOTA 保护开关默认关闭，点击后只写自己的设置字段', async () => {
    const { node, calls } = await mountSection(status())
    const label = [...node.querySelectorAll('label')]
      .find((candidate) => candidate.textContent?.includes(zh.sotaModelsRequireCredits))!
    const checkbox = label.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox.checked).toBe(false)

    await act(async () => { checkbox.click() })
    const write = calls.find((call) => call.url.endsWith('/settings') && call.method === 'POST')
    expect(write?.body).toEqual({ sotaModelsRequireCredits: true })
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
        model('Overridden', { defaultContextWindow: 1_000_000, contextWindow: 200_000 }),
        model('DefaultFallback', { defaultMaxTokens: 32_000, baseMaxTokens: 32_000, maxTokensSource: 'default' }),
      ],
    })
    const { node } = await mountSection(payload)
    const rows = [...node.querySelectorAll<HTMLElement>('.dsh-mcl-option')]
    const hintOf = (id: string) => rows.find((row) => row.title === id)!.querySelector('.dsh-mcl-hint')?.textContent
    expect(hintOf('Lite')).toBe('1M · text+image · 档位 low/high · 输出 131k')
    expect(hintOf('Ultimate')).toBe('1M · text+image · 档位 low/high · 输出 131k')
    // 目录没给档位的模型说「无档位」，不是留空也不是套默认三档。
    expect(hintOf('Efficient')).toBe('1M · text+image · 无档位 · 输出 131k')
    expect(hintOf('Overridden')).toContain('200k ·')
    expect(hintOf('DefaultFallback')).toBe('1M · text+image · 档位 low/high · 默认输出 32k')
  })

  it('单次输出上限分组位于上下文窗口之后、额度之前，支持编辑、校验、单项重置与全部重置', async () => {
    let current = status({
      models: [
        model('Kimi-K3.2-Flash', {
          enabled: true,
          defaultMaxTokens: 32_000,
          baseMaxTokens: 32_000,
          maxTokensSource: 'default',
        }),
        model('Lite', {
          enabled: true,
          defaultMaxTokens: 64_000,
          baseMaxTokens: 32_000,
          maxTokensSource: 'override',
        }),
      ],
      maxTokensOverrides: { Lite: 64_000 },
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { node, calls } = await mountSection(current, {
      answered: ({ url, method }) => {
        if (url === PREFIX + '/settings' && method === 'POST') return current
        return current
      },
    })
    try {
      const headings = [...node.querySelectorAll<HTMLElement>('.dsha-group .dsha-grouphead h3')]
        .map((el) => el.textContent)
      const contextIdx = headings.indexOf(zh.contextWindowSection)
      const maxTokensIdx = headings.indexOf(zh.maxTokensSection)
      const quotaIdx = headings.indexOf(zh.quotaSection)
      expect(maxTokensIdx).toBe(contextIdx + 1)
      expect(quotaIdx).toBe(maxTokensIdx + 1)

      const maxGroup = groupOf(node, zh.maxTokensSection)
      expect(maxGroup.textContent).toContain('32k')
      expect(maxGroup.textContent).toContain('兜底预算')

      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      const kimiInput = maxGroup.querySelector<HTMLInputElement>(`input[aria-label="Kimi-K3.2-Flash ${zh.maxTokensSection}"]`)!
      expect(kimiInput.value).toBe('32K')

      const kimiRow = kimiInput.closest<HTMLElement>('.dsha-context-row')!
      const kimiSave = [...kimiRow.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === zh.save)!
      const kimiReset = kimiRow.querySelector<HTMLButtonElement>(`button[aria-label="Kimi-K3.2-Flash ${zh.maxTokensSection} ${zh.contextWindowReset}"]`)!
      expect(kimiReset.disabled).toBe(true)

      await act(async () => {
        setter.call(kimiInput, '2M')
        kimiInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { kimiSave.click() })
      expect(node.querySelector('[role="alert"]')?.textContent).toContain('2M')
      expect(calls.filter((call) => call.url === PREFIX + '/settings')).toHaveLength(0)

      current = status({
        ...current,
        models: [
          model('Kimi-K3.2-Flash', {
            enabled: true,
            defaultMaxTokens: 100_000,
            baseMaxTokens: 32_000,
            maxTokensSource: 'override',
          }),
          current.models[1]!,
        ],
        maxTokensOverrides: { Lite: 64_000, 'Kimi-K3.2-Flash': 100_000 },
      })
      await act(async () => {
        setter.call(kimiInput, '100k')
        kimiInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { kimiSave.click() })
      expect(calls.filter((call) => call.url === PREFIX + '/settings').at(-1)?.body)
        .toEqual({ maxTokensOverrides: { 'Kimi-K3.2-Flash': 100_000 } })
      expect(kimiInput.value).toBe('100K')
      expect(kimiReset.disabled).toBe(false)

      current = status({
        ...current,
        models: [
          model('Kimi-K3.2-Flash', {
            enabled: true,
            defaultMaxTokens: 32_000,
            baseMaxTokens: 32_000,
            maxTokensSource: 'default',
          }),
          current.models[1]!,
        ],
        maxTokensOverrides: { Lite: 64_000 },
      })
      await act(async () => { kimiReset.click() })
      expect(calls.filter((call) => call.url === PREFIX + '/settings').at(-1)?.body)
        .toEqual({ maxTokensOverrides: { 'Kimi-K3.2-Flash': null } })
      expect(kimiInput.value).toBe('32K')

      current = status({
        ...current,
        models: [
          current.models[0]!,
          model('Lite', {
            enabled: true,
            defaultMaxTokens: 32_000,
            baseMaxTokens: 32_000,
            maxTokensSource: 'default',
          }),
        ],
        maxTokensOverrides: {},
      })
      const resetAll = [...maxGroup.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === zh.contextWindowResetAll)!
      await act(async () => { resetAll.click() })
      expect(confirmSpy).toHaveBeenCalledWith(zh.maxTokensResetAllConfirm)
      expect(calls.filter((call) => call.url === PREFIX + '/settings').at(-1)?.body)
        .toEqual({ maxTokensOverrides: { Lite: null } })
    } finally {
      confirmSpy.mockRestore()
    }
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
    expect(qoderPromotionState(Date.UTC(2026, 11, 5, 13, 41, 43)))
      .toEqual({ live: false, countdown: '00:18:17' })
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
    expect(posts[posts.length - 1]?.body).toEqual({ enabledModelIds: ['Ultimate'] })
  })

  it('账号区标题行最多两个按钮：浏览器登录（仅全球区）+ 导入', async () => {
    const { node } = await mountSection(status())
    const head = [...node.querySelectorAll<HTMLElement>('.dsha-grouphead')]
      .find((entry) => entry.querySelector('.dsha-account-add-actions'))!
    expect(head).toBeDefined()
    const actions = [...head.querySelectorAll<HTMLButtonElement>('button.dsha-btn')]
    expect(actions.map((button) => button.textContent)).toEqual([zh.addAccount, zh.adopt])
    expect(actions).toHaveLength(2)
    expect(node.querySelector('.dshq-flow')).toBeNull()
    const paste = node.querySelector<HTMLButtonElement>('.dshq-paste button[aria-expanded]')
    expect(paste).not.toBeNull()
    expect(paste!.closest('.dsha-grouphead')).toBeNull()
  })

  it('手动粘贴失败时，在账号区之前显示宿主返回的错误并清空输入', async () => {
    const manualError = 'Qoder（订阅） 的 PAT 格式不对：它必须以 `pt-` 开头，且不能带其他认证前缀。'
    const { node, calls } = await mountSection(status({
      authenticated: false,
      hasCredentials: false,
      account: null,
      accounts: [],
      quota: null,
      login: { status: 'idle' },
    }), { failManual: manualError })

    const toggle = node.querySelector<HTMLButtonElement>('.dshq-paste button[aria-expanded]')!
    await act(async () => { toggle.click() })
    const input = node.querySelector<HTMLInputElement>('.dshq-paste-body input')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'qk-invalid-token')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const submit = [...node.querySelectorAll<HTMLButtonElement>('.dshq-paste-body button')]
      .find((button) => button.textContent === zh.manualPasteSubmit)!
    expect(submit.disabled).toBe(false)
    await act(async () => { submit.click() })

    const manual = calls.find((call) => call.url === PREFIX + '/login/manual')
    expect(manual?.body).toEqual({ region: 'global', token: 'qk-invalid-token' })
    const alert = node.querySelector<HTMLElement>('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert!.textContent).toBe(manualError)
    expect(alert!.classList.contains('dsha-error')).toBe(true)
    const accountActions = node.querySelector('.dsha-account-add-actions')!
    expect(alert!.compareDocumentPosition(accountActions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(input.value).toBe('')
  })

  it('中国站没有浏览器登录按钮（它没有设备流），只剩导入', async () => {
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
    expect(quotaGroup.textContent).toContain('1,200')
    expect(quotaGroup.textContent).toContain('1,500')
    expect(quotaGroup.textContent).toContain('20%')
    const rows = [...quotaGroup.querySelectorAll<HTMLElement>('.dshq-quota-row')]
    const addOnRow = rows.find((row) => row.textContent?.includes(zh.quotaBucketAddOn))!
    expect(addOnRow.textContent).not.toContain('%')
    expect(quotaGroup.querySelector('[role="progressbar"]')).toBeNull()
  })

  /**
   * `/status` may return the bundled catalogue while a refresh runs. The card uses
   * `catalogRefreshing` to refetch once immediately and replace the model list with the live one.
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

    const pulls = calls.filter((call) => call.url === PREFIX + '/catalog/refresh')
    expect(pulls).toHaveLength(1)

    // 模型列表被真实目录替换了。
    expect(node.querySelectorAll('.dsh-mcl-option')).toHaveLength(2)
    expect(node.textContent).toContain('Qwen3.8-Max')

    expect(node.querySelector('.dsha-error')).toBeNull()
  })

  it('已经拉过就不再拉：catalogRefreshing 一直是 true 也只补一次', async () => {
    // 上游目录一直取不到的情形：host 每一拍都说「还在刷新」，而缓存仍然是空的。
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
    expect(calls.filter((call) => call.url === PREFIX + '/status').length).toBeGreaterThan(1)
    expect(calls.filter((call) => call.url === PREFIX + '/catalog/refresh')).toHaveLength(1)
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
