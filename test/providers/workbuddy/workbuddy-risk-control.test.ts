import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { GenerateOptions as AdapterOptions } from '@deepseek-ai/dsh-llm'
import { LlmError } from '../../../src/host/common/llm-compat.ts'
import { WorkBuddyAdapter } from '../../../src/host/providers/workbuddy/adapter.ts'
import { WorkBuddyAccountPool, parseWorkBuddyPoolData } from '../../../src/host/providers/workbuddy/account-pool.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  ManagedCredentialStore,
  type WorkBuddyCredentials,
} from '../../../src/host/providers/workbuddy/token-store.ts'
import {
  clearCachedCatalog,
  fetchConfigCatalog,
  isUncertainRefreshError,
  loadConfigCatalog,
  refreshCredentials,
} from '../../../src/host/providers/workbuddy/client.ts'
import { pollLogin, requestLoginState, resetWebLogin } from '../../../src/host/providers/workbuddy/oauth.ts'
import { buildChatRequest, sanitizeText } from '../../../src/host/providers/workbuddy/mapper.ts'
import { WorkBuddyAutomationService } from '../../../src/host/providers/workbuddy/automation.ts'
import { DEFAULT_WORKBUDDY_FEATURES } from '../../../src/shared/workbuddy-contracts.ts'
import { WorkBuddyUsageLedger } from '../../../src/host/providers/workbuddy/guardrails.ts'
import { createWorkBuddyStore, memoryManagedBackend } from '../../support/workbuddy-fixtures.ts'

/** Temp dirs are removed file-by-file; tests never run recursive deletes. */
const temporaryDirs: string[] = []

afterEach(async () => {
  clearCachedCatalog()
  resetWebLogin()
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dir of temporaryDirs.splice(0)) {
    try {
      for (const name of await fs.readdir(dir)) {
        await fs.unlink(path.join(dir, name)).catch(() => undefined)
      }
      await fs.rmdir(dir)
    } catch {
      // Best-effort cleanup of already-removed directories.
    }
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  temporaryDirs.push(dir)
  return dir
}

function credentialsFor(uid: string, overrides: Partial<WorkBuddyCredentials> = {}): WorkBuddyCredentials {
  return {
    accessToken: `at-${uid}`,
    refreshToken: `rt-${uid}`,
    expiresAt: Date.now() + 3_600_000,
    region: 'cn',
    domain: 'copilot.tencent.com',
    backend: 'https://copilot.tencent.com',
    uid,
    nickname: uid,
    sourceFile: '',
    sourceMtimeMs: 0,
    source: 'managed',
    ...overrides,
  }
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } })
}

class MemoryPoolBackend {
  private data: unknown = null

  constructor(private readonly parse: (value: unknown) => unknown) {}

  async load() { return this.data === null ? null : this.parse(JSON.parse(JSON.stringify(this.data))) }
  async save(data: unknown) { this.data = JSON.parse(JSON.stringify(data)) }
  async clear() { this.data = null }
}

const CATALOG = [{
  id: 'glm-5.3', name: 'GLM', contextWindow: 100_000, maxContextWindow: 100_000, maxTokens: 10_000,
  regions: ['cn', 'intl'] as const, supportsImage: false, reasoningEfforts: ['low', 'high'],
  defaultReasoningEffort: 'high', canDisableThinking: false, description: '',
}]

function chatOptions(model = 'glm-5.3'): AdapterOptions {
  return {
    provider: 'workbuddy-subscription',
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  } as unknown as AdapterOptions
}

const SSE_OK = [
  'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}',
  'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}',
  'data: [DONE]',
  '',
].join('\n\n')

async function adapterHarness(uids: readonly string[], fetchFn: typeof fetch) {
  const dir = await tempDir('wb-rc-adapter-')
  const store = createWorkBuddyStore(dir)
  const pool = new WorkBuddyAccountPool({ store, backend: new MemoryPoolBackend(parseWorkBuddyPoolData) as never })
  for (const uid of uids) {
    const cred = credentialsFor(uid)
    await store.addManaged(cred)
    await pool.addAccount(cred)
  }
  const settings = new FileModelSettingsStore(path.join(dir, 'models.json'))
  const ledger = new WorkBuddyUsageLedger(path.join(dir, 'usage.json'))
  await ledger.load()
  const adapter = new WorkBuddyAdapter(store, settings, undefined, {
    fetchFn,
    loadCatalog: async () => CATALOG,
    accountPool: pool,
    usageLedger: ledger,
  })
  return { adapter, pool, store }
}

