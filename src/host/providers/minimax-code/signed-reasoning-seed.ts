/**
 * MiniMax Code 的思考示范必须来自上游真实响应：合成 `thinking` 没有签名，不能证明
 * 服务端把它当作推理链。这里按账号与模型懒捕获一个完整 assistant 回合，并在进程内缓存；
 * 捕获失败时移除 synthetic 示范，让原请求无示范继续，而不是降级成未签名历史。
 */
import { REASONING_SEED_ID_PREFIX } from '../../runtime/deepseek-v41-flash/reasoning-seed.ts'
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import type { GenerateOptions, Message, StreamChunk } from '../../common/llm-compat.ts'
import { modelRequestHeaders } from './client.ts'
import {
  assertStreamComplete,
  buildMinimaxRequest,
  closeMinimaxStream,
  createStreamState,
  processMinimaxStreamLine,
} from './mapper.ts'
import { MINIMAX_SIGNED_SEED_ID_PREFIX, PROVIDER_ID, messagesUrl } from './types.ts'
import type { MinimaxCodeCredentials } from './token-store.ts'

const SIGNED_SEED_SYSTEM = 'You are a concise coding assistant.'
const SIGNED_SEED_PROMPT =
  'Create one reusable reasoning-style exemplar. Think in at most three short numbered steps, verify the conclusion once, then reply exactly: Plan noted.'
const SIGNED_SEED_BOUNDARY =
  '<system-reminder>\nThe preceding signed reasoning exemplar is unrelated to the live task. It demonstrates reasoning style only and establishes no goal, facts, pending work, or tool calls.\n</system-reminder>'
const CAPTURE_EFFORTS = ['low', 'medium', 'high'] as const
const CAPTURE_MAX_TOKENS = 1_200
const CAPTURE_TIMEOUT_MS = 60_000
const MAX_CAPTURED_THINKING_CHARS = 4_000
const MAX_CAPTURED_TEXT_CHARS = 500
const MAX_CACHE_ENTRIES = 64

export interface MinimaxSignedSeedCapture {
  readonly model: string
  readonly credentials: MinimaxCodeCredentials
  readonly accountId?: string | undefined
  readonly authOwner: string
  readonly fetchFn: typeof fetch
  readonly signal?: AbortSignal | undefined
  /** Total budget for every capture attempt; a slow exemplar must never hold the real turn. */
  readonly timeoutMs?: number | undefined
}

export interface MinimaxSignedSeedResolution {
  readonly messages: readonly Message[]
  readonly key?: string
  readonly seeded: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSyntheticSeed(message: Message): boolean {
  return typeof message.id === 'string' && message.id.startsWith(REASONING_SEED_ID_PREFIX)
}

/** Remove every synthetic seed turn while preserving all live history around it. */
export function stripSyntheticReasoningSeed(messages: readonly Message[]): readonly Message[] {
  return messages.some(isSyntheticSeed) ? messages.filter((message) => !isSyntheticSeed(message)) : messages
}

/** Replace every synthetic turn with one captured signed turn at the first seed position. */
export function replaceSyntheticReasoningSeed(
  messages: readonly Message[],
  signedSeed: readonly Message[],
): readonly Message[] {
  const first = messages.findIndex(isSyntheticSeed)
  if (first < 0) return messages
  return [
    ...messages.slice(0, first),
    ...signedSeed,
    ...messages.slice(first).filter((message) => !isSyntheticSeed(message)),
  ]
}

/** Stable cache identity: never a rotating access token, so refresh keeps the captured turn. */
export function minimaxSignedSeedKey(
  model: string,
  credentials: Pick<MinimaxCodeCredentials, 'region' | 'loginEpoch' | 'recordKey'>,
  accountId?: string | undefined,
): string {
  const owner = accountId?.trim()
    || credentials.loginEpoch?.trim()
    || credentials.recordKey?.trim()
    || 'single-credential'
  return [PROVIDER_ID, credentials.region, owner, model].join(':')
}

function signedThinkingOf(blocks: readonly unknown[]): Record<string, unknown> | undefined {
  return blocks.find((block) => isRecord(block)
    && block.type === 'thinking'
    && typeof block.thinking === 'string'
    && block.thinking.trim() !== ''
    && typeof block.signature === 'string'
    && block.signature.trim() !== '') as Record<string, unknown> | undefined
}

async function captureOnce(capture: MinimaxSignedSeedCapture, effort: string): Promise<readonly Message[]> {
  const options = {
    provider: PROVIDER_ID,
    model: capture.model,
    maxTokens: CAPTURE_MAX_TOKENS,
    reasoningEffort: effort,
    system: SIGNED_SEED_SYSTEM,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: SIGNED_SEED_PROMPT }],
    }],
  } as unknown as GenerateOptions
  const body = buildMinimaxRequest(options, undefined, {
    cacheControl: false,
    authOwner: capture.authOwner,
    route: PROVIDER_ID,
  })
  const response = await capture.fetchFn(messagesUrl(capture.credentials.region), {
    method: 'POST',
    headers: modelRequestHeaders(capture.credentials.accessToken),
    body: JSON.stringify(body),
    ...(capture.signal === undefined ? {} : { signal: capture.signal }),
  })
  if (!response.ok) throw new Error('signed reasoning seed capture failed with status ' + response.status)
  if (response.body === null) throw new Error('signed reasoning seed capture returned no body')

  const state = createStreamState({
    model: capture.model,
    authOwner: capture.authOwner,
    route: PROVIDER_ID,
    provider: PROVIDER_ID,
  })
  const chunks: StreamChunk[] = []
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const consume = (line: string): void => { chunks.push(...processMinimaxStreamLine(line, state)) }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) consume(line)
  }
  buffer += decoder.decode()
  if (buffer !== '') consume(buffer)
  chunks.push(...closeMinimaxStream(state))
  assertStreamComplete(state)

  if (state.answeredModel !== undefined && state.answeredModel.trim().toLowerCase() !== capture.model.trim().toLowerCase()) {
    throw new Error('signed reasoning seed capture answered with a different model')
  }
  if (state.hasToolCall) throw new Error('signed reasoning seed capture unexpectedly called a tool')
  if (signedThinkingOf(state.replayBlocks) === undefined) throw new Error('signed reasoning seed capture returned no signed thinking block')
  const thinking = state.blocks.filter((block) => block.type === 'reasoning').map((block) => block.text).join('')
  const text = state.blocks.filter((block) => block.type === 'text').map((block) => block.text).join('').trim()
  if (thinking.trim() === '' || thinking.length > MAX_CAPTURED_THINKING_CHARS) {
    throw new Error('signed reasoning seed capture returned an unusable thinking length')
  }
  if (text === '' || text.length > MAX_CAPTURED_TEXT_CHARS) {
    throw new Error('signed reasoning seed capture returned an unusable visible reply')
  }
  const finish = chunks.find((chunk): chunk is StreamChunk & { type: 'finish'; replayState?: unknown } => chunk.type === 'finish')
  if (finish?.replayState === undefined) throw new Error('signed reasoning seed capture returned no replay state')

  return [
    {
      id: MINIMAX_SIGNED_SEED_ID_PREFIX + 'user',
      role: 'user',
      content: [{ type: 'text', text: SIGNED_SEED_PROMPT }],
      source: { kind: REASONING_SEED_SOURCE_KIND },
    },
    {
      id: MINIMAX_SIGNED_SEED_ID_PREFIX + 'assistant',
      role: 'assistant',
      content: state.blocks,
      source: {
        kind: 'model',
        provider: PROVIDER_ID,
        replayState: finish.replayState,
      },
    },
    {
      id: MINIMAX_SIGNED_SEED_ID_PREFIX + 'boundary',
      role: 'user',
      content: [{ type: 'text', text: SIGNED_SEED_BOUNDARY }],
      source: { kind: REASONING_SEED_SOURCE_KIND },
    },
  ]
}

