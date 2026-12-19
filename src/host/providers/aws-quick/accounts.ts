import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { VerifiedCredentialStore } from '../../infra/storage/platform-token-store.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'

export interface AwsQuickExternalAccount {
  id: string
  name: string
  outpostUrl: string
  outpostToken: string
}

export interface AwsQuickAccountInput {
  name: string
  outpostUrl: string
  outpostToken: string
}

const MAX_ACCOUNTS = 16

export function normalizeQuickOutpostUrl(value: string): string | null {
  try {
    const url = new URL(value.trim())
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1'
    if (!local || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return null
    url.pathname = url.pathname.replace(/\/+$/, '')
    return url.href.replace(/\/$/, '')
  } catch { return null }
}

export function parseAwsQuickAccounts(value: unknown): AwsQuickExternalAccount[] {
  if (!isRecord(value) || !Array.isArray(value.accounts)) return []
  const seen = new Set<string>(); const out: AwsQuickExternalAccount[] = []
  for (const raw of value.accounts) {
    if (!isRecord(raw) || out.length >= MAX_ACCOUNTS) continue
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : ''
    const outpostUrl = typeof raw.outpostUrl === 'string' ? normalizeQuickOutpostUrl(raw.outpostUrl) : null
    const outpostToken = typeof raw.outpostToken === 'string' ? raw.outpostToken.trim() : ''
    if (!id || !name || !outpostUrl || outpostToken.length < 8 || outpostToken.length > 512 || seen.has(id)) continue
    seen.add(id); out.push({ id, name, outpostUrl, outpostToken })
  }
  return out
}

export function awsQuickAccountsPath(): string { return path.join(dshHomeDir(), 'storages', 'aws-quick-accounts.json') }

/** Additional Quick outposts are separate accounts/services. Their bearer tokens never enter web DTOs or plain settings. */
export class AwsQuickAccountStore {
  private readonly credentials: VerifiedCredentialStore<{ accounts: AwsQuickExternalAccount[] }>
  constructor(filePath = awsQuickAccountsPath(), backend?: CredentialStore<{ accounts: AwsQuickExternalAccount[] }>) {
    this.credentials = new VerifiedCredentialStore({
      filePath, service: 'dsh-chatgpt-subscription.aws-quick-accounts', parse: (value) => ({ accounts: parseAwsQuickAccounts(value) }),
      unsupportedMessage: () => 'AWS Quick account storage requires DPAPI, Keychain, or Secret Service.',
      verifyFailedMessage: () => 'AWS Quick account credentials could not be verified after saving.',
      ...(backend ? { backend } : {}),
    })
  }
  async read(): Promise<AwsQuickExternalAccount[]> { return (await this.credentials.read())?.accounts ?? [] }
  async add(input: AwsQuickAccountInput): Promise<AwsQuickExternalAccount> {
    const name = input.name.trim(); const outpostUrl = normalizeQuickOutpostUrl(input.outpostUrl); const outpostToken = input.outpostToken.trim()
    if (!name || name.length > 80) throw new Error('Account name must be 1–80 characters.')
    if (!outpostUrl) throw new Error('Outpost URL must be a loopback HTTP(S) address without credentials, query, or hash.')
    if (outpostToken.length < 8 || outpostToken.length > 512) throw new Error('Outpost token is missing or invalid.')
    const current = await this.read()
    if (current.length >= MAX_ACCOUNTS) throw new Error('Too many Quick accounts (maximum ' + MAX_ACCOUNTS + ').')
    const account: AwsQuickExternalAccount = { id: randomUUID(), name, outpostUrl, outpostToken }
    await this.credentials.write({ accounts: [...current, account] }); return account
  }
  async remove(id: string): Promise<boolean> {
    const current = await this.read(); const next = current.filter((account) => account.id !== id)
    if (next.length === current.length) return false
    if (next.length === 0) await this.credentials.delete(); else await this.credentials.write({ accounts: next })
    return true
  }
}