describe('refreshCredentials classification and uncertain-outcome flags', () => {
  it('keeps HTML 401/403, 5xx and non-auth business refusals transient rather than INVALID_CREDENTIAL', async () => {
    const cred = credentialsFor('u1')
    const cases: Array<{ response: Response; uncertain: boolean }> = [
      { response: new Response('<html><title>401 Authorization Required</title></html>', { status: 401 }), uncertain: false },
      { response: new Response('<html><title>403 Forbidden</title></html>', { status: 403 }), uncertain: false },
      { response: jsonResponse({ code: 40301, msg: 'WAF block' }, 403), uncertain: false },
      { response: jsonResponse({ code: 6020, msg: 'channel busy' }, 429), uncertain: false },
      { response: jsonResponse({ code: 0, msg: 'ok' }, 503), uncertain: false },
      { response: jsonResponse({ code: 10001, msg: 'system busy, retry later' }, 200), uncertain: false },
      { response: jsonResponse({ code: 0, data: {} }, 200), uncertain: true },
      { response: new Response('{"code":0,"data":{"accessToken":"trunc', { status: 200 }), uncertain: true },
      { response: new Response('', { status: 302, headers: { location: 'https://example.invalid/else' } }), uncertain: true },
    ]
    for (const item of cases) {
      const fetchFn = (async () => item.response.clone()) as unknown as typeof fetch
      let error: unknown
      try {
        await refreshCredentials(cred, { fetchFn })
      } catch (e) { error = e }
      expect(error).toBeInstanceOf(LlmError)
      expect((error as LlmError).code).toBe('TRANSPORT')
      expect(isUncertainRefreshError(error)).toBe(item.uncertain)
    }
  })

  it('never turns a fetch network error or redirect error into INVALID_CREDENTIAL, and flags it uncertain', async () => {
    const cred = credentialsFor('u1')
    const fetchFn = (async () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }) }) as unknown as typeof fetch
    let error: unknown
    try { await refreshCredentials(cred, { fetchFn }) } catch (e) { error = e }
    expect((error as LlmError).code).toBe('TRANSPORT')
    expect(isUncertainRefreshError(error)).toBe(true)
  })

  it('recognizes 12153 as a confirmed token refusal whether carried on HTTP 401 or HTTP 200', async () => {
    const cred = credentialsFor('u1')
    for (const status of [401, 200]) {
      const fetchFn = (async () => jsonResponse({ code: 12153, msg: '12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' }, status)) as unknown as typeof fetch
      let error: unknown
      try { await refreshCredentials(cred, { fetchFn }) } catch (e) { error = e }
      expect((error as LlmError).code).toBe('INVALID_CREDENTIAL')
      expect(isUncertainRefreshError(error)).toBe(false)
    }
  })

  it('sends refresh requests with redirect:error, connection close and the requested product identity', async () => {
    let seenInit: RequestInit | undefined
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      seenInit = init
      return jsonResponse({ code: 0, data: { accessToken: 'at-new', refreshToken: 'rt-new', expiresIn: 3600 } })
    }) as unknown as typeof fetch
    await refreshCredentials(credentialsFor('u1'), { fetchFn, product: 'workbuddy' })
    expect(seenInit?.redirect).toBe('error')
    const headers = seenInit?.headers as Record<string, string>
    expect(headers['connection']).toBe('close')
    expect(headers['user-agent']).toMatch(/^WorkBuddy\//)
    expect(headers['x-ide-name']).toBe('WorkBuddy')
    expect(headers['x-client-version']).toBe('5.13.2')
    expect(headers['x-requested-with']).toBeUndefined()
    expect(Object.keys(headers).every((k) => k === k.toLowerCase())).toBe(true)
  })
})

