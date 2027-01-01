import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { CredentialReadCache, fileCredentialIdentity } from '../../common/credential-read-cache.ts'
import type { CredentialStore, TokenStore, StoredOAuthCredentials } from './token-store.ts'
import { CorruptStoredDocumentError, parseStoredCredentials } from './token-store.ts'
import { t } from '../../common/i18n/index.ts'

const PROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
$path = $env:DSH_CODEX_TOKEN_PATH
$plain = [Console]::In.ReadToEnd()
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$cipher = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
$directory = [IO.Path]::GetDirectoryName($path)
[IO.Directory]::CreateDirectory($directory) | Out-Null
$temporary = $path + '.tmp-' + [Guid]::NewGuid().ToString('N')
try {
  [IO.File]::WriteAllBytes($temporary, $cipher)
  if ([IO.File]::Exists($path)) {
    [IO.File]::Replace($temporary, $path, [System.Management.Automation.Language.NullString]::Value)
  } else {
    [IO.File]::Move($temporary, $path)
  }
} finally {
  if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
}
`

const UNPROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
$path = $env:DSH_CODEX_TOKEN_PATH
if (-not [IO.File]::Exists($path)) { exit 3 }
$cipher = [IO.File]::ReadAllBytes($path)
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
`

export function defaultDpapiCredentialPath(): string {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(dshHome, 'storages', 'dsh-chatgpt-subscription', 'oauth.dpapi')
}

export class WindowsDpapiCredentialStore<T> implements CredentialStore<T> {
  readonly storage = { kind: 'windows-dpapi', encrypted: true } as const
  /**
   * Decrypted snapshot validated against file mtime and size. An uncached read
   * uses in-process DPAPI when available and otherwise spawns `powershell.exe`.
   */
  private readonly cache = new CredentialReadCache<T>(() => fileCredentialIdentity(this.path))

  private readonly path: string
  private readonly parse: (value: unknown) => T

  constructor(path: string, parse: (value: unknown) => T) {
    this.path = path
    this.parse = parse
    if (process.platform !== 'win32') throw new Error('Windows DPAPI storage requires Windows')
    if (dirname(path) === path) throw new Error('invalid DPAPI credential path')
  }

  async load(): Promise<T | null> {
    return this.cache.load(async () => {
      const result = await runDpapi(UNPROTECT_SCRIPT, this.path, '')
      if (result.code === 3) return null
      if (result.code !== 0) throw new Error('DPAPI credential read failed')
      try {
        return this.parse(JSON.parse(result.stdout) as unknown)
      } catch {
        throw new CorruptStoredDocumentError(t('storage.dpapiPayloadInvalid'))
      }
    })
  }

  async save(value: T): Promise<void> {
    const result = await runDpapi(PROTECT_SCRIPT, this.path, JSON.stringify(value))
    if (result.code !== 0) throw new Error('DPAPI credential write failed')
    // Drop rather than replace: the write verification must read the encrypted file.
    this.cache.invalidate()
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.path)
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) {
        throw new Error('DPAPI credential deletion failed', { cause: error })
      }
    }
    this.cache.invalidate()
  }
}

export class WindowsDpapiTokenStore extends WindowsDpapiCredentialStore<StoredOAuthCredentials> implements TokenStore {
  constructor(path = defaultDpapiCredentialPath()) {
    super(path, parseStoredCredentials)
  }
}

interface ProcessResult {
  code: number
  stdout: string
}

/**
 * A healthy helper costs ~200 ms, but a cold Windows runner can legitimately
 * take longer while scanning a fresh dependency tree. 30 s keeps the guard
 * bounded without turning that slow read into a timeout failure.
 */
const POWERSHELL_HELPER_TIMEOUT_MS = 30_000

export interface NativeDpapiBackend {
  protect(plain: Uint8Array): Buffer | null
  unprotect(cipher: Uint8Array): Buffer | null
}

interface KoffiLike {
  load(dll: string): { func(name: string, ret: string, args: unknown[]): (...params: unknown[]) => unknown }
  struct(name: string, fields: Record<string, string>): unknown
  pointer(type: unknown): unknown
  out(type: unknown): unknown
  decode(ptr: unknown, type: string, length: number): Uint8Array
}

interface DpapiBlobOut {
  cbData?: number
  pbData?: unknown
}

const CRYPTPROTECT_UI_FORBIDDEN = 1
const DUMMY_BLOB_BUF = Buffer.alloc(1)
let cachedNativeDpapi: NativeDpapiBackend | null | undefined
let nativeDpapiOverride: NativeDpapiBackend | null | undefined

/** Test seam for exercising the in-process DPAPI path without requiring native koffi in devDependencies. */
export function setNativeDpapiBackendForTests(backend: NativeDpapiBackend | null | undefined): void {
  nativeDpapiOverride = backend
}