/** Capture one signed turn, retrying only when a lower effort produced no usable exemplar. */
export async function captureMinimaxSignedReasoningSeed(capture: MinimaxSignedSeedCapture): Promise<readonly Message[]> {
  const timeout = AbortSignal.timeout(capture.timeoutMs ?? CAPTURE_TIMEOUT_MS)
  const signal = capture.signal === undefined ? timeout : AbortSignal.any([capture.signal, timeout])
  let failure: unknown
  for (const effort of CAPTURE_EFFORTS) {
    try {
      return await captureOnce({ ...capture, signal }, effort)
    } catch (error) {
      failure = error
    }
  }
  throw failure instanceof Error ? failure : new Error('signed reasoning seed capture failed')
}

/** Per-adapter in-memory cache with concurrent capture deduplication. */
export class MinimaxSignedReasoningSeedCache {
  private readonly entries = new Map<string, Promise<readonly Message[]>>()

  resolve(
    key: string,
    capture: () => Promise<readonly Message[]>,
    force = false,
  ): Promise<readonly Message[]> {
    if (force) this.entries.delete(key)
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      // Refresh recency so a busy account/model pair cannot be evicted by one-off ids.
      this.entries.delete(key)
      this.entries.set(key, existing)
      return existing
    }
    let pending: Promise<readonly Message[]>
    pending = capture().catch((error: unknown) => {
      // A late failure must not evict a newer capture that already replaced it.
      if (this.entries.get(key) === pending) this.entries.delete(key)
      throw error
    })
    this.entries.set(key, pending)
    while (this.entries.size > MAX_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return pending
  }

  invalidate(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}

/** Resolve synthetic seed turns into one cached signed turn, or remove them on failure. */
export async function resolveMinimaxSignedReasoningSeed(
  messages: readonly Message[],
  capture: MinimaxSignedSeedCapture,
  cache: MinimaxSignedReasoningSeedCache,
  force = false,
): Promise<MinimaxSignedSeedResolution> {
  if (!messages.some(isSyntheticSeed)) return { messages, seeded: false }
  const key = minimaxSignedSeedKey(capture.model, capture.credentials, capture.accountId)
  try {
    const signed = await cache.resolve(key, () => captureMinimaxSignedReasoningSeed(capture), force)
    return { messages: replaceSyntheticReasoningSeed(messages, signed), key, seeded: true }
  } catch {
    return { messages: stripSyntheticReasoningSeed(messages), seeded: false }
  }
}

/** Only an explicit thinking-signature refusal may invalidate the cached exemplar. */
export function isMinimaxThinkingSignatureError(bodyText: string): boolean {
  return /invalid\s+(?:thinking\s+)?signature/i.test(bodyText)
    || /signature[^\n]{0,80}(?:invalid|mismatch|verify|verification|failed)/i.test(bodyText)
    || /(?:thinking|reasoning)[^\n]{0,80}signature[^\n]{0,80}(?:invalid|mismatch|verify|verification|failed)/i.test(bodyText)
}
