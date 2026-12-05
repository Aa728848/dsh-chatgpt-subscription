/**
 * Per-process temporary storage for the official Antigravity executable.
 *
 * The standalone Windows server is a PyInstaller onefile: it unpacks a large
 * `_MEI` tree beneath TMP/TEMP and removes that tree itself during a graceful
 * exit. Keeping every launch under DSH's own cache prevents a killed or polled
 * process from writing into the user's system TEMP. Cleanup here is deliberately
 * non-recursive: only the empty run directory owned by this module is removed.
 */
import { mkdirSync, mkdtempSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

export interface AcpProcessTemp {
  /** Private directory passed through TMP, TEMP and TMPDIR. */
  directory: string
  /** Credential-scrubbed environment containing the isolated temp overrides. */
  environment: NodeJS.ProcessEnv
  /** Remove the run directory only when it is empty; never remove its contents. */
  release(): void
}

/** Create one launch's temporary directory beneath DSH's ACP process cache. */
export function createAcpProcessTemp(tempRoot?: string): AcpProcessTemp {
  const root = tempRoot ?? path.join(dshHomeDir(), 'cache', 'antigravity-acp', 'process-tmp')
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(path.join(root, 'run-'))
  return {
    directory,
    environment: isolatedTempEnvironment(directory),
    release: () => {
      try {
        rmdirSync(directory)
      } catch {
        // A live or killed onefile may still own files here. Its owner, not a
        // recursive host-side delete, is responsible for those files.
      }
    },
  }
}

/** Desktop keyring socket/PID handles are IPC pointers, not secrets. */
const KEYRING_IPC_ENV = /^(?:GNOME_KEYRING_CONTROL|GNOME_KEYRING_PID)$/i

/** Redirect every PyInstaller-supported temp variable to this launch's directory. */
export function isolatedTempEnvironment(
  directory: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (!KEYRING_IPC_ENV.test(key) && /key|token|secret|password|credential/i.test(key)) continue
    // Windows environment names are case-insensitive. An inherited Temp/tmp
    // variant must not win over the explicit entries below.
    if (/^(?:tmp|temp|tmpdir)$/i.test(key)) continue
    environment[key] = value
  }
  if (platform === 'win32') {
    ensureWindowsBrowserEnv(environment)
  }
  environment.TMP = directory
  environment.TEMP = directory
  environment.TMPDIR = directory
  return environment
}

/**
 * Keep `HOME` and `%SystemRoot%\\System32` available on Windows so the official
 * `agy` CLI can locate its config directory and launch `rundll32.exe` for OAuth.
 */
function ensureWindowsBrowserEnv(environment: NodeJS.ProcessEnv): void {
  const hasHome = Object.keys(environment).some((key) => /^home$/i.test(key) && (environment[key] ?? '') !== '')
  if (!hasHome) {
    const userProfileKey = Object.keys(environment).find((key) => /^userprofile$/i.test(key))
    const userProfile = userProfileKey === undefined ? undefined : environment[userProfileKey]
    if (userProfile !== undefined && userProfile !== '') environment.HOME = userProfile
  }
  const rootKey = Object.keys(environment).find((key) => /^(?:systemroot|windir)$/i.test(key))
  const systemRoot = rootKey === undefined ? undefined : environment[rootKey]
  if (systemRoot === undefined || systemRoot === '') return
  const system32 = path.win32.join(systemRoot, 'System32')
  const normalizedTarget = system32.replace(/[\\/]+$/u, '').toLowerCase()
  const pathKey = Object.keys(environment).find((key) => /^path$/i.test(key)) ?? 'PATH'
  const current = environment[pathKey] ?? ''
  const entries = current.split(';').filter((entry) => entry.trim() !== '')
  const alreadyPresent = entries.some((entry) => entry.trim().replace(/[\\/]+$/u, '').toLowerCase() === normalizedTarget)
  if (!alreadyPresent) {
    environment[pathKey] = entries.length === 0 ? system32 : `${current};${system32}`
  }
}
