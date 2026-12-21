import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { makePromptInjectionPresetsRoute, promptInjectionPresetReaderOf } from '../../src/host/runtime/prompt-injection-routes.ts'
import { PROMPT_INJECTION_PRESETS_PATH } from '../../src/shared/prompt-injection.ts'

function responseOf(): { response: ServerResponse; read: () => { code: number; payload: string; headers: Record<string, string> } } {
  let code = 0
  let payload = ''
  const headers: Record<string, string> = {}
  const response = {
    writeHead: (value: number, outgoing?: Record<string, string>) => { code = value; Object.assign(headers, outgoing) },
    setHeader: (name: string, value: string) => { headers[name.toLowerCase()] = value },
    end: (value: string) => { payload = value },
  } as unknown as ServerResponse
  return { response, read: () => ({ code, payload, headers }) }
}

const GET = { method: 'GET' } as unknown as IncomingMessage

describe('prompt injection preset catalog route', () => {
  it('returns sanitized live presets and ignores malformed or duplicate rows', async () => {
    const { response, read } = responseOf()
    const route = makePromptInjectionPresetsRoute({
      reader: () => ({
        list: async () => [
          { id: 'direct', name: ' Direct ', description: 'Minimal', broken: 'internal detail' },
          { id: 'dispatch', name: '' },
          { id: 'DIRECT', name: 'Duplicate' },
          { id: '   ' },
          null,
        ],
      }),
    })
    expect(route.path).toBe(PROMPT_INJECTION_PRESETS_PATH)
    await route.handler(GET, response)
    expect(read().code).toBe(200)
    expect(read().headers).toMatchObject({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    expect(JSON.parse(read().payload)).toEqual({ ok: true, presets: [{ id: 'direct', name: 'Direct', description: 'Minimal' }, { id: 'dispatch' }] })
  })

  it('reports an unavailable catalog when the optional registry or its list call fails', async () => {
    const missing = responseOf()
    await makePromptInjectionPresetsRoute({ reader: () => undefined }).handler(GET, missing.response)
    expect(missing.read().code).toBe(503)
    const failing = responseOf()
    await makePromptInjectionPresetsRoute({ reader: () => ({ list: async () => { throw new Error('registry offline') } }) }).handler(GET, failing.response)
    expect(failing.read().code).toBe(503)
    expect(JSON.parse(failing.read().payload)).toMatchObject({ ok: false, error: 'presets-unavailable' })
  })

  it('rejects non-GET methods without touching the registry', async () => {
    let calls = 0
    const { response, read } = responseOf()
    await makePromptInjectionPresetsRoute({ reader: () => ({ list: async () => { calls += 1; return [] } }) }).handler({ method: 'POST' } as IncomingMessage, response)
    expect(read().code).toBe(405)
    expect(read().headers.allow).toBe('GET')
    expect(calls).toBe(0)
  })

  it('resolves the optional registry through ctx.get or a direct fallback', () => {
    const reader = { list: async () => [] }
    expect(promptInjectionPresetReaderOf({ get: (name: string) => name === 'agentPresets' ? reader : undefined })).toBe(reader)
    expect(promptInjectionPresetReaderOf({ agentPresets: reader })).toBe(reader)
    expect(promptInjectionPresetReaderOf({ get: () => { throw new Error('not injected') } })).toBeUndefined()
  })
})
