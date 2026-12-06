import { describe, expect, it, vi } from 'vitest'
import type { AccountRotationStrategy, PoolAccountSummaryDto } from '../../src/shared/account-pool-contracts.ts'
import {
  LINE_ACCOUNT_STRATEGY_CAPABILITY_ID,
  LINE_ACCOUNT_SWITCH_CAPABILITY_ID,
  LINE_CARD_DATA_SOURCE_ID,
  LINE_CARD_SCHEMA,
  LINE_REFRESH_CAPABILITY_ID,
  type LineCardData,
} from '../../src/host/runtime/widget-board/line-contracts.ts'
import {
  LINE_QUOTA_NORMALIZERS,
  minimaxAccountQuotaReading,
  normalizeClaudeQuota,
  normalizeClinePassQuota,
  normalizeCodexQuota,
  normalizeCommandCodeQuota,
  normalizeGlmCodingPlanQuota,
  normalizeKimiCodeQuota,
  normalizeMinimaxCodeQuota,
  normalizeOpenDesignQuota,
  normalizeQoderQuota,
  normalizeStepCodeQuota,
  qoderAccountQuotaReading,
} from '../../src/host/runtime/widget-board/line-quota.ts'
import {
  LINE_ACCOUNT_QUOTA_CACHE_MS,
  LINE_ACCOUNT_QUOTA_CONCURRENCY,
  LINE_ACCOUNT_QUOTA_FAILURE_CACHE_MS,
  LINE_ACCOUNT_QUOTA_MAX_ACCOUNTS,
  LINE_ACCOUNT_QUOTA_READERS,
  LINE_ACCOUNT_QUOTA_TIMEOUT_MS,
  LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS,
  LINE_DEFINITIONS,
  LINE_HTTP_TIMEOUT_MS,
  createAccountQuotaReaders,
  createLineRegistry,
  lineOfProps,
  type LineAccountQuotaClient,
  type LineAccountSource,
  type LineRegistry,
} from '../../src/host/runtime/widget-board/line-registry.ts'
import {
  registerWidgetBoard,
  type WidgetBoardCapabilityRegistration,
  type WidgetBoardContext,
  type WidgetBoardDataSourceRegistration,
  type WidgetBoardHandle,
  type WidgetBoardScope,
  type WidgetBoardService,
} from '../../src/host/runtime/widget-board/provider.ts'
import { WIDGET_BOARD_PROVIDER } from '../../src/host/runtime/widget-board/line-contracts.ts'
import { LIVE_STATUS_PAYLOADS } from './widget-board-lines.fixtures.ts'


function statusOf(line: string): unknown {
  const entry = LIVE_STATUS_PAYLOADS[line] as { value?: unknown } | undefined
  if (entry === undefined) throw new Error('no fixture for ' + line)
  return entry.value
}

function envelopeOf(line: string): unknown {
  return LIVE_STATUS_PAYLOADS[line]
}

