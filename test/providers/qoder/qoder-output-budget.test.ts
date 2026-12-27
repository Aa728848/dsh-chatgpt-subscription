import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearQoderOutputBudgetCache,
  isValidQoderMaxOutputTokens,
  loadQoderOutputBudget,
  parseQoderOutputBudget,
  QODER_MAX_OUTPUT_TOKENS_CEILING,
  QODER_MAX_OUTPUT_TOKENS_ENV,
  QODER_OUTPUT_BUDGET_KEY,
  QODER_OUTPUT_BUDGET_FAILURE_TTL_MS,
  QODER_OUTPUT_BUDGET_NAMESPACE,
  QODER_OUTPUT_BUDGET_TTL_MS,
  readQoderOutputBudgetValue,
  resolveQoderOutputBudgetDetail,
  resolveQoderOutputTokens,
} from '../../../src/host/providers/qoder/output-budget.ts'

const CREDENTIALS = {
  accessToken: 'jt-test',
  region: 'global' as const,
  uid: 'u-1',
  organizationId: null,
}

function payload(value: unknown): Response {
  return Response.json({
    configs: {
      [QODER_OUTPUT_BUDGET_NAMESPACE]: {
        [QODER_OUTPUT_BUDGET_KEY]: { value },
      },
    },
  })
}

