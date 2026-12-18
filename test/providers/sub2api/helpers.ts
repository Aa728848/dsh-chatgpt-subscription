import * as zlib from 'node:zlib'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import type { Sub2ApiPoolAccount } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import type { Sub2ApiPoolCredentials, Sub2ApiSettings } from '../../../src/host/providers/sub2api/token-store.ts'
import type { Sub2ApiStatusDto } from '../../../src/shared/sub2api-contracts.ts'

export const BASE_URL = 'https://sub2api.example.com'

export function credentials(apiKey = 'sk_test', baseUrl = BASE_URL): Sub2ApiPoolCredentials {
  return { apiKey, authenticatedAt: 1_700_000_000_000, baseUrl, protocol: 'chat' }
}

export function modelEntry(overrides: Partial<Sub2ApiModelEntry> = {}): Sub2ApiModelEntry {
  return { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', vendor: 'anthropic', protocol: 'messages', contextWindow: 200_000, maxOutputTokens: 32_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null, ...overrides }
}

export function settings(overrides: Partial<Sub2ApiSettings> = {}): Sub2ApiSettings {
  return { enabled: true, protocol: 'auto', accountProtocols: {}, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageModel: null, imageTools: false, ...overrides }
}

export function memoryBackend(initial?: PoolData<Sub2ApiPoolAccount>): CredentialStore<PoolData<Sub2ApiPoolAccount>> & { data: PoolData<Sub2ApiPoolAccount> | null } {
  const holder: { data: PoolData<Sub2ApiPoolAccount> | null } = { data: initial ?? null }
  return {
    data: holder.data,
    async load() { return holder.data },
    async save(value) { holder.data = structuredClone(value); (this as { data: PoolData<Sub2ApiPoolAccount> | null }).data = holder.data },
    async clear() { holder.data = null; (this as { data: PoolData<Sub2ApiPoolAccount> | null }).data = null },
  }
}

export function requestBodyText(body: unknown): string {
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return zlib.zstdDecompressSync(body).toString('utf8')
  throw new Error('Unexpected request body type')
}

export function sse(lines: readonly string[]): Response {
  return new Response(lines.map(line => 'data: ' + line + '\n\n').join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

export function webStatus(overrides: Partial<Sub2ApiStatusDto> = {}): Sub2ApiStatusDto {
  return {
    providerId: 'sub2api',
    enabled: true,
    authenticated: true,
    storagePath: 'DPAPI: sub2api-pool.json',
    accounts: [{ id: 'acc_1', alias: '主力账号', isPrimary: true, baseUrl: BASE_URL, protocol: 'auto' }],
    activeAccountId: 'acc_1',
    rotationStrategy: 'sticky',
    protocol: 'auto',
    accountProtocols: {},
    accountVideoRead: {},
    models: [{
      id: 'claude-sonnet-5', name: 'Claude Sonnet 5', protocol: 'messages', hint: '200K · text+image · anthropic', enabled: true,
      contextWindow: 200_000, defaultContextWindow: 200_000, maxOutputTokens: 32_000, supportsImages: true, vendor: 'anthropic',
      reasoningEfforts: [], defaultReasoningEffort: null,
    }],
    imageModel: null,
    imageTools: false,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    catalog: { state: 'ready', fetchedAt: 1_700_000_000_000, error: null, count: 1 },
    cacheStats: { requests: 2, inputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 12, lastAt: 1_700_000_000_000 },
    serving: true,
    conflict: null,
    ...overrides,
  }
}
