import { describe, expect, it } from 'vitest'
import { AcpError, type AcpClient } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { configureModel } from '../../../src/host/providers/antigravity-acp/turn-engine.ts'
import { ACP_AUTH_REQUIRED_CODE } from '../../../src/host/providers/antigravity-acp/types.ts'

function failingClient(error: unknown): AcpClient {
  return { request: async () => { throw error } } as unknown as AcpClient
}

async function codeOf(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run
    return undefined
  } catch (error) {
    const record = error as { failure?: { code?: string }; code?: string }
    return record.failure?.code ?? record.code
  }
}

describe('configureModel error classification', () => {
  const sessionWithModels = {
    configOptions: [{ id: 'model', options: [{ value: 'gemini-a' }, { value: 'gemini-b' }] }],
  }

  it('preserves auth, session-expired, method-unsupported and upstream-blocked codes', async () => {
    expect(await codeOf(configureModel(failingClient(new AcpError('auth required', ACP_AUTH_REQUIRED_CODE)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('ACP_AUTH_REQUIRED')
    expect(await codeOf(configureModel(failingClient(new AcpError('session not found', -32002)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('ACP_SESSION_EXPIRED')
    expect(await codeOf(configureModel(failingClient(new AcpError('method not found', -32601)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('ACP_METHOD_UNSUPPORTED')
    expect(await codeOf(configureModel(failingClient(new AcpError('429 quota exceeded', -32603)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('ACP_UPSTREAM_BLOCKED')
  })

  it('distinguishes transport failures, unknown model text and missing catalogue lists', async () => {
    expect(await codeOf(configureModel(failingClient(new AcpError('pipe closed EOF', undefined)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
    expect(await codeOf(configureModel(failingClient(new AcpError('request timed out', -32603)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
    // Parked switch path passes no session object: unknown model text is still recognized.
    expect(await codeOf(configureModel(failingClient(new AcpError('unknown model gemini-z', -32603)), 's1', 'gemini-z', undefined))).toBe('UNSUPPORTED_OPTION')
    expect(await codeOf(configureModel(failingClient(new AcpError('generic rpc failure', -32603)), 's1', 'gemini-b', undefined))).toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
    expect(await codeOf(configureModel(failingClient(new AcpError('generic rpc failure', -32603)), 's1', 'gemini-b', undefined, undefined, sessionWithModels))).toBe('UNSUPPORTED_OPTION')
  })

  it('bounds regex matching on large multi-model error messages', async () => {
    const huge = 'model ' + 'model foo '.repeat(100_000)
    const started = Date.now()
    await codeOf(configureModel(failingClient(new AcpError(huge, -32603)), 's1', 'foo', undefined, undefined, sessionWithModels))
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