describe('line quota normalizers', () => {
  it('converts the ChatGPT line quote from Unix SECONDS', () => {
    const facts = normalizeCodexQuota(statusOf('codex'))
    expect(facts.quota).toEqual({
      windows: [{ label: '每月', usedPercent: 0, windowMinutes: 43200, resetsAt: 1795250462000 }],
      credits: { unlimited: false, balance: null },
      resetCredits: { available: 1, expiresAt: 1792701235000 },
      fetchedAt: 1792658463000,
      refreshing: true,
      error: null,
    })
    expect(facts.planLabel).toBe('free')
    expect(facts.accountLabel).toBe('c***@gmail.com')
    expect(facts.signedIn).toBe(true)
    expect(facts.error).toBe(null)
  })

  it('keeps the Kimi Code wallet in its own currency', () => {
    const facts = normalizeKimiCodeQuota(statusOf('kimi-code'))
    expect(facts.quota?.windows).toEqual([
      { label: '5-hour', usedPercent: 0, windowMinutes: 300, resetsAt: 1792672850000 },
      { label: 'Weekly (7-day)', usedPercent: 0, windowMinutes: 10080, resetsAt: 1793198450000 },
    ])
    // Minor unit divided once, and the currency kept: a bare "75.00" would be
    // read as provider credits by every other card.
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '75.00 CNY' })
    expect(facts.quota?.fetchedAt).toBe(1792658462522)
    expect(facts.planLabel).toBe('Allegro')
    expect(facts.accountLabel).toBe('快跑')
  })

  it('names the MiniMax Code windows from their machine keys', () => {
    const facts = normalizeMinimaxCodeQuota(statusOf('minimax-code'))
    expect(facts.quota?.windows).toEqual([
      { label: '5 小时', usedPercent: 14, windowMinutes: 300, resetsAt: 1792669916718 },
      { label: '每周', usedPercent: 54, windowMinutes: 10080, resetsAt: 1793011729936 },
    ])
    expect(facts.quota?.fetchedAt).toBe(1792658462726)
    expect(facts.quota?.refreshing).toBe(true)
    expect(facts.planLabel).toBe('Token Plan')
  })

  it('reports Command Code credit meters that measured nothing as no bars', () => {
    const facts = normalizeCommandCodeQuota(statusOf('command-code'))
    expect(facts.quota?.windows).toEqual([])
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '0' })
    expect(facts.accountLabel).toBe('1729375685@qq.com')
  })

  it('reports a signed-out line as null quota with no error', () => {
    const facts = normalizeClaudeQuota(statusOf('claude'))
    expect(facts.quota).toBe(null)
    expect(facts.error).toBe(null)
    expect(facts.signedIn).toBe(false)
  })

  it('carries the line own quota failure where the card can show it', () => {
    const glm = normalizeGlmCodingPlanQuota(statusOf('glm-coding-plan'))
    expect(glm.quota).toBe(null)
    expect(glm.error).toContain('GLM')
    const step = normalizeStepCodeQuota(statusOf('step-code'))
    expect(step.quota).toBe(null)
    expect(step.error).toContain('401')
  })

  it('drops the Qoder never-expires sentinel and keeps the credit balance', () => {
    const facts = normalizeQoderQuota(statusOf('qoder'))
    expect(facts.quota?.windows).toEqual([])
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '0 credits' })
    expect(facts.quota?.fetchedAt).toBe(1792658467268)
    // A real ratio becomes a bar, and 9999-12-31 never reaches the card.
    const withRatio = normalizeQoderQuota({
      authenticated: true,
      quota: {
        buckets: [{ kind: 'personal', total: 100, used: 40, remaining: 60, unit: 'credits' }],
        expiresAt: 253402214400000,
        fetchedAt: 1,
      },
    })
    expect(withRatio.quota?.windows).toEqual([
      { label: '个人额度', usedPercent: 40, windowMinutes: null, resetsAt: null },
    ])
    expect(withRatio.quota?.credits).toEqual({ unlimited: false, balance: '60 credits' })
  })

  it('leaves the wallet lines without windows when nothing was read', () => {
    const cline = normalizeClinePassQuota(statusOf('cline-pass'))
    expect(cline.quota).toBe(null)
    expect(cline.error).toBe(null)
    expect(cline.signedIn).toBe(false)
    const openDesign = normalizeOpenDesignQuota(statusOf('opendesign'))
    expect(openDesign.quota).toBe(null)
    expect(openDesign.signedIn).toBe(true)
  })

  it('reads a Cline Pass per-account reading through its ISO resets', () => {
    const facts = normalizeClinePassQuota({
      authenticated: true,
      quotaRefreshing: false,
      pool: { activeAccountId: 'acc_b' },
      usage: {
        fetchedAt: 10,
        accounts: [
          { accountId: 'acc_a', alias: 'a', ok: true, windows: [], error: '', fetchedAt: 1 },
          {
            accountId: 'acc_b',
            alias: 'b',
            ok: true,
            windows: [
              { type: 'five_hour', label: '5 hour', percentUsed: 12.5, resetsAt: '2026-10-22T12:25:00Z' },
              { type: 'weekly', label: 'Weekly', percentUsed: 60, resetsAt: '2026-10-24T06:23:12Z' },
            ],
            error: '',
            fetchedAt: 2,
          },
        ],
      },
    })
    expect(facts.quota?.windows).toEqual([
      { label: '5 hour', usedPercent: 12.5, windowMinutes: 300, resetsAt: Date.parse('2026-10-22T12:25:00Z') },
      { label: 'Weekly', usedPercent: 60, windowMinutes: 10080, resetsAt: Date.parse('2026-10-24T06:23:12Z') },
    ])
    expect(facts.quota?.fetchedAt).toBe(2)
  })

  it('turns OpenDesign wallet balances into the card credit figure', () => {
    const facts = normalizeOpenDesignQuota({
      authenticated: true,
      pool: { activeAccountId: 'acc_1' },
      usage: {
        fetchedAt: 5,
        accounts: [
          {
            accountId: 'acc_1',
            alias: 'For SK',
            ok: true,
            balanceUsd: '12.34',
            updatedAt: null,
            error: '',
            fetchedAt: 5,
            billing: { plan: 'free' },
          },
        ],
      },
    })
    expect(facts.quota?.windows).toEqual([])
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '12.34 USD' })
    expect(facts.planLabel).toBe('free')
  })

  it('draws the Design Plan windows and keeps the wallet on the credit figure', () => {
    const facts = normalizeOpenDesignQuota({
      authenticated: true,
      pool: { activeAccountId: 'acc_1' },
      usage: {
        fetchedAt: 5,
        accounts: [
          {
            accountId: 'acc_1',
            alias: 'For SK',
            ok: true,
            balanceUsd: '1.5000',
            updatedAt: null,
            error: '',
            fetchedAt: 5,
            billing: { plan: 'go' },
            codingPlan: {
              tier: 'go',
              error: '',
              windows: [
                { policyId: 'five_hour', durationSeconds: 18000, remainingCredits: '900', limitCredits: '1000', resetsAt: '2026-10-21T08:00:00.000Z' },
                { policyId: 'seven_day', durationSeconds: 604800, remainingCredits: '8100', limitCredits: '10000', resetsAt: '2026-10-27T00:00:00.000Z' },
              ],
            },
          },
        ],
      },
    })
    expect(facts.quota?.windows).toEqual([
      { label: '', usedPercent: 10, windowMinutes: 300, resetsAt: Date.parse('2026-10-21T08:00:00.000Z') },
      { label: '', usedPercent: 19, windowMinutes: 10080, resetsAt: Date.parse('2026-10-27T00:00:00.000Z') },
    ])
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '1.5000 USD' })
    expect(facts.quota?.error).toBe(null)
    expect(facts.planLabel).toBe('go')
  })

  it('states no window when the Design Plan could not be read, and says why', () => {
    const facts = normalizeOpenDesignQuota({
      authenticated: true,
      pool: { activeAccountId: 'acc_1' },
      usage: {
        fetchedAt: 5,
        accounts: [
          {
            accountId: 'acc_1',
            alias: 'For SK',
            ok: true,
            balanceUsd: '1.5000',
            updatedAt: null,
            error: '',
            fetchedAt: 5,
            billing: { plan: 'go' },
            codingPlan: { tier: null, windows: [], error: 'HTTP 404: coding_plan_configuration_unavailable' },
          },
        ],
      },
    })
    expect(facts.quota?.windows).toEqual([])
    expect(facts.quota?.error).toContain('coding_plan_configuration_unavailable')
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '1.5000 USD' })
  })

  it('keeps the OpenDesign balance when no billing read ever arrived', () => {
    const facts = normalizeOpenDesignQuota({
      authenticated: true,
      pool: { activeAccountId: 'acc_1' },
      usage: {
        fetchedAt: 5,
        accounts: [{ accountId: 'acc_1', alias: 'For SK', ok: true, balanceUsd: '7.00', updatedAt: null, error: '', fetchedAt: 5 }],
      },
    })
    // An unread plan is no window, not 0 %: the credits figure itself is still
    // real and must survive.
    expect(facts.quota?.windows).toEqual([])
    expect(facts.quota?.credits).toEqual({ unlimited: false, balance: '7.00 USD' })
  })

  it('derives a share some lines only state as a remainder', () => {
    const minimax = normalizeMinimaxCodeQuota({
      authenticated: true,
      quota: { label: 'Token Plan', windows: [{ key: 'interval', remainingPercent: 80, resetsAtMs: 7 }], fetchedAtMs: 8 },
    })
    expect(minimax.quota?.windows).toEqual([
      { label: '5 小时', usedPercent: 20, windowMinutes: 300, resetsAt: 7 },
    ])
    const steps = normalizeStepCodeQuota({
      authenticated: true,
      quota: {
        kind: 'credit',
        fetchedAt: 3,
        creditBuckets: [
          { total: 100, remaining: 40, expiresAt: null, resetsAt: null },
          { total: 10, remaining: 2.5, expiresAt: null, resetsAt: null },
        ],
        windows: [],
      },
    })
    // Absolute buckets are a balance, never a bar nobody measured.
    expect(steps.quota?.windows).toEqual([])
    expect(steps.quota?.credits).toEqual({ unlimited: false, balance: '42.5' })
  })

  it('survives an unreadable payload for every line, with nothing measured', () => {
    for (const [line, normalize] of Object.entries(LINE_QUOTA_NORMALIZERS)) {
      for (const broken of [null, undefined, 42, 'nope', [], {}, { quota: null }, { usage: null }]) {
        const facts = normalize(broken)
        expect(facts.quota, line + ' on ' + JSON.stringify(broken)).toBe(null)
        expect(facts.planLabel).toBe(null)
        expect(facts.accountLabel).toBe(null)
        expect(facts.signedIn).toBe(null)
        expect(facts.error).toBe(null)
      }
    }
  })

  it('derives a Qoder account share only from a bounded bucket', () => {
    expect(qoderAccountQuotaReading({
      buckets: [{ kind: 'personal', total: 100, used: 40, remaining: 60 }],
      expiresAt: 253402214400000,
    })).toEqual({ usedPercent: 40, resetsAt: null, windows: [] })
    expect(qoderAccountQuotaReading({
      buckets: [{ kind: 'personal', total: 0, remaining: 500, unit: 'credits' }],
    })).toBe(null)
    expect(qoderAccountQuotaReading({
      buckets: [{ kind: 'add-on', total: 200, remaining: 50 }],
      expiresAt: 1_790_000_000_000,
    })).toEqual({ usedPercent: 75, resetsAt: 1_790_000_000_000, windows: [] })
    expect(qoderAccountQuotaReading({ buckets: [] })).toBe(null)
    expect(qoderAccountQuotaReading(null)).toBe(null)
    expect(qoderAccountQuotaReading('nope')).toBe(null)
  })

  it('draws a MiniMax account 5-hour window, not its weekly one', () => {
    expect(minimaxAccountQuotaReading({
      windows: [
        { key: 'interval', usedPercent: 12, remainingPercent: 88, resetsAtMs: 5 },
        { key: 'weekly', usedPercent: 90, remainingPercent: 10, resetsAtMs: 9 },
      ],
    })).toEqual({
      usedPercent: 12,
      resetsAt: 5,
      windows: [
        { label: '5 小时', usedPercent: 12, windowMinutes: 300, resetsAt: 5 },
        { label: '每周', usedPercent: 90, windowMinutes: 10_080, resetsAt: 9 },
      ],
    })
    expect(minimaxAccountQuotaReading({
      windows: [{ key: 'interval', remainingPercent: 88, resetsAtMs: 7 }],
    })).toEqual({
      usedPercent: 12,
      resetsAt: 7,
      windows: [{ label: '5 小时', usedPercent: 12, windowMinutes: 300, resetsAt: 7 }],
    })
    expect(minimaxAccountQuotaReading({
      windows: [{ key: 'interval', remainingPercent: null, unlimited: true }],
    })).toBe(null)
    expect(minimaxAccountQuotaReading({ usedPercent: 14, resetsAtMs: 3, windows: [] }))
      .toEqual({
        usedPercent: 14,
        resetsAt: 3,
        // The one window that headline describes, so the bar and the list agree.
        windows: [{ label: '5 小时', usedPercent: 14, windowMinutes: 300, resetsAt: 3 }],
      })
    expect(minimaxAccountQuotaReading({ windows: [] })).toBe(null)
    expect(minimaxAccountQuotaReading(null)).toBe(null)
  })
})

