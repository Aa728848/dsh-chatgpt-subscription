/**
 * Sign-in for the Antigravity (ACP) line.
 *
 * This line owns no credentials. The official `agy` process signs itself in,
 * stores its own token in its own store, and refreshes it on its own schedule;
 * what this module can do is *start* that sign-in, forward any authorization
 * URL the official process prints, pipe a pasted authorization code straight
 * to that live process's stdin, and *ask* whether sign-in worked.
 *
 * Two invariants follow:
 *
 * - **Only official `agy` flows are used.** Protocol methods run through ACP
 *   `authenticate`; link/code sign-in and forced re-login (when the server
 *   advertises `terminal-login`) run `agy acp --login` with stdin kept open so
 *   the CLI does not exit immediately on EOF and its printed `https://` URL is
 *   preserved.
 * - **"Signed in" is a probe, not a flag.** There is no local state to read: the
 *   only truthful answer comes from asking the agent to create a session, which
 *   is what {@link probeAuth} does.
 *
 * @module dsh-chatgpt-subscription/host/antigravity-acp/login
 */

import { spawn } from 'node:child_process'
import { AcpClient } from './acp-client.ts'
import { createAcpProcessTemp } from './process-temp.ts'
import type { AcpLaunch } from './adapter.ts'
import { preferAuthMethod } from './types.ts'
import type {
  AntigravityAcpAuthDto,
  AntigravityAcpLoginMode,
} from '../../../shared/antigravity-acp-contracts.ts'

/** How long a detached launcher's streams are watched in unmanaged mode. */
export const LOGIN_LAUNCH_BUDGET_MS = 10_000

/**
 * How long a launcher is watched for a start-up failure before returning.
 *
 * A successful browser sign-in keeps the process alive until the callback lands,
 * so this catches immediate launch/protocol errors while managed sessions keep
 * tracking asynchronous completion and late errors in the background.
 */
export const LOGIN_FAILURE_WINDOW_MS = 1_000

/** Most stderr/stdout kept per launch for URL extraction and failure summaries. */
const LOGIN_OUTPUT_CAP = 8_192

/** Most diagnostic text kept in one failure message. */
const LOGIN_STDERR_CAP = 2_000

/** Max lifetime of one managed interactive login process before automatic cleanup. */
const LOGIN_SESSION_TTL_MS = 10 * 60_000

/** Max wait for `agy acp --login` to finish after receiving a pasted authorization code. */
const CODE_SUBMIT_TIMEOUT_MS = 30_000

/** Budget for one auth probe. */
export const AUTH_PROBE_BUDGET_MS = 30_000

/** Budget for the official ACP logout request. */
export const LOGOUT_BUDGET_MS = 15_000

/** Optional choices when starting sign-in. */
export interface StartLoginOptions {
  /** `'terminal'` forces the official `terminal-login` (`--login`) link + code flow. */
  mode?: AntigravityAcpLoginMode
  /** True when re-authenticating over an existing keyring token; prefers `terminal-login` if advertised. */
  relogin?: boolean
}

/** What starting a sign-in produced. */
export interface LoginStartResult {
  /** True when a sign-in process was started. */
  started: boolean
  /** Why it could not start, when it could not. */
  error?: string
  /** Official `https://` authorization URL emitted by `agy`, when observed. */
  authUrl?: string
  /** True when `agy acp --login` is waiting for an authorization code or callback URL on stdin. */
  needsCode?: boolean
  /** Which official flow handled the attempt (populated for managed or terminal-link flows). */
  mode?: 'protocol' | 'terminal'
  /** True when `authenticate` finished within the start-up window using existing credentials. */
  alreadyAuthenticated?: boolean
}

/** Observable state of the current or most recent managed sign-in attempt. */
export interface AcpLoginSessionSnapshot {
  pending: boolean
  mode?: 'protocol' | 'terminal'
  authUrl?: string
  needsCode?: boolean
  error?: string
  alreadyAuthenticated?: boolean
}

