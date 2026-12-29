import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'
import tls from 'node:tls'
import { Agent, ProxyAgent, buildConnector, fetch as undiciFetch } from 'undici'
import type { LineProxyConfigDto, LineProxyProviderId, ProxyMode, SubscriptionPreferencesDto } from '../../../shared/contracts.ts'
import { DEFAULT_LINE_PROXY, normalizeNoProxyList } from '../../../shared/preferences.ts'

export type FetchLike = typeof fetch

const SYSTEM_PROXY_CACHE_TTL_MS = 30_000

/**
 * undici's 10 s default covers TLS with the ORIGIN, not just the proxy hop; a slow
 * route measured 1.2-18 s handshake and 31 s end to end, surfacing as opaque
 * "fetch failed". 60 s bounds CONNECT only; request timeouts stay undici's.
 */
const PROXY_CONNECT_TIMEOUT_MS = 60_000

/** `allowH2:false` keeps h2 out of the tunnel ALPN offer; other callers get the unchanged options. */
export function proxyAgentOptions(
  uri: string,
  allowH2?: boolean,
  headersTimeoutMs?: number,
  bodyTimeoutMs?: number,
): { uri: string; connectTimeout: number; allowH2?: false; headersTimeout?: number; bodyTimeout?: number } {
  return {
    uri,
    connectTimeout: PROXY_CONNECT_TIMEOUT_MS,
    ...(allowH2 === false ? { allowH2: false as const } : {}),
    ...(headersTimeoutMs === undefined ? {} : { headersTimeout: headersTimeoutMs }),
    ...(bodyTimeoutMs === undefined ? {} : { bodyTimeout: bodyTimeoutMs }),
  }
}

/** One pool per (proxy, protocol policy, credential). */
function agentCacheKey(proxyUrl: string, allowH2?: boolean, poolKey?: string, headersTimeoutMs?: number, line?: string, bodyTimeoutMs?: number): string {
  // The provider line is part of the identity: two lines may pin different protocol
  // policies, and sharing a pool would let the first choice answer the second.
  return `${line ?? 'shared'}:${poolKey ?? 'shared'}:${allowH2 === false ? 'h1' : 'auto'}:${headersTimeoutMs ?? 'default'}:${bodyTimeoutMs ?? 'default'}:${proxyUrl}`
}

function directAgentKey(
  poolKey: string,
  allowH2?: boolean,
  omitAlpn?: boolean,
  headersTimeoutMs?: number,
  bodyTimeoutMs?: number,
  keepAliveTimeoutMs?: number,
  keepAliveMaxTimeoutMs?: number,
  connections?: number,
): string {
  return `direct:${poolKey}:${allowH2 === true ? 'auto' : 'h1'}:${omitAlpn === true ? 'noalpn' : 'alpn'}:${headersTimeoutMs ?? 'default'}:${bodyTimeoutMs ?? 'default'}:${keepAliveTimeoutMs ?? 'default'}:${keepAliveMaxTimeoutMs ?? 'default'}:${connections ?? 'default'}`
}

/**
 * Pools are per credential; the bound clears the largest supported account pool.
 * Eviction closes, rather than destroys, so an in-flight request can finish.
 */
const DISPATCHER_POOL_CAPACITY = 64

/**
 * Two accounts must never share a TLS connection: a rotating pool would look like
 * one client carrying several Authorization values. The token is hashed; an
 * uncredentialed request keeps the shared pool.
 */
function credentialPoolKey(init: Parameters<FetchLike>[1]): string | undefined {
  const headers = init?.headers
  if (headers === undefined) return undefined
  // No DOM lib in the host tsconfig: `typeof fetch` plus the undici global bridges
  // without naming a DOM-only type.
  const authorization = new Headers(headers as never).get('authorization')
  if (!authorization) return undefined
  return createHash('sha256').update(authorization).digest('hex').slice(0, 16)
}

type Connector = ReturnType<typeof buildConnector>

const NATIVE_CONNECT_TIMEOUT_MS = 30_000

const NATIVE_CONNECTOR = buildNativeConnector()

