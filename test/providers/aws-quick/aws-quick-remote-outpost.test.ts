import { afterEach, describe, expect, it, vi } from 'vitest'
import { AwsQuickOutpost } from '../../../src/host/providers/aws-quick/outpost.ts'
import type { AwsQuickSettingsStore } from '../../../src/host/providers/aws-quick/settings.ts'

afterEach(() => vi.unstubAllGlobals())

describe('AWS Quick external outpost', () => {
  it('fetches a session from the attached loopback outpost with its own bearer token', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:8791/auth/sncs-session')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer external-token-123')
      return Response.json({ id_token: 'session-jwt', ws_host: 'chat.desktop.quick.aws.dev', provider: 'social', account_name: 'Backup' })
    })
    vi.stubGlobal('fetch', fetchMock)
    const outpost = new AwsQuickOutpost({} as AwsQuickSettingsStore, { outpostUrl: 'http://127.0.0.1:8791', outpostToken: 'external-token-123' })
    const session = await outpost.session(true)
    expect(session).toMatchObject({ jwt: 'session-jwt', wsHost: 'chat.desktop.quick.aws.dev', provider: 'social' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((await outpost.auth()).authenticated).toBe(true)
    await outpost.dispose()
  })
  it('forwards Quick runtime tool calls to the loopback outpost and returns their structured result', async () => {
    const schema = { schemas: { mcp__dsh_quick: { dsh_quick__code_run: { type: 'object' } } } }
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('http://127.0.0.1:8791/local/invoke_tool')
      expect(init?.method).toBe('POST')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer external-token-123')
      expect(JSON.parse(String(init?.body))).toEqual({ tool_name: 'fetch_tool_schemas', arguments: { connector_ids: ['mcp__dsh_quick'] }, wire_paths: true, tool_call_id: 'call-q', request_timeout_ms: 15000 })
      return Response.json(schema)
    })
    vi.stubGlobal('fetch', fetchMock)
    const outpost = new AwsQuickOutpost({} as AwsQuickSettingsStore, { outpostUrl: 'http://127.0.0.1:8791', outpostToken: 'external-token-123' })
    await expect(outpost.invokeTool('fetch_tool_schemas', { connector_ids: ['mcp__dsh_quick'] }, { toolCallId: 'call-q', timeoutMs: 15000 })).resolves.toEqual(schema)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await outpost.dispose()
  })
})
