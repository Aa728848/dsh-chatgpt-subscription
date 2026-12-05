import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPublicKey, verify, type JsonWebKey } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  newCodeartsDpopKey, signCodeartsDpopProof,
} from '../../../src/host/providers/codearts/dpop.ts'
import { signCodeartsRequest } from '../../../src/host/providers/codearts/signer.ts'
import {
  exchangeCodeartsAuthorizationCode, refreshCodeartsToken, startCodeartsLogin, type CodeartsOAuthToken,
} from '../../../src/host/providers/codearts/oauth.ts'
import {
  CodeartsCredentialStore, CodeartsSettingsStore, defaultCodeartsSettings, mergeCodeartsSettings,
  parseCodeartsCredentials, parseCodeartsSettings, type CodeartsCredentials,
} from '../../../src/host/providers/codearts/token-store.ts'
import {
  CODEARTS_FALLBACK_MODELS, catalogModelOptions, parseCodeartsCatalogSnapshot,
} from '../../../src/host/providers/codearts/catalog.ts'
import { codeartsCreditQuota, parseCodeartsCredits } from '../../../src/host/providers/codearts/credits.ts'
import { codeartsPoolIdentity, parseCodeartsPoolData } from '../../../src/host/providers/codearts/account-pool.ts'
import { codeartsSessionHeaders, codeartsUpstreamSessionId, fetchSignedCodearts } from '../../../src/host/providers/codearts/http.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) await fs.unlink(path.join(dir, name)).catch(() => undefined)
    await fs.rmdir(dir).catch(() => undefined)
  }
})

class MemoryBackend implements CredentialStore<CodeartsCredentials> {
  value: CodeartsCredentials | null = null
  async load() { return this.value }
  async save(value: CodeartsCredentials) { this.value = value }
  async clear() { this.value = null }
}

function credentials(overrides: Partial<CodeartsCredentials> = {}): CodeartsCredentials {
  return {
    userId: 'user-1', userName: 'Alice', domainId: 'domain-1', securityToken: 'sts-token',
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', expiration: '2099-01-01T00:00:00Z',
    refreshToken: 'refresh-1', clientId: 'codearts-agent', dpopPrivateKey: newCodeartsDpopKey(),
    authenticatedAt: 1, ...overrides,
  }
}

describe('CodeArts DPoP and Huawei signature', () => {
  it('emits a verifiable ES256 DPoP proof bound to the token endpoint', () => {
    const jwk = newCodeartsDpopKey()
    const proof = signCodeartsDpopProof(jwk, 'https://sts.example/v1/oauth2/tokens', { now: 1_700_000_000_000, jti: 'fixed' })
    const [headerPart, payloadPart, signaturePart] = proof.split('.')
    const header = JSON.parse(Buffer.from(headerPart!, 'base64url').toString('utf8')) as Record<string, unknown>
    const payload = JSON.parse(Buffer.from(payloadPart!, 'base64url').toString('utf8')) as Record<string, unknown>
    expect(header).toMatchObject({ alg: 'ES256', typ: 'dpop+jwt', jwk: { kty: 'EC', crv: 'P-256' } })
    expect(payload).toMatchObject({ htm: 'POST', htu: 'https://sts.example/v1/oauth2/tokens', jti: 'fixed' })
    const publicJwk = header.jwk as JsonWebKey
    const publicKey = createPublicKey({ key: publicJwk, format: 'jwk' })
    expect(verify('sha256', Buffer.from(headerPart + '.' + payloadPart), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signaturePart!, 'base64url'))).toBe(true)
  })
  it('signs the exact request and changes the signature when the secret changes', () => {
    const body = Buffer.from(JSON.stringify({ hello: 'world' }))
    const make = (secret: string) => {
      const request = new Request('https://snap.example/api/v2/chat/completions?b=2&a=1', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-auth-token': 'token' }, body,
      })
      signCodeartsRequest(request, body, { accessKeyId: 'AKID', secretAccessKey: secret, securityToken: 'sts' }, new Date('2026-01-02T03:04:05Z'))
      return request.headers.get('authorization') ?? ''
    }
    const first = make('secret-a')
    expect(first).toMatch(/^SDK-HMAC-SHA256 Access=AKID, SignedHeaders=.*host.*, Signature=[0-9a-f]{64}$/)
    expect(first).toContain('x-security-token')
    expect(first).not.toBe(make('secret-b'))
  })
})