function fakePool(options: {
  accounts: PoolAccountSummaryDto[]
  rotationStrategy?: AccountRotationStrategy
  activeAccountId?: string
  document?: unknown
  credential?: (accountId: string) => Promise<unknown>
}) {
  const calls = {
    listAccounts: 0,
    setPrimary: [] as string[],
    setStrategy: [] as AccountRotationStrategy[],
    credentialFor: [] as string[],
  }
  const source: LineAccountSource = {
    listAccounts: async () => {
      calls.listAccounts += 1
      return options.accounts
    },
    setPrimary: async (accountId) => {
      calls.setPrimary.push(accountId)
    },
    setStrategy: async (strategy) => {
      calls.setStrategy.push(strategy)
    },
    getFreshCredential: async (accountId) => {
      calls.credentialFor.push(accountId)
      if (options.credential !== undefined) return await options.credential(accountId)
      return { accessToken: 'token-' + accountId, accountId }
    },
    read: async () => options.document ?? {
      rotationStrategy: options.rotationStrategy ?? 'sequential',
      activeAccountId: options.activeAccountId ?? options.accounts.find((account) => account.isPrimary)?.id,
      accounts: [],
    },
  }
  return { source, calls }
}

interface HttpCall {
  url: string
  init: RequestInit | undefined
}

function fakeFetch(answer: (call: HttpCall) => Response | Promise<Response>) {
  const calls: HttpCall[] = []
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), init }
    calls.push(call)
    return await answer(call)
  }
  return { calls, fetchFn: fetchFn as unknown as typeof fetch }
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

function registryFor(options: {
  line: string
  pool?: LineAccountSource
  fetchFn: typeof fetch
  timeoutMs?: number
  accountQuotaClients?: Readonly<Record<string, LineAccountQuotaClient | undefined>>
  accountQuotaCacheMs?: number
  accountQuotaTimeoutMs?: number
  accountQuotaWholeBudgetMs?: number
  accountQuotaMaxAccounts?: number
}): LineRegistry {
  return createLineRegistry({
    origin: () => 'http://127.0.0.1:3080',
    pools: { [options.line]: options.pool },
    fetchFn: options.fetchFn,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.accountQuotaClients === undefined ? {} : { accountQuotaClients: options.accountQuotaClients }),
    ...(options.accountQuotaCacheMs === undefined ? {} : { accountQuotaCacheMs: options.accountQuotaCacheMs }),
    ...(options.accountQuotaTimeoutMs === undefined ? {} : { accountQuotaTimeoutMs: options.accountQuotaTimeoutMs }),
    ...(options.accountQuotaWholeBudgetMs === undefined
      ? {}
      : { accountQuotaWholeBudgetMs: options.accountQuotaWholeBudgetMs }),
    ...(options.accountQuotaMaxAccounts === undefined
      ? {}
      : { accountQuotaMaxAccounts: options.accountQuotaMaxAccounts }),
    definitions: LINE_DEFINITIONS.filter((definition) => definition.id === options.line),
  })
}

