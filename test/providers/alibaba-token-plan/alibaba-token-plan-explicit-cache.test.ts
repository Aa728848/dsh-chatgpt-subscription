import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  AtpCredentialStore,
  AtpSettingsStore,
  defaultAtpSettings,
  parseAtpSettings,
  type AtpCredentials,
} from '../../../src/host/providers/alibaba-token-plan/token-store.ts'
import { atpExplicitCacheEnabled } from '../../../src/host/providers/alibaba-token-plan/adapter.ts'
import { getAlibabaTokenPlanWebStatus } from '../../../src/host/providers/alibaba-token-plan/routes.ts'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import {
  ATP_EXPLICIT_CACHE_MAX_MARKERS,
  ATP_EXPLICIT_CACHE_MIN_TOKENS,
  applyAtpExplicitCacheMarkers,
  buildAtpChatRequest,
  parseAtpUsage,
} from '../../../src/host/providers/alibaba-token-plan/mapper.ts'
import { readAtpCacheStats, recordAtpCacheUsage, resetAtpCacheStats } from '../../../src/host/providers/alibaba-token-plan/cache-stats.ts'
import { PROVIDER_ID } from '../../../src/host/providers/alibaba-token-plan/types.ts'

const MARKER = { type: 'ephemeral' }

type WireMessage = Record<string, unknown>

function options(messages: Message[]): GenerateOptions {
  return { provider: PROVIDER_ID, model: 'qwen3.8-flash', messages } as GenerateOptions
}

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] }) as unknown as Message
const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] }) as unknown as Message
const long = (chars: number) => 'x'.repeat(chars)

function markedMessages(body: Record<string, unknown>): WireMessage[] {
  const messages = body.messages as WireMessage[]
  return messages.filter((message) => {
    const content = message.content
    return Array.isArray(content) && content.some((block) => typeof block === 'object' && block !== null && 'cache_control' in block)
  })
}

describe('Atp explicit prefix cache', () => {
  it('sends no cache field when explicit cache is off (the default)', () => {
    const built = buildAtpChatRequest(options([user(long(8000)), user('hi')]))
    expect(JSON.stringify(built.body)).not.toContain('cache_control')
    expect(built.cacheMarkers).toBe(0)
  })

  it('marks the tail prefix at most four times when explicit cache is on', () => {
    const messages = [user(long(8000)), assistant('ok'), user(long(8000)), assistant('ok'), user('next')]
    const built = buildAtpChatRequest(options(messages), undefined, undefined as never, true)
    const marked = markedMessages(built.body as Record<string, unknown>)
    expect(built.cacheMarkers).toBe(marked.length)
    expect(marked.length).toBeGreaterThan(0)
    expect(marked.length).toBeLessThanOrEqual(ATP_EXPLICIT_CACHE_MAX_MARKERS)
  })

  it('puts the marker on the last content block of a marked message', () => {
    const built = buildAtpChatRequest(options([user(long(8000)), user('next')]), undefined, undefined as never, true)
    const marked = markedMessages(built.body as Record<string, unknown>)
    expect(marked.length).toBeGreaterThan(0)
    for (const message of marked) {
      const content = message.content as Record<string, unknown>[]
      expect(content[content.length - 1]!.cache_control).toEqual(MARKER)
      for (let index = 0; index < content.length - 1; index += 1) expect(content[index]!).not.toHaveProperty('cache_control')
    }
  })

  it('never marks a string-content message (system, assistant text, tool result)', () => {
    const messages = [user(long(8000)), assistant(long(8000)), user('next')]
    const built = buildAtpChatRequest(options(messages), undefined, undefined as never, true)
    for (const message of built.body.messages as WireMessage[]) {
      if (typeof message.content === 'string') expect(message).not.toHaveProperty('cache_control')
    }
  })

  it('skips a prefix shorter than the documented minimum block', () => {
    // Four characters per token: this conversation is far below 1024 estimated tokens.
    const short = [user('hello'), user('hi')]
    const built = buildAtpChatRequest(options(short), undefined, undefined as never, true)
    expect(built.cacheMarkers).toBe(0)
    expect(JSON.stringify(built.body)).not.toContain('cache_control')
    expect(ATP_EXPLICIT_CACHE_MIN_TOKENS).toBe(1024)
  })

  it('returns the marker count it actually placed', () => {
    const messages: WireMessage[] = [{ role: 'user', content: [{ type: 'text', text: long(8000) }] }]
    expect(applyAtpExplicitCacheMarkers(messages)).toBe(1)
    expect(applyAtpExplicitCacheMarkers(messages)).toBe(1)
  })
})