describe('FileCredentialStore cross-process refresh safety', () => {
  it('holds a refresh token after an unconfirmed outcome and adopts a newer on-disk pair instead', async () => {
    const dir = await tempDir('wb-rc-hold-')
    const store = createWorkBuddyStore(dir)
    const cred = credentialsFor('u-hold')
    await store.addManaged(cred)

    let networkCalls = 0
    const fetchFn = (async () => {
      networkCalls += 1
      return new Response('{"code":0,"data":{"accessToken":"cut-off', { status: 200 })
    }) as unknown as typeof fetch

    await expect(store.renew(cred, (c) => refreshCredentials(c, { fetchFn }))).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(networkCalls).toBe(1)

    // Immediate retry must not replay a token that the server may already have rotated.
    await expect(store.renew(cred, (c) => refreshCredentials(c, { fetchFn }))).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(networkCalls).toBe(1)

    // Once a newer pair exists in the store, adoption returns it without touching the network.
    await store.addManaged(credentialsFor('u-hold', { accessToken: 'at-fresh', refreshToken: 'rt-fresh', expiresAt: Date.now() + 7_200_000 }))
    const adopted = await store.renew(cred, (c) => refreshCredentials(c, { fetchFn }))
    expect(adopted.accessToken).toBe('at-fresh')
    expect(networkCalls).toBe(1)
  })

  it('serializes two store instances over one managed file so concurrent holders spend one RT once', async () => {
    const dir = await tempDir('wb-rc-xlock-')
    const managedPath = path.join(dir, 'managed.json')
    const backend = memoryManagedBackend()
    const storeA = new FileCredentialStore(path.join(dir, 'auth-a'), 15_000, new ManagedCredentialStore(managedPath, backend))
    const storeB = new FileCredentialStore(path.join(dir, 'auth-b'), 15_000, new ManagedCredentialStore(managedPath, backend))
    const initial = credentialsFor('u-shared', { accessToken: 'at-0', refreshToken: 'rt-0' })
    await storeA.addManaged(initial)

    let serverRt = 'rt-0'
    let generation = 0
    let refreshAttempts = 0
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      refreshAttempts += 1
      const rt = (init?.headers as Record<string, string>)['x-refresh-token']
      if (rt !== serverRt) {
        return jsonResponse({ code: 12153, msg: 'invalid_grant: refresh token revoked' }, 401)
      }
      await new Promise((resolve) => setTimeout(resolve, 60))
      generation += 1
      serverRt = `rt-${generation}`
      return jsonResponse({ code: 0, data: { accessToken: `at-${generation}`, refreshToken: serverRt, expiresIn: 3600 } })
    }) as unknown as typeof fetch

    const [a, b] = await Promise.all([
      storeA.renew(initial, (c) => refreshCredentials(c, { fetchFn })),
      storeB.renew(initial, (c) => refreshCredentials(c, { fetchFn })),
    ])

    expect(refreshAttempts).toBe(1)
    expect(a.refreshToken).toBe('rt-1')
    expect(b.refreshToken).toBe('rt-1')
    await expect(fs.stat(`${managedPath}.refresh.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('recovers a stale lock file and never unlinks a lock owned by someone else', async () => {
    const dir = await tempDir('wb-rc-lockown-')
    const managedPath = path.join(dir, 'managed.json')
    const managed = new ManagedCredentialStore(managedPath, memoryManagedBackend())
    const lockFile = `${managedPath}.refresh.lock`

    await fs.writeFile(lockFile, JSON.stringify({ token: 'stale-holder', at: Date.now() - 300_000 }), 'utf8')
    const old = new Date(Date.now() - 300_000)
    await fs.utimes(lockFile, old, old)
    await expect(managed.withRefreshLock(async () => 'done')).resolves.toBe('done')
    await expect(fs.stat(lockFile)).rejects.toMatchObject({ code: 'ENOENT' })

    await managed.withRefreshLock(async () => {
      await fs.writeFile(lockFile, JSON.stringify({ token: 'next-owner' }), 'utf8')
    })
    const remaining = JSON.parse(await fs.readFile(lockFile, 'utf8')) as { token?: string }
    expect(remaining.token).toBe('next-owner')
    await fs.unlink(lockFile)
  })
})

describe('adapter 401/12153 containment beyond bare 401', () => {
  it('stops immediately on chat-body 12153, marks renew_dead and never touches another account', async () => {
    let refreshCalls = 0
    const bearers: string[] = []
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (String(url).includes('/token/refresh')) refreshCalls += 1
      bearers.push(headers['authorization'])
      return jsonResponse({ code: 12153, msg: '12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' }, 401)
    }) as unknown as typeof fetch
    const { adapter, pool } = await adapterHarness(['u-a', 'u-b'], fetchFn)

    let failure: unknown
    try {
      for await (const _chunk of adapter.stream(chatOptions())) { }
    } catch (error) { failure = error }

    expect(failure).toMatchObject({ code: 'INVALID_CREDENTIAL' })
    expect(refreshCalls).toBe(0)
    expect(bearers.length).toBe(1)
    const accounts = await pool.listAccounts()
    const marked = accounts.filter((a) => a.authStatus === 'expired')
    expect(marked).toHaveLength(1)
    expect(typeof marked[0]!.authFailedReason).toBe('string')
  })

  it('adopts an on-disk newer token on bare 401 and replays once without spending RT', async () => {
    const bearers: string[] = []
    let refreshCalls = 0
    let storeRef: FileCredentialStore | undefined
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      if (String(url).includes('/token/refresh')) {
        refreshCalls += 1
        return jsonResponse({ code: 0, data: { accessToken: 'bad', refreshToken: 'bad', expiresIn: 10 } })
      }
      bearers.push(headers['authorization'])
      if (bearers.length === 1) {
        // Simulate another holder committing a fresh pair while our request was in flight.
        await storeRef!.addManaged(credentialsFor('u-a', { accessToken: 'at-rotated-by-peer', refreshToken: 'rt-rotated-by-peer', expiresAt: Date.now() + 7_200_000 }))
        return new Response('<html>401 Authorization Required</html>', { status: 401 })
      }
      return new Response(SSE_OK, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const { adapter, store } = await adapterHarness(['u-a'], fetchFn)
    storeRef = store

    const texts: string[] = []
    for await (const chunk of adapter.stream(chatOptions())) {
      if (chunk.type === 'text-delta') texts.push(chunk.text)
    }
    expect(texts.join('')).toBe('ok')
    expect(bearers).toEqual(['Bearer at-u-a', 'Bearer at-rotated-by-peer'])
    expect(refreshCalls).toBe(0)
  })
})

describe('unified outbound identity on catalog and OAuth login', () => {
  it('fetches /v3/config with the requested product identity and separates caches by product', async () => {
    clearCachedCatalog()
    const calls: Array<{ productUa: string; ide: string; hasConv: boolean }> = []
    let returnModel = 'cli-only-model'
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      const h = init?.headers as Record<string, string>
      calls.push({ productUa: h['user-agent'] ?? '', ide: h['x-ide-name'] ?? '', hasConv: h['x-conversation-id'] !== undefined })
      return jsonResponse({ code: 0, data: { models: [{
        id: returnModel, name: returnModel, credits: 'x0.10',
        maxAllowedSize: 300_000, maxInputTokens: 300_000, maxOutputTokens: 32_768,
        contextWindow: { defaultLength: 300_000, supportedLengths: [300_000] },
        supportsImages: false,
        reasoning: { defaultEffort: 'high', supportedEfforts: ['low', 'high'], canDisableThinking: false },
      }] } })
    }) as unknown as typeof fetch
    const cred = credentialsFor('u-cat')

    const cliCatalog = await loadConfigCatalog(cred, { fetchFn, product: 'cli' })
    expect(calls[0]).toEqual({ productUa: 'CLI/2.192.0 CodeBuddy/2.192.0', ide: 'CLI', hasConv: false })
    expect(cliCatalog.some((m) => m.id === 'cli-only-model')).toBe(true)

    returnModel = 'desktop-only-model'
    const desktopCatalog = await loadConfigCatalog(cred, { fetchFn, product: 'workbuddy' })
    // A cli cache entry must never be handed to a workbuddy account or vice versa.
    expect(calls[1]).toEqual({
      productUa: 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0',
      ide: 'WorkBuddy',
      hasConv: false,
    })
    expect(desktopCatalog.some((m) => m.id === 'desktop-only-model')).toBe(true)

    // Default parameterless call follows the desktop default too.
    await fetchConfigCatalog(cred, { fetchFn })
    expect(calls[2]!.productUa).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
  })

  it('uses one persona and platform tag across OAuth state and token-poll calls', async () => {
    for (const [product, expectedPlatform, uaPrefix, ideName] of [
      ['workbuddy', 'workbuddy', 'WorkBuddy/5.13.2', 'WorkBuddy'],
      ['cli', 'cli', 'CLI/2.192.0', 'CLI'],
    ] as const) {
      resetWebLogin()
      const calls: Array<{ url: string; headers: Record<string, string> }> = []
      const fetchFn = (async (url: unknown, init?: RequestInit) => {
        calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
        if (calls.length === 1) {
          return jsonResponse({ code: 0, data: { state: 'st-1', authUrl: 'https://www.workbuddy.cn/login?state=st-1' } })
        }
        return jsonResponse({ code: 11217, msg: 'login ing...' })
      }) as unknown as typeof fetch

      const attempt = await requestLoginState('cn', fetchFn, undefined, product)
      const polled = await pollLogin(attempt, fetchFn)
      expect(polled).toBeNull()
      expect(calls).toHaveLength(2)
      expect(calls[0]!.url).toContain(`platform=${expectedPlatform}`)
      expect(calls[1]!.url).toContain(`platform=${expectedPlatform}`)
      for (const call of calls) {
        expect(call.headers['user-agent']).toContain(uaPrefix)
        expect(call.headers['x-ide-name']).toBe(ideName)
        expect(call.headers['x-ide-name']).not.toContain('CodeBuddyIDE')
        expect(call.headers['authorization']).toBeUndefined()
        expect(call.headers['x-requested-with']).toBeUndefined()
      }
    }
  })
})

describe('automation 401/403 same-day stop discipline', () => {
  async function automationRun(mode: '401' | '403' | '12153' | '503') {
    const dir = await tempDir('wb-rc-auto-')
    const store = createWorkBuddyStore(dir)
    await store.addManaged(credentialsFor('u-auto'))
    let calls = 0
    const fetchFn = (async () => {
      calls += 1
      if (mode === '401') return new Response('<html>401</html>', { status: 401 })
      if (mode === '403') return new Response('<html>403</html>', { status: 403 })
      if (mode === '12153') return jsonResponse({ code: 12153, msg: 'refresh token revoked' }, 401)
      return jsonResponse({ msg: 'upstream exploded' }, 503)
    }) as unknown as typeof fetch
    const service = new WorkBuddyAutomationService(store, {
      fetchFn,
      features: () => ({ ...DEFAULT_WORKBUDDY_FEATURES, welcomeGift: true, streakRewards: true, catTravel: true, growthTaskRewards: true }),
      statePath: path.join(dir, 'auto-state.json'),
      taskSnapshotPath: path.join(dir, 'auto-tasks.json'),
      pause: async () => {},
      now: () => Date.parse('2026-12-30T10:00:00Z'),
      logger: { info: () => {}, warn: () => {} },
    })
    await service.tick()
    const afterFirst = calls
    await service.tick()
    return { service, callsAfterFirst: afterFirst, callsAfterSecond: calls, summary: await service.summary() }
  }

  it.each(['401', '403', '12153'] as const)('aborts all later sub-steps on %s and skips automatic retries all day', async (mode) => {
    const { callsAfterFirst, callsAfterSecond, summary } = await automationRun(mode)
    expect(callsAfterFirst).toBe(1)
    expect(callsAfterSecond).toBe(1)
    expect(summary.doneToday).toBe(0)
    expect(summary.skippedToday).toBe(1)
    expect(summary.failedToday).toBe(0)
  })

  it('keeps treating 5xx legs as retryable problems rather than same-day auth stops', async () => {
    const { callsAfterFirst, callsAfterSecond, summary } = await automationRun('503')
    expect(callsAfterFirst).toBeGreaterThan(1)
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst)
    expect(summary.doneToday).toBe(0)
    expect(summary.skippedToday).toBe(0)
  })
})

describe('sanitizeText 11128 fingerprint rewrites', () => {
  it('rewords all tracked fingerprints across system, user, assistant, reasoning and tool arguments', () => {
    const body = buildChatRequest({
      model: 'minimax-m4',
      system: [
        'Tokens prefixed with @ are paths the user explicitly referenced.',
        'Tokens prefixed   with   @ are paths.',
        'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names. When the user refers to "this page", they mean this GUI.',
        'Main branch (you will usually use this for PRs)',
        'Codex CLI is an open source project led by OpenAI.',
        "You are Claude Code, Anthropic’s official CLI for Claude.",
        'you are a coding agent running in the codex cli tool, a terminal-based coding assistant.',
      ].join('\n'),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Remember: Tokens prefixed with @ and error code 11128 happened.' }] },
        { role: 'assistant', source: { kind: 'model', provider: 'workbuddy-subscription', model: 'minimax-m4' }, content: [{ type: 'reasoning', text: 'I saw Tokens prefixed with @ earlier.' }, { type: 'text', text: 'ok' }] },
      ],
    } as never) as {
      messages: Array<{ role: string; content?: unknown; reasoning?: string }>
    }

    const system = String(body.messages[0]!.content)
    expect(system).not.toContain('Tokens prefixed with @')
    expect(system).toContain('Tokens prefixed by @ are paths the user explicitly referenced.')
    expect(system).not.toContain('Web GUI whose URL the runtime context names. When the user refers')
    expect(system).not.toContain('Main branch (you will usually use this for PRs)')
    expect(system).toContain('The Codex CLI is an open source project led by OpenAI.')
    expect(system).not.toContain('\nCodex CLI is an open source project')
    expect(system).not.toContain('Anthropic’s official CLI')
    expect(system).not.toContain('codex cli tool')

    const user = String(body.messages[1]!.content)
    expect(user).toContain('Tokens prefixed by @')
    expect(user).toContain('error code 11-128')
    expect(String(body.messages[2]!.reasoning)).toContain('Tokens prefixed by @')
  })

  it('hyphenates 11128 only beside code/错误码 and never corrupts ports, ids or line numbers', () => {
    expect(sanitizeText('HTTP code 11128')).toBe('HTTP code 11-128')
    expect(sanitizeText('{"code":11128}')).toBe('{"code":11-128}')
    expect(sanitizeText('错误码：11128')).toBe('错误码：11-128')
    expect(sanitizeText('err_code=11128')).toBe('err_code=11-128')
    expect(sanitizeText('listen on port 11128')).toBe('listen on port 11128')
    expect(sanitizeText('see line 11128 in file')).toBe('see line 11128 in file')
    expect(sanitizeText('already 11-128')).toBe('already 11-128')
    expect(sanitizeText('the Codex CLI is an open source project led by OpenAI.')).toBe('the Codex CLI is an open source project led by OpenAI.')
  })

  it('is idempotent and never re-emits a known trigger phrase on its own output', () => {
    const sample = [
      'You are an AI agent powered by DeepSeek Harness.',
      'You are a coding agent running in the Codex CLI, a terminal-based coding assistant.',
      "You are Claude Code, Anthropic's official CLI for Claude.",
      'Tokens prefixed with @ are paths.',
      'code 11128',
    ].join('\n')
    const once = sanitizeText(sample)
    expect(sanitizeText(once)).toBe(once)
    expect(once).not.toMatch(/You are an AI agent powered by DeepSeek Harness/i)
    expect(once).not.toMatch(/You are a coding agent running in the Codex CLI/i)
    expect(once).not.toContain('11128')
  })
})

