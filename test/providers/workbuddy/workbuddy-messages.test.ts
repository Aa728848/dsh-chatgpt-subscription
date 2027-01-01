import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { toToolCallId as ToolCallId } from '../../../src/host/common/brand-compat.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { WorkBuddyAdapter, isAccountRestriction, type WorkBuddyAccountPool } from '../../../src/host/providers/workbuddy/adapter.ts'
import { refusesPromptCacheKey } from '../../../src/host/providers/workbuddy/cache-key.ts'
import { FileCredentialStore, FileModelSettingsStore, type WorkBuddyCredentials } from '../../../src/host/providers/workbuddy/token-store.ts'
import { backendForDomain, isIntlDomain } from '../../../src/host/providers/workbuddy/types.ts'
import { resolveWorkBuddyModel, type WorkBuddyModelEntry } from '../../../src/host/providers/workbuddy/model-catalog.ts'
import { buildWorkBuddyResponsesRequest } from '../../../src/host/providers/workbuddy/mapper-responses.ts'
import { buildWorkBuddyGenerateContentRequest } from '../../../src/host/providers/workbuddy/mapper-gemini.ts'
import { createWorkBuddyStore } from '../../support/workbuddy-fixtures.ts'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * A catalog with one Claude model only the China deployment serves, and one chat
 * model both deployments serve.
 *
 * The Claude entry deliberately declares a ladder WITHOUT `max`: the Messages
 * surface takes the level verbatim in `output_config.effort`, so a level the
 * chat ladder would discard is exactly what this file has to prove is kept.
 */
const CATALOG: WorkBuddyModelEntry[] = [
  {
    id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextWindow: 200_000, maxContextWindow: 200_000,
    maxTokens: 32_000, regions: ['cn'], supportsImage: true,
    reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'high',
    canDisableThinking: true, description: '',
  },
  {
    id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxContextWindow: 1_000_000, maxTokens: 48_000,
    regions: ['cn', 'intl'], supportsImage: true, reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: 'high', canDisableThinking: true, description: '',
  },
  {
    id: 'gpt-6-astra', name: 'GPT-6-Astra', contextWindow: 400_000, maxContextWindow: 1_000_000, maxTokens: 128_000,
    regions: ['intl'], supportsImage: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'high', canDisableThinking: true, description: '',
  },
  {
    id: 'gemini-3.8-flash', name: 'Gemini-3.8-Flash', contextWindow: 300_000, maxContextWindow: 300_000, maxTokens: 65_536,
    regions: ['intl'], supportsImage: true, reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'medium', canDisableThinking: false, description: '',
  },
]

const temporaryDirs: string[] = []

interface DesktopFileOptions {
  uid?: string
  domain?: string
  accessToken?: string
}

async function makeStore(options: DesktopFileOptions = {}): Promise<{ store: FileCredentialStore; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-messages-'))
  temporaryDirs.push(dir)
  await writeDesktopFile(dir, options)
  return { store: createWorkBuddyStore(dir), dir }
}

async function writeDesktopFile(dir: string, options: DesktopFileOptions = {}): Promise<void> {
  await fs.writeFile(path.join(dir, 'workbuddy-desktop.info'), JSON.stringify({
    account: { uid: options.uid ?? 'uid-1', nickname: 'tester', uin: '100000000001', type: 'personal' },
    auth: {
      accessToken: options.accessToken ?? 'token-abc',
      refreshToken: 'refresh-abc',
      expiresAt: Date.now() + 3_600_000,
      domain: options.domain ?? 'copilot.tencent.com',
    },
  }), 'utf8')
}

function makeAdapter(
  store: FileCredentialStore,
  fetchFn: typeof fetch,
  accountPool?: WorkBuddyAccountPool,
  modelSettings = new FileModelSettingsStore(path.join(os.tmpdir(), `wb-models-${Date.now()}-${Math.random()}.json`)),
): WorkBuddyAdapter {
  return new WorkBuddyAdapter(
    store,
    modelSettings,
    undefined,
    { fetchFn, loadCatalog: async () => CATALOG, ...(accountPool === undefined ? {} : { accountPool }) },
  )
}

function requestBody(init: { body?: BodyInit | null } | undefined): any {
  const body = init?.body
  if (typeof body === 'string') return JSON.parse(body)
  if (body instanceof Uint8Array) return JSON.parse(gunzipSync(body).toString('utf8'))
  throw new Error('unexpected request body shape: ' + Object.prototype.toString.call(body))
}

function headersOf(init: { headers?: HeadersInit } | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>
}

function sseResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function chatOk(): Response {
  return sseResponse('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

function event(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** One complete Messages stream: thinking, text, a tool call, then usage. */
function messagesStream(): string {
  return [
    event('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        usage: { input_tokens: 120, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 1 },
      },
    }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'pondering' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 1 }),
    event('content_block_start', {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} },
    }),
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' },
    }),
    event('content_block_stop', { type: 'content_block_stop', index: 2 }),
    event('ping', { type: 'ping' }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: 'workbuddy-subscription',
    model: 'claude-sonnet-4-5',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
    ...overrides,
  } as GenerateOptions
}

async function drain(adapter: WorkBuddyAdapter, input: GenerateOptions): Promise<any[]> {
  const chunks: any[] = []
  for await (const chunk of adapter.stream(input)) chunks.push(chunk)
  return chunks
}

