/**
 * Shared HTTP error type, payload parsing helpers, and card-driven device-code
 * login state machine for key-and-OAuth lines (`cline-pass` and `opendesign`).
 */

export const DEFAULT_OAUTH_HTTP_TIMEOUT_MS = 30_000
export const DEFAULT_DEVICE_EXPIRES_SECONDS = 300

/** An OAuth token or authorization failure carrying HTTP status and error code facts. */
export class OAuthHttpError extends Error {
  readonly status?: number
  readonly code?: string

  constructor(message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.status = options.status
    this.code = options.code
  }
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function positiveIntSeconds(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function asJsonRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** One device-code login flow, as the settings card renders it. */
export type DeviceLoginStatus = 'idle' | 'pending' | 'complete' | 'failed' | 'cancelled'

export interface DeviceLoginFlow {
  id: string
  status: DeviceLoginStatus
  userCode: string
  verificationUri: string
  expiresAt: number
  intervalSeconds: number
  error: string
  accountAlias: string
}

export interface DeviceLoginDriver<TState, TReady extends object, TCredentials> {
  readonly idPrefix: string
  readonly logTag: string
  readonly expiredMessage: string
  readonly logger?: { warn(message: string, ...args: unknown[]): void }
  notFoundError(message: string): Error
  start(signal?: AbortSignal): Promise<{
    userCode: string
    verificationUri: string
    expiresAt: number
    intervalSeconds: number
    state: TState
  }>
  poll(
    state: TState,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ pending: true; slowDown?: boolean } | ({ pending: false } & TReady)>
  isTerminalPollError(error: unknown): boolean
  finalize(
    state: TState,
    ready: TReady,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TCredentials> | TCredentials
  onLogin(credentials: TCredentials): Promise<void>
  aliasOf(credentials: TCredentials): string
}

/**
 * Single in-memory device-authorization flow driven by `GET /login/status`.
 * Each status call triggers at most one upstream poll once the advertised
 * interval has elapsed, so a host restart never keeps an orphaned poll loop.
 */
export class DeviceLoginManager<TState, TReady extends object, TCredentials> {
  private readonly driver: DeviceLoginDriver<TState, TReady, TCredentials>
  private flow: { dto: DeviceLoginFlow; state: TState; nextPollAt: number; polling: boolean } | null = null
  private sequence = 0

  constructor(driver: DeviceLoginDriver<TState, TReady, TCredentials>) {
    this.driver = driver
  }

  /** Start a new flow, cancelling any previous pending one. */
  async begin({ signal }: { signal?: AbortSignal } = {}): Promise<DeviceLoginFlow> {
    if (this.flow !== null && this.flow.dto.status === 'pending') this.flow.dto.status = 'cancelled'
    const started = await this.driver.start(signal)
    const now = Date.now()
    const flow = {
      dto: {
        id: `${this.driver.idPrefix}-${now.toString(36)}-${(this.sequence += 1)}`,
        status: 'pending' as DeviceLoginStatus,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        expiresAt: started.expiresAt,
        intervalSeconds: started.intervalSeconds,
        error: '',
        accountAlias: '',
      },
      state: started.state,
      nextPollAt: now + started.intervalSeconds * 1000,
      polling: false,
    }
    this.flow = flow
    return { ...flow.dto }
  }

  /** Return the latest flow snapshot, or null when no flow has started in this process. */
  current(): DeviceLoginFlow | null {
    return this.flow === null ? null : { ...this.flow.dto }
  }

  /** Advance the named flow by at most one poll and return its snapshot. */
  async status(id: string, { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<DeviceLoginFlow> {
    const flow = this.flow
    if (flow === null || flow.dto.id !== id) {
      throw this.driver.notFoundError('This sign-in flow is no longer active')
    }
    if (flow.dto.status !== 'pending') return { ...flow.dto }
    if (Date.now() >= flow.dto.expiresAt) {
      flow.dto.status = 'failed'
      flow.dto.error = this.driver.expiredMessage
      return { ...flow.dto }
    }
    if (flow.polling || Date.now() < flow.nextPollAt) return { ...flow.dto }
    flow.polling = true
    const pollOptions = {
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }
    try {
      let result: { pending: true; slowDown?: boolean } | ({ pending: false } & TReady)
      try {
        result = await this.driver.poll(flow.state, pollOptions)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (this.driver.isTerminalPollError(error)) {
          flow.dto.status = 'failed'
          flow.dto.error = message
          return { ...flow.dto }
        }
        // Keep polling on transient transport/5xx errors until the device grant expires.
        flow.nextPollAt = Date.now() + flow.dto.intervalSeconds * 1000
        flow.dto.error = message
        return { ...flow.dto }
      }
      if (result.pending) {
        if (result.slowDown) flow.dto.intervalSeconds += 1
        flow.nextPollAt = Date.now() + flow.dto.intervalSeconds * 1000
        return { ...flow.dto }
      }
      // Guard against cancellation or replacement that landed while polling was in flight.
      if (this.flow !== flow || flow.dto.status !== 'pending') return { ...flow.dto }
      const credentials = await this.driver.finalize(flow.state, result, pollOptions)
      if (this.flow !== flow || flow.dto.status !== 'pending') return { ...flow.dto }
      await this.driver.onLogin(credentials)
      flow.dto.status = 'complete'
      flow.dto.accountAlias = this.driver.aliasOf(credentials)
      return { ...flow.dto }
    } catch (error) {
      flow.dto.status = 'failed'
      flow.dto.error = error instanceof Error ? error.message : String(error)
      this.driver.logger?.warn(`[${this.driver.logTag}] sign-in failed: %s`, flow.dto.error)
      return { ...flow.dto }
    } finally {
      flow.polling = false
    }
  }

  /** Abandon the named pending flow so any late browser confirmation is ignored. */
  cancel(id: string): boolean {
    const flow = this.flow
    if (flow === null || flow.dto.id !== id || flow.dto.status !== 'pending') return false
    flow.dto.status = 'cancelled'
    flow.dto.error = ''
    return true
  }

  /** Mark any pending flow cancelled during teardown. */
  dispose(): void {
    if (this.flow !== null && this.flow.dto.status === 'pending') {
      this.flow.dto.status = 'cancelled'
    }
  }
}