/** Result of submitting a pasted authorization code to the active `agy acp --login` process. */
export interface LoginCodeSubmitResult {
  ok: boolean
  error?: string
}

/** What ending the official sign-in produced. */
export interface LogoutResult {
  /** True when the agent confirmed the sign-out. */
  ok: boolean
  /** Why it did not, when it did not. */
  error?: string
}

interface AdvertisedAuthMethod {
  id: string
  type?: string
  args?: string[]
}

interface SessionHooks {
  onUpdate(patch: Partial<AcpLoginSessionSnapshot>): void
  onSettled(): void
  registerControls(controls: SessionControls): void
  isCancelled(): boolean
}

interface SessionControls {
  cancel(): Promise<void>
  submitCode?(code: string): Promise<LoginCodeSubmitResult>
}

const CODE_PROMPT_PATTERN = /paste the authorization code|enter (?:the )?(?:authorization |verification )?code/i

/**
 * Extract an official Google / Antigravity `https://` OAuth URL from CLI output.
 *
 * Returns the URL verbatim without modifying query parameters, and ignores
 * non-HTTPS or unrelated documentation links.
 */
export function extractAuthUrl(text: string): string | undefined {
  const matches = text.match(/https:\/\/[^\s<>"')\]}`]+/gu)
  if (matches === null) return undefined
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/u, '')
    let parsed: URL
    try {
      parsed = new URL(cleaned)
    } catch {
      continue
    }
    if (parsed.protocol !== 'https:') continue
    const host = parsed.hostname.toLowerCase()
    if (host === 'accounts.google.com' || host === 'oauth2.googleapis.com') {
      return cleaned
    }
    const isGoogleOrAntigravity = host === 'antigravity.google'
      || host.endsWith('.antigravity.google')
      || host === 'google.com'
      || host.endsWith('.google.com')
      || host.endsWith('.googleapis.com')
    if (isGoogleOrAntigravity && /\/(?:o\/)?oauth|\/auth|\/login/i.test(parsed.pathname)) {
      return cleaned
    }
  }
  return undefined
}

/**
 * Tracks a single active Antigravity sign-in process across HTTP requests.
 *
 * Starting a new attempt cancels any prior pending one so repeated clicks do
 * not pile up competing local processes. Background errors emitted after
 * {@link LOGIN_FAILURE_WINDOW_MS} are retained for `GET /login/status` instead
 * of being silently dropped.
 */
export class AcpLoginManager {
  private readonly onAuthChanged: (() => void) | undefined
  private state: AcpLoginSessionSnapshot | undefined
  private controls: SessionControls | undefined
  private ttlTimer: NodeJS.Timeout | undefined
  private generation = 0

  constructor(options: { onAuthChanged?: () => void } = {}) {
    this.onAuthChanged = options.onAuthChanged
  }

  /** Current or most recent sign-in state, or undefined before any attempt (or after cancel). */
  snapshot(): AcpLoginSessionSnapshot | undefined {
    return this.state === undefined ? undefined : { ...this.state }
  }