describe('line registry', () => {
  const codexAccounts = (statusOf('codex') as { accounts: PoolAccountSummaryDto[] }).accounts

  it('merges the account half and the quota half into one card', async () => {
    const pool = fakePool({ accounts: codexAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const registry = registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn })
    const card = await registry.read('codex')
    expect(card).toMatchObject({ line: 'codex', label: 'ChatGPT', installed: true, signedIn: true })
    expect(card.planLabel).toBe('free')
    expect(card.accountLabel).toBe('c***@gmail.com')
    expect(card.activeAccountId).toBe('acc_6dfc46661c96')
    expect(card.strategy).toBe('sequential')
    expect(card.error).toBe(null)
    expect(card.quota?.windows).toHaveLength(1)
    expect(card.accounts).toEqual([{
      id: 'acc_6dfc46661c96',
      label: 'cchen2422@gmail.com',
      email: 'cchen2422@gmail.com',
      primary: true,
      plan: 'free',
      cooldownUntil: null,
      authStatus: null,
      usedPercent: 0,
      resetsAt: 1795250462000,
    }])
    expect(http.calls.map((call) => call.url)).toEqual(['http://127.0.0.1:3080/api/dsh-chatgpt-subscription/status'])
    expect(http.calls[0]?.init?.method).toBe('GET')
    // The card's own key set is the schema's required set: a field added to one
    // of them alone fails here instead of reaching a card the board refuses.
    expect(Object.keys(card).sort()).toEqual([...(LINE_CARD_SCHEMA.required as string[])].sort())
  })

  it('refuses an unknown line with a reason that names the known ones', async () => {
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const registry = registryFor({ line: 'codex', fetchFn: http.fetchFn })
    await expect(registry.read('nope')).rejects.toThrow(/未知线路/)
    await expect(registry.refresh('nope')).rejects.toThrow(/未知线路/)
    await expect(registry.switchAccount('nope', 'acc_1')).rejects.toThrow(/未知线路/)
    await expect(registry.changeStrategy('nope', 'sticky')).rejects.toThrow(/未知线路/)
    expect(http.calls).toEqual([])
  })

  it('reports the line unreachable without losing the accounts', async () => {
    const pool = fakePool({ accounts: codexAccounts })
    const http = fakeFetch(() => jsonResponse({ ok: false, error: 'boom' }, 500))
    const card = await registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn }).read('codex')
    expect(card.quota).toBe(null)
    expect(card.error).toContain('HTTP 500')
    expect(card.accounts).toHaveLength(1)
  })

  it('bounds the read in time instead of hanging the board', async () => {
    const slow = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      await new Promise<never>((_resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
      return jsonResponse(null)
    }
    const started = Date.now()
    const card = await registryFor({ line: 'codex', fetchFn: slow as unknown as typeof fetch, timeoutMs: 40 })
      .read('codex')
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(card.quota).toBe(null)
    expect(card.error).toContain('40 毫秒')
    // The production default is the contract the task states.
    expect(LINE_HTTP_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
  })

  it('reports a line with no pool as not installed', async () => {
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const card = await registryFor({ line: 'codex', fetchFn: http.fetchFn }).read('codex')
    expect(card.installed).toBe(false)
    expect(card.accounts).toEqual([])
    expect(card.activeAccountId).toBe(null)
    // The payload still says a credential exists, so the card does too.
    expect(card.signedIn).toBe(true)
  })

  it('reads the pool document for the active account and the strategy', async () => {
    const pool = fakePool({
      accounts: codexAccounts,
      document: { rotationStrategy: 'round-robin', activeAccountId: 'acc_other', accounts: [] },
    })
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const card = await registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn }).read('codex')
    expect(card.strategy).toBe('round-robin')
    expect(card.activeAccountId).toBe('acc_other')
  })

  it('posts the line own refresh route, then reads its status again', async () => {
    const http = fakeFetch((call) => (call.init?.method === 'POST'
      ? jsonResponse({ ok: true, value: {} })
      : jsonResponse(envelopeOf('codex'))))
    const card = await registryFor({ line: 'codex', fetchFn: http.fetchFn }).refresh('codex')
    expect(http.calls.map((call) => [call.init?.method ?? 'GET', call.url])).toEqual([
      ['POST', 'http://127.0.0.1:3080/api/dsh-chatgpt-subscription/quota/refresh'],
      ['GET', 'http://127.0.0.1:3080/api/dsh-chatgpt-subscription/status'],
    ])
    const headers = http.calls[0]?.init?.headers as Record<string, string>
    expect(headers.origin).toBe('http://127.0.0.1:3080')
    expect(headers['content-type']).toBe('application/json')
    expect(card.quota?.windows).toHaveLength(1)
    expect(card.error).toBe(null)
  })

  it('keeps a readable snapshot when the refresh itself failed', async () => {
    const http = fakeFetch((call) => (call.init?.method === 'POST'
      ? jsonResponse({ ok: false, error: 'Cross-origin request rejected.' }, 403)
      : jsonResponse(envelopeOf('codex'))))
    const card = await registryFor({ line: 'codex', fetchFn: http.fetchFn }).refresh('codex')
    expect(card.quota?.windows).toHaveLength(1)
    expect(card.error).toBe(null)
  })

  it('says a refresh that outlived the budget is still running', async () => {
    const http = fakeFetch(async (call) => {
      if (call.init?.method !== 'POST') return jsonResponse(envelopeOf('codex'))
      await new Promise<never>((_resolve, reject) => {
        const signal = call.init?.signal
        signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
      return jsonResponse({ ok: true, value: {} })
    })
    const card = await registryFor({ line: 'codex', fetchFn: http.fetchFn, timeoutMs: 40 }).refresh('codex')
    // The refresh is the line's own work and did not finish inside our budget;
    // the snapshot the card carries is the PREVIOUS one, and saying so is what
    // keeps the number from being read as the refreshed one.
    expect(card.quota?.refreshing).toBe(true)
    expect(card.error).toBe(null)
    expect(card.quota?.windows).toHaveLength(1)
  })

  it('reports the refresh failure when there is nothing to show', async () => {
    const http = fakeFetch((call) => (call.init?.method === 'POST'
      ? jsonResponse({ ok: false, error: 'nope' }, 403)
      : jsonResponse(envelopeOf('claude'))))
    const card = await registryFor({ line: 'claude', fetchFn: http.fetchFn }).refresh('claude')
    expect(card.quota).toBe(null)
    expect(card.error).toContain('HTTP 403')
  })

  it('pins a pooled account and answers the re-read card', async () => {
    const pool = fakePool({ accounts: codexAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const registry = registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn })
    const card = await registry.switchAccount('codex', 'acc_6dfc46661c96')
    expect(pool.calls.setPrimary).toEqual(['acc_6dfc46661c96'])
    expect(card.line).toBe('codex')
    // Refused rather than silently writing nothing, which would report a switch
    // that never happened.
    await expect(registry.switchAccount('codex', 'acc_nope')).rejects.toThrow(/未知账号/)
    expect(pool.calls.setPrimary).toEqual(['acc_6dfc46661c96'])
  })

  it('changes the rotation strategy and refuses an unknown one', async () => {
    const pool = fakePool({ accounts: codexAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const registry = registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn })
    await registry.changeStrategy('codex', 'sticky')
    expect(pool.calls.setStrategy).toEqual(['sticky'])
    await expect(registry.changeStrategy('codex', 'random')).rejects.toThrow(/轮换策略/)
    expect(pool.calls.setStrategy).toEqual(['sticky'])
  })

  it('refuses an account action on a line with no pool', async () => {
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const registry = registryFor({ line: 'codex', fetchFn: http.fetchFn })
    await expect(registry.switchAccount('codex', 'acc_1')).rejects.toThrow(/号池未安装/)
    await expect(registry.changeStrategy('codex', 'sticky')).rejects.toThrow(/号池未安装/)
  })

  it('names every line a card may ask for, and where to read it', () => {
    const ids = LINE_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toEqual([
      'codex', 'claude', 'glm-coding-plan', 'step-code', 'qoder',
      'cline-pass', 'opendesign', 'kimi-code', 'minimax-code', 'command-code',
      'antigravity-acp',
    ])
    for (const definition of LINE_DEFINITIONS) {
      expect(definition.statusPath.startsWith('/')).toBe(true)
      expect(definition.label.length).toBeGreaterThan(0)
      expect(statusOf(definition.id), definition.id).toBeDefined()
    }
  })
})

