/**
 * Resolve the official Antigravity executable. A usable local CLI wins; a download is pinned by
 * version and SHA-256, stays under DSH's cache, and is never installed system-wide. Failed
 * extraction removes named files only; this module never recursively deletes.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { BINARY_CACHE_DIR, BINARY_ENV_VAR } from './types.ts'
import { createAcpProcessTemp } from './process-temp.ts'

/** One downloadable archive for one platform, transcribed from the official ACP Registry. */
export interface AcpBinaryRelease {
  /** Registry version this entry describes. */
  version: string
  url: string
  /** Expected SHA-256 of the archive; a mismatch is never executed. */
  sha256: string
  /** Executable inside the extracted archive, relative to the extraction root. */
  executable: string
  /** Executables the server spawns itself; they must sit beside it with execute permission. */
  companions: string[]
}

/**
 * Registry version pinned by this build. The archive is fetched from `dl.google.com` on
 * demand and is not redistributed with the package.
 */
export const ACP_BINARY_VERSION = '1.5.2'

/** Platform archives, keyed by `process.platform` + `process.arch`. */
export const ACP_BINARY_RELEASES: Readonly<Record<string, AcpBinaryRelease>> = {
  'win32-x64': {
    version: ACP_BINARY_VERSION,
    url: 'https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.5.2-windows-x86_64.zip',
    sha256: '5cbadd4f4df698572473d8890fc26ec2dc1724501f06e3a963941daec2bd21d6',
    executable: 'agy_acp_server.exe',
    companions: ['localharness_external.exe'],
  },
  'win32-arm64': {
    version: ACP_BINARY_VERSION,
    url: 'https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.5.2-windows-arm64.zip',
    sha256: '8a4b2ea8df2ffefae33309348752e9119d21a6d36090c0eb48631c2e8f5781ab',
    executable: 'agy_acp_server.exe',
    companions: ['localharness_external.exe'],
  },
  'darwin-arm64': {
    version: ACP_BINARY_VERSION,
    url: 'https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.5.2-darwin-arm64.zip',
    sha256: '123a16d5c40a8ac99e20f01a62b68dd860fd96b1c528dfb8eaa37ca8733d4845',
    executable: 'agy_acp_server.par',
    companions: ['localharness_external'],
  },
  'darwin-x64': {
    version: ACP_BINARY_VERSION,
    url: 'https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.5.2-darwin-x86_64.zip',
    sha256: '92addb5580577b5356d35484d72d1a113d9c5312ad766bcb304983aa8e3fbb06',
    executable: 'agy_acp_server.par',
    companions: ['localharness_external'],
  },
  'linux-x64': {
    version: ACP_BINARY_VERSION,
    url: 'https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-x86_64.zip',
    sha256: '99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852',
    executable: 'agy_acp_server.par',
    companions: ['localharness_external'],
  },
  'linux-arm64': {
    version: ACP_BINARY_VERSION,
    url: 'https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.2-linux-arm64.zip',
    sha256: 'e729e05ef54ef0763e48900032466b47fa7c9939cde257f93ba49410ab577acb',
    executable: 'agy_acp_server.par',
    companions: ['localharness_external'],
  },
}

/** Largest archive this line will download; the Linux x86_64 1.5.2 build is ~274 MB. */
export const ACP_MAX_ARCHIVE_BYTES = 384 * 1024 * 1024
export const ACP_DOWNLOAD_TIMEOUT_MS = 10 * 60_000

export interface ResolvedAcpBinary {
  /** Absolute path to the executable. */
  path: string
  /** How it was found. */
  kind: 'configured' | 'local-cli' | 'downloaded'
  /** The CLI version when it could be read. */
  version?: string
  /** A full CLI whose own ACP help advertises worker isolation. */
  processPerSession?: boolean
}

/**
 * Arguments for the resolved executable.
 * The registry's standalone server already speaks ACP on stdio and rejects the
 * full CLI's acp and disable-telemetry flags. Detect configured paths too.
 */