/**
 * Offers no ALPN at all for callers that need a TLS hello without it; HTTP/1.1
 * still works. SNI is explicit because undici may pass an empty servername.
 */
export function buildNativeConnector(options: {
  connectTls?: typeof tls.connect
  connectTcp?: typeof net.connect
  timeoutMs?: number
} = {}): Connector {
  const connectTls = options.connectTls ?? tls.connect
  const connectTcp = options.connectTcp ?? net.connect
  const timeoutMs = options.timeoutMs ?? NATIVE_CONNECT_TIMEOUT_MS
  return (connectorOptions, callback) => {
    const protocol = String(connectorOptions.protocol ?? 'https:')
    // undici passes the authority as `host`; for plain HTTP the port may arrive glued.
    const rawHost = String(connectorOptions.hostname || connectorOptions.host || '')
    const glued = /^\[?([^\]]+)\]?:(\d+)$/.exec(rawHost)
    const host = glued === null ? rawHost : glued[1]
    const port = Number(connectorOptions.port) || Number(glued?.[2] ?? '') || (protocol === 'http:' ? 80 : 443)
    if (protocol === 'http:') {
      const socket = connectTcp({ host, port })
      socket.setTimeout(timeoutMs, () => { socket.destroy(); callback(new Error('connect timeout'), null) })
      socket.once('error', (error) => { socket.destroy(); callback(error, null) })
      socket.once('connect', () => { socket.setTimeout(0); callback(null, socket) })
      return
    }
    const socket = connectTls({
      host,
      port,
      servername: connectorOptions.servername || host,
    })
    socket.setTimeout(timeoutMs, () => { socket.destroy(); callback(new Error('connect timeout'), null) })
    socket.once('error', (error) => { socket.destroy(); callback(error, null) })
    socket.once('secureConnect', () => { socket.setTimeout(0); callback(null, socket) })
  }
}

/**
 * A dispatcher filter: fetch adds headers it offers no way to suppress, so a
 * consumer imitating a non-browser client removes them here. It keeps the inner
 * agent's pool; this is not a new connection pool.
 */
export function stripDispatchHeaders<T extends object>(dispatcher: T, headers: readonly string[]): T {
  const banned = new Set(headers.map((name) => name.toLowerCase()))
  const strip = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.filter((entry) => !banned.has(String((entry as unknown[])[0]).toLowerCase()))
    }
    if (input !== null && typeof input === 'object') {
      const kept: Record<string, unknown> = {}
      for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
        if (!banned.has(name.toLowerCase())) kept[name] = value
      }
      return kept
    }
    return input
  }
  const inner = dispatcher as unknown as {
    dispatch: (options: Record<string, unknown>, handler: unknown) => boolean
    close: (...args: unknown[]) => unknown
    destroy: (...args: unknown[]) => unknown
  }
  const shaped = {
    dispatch(options: Record<string, unknown>, handler: unknown) {
      return inner.dispatch({ ...options, headers: strip(options.headers) }, handler)
    },
    close: (...args: unknown[]) => inner.close(...args),
    destroy: (...args: unknown[]) => inner.destroy(...args),
  }
  // Non-enumerable so diagnostics and tests can reach the inner dispatcher.
  Object.defineProperty(shaped, 'wrapped', { value: dispatcher, enumerable: false })
  return shaped as unknown as T
}

export function normalizeProxyUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed) || /^socks5?:\/\//i.test(trimmed)) {
    return trimmed
  }
  return `http://${trimmed}`
}

export function parseWindowsProxyRegistry(stdout: string): string | null {
  const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i)
  if (!enableMatch) return null

  const enableVal = enableMatch[1].startsWith('0x')
    ? parseInt(enableMatch[1], 16)
    : parseInt(enableMatch[1], 10)

  if (enableVal !== 1) return null

  const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
  if (!serverMatch) return null

  const rawServer = serverMatch[1].trim()
  if (!rawServer) return null

  // Accepts `http=...;https=...` or a bare `host:port`.
  if (rawServer.includes('=')) {
    const pairs = rawServer.split(';')
    const map: Record<string, string> = {}
    for (const pair of pairs) {
      const [proto, addr] = pair.split('=').map(s => s.trim())
      if (proto && addr) {
        map[proto.toLowerCase()] = addr
      }
    }
    const target = map.https || map.http || map.socks
    if (target) {
      if (map.socks && !map.https && !map.http) {
        return normalizeProxyUrl(target.startsWith('socks') ? target : `socks5://${target}`)
      }
      return normalizeProxyUrl(target)
    }
    return null
  }

  return normalizeProxyUrl(rawServer)
}