describe('per-account quota hook', () => {
  const twoAccounts: PoolAccountSummaryDto[] = [
    {
      id: 'acc_a',
      alias: 'first',
      isPrimary: true,
      email: 'first@example.com',
      quota: { windows: [{ label: '个人额度', usedPercent: 10, resetsAt: 111 }], fetchedAt: 1 },
    },
    { id: 'acc_b', alias: 'second', isPrimary: false, email: 'second@example.com' },
  ]

  function qoderSnapshot(used: number, expiresAt: number): unknown {
    return { buckets: [{ kind: 'personal', total: 100, used, remaining: 100 - used }], expiresAt }
  }

  it('gives every account its own reading, not the one account the pool read', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const asked: string[] = []
    const registry = registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async (credentials, { accountId }) => {
          asked.push(accountId + '/' + (credentials as { accessToken: string }).accessToken)
          return accountId === 'acc_a' ? qoderSnapshot(25, 1_000) : qoderSnapshot(60, 2_000)
        },
      },
    })
    const card = await registry.read('qoder')
    expect(card.accounts.map((account) => [account.id, account.usedPercent, account.resetsAt])).toEqual([
      ['acc_a', 25, 1_000],
      ['acc_b', 60, 2_000],
    ])
    // Both rows were read, each with ITS OWN credential: a reading made for one
    // account and drawn on another is the bug being fixed.
    expect(asked.sort()).toEqual(['acc_a/token-acc_a', 'acc_b/token-acc_b'])
    expect(pool.calls.setPrimary).toEqual([])
    expect(card.error).toBe(null)
  })

  it('keeps one account failure on its own row and leaves the card alone', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const registry = registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async (_credentials, { accountId }) => {
          if (accountId === 'acc_a') throw new Error('upstream said no')
          return qoderSnapshot(60, 2_000)
        },
      },
    })
    const card = await registry.read('qoder')
    // The failed row falls back to the snapshot the pool already had…
    expect(card.accounts[0]).toMatchObject({ id: 'acc_a', usedPercent: 10, resetsAt: 111 })
    expect(card.accounts[1]).toMatchObject({ id: 'acc_b', usedPercent: 60, resetsAt: 2_000 })
    // …and a quota read that failed is not the card's error: nothing is broken.
    expect(card.error).toBe(null)
  })

  it('also survives a credential that cannot be read', async () => {
    const pool = fakePool({
      accounts: twoAccounts,
      credential: async (accountId) => {
        if (accountId === 'acc_a') throw new Error('rejected')
        return { accessToken: 'fine' }
      },
    })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const card = await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: { qoder: async () => qoderSnapshot(60, 2_000) },
    }).read('qoder')
    expect(card.accounts[0]).toMatchObject({ usedPercent: 10, resetsAt: 111 })
    expect(card.accounts[1]).toMatchObject({ usedPercent: 60, resetsAt: 2_000 })
  })

  it('reuses one reading for a minute instead of polling the upstream', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    let reads = 0
    const registry = registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async () => {
          reads += 1
          return qoderSnapshot(25, 1_000)
        },
      },
    })
    const first = await registry.read('qoder')
    const second = await registry.read('qoder')
    expect(reads).toBe(2)
    expect(second.accounts).toEqual(first.accounts)
    expect(LINE_ACCOUNT_QUOTA_CACHE_MS).toBeGreaterThanOrEqual(60_000)
    // A failure is remembered for a much shorter time, so an account that
    // recovered is not hidden behind a minute of a blank row.
    expect(LINE_ACCOUNT_QUOTA_FAILURE_CACHE_MS).toBe(15_000)
    expect(LINE_ACCOUNT_QUOTA_FAILURE_CACHE_MS).toBeLessThan(LINE_ACCOUNT_QUOTA_CACHE_MS)
    // The budget the live Qoder endpoint needed: measured 107-1254 ms warm, and
    // over three seconds twice on a cold process.
    expect(LINE_ACCOUNT_QUOTA_TIMEOUT_MS).toBe(5_000)
    expect(LINE_ACCOUNT_QUOTA_CONCURRENCY).toBeLessThanOrEqual(2)
  })

  it('retries a failed reading after fifteen seconds, while a good one waits a minute', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const calls: Record<string, number> = { acc_a: 0, acc_b: 0 }
    const registry = registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async (_credentials, { accountId }) => {
          calls[accountId] = (calls[accountId] ?? 0) + 1
          if (accountId === 'acc_a') throw new Error('upstream said no')
          return qoderSnapshot(60, 2_000)
        },
      },
    })
    // Only Date is faked: the TTLs are wall-clock, while the reads themselves
    // must keep running on real timers (a fake `setTimeout` would hang them).
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      await registry.read('qoder')
      expect(calls).toEqual({ acc_a: 1, acc_b: 1 })

      // 14 s: both entries are still fresh — a failure for 15 s, a success for 60.
      vi.setSystemTime(Date.now() + 14_000)
      await registry.read('qoder')
      expect(calls).toEqual({ acc_a: 1, acc_b: 1 })

      // 16 s: the FAILED row is retried and the good one is still cached. This
      // is the whole point of the two tiers — a recovered account reappears on
      // the next poll instead of after a minute of blank row.
      vi.setSystemTime(Date.now() + 2_000)
      await registry.read('qoder')
      expect(calls).toEqual({ acc_a: 2, acc_b: 1 })

      // 76 s: the good reading finally expires too, and only then is it re-read.
      vi.setSystemTime(Date.now() + 60_000)
      await registry.read('qoder')
      expect(calls).toEqual({ acc_a: 3, acc_b: 2 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads again once the cached reading has expired', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    let reads = 0
    const registry = registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaCacheMs: 0,
      accountQuotaClients: {
        qoder: async () => {
          reads += 1
          return qoderSnapshot(25, 1_000)
        },
      },
    })
    await registry.read('qoder')
    await registry.read('qoder')
    expect(reads).toBe(4)
  })

  it('bounds one account read and keeps its row when it runs out', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const started = Date.now()
    const card = await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaTimeoutMs: 40,
      accountQuotaClients: { qoder: async () => await new Promise<never>(() => undefined) },
    }).read('qoder')
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(card.accounts[1]).toMatchObject({ id: 'acc_b', usedPercent: null, resetsAt: null })
    expect(card.accounts[0]).toMatchObject({ id: 'acc_a', usedPercent: 10 })
    expect(card.error).toBe(null)
  })

  it('never runs more than the gate allows at once', async () => {
    const accounts: PoolAccountSummaryDto[] = ['a', 'b', 'c', 'd'].map((id) => ({
      id: 'acc_' + id, alias: id, isPrimary: id === 'a',
    }))
    const pool = fakePool({ accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    let active = 0
    let peak = 0
    await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async () => {
          active += 1
          peak = Math.max(peak, active)
          await new Promise((resolve) => setTimeout(resolve, 5))
          active -= 1
          return qoderSnapshot(25, 1_000)
        },
      },
    }).read('qoder')
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(LINE_ACCOUNT_QUOTA_CONCURRENCY)
  })

  it('states the two caps the card is bounded by', () => {
    // The stage budget is what replaces ceil(accounts / concurrency) × one row.
    expect(LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS).toBe(6_000)
    expect(LINE_ACCOUNT_QUOTA_MAX_ACCOUNTS).toBe(8)
    // It can never be SHORTER than one row's budget, or a cold first read would
    // be cut off before its single account could answer.
    expect(LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS).toBeGreaterThanOrEqual(LINE_ACCOUNT_QUOTA_TIMEOUT_MS)
    const unbounded = Math.ceil(6 / LINE_ACCOUNT_QUOTA_CONCURRENCY) * LINE_ACCOUNT_QUOTA_TIMEOUT_MS
    expect(unbounded).toBe(15_000)
    expect(LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS).toBeLessThan(unbounded)
  })

  it('bounds the WHOLE stage, not one account at a time', async () => {
    // Six accounts; the first two answer instantly, the other four never answer.
    // With a 1 s row budget and concurrency 2 the unbounded cost is
    // ceil(6 / 2) × 1 s = 3 s; the 250 ms stage budget has to cut that off.
    const accounts: PoolAccountSummaryDto[] = ['1', '2', '3', '4', '5', '6'].map((suffix) => ({
      id: 'acc_' + suffix,
      alias: suffix,
      isPrimary: suffix === '1',
    }))
    const pool = fakePool({ accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const asked: string[] = []
    const started = Date.now()
    const card = await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaTimeoutMs: 1_000,
      accountQuotaWholeBudgetMs: 250,
      accountQuotaClients: {
        qoder: async (_credentials, { accountId }) => {
          asked.push(accountId)
          if (accountId === 'acc_1' || accountId === 'acc_2') return qoderSnapshot(25, 1_000)
          return await new Promise<never>(() => undefined)
        },
      },
    }).read('qoder')
    // Not 3 s: the card paid one stage budget, not one row budget per pair.
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(card.accounts.map((account) => account.id))
      .toEqual(['acc_1', 'acc_2', 'acc_3', 'acc_4', 'acc_5', 'acc_6'])
    expect(card.accounts.slice(0, 2).map((account) => account.usedPercent)).toEqual([25, 25])
    // …and the rows the budget never reached are BLANK, not wrong and not errors:
    // no bar, no window list, and the card itself is not in an error state.
    expect(card.accounts.slice(2).map((account) => [account.usedPercent, account.resetsAt, account.windows]))
      .toEqual([[null, null, []], [null, null, []], [null, null, []], [null, null, []]])
    expect(card.error).toBe(null)
    // Only the rows that actually got a gate slot were asked at all.
    expect(asked).toContain('acc_1')
    expect(asked.length).toBeLessThanOrEqual(accounts.length)
  }, 15_000)

  it('keeps the rows that answered just under their own budget, and only those', async () => {
    // The literal shape of the complaint: every reader takes almost its whole row
    // budget (190 of 200 ms here, 4.9 of 5 s in production). The first pair on the
    // gate therefore DOES answer — it is the rows behind it that can never get a
    // fair turn, and the stage budget is what stops them from queueing up.
    const accounts: PoolAccountSummaryDto[] = ['1', '2', '3', '4', '5', '6'].map((suffix) => ({
      id: 'acc_' + suffix,
      alias: suffix,
      isPrimary: suffix === '1',
    }))
    const pool = fakePool({ accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const started = Date.now()
    const card = await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaTimeoutMs: 200,
      accountQuotaWholeBudgetMs: 260,
      accountQuotaClients: {
        qoder: async () => {
          await new Promise((resolve) => setTimeout(resolve, 190))
          return qoderSnapshot(25, 1_000)
        },
      },
    }).read('qoder')
    expect(Date.now() - started).toBeLessThan(500)
    expect(card.accounts.slice(0, 2).map((account) => account.usedPercent)).toEqual([25, 25])
    expect(card.accounts.slice(2).map((account) => account.usedPercent)).toEqual([null, null, null, null])
    expect(card.error).toBe(null)
  }, 15_000)

  it('answers six hanging accounts inside the whole budget, not 3 × 5 s', async () => {
    // The real constants, no seam: six accounts whose readers do not answer (the
    // worst case of "hangs five seconds"). Before the stage budget this cost
    // ceil(6 / 2) × 5 s = 15 s and froze the board for the duration.
    const accounts: PoolAccountSummaryDto[] = ['1', '2', '3', '4', '5', '6'].map((suffix) => ({
      id: 'acc_' + suffix,
      alias: suffix,
      isPrimary: suffix === '1',
    }))
    const pool = fakePool({ accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const started = Date.now()
    const card = await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async (_credentials, { accountId }) => {
          if (accountId === 'acc_1' || accountId === 'acc_2') return qoderSnapshot(25, 1_000)
          return await new Promise<never>(() => undefined)
        },
      },
    }).read('qoder')
    const elapsed = Date.now() - started
    // The number the acceptance asks for: 6 s plus a little slack, never 15 s.
    expect(elapsed).toBeGreaterThanOrEqual(LINE_ACCOUNT_QUOTA_TIMEOUT_MS)
    expect(elapsed).toBeLessThanOrEqual(LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS + 1_500)
    expect(card.accounts.slice(0, 2).map((account) => account.usedPercent)).toEqual([25, 25])
    expect(card.accounts.slice(2).map((account) => account.usedPercent)).toEqual([null, null, null, null])
    expect(card.error).toBe(null)
  }, 20_000)

  it('reads at most eight accounts, primary first, and leaves the rest unread', async () => {
    // Pool order says nothing about which rows matter: the primary is LAST here
    // and the rest are scrambled by recency, so the ordering is the thing tested.
    const accounts: PoolAccountSummaryDto[] = [
      { id: 'acc_a', alias: 'a', isPrimary: false, lastUsedAt: 10 },
      { id: 'acc_b', alias: 'b', isPrimary: false, lastUsedAt: 90 },
      { id: 'acc_c', alias: 'c', isPrimary: false, lastUsedAt: 50 },
      { id: 'acc_d', alias: 'd', isPrimary: false, lastUsedAt: 80 },
      { id: 'acc_e', alias: 'e', isPrimary: false, lastUsedAt: 30 },
      { id: 'acc_f', alias: 'f', isPrimary: false, lastUsedAt: 70 },
      { id: 'acc_g', alias: 'g', isPrimary: false, lastUsedAt: 20 },
      { id: 'acc_h', alias: 'h', isPrimary: false, lastUsedAt: 60 },
      { id: 'acc_i', alias: 'i', isPrimary: false, lastUsedAt: 40 },
      { id: 'acc_j', alias: 'j', isPrimary: true },
    ]
    const pool = fakePool({ accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const asked: string[] = []
    const card = await registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        qoder: async (_credentials, { accountId }) => {
          asked.push(accountId)
          return qoderSnapshot(40, 1_000)
        },
      },
    }).read('qoder')
    // Exactly the cap, not ten.
    expect(asked).toHaveLength(LINE_ACCOUNT_QUOTA_MAX_ACCOUNTS)
    expect(asked[0]).toBe('acc_j')
    expect([...asked].sort()).toEqual(['acc_b', 'acc_c', 'acc_d', 'acc_e', 'acc_f', 'acc_h', 'acc_i', 'acc_j'])
    expect(asked).not.toContain('acc_g')
    expect(asked).not.toContain('acc_a')
    // Every pooled account still gets a ROW: the cap leaves rows blank, it never
    // drops them from the card.
    expect(card.accounts).toHaveLength(accounts.length)
    const unread = card.accounts.filter((account) => account.id === 'acc_a' || account.id === 'acc_g')
    expect(unread.map((account) => [account.usedPercent, account.resetsAt, account.windows]))
      .toEqual([[null, null, []], [null, null, []]])
    expect(card.error).toBe(null)
  })

  it('still reuses a reading on the second read, inside the stage budget', async () => {
    // Six accounts, all answering quickly, bound by a small stage budget: the
    // cache is what keeps the board's 60 s poll from becoming an upstream poll.
    const accounts: PoolAccountSummaryDto[] = ['1', '2', '3', '4', '5', '6'].map((suffix) => ({
      id: 'acc_' + suffix,
      alias: suffix,
      isPrimary: suffix === '1',
    }))
    const pool = fakePool({ accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('qoder')))
    const asked: string[] = []
    const registry = registryFor({
      line: 'qoder',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaTimeoutMs: 1_000,
      accountQuotaWholeBudgetMs: 400,
      accountQuotaClients: {
        qoder: async (_credentials, { accountId }) => {
          asked.push(accountId)
          return qoderSnapshot(40, 1_000)
        },
      },
    })
    const first = await registry.read('qoder')
    expect(asked).toHaveLength(6)
    expect(first.accounts.map((account) => account.usedPercent)).toEqual([40, 40, 40, 40, 40, 40])
    const second = await registry.read('qoder')
    expect(asked).toHaveLength(6)
    expect(second.accounts).toEqual(first.accounts)
  })

  it('leaves a line with no hook exactly as it was', async () => {
    const pool = fakePool({ accounts: (statusOf('codex') as { accounts: PoolAccountSummaryDto[] }).accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const card = await registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn }).read('codex')
    // The pool's own snapshot, untouched, and no credential was ever asked for.
    expect(card.accounts[0]).toMatchObject({ usedPercent: 0, resetsAt: 1795250462000 })
    expect(pool.calls.credentialFor).toEqual([])
    // Only the two lines that opted in, and only when a client was injected.
    expect(Object.keys(LINE_ACCOUNT_QUOTA_READERS).sort()).toEqual(['minimax-code', 'qoder'])
    expect(createAccountQuotaReaders(undefined)).toEqual({})
    expect(Object.keys(createAccountQuotaReaders({ qoder: async () => null }))).toEqual(['qoder'])
    // The hook also needs a pool that can hand a credential over.
    const noCredential = fakePool({ accounts: twoAccounts })
    delete (noCredential.source as { getFreshCredential?: unknown }).getFreshCredential
    const bare = await registryFor({
      line: 'qoder',
      pool: noCredential.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: { qoder: async () => qoderSnapshot(60, 2_000) },
    }).read('qoder')
    expect(bare.accounts[0]).toMatchObject({ usedPercent: 10 })
    expect(bare.accounts[1]).toMatchObject({ usedPercent: null })
  })

  it('hands the MiniMax reader the account the row is about', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('minimax-code')))
    const seen: string[] = []
    const card = await registryFor({
      line: 'minimax-code',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        'minimax-code': async (_credentials, { accountId }) => {
          seen.push(accountId)
          return {
            windows: [
              { key: 'interval', usedPercent: accountId === 'acc_a' ? 12 : 34, remainingPercent: 0, resetsAtMs: 5 },
              { key: 'weekly', usedPercent: 99, remainingPercent: 1, resetsAtMs: 9 },
            ],
          }
        },
      },
    }).read('minimax-code')
    expect(seen.sort()).toEqual(['acc_a', 'acc_b'])
    expect(card.accounts.map((account) => [account.usedPercent, account.resetsAt]))
      .toEqual([[12, 5], [34, 5]])
  })

  it('gives each account its OWN full window list, not the line one', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('minimax-code')))
    const card = await registryFor({
      line: 'minimax-code',
      pool: pool.source,
      fetchFn: http.fetchFn,
      accountQuotaClients: {
        // Two windows each, and every NUMBER differs per account: a list copied
        // from the line, or from the other row, would still pass a length check.
        'minimax-code': async (_credentials, { accountId }) => ({
          windows: [
            {
              key: 'interval',
              usedPercent: accountId === 'acc_a' ? 12 : 34,
              resetsAtMs: accountId === 'acc_a' ? 5 : 7,
            },
            {
              key: 'weekly',
              usedPercent: accountId === 'acc_a' ? 21 : 88,
              resetsAtMs: accountId === 'acc_a' ? 9 : 11,
            },
          ],
        }),
      },
    }).read('minimax-code')
    expect(card.accounts.map((account) => account.windows)).toEqual([
      [
        { label: '5 小时', usedPercent: 12, windowMinutes: 300, resetsAt: 5 },
        { label: '每周', usedPercent: 21, windowMinutes: 10_080, resetsAt: 9 },
      ],
      [
        { label: '5 小时', usedPercent: 34, windowMinutes: 300, resetsAt: 7 },
        { label: '每周', usedPercent: 88, windowMinutes: 10_080, resetsAt: 11 },
      ],
    ])
    // The bar still draws the 5-hour window, so the two views of one row agree.
    expect(card.accounts.map((account) => account.usedPercent)).toEqual([12, 34])
  })

  it('states an empty list, never a 0 % placeholder, when the read measured nothing', async () => {
    const pool = fakePool({ accounts: twoAccounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('minimax-code')))
    const card = await registryFor({
      line: 'minimax-code',
      pool: pool.source,
      fetchFn: http.fetchFn,
      // The upstream answered without one measurable window.
      accountQuotaClients: { 'minimax-code': async () => ({ windows: [] }) },
    }).read('minimax-code')
    // acc_b never had a snapshot, so it has nothing — and says exactly that
    // instead of drawing a bar nobody measured.
    expect(card.accounts[1]).toMatchObject({ id: 'acc_b', usedPercent: null, resetsAt: null, windows: [] })
    expect(card.accounts[0]).toMatchObject({ id: 'acc_a', usedPercent: 10, windows: [] })
    expect(card.error).toBe(null)
  })

  it('leaves the key off entirely for a line with no hook', async () => {
    const pool = fakePool({ accounts: (statusOf('codex') as { accounts: PoolAccountSummaryDto[] }).accounts })
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const card = await registryFor({ line: 'codex', pool: pool.source, fetchFn: http.fetchFn }).read('codex')
    // Not `windows: []`: nobody asked this line, and an empty list would report a
    // read that never happened.
    expect('windows' in card.accounts[0]!).toBe(false)
    expect(card.accounts[0]!.windows).toBeUndefined()
  })

  it('lets the account window list through the capability schema without demanding it', () => {
    const accounts = (LINE_CARD_SCHEMA.properties as Record<string, unknown>).accounts as {
      items: {
        additionalProperties: boolean
        required: string[]
        properties: Record<string, { type?: unknown; items?: { required?: string[] } }>
      }
    }
    // Allowed — a hooked line states it, and `additionalProperties: false` is
    // exactly why an undeclared key would otherwise be rejected.
    expect(accounts.items.additionalProperties).toBe(false)
    expect(accounts.items.properties.windows?.type).toBe('array')
    expect(accounts.items.properties.windows?.items?.required)
      .toEqual(['label', 'usedPercent', 'windowMinutes', 'resetsAt'])
    // … and the list is NOT required, because the nine lines without a hook omit it.
    expect(accounts.items.required).not.toContain('windows')
  })
})

