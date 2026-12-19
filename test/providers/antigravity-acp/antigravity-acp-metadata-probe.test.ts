import { describe, expect, it, vi } from 'vitest'
import { AcpClient, AcpError } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import {
  probeAcpMetadata,
  readAcpMetadataCapabilities,
} from '../../../src/host/providers/antigravity-acp/metadata-probe.ts'

type Handler = (method: string, params: unknown, signal?: AbortSignal) => unknown | Promise<unknown>

function fakeClient(handler: Handler, options: { alive?: boolean; close?: boolean } = {}) {
  const request = vi.fn(async (method: string, params: unknown, signal?: AbortSignal) => {
    if (signal?.aborted) {
      const error = new Error('cancelled')
      error.name = 'AbortError'
      throw error
    }
    return await handler(method, params, signal)
  })
  const client = {
    request,
    alive: options.alive ?? false,
    supportsSessionClose: options.close ?? false,
  }
  return { client: client as unknown as AcpClient, request }
}

const TIER = { id: 't', name: 'Google AI Ultra' }
const LEGACY_SESSION = {
  sessionId: 'legacy-1',
  models: { availableModels: [{ modelId: 'gemini-4-carbon-low' }] },
  configOptions: [{ id: 'model', type: 'select', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] }],
  _meta: { antigravity: { tier: TIER } },
}

describe('readAcpMetadataCapabilities', () => {
  it('recognises camelCase and snake_case capability envelopes', () => {
    expect(readAcpMetadataCapabilities({
      agentCapabilities: {
        auth: { status: {} },
        sessionCapabilities: { options: {} },
        promptCapabilities: { image: true },
      },
    })).toEqual({ authStatus: true, sessionOptions: true, imageSupported: true })
    expect(readAcpMetadataCapabilities({
      agent_capabilities: {
        auth: { status: {} },
        session_capabilities: { options: {} },
        prompt_capabilities: { image: false },
      },
    })).toEqual({ authStatus: true, sessionOptions: true, imageSupported: false })
    expect(readAcpMetadataCapabilities({ agentCapabilities: { auth: { status: null }, sessionCapabilities: { options: false }, promptCapabilities: {} } }))
      .toEqual({ authStatus: false, sessionOptions: false, imageSupported: undefined })
  })
})