export function parseMacOsScutilProxy(stdout: string): string | null {
  const httpsEnable = /HTTPSEnable\s*:\s*1/i.test(stdout)
  const httpEnable = /HTTPEnable\s*:\s*1/i.test(stdout)
  const socksEnable = /SOCKSEnable\s*:\s*1/i.test(stdout)

  if (httpsEnable) {
    const host = stdout.match(/HTTPSProxy\s*:\s*([^\s\r\n]+)/i)?.[1]
    const port = stdout.match(/HTTPSPort\s*:\s*(\d+)/i)?.[1]
    if (host && port) return normalizeProxyUrl(`${host}:${port}`)
  }

  if (httpEnable) {
    const host = stdout.match(/HTTPProxy\s*:\s*([^\s\r\n]+)/i)?.[1]
    const port = stdout.match(/HTTPPort\s*:\s*(\d+)/i)?.[1]
    if (host && port) return normalizeProxyUrl(`${host}:${port}`)
  }

  if (socksEnable) {
    const host = stdout.match(/SOCKSProxy\s*:\s*([^\s\r\n]+)/i)?.[1]
    const port = stdout.match(/SOCKSPort\s*:\s*(\d+)/i)?.[1]
    if (host && port) return normalizeProxyUrl(`socks5://${host}:${port}`)
  }

  return null
}

export interface ParseEnvProxyOptions {
  /** Optional env-file fallback; null disables it so tests never read behind the injected environment. */
  envFile?: string | null
}

export function parseEnvProxy(
  env: Record<string, string | undefined> = process.env,
  options: ParseEnvProxyOptions = {},
): string | null {
  const proxy =
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy

  if (proxy && proxy.trim()) return normalizeProxyUrl(proxy)
  if (options.envFile === null) return null

  try {
    const dshHome = env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const envFile = options.envFile ?? path.join(dshHome, '.env')
    if (fs.existsSync(envFile)) {
      const content = fs.readFileSync(envFile, 'utf8')
      const match = content.match(/^(?:export\s+)?(?:HTTPS_PROXY|https_proxy|HTTP_PROXY|http_proxy|ALL_PROXY|all_proxy)\s*=\s*["']?([^"'\r\n]+)["']?/m)
      if (match && match[1]?.trim()) {
        return normalizeProxyUrl(match[1].trim())
      }
    }
  } catch {
  }

  return null
}

export interface ParseNoProxyOptions {
  /** Optional `$DSH_HOME/.env` fallback; null disables it. */
  envFile?: string | null
}

/**
 * Read beside the proxy on purpose: a proxy from one source and a bypass list from
 * another is how a local gateway unexpectedly goes through the proxy.
 */
export function parseNoProxy(
  env: Record<string, string | undefined> = process.env,
  options: ParseNoProxyOptions = {},
): string {
  const direct = env.NO_PROXY ?? env.no_proxy
  if (direct && direct.trim()) return direct.trim()
  if (options.envFile === null) return ''

  try {
    const dshHome = env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const envFile = options.envFile ?? path.join(dshHome, '.env')
    if (fs.existsSync(envFile)) {
      const content = fs.readFileSync(envFile, 'utf8')
      const match = content.match(/^(?:export\s+)?(?:NO_PROXY|no_proxy)\s*=\s*["']?([^"'\r\n]*)["']?/m)
      if (match) return (match[1] ?? '').trim()
    }
  } catch {
  }

  return ''
}

/** A port is needed to honor a `host:port` bypass entry. */
function defaultPortFor(protocol: string): string {
  if (protocol === 'http:') return '80'
  if (protocol === 'https:') return '443'
  return ''
}