/** A pool whose accounts are served in order, with every decision recorded. */
function makePool(accounts: Array<{ id: string; credentials: WorkBuddyCredentials }>) {
  const calls = {
    restriction: [] as Array<{ id: string; restriction: any }>,
    cooldown: [] as Array<{ id: string; ms: number }>,
    modelCooldown: [] as Array<{ id: string; model: string; until: number }>,
    renew: [] as string[],
  }
  const pool = {
    listAccounts: async () => accounts.map((account) => ({ id: account.id })),
    getEffectiveCredential: async (tried: ReadonlySet<string>) => {
      const next = accounts.find((account) => !tried.has(account.id))
      if (next === undefined) throw new LlmError('no account left', 'MISSING_CREDENTIAL')
      return { account: { id: next.id }, credentials: next.credentials }
    },
    renewCredential: async (id: string, _fetchFn: typeof fetch, current: WorkBuddyCredentials) => {
      calls.renew.push(id)
      return { ...current, accessToken: 'refreshed-token' }
    },
    hasAnotherAvailableAccount: async (tried: ReadonlySet<string>) => accounts.some((account) => !tried.has(account.id)),
    hasAnotherAvailableAccountFor: async (tried: ReadonlySet<string>) => accounts.some((account) => !tried.has(account.id)),
    markCooldown: async (id: string, ms: number) => { calls.cooldown.push({ id, ms }) },
    markModelCooldown: (id: string, model: string, until: number) => { calls.modelCooldown.push({ id, model, until }) },
    markAccountRestriction: async (id: string, restriction: any) => { calls.restriction.push({ id, restriction }) },
  }
  return { pool, calls }
}

async function credentialsFor(store: FileCredentialStore, uid: string, domain = 'copilot.tencent.com'): Promise<WorkBuddyCredentials> {
  const base = await store.read({ accountId: null, hiddenAccountIds: [] })
  if (base === null) throw new Error('no credential in the test store')
  return {
    ...base,
    uid,
    domain,
    region: isIntlDomain(domain) ? 'intl' : 'cn',
    backend: backendForDomain(domain),
    accessToken: `token-${uid}`,
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of temporaryDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('domestic Claude models go to /v1/messages', () => {
  it('posts an Anthropic request and keeps the level verbatim in output_config', async () => {
    const { store } = await makeStore()
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const fetchFn: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), headers: headersOf(init), body: requestBody(init) })
      return sseResponse(messagesStream())
    }
    const adapter = makeAdapter(store, fetchFn)
    // 'max' is NOT in this model's declared ladder: the chat endpoint would drop
    // it, and the Messages surface must still carry it.
    await drain(adapter, options({ reasoningEffort: 'max' as any, maxTokens: 4096 }))

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://copilot.tencent.com/v1/messages')
    expect(calls[0]!.headers['anthropic-version']).toBe('2023-06-01')
    // No static API key: the account's bearer is the only credential.
    expect(calls[0]!.headers['x-api-key']).toBeUndefined()
    expect(calls[0]!.headers.authorization).toBe('Bearer token-abc')

    const body = calls[0]!.body
    expect(body.model).toBe('claude-sonnet-4-5')
    expect(body.stream).toBe(true)
    expect(body.max_tokens).toBe(4096)
    expect(body.thinking).toEqual({ type: 'adaptive' })
    expect(body.output_config).toEqual({ effort: 'max' })
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])
  })

  it('uses the Messages endpoint for Claude on the international account too', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const urls: string[] = []
    const fetchFn: typeof fetch = async (url) => {
      urls.push(String(url))
      return sseResponse(messagesStream())
    }
    const adapter = makeAdapter(store, fetchFn)
    await drain(adapter, options())
    expect(urls).toEqual(['https://www.workbuddy.ai/v1/messages'])
  })

  it('maps thinking, text, tool calls and usage off the Messages stream', async () => {
    const { store } = await makeStore()
    const adapter = makeAdapter(store, async () => sseResponse(messagesStream()))
    const chunks = await drain(adapter, options())

    const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
    expect(reasoning).toBe('pondering')
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    expect(text).toBe('hi')

    const toolBlock = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    expect(toolBlock.block).toMatchObject({ type: 'tool-call', name: 'read_file', arguments: '{"path":"a.ts"}' })

    const usage = chunks.find((chunk) => chunk.type === 'usage')
    // The counts are disjoint: the cached 20 is reported apart, not inside input.
    expect(usage.usage).toMatchObject({ inputTokens: 100, outputTokens: 42, cacheReadTokens: 20 })

    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish.reason).toEqual({ kind: 'tool-calls' })
  })

  it('treats a stream without message_stop as truncated', async () => {
    const { store } = await makeStore()
    const truncated = [
      event('message_start', { type: 'message_start', message: { usage: { input_tokens: 5 } } }),
      event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } }),
    ].join('')
    const adapter = makeAdapter(store, async () => sseResponse(truncated))
    await expect(drain(adapter, options())).rejects.toThrow(/message_stop/)
  })
})

describe('Messages history projection', () => {
  it('replays a tool batch as tool_use / tool_result blocks', async () => {
    const { store } = await makeStore()
    const bodies: any[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      bodies.push(requestBody(init))
      return sseResponse(messagesStream())
    })
    await drain(adapter, options({
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'read a.ts' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'read_file', arguments: '{"path":"a.ts"}' }],
          source: { provider: 'workbuddy-subscription', model: 'claude-sonnet-4-5' },
        }),
        createToolResultMessage({ callId: ToolCallId('call_1'), content: [{ type: 'text', text: 'contents' }], isError: false }),
      ],
    }))

    const messages = bodies[0].messages
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } }],
    })
    expect(messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'contents' }],
    })
  })

  it('drops an unsigned thinking block and replays a signed one as it came', async () => {
    const { store } = await makeStore()
    const bodies: any[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      bodies.push(requestBody(init))
      return sseResponse(messagesStream())
    })
    await drain(adapter, options({
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [
            { type: 'reasoning', text: 'unsigned thinking' },
            { type: 'reasoning', text: 'signed thinking', signature: 'sig-9' } as any,
            { type: 'text', text: 'answer' },
          ],
          source: { provider: 'workbuddy-subscription', model: 'claude-sonnet-4-5' },
        }),
      ],
    }))

    const assistant = bodies[0].messages[1]
    // The unverifiable block is gone (it would answer 11159); the signed one is
    // replayed with its signature, exactly as Anthropic asks.
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: 'signed thinking', signature: 'sig-9' },
      { type: 'text', text: 'answer' },
    ])
  })
})

