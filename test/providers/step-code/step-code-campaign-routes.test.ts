import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerStepCodeRoutes } from '../../../src/host/providers/step-code/routes.ts'
import {
  defaultStepCodeModelSettings,
  mergeStepCodeSettings,
  type StepCodeModelSettings,
  type StepCodeSettingsPatch,
} from '../../../src/host/providers/step-code/token-store.ts'
import { CAMPAIGN_PATHS } from '../../../src/host/providers/step-code/types.ts'

const HOST = '127.0.0.1:3080'
const ORIGIN = 'http://' + HOST

function fakeResponse(): { response: ServerResponse; captured: { status?: number; body?: Record<string, unknown> } } {
  const captured: { status?: number; body?: Record<string, unknown> } = {}
  const response = {
    writeHead(status: number) { captured.status = status; return response },
    end(raw?: string) { captured.body = raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown> },
  } as unknown as ServerResponse
  return { response, captured }
}

function fakeRequest(input: { url: string; method?: string; body?: unknown; origin?: string | null }): IncomingMessage {
  const listeners = new Map<string, Array<(value?: unknown) => void>>()
  const request = {
    url: input.url,
    method: input.method ?? 'GET',
    headers: {
      host: HOST,
      ...(input.origin === null ? {} : { origin: input.origin ?? ORIGIN }),
    },
    on(event: string, listener: (value?: unknown) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return request
    },
    destroy() {},
  } as unknown as IncomingMessage
  if (input.method === 'POST') {
    queueMicrotask(() => {
      if (input.body !== undefined) listeners.get('data')?.forEach((listener) => listener(Buffer.from(JSON.stringify(input.body))))
      listeners.get('end')?.forEach((listener) => listener())
    })
  }
  return request
}

function memorySettings(): {
  value: () => StepCodeModelSettings
  source: {
    status(): StepCodeModelSettings
    update(patch: StepCodeSettingsPatch): Promise<StepCodeModelSettings>
    ready(): Promise<void>
  }
} {
  let value = defaultStepCodeModelSettings()
  return {
    value: () => value,
    source: {
      status: () => value,
      update: async (patch) => {
        value = mergeStepCodeSettings(value, patch)
        return value
      },
      ready: async () => undefined,
    },
  }
}

const pool = {
  path: () => 'memory-pool',
  read: async () => ({ activeAccountId: 'account-1', rotationStrategy: 'sequential', accounts: [] }),
  listAccounts: async () => [{
    id: 'account-1',
    alias: 'user@example.com',
    isPrimary: true,
    profile: 'step_plan',
    region: 'cn',
  }],
  getQuotaReadTarget: async () => ({
    accountId: 'account-1',
    profile: 'step_plan',
    region: 'cn',
    credentials: { access: 'sk-test', profile: 'step_plan', uid: 'u-1' },
  }),
}

const quotaStore = {
  read: async () => ({
    token: 'access...refresh',
    deviceId: 'device-1',
    account: 'user@example.com',
    source: 'auto',
    expiresAt: null,
  }),
  write: async () => undefined,
  delete: async () => undefined,
}

function claimable(): Record<string, unknown> {
  return {
    series_code: 'series-1',
    activity_type: 1,
    state: 1,
    wait_reason: null,
    verify_url: null,
    page_templates: [{ page_type: 1, page_template_id: 'cpt_claim_1' }],
  }
}