function normalizeHostForMatch(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/**
 * The whole `127.0.0.0/8` block: a second loopback alias is a normal local
 * gateway, and a proxy cannot reach it better than this process can.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = normalizeHostForMatch(hostname)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1') return true
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  return v4 !== null && v4[1] === '127'
}

/** `*`, exact hosts, domain suffixes and `host:port`; CIDR is deliberately unsupported. */
export function noProxyBypasses(hostname: string, port: string, list: string): boolean {
  const host = normalizeHostForMatch(hostname)
  for (const raw of list.split(',')) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true

    const withoutScheme = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/.*$/, '')
    let entryHost = withoutScheme
    let entryPort = ''
    const bracketed = withoutScheme.match(/^\[([^\]]+)\](?::(\d+))?$/)
    if (bracketed) {
      entryHost = bracketed[1]
      entryPort = bracketed[2] ?? ''
    } else if (withoutScheme.split(':').length === 2) {
      const [name, candidate] = withoutScheme.split(':')
      if (/^\d+$/.test(candidate)) {
        entryHost = name
        entryPort = candidate
      }
    }

    const suffix = entryHost.replace(/^\./, '').replace(/\.$/, '')
    if (!suffix) continue
    if (entryPort && entryPort !== port) continue
    if (host === suffix || host.endsWith('.' + suffix)) return true
  }
  return false
}

/**
 * Loopback first: a local gateway behind a proxy is refused or forwarded to itself,
 * and the plugin's own loopback reads already use bare fetch.
 */
export function shouldBypassProxy(target: URL | string, noProxyList = ''): boolean {
  let url: URL
  try {
    url = typeof target === 'string' ? new URL(target) : target
  } catch {
    return false
  }
  if (isLoopbackHostname(url.hostname)) return true
  if (!noProxyList) return false
  return noProxyBypasses(url.hostname, url.port || defaultPortFor(url.protocol), noProxyList)
}

/**
 * `windowsHide` is not cosmetic: a console-less Windows host otherwise allocates a
 * visible console for every probe. `execFileSync` also drops the shell hop, so one
 * probe is one process. No-op elsewhere.
 */