  /** Start a new official sign-in, cancelling any earlier pending attempt first. */
  async start(launch: AcpLaunch, options: StartLoginOptions = {}): Promise<LoginStartResult> {
    await this.cancel()
    const gen = this.generation + 1
    this.generation = gen
    this.state = { pending: true }

    let cancelled = false
    const isStale = (): boolean => cancelled || this.generation !== gen
    const clearTtl = (): void => {
      if (this.ttlTimer !== undefined && this.generation === gen) {
        clearTimeout(this.ttlTimer)
        this.ttlTimer = undefined
      }
    }

    const hooks: SessionHooks = {
      onUpdate: (patch) => {
        if (isStale()) return
        const next: AcpLoginSessionSnapshot = {
          pending: patch.pending ?? this.state?.pending ?? false,
          ...(this.state ?? {}),
          ...patch,
        }
        if (patch.authUrl === undefined && 'authUrl' in patch) delete next.authUrl
        if (patch.error === undefined && 'error' in patch) delete next.error
        if (patch.needsCode === undefined && 'needsCode' in patch) delete next.needsCode
        if (patch.alreadyAuthenticated === undefined && 'alreadyAuthenticated' in patch) delete next.alreadyAuthenticated
        this.state = next
        if (!next.pending) {
          clearTtl()
          this.controls = undefined
        }
      },
      onSettled: () => {
        if (isStale()) return
        clearTtl()
        this.controls = undefined
        this.onAuthChanged?.()
      },
      registerControls: (controls) => {
        if (isStale()) {
          void controls.cancel().catch(() => undefined)
          return
        }
        this.controls = {
          cancel: async () => {
            cancelled = true
            await controls.cancel()
          },
          ...(controls.submitCode === undefined ? {} : { submitCode: controls.submitCode }),
        }
        clearTtl()
        this.ttlTimer = setTimeout(() => {
          if (isStale()) return
          const active = this.controls
          this.controls = undefined
          this.state = {
            pending: false,
            ...(this.state?.mode === undefined ? {} : { mode: this.state.mode }),
            error: 'Sign-in timed out before authorization completed. Please try again.',
          }
          void active?.cancel().catch(() => undefined)
        }, LOGIN_SESSION_TTL_MS)
        this.ttlTimer.unref?.()
      },
      isCancelled: isStale,
    }

    const result = await startLoginInternal(launch, options, hooks)
    if (isStale()) return result
    if (!result.started) {
      clearTtl()
      this.controls = undefined
      this.state = {
        pending: false,
        ...(this.state?.mode === undefined ? {} : { mode: this.state.mode }),
        ...(result.error === undefined ? {} : { error: result.error }),
      }
      return result
    }
    const mode = result.mode ?? this.state?.mode
    const authUrl = result.authUrl ?? this.state?.authUrl
    const needsCode = result.needsCode ?? this.state?.needsCode
    const alreadyAuthenticated = result.alreadyAuthenticated ?? this.state?.alreadyAuthenticated
    return {
      started: true,
      ...(mode === undefined ? {} : { mode }),
      ...(authUrl === undefined ? {} : { authUrl }),
      ...(needsCode === true ? { needsCode: true } : {}),
      ...(alreadyAuthenticated === true ? { alreadyAuthenticated: true } : {}),
    }
  }

  /** Forward a user-pasted authorization code or callback URL to the live `agy acp --login` stdin. */
  async submitCode(rawCode: string): Promise<LoginCodeSubmitResult> {
    const cleaned = rawCode.replace(/[\r\n]+/gu, '').trim()
    if (cleaned === '') {
      return { ok: false, error: 'Please paste the authorization code or the full callback URL.' }
    }
    const active = this.controls
    if (active?.submitCode === undefined || this.state?.pending !== true) {
      return { ok: false, error: 'No active sign-in session is waiting for an authorization code. Start link sign-in first.' }
    }
    return await active.submitCode(cleaned)
  }

  /** Terminate any active sign-in child process and clear stored session state. */
  async cancel(): Promise<void> {
    this.generation += 1
    if (this.ttlTimer !== undefined) {
      clearTimeout(this.ttlTimer)
      this.ttlTimer = undefined
    }
    const active = this.controls
    this.controls = undefined
    this.state = undefined
    if (active !== undefined) {
      await active.cancel().catch(() => undefined)
    }
  }

  /** Release any running sign-in process when the plugin unloads. */
  async dispose(): Promise<void> {
    await this.cancel()
  }
}

/** Create one login session manager for the Antigravity ACP line. */
export function createLoginManager(options?: { onAuthChanged?: () => void }): AcpLoginManager {
  return new AcpLoginManager(options)
}