describe('line card props', () => {
  it('requires the card to name its line', () => {
    expect(lineOfProps({ line: 'codex' })).toBe('codex')
    expect(lineOfProps({ line: '  codex  ' })).toBe('codex')
    expect(() => lineOfProps({})).toThrow(/line/)
    expect(() => lineOfProps(null)).toThrow(/line/)
    expect(() => lineOfProps({ line: '' })).toThrow(/line/)
  })
})

function fakeBoard() {
  const groups: Array<{
    dataSources?: WidgetBoardDataSourceRegistration[]
    capabilities?: WidgetBoardCapabilityRegistration[]
  }> = []
  const service = {
    apiVersion: 3,
    registerWidgetType: async (): Promise<WidgetBoardHandle> => ({
      provider: WIDGET_BOARD_PROVIDER,
      widgets: [],
      register: (group: { dataSources?: WidgetBoardDataSourceRegistration[], capabilities?: WidgetBoardCapabilityRegistration[] } = {}) => {
        groups.push(group)
        return () => undefined
      },
      dispose: async () => undefined,
    }),
    registerCapability: () => () => undefined,
  }
  return { service: service as unknown as WidgetBoardService, groups }
}

function fakeContext(service: WidgetBoardService): WidgetBoardContext {
  const scope: WidgetBoardScope = {
    get: (name: string) => (name === 'widgetBoard' ? service : undefined),
    logger: { warn: () => undefined },
    effect: (callback: () => () => void) => { callback() },
  }
  return {
    inject: (_names: string[], callback: (scope: WidgetBoardScope) => void) => { callback(scope) },
  }
}

