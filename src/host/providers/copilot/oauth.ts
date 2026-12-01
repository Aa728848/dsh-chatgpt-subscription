import {
  COPILOT_CLIENT_ID,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_DEVICE_TOKEN_URL,
  type CopilotAccountFacts,
  type CopilotQuotaSnapshotWire,
} from './types.ts'
import { readCopilotAccountFacts } from './session-token.ts'
import { t } from '../../common/i18n/index.ts'
import type { CopilotLoginFlowDto } from '../../../shared/copilot-contracts.ts'

/**
 * How many consecutive transport misses the token poll tolerates before the
 * flow fails (magpie `copilot_signin.go:29`, `copilotPollMisses = 5`).
 */
export const COPILOT_MAX_POLL_MISSES = 5

/** Upper bound on "whose account is this" after the token arrived (magpie: 1 min). */
export const COPILOT_FINISH_TIMEOUT_MS = 60_000

/** GitHub's default device-code interval, when the response omits one. */
export const COPILOT_DEFAULT_INTERVAL_MS = 5_000

/** A slow_down answer adds this to the interval, per GitHub's device-flow spec. */
export const COPILOT_SLOW_DOWN_STEP_MS = 5_000

export class CopilotOAuthError extends Error {
  constructor(message: string, readonly cause?: unknown) { super(message); this.name = 'CopilotOAuthError' }
}

/** A device authorization as GitHub handed it over. */
export interface CopilotDeviceAuthorization {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresAt: number
  intervalMs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formFetch(fetchFn: typeof fetch, url: string, form: Record<string, string>): Promise<Response> {
  return fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  })
}

function errorText(status: number, body: unknown): string {
  if (isRecord(body)) {
    const description = typeof body.error_description === 'string' ? body.error_description : ''
    const error = typeof body.error === 'string' ? body.error : ''
    const detail = [error, description].filter(part => part !== '').join(': ')
    if (detail !== '') return detail
  }
  return 'GitHub answered HTTP ' + status
}

/**
 * Ask GitHub for a device code.
 *
 * `scope=read:user` is what magpie requests (copilot_signin.go:81); the
 * entitlement read needs nothing more.
 */
export async function startCopilotDeviceAuthorization(
  fetchFn: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<CopilotDeviceAuthorization> {
  let response: Response
  try {
    response = await formFetch(fetchFn, GITHUB_DEVICE_CODE_URL, { client_id: COPILOT_CLIENT_ID, scope: 'read:user' })
  } catch (error) {
    throw new CopilotOAuthError(t('copilot.githubUnreachable'), error)
  }
  const raw = await response.json().catch((): unknown => null)
  if (!response.ok) throw new CopilotOAuthError(errorText(response.status, raw))
  if (!isRecord(raw)) throw new CopilotOAuthError('GitHub answered with an unreadable device-code payload.')
  const deviceCode = typeof raw.device_code === 'string' ? raw.device_code : ''
  const userCode = typeof raw.user_code === 'string' ? raw.user_code : ''
  if (deviceCode === '' || userCode === '') throw new CopilotOAuthError('GitHub gave no device code.')
  const verificationUri = typeof raw.verification_uri === 'string' && raw.verification_uri !== ''
    ? raw.verification_uri
    : 'https://github.com/login/device'
  const expiresIn = typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) ? raw.expires_in : 900
  const interval = typeof raw.interval === 'number' && Number.isFinite(raw.interval) && raw.interval > 0
    ? raw.interval
    : COPILOT_DEFAULT_INTERVAL_MS / 1000
  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresAt: now + expiresIn * 1000,
    intervalMs: Math.max(1000, Math.round(interval * 1000)),
  }
}

/** One poll's answer, already classified into the states the flow machine knows. */
export type CopilotPollOutcome =
  | { kind: 'pending' }
  | { kind: 'slow-down' }
  | { kind: 'complete'; token: string }
  | { kind: 'failed'; error: string }
  | { kind: 'miss'; error: string }

/**
 * Poll GitHub once for the device token and classify the answer.
 *
 * Kept as a pure step so the state machine (not a timer) owns the decisions:
 * `authorization_pending` is not an error, `slow_down` is an instruction, and a
 * transport failure is a miss that only a run of five turns into a failure.
 */
export async function pollCopilotDeviceToken(
  authorization: CopilotDeviceAuthorization,
  fetchFn: typeof fetch = fetch,
): Promise<CopilotPollOutcome> {
  let response: Response
  try {
    response = await formFetch(fetchFn, GITHUB_DEVICE_TOKEN_URL, {
      client_id: COPILOT_CLIENT_ID,
      device_code: authorization.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })
  } catch (error) {
    return { kind: 'miss', error: error instanceof Error ? error.message : String(error) }
  }
  const raw = await response.json().catch((): unknown => null)
  const record = isRecord(raw) ? raw : {}
  const error = typeof record.error === 'string' ? record.error : ''
  const token = typeof record.access_token === 'string' ? record.access_token : ''
  switch (error) {
    case 'authorization_pending':
      return { kind: 'pending' }
    case 'slow_down':
      return { kind: 'slow-down' }
    case 'expired_token':
      return { kind: 'failed', error: t('copilot.signInExpired') }
    case 'access_denied':
      return { kind: 'failed', error: t('copilot.signInDenied') }
    case '':
      break
    default:
      return { kind: 'failed', error: 'GitHub: ' + errorText(response.status, raw) }
  }
  if (!response.ok) return { kind: 'miss', error: errorText(response.status, raw) }
  if (token === '') return { kind: 'failed', error: 'GitHub answered without a token.' }
  return { kind: 'complete', token }
}