/**
 * Start the official sign-in.
 *
 * Protocol-driven methods run through ACP `authenticate`. A server that only
 * offers `terminal-login` — or an explicit `mode: 'terminal'` / `relogin: true`
 * request when `terminal-login` is advertised — runs `agy acp --login` while
 * keeping stdin open and capturing any printed official `https://` auth URL.
 *
 * @param launch - The resolved executable.
 * @param options - Optional mode / re-login hints.
 * @returns whether a process was started, any captured official auth URL, and any early error.
 */
export async function startLogin(
  launch: AcpLaunch,
  options: StartLoginOptions = {},
): Promise<LoginStartResult> {
  return await startLoginInternal(launch, options, undefined)
}

async function startLoginInternal(
  launch: AcpLaunch,
  options: StartLoginOptions,
  hooks: SessionHooks | undefined,
): Promise<LoginStartResult> {
  let client: AcpClient | undefined
  let stderrBuf = ''
  let stderrUrl: string | undefined
  const readStderrUrl = (includePartial = false): string | undefined => {
    if (stderrUrl !== undefined) return stderrUrl
    const source = includePartial ? stderrBuf : completeLinesOf(stderrBuf)
    const found = extractAuthUrl(source)
    if (found !== undefined) stderrUrl = found
    return stderrUrl
  }
  try {
    client = new AcpClient(
      { command: launch.command, args: launch.args, cwd: process.cwd() },
      {
        onStderr: (text) => {
          if (stderrBuf.length < LOGIN_OUTPUT_CAP) {
            stderrBuf += text.slice(0, LOGIN_OUTPUT_CAP - stderrBuf.length)
          }
          if (stderrUrl !== undefined) return
          const found = readStderrUrl(false)
          if (found !== undefined) {
            hooks?.onUpdate({ authUrl: found })
          }
        },
      },
    )
    const init = asRecord(await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: true,
        auth: { terminal: true },
        _meta: { 'terminal-auth': true },
      },
      clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
    }))
    const methods = parseAuthMethods(init?.authMethods)
    if (methods.length === 0) throw new Error('The Antigravity ACP server advertised no authentication methods.')
    const terminalMethod = methods.find((entry) => entry.type === 'terminal' || entry.id === 'terminal-login')
    const terminalArgs = resolveTerminalLoginArgs(launch.args, terminalMethod)

    if (options.mode === 'terminal') {
      await client.dispose().catch(() => undefined)
      client = undefined
      if (terminalMethod === undefined) {
        return {
          started: false,
          error: 'This Antigravity ACP server does not advertise link/code sign-in (`terminal-login`). Install or update the full `agy` CLI, or use browser sign-in.',
        }
      }
      return await startTerminalLogin(launch, terminalArgs, hooks)
    }

    // `agy` silently refreshes an existing keyring token on ACP `authenticate`,
    // never opening a browser. When the user explicitly clicks "sign in again",
    // prefer the official `terminal-login` flow so a fresh Google OAuth starts.
    if (options.relogin === true && terminalMethod !== undefined) {
      await client.dispose().catch(() => undefined)
      client = undefined
      return await startTerminalLogin(launch, terminalArgs, hooks)
    }

    const methodId = preferAuthMethod(methods.map((entry) => entry.id))
    const chosen = methods.find((entry) => entry.id === methodId)
    if (methodId === 'terminal-login' || chosen?.type === 'terminal') {
      await client.dispose().catch(() => undefined)
      client = undefined
      return await startTerminalLogin(launch, resolveTerminalLoginArgs(launch.args, chosen), hooks)
    }
    return await startProtocolLogin(client, methodId, readStderrUrl, hooks)
  } catch (error) {
    if (client !== undefined) await client.dispose().catch(() => undefined)
    return { started: false, error: formatErrorMessage(error, client?.exit?.stderrTail) }
  }
}

