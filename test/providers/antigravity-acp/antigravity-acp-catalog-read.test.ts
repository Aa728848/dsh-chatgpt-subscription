/**
 * The catalogue reader against a scripted ACP server. The shape that matters here is the server's own
 * nesting: the tier-suffixed ids live under `models.availableModels`, while
 * `session/set_config_option` takes the base ids from `configOptions[model].options`. Reading the
 * wrong one is not an error anywhere - it just produces models with an empty thinking ladder, which is
 * exactly the failure this test pins.
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpCatalog, CATALOG_TIMEOUT_MS, readCatalogFrom } from '../../../src/host/providers/antigravity-acp/catalog.ts'
import { AcpClient } from '../../../src/host/providers/antigravity-acp/acp-client.ts'

const SERVER = `
let buffer = ''
process.stdin.setEncoding('utf8')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const request = JSON.parse(line)
    if (request.method === 'initialize') { reply(request.id, { protocolVersion: 1, authMethods: [] }); continue }
    if (request.method === 'session/new') {
      reply(request.id, {
        sessionId: 's1',
        models: { availableModels: [
          { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
          { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
          { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
          { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        ] },
        configOptions: [
          { id: 'model', type: 'select', options: [
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
          ] },
          { id: 'thought_level', type: 'select', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
        ],
        _meta: { antigravity: { tier: { id: 't', name: 'Google AI Ultra' } } },
      })
      continue
    }
    reply(request.id, {})
  }
})
`

describe('readCatalogFrom', () => {
  it('reads the nested tier list and collapses it against the model option', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-catalog-read-'))
    const server = join(dir, 'server.mjs')
    writeFileSync(server, SERVER, 'utf8')
    const client = new AcpClient({ command: process.execPath, args: [server], cwd: process.cwd() })
    try {
      const read = await readCatalogFrom(client)
      expect(read.models).toEqual([
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
        { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [] },
      ])
      expect(read.tier).toEqual({ id: 't', name: 'Google AI Ultra' })
    } finally {
      await client.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never starts interactive authentication from a passive catalogue read', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'google' }] }
      if (method === 'session/new') throw new Error('authentication required')
      return {}
    })
    const client = { request } as unknown as AcpClient

    await expect(readCatalogFrom(client)).rejects.toThrow('authentication required')
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'session/new'])
  })

  it('reads auth status and session options without creating a session', async () => {
    const request = vi.fn(async (method: string, _params: unknown) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: {
            auth: { status: {} },
            sessionCapabilities: { options: {} },
            promptCapabilities: { image: true },
          },
          authMethods: [{ id: 'oauth-personal' }],
        }
      }
      if (method === 'auth/status') {
        return { state: 'authenticated', accounts: [{ label: 'Private', email: 'secret@example.com' }] }
      }
      if (method === 'session/options') {
        return {
          configOptions: [
            { id: 'model', type: 'select', options: [
              { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
            ] },
            { id: 'thought_level', type: 'select', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
          ],
          models: { availableModels: [
            { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
            { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
            { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
          ] },
          _meta: { antigravity: { tier: { id: 't', name: 'Google AI Ultra' } } },
        }
      }
      throw new Error(`unexpected ${method}`)
    })
    const client = { request } as unknown as AcpClient

    const read = await readCatalogFrom(client)

    expect(read).toEqual({
      models: [
        { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
        { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [] },
      ],
      tier: { id: 't', name: 'Google AI Ultra' },
      imageSupported: true,
    })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/options'])
    expect(request.mock.calls[2][1]).toEqual({ cwd: process.cwd() })
    expect(request.mock.calls[2][1]).not.toHaveProperty('mcpServers')
    expect(JSON.stringify(read)).not.toContain('secret@example.com')
  })

  it('reads snake-case passive capabilities without inventing an effort ladder for a base model', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agent_capabilities: {
            auth: { status: {} },
            session_capabilities: { options: {} },
            prompt_capabilities: { image: false },
          },
        }
      }
      if (method === 'auth/status') return { state: 'authenticated' }
      if (method === 'session/options') {
        return {
          configOptions: [
            { id: 'model', type: 'select', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
            { id: 'thought_level', type: 'select', options: [{ value: 'low' }, { value: 'high' }] },
          ],
          _meta: { antigravity: { tier: { id: 't', name: 'Google AI Ultra' } } },
        }
      }
      throw new Error(`unexpected ${method}`)
    })
    const client = { request } as unknown as AcpClient

    const read = await readCatalogFrom(client)

    expect(read).toEqual({
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: [] }],
      tier: { id: 't', name: 'Google AI Ultra' },
      imageSupported: false,
    })
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status', 'session/options'])
  })

  it('does not open a session when the passive auth state is unauthenticated', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { auth: { status: {} }, sessionCapabilities: { options: {} } },
        }
      }
      if (method === 'auth/status') return { state: 'unauthenticated', accounts: [{ email: 'secret@example.com' }] }
      throw new Error(`unexpected ${method}`)
    })
    const client = { request } as unknown as AcpClient

    await expect(readCatalogFrom(client)).rejects.toThrow('Antigravity ACP did not return a session.')
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'auth/status'])
  })

  it('does not initialize or open a session when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const request = vi.fn(async () => { throw new Error('no request expected') })
    const client = { request } as unknown as AcpClient

    await expect(readCatalogFrom(client, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).not.toHaveBeenCalled()
  })

  it('negative-caches a failed read while allowing an explicit refresh', async () => {
    let now = 1_000
    const resolveLaunch = vi.fn(async () => ({ command: 'agy', args: [], version: '1.5.0' }))
    const client = {
      request: vi.fn(async () => { throw new Error('authentication required') }),
      dispose: vi.fn(async () => undefined),
    } as unknown as AcpClient
    const catalog = new AcpCatalog(
      resolveLaunch,
      () => client,
      `offline-negative-cache-${Date.now()}-${Math.random()}`,
      () => now,
    )

    await expect(catalog.read()).resolves.toBeUndefined()
    expect(resolveLaunch).toHaveBeenNthCalledWith(1, { download: false })
    now += 1_000
    await expect(catalog.read()).resolves.toBeUndefined()
    expect(resolveLaunch).toHaveBeenCalledTimes(1)

    now += 300_001
    await catalog.read()
    expect(resolveLaunch).toHaveBeenCalledTimes(2)
    expect(resolveLaunch).toHaveBeenNthCalledWith(2, { download: false })
    await catalog.read({ force: true })
    expect(resolveLaunch).toHaveBeenCalledTimes(3)
    expect(resolveLaunch).toHaveBeenNthCalledWith(3, { download: true })
  })

  it('times out passive executable resolution before it can block model aggregation', async () => {
    vi.useFakeTimers()
    try {
      const resolveLaunch = vi.fn(() => new Promise<never>(() => {}))
      const catalog = new AcpCatalog(
        resolveLaunch,
        () => { throw new Error('a client must not spawn after launch resolution hangs') },
        `hung-launch-${Date.now()}-${Math.random()}`,
      )
      let settled = false
      const reading = catalog.read().finally(() => {
        settled = true
      })

      await vi.waitFor(() => expect(resolveLaunch).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(CATALOG_TIMEOUT_MS)

      expect(settled).toBe(true)
      await expect(reading).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