describe('Atp cache write accounting', () => {
  it('reads written-back cache tokens without counting them as a hit', () => {
    const usage = parseAtpUsage({ prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 120 } })
    expect(usage?.cacheReadTokens).toBe(300)
    expect(usage?.cacheWriteTokens).toBe(120)
    expect(usage?.inputTokens).toBe(200)
  })

  it('accepts the Anthropic-shaped creation field when a deployment reports that one', () => {
    const usage = parseAtpUsage({ prompt_tokens: 100, prompt_tokens_details: { cache_creation_input_tokens: 40 } })
    expect(usage?.cacheWriteTokens).toBe(40)
    expect(usage?.cacheReadTokens).toBe(0)
  })

  it('keeps writes out of the miss column so the hit rate cannot inflate', () => {
    resetAtpCacheStats()
    recordAtpCacheUsage({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 120, reasoningTokens: 0 })
    const stats = readAtpCacheStats()
    expect(stats?.cacheReadTokens).toBe(300)
    expect(stats?.cacheWriteTokens).toBe(120)
    expect(stats?.missedInputTokens).toBe(200)
  })
})

describe('Atp explicit cache: what the card switch decides', () => {
  it('stays off for a default install and when the configuration leaves it automatic', () => {
    expect(atpExplicitCacheEnabled(defaultAtpSettings(), undefined)).toBe(false)
    expect(atpExplicitCacheEnabled({ explicitCache: false }, { mode: 'automatic' })).toBe(false)
  })

  it('turns on when the card switch is on', () => {
    expect(atpExplicitCacheEnabled({ explicitCache: true }, undefined)).toBe(true)
    expect(atpExplicitCacheEnabled({ explicitCache: true }, { mode: 'automatic' })).toBe(true)
  })

  it('turns on when the configuration forces explicit mode, with the card switch off', () => {
    expect(atpExplicitCacheEnabled({ explicitCache: false }, { mode: 'explicit' })).toBe(true)
  })
})

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})

class MemoryBackend implements CredentialStore<AtpCredentials> {
  value: AtpCredentials | null = null
  async load(): Promise<AtpCredentials | null> { return this.value }
  async save(value: AtpCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

async function temporarySettings(): Promise<AtpSettingsStore> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atp-cache-toggle-'))
  temporary.push(directory)
  return new AtpSettingsStore(path.join(directory, 'settings.json'))
}

describe('Atp explicit cache: the switch survives a restart', () => {
  it('defaults to off for a document that never stored the field', () => {
    expect(parseAtpSettings({}).explicitCache).toBe(false)
    expect(parseAtpSettings({ explicitCache: 'yes' }).explicitCache).toBe(false)
    expect(parseAtpSettings({ explicitCache: 1 }).explicitCache).toBe(false)
  })

  it('persists on, then off, across a fresh store instance', async () => {
    const settings = await temporarySettings()
    const file = settings.path()
    expect((await settings.read()).explicitCache).toBe(false)

    await settings.updateSettings({ explicitCache: true })
    expect((await new AtpSettingsStore(file).read()).explicitCache).toBe(true)

    await settings.updateSettings({ explicitCache: false })
    expect((await new AtpSettingsStore(file).read()).explicitCache).toBe(false)

    // A patch that does not mention the field must leave it alone.
    await settings.updateSettings({ explicitCache: true })
    await settings.updateSettings({ imageDetail: 'low' })
    expect((await new AtpSettingsStore(file).read()).explicitCache).toBe(true)
  })

  it('reports the switch in the status the card reads', async () => {
    const settings = await temporarySettings()
    const credentials = new AtpCredentialStore(
      path.join(path.dirname(settings.path()), 'credentials.json'),
      new MemoryBackend(),
    )
    const before = await getAlibabaTokenPlanWebStatus(credentials, settings)
    expect(before.explicitCache).toBe(false)

    await settings.updateSettings({ explicitCache: true })
    const after = await getAlibabaTokenPlanWebStatus(credentials, settings)
    expect(after.explicitCache).toBe(true)
  })
})