/**
 * End the official sign-in through the ACP `logout` method.
 *
 * The ACP specification allows this only after the agent advertises
 * `agentCapabilities.auth.logout`; older servers simply keep the terminal
 * instruction on the card. As with sign-in, the official process owns the
 * credential store and performs the erase itself.
 *
 * @param launch - The resolved executable.
 * @param createClient - Test seam for the ACP connection.
 * @returns whether the agent confirmed sign-out, and why it did not.
 */
export async function logout(
  launch: AcpLaunch,
  createClient?: (launch: AcpLaunch) => AcpClient,
): Promise<LogoutResult> {
  let client: AcpClient | undefined
  try {
    client = createClient?.(launch) ?? new AcpClient({ command: launch.command, args: launch.args, cwd: process.cwd() })
    const init = asRecord(await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
    }))
    const capabilities = asRecord(init?.agentCapabilities)
    const auth = asRecord(capabilities?.auth)
    if (auth?.logout === undefined) {
      return { ok: false, error: 'This Antigravity ACP server does not advertise ACP sign-out. Run `agy` and use /logout there.' }
    }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), LOGOUT_BUDGET_MS)
    timer.unref?.()
    try {
      await client.request('logout', {}, abort.signal)
      return { ok: true }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    await client?.dispose().catch(() => undefined)
  }
}