export function acpLaunchArgs(binary: ResolvedAcpBinary, platform = process.platform): string[] {
  const executable = path.basename(binary.path).toLowerCase()
  const standalone = binary.kind === 'downloaded'
    || executable === 'agy_acp_server.exe'
    || executable === 'agy_acp_server.par'
  if (!standalone) return ['acp', '--disable-telemetry', ...(binary.processPerSession ? ['--process-per-session'] : [])]
  // The official Registry requires an empty uid for both Linux standalone builds.
  return platform === 'linux' ? ['--uid='] : []
}

/** Where a resolution attempt looked and what it found, for the status card. */
export interface AcpBinaryDiagnostics {
  /** Every candidate path tried, in order. */
  tried: string[]
  /** The failure that ended the search, when nothing usable was found. */
  error?: string
  /**
   * True when the search ended before installing: nothing local was found and
   * this read was not allowed to download. The card says so instead of claiming
   * the download failed - it was never attempted.
   */
  deferred?: boolean
}

/** Test seams so this module can be exercised with no network and no home directory. */
export interface AcpBinaryOptions {
  /** Platform key; defaults to the running platform. */
  platform?: string
  /** Directory the download cache lives in. */
  cacheRoot?(): string
  fetchFn?: typeof fetch
  /** Environment consulted for the executable override. */
  env?: NodeJS.ProcessEnv

  home?(): string
  /** Reads the CLI version; returns undefined when the binary does not answer. */
  readVersion?(command: string): Promise<string | undefined>
  readAcpHelp?(command: string): Promise<string | undefined>
  /**
   * Whether a missing executable may be downloaded. Passive reads defer installation; only
   * explicit refresh, self-check, or turn requests may fetch it. Defaults to true.
   */
  download?: boolean
}

/** How long a resolved executable is reused before the disk is read again. */
export const BINARY_CACHE_TTL_MS = 5 * 60_000

/** One resolution result, exactly as the resolver returned it. */
export interface AcpBinaryResolution {
  binary?: ResolvedAcpBinary
  diagnostics: AcpBinaryDiagnostics
}

/** Candidate paths the local CLI may live at, most specific first. */
export function localCliCandidates(home: string, platform: string): string[] {
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']
  return names.map((name) => path.join(home, '.gemini', 'bin', name))
}

/** Absolute path of the cached executable for one release. */
export function cachedExecutablePath(root: string, release: AcpBinaryRelease): string {
  return path.join(root, release.version, release.executable)
}

/**
 * Check that a downloaded release is complete and executable. A cache written by an older
 * build kept both files but dropped their Unix modes, so repair only their owner execute bit.
 * A missing companion forces the caller to download again rather than return half a cache.
 */
async function prepareCachedRelease(directory: string, release: AcpBinaryRelease): Promise<boolean> {
  for (const name of [release.executable, ...release.companions]) {
    const target = path.join(directory, name)
    const stat = await fs.stat(target).catch(() => undefined)
    if (stat === undefined || !stat.isFile()) return false
    if (process.platform === 'win32' || (stat.mode & 0o100) !== 0) continue
    try {
      await fs.chmod(target, (stat.mode & 0o777) | 0o100)
    } catch {
      return false
    }
    const repaired = await fs.stat(target).catch(() => undefined)
    if (repaired === undefined || (repaired.mode & 0o100) === 0) return false
  }
  return true
}

/**
 * Resolve the executable this line should run. Order: an explicit setting, the environment override,
 * the local Antigravity CLI, then the verified download. A candidate that exists but does not answer
 * `--version` is skipped rather than reported as usable - a broken shim on PATH is the commonest way
 * this goes wrong, and failing at resolution is a far better error than failing mid-turn.
 */