describe('request identity on the wire', () => {
  it('gzips a chat body and decompresses to the same JSON', async () => {
    const { store } = await makeStore()
    let raw: Uint8Array | undefined
    let encoding: string | undefined
    const adapter = makeAdapter(store, async (_url, init) => {
      raw = init?.body as Uint8Array
      encoding = headersOf(init)['content-encoding']
      return chatOk()
    })
    await drain(adapter, options({ model: 'glm-5.3' }))
    expect(encoding).toBe('gzip')
    // A real deflate stream, not a label: the bytes decompress to the JSON.
    const decoded = JSON.parse(gunzipSync(raw!).toString('utf8'))
    expect(decoded.model).toBe('glm-5.3')
    expect(decoded.cache_retention).toBe('long')
  })

  it('keeps one request id across the tool steps of a turn and changes it on the next turn', async () => {
    const { store } = await makeStore()
    const ids: string[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      ids.push(headersOf(init)['x-conversation-request-id']!)
      return chatOk()
    })
    const first = { role: 'user', content: [{ type: 'text', text: 'one' }] } as any
    const toolCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }] } as any
    const toolResult = {
      role: 'user',
      source: { kind: 'tool' },
      content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'r' }] }],
    } as any

    await drain(adapter, options({ model: 'glm-5.3', sessionId: 'session-1', messages: [first] } as any))
    await drain(adapter, options({ model: 'glm-5.3', sessionId: 'session-1', messages: [first, toolCall, toolResult] } as any))
    await drain(adapter, options({
      model: 'glm-5.3',
      sessionId: 'session-1',
      messages: [first, toolCall, toolResult, { role: 'user', content: [{ type: 'text', text: 'two' }] }],
    } as any))

    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[0])
  })

  it('never lets two accounts share a conversation id', async () => {
    const { store } = await makeStore()
    const seen: Array<Record<string, string>> = []
    const adapter = makeAdapter(store, async (_url, init) => {
      seen.push(headersOf(init))
      return chatOk()
    })
    await drain(adapter, options({ model: 'glm-5.3', sessionId: 'session-1' } as any))

    const other = await credentialsFor(store, 'uid-2')
    const poolAdapter = makeAdapter(store, async (_url, init) => {
      seen.push(headersOf(init))
      return chatOk()
    }, makePool([{ id: 'acct-2', credentials: other }]).pool)
    await drain(poolAdapter, options({ model: 'glm-5.3', sessionId: 'session-1' } as any))

    expect(seen).toHaveLength(2)
    expect(seen[0]!['x-conversation-id']).not.toBe(seen[1]!['x-conversation-id'])
    expect(seen[0]!['x-conversation-request-id']).not.toBe(seen[1]!['x-conversation-request-id'])
  })
})