async function startProtocolLogin(
  client: AcpClient,
  methodId: string,
  readStderrUrl: (includePartial?: boolean) => string | undefined,
  hooks: SessionHooks | undefined,
): Promise<LoginStartResult> {
  let windowElapsed = false
  let cancelled = false
  hooks?.onUpdate({
    pending: true,
    mode: 'protocol',
    ...(readStderrUrl() === undefined ? {} : { authUrl: readStderrUrl() }),
  })
  hooks?.registerControls({
    cancel: async () => {
      cancelled = true
      await client.dispose().catch(() => undefined)
    },
  })

  const completion: Promise<LoginStartResult> = client.request('authenticate', { methodId }).then(
    () => {
      const authUrl = readStderrUrl(true)
      if (!cancelled) {
        const reused = !windowElapsed && authUrl === undefined
        hooks?.onUpdate({
          pending: false,
          mode: 'protocol',
          authUrl: undefined,
          error: undefined,
          ...(reused ? { alreadyAuthenticated: true } : {}),
        })
        hooks?.onSettled()
      }
      return authUrl === undefined ? { started: true } : { started: true, authUrl }
    },
    (error) => {
      const message = formatErrorMessage(error, client.exit?.stderrTail)
      if (!cancelled) {
        hooks?.onUpdate({
          pending: false,
          mode: 'protocol',
          authUrl: undefined,
          error: message,
        })
      }
      return { started: false, error: message }
    },
  )
  void completion.then(() => client.dispose().catch(() => undefined))

  let timer: NodeJS.Timeout | undefined
  const detached = new Promise<LoginStartResult>((resolve) => {
    timer = setTimeout(() => {
      windowElapsed = true
      const authUrl = readStderrUrl(true)
      resolve(authUrl === undefined ? { started: true } : { started: true, authUrl })
    }, LOGIN_FAILURE_WINDOW_MS)
    timer.unref?.()
  })
  try {
    return await Promise.race([completion, detached])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function startTerminalLogin(
  launch: AcpLaunch,
  extraArgs: readonly string[],
  hooks: SessionHooks | undefined,
): Promise<LoginStartResult> {
  const temp = createAcpProcessTemp()
  const managed = hooks !== undefined
  let child: ReturnType<typeof spawn>
  try {
    // `launch.args` already selects ACP stdio mode (`acp`, plus any flags), and
    // `--login` is a flag of that same subcommand: appending it to the args is the
    // whole command. Keep stdin/stdout piped so `agy acp --login` stays open for
    // code paste and its printed authorization URL is captured instead of dropped.
    child = spawn(launch.command, [...launch.args, ...extraArgs], {
      detached: !managed,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: temp.environment,
      windowsHide: true,
    })
  } catch (error) {
    temp.release()
    return Promise.resolve({ started: false, error: error instanceof Error ? error.message : String(error) })
  }
  // Registered before watchLauncher so the empty private temp dir is removed
  // synchronously before any exit-triggered resolution checks the filesystem.
  child.once('error', () => temp.release())
  child.once('exit', () => temp.release())
  return watchTerminalLauncher(child, hooks)
}

/**
 * Watch an official `agy acp --login` launcher through its start-up window and,
 * when managed, keep it alive so the user can paste an authorization code.
 */
function watchTerminalLauncher(
  child: ReturnType<typeof spawn>,
  hooks: SessionHooks | undefined,
): Promise<LoginStartResult> {
  const managed = hooks !== undefined
  let stdout = ''
  let stderr = ''
  let authUrl: string | undefined
  let needsCode = false
  let exited = false
  let cancelled = false
  let exitWaiter: ((result: LoginCodeSubmitResult) => void) | undefined

  const append = (current: string, chunk: string): string => {
    if (current.length >= LOGIN_OUTPUT_CAP) return current
    return current + chunk.slice(0, LOGIN_OUTPUT_CAP - current.length)
  }

  const detail = (): string => {
    const source = stderr.trim() !== '' ? stderr : stdout
    const lines = source
      .trim()
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== '' && extractAuthUrl(line) === undefined)
    return redactSensitive(lines.slice(-3).join(' ')).slice(-LOGIN_STDERR_CAP)
  }

  const failed = (reason: string): LoginStartResult => {
    const extra = detail()
    return {
      started: false,
      error: extra === '' ? reason : reason + ': ' + extra,
    }
  }

  if (!managed) {
    child.unref()
  }

  return new Promise<LoginStartResult>((resolve) => {
    let settled = false
    const settle = (result: LoginStartResult): void => {
      if (settled) return
      settled = true
      clearTimeout(windowTimer)
      clearTimeout(detachTimer)
      resolve(result)
    }

    const inspectOutput = (chunk: string, includePartial = false): void => {
      if (authUrl === undefined) {
        // Wait for a trailing newline before extracting during streaming so a
        // URL split across pipe chunks is never truncated mid-query.
        const source = includePartial
          ? `${stdout}\n${stderr}`
          : `${completeLinesOf(stdout)}\n${completeLinesOf(stderr)}`
        const found = extractAuthUrl(source)
        if (found !== undefined) {
          authUrl = found
          needsCode = true
          hooks?.onUpdate({ pending: true, mode: 'terminal', authUrl, needsCode: true })
          settle({ started: true, mode: 'terminal', authUrl, needsCode: true })
          return
        }
      }
      if (!needsCode && CODE_PROMPT_PATTERN.test(chunk)) {
        needsCode = true
        hooks?.onUpdate({
          pending: true,
          mode: 'terminal',
          needsCode: true,
          ...(authUrl === undefined ? {} : { authUrl }),
        })
      }
    }

    hooks?.onUpdate({ pending: true, mode: 'terminal' })
    hooks?.registerControls({
      cancel: async () => {
        cancelled = true
        if (exitWaiter !== undefined) {
          const waiter = exitWaiter
          exitWaiter = undefined
          waiter({ ok: false, error: 'Sign-in was cancelled.' })
        }
        if (exited) return
        const done = new Promise<void>((doneResolve) => child.once('exit', () => doneResolve()))
        try {
          child.stdin?.end()
        } catch {
          // Ignore pipe shutdown errors.
        }
        try {
          child.kill()
        } catch {
          // Ignore already-exited child.
        }
        await settlesWithin(done, 1_500)
        if (!exited) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Nothing left to escalate to.
          }
        }
      },
      submitCode: (code: string) => {
        if (exited || child.stdin === null || child.stdin.destroyed) {
          return Promise.resolve({
            ok: false,
            error: 'The sign-in process is no longer running. Start link sign-in again.',
          })
        }
        return new Promise<LoginCodeSubmitResult>((submitResolve) => {
          let finished = false
          const finish = (outcome: LoginCodeSubmitResult): void => {
            if (finished) return
            finished = true
            clearTimeout(submitTimer)
            if (exitWaiter === finish) exitWaiter = undefined
            submitResolve(outcome)
          }
          exitWaiter = finish
          const submitTimer = setTimeout(() => {
            finish({ ok: false, error: 'Timed out waiting for Antigravity CLI to complete sign-in.' })
          }, CODE_SUBMIT_TIMEOUT_MS)
          submitTimer.unref?.()
          try {
            child.stdin!.write(code + '\n')
          } catch (error) {
            finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        })
      },
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout = append(stdout, chunk)
      inspectOutput(chunk)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = append(stderr, chunk)
      inspectOutput(chunk)
    })

    const windowTimer = setTimeout(() => {
      inspectOutput('', true)
      if (settled) return
      if (managed) {
        needsCode = true
        hooks?.onUpdate({
          pending: true,
          mode: 'terminal',
          needsCode: true,
          ...(authUrl === undefined ? {} : { authUrl }),
        })
        settle({
          started: true,
          mode: 'terminal',
          needsCode: true,
          ...(authUrl === undefined ? {} : { authUrl }),
        })
        return
      }
      settle(authUrl === undefined ? { started: true } : { started: true, mode: 'terminal', authUrl, needsCode: true })
    }, LOGIN_FAILURE_WINDOW_MS)
    windowTimer.unref?.()

    const detachTimer = setTimeout(() => {
      if (managed) return
      child.stdout?.removeAllListeners('data')
      child.stderr?.removeAllListeners('data')
      unrefStream(child.stdin)
      unrefStream(child.stdout)
      unrefStream(child.stderr)
    }, LOGIN_LAUNCH_BUDGET_MS)
    detachTimer.unref?.()

    child.once('error', (error: Error) => {
      exited = true
      const failure = failed(error.message)
      if (!cancelled) {
        hooks?.onUpdate({ pending: false, mode: 'terminal', authUrl: undefined, needsCode: false, error: failure.error })
      }
      if (exitWaiter !== undefined) {
        const waiter = exitWaiter
        exitWaiter = undefined
        waiter({ ok: false, error: failure.error })
      }
      settle(failure)
    })

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true
      if (cancelled) {
        settle({ started: false, error: 'Sign-in was cancelled.' })
        return
      }
      if (code === 0 || (signal !== null && exitWaiter === undefined)) {
        authUrl ??= extractAuthUrl(`${stdout}\n${stderr}`)
        hooks?.onUpdate({ pending: false, mode: 'terminal', authUrl: undefined, needsCode: false, error: undefined })
        hooks?.onSettled()
        if (exitWaiter !== undefined) {
          const waiter = exitWaiter
          exitWaiter = undefined
          waiter({ ok: true })
        }
        settle(authUrl === undefined ? { started: true } : { started: true, mode: 'terminal', authUrl })
        return
      }
      const failure = failed(
        settled
          ? `The Antigravity CLI exited with code ${String(code ?? 'null')} before sign-in finished.`
          : `The Antigravity CLI exited with code ${String(code ?? 'null')} before sign-in began.`,
      )
      hooks?.onUpdate({ pending: false, mode: 'terminal', authUrl: undefined, needsCode: false, error: failure.error })
      if (exitWaiter !== undefined) {
        const waiter = exitWaiter
        exitWaiter = undefined
        waiter({ ok: false, error: failure.error })
      }
      settle(failure)
    })
  })
}