describe('CodeArts signed transport', () => {
  it('reuses one stable upstream session id per account', () => {
    const first = codeartsUpstreamSessionId(credentials())
    expect(first).toMatch(/^ses_[0-9a-f]{16}$/)
    expect(codeartsUpstreamSessionId(credentials())).toBe(first)
    expect(codeartsUpstreamSessionId(credentials({ userId: 'user-2' }))).not.toBe(first)
    expect(codeartsSessionHeaders(credentials())).toEqual({ 'x-ot-session-id': first, 'user-session-id': first })
  })
  it('hands the host fetch a URL and plain init, never a Request object', async () => {
    let seenInput: RequestInfo | URL | undefined
    let seenInit: RequestInit | undefined
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenInput = input
      seenInit = init
      return Response.json({ ok: true })
    }) as typeof fetch
    const url = 'https://snap.example/api/v2/chat/completions'
    await fetchSignedCodearts(credentials(), url, { method: 'POST', body: '{"hello":"world"}', fetchFn })
    expect(seenInput).toBe(url)
    expect(seenInput).not.toBeInstanceOf(Request)
    expect(seenInit?.method).toBe('POST')
    const headers = seenInit?.headers as Record<string, string>
    expect(headers.authorization).toMatch(/^SDK-HMAC-SHA256 Access=AKIDEXAMPLE, SignedHeaders=.*host.*x-ot-session-id.*, Signature=[0-9a-f]{64}$/)
    expect(headers['x-ot-session-id']).toBe(codeartsUpstreamSessionId(credentials()))
    expect(Buffer.from(seenInit?.body as Uint8Array).toString('utf8')).toBe('{"hello":"world"}')
  })
})

describe('CodeArts OAuth token exchange', () => {
  it('reads nested STS credentials and preserves a rotated refresh token', async () => {
    const jwk = newCodeartsDpopKey()
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(init?.body)).toContain('grant_type=authorization_code')
      expect(String(init?.body)).toContain('code_verifier=verifier')
      expect(new Headers(init?.headers).get('DPoP')).toBeTruthy()
      return new Response(JSON.stringify({
        user_id: 'u1', user_name: 'Alice', domain_id: 'd1', refresh_token: 'r1',
        credentials: { security_token: 's1', access_key_id: 'ak1', secret_access_key: 'sk1', expiration: '2026-01-01T00:00:00Z' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const token = await exchangeCodeartsAuthorizationCode(
      { clientId: 'codearts-agent', portal: 'https://portal.example', stsHost: 'https://sts.example' },
      'code', 'verifier', 12345, jwk, { fetchFn },
    )
    expect(token).toMatchObject({ userId: 'u1', userName: 'Alice', securityToken: 's1', accessKeyId: 'ak1', refreshToken: 'r1' })
    expect(token.dpopPrivateKey).toEqual(jwk)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
  it('completes the local callback flow and cancels without leaving a waiting promise', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      refresh_token: 'r-local', credentials: { security_token: 's-local', access_key_id: 'ak-local', secret_access_key: 'sk-local', expiration: '2027-01-01T00:00:00Z' },
    }), { status: 200 })) as typeof fetch
    const flow = await startCodeartsLogin({
      config: { clientId: 'codearts-agent', portal: 'https://portal.example', stsHost: 'https://sts.example' },
      fetchFn, timeoutMs: 5_000,
    })
    expect(flow.url).toContain('code_challenge=')
    expect(flow.submitCallbackUrl('not-a-url')).toMatchObject({ ok: false })
    expect(flow.submitCallbackUrl('http://127.0.0.1:' + flow.port + '/oauth/callback?code=local-code')).toEqual({ ok: true })
    await expect(flow.promise).resolves.toMatchObject({ securityToken: 's-local', refreshToken: 'r-local' })
    const cancelled = await startCodeartsLogin({ timeoutMs: 5_000 })
    cancelled.close()
    await expect(cancelled.promise).rejects.toThrow(/cancelled/)
  })
  it('rejects a 200 response with no temporary AK/SK and keeps the old refresh token on rotation', async () => {
    const base = credentials()
    const noCredentials = vi.fn(async () => new Response(JSON.stringify({ refresh_token: 'r2', credentials: {} }), { status: 200 })) as typeof fetch
    await expect(exchangeCodeartsAuthorizationCode(
      { clientId: 'codearts-agent', portal: 'https://portal.example', stsHost: 'https://sts.example' },
      'code', 'verifier', 1, base.dpopPrivateKey, { fetchFn: noCredentials },
    )).rejects.toThrow(/temporary AK\/SK|security token/)
    const refreshed = vi.fn(async () => new Response(JSON.stringify({
      credentials: { security_token: 's2', access_key_id: 'ak2', secret_access_key: 'sk2', expiration: '2027-01-01T00:00:00Z' },
    }), { status: 200 })) as typeof fetch
    const token = await refreshCodeartsToken(base, { fetchFn: refreshed })
    expect(token.refreshToken).toBe(base.refreshToken)
    expect(token.securityToken).toBe('s2')
  })
})

