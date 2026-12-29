/** Offline quota/check-in decoding, fallback and one-shot mutation tests for Doubao Work. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { unlink } from 'node:fs/promises'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  DOUBAO_WORK_QUOTA_SECTIONS,
  clearDoubaoWorkQuotaCache,
  doubaoWorkQuotaIsStale,
  getCachedDoubaoWorkQuota,
  parseDoubaoWorkQuota,
  readDoubaoWorkQuota,
  rememberDoubaoWorkQuota,
} from '../../../src/host/providers/doubao-work/quota.ts'
import {
  CHECKIN_GROUP, CHECKIN_REWARD_FAILED_STATUS, CHECKIN_SIGNIN_TASK, QUOTA_CACHE_TTL_MS,
} from '../../../src/host/providers/doubao-work/types.ts'
import { DoubaoWorkClient } from '../../../src/host/providers/doubao-work/client.ts'
import {
  parseDoubaoWorkCheckinState,
  runDoubaoWorkCheckin,
  DoubaoWorkCheckinService,
} from '../../../src/host/providers/doubao-work/checkin.ts'
import {
  DoubaoWorkCredentialStore,
  type DoubaoWorkCredentialDocument,
  type DoubaoWorkCredentials,
} from '../../../src/host/providers/doubao-work/token-store.ts'

const CREDS: DoubaoWorkCredentials = {
  id: 'synthetic-account', alias: 'Synthetic', cookie: 'sessionid=synthetic-quota-session',
  deviceId: 'device-synthetic', webId: 'web-synthetic', uid: null, nickname: null,
  createdAt: 1, updatedAt: 2,
}

class MemoryBackend<T> implements CredentialStore<T> {
  value: T | null = null
  async load(): Promise<T | null> { return this.value === null ? null : structuredClone(this.value) }
  async save(value: T): Promise<void> { this.value = structuredClone(value) }
  async clear(): Promise<void> { this.value = null }
}

type FetchCall = { url: URL; body: Record<string, unknown>; headers: Record<string, string> }

function recordingFetch(handler: (call: FetchCall, index: number) => Response | Promise<Response>) {
  const calls: FetchCall[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const call: FetchCall = {
      url: new URL(String(input)),
      body: init?.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, unknown>,
      headers,
    }
    calls.push(call)
    return handler(call, calls.length - 1)
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

function quotaPayload(): Record<string, unknown> {
  return {
    data: {
      current_subscription: { display: { short_name: 'Synthetic Plan' } },
      is_membership_gift: true,
      window_limit_section: {
        window_limit_groups: [{
          feature_group_name: 'Synthetic Pool',
          window_limits: [
            {
              used_amount: '25,000', total_amount: 100_000, used_percent: 25,
              window_type: 1, window_duration_mins: 300, end_time: 1_700_000_000,
            },
            {
              used_amount: 0, total_amount: 0, used_percent: 100, window_type: 2,
              end_time: 1_700_000_000_123,
            },
          ],
        }],
      },
      incentive_quota_section: {
        usage_exhausted: true,
        window_limit_groups: [{ window_limits: [{ used_percent: 40, window_duration_mins: 60 }] }],
      },
      enterprise_window_limit_section: { window_limit_groups: [{ window_limits: [{ used_amount: 3 }] }] },
    },
  }
}

afterEach(() => {
  clearDoubaoWorkQuotaCache()
  vi.restoreAllMocks()
})

describe('Doubao Work quota decoding', () => {
  it('merges every contributing section without inventing an amount for an incomplete window', () => {
    const parsed = parseDoubaoWorkQuota(quotaPayload(), 123_456)
    expect(parsed.fetchedAt).toBe(123_456)
    expect(parsed.planLabel).toBe('Synthetic Plan（赠送）')
    expect(parsed.sources).toEqual(['window_limit_section', 'incentive_quota_section'])
    expect(parsed.windows).toHaveLength(3)
    expect(parsed.windows[0]).toEqual({
      // `usage_exhausted`/a spent sibling marks the whole contributing section.
      label: 'Synthetic Pool · 窗口1', usedPercent: 25, remainingPercent: 75,
      usedAmount: 25_000, totalAmount: 100_000, exhausted: true,
      windowDurationMins: 300, resetsAt: 1_700_000_000_000,
    })
    expect(parsed.windows[1]).toMatchObject({
      label: 'Synthetic Pool · 窗口2', usedPercent: 100, remainingPercent: 0,
      usedAmount: 0, totalAmount: 0, exhausted: true, resetsAt: 1_700_000_000_123,
    })
    expect(parsed.windows[2]).toMatchObject({
      label: '活动赠送', usedPercent: 40, remainingPercent: 60, exhausted: true,
      usedAmount: null, totalAmount: null, windowDurationMins: 60,
    })
    expect(DOUBAO_WORK_QUOTA_SECTIONS.map(section => section.key)).toEqual([
      'window_limit_section', 'incentive_quota_section', 'enterprise_window_limit_section',
    ])
  })

  it('keeps an unread quota empty instead of manufacturing a zero-percent bar', () => {
    expect(parseDoubaoWorkQuota({ data: {} }, 42)).toEqual({
      windows: [], fetchedAt: 42, planLabel: null, sources: [],
    })
    expect(parseDoubaoWorkQuota({ data: { window_limit_section: {
      window_limit_groups: [{ window_limits: [{ used_amount: 1, total_amount: 0 }, { total_amount: 10 }] }],
    } } }, 42).windows).toEqual([])
  })

  it('handles a gift label without doubling an existing gift suffix and clamps percentage evidence safely', () => {
    const base = quotaPayload() as any
    base.data.current_subscription.display.short_name = 'Synthetic 赠送'
    expect(parseDoubaoWorkQuota(base, 1).planLabel).toBe('Synthetic 赠送')
    const over = parseDoubaoWorkQuota({ window_limit_section: {
      window_limit_groups: [{ window_limits: [{ used_percent: 145, used_amount: 15, total_amount: 10 }] }],
    } }, 1)
    expect(over.windows[0]).toMatchObject({ usedPercent: 100, remainingPercent: 0, exhausted: true })
  })

  it('caches quota by immutable account id and expires only after the documented TTL', () => {
    const quota = parseDoubaoWorkQuota(quotaPayload(), 1_000)
    rememberDoubaoWorkQuota('account-a', quota)
    expect(getCachedDoubaoWorkQuota('account-a')).toBe(quota)
    expect(getCachedDoubaoWorkQuota('account-b')).toBeUndefined()
    expect(doubaoWorkQuotaIsStale(quota, 1_000 + 2 * 60_000 - 1)).toBe(false)
    expect(doubaoWorkQuotaIsStale(quota, 1_000 + 2 * 60_000)).toBe(true)
    clearDoubaoWorkQuotaCache('account-a')
    expect(getCachedDoubaoWorkQuota('account-a')).toBeUndefined()
  })

  it('expires runtime reads from insertion time while an explicit clock rejects an aged observation', () => {
    const base = 1_000_000
    const now = vi.spyOn(Date, 'now').mockReturnValue(base)
    const aged = parseDoubaoWorkQuota(quotaPayload(), base - QUOTA_CACHE_TTL_MS)
    rememberDoubaoWorkQuota('account-a', aged, base)
    // Runtime readers (for example account cards) trust the fresh cache insertion.
    expect(getCachedDoubaoWorkQuota('account-a')).toBe(aged)
    // The quota service supplies its clock, so an already-aged snapshot cannot be revived.
    expect(getCachedDoubaoWorkQuota('account-a', base)).toBeUndefined()

    rememberDoubaoWorkQuota('account-a', aged, base)
    now.mockReturnValue(base + QUOTA_CACHE_TTL_MS - 1)
    expect(getCachedDoubaoWorkQuota('account-a')).toBe(aged)
    now.mockReturnValue(base + QUOTA_CACHE_TTL_MS)
    expect(getCachedDoubaoWorkQuota('account-a')).toBeUndefined()
  })
})

describe('Doubao Work quota transport', () => {
  it('uses the membership body, retries the bare fixed path once after a parameter refusal, and sends no Cookie in the URL', async () => {
    const { calls, fetchFn } = recordingFetch((call, index) => {
      if (index === 0) return Response.json({ code: 400, message: 'synthetic refusal' }, { status: 400 })
      expect(call.url.search).toBe('')
      return Response.json({ code: 0, data: quotaPayload().data })
    })
    const quota = await readDoubaoWorkQuota(CREDS, { fetchFn, now: () => 77 })
    expect(quota.windows).toHaveLength(3)
    expect(quota.fetchedAt).toBe(77)
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.url.origin).toBe('https://www.doubao.com')
      expect(call.url.pathname).toBe('/alice/commerce/sale/subscription/quota/summary/')
      expect(call.body).toEqual({ product_line: 'membership' })
      expect(call.headers.Cookie).toBe(CREDS.cookie)
      expect(call.url.toString()).not.toContain('synthetic-quota-session')
    }
    expect(calls[0]!.url.searchParams.get('device_id')).toBe('device-synthetic')
  })

  it('does not retry after AUTH, ABORTED, TIMEOUT or RATE_LIMIT failures', async () => {
    const auth = recordingFetch(() => Response.json({ code: 710012001 }, { status: 401 }))
    await expect(readDoubaoWorkQuota(CREDS, { fetchFn: auth.fetchFn })).rejects.toMatchObject({ code: 'AUTH' })
    expect(auth.calls).toHaveLength(1)
    const limited = recordingFetch(() => new Response('{}', { status: 429 }))
    await expect(readDoubaoWorkQuota(CREDS, { fetchFn: limited.fetchFn })).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(limited.calls).toHaveLength(1)
  })
})

function detailPayload(overrides: { checked?: boolean; rewardStatus?: number; streak?: number } = {}): Record<string, unknown> {
  return {
    code: 200,
    data: {
      campaign_group: {
        campaign_group_code: CHECKIN_GROUP,
        tasks: [{
          campaign_group_code: CHECKIN_GROUP, campaign_code: CHECKIN_SIGNIN_TASK, task_status: 0,
          daily_checkin: {
            checked_in_today: overrides.checked ?? false,
            continuous_days: overrides.streak ?? 4,
            reward_amount: 50,
            reward_status: overrides.rewardStatus ?? 0,
          },
        }],
      },
    },
  }
}

function landingPayload(): Record<string, unknown> {
  return {
    code: 200,
    data: {
      chosen_type: 3,
      landing_cards: [
        { card_id: 'card-no-button', buttons: [{ interaction_type: 1 }] },
        { card_id: 'card-1', buttons: [{ interaction_type: 2, button_id: 'button-1' }] },
      ],
    },
  }
}

describe('Doubao Work check-in state and one-shot press', () => {
  it('parses the daily_signin task from either campaign task spelling', () => {
    expect(parseDoubaoWorkCheckinState(detailPayload({ streak: 9 }))).toEqual({
      group: CHECKIN_GROUP, checkedInToday: false, taskStatus: 0, streakDays: 9,
      rewardAmount: 50, rewardStatus: 0,
    })
    expect(parseDoubaoWorkCheckinState({ data: { tasks: [{
      campaign_code: CHECKIN_SIGNIN_TASK,
      daily_checkin: { checked_in_today: true, streak_days: '3', reward: { reward_amount: 7, reward_status: 4 } },
    }] } })).toMatchObject({
      checkedInToday: true, streakDays: 3, rewardAmount: 7, rewardStatus: CHECKIN_REWARD_FAILED_STATUS,
    })
    expect(parseDoubaoWorkCheckinState({ data: {} })).toBeUndefined()
  })

  it('reads details first and presses exactly once with the documented campaign body', async () => {
    const { calls, fetchFn } = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/campaign/v3/detail/')) {
        expect(call.body).toEqual({ campaign_group_code: CHECKIN_GROUP })
        return Response.json(detailPayload())
      }
      if (call.url.pathname.endsWith('/campaign/landing/checkin')) {
        expect(call.body).toEqual({})
        return Response.json({ code: 0, data: { checked_in: true, continuous_days: 4, reward_amount: 50, reward_status: 0 } })
      }
      throw new Error('unexpected endpoint ' + call.url.pathname)
    })
    const result = await runDoubaoWorkCheckin(CREDS, { fetchFn, report: false })
    expect(result).toEqual({
      outcome: 'claimed', message: '签到成功。 获得 50 积分。', streakDays: 4, claimedAmount: 50,
    })
    expect(calls.map(call => call.url.pathname)).toEqual([
      '/alice/ug/campaign/v3/detail/', '/alice/ug/campaign/landing/checkin',
    ])
    expect(calls[0]!.url.searchParams.get('device_id')).toBe('device-synthetic')
  })

  it('reports an already checked-in day and a server-side reward failure without pressing again', async () => {
    const { calls, fetchFn } = recordingFetch(() => Response.json(detailPayload({
      checked: true, rewardStatus: CHECKIN_REWARD_FAILED_STATUS, streak: 7,
    })))
    const result = await runDoubaoWorkCheckin(CREDS, { fetchFn })
    expect(result.outcome).toBe('done')
    expect(result.streakDays).toBe(7)
    expect(result.claimedAmount).toBeUndefined()
    expect(result.message).toContain('奖励未发放')
    expect(calls).toHaveLength(1)
  })

  it('maps a submitted press with reward_status=4 to done without claiming an award', async () => {
    const { calls, fetchFn } = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/detail/')) return Response.json(detailPayload())
      return Response.json({ code: 0, data: { checked_in: true, reward_status: CHECKIN_REWARD_FAILED_STATUS, continuous_days: 4 } })
    })
    const result = await runDoubaoWorkCheckin(CREDS, { fetchFn, report: false })
    expect(result).toEqual({
      outcome: 'done', message: '已签到，但豆包这次没有发放签到奖励。', streakDays: 4,
    })
    expect(calls).toHaveLength(2)
  })

  it('uses the growth landing surface, includes its card ids in the report, and lets report failure keep a landed result', async () => {
    const { calls, fetchFn } = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/detail/')) return Response.json({ code: 0, data: {} })
      if (call.url.pathname.endsWith('/campaign/landing/get')) return Response.json(landingPayload())
      if (call.url.pathname.endsWith('/campaign/landing/report')) {
        expect(call.body).toMatchObject({
          event_type: 'user_operate', biz_event_name: 'check_in',
          card_event: { card_id: 'card-1', button_id: 'button-1' },
        })
        expect((call.body.card_event as Record<string, unknown>).event_id).toMatch(/^[0-9a-f-]{36}$/)
        return new Response('{}', { status: 500 })
      }
      if (call.url.pathname.endsWith('/campaign/landing/checkin')) {
        return Response.json({ code: 0, data: { checked_in: true, continuous_days: 3, reward_amount: 9 } })
      }
      throw new Error('unexpected endpoint ' + call.url.pathname)
    })
    const result = await runDoubaoWorkCheckin(CREDS, { fetchFn })
    expect(result).toMatchObject({ outcome: 'claimed', claimedAmount: 9, streakDays: 3 })
    expect(calls.filter(call => call.url.pathname.endsWith('/landing/checkin'))).toHaveLength(1)
    expect(calls.filter(call => call.url.pathname.endsWith('/landing/report'))).toHaveLength(1)
  })

  it('returns done for a completed landing page without sending a press', async () => {
    const { calls, fetchFn } = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/detail/')) return Response.json({ code: 0, data: {} })
      if (call.url.pathname.endsWith('/landing/get')) return Response.json({ code: 200, data: {
        chosen_type: 2, complete_page_info: { title: 'Synthetic complete' },
      } })
      throw new Error('unexpected endpoint ' + call.url.pathname)
    })
    await expect(runDoubaoWorkCheckin(CREDS, { fetchFn })).resolves.toMatchObject({
      outcome: 'done', message: 'Synthetic complete',
    })
    expect(calls.some(call => call.url.pathname.endsWith('/landing/checkin'))).toBe(false)
  })

  it('reports inactive only with a complete captured query and healthy empty surfaces', async () => {
    const empty = (call: FetchCall) => {
      if (call.url.pathname.endsWith('/detail/')) return Response.json({ code: 0, data: {} })
      return Response.json({ code: 0, data: { chosen_type: 0 } })
    }
    const incomplete = recordingFetch(empty)
    const uncertain = await runDoubaoWorkCheckin(CREDS, { fetchFn: incomplete.fetchFn, report: false })
    expect(uncertain.outcome).toBe('failed')
    expect(uncertain.message).toContain('完整控制查询')
    expect(incomplete.calls.some(call => call.url.pathname.endsWith('/landing/checkin'))).toBe(false)

    const lookalike = recordingFetch(empty)
    const lookalikeClient = new DoubaoWorkClient({
      fetchFn: lookalike.fetchFn,
      queryOverrides: { runtime_version: 'synthetic-captured-version', aid: '497858', device_id: 'synthetic-device' },
    })
    const stillUncertain = await runDoubaoWorkCheckin(CREDS, { client: lookalikeClient, report: false })
    expect(stillUncertain.outcome).toBe('failed')
    expect(stillUncertain.message).toContain('完整控制查询')
    expect(lookalikeClient.hasCompleteControlQuery()).toBe(false)
    expect(lookalike.calls.some(call => call.url.pathname.endsWith('/landing/checkin'))).toBe(false)

    const complete = recordingFetch(empty)
    const client = new DoubaoWorkClient({ fetchFn: complete.fetchFn, controlQueryComplete: true })
    const result = await runDoubaoWorkCheckin(CREDS, { client, report: false })
    expect(result.outcome).toBe('inactive')
    expect(complete.calls.some(call => call.url.pathname.endsWith('/landing/checkin'))).toBe(false)
  })

  it('keeps a failed detail read as failed rather than claiming the account has no campaign', async () => {
    const detailFailure = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/detail/')) return new Response('{}', { status: 500 })
      return Response.json({ code: 0, data: { chosen_type: 0 } })
    })
    const result = await runDoubaoWorkCheckin(CREDS, { fetchFn: detailFailure.fetchFn, report: false })
    expect(result.outcome).toBe('failed')
    expect(detailFailure.calls).toHaveLength(2)

    const authFailure = recordingFetch(() => Response.json({ code: 710012001 }))
    await expect(runDoubaoWorkCheckin(CREDS, { fetchFn: authFailure.fetchFn })).resolves.toMatchObject({
      outcome: 'failed',
    })
    expect(authFailure.calls).toHaveLength(1)

    const pressFailure = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/detail/')) return Response.json(detailPayload())
      return new Response('{}', { status: 500 })
    })
    const failed = await runDoubaoWorkCheckin(CREDS, { fetchFn: pressFailure.fetchFn, report: false })
    expect(failed.outcome).toBe('failed')
    expect(failed.message).toContain('未获确认')
    expect(pressFailure.calls.filter(call => call.url.pathname.endsWith('/landing/checkin'))).toHaveLength(1)
    expect(pressFailure.calls).toHaveLength(2)
  })
})

describe('Doubao Work optional daily check-in scheduler', () => {
  it('does no network work while disabled and runs one explicit manual pass', async () => {
    const store = new DoubaoWorkCredentialStore('/virtual/doubao-work/checkin-credentials.json', new MemoryBackend<DoubaoWorkCredentialDocument>())
    await store.add({ cookie: 'sessionid=synthetic-checkin-scheduler-session' })
    const { calls, fetchFn } = recordingFetch((call) => {
      if (call.url.pathname.endsWith('/detail/')) return Response.json(detailPayload())
      if (call.url.pathname.endsWith('/landing/checkin')) {
        return Response.json({ code: 0, data: { checked_in: true, continuous_days: 2, reward_amount: 5 } })
      }
      throw new Error('unexpected endpoint ' + call.url.pathname)
    })
    const statePath = path.join(os.tmpdir(), 'doubao-work-checkin-test-' + randomUUID() + '.json')
    const fixedNow = Date.UTC(2026, 0, 2, 12, 0, 0)
    try {
      const service = new DoubaoWorkCheckinService(store, {
        settings: () => ({ enabled: false }), fetchFn, statePath, now: () => fixedNow,
      })
      await service.tick(false)
      expect(calls).toHaveLength(0)
      await expect(service.summary()).resolves.toMatchObject({
        enabled: false, totalAccounts: 1, doneToday: 0, skippedToday: 0, failedToday: 0, lastRunAt: null,
      })
      await service.tick(true)
      expect(calls.map(call => call.url.pathname)).toEqual([
        '/alice/ug/campaign/v3/detail/', '/alice/ug/campaign/landing/checkin',
      ])
      await expect(service.summary()).resolves.toMatchObject({
        enabled: false, totalAccounts: 1, doneToday: 1, skippedToday: 0, failedToday: 0,
        lastRunAt: fixedNow, streakDays: 2, claimedAmount: 5,
      })
    } finally {
      await unlink(statePath).catch(() => undefined)
    }
  })
})