export interface CopilotLoginManagerOptions {
  fetchFn?: typeof fetch
  /** Test seams: the clock and the sleep the polling loop uses. */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onComplete?: (login: string, facts: CopilotAccountFacts) => Promise<void> | void
}

/**
 * The device-flow sign-in, as a state machine the routes and the tests drive.
 *
 * `start()` asks for a code; `step()` performs exactly one poll and advances the
 * state; `run()` is `start()` + a `step`/`sleep` loop for production use.
 * Keeping the loop out of `step` is what makes "pending → complete" and
 * "five misses → error" testable without a timer.
 */
export class CopilotLoginManager {
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly onComplete?: (login: string, facts: CopilotAccountFacts) => Promise<void> | void
  private authorization: CopilotDeviceAuthorization | null = null
  private state: CopilotLoginFlowDto = idleFlow()
  private cancelled = false

  constructor(options: CopilotLoginManagerOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (async (ms: number) => { await new Promise<void>(resolve => { setTimeout(resolve, ms) }) })
    this.onComplete = options.onComplete
  }

  status(): CopilotLoginFlowDto { return { ...this.state } }

  /** Forget a finished flow so the card returns to its resting state. */
  reset(): void {
    this.authorization = null
    this.state = idleFlow()
  }

  cancel(): void {
    this.cancelled = true
    if (this.state.status === 'pending') {
      this.state = { ...idleFlow(), error: null }
    }
  }

  async start(): Promise<CopilotLoginFlowDto> {
    this.cancelled = false
    try {
      this.authorization = await startCopilotDeviceAuthorization(this.fetchFn, this.now())
    } catch (error) {
      this.state = { ...idleFlow(), status: 'error', error: error instanceof Error ? error.message : String(error) }
      return this.status()
    }
    this.state = {
      status: 'pending',
      userCode: this.authorization.userCode,
      verificationUri: this.authorization.verificationUri,
      expiresAt: this.authorization.expiresAt,
      misses: 0,
      login: null,
      plan: null,
      error: null,
    }
    return this.status()
  }

  /** One poll. Never sleeps; the caller decides when the next one happens. */
  async step(): Promise<CopilotLoginFlowDto> {
    const authorization = this.authorization
    if (authorization === null) return this.status()
    if (this.cancelled || this.state.status !== 'pending') return this.status()
    if (this.now() >= authorization.expiresAt) {
      this.state = { ...this.state, status: 'error', error: t('copilot.signInExpired') }
      return this.status()
    }
    const outcome = await pollCopilotDeviceToken(authorization, this.fetchFn)
    switch (outcome.kind) {
      case 'pending':
        this.state = { ...this.state, misses: 0 }
        return this.status()
      case 'slow-down':
        authorization.intervalMs += COPILOT_SLOW_DOWN_STEP_MS
        this.state = { ...this.state, misses: 0 }
        return this.status()
      case 'miss': {
        const misses = this.state.misses + 1
        this.state = { ...this.state, misses, error: misses >= COPILOT_MAX_POLL_MISSES ? outcome.error : null }
        if (misses >= COPILOT_MAX_POLL_MISSES) {
          this.state = { ...this.state, status: 'error', error: outcome.error }
        }
        return this.status()
      }
      case 'failed':
        this.state = { ...this.state, status: 'error', error: outcome.error }
        return this.status()
      case 'complete':
        break
    }
    return await this.finish(outcome.token)
  }

  /**
   * Ask whose account the token is and what plan it carries.
   *
   * Bounded by {@link COPILOT_FINISH_TIMEOUT_MS} because a proxy can hold
   * api.github.com open forever (magpie copilot_signin.go:101).
   */
  private async finish(token: string): Promise<CopilotLoginFlowDto> {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, COPILOT_FINISH_TIMEOUT_MS)
    try {
      const facts = await readCopilotAccountFacts(token, this.fetchFn, controller.signal)
      this.state = {
        ...this.state,
        status: 'complete',
        login: facts.login,
        plan: facts.planLabel,
        error: null,
      }
      if (this.onComplete !== undefined) await this.onComplete(token, facts)
      return this.status()
    } catch (error) {
      const message = controller.signal.aborted
        ? 'GitHub gave the token but did not say whose account it is in time.'
        : error instanceof Error ? error.message : String(error)
      this.state = { ...this.state, status: 'error', error: message }
      return this.status()
    } finally {
      clearTimeout(timer)
    }
  }

  /** Production loop: start, then poll at the interval GitHub asked for. */
  async run(): Promise<CopilotLoginFlowDto> {
    await this.start()
    while (this.state.status === 'pending' && !this.cancelled) {
      const authorization = this.authorization
      if (authorization === null) break
      await this.sleep(authorization.intervalMs)
      if (this.cancelled) break
      await this.step()
    }
    return this.status()
  }
}

/** The resting state: nothing started in THIS process. */
export function idleFlow(): CopilotLoginFlowDto {
  return {
    status: 'idle',
    userCode: null,
    verificationUri: null,
    expiresAt: null,
    misses: 0,
    login: null,
    plan: null,
    error: null,
  }
}

export type { CopilotQuotaSnapshotWire }