describe('Step Code 活动路由', () => {
  let handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let dispose: () => void
  let settings: ReturnType<typeof memorySettings>
  let calls: string[]
  let fetchFn: typeof fetch
  let directory = ''
  let statePath = ''

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'step-code-campaign-routes-'))
    statePath = path.join(directory, 'campaign.json')
    settings = memorySettings()
    calls = []
    fetchFn = vi.fn(async (request: RequestInfo | URL): Promise<Response> => {
      const url = String(request)
      calls.push(url)
      if (url.endsWith(CAMPAIGN_PATHS.list)) return Response.json({ status: 1, activities: [claimable()] })
      if (url.endsWith(CAMPAIGN_PATHS.claim)) {
        return Response.json({
          status: 1,
          activity: { ...claimable(), state: 3 },
          grant: { series_code: 'series-1', status: 2 },
        })
      }
      if (url.endsWith(CAMPAIGN_PATHS.grants)) return Response.json({ status: 1, grants: [] })
      throw new Error(`unexpected request: ${url}`)
    }) as unknown as typeof fetch
    const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
    const ctx = {
      webServer: {
        register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) {
          routes.push(route)
          return () => undefined
        },
      },
    } as unknown as Context
    dispose = registerStepCodeRoutes(ctx, settings.source, {
      fetchFn,
      accountPool: pool as never,
      quotaCredentialStore: quotaStore as never,
      env: {},
      campaign: { enabled: true, tickMs: 60 * 60 * 1000, statePath },
    })
    handler = routes[0]!.handler
  })

  afterEach(async () => {
    dispose()
    vi.restoreAllMocks()
    for (const name of await fs.readdir(directory).catch(() => [])) {
      await fs.rm(path.join(directory, name), { force: true })
    }
    await fs.rmdir(directory).catch(() => undefined)
  })

  it('注册时自动领取默认关闭，不发活动请求', async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settings.value().autoClaimCampaigns).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('campaign/check 拒绝跨源请求且不发上游请求', async () => {
    const { response, captured } = fakeResponse()
    await handler(fakeRequest({ url: '/step-code/api/campaign/check', method: 'POST', body: {}, origin: 'https://evil.example' }), response)
    expect(captured.status).toBe(403)
    expect(calls).toHaveLength(0)
  })

  it('campaign/check 只查询，不提交领取', async () => {
    const { response, captured } = fakeResponse()
    await handler(fakeRequest({ url: '/step-code/api/campaign/check', method: 'POST', body: {} }), response)
    expect(captured.status).toBe(200)
    expect(calls.filter((url) => url.endsWith(CAMPAIGN_PATHS.list))).toHaveLength(1)
    expect(calls.some((url) => url.endsWith(CAMPAIGN_PATHS.claim))).toBe(false)
    const value = captured.body?.value as { campaign: { state: string } }
    expect(value.campaign.state).toBe('claimable')
  })

  it('显式开启后立即运行一次，并且只提交一次', async () => {
    const { response, captured } = fakeResponse()
    await handler(fakeRequest({
      url: '/step-code/api/settings',
      method: 'POST',
      body: { autoClaimCampaigns: true },
    }), response)
    expect(captured.status).toBe(200)
    expect(settings.value().autoClaimCampaigns).toBe(true)
    await vi.waitFor(() => {
      expect(calls.filter((url) => url.endsWith(CAMPAIGN_PATHS.claim))).toHaveLength(1)
    })
  })

  it('释放路由时清理自动调度 timer', () => {
    const clear = vi.spyOn(globalThis, 'clearInterval')
    dispose()
    expect(clear).toHaveBeenCalled()
  })

  it('没有 fetch 接缝时不启用活动调度，也不猜区域', async () => {
    const routes: Array<{ handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }> = []
    const ctx = {
      webServer: {
        register(route: { handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> }) {
          routes.push(route)
          return () => undefined
        },
      },
    } as unknown as Context
    const disposeWithoutFetch = registerStepCodeRoutes(ctx, settings.source, {
      accountPool: pool as never,
      quotaCredentialStore: quotaStore as never,
      env: {},
      campaign: { enabled: true, tickMs: 60 * 60 * 1000, statePath },
    })
    const { response, captured } = fakeResponse()
    await routes[0]!.handler(fakeRequest({ url: '/step-code/api/campaign/check', method: 'POST', body: {} }), response)
    expect(captured.status).toBe(200)
    expect(calls).toHaveLength(0)
    const value = captured.body?.value as { campaign: { state: string } }
    expect(value.campaign.state).toBe('unavailable')
    disposeWithoutFetch()
  })
})
