import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CODEX_UPSTREAM_VERSION } from '../../../src/compat.ts'
import {
  CODEX_CLIENT_VERSION_DEFAULT,
  CODEX_CLIENT_VERSION_ENV,
  CODEX_VERIFIED_CLI_VERSIONS,
  CodexClientVersionConfigurationError,
  CodexClientVersionResolver,
  parseCodexClientVersion,
  serializeCodexClientVersion,
} from '../../../src/host/providers/codex-chatgpt/client-version.ts'

const file = async (): Promise<string> => path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-version-')), 'client-version.json')
const registry = (version: unknown, ok = true): typeof fetch => vi.fn(async () => new Response(JSON.stringify({ version }), { status: ok ? 200 : 503 })) as unknown as typeof fetch

describe('CodexClientVersionResolver', () => {
  it('defaults to the source-verified 0.177.4 release', () => {
    expect(CODEX_UPSTREAM_VERSION).toBe('0.177.4')
    expect(CODEX_CLIENT_VERSION_DEFAULT).toBe('0.177.4')
    expect(CODEX_VERIFIED_CLI_VERSIONS).toContain('0.177.4')
  })
  it('persists and adopts a verified npm latest', async () => {
    const target = await file()
    const resolver = new CodexClientVersionResolver({ fetchFn: registry('0.177.4'), filePath: target, env: {}, now: () => 1000 })
    expect(await resolver.refresh({ force: true })).toEqual({ value: '0.177.4', source: 'npm', fetchedAt: 1000, pending: null })
    expect(parseCodexClientVersion(JSON.parse(await fs.readFile(target, 'utf8')))).toEqual({ version: '0.177.4', fetchedAt: 1000 })
  })
  it('ignores a version that was not source-verified', async () => {
    const target = await file()
    const resolver = new CodexClientVersionResolver({ fetchFn: registry('9.9.9'), filePath: target, env: {} })
    expect(await resolver.refresh({ force: true })).toMatchObject({ value: '0.177.4', source: 'default', pending: null })
    await expect(fs.access(target)).rejects.toThrow()
  })
  it('lets an explicit env pin win and rejects malformed pins', async () => {
    const resolver = new CodexClientVersionResolver({ filePath: await file(), env: { [CODEX_CLIENT_VERSION_ENV]: '0.177.4' } })
    expect(resolver.current()).toEqual({ value: '0.177.4', source: 'env', fetchedAt: null, pending: null })
    expect(() => new CodexClientVersionResolver({ filePath: '/x', env: { [CODEX_CLIENT_VERSION_ENV]: 'latest' } }).current()).toThrow(CodexClientVersionConfigurationError)
  })
  it('keeps the active version until the line is idle, then adopts a pending verified candidate', async () => {
    let clock = 1000
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ version: '0.177.4' }), { status: 200 })) as unknown as typeof fetch
    const resolver = new CodexClientVersionResolver({ profiles: ['0.177.4', '0.177.5'], fetchFn, filePath: await file(), env: {}, now: () => clock })
    await resolver.refresh({ force: true })
    resolver.noteActivity()
    ;(fetchFn as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => new Response(JSON.stringify({ version: '0.177.5' }), { status: 200 }))
    await resolver.refresh({ force: true })
    clock += 4 * 60_000
    expect(resolver.current()).toMatchObject({ value: '0.177.4', pending: '0.177.5' })
    clock += 60_000
    expect(resolver.current()).toMatchObject({ value: '0.177.5', pending: null })
  })
  it('keeps the cached verified version when the registry is unreachable', async () => {
    const target = await file()
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, serializeCodexClientVersion({ version: '0.177.4', fetchedAt: 5 }), 'utf8')
    const resolver = new CodexClientVersionResolver({ fetchFn: vi.fn(async () => { throw new Error('offline') }) as unknown as typeof fetch, filePath: target, env: {} })
    await resolver.warm()
    expect(resolver.current()).toMatchObject({ value: '0.177.4', source: 'cached', fetchedAt: 5, pending: null })
  })
})
