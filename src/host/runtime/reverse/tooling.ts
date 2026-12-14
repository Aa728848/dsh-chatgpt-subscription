import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { delimiter, resolve } from 'node:path'
import type { ReverseToolCapability, ReverseToolingReport } from './tool-contract.ts'

const VERSION_TIMEOUT_MS = 2500
const VERSION_MAX_BUFFER = 16 * 1024

export interface ReverseToolingOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly pathExists?: (path: string) => Promise<boolean>
  readonly directoryExists?: (path: string) => Promise<boolean>
  readonly runVersion?: (command: string, args: readonly string[]) => Promise<string>
}

async function fileExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() } catch { return false }
}

async function directoryExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory() } catch { return false }
}

function runVersion(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolveResult, reject) => {
    execFile(command, [...args], {
      shell: false, timeout: VERSION_TIMEOUT_MS, maxBuffer: VERSION_MAX_BUFFER, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(error)
        return
      }
      resolveResult(`${stdout}\n${stderr}`.trim())
    })
  })
}

async function findOnPath(
  names: readonly string[], pathValue: string | undefined, platform: NodeJS.Platform, exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const directory of (pathValue ?? '').split(platform === 'win32' ? ';' : delimiter)) {
    if (directory.trim().length === 0) continue
    for (const name of names) {
      const candidate = resolve(directory.trim(), name)
      if (await exists(candidate)) return candidate
    }
  }
  return undefined
}

function firstVersionLine(output: string): string | undefined {
  const line = output.split(/\r?\n/).map(item => item.trim()).find(Boolean)
  return line === undefined ? undefined : line.slice(0, 256)
}

async function cliTool(
  provider: string, engine: string, names: readonly string[], versionArgs: readonly string[], operations: readonly string[],
  options: Required<Pick<ReverseToolingOptions, 'platform' | 'pathExists' | 'runVersion'>>, pathValue: string | undefined,
): Promise<ReverseToolCapability> {
  const path = await findOnPath(names, pathValue, options.platform, options.pathExists)
  if (path === undefined) {
    return { provider, engine, available: false, transport: 'cli', operations, reason: `${provider} was not found on PATH` }
  }
  if (options.platform === 'win32' && /\.(?:bat|cmd)$/i.test(path)) {
    // Do not invoke a batch launcher through a shell just to learn its version.
    return { provider, engine, available: true, transport: 'cli', operations, path }
  }
  try {
    const version = firstVersionLine(await options.runVersion(path, versionArgs))
    return { provider, engine, available: true, transport: 'cli', operations, path, ...(version === undefined ? {} : { version }) }
  } catch {
    return { provider, engine, available: false, transport: 'cli', operations, path, reason: `${provider} version probe failed or timed out` }
  }
}

async function installTool(
  provider: string, engine: string, rootValue: string | undefined, setting: string, executables: readonly string[], operations: readonly string[],
  options: Required<Pick<ReverseToolingOptions, 'pathExists' | 'directoryExists'>>,
): Promise<ReverseToolCapability> {
  const root = rootValue?.trim()
  if (root === undefined || root.length === 0 || !(await options.directoryExists(resolve(root)))) {
    return { provider, engine, available: false, transport: 'install', operations, reason: `set ${setting} to an existing installation directory` }
  }
  const rootPath = resolve(root)
  for (const executable of executables) {
    const path = resolve(rootPath, executable)
    if (await options.pathExists(path)) return { provider, engine, available: true, transport: 'install', operations, path }
  }
  return { provider, engine, available: false, transport: 'install', operations, reason: `${setting} does not contain a supported launcher` }
}

/** Read-only engine discovery: it never installs components or opens the target artifact. */
export async function detectReverseTooling(options: ReverseToolingOptions = {}): Promise<ReverseToolingReport> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const pathExists = options.pathExists ?? fileExists
  const directory = options.directoryExists ?? directoryExists
  const version = options.runVersion ?? runVersion
  const windows = platform === 'win32'
  const cliOptions = { platform, pathExists, runVersion: version }
  const installOptions = { pathExists, directoryExists: directory }
  const tools = await Promise.all([
    installTool('ghidra', 'Ghidra', env.GHIDRA_INSTALL_DIR, 'GHIDRA_INSTALL_DIR',
      windows ? ['analyzeHeadless.bat', 'support/analyzeHeadless.bat'] : ['analyzeHeadless', 'support/analyzeHeadless'],
      ['headless-import', 'decompile', 'disassemble', 'xrefs', 'call-graph'], installOptions),
    cliTool('radare2', 'radare2', windows ? ['r2.exe', 'radare2.exe'] : ['r2', 'radare2'], ['-v'],
      ['inspect', 'disassemble', 'xrefs', 'search', 'read-bytes'], cliOptions, env.PATH),
    cliTool('jadx', 'JADX', windows ? ['jadx.exe', 'jadx.bat', 'jadx.cmd'] : ['jadx'], ['--version'],
      ['android', 'java-decompile', 'xrefs', 'resources'], cliOptions, env.PATH),
    installTool('ida', 'IDA Pro', env.IDADIR, 'IDADIR',
      windows ? ['ida64.exe', 'idat64.exe', 'ida.exe', 'idat.exe'] : ['ida64', 'idat64', 'ida', 'idat'],
      ['headless-import', 'decompile', 'disassemble', 'xrefs', 'call-graph'], installOptions),
    installTool('binary-ninja', 'Binary Ninja', env.BINARY_NINJA_INSTALL_DIR, 'BINARY_NINJA_INSTALL_DIR',
      windows ? ['binaryninja.exe'] : ['binaryninja'],
      ['decompile', 'il', 'disassemble', 'xrefs', 'call-graph'], installOptions),
  ])
  return {
    tools,
    available: tools.filter(tool => tool.available).length,
    notes: [
      'Discovery does not install engines, start MCP servers, or open the target artifact.',
      'For MCP, inspect the live Code Mode tool list and schemas; do not infer availability from skill documentation.',
    ],
  }
}
