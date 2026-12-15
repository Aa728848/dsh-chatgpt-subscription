import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { registerOpenCodeZenRoutes } from '../../../src/host/providers/opencode-zen/routes.ts'
import { OpenCodeZenSettingsStore, type OpenCodeZenCredentialStore } from '../../../src/host/providers/opencode-zen/token-store.ts'

describe('OpenCode Zen protocol settings routes', () => {
  let handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let filePath: string
  let settingsStore: OpenCodeZenSettingsStore
  let emit: ReturnType<typeof vi.fn>

  beforeEach(() => {
    filePath = path.join(tmpdir(), 'opencode-zen-protocol-' + randomUUID() + '.json')
    settingsStore = new OpenCodeZenSettingsStore(filePath)
    emit = vi.fn()
    const credentials = { read: async () => ({ apiKey: null, authenticatedAt: 1 }), path: () => 'memory://opencode-zen-test' } as unknown as OpenCodeZenCredentialStore
    const ctx = { emit, webServer: { register: (route: { handler: typeof handler }) => { handler = route.handler; return () => undefined } } } as unknown as Context
    registerOpenCodeZenRoutes(ctx, credentials, settingsStore)
  })

  afterEach(async () => { await fs.unlink(filePath).catch(() => undefined) })

  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as IncomingMessage
    request.method = method
    request.url = url
    request.headers = { host: 'dsh.local', origin: 'http://dsh.local' }
    let status = 0
    let text = ''
    const response = { writeHead(code: number) { status = code }, end(chunk: string) { text = chunk } } as unknown as ServerResponse
    await handler(request, response)
    return { status, json: text === '' ? null : JSON.parse(text) }
  }

  it('reports the automatic default and strictly validates, persists and emits protocol changes', async () => {
    const initial = await call('GET', '/opencode-zen/api/status')
    expect(initial.status).toBe(200)
    expect(initial.json.value.protocol).toBe('auto')
    expect(emit).not.toHaveBeenCalled()

    const selected = await call('POST', '/opencode-zen/api/settings', { protocol: 'messages' })
    expect(selected.status).toBe(200)
    expect(selected.json.value.protocol).toBe('messages')
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('llm/adapters-updated')
    expect((await settingsStore.read()).protocol).toBe('messages')
    expect((await new OpenCodeZenSettingsStore(filePath).read()).protocol).toBe('messages')

    for (const protocol of ['gemini', '', null, 42, ['responses']]) {
      const invalid = await call('POST', '/opencode-zen/api/settings', { protocol })
      expect(invalid.status).toBe(400)
      expect(invalid.json).toMatchObject({ ok: false })
      expect(invalid.json.error).toContain('protocol must be auto, chat-completions, responses, or messages')
    }
    expect((await settingsStore.read()).protocol).toBe('messages')
    expect(emit).toHaveBeenCalledTimes(1)

    const automatic = await call('POST', '/opencode-zen/api/settings', { protocol: 'auto' })
    expect(automatic.status).toBe(200)
    expect(automatic.json.value.protocol).toBe('auto')
    expect((await settingsStore.read()).protocol).toBe('auto')
    expect(emit).toHaveBeenCalledTimes(2)
  })

  it('keeps accepting settings patches that do not touch the protocol', async () => {
    await call('POST', '/opencode-zen/api/settings', { protocol: 'responses' })
    const updated = await call('POST', '/opencode-zen/api/settings', { defaultReasoningEffort: 'high' })
    expect(updated.status).toBe(200)
    expect(updated.json.value).toMatchObject({ protocol: 'responses', defaultReasoningEffort: 'high' })
  })
})
