import { unlink } from 'node:fs/promises'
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
   * spawns `powershell.exe` (~200 ms) several times per settings request.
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
      const result = await runPowerShell(UNPROTECT_SCRIPT, this.path, '')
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
    const result = await runPowerShell(PROTECT_SCRIPT, this.path, JSON.stringify(value))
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

function runPowerShell(script: string, path: string, stdin: string): Promise<ProcessResult> {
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