function loadNativeDpapiKoffi(): NativeDpapiBackend | null {
  if (nativeDpapiOverride !== undefined) return nativeDpapiOverride
  if (process.platform !== 'win32') return null
  if (cachedNativeDpapi !== undefined) return cachedNativeDpapi
  try {
    let koffi: KoffiLike | null = null
    const roots: string[] = []
    if (process.argv[1]) roots.push(process.argv[1])
    // Credentials must never cross into native code resolved from an untrusted workspace.
    roots.push(import.meta.url)
    for (const root of roots) {
      try {
        const loaded = createRequire(root)('koffi') as KoffiLike | undefined
        if (loaded && typeof loaded.load === 'function') {
          koffi = loaded
          break
        }
      } catch {
        // Optional host dependency: fall back to the next search root or PowerShell.
      }
    }
    if (!koffi) {
      cachedNativeDpapi = null
      return null
    }
    const crypt32 = koffi.load('Crypt32.dll')
    const kernel32 = koffi.load('Kernel32.dll')
    const blobStruct = koffi.struct('DSH_SUB_DPAPI_DATA_BLOB', {
      cbData: 'uint32',
      pbData: 'void *',
    })
    const cryptProtectData = crypt32.func('CryptProtectData', 'int', [
      koffi.pointer(blobStruct),
      'void *',
      'void *',
      'void *',
      'void *',
      'uint32',
      koffi.out(koffi.pointer(blobStruct)),
    ])
    const cryptUnprotectData = crypt32.func('CryptUnprotectData', 'int', [
      koffi.pointer(blobStruct),
      'void *',
      'void *',
      'void *',
      'void *',
      'uint32',
      koffi.out(koffi.pointer(blobStruct)),
    ])
    const localFree = kernel32.func('LocalFree', 'void *', ['void *'])
    const invoke = (
      fn: (...params: unknown[]) => unknown,
      inputBytes: Uint8Array,
    ): Buffer | null => {
      const input = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes)
      const outBlob: DpapiBlobOut = {}
      const ok = fn(
        { cbData: input.length, pbData: input.length > 0 ? input : DUMMY_BLOB_BUF },
        null,
        null,
        null,
        null,
        CRYPTPROTECT_UI_FORBIDDEN,
        outBlob,
      )
      if (!ok) return null
      try {
        return outBlob.cbData && outBlob.cbData > 0
          ? Buffer.from(koffi!.decode(outBlob.pbData, 'uint8', outBlob.cbData))
          : Buffer.alloc(0)
      } finally {
        if (outBlob.pbData) localFree(outBlob.pbData)
      }
    }
    cachedNativeDpapi = {
      protect: (plain) => invoke(cryptProtectData, plain),
      unprotect: (cipher) => invoke(cryptUnprotectData, cipher),
    }
    return cachedNativeDpapi
  } catch {
    cachedNativeDpapi = null
    return null
  }
}

async function runNativeDpapi(script: string, filePath: string, stdin: string): Promise<ProcessResult | null> {
  const native = loadNativeDpapiKoffi()
  if (!native) return null
  if (script === UNPROTECT_SCRIPT) {
    let cipher: Buffer
    try {
      cipher = await readFile(filePath)
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return { code: 3, stdout: '' }
      }
      return { code: 1, stdout: '' }
    }
    const plain = native.unprotect(cipher)
    if (!plain) return { code: 1, stdout: '' }
    return { code: 0, stdout: plain.toString('utf8') }
  }
  if (script === PROTECT_SCRIPT) {
    const cipher = native.protect(Buffer.from(stdin, 'utf8'))
    if (!cipher) return { code: 1, stdout: '' }
    const tempPath = `${filePath}.tmp-${randomUUID().replace(/-/g, '')}`
    try {
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(tempPath, cipher)
      await rename(tempPath, filePath)
      return { code: 0, stdout: '' }
    } catch {
      return { code: 1, stdout: '' }
    } finally {
      try {
        await unlink(tempPath)
      } catch {
        // Already renamed or never created.
      }
    }
  }
  return null
}

async function runDpapi(script: string, path: string, stdin: string): Promise<ProcessResult> {
  const nativeResult = await runNativeDpapi(script, path, stdin)
  if (nativeResult !== null) return nativeResult
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, DSH_CODEX_TOKEN_PATH: path },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderrLength = 0
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('DPAPI helper timed out'))
    }, POWERSHELL_HELPER_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 1 << 20) child.kill()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrLength += chunk.length
      if (stderrLength > 1 << 20) child.kill()
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout })
    })
    child.stdin.end(stdin)
  })
}
