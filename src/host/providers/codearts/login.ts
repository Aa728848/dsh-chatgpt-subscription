/** Process-local OAuth flow state for the CodeArts settings card. */
import { randomBytes } from 'node:crypto'
import type { CodeartsLoginFlowStatus } from '../../../shared/codearts-contracts.ts'
import { CodeartsAccountPool } from './account-pool.ts'
import { CodeartsCatalogManager } from './catalog.ts'
import { readCodeartsCredits } from './credits.ts'
import { credentialsFromOAuth, CodeartsCredentialStore } from './token-store.ts'
import { startCodeartsLogin, type CodeartsLoginSession } from './oauth.ts'
import { PROVIDER_ID } from './types.ts'

export interface CodeartsLoginManagerOptions {
  fetchFn?: typeof fetch
  onCatalogChanged?: () => void
}

export class CodeartsLoginManager {
  private readonly pool: CodeartsAccountPool
  private readonly catalog: CodeartsCatalogManager
  private readonly store: CodeartsCredentialStore
  private readonly options: CodeartsLoginManagerOptions
  private session: CodeartsLoginSession | undefined
  private controller: AbortController | undefined
  private current: CodeartsLoginFlowStatus = { status: 'idle' }
  constructor(pool: CodeartsAccountPool, catalog: CodeartsCatalogManager, store: CodeartsCredentialStore, options: CodeartsLoginManagerOptions = {}) {
    this.pool = pool; this.catalog = catalog; this.store = store; this.options = options
  }
  status(): CodeartsLoginFlowStatus { return { ...this.current } }
  async start(): Promise<CodeartsLoginFlowStatus> {
    this.cancel()
    const flowId = randomBytes(8).toString('hex')
    const controller = new AbortController()
    this.controller = controller
    const pending = await startCodeartsLogin({
      ...(this.options.fetchFn === undefined ? {} : { fetchFn: this.options.fetchFn }),
      signal: controller.signal,
    })
    this.session = pending
    this.current = {
      status: 'pending', flowId, authorizeUrl: pending.url, startedAt: Date.now(), expiresAt: pending.expiresAt,
    }
    void pending.promise.then(async token => {
      if (this.session !== pending) return
      try {
        const credentials = credentialsFromOAuth(token)
        const account = await this.pool.addAccount(credentials)
        try { await this.store.write(credentials) } catch { /* the pool is the authority */ }
        await this.catalog.refresh(credentials, { force: true }).catch(() => undefined)
        await readCodeartsCredits(account.id, credentials, { fetchFn: this.options.fetchFn, force: true }).catch(() => undefined)
        this.current = {
          status: 'complete', flowId, completedAt: Date.now(), accountId: account.id,
          ...(token.userName === '' ? {} : { userName: token.userName }),
        }
        this.options.onCatalogChanged?.()
      } catch (error) {
        this.current = { status: 'error', flowId, error: error instanceof Error ? error.message : String(error), retryable: true }
      } finally {
        this.session = undefined
        this.controller = undefined
      }
    }, error => {
      if (this.session !== pending) return
      this.session = undefined
      this.controller = undefined
      if (controller.signal.aborted) return
      this.current = {
        status: 'error', flowId, error: error instanceof Error ? error.message : String(error), retryable: true,
      }
    })
    return this.status()
  }
  cancel(): boolean {
    const had = this.session !== undefined
    this.controller?.abort()
    this.session?.close()
    this.session = undefined
    this.controller = undefined
    if (had) this.current = { status: 'idle' }
    return had
  }
  submitCallbackUrl(value: string): { ok: true } | { ok: false; error: string } {
    if (this.session === undefined) return { ok: false, error: '当前没有等待回调的登录流程。' }
    return this.session.submitCallbackUrl(value)
  }
  dispose(): void { this.cancel() }
}

export { PROVIDER_ID }