describe('account-scoped refusals', () => {
  it('freezes the account on 11140 and stops the request instead of replaying it elsewhere', async () => {
    const { store } = await makeStore()
    const accounts = [
      { id: 'acct-1', credentials: await credentialsFor(store, 'uid-1') },
      { id: 'acct-2', credentials: await credentialsFor(store, 'uid-2') },
    ]
    const { pool, calls } = makePool(accounts)
    const seen: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      seen.push(headersOf(init).authorization!)
      if (seen.length === 1) {
        return new Response(JSON.stringify({ code: 11140, msg: 'account has been restricted' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return chatOk()
    }
    const adapter = makeAdapter(store, fetchFn, pool)
    await expect(drain(adapter, options({ model: 'glm-5.3' }))).rejects.toMatchObject({ code: 'ACCOUNT_RESTRICTED' })

    // The pool's frozen restriction seam is what records it: an account verdict,
    // not a model park and not a usage window.
    expect(calls.restriction).toHaveLength(1)
    expect(calls.restriction[0]!.id).toBe('acct-1')
    expect(calls.restriction[0]!.restriction.code).toBe(11140)
    // Replaying a risk-flagged request on the next account spreads the flag.
    expect(seen).toHaveLength(1)
  })

  it('does not bar an account on a bare 11140 without the restriction wording', async () => {
    const { store } = await makeStore()
    const accounts = [{ id: 'acct-1', credentials: await credentialsFor(store, 'uid-1') }]
    const { pool, calls } = makePool(accounts)
    const adapter = makeAdapter(store, async () => new Response(JSON.stringify({ code: 11140, msg: 'bad request' }), { status: 400 }), pool)
    await expect(drain(adapter, options({ model: 'glm-5.3' }))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(calls.restriction).toHaveLength(0)
  })

  it('waits for restriction persistence before failing the request', async () => {
    const { store } = await makeStore()
    const accounts = [
      { id: 'acct-1', credentials: await credentialsFor(store, 'uid-1') },
      { id: 'acct-2', credentials: await credentialsFor(store, 'uid-2') },
    ]
    const { pool, calls } = makePool(accounts)
    let release!: () => void
    const persisted = new Promise<void>((resolve) => { release = resolve })
    pool.markAccountRestriction = async (id, restriction) => {
      calls.restriction.push({ id, restriction })
      await persisted
    }
    const seen: string[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      seen.push(headersOf(init).authorization!)
      return seen.length === 1
        ? new Response(JSON.stringify({ code: 11140, msg: 'restricted' }), { status: 400 })
        : chatOk()
    }, pool)

    let settled = false
    const pending = drain(adapter, options({ model: 'glm-5.3' })).then(
      () => { settled = true },
      (error: unknown) => { settled = true; throw error },
    )
    try {
      await vi.waitFor(() => expect(calls.restriction).toHaveLength(1))
      // The write is still pending: the request must not settle before it lands.
      expect(settled).toBe(false)
    } finally {
      release()
    }
    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_RESTRICTED' })
    expect(seen).toHaveLength(1)
  })

  it('presents a whole-pool pause as it is, without rotating or retrying', async () => {
    const { store } = await makeStore()
    const paused = Object.assign(new Error('the whole pool is paused'), { name: 'WorkBuddyPoolPausedError' })
    const pool = {
      listAccounts: async () => [],
      getEffectiveCredential: async () => { throw paused },
      renewCredential: async () => { throw new Error('not used') },
      hasAnotherAvailableAccount: async () => false,
      hasAnotherAvailableAccountFor: async () => false,
      markCooldown: async () => undefined,
      markModelCooldown: () => undefined,
      markAccountRestriction: async () => undefined,
    }
    let fetched = 0
    const adapter = makeAdapter(store, async () => { fetched += 1; return chatOk() }, pool)
    await expect(drain(adapter, options({ model: 'glm-5.3' }))).rejects.toBe(paused)
    // Nothing was sent: the pool's verdict is the answer.
    expect(fetched).toBe(0)
  })
})

describe('401 is renewed once and replayed once', () => {
  it('adopts a token another process wrote instead of refreshing over it', async () => {
    const { store, dir } = await makeStore()
    const auth: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      auth.push(headersOf(init).authorization!)
      if (auth.length === 1) {
        // The desktop app (or a sibling plugin) signed in while this request was
        // in flight: its token is already on disk and is the newest one.
        await writeDesktopFile(dir, { accessToken: 'token-from-desktop-app' })
        return new Response('{"code":401,"msg":"unauthorized"}', { status: 401 })
      }
      return chatOk()
    }
    const accounts = [{ id: 'cn:uid-1', credentials: await credentialsFor(store, 'uid-1') }]
    const { pool, calls } = makePool(accounts)
    const adapter = makeAdapter(store, fetchFn, pool)
    await drain(adapter, options({ model: 'glm-5.3' }))

    expect(auth).toHaveLength(2)
    expect(auth[1]).toBe('Bearer token-from-desktop-app')
    // No refresh was spent: refreshing would rotate the token out from under the
    // process that just signed in.
    expect(calls.renew).toEqual([])
  })

  it('renews once and replays the same body', async () => {
    const { store } = await makeStore()
    const auth: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      auth.push(headersOf(init).authorization!)
      return auth.length === 1 ? new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer realm="copilot", error="invalid_token"' } }) : chatOk()
    }
    const accounts = [{
      id: 'cn:uid-1',
      // The stored credential has not changed, so the retry must spend the
      // pool's refresh path rather than adopting a different on-disk token.
      credentials: { ...(await credentialsFor(store, 'uid-1')), accessToken: 'token-abc' },
    }]
    const { pool, calls } = makePool(accounts)
    const adapter = makeAdapter(store, fetchFn, pool)
    await drain(adapter, options({ model: 'glm-5.3' }))

    expect(calls.renew).toEqual(['cn:uid-1'])
    expect(auth).toHaveLength(2)
    expect(auth[1]).toBe('Bearer refreshed-token')
  })

  it('renews and replays once on the single-credential path too', async () => {
    const { store } = await makeStore()
    const desktop = (await store.read())!
    await store.addManaged({ ...desktop, source: 'managed', sourceFile: '', sourceMtimeMs: 0 })
    const auth: string[] = []
    let refreshes = 0
    const adapter = makeAdapter(store, async (url, init) => {
      if (String(url).endsWith('/v2/plugin/auth/token/refresh')) {
        refreshes += 1
        return new Response(JSON.stringify({
          code: 0,
          data: { accessToken: 'renewed-single', refreshToken: 'refresh-single', expiresAt: Date.now() + 3_600_000 },
        }), { status: 200 })
      }
      auth.push(headersOf(init).authorization!)
      return auth.length === 1 ? new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer realm="copilot", error="invalid_token"' } }) : chatOk()
    })

    await drain(adapter, options({ model: 'glm-5.3' }))
    expect(refreshes).toBe(1)
    expect(auth).toEqual(['Bearer token-abc', 'Bearer renewed-single'])
    expect((await store.read({ force: true }))?.accessToken).toBe('renewed-single')
  })

  it('does not write an account dead when even the renewed token is refused', async () => {
    const { store } = await makeStore()
    const accounts = [{ id: 'cn:uid-1', credentials: { ...(await credentialsFor(store, 'uid-1')), accessToken: 'token-abc' } }]
    const { pool, calls } = makePool(accounts)
    const fetchFn: typeof fetch = async () => new Response('{"code":401}', { status: 401 })
    const adapter = makeAdapter(store, fetchFn, pool)

    // Renewal buys one replay; when the replay is refused again, the account is
    // only briefly cooled, never marked auth-dead, and never costs another refresh.
    await expect(drain(adapter, options({ model: 'glm-5.3' })))
      .rejects.toThrow(/NOT marked invalid/)
    expect(calls.renew).toEqual(['cn:uid-1'])
    expect(calls.cooldown).toEqual([{ id: 'cn:uid-1', ms: 60_000 }])
    expect(calls.restriction).toEqual([])
  })

  it('never spends a refresh token or touches another account on a bare 401', async () => {
    const { store } = await makeStore()
    const accounts = [
      { id: 'cn:uid-1', credentials: { ...(await credentialsFor(store, 'uid-1')), accessToken: 'token-abc' } },
      { id: 'cn:uid-2', credentials: await credentialsFor(store, 'uid-2') },
    ]
    const { pool, calls } = makePool(accounts)
    const bearers: string[] = []
    const fetchFn: typeof fetch = async (_url, init) => {
      bearers.push(headersOf(init).authorization!)
      return new Response('<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>', { status: 401 })
    }
    const adapter = makeAdapter(store, fetchFn, pool)

    await expect(drain(adapter, options({ model: 'glm-5.3' }))).rejects.toThrow(/no refresh token was spent/)
    expect(bearers).toEqual(['Bearer token-abc'])
    expect(calls.renew).toEqual([])
    expect(calls.cooldown).toEqual([{ id: 'cn:uid-1', ms: 60_000 }])
    expect(calls.restriction).toEqual([])
  })
})

describe('gateway refusal routing', () => {
  async function twoAccounts() {
    const { store } = await makeStore()
    const accounts = [
      { id: 'acct-1', credentials: await credentialsFor(store, 'uid-1') },
      { id: 'acct-2', credentials: await credentialsFor(store, 'uid-2') },
    ]
    return { store, ...makePool(accounts) }
  }

  it('treats a full queue as the channel: no park, no rotation, the named wait', async () => {
    const { store, pool, calls } = await twoAccounts()
    let fetched = 0
    const adapter = makeAdapter(store, async () => {
      fetched += 1
      return new Response(JSON.stringify({ code: 6020, msg: 'queue.waiting.title', data: { queue_position: 3, retry_after: 30 } }), { status: 429 })
    }, pool)
    const error = await drain(adapter, options({ model: 'glm-5.3' })).catch((caught: unknown) => caught) as LlmError
    expect(error.code).toBe('RATE_LIMIT')
    expect(error.failure.providerRetryAfterMs).toBe(30_000)
    expect(fetched).toBe(1)
    expect(calls.cooldown).toEqual([])
    expect(calls.modelCooldown).toEqual([])
  })

  it.each([
    ['429 with business code 14018', 429, { code: 14018, msg: 'insufficient credits' }],
    ['402', 402, { msg: 'payment required' }],
  ])('rests the whole account until the next credit grant on %s and rotates', async (_label, status, body) => {
    const { store, pool, calls } = await twoAccounts()
    const seen: string[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      seen.push(headersOf(init).authorization!)
      return seen.length === 1 ? new Response(JSON.stringify(body), { status }) : chatOk()
    }, pool)
    await drain(adapter, options({ model: 'glm-5.3' }))
    expect(calls.cooldown).toHaveLength(1)
    expect(calls.cooldown[0]!.id).toBe('acct-1')
    expect(calls.cooldown[0]!.ms).toBeGreaterThan(0)
    expect(calls.cooldown[0]!.ms).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
    expect(calls.modelCooldown).toEqual([])
    expect(seen[1]).toBe('Bearer token-uid-2')
  })

  it('parks only the model on 11158 and serves it from another account', async () => {
    const { store, pool, calls } = await twoAccounts()
    const seen: string[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      seen.push(headersOf(init).authorization!)
      return seen.length === 1
        ? new Response(JSON.stringify({ code: 11158, msg: 'model not allowed for user type' }), { status: 400 })
        : chatOk()
    }, pool)
    await drain(adapter, options({ model: 'glm-5.3' }))
    expect(calls.modelCooldown).toEqual([{ id: 'acct-1', model: 'glm-5.3', until: 24 * 60 * 60 * 1000 }])
    expect(calls.cooldown).toEqual([])
    expect(seen[1]).toBe('Bearer token-uid-2')
  })

  it.each([11103, 11101, 11102])('reports %i as a request problem without rotating', async (code) => {
    const { store, pool, calls } = await twoAccounts()
    let fetched = 0
    const adapter = makeAdapter(store, async () => {
      fetched += 1
      return new Response(JSON.stringify({ code, msg: 'refused' }), { status: 400 })
    }, pool)
    await expect(drain(adapter, options({ model: 'glm-5.3' }))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(fetched).toBe(1)
    expect(calls.cooldown).toEqual([])
    expect(calls.modelCooldown).toEqual([])
  })
})