describe('line card registrations', () => {
  it('registers the line data source and its three capabilities', async () => {
    const board = fakeBoard()
    const http = fakeFetch(() => jsonResponse(envelopeOf('codex')))
    const pool = fakePool({ accounts: (statusOf('codex') as { accounts: PoolAccountSummaryDto[] }).accounts })
    registerWidgetBoard(fakeContext(board.service), {
      widgetsDirectory: '/test-widgets',
      lines: {
        origin: () => 'http://127.0.0.1:3080',
        pools: { codex: pool.source },
        fetchFn: http.fetchFn,
        definitions: LINE_DEFINITIONS.filter((definition) => definition.id === 'codex'),
      },
    } as never)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const group = board.groups[0]
    expect(group?.dataSources?.map((source) => source.id)).toEqual([LINE_CARD_DATA_SOURCE_ID])
    expect(group?.capabilities?.map((capability) => capability.id)).toEqual([
      LINE_REFRESH_CAPABILITY_ID,
      LINE_ACCOUNT_SWITCH_CAPABILITY_ID,
      LINE_ACCOUNT_STRATEGY_CAPABILITY_ID,
    ])
    for (const registration of [...(group?.dataSources ?? []), ...(group?.capabilities ?? [])]) {
      expect(registration.provider).toBe(WIDGET_BOARD_PROVIDER)
    }
    const card = await (group?.dataSources ?? [])
      .find((source) => source.id === LINE_CARD_DATA_SOURCE_ID)
      ?.read({ id: 'card-1', widget: 'line-card', props: { line: 'codex' } }) as LineCardData
    expect(card.line).toBe('codex')
    expect(card.quota?.windows).toHaveLength(1)
    const refresh = (group?.capabilities ?? []).find((entry) => entry.id === LINE_REFRESH_CAPABILITY_ID)
    await expect(Promise.resolve(refresh?.call(
      { id: 'card-1', widget: 'line-card', props: { line: 'codex' } },
      { line: 'codex' },
      new AbortController().signal,
    ))).resolves.toMatchObject({ line: 'codex' })
  })

  it('carries the composition per-account quota clients through to the registry', async () => {
    // The other half of the injection: src/index.ts hands these over, the
    // provider must not swallow them. Without this the hook would work in a unit
    // test and be dead in a real host.
    const board = fakeBoard()
    const http = fakeFetch(() => jsonResponse(envelopeOf('minimax-code')))
    const pool = fakePool({
      accounts: [
        { id: 'acc_a', alias: 'a', isPrimary: true },
        { id: 'acc_b', alias: 'b', isPrimary: false },
      ],
    })
    registerWidgetBoard(fakeContext(board.service), {
      widgetsDirectory: '/test-widgets',
      lines: {
        origin: () => 'http://127.0.0.1:3080',
        pools: { 'minimax-code': pool.source },
        fetchFn: http.fetchFn,
        definitions: LINE_DEFINITIONS.filter((definition) => definition.id === 'minimax-code'),
        accountQuotaClients: {
          'minimax-code': async (_credentials: unknown, { accountId }: { accountId: string }) => ({
            windows: [{ key: 'interval', usedPercent: accountId === 'acc_a' ? 20 : 40, resetsAtMs: 5 }],
          }),
        },
      },
    } as never)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const source = (board.groups[0]?.dataSources ?? []).find((entry) => entry.id === LINE_CARD_DATA_SOURCE_ID)
    const card = await source?.read({
      id: 'card-1', widget: 'line-card', props: { line: 'minimax-code' },
    }) as LineCardData
    expect(card.accounts.map((account) => account.usedPercent)).toEqual([20, 40])
  })

  it('registers no data source and no capability when the composition has no line registry', async () => {
    const board = fakeBoard()
    registerWidgetBoard(fakeContext(board.service), {
      widgetsDirectory: '/test-widgets',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const group = board.groups[0]
    expect(group?.dataSources).toEqual([])
    expect(group?.capabilities).toEqual([])
  })
})