describe('CodeArts credentials, settings and pool', () => {
  it('requires every STS field and keeps the DPoP key with the credential', () => {
    expect(parseCodeartsCredentials(credentials())).toMatchObject({ userId: 'user-1', accessKeyId: 'AKIDEXAMPLE' })
    expect(() => parseCodeartsCredentials({ ...credentials(), accessKeyId: '' })).toThrow()
    expect(() => parseCodeartsCredentials({ ...credentials(), dpopPrivateKey: { kty: 'EC' } })).toThrow()
  })
  it('round-trips an encrypted credential without exposing it in the path description', async () => {
    const backend = new MemoryBackend()
    const store = new CodeartsCredentialStore('/tmp/codearts-test', backend)
    await store.write(credentials())
    expect((await store.read())?.accessKeyId).toBe('AKIDEXAMPLE')
    expect(store.path()).not.toContain('AKIDEXAMPLE')
  })
  it('distinguishes an unset model selection from all-off and restores null overrides', () => {
    expect(parseCodeartsSettings({}).enabledModelIds).toBeNull()
    expect(parseCodeartsSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    const next = mergeCodeartsSettings(
      { ...defaultCodeartsSettings(), contextWindowOverrides: { 'GLM-5.2': 256_000 } },
      { contextWindowOverrides: { 'GLM-5.2': null }, defaultReasoningEffort: 'high' },
    )
    expect(next.contextWindowOverrides).toEqual({})
    expect(next.defaultReasoningEffort).toBe('high')
  })
  it('round-trips the production settings writer, including explicit all-off', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codearts-settings-')); dirs.push(dir)
    const file = path.join(dir, 'settings.json')
    const store = new CodeartsSettingsStore(file)
    await store.updateSettings({ enabledModelIds: [], defaultReasoningEffort: 'max' })
    const restarted = new CodeartsSettingsStore(file)
    expect(await restarted.read()).toMatchObject({ enabledModelIds: [], defaultReasoningEffort: 'max' })
  })
  it('deduplicates by upstream identity and drops broken rows instead of the whole pool', () => {
    expect(codeartsPoolIdentity(credentials())).toBe('cn-north-4:user-1')
    const parsed = parseCodeartsPoolData({
      version: 1, rotationStrategy: 'round-robin',
      accounts: [
        { id: 'a', alias: 'A', credentials: credentials(), addedAt: 1, isPrimary: true },
        { id: 'broken', alias: 'B', credentials: { securityToken: '' }, addedAt: 2 },
      ],
    })
    expect(parsed.accounts).toHaveLength(1)
    expect(parsed.rotationStrategy).toBe('round-robin')
  })
})

describe('CodeArts catalog and credit accounting', () => {
  it('never lets a fallback table disappear behind a live whitelist on a cold start', () => {
    expect(catalogModelOptions(CODEARTS_FALLBACK_MODELS, { enabledModelIds: ['GLM-5.2'] }, false).every(model => model.enabled)).toBe(true)
    expect(catalogModelOptions(CODEARTS_FALLBACK_MODELS, { enabledModelIds: [] }, false).every(model => model.enabled)).toBe(false)
    expect(catalogModelOptions(CODEARTS_FALLBACK_MODELS, { enabledModelIds: ['GLM-5.2'] }, true).filter(model => model.enabled).map(model => model.id)).toEqual(['GLM-5.2'])
    expect(catalogModelOptions(CODEARTS_FALLBACK_MODELS, { enabledModelIds: ['retired-id'] }, true).every(model => model.enabled)).toBe(true)
  })
  it('keeps the bare V4.1 Flash alias on its 131K text budget', () => {
    const model = CODEARTS_FALLBACK_MODELS.find(entry => entry.id === 'deepseek-v4.1-flash')
    expect(model).toMatchObject({ contextWindow: 131_072, maxOutputTokens: 65_536, supportsImages: false })
  })
  it('round-trips the snapshot codec and rejects an empty document', () => {
    const options = catalogModelOptions(CODEARTS_FALLBACK_MODELS)
    const snapshot = options.map(model => ({
      id: model.id, name: model.name, contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens,
      supportsImages: model.supportsImages, reasoningEfforts: model.reasoningEfforts, ratio: model.ratio, benefit: model.benefit,
      contextKnown: true, maxOutputKnown: true,
    }))
    expect(parseCodeartsCatalogSnapshot(snapshot)?.map(model => model.id)).toEqual(options.map(model => model.id))
    expect(parseCodeartsCatalogSnapshot([])).toBeUndefined()
  })
  it('treats an absent or zero total as unknown quota, never as 0% used', () => {
    const snapshot = parseCodeartsCredits({
      package: { package_name_cn: '专业版' }, end_date: '2026-12-31',
      metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 100, package_credit_used: 25, package_credit_remain: 75 }],
    })
    expect(snapshot).toMatchObject({ planName: '专业版', total: 100, used: 25, remain: 75 })
    expect(codeartsCreditQuota(snapshot!)?.windows[0]).toMatchObject({ label: '积分', usedPercent: 25 })
    const zero = parseCodeartsCredits({ metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 0, package_credit_used: 0 }] })
    expect(codeartsCreditQuota(zero!)).toBeUndefined()
    expect(parseCodeartsCredits({ metrics: [] })).toBeUndefined()
  })
})