describe('prompt cache key', () => {
  it('sends a per-account, per-session key shaped like a UUID that never carries the uid', async () => {
    const { store } = await makeStore()
    const bodies: any[] = []
    const accounts = [
      { id: 'acct-1', credentials: await credentialsFor(store, 'uid-1') },
      { id: 'acct-2', credentials: await credentialsFor(store, 'uid-2') },
    ]
    const capture: typeof fetch = async (_url, init) => { bodies.push(requestBody(init)); return chatOk() }
    await drain(makeAdapter(store, capture, makePool([accounts[0]!]).pool), options({ model: 'glm-5.3', sessionId: 's-1' } as any))
    await drain(makeAdapter(store, capture, makePool([accounts[0]!]).pool), options({ model: 'glm-5.3', sessionId: 's-1' } as any))
    await drain(makeAdapter(store, capture, makePool([accounts[1]!]).pool), options({ model: 'glm-5.3', sessionId: 's-1' } as any))
    const keys = bodies.map((body) => body.prompt_cache_key as string)
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
    expect(keys.join(' ')).not.toContain('uid-1')
  })

  it('drops the key once, and for good, when the gateway refuses it by name', async () => {
    const { store } = await makeStore()
    const bodies: any[] = []
    const adapter = makeAdapter(store, async (_url, init) => {
      bodies.push(requestBody(init))
      return bodies.length === 1
        ? new Response(JSON.stringify({ error: { message: 'Unrecognized request argument: prompt_cache_key' } }), { status: 400 })
        : chatOk()
    })
    await drain(adapter, options({ model: 'glm-5.3' }))
    await drain(adapter, options({ model: 'glm-5.3' }))
    expect(bodies).toHaveLength(3)
    expect(bodies[0]!.prompt_cache_key).toBeTypeOf('string')
    expect(bodies[1]!.prompt_cache_key).toBeUndefined()
    expect(bodies[2]!.prompt_cache_key).toBeUndefined()
  })

  it('parks the model the usage frame names, not the requested alias', async () => {
    const { store } = await makeStore()
    const account = await credentialsFor(store, 'uid-quota')
    const { pool, calls } = makePool([{ id: 'acct-quota', credentials: account }])
    const settings = new FileModelSettingsStore(path.join(os.tmpdir(), `wb-quota-${Date.now()}-${Math.random()}.json`))
    await settings.updateSettings({ guardrails: { quotaSkipPercent: 50 } })
    const body = [
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"quota":{"model":"served-model","percent":90,"reset_at":1900000000}}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    await drain(makeAdapter(store, async () => sseResponse(body), pool, settings), options({ model: 'glm-5.3' }))
    expect(calls.modelCooldown[0]).toMatchObject({ id: 'acct-quota', model: 'served-model' })
  })

  it('disables the key only for the backend that refused it', async () => {
    const { store } = await makeStore()
    const cn = { ...(await credentialsFor(store, 'uid-cn')), backend: 'https://cache-cn.example' }
    const intl = { ...(await credentialsFor(store, 'uid-intl')), backend: 'https://cache-intl.example' }
    const cnBodies: any[] = []
    const intlBodies: any[] = []
    const cnAdapter = makeAdapter(store, async (_url, init) => {
      cnBodies.push(requestBody(init))
      return cnBodies.length === 1
        ? new Response(JSON.stringify({ error: { message: 'Unrecognized request argument: prompt_cache_key' } }), { status: 400 })
        : chatOk()
    }, makePool([{ id: 'acct-cn', credentials: cn }]).pool)
    await drain(cnAdapter, options({ model: 'glm-5.3' }))
    const intlAdapter = makeAdapter(store, async (_url, init) => {
      intlBodies.push(requestBody(init))
      return chatOk()
    }, makePool([{ id: 'acct-intl', credentials: intl }]).pool)
    await drain(intlAdapter, options({ model: 'glm-5.3' }))
    expect(cnBodies[0]!.prompt_cache_key).toBeTypeOf('string')
    expect(cnBodies[1]!.prompt_cache_key).toBeUndefined()
    expect(intlBodies[0]!.prompt_cache_key).toBeTypeOf('string')
  })

  it('does not treat a body that merely echoes the field as a cache-key refusal', () => {
    expect(refusesPromptCacheKey(400, 'context overflow: {"prompt_cache_key":"x"}')).toBe(false)
    expect(refusesPromptCacheKey(400, 'Unrecognized request argument: prompt_cache_key')).toBe(true)
  })

  it('requires account wording on 11140 so a content-policy refusal does not bar the account', () => {
    expect(isAccountRestriction(JSON.stringify({ code: 11140, msg: 'request restricted by content policy' }))).toBe(false)
    expect(isAccountRestriction(JSON.stringify({ code: 11140, msg: 'your account has been restricted' }))).toBe(true)
    expect(isAccountRestriction(JSON.stringify({ code: 11140, msg: '账号存在异常行为' }))).toBe(true)
  })
})
describe('WorkBuddy protocol preference resolution', () => {
  const protocolSettings = async (
    patch: Parameters<FileModelSettingsStore['updateSettings']>[0] = {},
  ): Promise<FileModelSettingsStore> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-protocol-'))
    temporaryDirs.push(dir)
    const store = new FileModelSettingsStore(path.join(dir, 'models.json'))
    if (Object.keys(patch).length > 0) await store.updateSettings(patch)
    return store
  }

  it('keeps the shipped automatic routing unchanged for Claude and non-Claude models', async () => {
    const { store } = await makeStore()
    const seen: string[] = []
    const adapter = makeAdapter(store, async (url) => {
      seen.push(String(url))
      return String(url).endsWith('/v1/messages') ? sseResponse(messagesStream()) : chatOk()
    })
    await drain(adapter, options())
    await drain(adapter, options({ model: 'glm-5.3' }))
    expect(seen).toEqual([
      'https://copilot.tencent.com/v1/messages',
      'https://copilot.tencent.com/v2/chat/completions',
    ])
  })

  it('resolves account override, account auto or inherit, line override, then model routing', async () => {
    const cases: Array<{
      name: string
      settings: Parameters<FileModelSettingsStore['updateSettings']>[0]
      protocol: 'chat-completions' | 'anthropic-messages'
      text: string
    }> = [
      { name: 'model default', settings: {}, protocol: 'anthropic-messages', text: 'hi' },
      { name: 'line override', settings: { protocol: 'chat-completions' }, protocol: 'chat-completions', text: 'ok' },
      { name: 'account specific beats line', settings: { protocol: 'chat-completions', accountProtocols: { 'acct-1': 'anthropic-messages' } }, protocol: 'anthropic-messages', text: 'hi' },
      { name: 'account auto beats line', settings: { protocol: 'chat-completions', accountProtocols: { 'acct-1': 'auto' } }, protocol: 'anthropic-messages', text: 'hi' },
      { name: 'account inherit follows line', settings: { protocol: 'chat-completions', accountProtocols: { 'acct-1': 'inherit' } }, protocol: 'chat-completions', text: 'ok' },
    ]
    for (const entry of cases) {
      const { store } = await makeStore()
      const account = await credentialsFor(store, 'u1')
      const { pool } = makePool([{ id: 'acct-1', credentials: account }])
      const seen: Array<{ url: string; body: any }> = []
      const adapter = makeAdapter(store, async (url, init) => {
        seen.push({ url: String(url), body: requestBody(init) })
        return String(url).endsWith('/v1/messages') ? sseResponse(messagesStream()) : chatOk()
      }, pool, await protocolSettings(entry.settings))
      const chunks = await drain(adapter, options({ model: 'claude-sonnet-4-5' }))
      expect(seen, entry.name).toHaveLength(1)
      expect(new URL(seen[0]!.url).pathname, entry.name).toBe(entry.protocol === 'anthropic-messages' ? '/v1/messages' : '/v2/chat/completions')
      expect(seen[0]!.body.output_config, entry.name).toEqual(entry.protocol === 'anthropic-messages' ? { effort: 'high' } : undefined)
      expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), entry.name).toBe(entry.text)
    }
  })

  it('sends a China Claude model forced to Chat with the chat shape, path, reasoning field and parser', async () => {
    const { store } = await makeStore()
    const settings = await protocolSettings({ protocol: 'chat-completions' })
    const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const adapter = makeAdapter(store, async (url, init) => {
      seen.push({ url: String(url), headers: headersOf(init), body: requestBody(init) })
      return chatOk()
    }, undefined, settings)
    const chunks = await drain(adapter, options({ reasoningEffort: 'high' as any, maxTokens: 4096 }))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://copilot.tencent.com/v2/chat/completions')
    expect(seen[0]!.headers['anthropic-version']).toBeUndefined()
    expect(seen[0]!.body.model).toBe('claude-sonnet-4-5')
    expect(seen[0]!.body.reasoning_effort).toBe('high')
    expect(seen[0]!.body.thinking).toBeUndefined()
    expect(seen[0]!.body.output_config).toBeUndefined()
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('ok')
    expect((await settings.read()).protocol).toBe('chat-completions')
  })

  it('lets a non-Claude China model be forced to Messages with the Anthropic shape, headers and parser', async () => {
    const { store } = await makeStore()
    const settings = await protocolSettings({ protocol: 'anthropic-messages' })
    const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = []
    const adapter = makeAdapter(store, async (url, init) => {
      seen.push({ url: String(url), headers: headersOf(init), body: requestBody(init) })
      return sseResponse(messagesStream())
    }, undefined, settings)
    const chunks = await drain(adapter, options({ model: 'glm-5.3', reasoningEffort: 'high' as any }))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://copilot.tencent.com/v1/messages')
    expect(seen[0]!.headers['anthropic-version']).toBe('2023-06-01')
    expect(seen[0]!.body.model).toBe('glm-5.3')
    expect(seen[0]!.body.thinking).toEqual({ type: 'adaptive' })
    expect(seen[0]!.body.output_config).toEqual({ effort: 'high' })
    expect(seen[0]!.body.reasoning_effort).toBeUndefined()
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('hi')
    expect((await settings.read()).protocol).toBe('anthropic-messages')
  })

  it('reports a strict Messages refusal on an international account without falling back or changing settings', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const settings = await protocolSettings({ protocol: 'anthropic-messages' })
    const seen: string[] = []
    const adapter = makeAdapter(store, async (url) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ error: { message: 'Route Not Found' } }), { status: 404 })
    }, undefined, settings)
    let failure: any
    try { await drain(adapter, options()) } catch (error) { failure = error }
    expect(seen).toEqual(['https://www.workbuddy.ai/v1/messages'])
    expect(failure).toBeInstanceOf(LlmError)
    expect(failure.code).toBe('PROVIDER_ERROR')
    expect(failure.failure.status).toBe(404)
    expect(failure.cause).toBeInstanceOf(LlmError)
    expect(failure.message).toContain('anthropic-messages')
    expect(failure.message).toContain('404')
    expect(failure.message).toContain('Route Not Found')
    expect((await settings.read()).protocol).toBe('anthropic-messages')
    expect((await settings.read()).accountProtocols).toEqual({})
  })

  it('does not mark the credential or account as bad when a strict protocol is refused with 403', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const account = await credentialsFor(store, 'u1', 'www.workbuddy.ai')
    const { pool, calls } = makePool([{ id: 'intl:u1', credentials: account }])
    const settings = await protocolSettings({
      protocol: 'anthropic-messages', accountProtocols: { 'intl:u1': 'anthropic-messages' },
    })
    const adapter = makeAdapter(store, async () => new Response(
      JSON.stringify({ error: { message: 'Protocol not enabled for this account channel' } }), { status: 403 },
    ), pool, settings)
    let failure: any
    try { await drain(adapter, options()) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(LlmError)
    expect(failure.code).toBe('PROVIDER_ERROR')
    expect(failure.message).toContain('anthropic-messages')
    expect(failure.message).toContain('403')
    expect(failure.message).toContain('Protocol not enabled')
    expect(failure.cause).toBeInstanceOf(LlmError)
    expect(calls.renew).toEqual([])
    expect(calls.cooldown).toEqual([])
    expect(calls.modelCooldown).toEqual([])
    expect(calls.restriction).toEqual([])
    expect((await settings.read()).protocol).toBe('anthropic-messages')
  })

  it('keeps bounded 401 renewal and 429 rate-limit handling when the protocol is locked', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const account = await credentialsFor(store, 'u1', 'www.workbuddy.ai')
    const settings = await protocolSettings({ protocol: 'anthropic-messages' })
    const { pool, calls } = makePool([{ id: 'intl:u1', credentials: account }])
    let fetches = 0
    const authAdapter = makeAdapter(store, async () => {
      fetches += 1
      return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } })
    }, pool, settings)
    let authFailure: any
    try { await drain(authAdapter, options()) } catch (error) { authFailure = error }
    expect(fetches).toBe(2)
    expect(calls.renew).toEqual(['intl:u1'])
    expect(authFailure.code).toBe('PROVIDER_ERROR')
    expect(authFailure.message).toContain('NOT marked invalid')
    expect(authFailure.message).not.toContain('selected manually')

    // A bare codeless 401 stays non-retrying on a locked protocol too.
    let bareFetches = 0
    const barePool = makePool([{ id: 'intl:u1', credentials: account }])
    const bareAdapter = makeAdapter(store, async () => {
      bareFetches += 1
      return new Response('{}', { status: 401 })
    }, barePool.pool, settings)
    let bareFailure: any
    try { await drain(bareAdapter, options()) } catch (error) { bareFailure = error }
    expect(bareFetches).toBe(1)
    expect(bareFailure.code).toBe('PROVIDER_ERROR')
    expect(bareFailure.message).toContain('refused this request once (401)')
    expect(barePool.calls.renew).toEqual([])

    const rateAdapter = makeAdapter(store, async () => new Response(
      JSON.stringify({ code: 6004, msg: 'usage window reached' }), { status: 429 },
    ), undefined, settings)
    let rateFailure: any
    try { await drain(rateAdapter, options()) } catch (error) { rateFailure = error }
    expect(rateFailure.code).toBe('RATE_LIMIT')
    expect(rateFailure.message).not.toContain('selected manually')
    expect((await settings.read()).protocol).toBe('anthropic-messages')
  })
})