/**
 * Ask the agent whether it currently holds usable credentials.
 *
 * A session is created and immediately abandoned: that is the smallest request
 * that exercises the whole credential path (the server needs the account to build
 * a session, including its model list and tier).
 *
 * @param client - A freshly spawned client.
 * @param signal - Cancellation.
 * @returns The auth state and, when signed in, the tier the server reported.
 */
export async function probeAuth(client: AcpClient, signal?: AbortSignal): Promise<AntigravityAcpAuthDto> {
  try {
    const init = asRecord(await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
    }, signal))
    const authMethods = Array.isArray(init?.authMethods)
      ? init.authMethods
        .map((entry) => String((entry as Record<string, unknown>).id ?? ''))
        .filter((id) => id !== '')
      : []
    const session = asRecord(await client.request('session/new', { cwd: process.cwd(), mcpServers: [] }, signal))
    if (session === undefined) return { authenticated: false }
    const tier = readTier(session._meta)
    return {
      authenticated: true,
      ...(authMethods.includes('oauth-personal') ? { method: 'oauth-personal' } : {}),
      ...(tier === undefined ? {} : { tier }),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/authentication required/i.test(message) || (error as { code?: number }).code === -32000) {
      return { authenticated: false }
    }
    // A transport failure is not evidence about credentials at all.
    return { authenticated: false }
  }
}