export async function resolveAcpBinary(
  configured: string | null,
  options: AcpBinaryOptions = {},
): Promise<{ binary?: ResolvedAcpBinary; diagnostics: AcpBinaryDiagnostics }> {
  const platform = options.platform ?? `${process.platform}-${process.arch}`
  const env = options.env ?? process.env
  const home = options.home?.() ?? os.homedir()
  const tried: string[] = []
  const readVersion = options.readVersion ?? ((file: string) => readCliInfo(file, ['--version']))

  const candidates: Array<{ path: string; kind: ResolvedAcpBinary['kind'] }> = []
  if (configured !== null && configured !== '') candidates.push({ path: configured, kind: 'configured' })
  const fromEnv = env[BINARY_ENV_VAR]?.trim()
  if (fromEnv !== undefined && fromEnv !== '') candidates.push({ path: fromEnv, kind: 'configured' })
  for (const candidate of localCliCandidates(home, platform.split('-')[0] ?? process.platform)) {
    candidates.push({ path: candidate, kind: 'local-cli' })
  }

  for (const candidate of candidates) {
    tried.push(candidate.path)
    if (!(await exists(candidate.path))) continue
    const version = await readVersion(candidate.path).catch(() => undefined)
    // A file that exists but does not answer is not this line's executable.
    if (version === undefined) continue
    const binary: ResolvedAcpBinary = { ...candidate, version: version.split(/\r?\n/, 1)[0]! }
    if (acpLaunchArgs(binary)[0] === 'acp' && (options.readAcpHelp || !options.readVersion)) {
      const help = await (options.readAcpHelp?.(candidate.path) ?? readCliInfo(candidate.path, ['acp', '--help'])).catch(() => undefined)
      if (help && /(?:^|\s)--process-per-session(?:[\s=,]|$)/m.test(help)) binary.processPerSession = true
    }
    return { binary, diagnostics: { tried } }
  }

  const release = ACP_BINARY_RELEASES[platform]
  if (release === undefined) {
    return {
      diagnostics: { tried, error: `No official Antigravity ACP archive is published for ${platform}.` },
    }
  }
  const root = options.cacheRoot?.() ?? path.join(dshHomeDir(), 'cache', BINARY_CACHE_DIR)
  const cachedPath = cachedExecutablePath(root, release)
  tried.push(cachedPath)
  if (await prepareCachedRelease(path.dirname(cachedPath), release)) {
    return { binary: { path: cachedPath, kind: 'downloaded', version: release.version }, diagnostics: { tried } }
  }
  if (options.download === false) {
    // A passive read stops here. The sentence is composed for the card directly -
    // it is not a "download failed" detail, because no download was attempted -
    // and that is what the `deferred` flag tells the route about it.
    return {
      diagnostics: {
        tried,
        deferred: true,
        error: 'No Antigravity CLI (agy) is installed yet. This line downloads the official ACP server the first time you start a turn, run the self-check, or press refresh.',
      },
    }
  }
  try {
    const downloaded = await downloadRelease(release, root, options.fetchFn ?? fetch)
    return { binary: { path: downloaded, kind: 'downloaded', version: release.version }, diagnostics: { tried } }
  } catch (error) {
    return {
      diagnostics: {
        tried,
        error: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

/**
 * A cached answer to "which executable may this line run?". Resolution touches the disk once per
 * candidate and spawns `agy --version` to prove the file answers, which is not something a page render
 * should do. A cached *passive* answer is never served to an active caller: if the reading was taken
 * without permission to download and found nothing, a turn asking the same question must still be
 * allowed to fetch the release.
 */
export class AcpBinaryCache {
  private value: AcpBinaryResolution | undefined
  private fetchedAt = 0
  private withDownload = false
  private inflight: Promise<AcpBinaryResolution> | undefined
  /** Whether the in-flight read is allowed to install. */
  private inflightDownload = false


  constructor(
    private readonly resolve: (options: { download?: boolean }) => Promise<AcpBinaryResolution>,
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = BINARY_CACHE_TTL_MS,
  ) {}

  /** The cached answer, when one is still valid. */
  peek(): AcpBinaryResolution | undefined {
    if (this.value === undefined) return undefined
    return this.now() - this.fetchedAt < this.ttlMs ? this.value : undefined
  }

  /**
   * Read the resolution, reusing a valid answer or one in-flight read.
   */
  async read(options: { force?: boolean; download?: boolean } = {}): Promise<AcpBinaryResolution> {
    if (options.force !== true) {
      const cached = this.peek()
      // A passive reading that found nothing must not hide the download from an
      // active caller asking the same question moments later.
      const usable = cached !== undefined
        && (options.download !== true || this.withDownload || cached.binary !== undefined)
      if (usable) return cached
    }
    const download = options.download !== false
    if (this.inflight !== undefined) {
      // Same rule as a cached answer: a read that may not install cannot answer a
      // caller that may. Waiting for it to settle and then resolving again is what
      // keeps a turn from reporting "not installed" because a page render happened
      // to be reading the disk at that moment.
      if (!(download && !this.inflightDownload)) return this.inflight
      await this.inflight.catch(() => undefined)
      return this.read(options)
    }
    const promise = this.resolve({ download })
      .then((value) => {
        if (this.inflight !== promise) return value
        this.value = value
        this.fetchedAt = this.now()
        this.withDownload = download
        return value
      })
      .finally(() => {
        if (this.inflight === promise) this.inflight = undefined
      })
    this.inflight = promise
    this.inflightDownload = download
    return promise
  }

  /** Forget the answer, e.g. because the configured path just changed. */
  invalidate(): void {
    this.inflight = undefined
    this.value = undefined
    this.fetchedAt = 0
    this.withDownload = false
  }
}

/** Read response bytes with a running byte budget; cancel and stop pulling the moment the budget is crossed. */
async function readBoundedArchiveBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const body = response.body
  if (body === null) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  const onAbort = (): void => { void reader.cancel(signal.reason).catch(() => undefined) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel('archive byte budget exceeded').catch(() => undefined)
        throw new Error('The Antigravity ACP archive is larger than this line will download.')
      }
      chunks.push(Buffer.from(value))
    }
    signal.throwIfAborted()
    return Buffer.concat(chunks, total)
  } finally {
    signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

/**
 * Download and extract one release. The archive streams under a running byte budget and an overall timeout,
 * is hashed once whole, and only then extracted; an entry whose path escapes the extraction root is skipped,
 * and a mismatched hash or failure deletes the archive by name and throws.
 */
export async function downloadRelease(
  release: AcpBinaryRelease,
  root: string,
  fetchFn: typeof fetch,
  options?: { timeoutMs?: number; maxBytes?: number },
): Promise<string> {
  const timeoutMs = options?.timeoutMs !== undefined && Number.isSafeInteger(options.timeoutMs)
    && options.timeoutMs > 0 && options.timeoutMs <= 2_147_483_647
    ? options.timeoutMs
    : ACP_DOWNLOAD_TIMEOUT_MS
  const maxBytes = options?.maxBytes !== undefined && Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : ACP_MAX_ARCHIVE_BYTES
  const timeout = AbortSignal.timeout(timeoutMs)
  const directory = path.join(root, release.version)
  const archivePath = path.join(directory, path.basename(new URL(release.url).pathname))
  await fs.mkdir(directory, { recursive: true })
  try {
    const response = await fetchFn(release.url, { redirect: 'error', signal: timeout }).catch((error: unknown) => {
      if (timeout.aborted) throw new Error('The Antigravity ACP archive download timed out.')
      throw error
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`The Antigravity ACP archive answered HTTP ${response.status}.`)
    }
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('The Antigravity ACP archive is larger than this line will download.')
    }
    const bytes = await readBoundedArchiveBody(response, maxBytes, timeout).catch((error: unknown) => {
      if (timeout.aborted) throw new Error('The Antigravity ACP archive download timed out.')
      throw error
    })
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== release.sha256) {
      throw new Error(`The Antigravity ACP archive does not match the published sha256 (expected ${release.sha256}, got ${digest}).`)
    }
    await fs.writeFile(archivePath, bytes)
    await extractZipEntries(archivePath, directory)
    const executable = path.join(directory, release.executable)
    if (!(await prepareCachedRelease(directory, release))) {
      throw new Error(`The Antigravity ACP archive did not provide usable executables: ${[release.executable, ...release.companions].join(', ')}.`)
    }
    return executable
  } catch (error) {
    // Remove the partial archive by name. A recursive delete of the cache root is
    // exactly what this repository forbids - and the archive is the only file this
    // function is responsible for.
    await fs.rm(archivePath, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Whether one path exists and is a file. */
async function exists(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate)
    return stat.isFile()
  } catch {
    return false
  }
}

/** Use the resolved executable, never an unrelated command on PATH. */
async function readCliInfo(command: string, args: string[]): Promise<string | undefined> {
  const { execFile } = await import('node:child_process')
  const temp = createAcpProcessTemp()
  return new Promise<string | undefined>((resolve) => {
    try {
      execFile(command, args, { timeout: 8_000, maxBuffer: 256 * 1024, windowsHide: true, env: temp.environment }, (error, stdout) => {
        temp.release()
        if (error !== null) {
          resolve(undefined)
          return
        }
        resolve(stdout.trim() || undefined)
      })
    } catch {
      temp.release()
      resolve(undefined)
    }
  })
}

/**
 * Extract the entries of a ZIP this line downloaded itself. Deliberately narrow: stored or deflated
 * entries only, no encryption, no path outside the destination. The archive comes from a pinned URL
 * with a verified hash, so this is defence in depth rather than the only barrier.
 */
export async function extractZipEntries(archivePath: string, destination: string): Promise<void> {
  const { inflateRawSync } = await import('node:zlib')
  const bytes = await fs.readFile(archivePath)
  const eocd = findEndOfCentralDirectory(bytes)
  if (eocd === undefined) throw new Error('The Antigravity ACP archive is not a readable ZIP file.')
  const entryCount = bytes.readUInt16LE(eocd + 10)
  let offset = bytes.readUInt32LE(eocd + 16)
  for (let index = 0; index < entryCount; index += 1) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) break
    const versionMadeBy = bytes.readUInt16LE(offset + 4)
    const method = bytes.readUInt16LE(offset + 10)
    const compressedSize = bytes.readUInt32LE(offset + 20)
    const nameLength = bytes.readUInt16LE(offset + 28)
    const extraLength = bytes.readUInt16LE(offset + 30)
    const commentLength = bytes.readUInt16LE(offset + 32)
    const externalAttributes = bytes.readUInt32LE(offset + 38)
    const localOffset = bytes.readUInt32LE(offset + 42)
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength
    const name = rawName.replace(/\\/g, '/')
    if (name.endsWith('/')) continue
    // A path that climbs out of the destination is never written.
    if (name.startsWith('../') || name.includes('/../') || path.isAbsolute(name)) continue
    const target = path.join(destination, name)
    if (!target.startsWith(destination)) continue
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) continue
    const localNameLength = bytes.readUInt16LE(localOffset + 26)
    const localExtraLength = bytes.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = bytes.subarray(dataStart, dataStart + compressedSize)
    const content = method === 0 ? data : method === 8 ? inflateRawSync(data) : undefined
    if (content === undefined) continue
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, content)
    await applyZipEntryMode(target, versionMadeBy, externalAttributes)
  }
}

/**
 * Restore the execute bits a Unix-built ZIP records in its central directory. Only those bits are
 * merged into the usual 0644 mode: setuid/setgid/sticky and group-write bits are never carried over.
 * Returns undefined for non-executable entries and for archives built on other host systems.
 */
export function zipEntryExecutableMode(versionMadeBy: number, externalAttributes: number): number | undefined {
  if ((versionMadeBy >>> 8) !== 3) return undefined
  const executeBits = (externalAttributes >>> 16) & 0o111
  return executeBits === 0 ? undefined : 0o644 | executeBits
}

/** Apply one ZIP entry mode without letting a chmod failure abort extraction. */
async function applyZipEntryMode(target: string, versionMadeBy: number, externalAttributes: number): Promise<void> {
  if (process.platform === 'win32') return
  const mode = zipEntryExecutableMode(versionMadeBy, externalAttributes)
  if (mode === undefined) return
  await fs.chmod(target, mode).catch(() => undefined)
}

/** Locate the ZIP end-of-central-directory record. */
function findEndOfCentralDirectory(bytes: Buffer): number | undefined {
  const minimum = Math.max(0, bytes.length - 65_557)
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) return offset
  }
  return undefined
}