describe('WorkBuddy international GPT Responses protocol', () => {
  const responsesStream = () => [
    'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'hel' }) + '\n\n',
    'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'lo' }) + '\n\n',
    'data: ' + JSON.stringify({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
        usage: { input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 1 }, credit: 0.12, quota: { model: 'gpt-6-astra', percent: 20, reset_at: 1_900_000_000 } },
      },
    }) + '\n\n',
  ].join('')

  it('auto-routes international GPT to Responses with its native request body and stream parser', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const seen: Array<{ url: string; body: any }> = []
    const adapter = makeAdapter(store, async (url, init) => {
      seen.push({ url: String(url), body: requestBody(init) })
      return sseResponse(responsesStream())
    })
    const chunks = await drain(adapter, options({ model: 'gpt-6-astra', system: 'Be precise', maxTokens: 4096, reasoningEffort: 'high' as any }))
    expect(seen).toHaveLength(1)
    expect(new URL(seen[0]!.url).pathname).toBe('/v2/responses')
    const body = seen[0]!.body
    expect(body.model).toBe('gpt-6-astra')
    expect(body.stream).toBe(true)
    expect(body.instructions).toBe('Be precise')
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(body.max_output_tokens).toBe(4096)
    expect(body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }])
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('hello')
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish?.replayState?.response).toMatchObject({ provider: 'workbuddy-subscription', model: 'gpt-6-astra', protocol: 'responses' })
    expect(chunks.find((chunk) => chunk.type === 'usage')?.usage).toMatchObject({ inputTokens: 4, outputTokens: 2, cacheReadTokens: 1 })
  })

  it('falls back to Chat once on the same account when auto-selected Responses is not served there', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const urls: string[] = []
    const adapter = makeAdapter(store, async (url) => {
      urls.push(String(url))
      if (urls.length === 1) return new Response(JSON.stringify({ error: { message: 'Route Not Found' } }), { status: 404 })
      return chatOk()
    })
    const chunks = await drain(adapter, options({ model: 'gpt-6-astra' }))
    expect(urls).toEqual(['https://www.workbuddy.ai/v2/responses', 'https://www.workbuddy.ai/v2/chat/completions'])
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('ok')
  })
})