function parseAuthMethods(raw: unknown): AdvertisedAuthMethod[] {
  if (!Array.isArray(raw)) return []
  const methods: AdvertisedAuthMethod[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) continue
    const id = typeof record.id === 'string' ? record.id : String(record.id ?? '')
    if (id === '') continue
    const type = typeof record.type === 'string' ? record.type : undefined
    const args = Array.isArray(record.args)
      ? record.args.filter((item): item is string => typeof item === 'string' && item !== '')
      : undefined
    methods.push({
      id,
      ...(type === undefined ? {} : { type }),
      ...(args !== undefined && args.length > 0 ? { args } : {}),
    })
  }
  return methods
}

function resolveTerminalLoginArgs(launchArgs: readonly string[], method: AdvertisedAuthMethod | undefined): string[] {
  const advertised = method?.args
  if (advertised === undefined || advertised.length === 0) return ['--login']
  const extra = advertised.filter((arg) => !(arg === 'acp' && launchArgs.includes('acp')))
  return extra.length > 0 ? extra : ['--login']
}

function formatErrorMessage(error: unknown, stderrTail?: string): string {
  const base = error instanceof Error ? error.message : String(error)
  const tail = stderrTail?.trim()
  if (tail === undefined || tail === '' || base.includes(tail)) return redactSensitive(base)
  return redactSensitive(`${base}: ${tail.split(/\r?\n/u).slice(-2).join(' ').trim()}`)
}

function redactSensitive(text: string): string {
  return text
    .replace(/([?&](?:code|token|access_token|refresh_token|id_token|client_secret)=)[^&\s]+/giu, '$1[redacted]')
    .replace(/([A-Za-z0-9_\-]{24,})/gu, '[redacted]')
}

function completeLinesOf(text: string): string {
  const lastNewline = text.lastIndexOf('\n')
  return lastNewline < 0 ? '' : text.slice(0, lastNewline)
}

function unrefStream(stream: unknown): void {
  const maybe = stream as { unref?: () => void } | null | undefined
  maybe?.unref?.()
}

function settlesWithin(promise: Promise<unknown>, budgetMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, budgetMs)
    timer.unref?.()
    void promise.then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    })
  })
}

function readTier(meta: unknown): { id: string; name: string } | undefined {
  const antigravity = asRecord(asRecord(meta)?.antigravity)
  const tier = asRecord(antigravity?.tier)
  if (tier === undefined) return undefined
  const id = typeof tier.id === 'string' ? tier.id : undefined
  const name = typeof tier.name === 'string' ? tier.name : undefined
  if (id === undefined || name === undefined) return undefined
  return { id, name }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