describe('probeAcpMetadata', () => {
  it('reads auth and options passively while retaining the init response unchanged', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: {
        auth: { status: {} },
        sessionCapabilities: { options: {} },
        promptCapabilities: { image: true },
      },
      authMethods: [{ id: 'oauth-personal' }],
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') return { state: 'authenticated', accounts: [{ label: 'Private', email: 'secret@example.com' }] }
      if (method === 'session/options') return { configOptions: [{ id: 'model' }], _meta: { antigravity: { tier: TIER } } }
      throw new Error(`unexpected ${method}`)
    })

    const result = await probeAcpMetadata(client, undefined, 'auth')

    expect(result.init).toBe(init)
    expect(result.authState).toBe('authenticated')
    expect(result.imageSupported).toBe(true)
    expect(result.session).toEqual({ configOptions: [{ id: 'model' }], _meta: { antigravity: { tier: TIER } } })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/options'])
    expect(request.mock.calls[1][1]).toEqual({})
    expect(request.mock.calls[2][1]).toEqual({ cwd: process.cwd() })
    expect(request.mock.calls[2][1]).not.toHaveProperty('mcpServers')
    const rendered = JSON.stringify(result)
    expect(rendered).not.toContain('secret@example.com')
    expect(rendered).not.toContain('accounts')
  })

  it('keeps passive auth independent of a session when session/options is unsupported', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, promptCapabilities: { image: false } },
      authMethods: [{ id: 'oauth-personal' }],
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') return { state: 'not_required' }
      throw new Error(`unexpected ${method}`)
    })

    const result = await probeAcpMetadata(client, undefined, 'auth')

    expect(result).toMatchObject({ init, session: undefined, authState: 'not_required', imageSupported: false })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status'])
  })

  it('stops before options or session/new when auth/status explicitly reports unauthenticated', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
      authMethods: [{ id: 'oauth-personal' }],
    }
    for (const mode of ['auth', 'catalog'] as const) {
      const { client, request } = fakeClient((method) => {
        if (method === 'initialize') return init
        if (method === 'auth/status') return { state: 'unauthenticated', accounts: [{ email: 'private@example.com' }] }
        throw new Error(`unexpected ${method}`)
      })

      const result = await probeAcpMetadata(client, undefined, mode)

      expect(result).toMatchObject({ init, session: undefined, authState: 'unauthenticated' })
      expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status'])
      expect(JSON.stringify(result)).not.toContain('private@example.com')
    }
  })

  it('falls back to one initialize and one disposable session for an old server', async () => {
    const init = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'session/new') return LEGACY_SESSION
      if (method === 'session/close') return {}
      throw new Error(`unexpected ${method}`)
    }, { alive: true, close: true })

    const result = await probeAcpMetadata(client, undefined, 'catalog')

    expect(result).toMatchObject({ init, session: LEGACY_SESSION })
    expect(result.imageSupported).toBeUndefined()
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'session/new', 'session/close'])
    expect(request.mock.calls.filter(([method]) => method === 'initialize')).toHaveLength(1)
    expect(request.mock.calls[1][1]).toEqual({ cwd: process.cwd(), mcpServers: [] })
  })

  it('falls back once for catalog when auth is passive but session/options is unsupported', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, promptCapabilities: { image: true } },
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') return { state: 'authenticated' }
      if (method === 'session/new') return LEGACY_SESSION
      throw new Error(`unexpected ${method}`)
    })

    const result = await probeAcpMetadata(client, undefined, 'catalog')

    expect(result).toMatchObject({ init, session: LEGACY_SESSION, authState: 'authenticated', imageSupported: true })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/new'])
  })

  it('treats method-not-found from advertised auth/status as a reason to use the legacy probe', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') throw new AcpError('Method not found', -32601)
      if (method === 'session/new') return LEGACY_SESSION
      throw new Error(`unexpected ${method}`)
    })

    const result = await probeAcpMetadata(client, undefined, 'auth')

    expect(result.session).toEqual(LEGACY_SESSION)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/new'])
    expect(request.mock.calls.filter(([method]) => method === 'initialize')).toHaveLength(1)
  })

  it('treats method-not-found from advertised session/options as a reason to use the legacy probe', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') return { state: 'authenticated' }
      if (method === 'session/options') throw new AcpError('Method not found', -32601)
      if (method === 'session/new') return LEGACY_SESSION
      throw new Error(`unexpected ${method}`)
    })

    const result = await probeAcpMetadata(client, undefined, 'catalog')

    expect(result.session).toEqual(LEGACY_SESSION)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/options', 'session/new'])
    expect(request.mock.calls.filter(([method]) => method === 'initialize')).toHaveLength(1)
  })

  it('uses the legacy probe when auth/status is supported but its state is not conclusive', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') return { state: 'future_state' }
      if (method === 'session/new') return LEGACY_SESSION
      throw new Error(`unexpected ${method}`)
    })

    const result = await probeAcpMetadata(client, undefined, 'auth')

    expect(result.session).toEqual(LEGACY_SESSION)
    expect(result.authState).toBe('unknown')
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/new'])
  })

  it('propagates a real transport failure instead of opening a legacy session', async () => {
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') return { state: 'authenticated' }
      if (method === 'session/options') throw new Error('transport lost')
      throw new Error(`unexpected ${method}`)
    })

    await expect(probeAcpMetadata(client, undefined, 'catalog')).rejects.toThrow('transport lost')
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/options'])
  })

  it('does not initialize or open when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const { client, request } = fakeClient(() => { throw new Error('no request expected') })

    await expect(probeAcpMetadata(client, controller.signal, 'catalog')).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).not.toHaveBeenCalled()
  })

  it('does not continue to options or session/new when aborted during auth/status', async () => {
    const controller = new AbortController()
    const init = {
      protocolVersion: 1,
      agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
    }
    const { client, request } = fakeClient((method) => {
      if (method === 'initialize') return init
      if (method === 'auth/status') {
        controller.abort()
        return { state: 'authenticated' }
      }
      throw new Error(`unexpected ${method}`)
    })

    await expect(probeAcpMetadata(client, controller.signal, 'catalog')).rejects.toMatchObject({ name: 'AbortError' })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status'])
  })
})