describe('WorkBuddy international Gemini Generate Content protocol', () => {
  const geminiStream = () => [
    'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }) + '\n\n',
    'data: ' + JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } }) + '\n\n',
  ].join('')

  it('auto-routes international Gemini to Generate Content with its native path, payload and parser', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const seen: Array<{ url: string; body: any }> = []
    const adapter = makeAdapter(store, async (url, init) => {
      seen.push({ url: String(url), body: requestBody(init) })
      return sseResponse(geminiStream())
    })
    const chunks = await drain(adapter, options({ model: 'gemini-3.8-flash', system: 'Be precise', maxTokens: 123 }))
    expect(seen).toHaveLength(1)
    const parsedUrl = new URL(seen[0]!.url)
    expect(parsedUrl.pathname).toBe('/v1beta/models/gemini-3.8-flash:streamGenerateContent')
    expect(parsedUrl.searchParams.get('alt')).toBe('sse')
    const body = seen[0]!.body
    expect(Array.isArray(body.contents)).toBe(true)
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Be precise' }] })
    expect(body.generationConfig.maxOutputTokens).toBe(123)
    expect(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')).toBe('OK')
    expect(chunks.find((chunk) => chunk.type === 'finish')?.replayState?.response).toMatchObject({ provider: 'workbuddy-subscription', model: 'gemini-3.8-flash', protocol: 'generate-content' })
  })
})