function runSystemProbe(file: string, args: string[]): string {
  return execFileSync(file, args, {
    timeout: 1500,
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

function runSystemProbeAsync(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      timeout: 1500,
      encoding: 'utf-8',
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/** Null when `gsettings` is absent or unreadable (headless box, no dconf session). */
function readGsettings(key: string): string | null {
  try {
    const stdout = runSystemProbe('gsettings', ['get', key])
    return stdout.trim()
  } catch {
    return null
  }
}

/** gsettings quotes strings, leaves ports bare, and prints absent keys as ''. */
function gsettingsString(value: string | null): string {
  if (value === null) return ''
  return value.replace(/^['"]|['"]$/g, '').trim()
}

/**
 * GNOME's manual proxy; `auto` is a PAC URL that cannot be applied through an
 * agent, and `none` means no proxy, so both fall through to the environment.
 */
export function parseLinuxSystemProxy(read: (key: string) => string | null): string | null {
  if (gsettingsString(read('org.gnome.system.proxy mode')).toLowerCase() !== 'manual') return null

  const scheme = (name: 'https' | 'http' | 'socks'): string | null => {
    const host = gsettingsString(read(`org.gnome.system.proxy.${name} host`))
    const port = Number(gsettingsString(read(`org.gnome.system.proxy.${name} port`)))
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null
    const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    return `${name === 'socks' ? 'socks5' : 'http'}://${authority}:${port}`
  }

  return scheme('https') ?? scheme('http') ?? scheme('socks')
}

export function detectSystemProxy(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  readSettings: (key: string) => string | null = readGsettings,
): string | null {
  try {
    if (platform === 'win32') {
      const stdout = runSystemProbe('reg.exe', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ])
      const detected = parseWindowsProxyRegistry(stdout)
      if (detected) return detected
    } else if (platform === 'darwin') {
      const stdout = runSystemProbe('scutil', ['--proxy'])
      const detected = parseMacOsScutilProxy(stdout)
      if (detected) return detected
    } else if (platform === 'linux') {
      const detected = parseLinuxSystemProxy(readSettings)
      if (detected) return detected
    }
  } catch {
  }

  return parseEnvProxy(env)
}

export async function detectSystemProxyAsync(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  try {
    if (platform === 'win32') {
      const stdout = await runSystemProbeAsync('reg.exe', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ])
      const detected = parseWindowsProxyRegistry(stdout)
      if (detected) return detected
    } else if (platform === 'darwin') {
      const stdout = await runSystemProbeAsync('scutil', ['--proxy'])
      const detected = parseMacOsScutilProxy(stdout)
      if (detected) return detected
    } else if (platform === 'linux') {
      const readAsync = async (key: string): Promise<string | null> => {
        try { return (await runSystemProbeAsync('gsettings', ['get', key])).trim() }
        catch { return null }
      }
      if (gsettingsString(await readAsync('org.gnome.system.proxy mode')).toLowerCase() === 'manual') {
        const values = new Map<string, string | null>([['org.gnome.system.proxy mode', 'manual']])
        const keys = [
          'org.gnome.system.proxy.https host', 'org.gnome.system.proxy.https port',
          'org.gnome.system.proxy.http host', 'org.gnome.system.proxy.http port',
          'org.gnome.system.proxy.socks host', 'org.gnome.system.proxy.socks port',
        ]
        await Promise.all(keys.map(async (key) => values.set(key, await readAsync(key))))
        const detected = parseLinuxSystemProxy((key) => values.get(key) ?? null)
        if (detected) return detected
      }
    }
  } catch {
  }

  return parseEnvProxy(env)
}

/** A Request exposes its URL without consuming the body. */
function requestTarget(input: Parameters<FetchLike>[0]): string | URL {
  if (typeof input === 'string' || input instanceof URL) return input
  return (input as Request).url
}

/**
 * Only undici's "client is destroyed" family qualifies; an ordinary connect
 * failure belongs to the other decision, not to a retry here.
 */
function isDestroyedClientError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current === 'string') return /client is destroyed/i.test(current)
    if (!(current instanceof Error)) return false
    if (/client is destroyed|UND_ERR_DESTROYED/i.test(current.name + ': ' + current.message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export type SystemProxyListener = (proxyUrl: string) => void

export interface ProxyFetchOptions {
  getPreferences: () => Pick<SubscriptionPreferencesDto, 'proxyMode' | 'customProxyUrl' | 'noProxy' | 'lineProxies'>
  baseFetch?: FetchLike
  systemProxyDetector?: () => string | null
  /**
   * Read per request (subject to the TTL) so edits apply without restart. This is the
   * deployment list; the card's list is merged, so neither replaces the other.
   */
  noProxyReader?: () => string
  logger?: Pick<Console, 'info' | 'warn' | 'error'>
  /** Defaults to undici's fetch; tests inject one to exercise destroyed-client recovery. */
  proxyFetchFn?: FetchLike
}

export class ProxyManager {
  private readonly getPreferences: () => Pick<SubscriptionPreferencesDto, 'proxyMode' | 'customProxyUrl' | 'noProxy' | 'lineProxies'>
  private readonly baseFetch: FetchLike
  private readonly proxyFetchFn: FetchLike
  private readonly systemProxyDetector: () => string | null
  private readonly noProxyReader: () => string
  private readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>

  private cachedSystemProxy: string | null = null
  private lastSystemProxyCheck = 0
  private cachedNoProxy = ''
  private lastNoProxyCheck = 0
  private detected = false
  private readonly proxyListeners = new Set<SystemProxyListener>()
  private readonly customDetectorProvided: boolean
  private inflightSystemProxyProbe: Promise<string | null> | null = null
  private readonly agents = new Map<string, ProxyAgent | Agent>()
  private readonly shaped = new WeakMap<object, object>()

  constructor(options: ProxyFetchOptions) {
    this.getPreferences = options.getPreferences
    this.baseFetch = options.baseFetch ?? fetch
    this.proxyFetchFn = options.proxyFetchFn ?? (undiciFetch as unknown as FetchLike)
    this.customDetectorProvided = options.systemProxyDetector !== undefined
    this.systemProxyDetector = options.systemProxyDetector ?? (() => detectSystemProxy())
    this.noProxyReader = options.noProxyReader ?? (() => parseNoProxy())
    this.logger = options.logger
  }

  private applyDetectedSystemProxy(detected: string | null, hadDetected: boolean, previous: string | null): string | null {
    this.cachedSystemProxy = detected
    this.lastSystemProxyCheck = Date.now()
    this.detected = true
    if (hadDetected && previous === null && this.cachedSystemProxy !== null) {
      for (const listener of [...this.proxyListeners]) {
        try {
          listener(this.cachedSystemProxy)
        } catch {
          // An observing listener must never break detection for the triggering request.
        }
      }
    }
    return this.cachedSystemProxy
  }

  /** Non-blocking system probe; avoids stalling on reg.exe/scutil. */
  async getSystemProxyAsync(force = false): Promise<string | null> {
    if (this.customDetectorProvided) return this.getSystemProxy(force)
    const now = Date.now()
    if (!force && now - this.lastSystemProxyCheck < SYSTEM_PROXY_CACHE_TTL_MS) {
      return this.cachedSystemProxy
    }
    if (this.inflightSystemProxyProbe !== null) return this.inflightSystemProxyProbe
    const previous = this.cachedSystemProxy
    const hadDetected = this.detected
    this.inflightSystemProxyProbe = detectSystemProxyAsync()
      .catch((error) => {
        this.logger?.warn?.(`[dsh-chatgpt-subscription] Failed to detect system proxy: ${error instanceof Error ? error.message : String(error)}`)
        return null
      })
      .then((detected) => this.applyDetectedSystemProxy(detected, hadDetected, previous))
      .finally(() => {
        this.inflightSystemProxyProbe = null
      })
    return this.inflightSystemProxyProbe
  }

  getSystemProxy(force = false): string | null {
    const now = Date.now()
    if (!force && now - this.lastSystemProxyCheck < SYSTEM_PROXY_CACHE_TTL_MS) {
      return this.cachedSystemProxy
    }
    const previous = this.cachedSystemProxy
    const hadDetected = this.detected
    this.lastSystemProxyCheck = now
    this.detected = true
    try {
      this.cachedSystemProxy = this.systemProxyDetector()
    } catch (error) {
      this.cachedSystemProxy = null
      this.logger?.warn?.(`[dsh-chatgpt-subscription] Failed to detect system proxy: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Announce only the transition to a KNOWN proxy; null also means detection failed,
    // and acting on it would tear down a working route over one transient error.
    if (hadDetected && previous === null && this.cachedSystemProxy !== null) {
      for (const listener of [...this.proxyListeners]) {
        try {
          listener(this.cachedSystemProxy)
        } catch {
        }
      }
    }
    return this.cachedSystemProxy
  }

  /**
   * Deployment and card bypass lists merged, neither replacing the other. A reader
   * failure reads as "no bypass list", not "bypass everything"; the other source
   * still answers.
   */
  getNoProxyList(force = false): string {
    const now = Date.now()
    if (!force && now - this.lastNoProxyCheck < SYSTEM_PROXY_CACHE_TTL_MS) return this.cachedNoProxy
    this.lastNoProxyCheck = now
    this.cachedNoProxy = this.readNoProxyList()
    return this.cachedNoProxy
  }

  private readNoProxyList(): string {
    const parts: string[] = []
    try {
      parts.push(this.noProxyReader())
    } catch {
    }
    try {
      parts.push(this.getPreferences().noProxy ?? '')
    } catch {
    }
    return normalizeNoProxyList(parts.join(','))
  }

  /**
   * Observe a system proxy becoming known: null cannot distinguish "none" from
   * "detection failed", so consumers would otherwise keep their load-time decision.
   */
  onSystemProxyDetected(listener: SystemProxyListener): () => void {
    this.proxyListeners.add(listener)
    return () => { this.proxyListeners.delete(listener) }
  }

  /** A line's own entry decides; absent means `auto`. The shared pair remains the fallback. */
  resolveActiveProxyUrl(line?: string): string | null {
    const prefs = this.getPreferences()
    const entry: LineProxyConfigDto | undefined = line === undefined
      ? undefined
      : (prefs.lineProxies ?? {})[line as LineProxyProviderId]
    const mode: ProxyMode = entry?.mode ?? (line === undefined ? (prefs.proxyMode ?? 'auto') : DEFAULT_LINE_PROXY.mode)
    const customUrl = line === undefined ? prefs.customProxyUrl : (entry?.customProxyUrl ?? null)

    if (mode === 'direct') {
      return null
    }

    if (mode === 'custom') {
      return customUrl ? normalizeProxyUrl(customUrl) : null
    }

    return this.getSystemProxy()
  }

  private getOrCreateAgent(proxyUrl: string, allowH2?: boolean, poolKey?: string, headersTimeoutMs?: number, line?: string, bodyTimeoutMs?: number): ProxyAgent {
    const key = agentCacheKey(proxyUrl, allowH2, poolKey, headersTimeoutMs, line, bodyTimeoutMs)
    const existing = this.agents.get(key)
    if (existing instanceof ProxyAgent) return existing
    // Use the options-object form: undici's ProxyAgent takes one argument, so a second
    // is silently dropped and the connect timeout would never apply.
    const agent = new ProxyAgent(proxyAgentOptions(proxyUrl, allowH2, headersTimeoutMs, bodyTimeoutMs))
    this.remember(key, agent)
    return agent
  }

  /**
   * Node's global fetch shares one process-wide pool, so credentialed requests get
   * their own undici fetch/agent. HTTP/1.1 remains the default, matching global fetch.
   */
  private getOrCreateDirectAgent(
    poolKey: string,
    overrides?: {
      allowH2?: boolean
      omitAlpn?: boolean
      headersTimeoutMs?: number
      bodyTimeoutMs?: number
      keepAliveTimeoutMs?: number
      keepAliveMaxTimeoutMs?: number
      connections?: number
    },
  ): Agent {
    const key = directAgentKey(
      poolKey,
      overrides?.allowH2,
      overrides?.omitAlpn,
      overrides?.headersTimeoutMs,
      overrides?.bodyTimeoutMs,
      overrides?.keepAliveTimeoutMs,
      overrides?.keepAliveMaxTimeoutMs,
      overrides?.connections,
    )
    const existing = this.agents.get(key)
    if (existing instanceof Agent) return existing
    const agent = new Agent({
      allowH2: overrides?.allowH2 === true,
      ...(overrides?.headersTimeoutMs === undefined ? {} : { headersTimeout: overrides.headersTimeoutMs }),
      ...(overrides?.bodyTimeoutMs === undefined ? {} : { bodyTimeout: overrides.bodyTimeoutMs }),
      ...(overrides?.keepAliveTimeoutMs === undefined ? {} : { keepAliveTimeout: overrides.keepAliveTimeoutMs }),
      ...(overrides?.keepAliveMaxTimeoutMs === undefined ? {} : { keepAliveMaxTimeout: overrides.keepAliveMaxTimeoutMs }),
      ...(overrides?.connections === undefined ? {} : { connections: overrides.connections }),
      ...(overrides?.omitAlpn === true ? { connect: NATIVE_CONNECTOR } : {}),
    })
    this.remember(key, agent)
    return agent
  }

  private remember(key: string, agent: ProxyAgent | Agent): void {
    if (this.agents.size >= DISPATCHER_POOL_CAPACITY) {
      const oldest = this.agents.keys().next()
      if (!oldest.done) {
        const evicted = this.agents.get(oldest.value)
        this.agents.delete(oldest.value)
        // close(), not destroy(): an evicted pool may still be answering.
        void evicted?.close().catch(() => undefined)
      }
    }
    this.agents.set(key, agent)
  }

  private dispatchWith(
    input: Parameters<FetchLike>[0],
    init: Parameters<FetchLike>[1],
    dispatcher: ProxyAgent | Agent,
  ): Promise<Response> {
    return this.proxyFetchFn(input, { ...(init as any), dispatcher } as any) as unknown as Promise<Response>
  }

  /**
   * The dispatcher a WebSocket upgrade to `url` takes on `line`: that line's proxy, kept on
   * HTTP/1.1 because an upgrade is an HTTP/1.1 request, or undefined to connect directly (no
   * proxy, or a bypassed target). It has its own pool so a socket held open for a conversation
   * never occupies the line's fetch connections.
   */
  webSocketDispatcher(line: string, url: string): ProxyAgent | undefined {
    const activeProxy = this.resolveActiveProxyUrl(line)
    if (!activeProxy) return undefined
    if (shouldBypassProxy(url.replace(/^ws/i, 'http'), this.getNoProxyList())) return undefined
    return this.getOrCreateAgent(activeProxy, false, 'websocket', undefined, line)
  }

  /**
   * Follow this manager's proxy policy. `allowH2:false` keeps a caller's route on
   * HTTP/1.1 both proxied and direct. `credentialPools` keeps a multi-account
   * rotation from appearing as one connection with several identities.
   */
  createFetch(overrides?: {
    /**
     * Decides both the proxy and the dispatcher cache key: two lines with different
     * proxies must never share one ProxyAgent.
     */
    line?: string
    allowH2?: boolean
    credentialPools?: boolean
    stripHeaders?: readonly string[]
    omitAlpn?: boolean
    headersTimeoutMs?: number
    bodyTimeoutMs?: number
    keepAliveTimeoutMs?: number
    keepAliveMaxTimeoutMs?: number
    connections?: number
  }): FetchLike {
    const shape = <T extends object>(dispatcher: T): T => {
      const headers = overrides?.stripHeaders
      if (headers === undefined || headers.length === 0) return dispatcher
      const cached = this.shaped.get(dispatcher)
      if (cached !== undefined) return cached as T
      const shaped = stripDispatchHeaders(dispatcher, headers)
      this.shaped.set(dispatcher, shaped)
      return shaped
    }
    return async (input: Parameters<FetchLike>[0], init?: Parameters<FetchLike>[1]): Promise<Response> => {
      const poolKey = overrides?.credentialPools === true ? credentialPoolKey(init) : undefined
      const activeProxy = this.resolveActiveProxyUrl(overrides?.line)
      const requiresDirectAgent = poolKey !== undefined
        || overrides?.headersTimeoutMs !== undefined
        || overrides?.bodyTimeoutMs !== undefined
        || overrides?.keepAliveTimeoutMs !== undefined
        || overrides?.keepAliveMaxTimeoutMs !== undefined
        || overrides?.connections !== undefined

      if (!activeProxy) {
        return !requiresDirectAgent
          ? this.baseFetch(input, init)
          : this.dispatchWith(input, init, shape(this.getOrCreateDirectAgent(poolKey ?? 'shared', overrides)))
      }

      // Loopback or NO_PROXY targets are reached better directly; a fake-ip proxy
      // cannot reach its own host at all.
      if (shouldBypassProxy(requestTarget(input), this.getNoProxyList())) {
        return !requiresDirectAgent
          ? this.baseFetch(input, init)
          : this.dispatchWith(input, init, shape(this.getOrCreateDirectAgent(poolKey ?? 'shared', overrides)))
      }

      // Retry once only for a destroyed client; the per-URL cache would otherwise keep
      // failing instantly until the process restarts.
      for (let attempt = 0; ; attempt += 1) {
        try {
          const agent = shape(this.getOrCreateAgent(activeProxy, overrides?.allowH2, poolKey, overrides?.headersTimeoutMs, overrides?.line, overrides?.bodyTimeoutMs))
          return await this.dispatchWith(input, init, agent)
        } catch (error) {
          if (attempt === 0 && isDestroyedClientError(error)) {
            this.agents.delete(agentCacheKey(activeProxy, overrides?.allowH2, poolKey, overrides?.headersTimeoutMs, overrides?.line, overrides?.bodyTimeoutMs))
            continue
          }
          throw error
        }
      }
    }
  }

  dispose(): void {
    this.proxyListeners.clear()
    for (const agent of this.agents.values()) {
      // close(), not destroy(): destroy tears connections from under streaming answers;
      // close lets the in-flight request finish, then releases sockets.
      void agent.close().catch(() => undefined)
    }
    this.agents.clear()
  }
}