describe('Qoder output budget', () => {
  beforeEach(() => {
    clearQoderOutputBudgetCache()
  })

  it('解析对象、JSON 字符串与带 value 的配置项', () => {
    const objectBudget = parseQoderOutputBudget({ default: 32_000, models: { qmodel_latest: 64_000 } })
    expect(objectBudget.defaultTokens).toBe(32_000)
    expect(objectBudget.models.get('qmodel_latest')).toBe(64_000)

    const stringBudget = parseQoderOutputBudget(JSON.stringify({ default: '48000', models: { lite: '12000' } }))
    expect(stringBudget.defaultTokens).toBe(48_000)
    expect(stringBudget.models.get('lite')).toBe(12_000)

    const value = readQoderOutputBudgetValue({
      configs: {
        [QODER_OUTPUT_BUDGET_NAMESPACE]: {
          [QODER_OUTPUT_BUDGET_KEY]: { value: { default: 32_000, models: { lmodel: 64_000 } } },
        },
      },
    })
    expect(parseQoderOutputBudget(value).models.get('lmodel')).toBe(64_000)
  })

  it('非法预算逐项忽略，缺失或坏载荷回到 32000', () => {
    const budget = parseQoderOutputBudget({
      default: 0,
      models: { good: 64_000, zero: 0, negative: -1, decimal: 1.5, text: 'many', empty: '' },
    })
    expect(budget.defaultTokens).toBe(32_000)
    expect([...budget.models]).toEqual([['good', 64_000]])
    expect(parseQoderOutputBudget('{broken').defaultTokens).toBe(32_000)
    expect(parseQoderOutputBudget(undefined).defaultTokens).toBe(32_000)
  })

  it('目录声明优先于 QCS 模型覆盖，模型覆盖优先于默认值', () => {
    const budget = parseQoderOutputBudget({ default: 32_000, models: { qmodel_latest: 64_000 } })
    expect(resolveQoderOutputTokens('qmodel_latest', undefined, budget)).toBe(64_000)
    expect(resolveQoderOutputTokens('unknown', undefined, budget)).toBe(32_000)
    expect(resolveQoderOutputTokens('qmodel_latest', 48_000, budget)).toBe(48_000)
  })

  it('resolveQoderOutputBudgetDetail 按 override > env > catalog > qcs model > model default > qcs default > global default 解析', () => {
    const explicitQcs = parseQoderOutputBudget({ default: 32_000, models: { kmodel: 64_000 } })
    const modelOnlyQcs = parseQoderOutputBudget({ models: { kmodel: 64_000 } })
    const fallbackBudget = { defaultTokens: 32_000, models: new Map<string, number>() }

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'kmodel',
      budget: fallbackBudget,
      env: {},
    })).toEqual({ tokens: 32_000, baseTokens: 32_000, source: 'default' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'other',
      budget: modelOnlyQcs,
      env: {},
    })).toEqual({ tokens: 32_000, baseTokens: 32_000, source: 'default' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'other',
      budget: explicitQcs,
      env: {},
    })).toEqual({ tokens: 32_000, baseTokens: 32_000, source: 'qcs' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'other',
      modelDefaultTokens: 88_000,
      budget: explicitQcs,
      env: {},
    })).toEqual({ tokens: 88_000, baseTokens: 88_000, source: 'default' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'kmodel',
      modelDefaultTokens: 88_000,
      budget: modelOnlyQcs,
      env: {},
    })).toEqual({ tokens: 64_000, baseTokens: 64_000, source: 'qcs' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'kmodel',
      budget: modelOnlyQcs,
      env: {},
    })).toEqual({ tokens: 64_000, baseTokens: 64_000, source: 'qcs' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'kmodel',
      catalogMaxTokens: 48_000,
      budget: explicitQcs,
      env: {},
    })).toEqual({ tokens: 48_000, baseTokens: 48_000, source: 'catalog' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'kmodel',
      catalogMaxTokens: 48_000,
      budget: explicitQcs,
      env: { [QODER_MAX_OUTPUT_TOKENS_ENV]: ' 96000 ' } as NodeJS.ProcessEnv,
    })).toEqual({ tokens: 96_000, baseTokens: 96_000, source: 'env' })

    expect(resolveQoderOutputBudgetDetail({
      modelKey: 'kmodel',
      catalogMaxTokens: 48_000,
      budget: explicitQcs,
      maxTokensOverride: 100_000,
      env: { [QODER_MAX_OUTPUT_TOKENS_ENV]: '96000' } as NodeJS.ProcessEnv,
    })).toEqual({ tokens: 100_000, baseTokens: 96_000, source: 'override' })

    expect(resolveQoderOutputTokens('kmodel', 48_000, explicitQcs, {
      maxTokensOverride: 128_000,
      env: { [QODER_MAX_OUTPUT_TOKENS_ENV]: '96000' } as NodeJS.ProcessEnv,
    })).toBe(128_000)
  })

  it('非法或超过上限的环境变量与逐模型覆盖会被忽略，不污染基线', () => {
    expect(isValidQoderMaxOutputTokens(1)).toBe(true)
    expect(isValidQoderMaxOutputTokens(QODER_MAX_OUTPUT_TOKENS_CEILING)).toBe(true)
    expect(isValidQoderMaxOutputTokens(QODER_MAX_OUTPUT_TOKENS_CEILING + 1)).toBe(false)
    expect(isValidQoderMaxOutputTokens(0)).toBe(false)
    expect(isValidQoderMaxOutputTokens(-10)).toBe(false)
    expect(isValidQoderMaxOutputTokens(100.5)).toBe(false)
    expect(isValidQoderMaxOutputTokens('100000')).toBe(false)

    for (const invalidEnv of ['', ' ', '0', '-5', '1.5', '0x10', 'abc', String(QODER_MAX_OUTPUT_TOKENS_CEILING + 1)]) {
      expect(resolveQoderOutputBudgetDetail({
        modelKey: 'kmodel',
        catalogMaxTokens: 48_000,
        maxTokensOverride: QODER_MAX_OUTPUT_TOKENS_CEILING + 1,
        env: { [QODER_MAX_OUTPUT_TOKENS_ENV]: invalidEnv } as NodeJS.ProcessEnv,
      })).toEqual({ tokens: 48_000, baseTokens: 48_000, source: 'catalog' })
    }
  })

  it('按账号缓存 10 分钟，并发请求共用一次探测', async () => {
    let now = 1_000
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      await gate
      expect(String(input)).toBe('https://openapi.qoder.sh/api/v1/qcs/config/resolve')
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer jt-test')
      expect(JSON.parse(String(init?.body))).toEqual({ namespaces: [QODER_OUTPUT_BUDGET_NAMESPACE], keys: [] })
      return payload({ default: 32_000, models: { qmodel_latest: 64_000 } })
    })

    const first = loadQoderOutputBudget(CREDENTIALS, { fetchFn: fetchFn as unknown as typeof fetch, now: () => now })
    const second = loadQoderOutputBudget(CREDENTIALS, { fetchFn: fetchFn as unknown as typeof fetch, now: () => now })
    release?.()
    expect((await first).models.get('qmodel_latest')).toBe(64_000)
    expect(await second).toBe(await first)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    expect((await loadQoderOutputBudget(CREDENTIALS, { fetchFn: fetchFn as unknown as typeof fetch, now: () => now }))
      .models.get('qmodel_latest')).toBe(64_000)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    now += QODER_OUTPUT_BUDGET_TTL_MS
    await loadQoderOutputBudget(CREDENTIALS, { fetchFn: fetchFn as unknown as typeof fetch, now: () => now })
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('单个调用方取消不会取消其它调用方共用的在飞探测', async () => {
    const controller = new AbortController()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchFn = vi.fn(async () => {
      await gate
      return payload({ default: 32_000, models: { qmodel_latest: 64_000 } })
    })
    const options = { fetchFn: fetchFn as unknown as typeof fetch }

    const cancelled = loadQoderOutputBudget(CREDENTIALS, { ...options, signal: controller.signal })
    const shared = loadQoderOutputBudget(CREDENTIALS, options)
    controller.abort()
    expect((await cancelled).defaultTokens).toBe(32_000)
    release?.()
    expect((await shared).models.get('qmodel_latest')).toBe(64_000)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('不同账号与区域互不串预算', async () => {
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('authorization')
      return payload({ default: token === 'Bearer jt-a' ? 32_000 : 48_000, models: {} })
    })
    const a = await loadQoderOutputBudget({ ...CREDENTIALS, accessToken: 'jt-a' }, {
      fetchFn: fetchFn as unknown as typeof fetch,
    })
    const b = await loadQoderOutputBudget({ ...CREDENTIALS, accessToken: 'jt-b', uid: 'u-2' }, {
      fetchFn: fetchFn as unknown as typeof fetch,
    })
    expect(a.defaultTokens).toBe(32_000)
    expect(b.defaultTokens).toBe(48_000)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['config.local/', 'https://config.local/api/v1/qcs/config/resolve'],
    ['http://config.local', 'https://openapi.qoder.sh/api/v1/qcs/config/resolve'],
    ['ftp://config.local', 'https://openapi.qoder.sh/api/v1/qcs/config/resolve'],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787/api/v1/qcs/config/resolve'],
    ['localhost:8787', 'http://localhost:8787/api/v1/qcs/config/resolve'],
  ])('配置服务覆盖 %s 只在安全传输下生效', async (override, expectedUrl) => {
    let seenUrl = ''
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      seenUrl = String(input)
      return payload({ default: 32_000, models: {} })
    })
    await loadQoderOutputBudget(CREDENTIALS, {
      fetchFn: fetchFn as unknown as typeof fetch,
      env: { QODER_CONFIG_SERVICE_URL: override } as NodeJS.ProcessEnv,
    })
    expect(seenUrl).toBe(expectedUrl)
  })

  it('配置服务失败时静默回默认预算，并短时负缓存后重试', async () => {
    let now = 1_000
    const fetchFn = vi.fn(async () => new Response('unavailable', { status: 503 }))
    const options = { fetchFn: fetchFn as unknown as typeof fetch, now: () => now }
    expect((await loadQoderOutputBudget(CREDENTIALS, options)).defaultTokens).toBe(32_000)
    expect((await loadQoderOutputBudget(CREDENTIALS, options)).defaultTokens).toBe(32_000)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    now += QODER_OUTPUT_BUDGET_FAILURE_TTL_MS
    expect((await loadQoderOutputBudget(CREDENTIALS, options)).defaultTokens).toBe(32_000)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('QCS 正常应答但没有下发预算键时回默认预算', async () => {
    const fetchFn = vi.fn(async () => Response.json({
      configs: { [QODER_OUTPUT_BUDGET_NAMESPACE]: {} },
    }))
    const budget = await loadQoderOutputBudget(CREDENTIALS, { fetchFn: fetchFn as unknown as typeof fetch })
    expect(budget.defaultTokens).toBe(32_000)
    expect([...budget.models]).toEqual([])
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})