describe('WorkBuddy protocol replay round trip', () => {
  it('round-trips a prior Responses output item and rejects another protocol\'s replay state', () => {
    const entry = resolveWorkBuddyModel('gpt-6-astra')
    const replayState = {
      response: {
        provider: 'workbuddy-subscription', model: 'gpt-6-astra', protocol: 'responses',
        outputItems: [
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pondering' }] },
          { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
        ],
      },
      blocks: [],
    }
    const assistant: any = {
      id: 'a1', role: 'assistant', content: [{ type: 'reasoning', text: 'pondering' }, { type: 'text', text: 'hello' }],
      source: { kind: 'model', provider: 'workbuddy-subscription', model: 'gpt-6-astra', replayState },
    }
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }), assistant]
    const ok = buildWorkBuddyResponsesRequest(options({ model: 'gpt-6-astra', messages }) as any, new Map() as any, entry)
    const okInput = ok.input as Array<Record<string, unknown>>
    expect(okInput.some((item) => item.type === 'reasoning' && item.id === 'rs_1')).toBe(true)
    expect(okInput.some((item) => item.type === 'message' && item.id === 'msg_1')).toBe(true)

    const wrong: any = { ...assistant, source: { ...assistant.source, replayState: { ...replayState, response: { ...replayState.response, protocol: 'anthropic' } } } }
    const rejected = buildWorkBuddyResponsesRequest(options({ model: 'gpt-6-astra', messages: [messages[0]!, wrong] }) as any, new Map() as any, entry)
    const rejectedInput = rejected.input as Array<Record<string, unknown>>
    expect(rejectedInput.some((item) => item.id === 'rs_1' || item.id === 'msg_1')).toBe(false)
  })

  it('round-trips Gemini thoughtSignature only for a WorkBuddy generate-content replay', async () => {
    const { store } = await makeStore({ domain: 'www.workbuddy.ai' })
    const stream = [
      'data: ' + JSON.stringify({ candidates: [{ content: { parts: [
        { text: 'checking' },
        { functionCall: { id: 'call_1', name: 'probe', args: { x: 1 } }, thoughtSignature: 'sig-1' },
      ] } }] }) + '\n\n',
      'data: ' + JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [] } }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } }) + '\n\n',
    ].join('')
    const adapter = makeAdapter(store, async () => sseResponse(stream))
    const first = await drain(adapter, options({ model: 'gemini-3.8-flash' }))
    const finish = first.find((chunk) => chunk.type === 'finish')
    expect(finish?.replayState?.blocks).toEqual([
      { type: 'text' },
      { type: 'tool-call', thoughtSignature: 'sig-1' },
    ])
    const blocks = first.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)
    const assistant: any = {
      id: 'a1', role: 'assistant', content: blocks,
      source: { kind: 'model', provider: 'workbuddy-subscription', model: 'gemini-3.8-flash', replayState: finish?.replayState },
    }
    const text = createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })
    const out = buildWorkBuddyGenerateContentRequest(options({ model: 'gemini-3.8-flash', messages: [text, assistant] }) as any, new Map() as any, resolveWorkBuddyModel('gemini-3.8-flash'))
    const modelContent = (out.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>).find((part) => part.role === 'model')!
    expect(modelContent.parts[1]).toMatchObject({ functionCall: { name: 'probe', args: { x: 1 } }, thoughtSignature: 'sig-1' })
    const wrong: any = { ...assistant, source: { ...assistant.source, replayState: { ...finish?.replayState, response: { ...finish?.replayState?.response, protocol: 'responses' } } } }
    const rejected = buildWorkBuddyGenerateContentRequest(options({ model: 'gemini-3.8-flash', messages: [text, wrong] }) as any, new Map() as any, resolveWorkBuddyModel('gemini-3.8-flash'))
    const rejectedContent = (rejected.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>).find((part) => part.role === 'model')!
    expect(rejectedContent.parts[1]?.thoughtSignature).toBe('skip_thought_signature_validator')
  })
})
