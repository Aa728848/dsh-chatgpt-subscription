/**
 * Put this package's bundled agent presets in front of the running harness, either by
 * runtime declaration or by copying into the harness-home preset root.
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PresetHost, PresetInstall } from './agent-preset.ts'

export const BUNDLED_PRESET_IDS: readonly string[] = ['dispatch', 'reverse', 'direct']

/** Retired preset ids still removed from the discovery root. */
export const RETIRED_PRESET_IDS: readonly string[] = ['team', 'worker', 'verifier', 'explore', 'swarm']

const MTIME_TOLERANCE_MS = 1000

const REWRITABLE_EXTENSIONS: readonly string[] = ['.yml', '.yaml']

/** Packages renamed across harness releases, mapped to the current spelling. */
export const RENAMED_PACKAGES: ReadonlyMap<string, string> = new Map([
  ['@deepseek-ai/dsh-workflow-worker-thread', '@deepseek-ai/dsh-workflow-ptc'],
])

/**
 * Rows some supported harness generation does not ship. An unresolved enabled row makes
 * the whole preset unresolvable, so such rows must be disabled instead.
 */
const OPTIONALLY_ABSENT_PACKAGES: readonly string[] = [
  '@deepseek-ai/dsh-progress-updates',
  '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-workflow-worker-thread',
  '@deepseek-ai/dsh-tool-cua',
  '@deepseek-ai/dsh-tool-present',
  '@deepseek-ai/dsh-tool-schedule',
  '@deepseek-ai/dsh-tool-document',
  '@deepseek-ai/dsh-plugin-manager/tools',
  '@deepseek-ai/dsh-tool-subagent-control/list-agents',
  // This plugin's own subpath exports. A synced preset tree can outlive the plugin build
  // that wrote it, so a missing export disables only that row instead of breaking the preset.
  '@eddyskywalker/dsh-chatgpt-subscription/plan-mode-pipeline',
  '@eddyskywalker/dsh-chatgpt-subscription/plan-mode',
  '@eddyskywalker/dsh-chatgpt-subscription/tool-result-pruner',
  '@eddyskywalker/dsh-chatgpt-subscription/reverse-board',
  '@eddyskywalker/dsh-chatgpt-subscription/swarm-board',
]

/** Harness home directory, matching the host's resolution. */
function dshHomeDir(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

/**
 * The harness entry script's directory when this process is the harness. Packages live
 * beside the installation, not in this plugin's dependency tree.
 */
function harnessEntryDir(entryScript: string | undefined): string | undefined {
  if (!entryScript) return undefined
  const absolute = resolve(entryScript)
  try {
    return dirname(realpathSync(absolute))
  } catch {
    return dirname(absolute)
  }
}

export function candidatePackageRoots(entryScript: string | undefined = process.argv[1]): string[] {
  const roots = new Set<string>()
  const entryDir = harnessEntryDir(entryScript)
  if (entryDir !== undefined) roots.add(entryDir)
  const home = dshHomeDir()
  const profilesDir = join(home, 'profiles')
  if (existsSync(profilesDir)) {
    roots.add(profilesDir)
    try {
      for (const entry of readdirSync(profilesDir)) {
        const full = join(profilesDir, entry)
        try {
          if (statSync(full).isDirectory()) roots.add(full)
        } catch {}
      }
    } catch {}
  }
  try {
    const cwd = process.cwd()
    if (cwd) roots.add(cwd)
  } catch {}
  try {
    roots.add(packageRoot())
  } catch {}
  return [...roots]
}

function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(exportTargets)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(exportTargets)
  return []
}

function packageNameOf(specifier: string): string {
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
}

/**
 * Whether a package or exported subpath is installed in any candidate node_modules
 * tree. A subpath needs its own exact exports key; the package root is not enough.
 */
export function packageInstalled(
  specifier: string,
  roots: readonly string[] = candidatePackageRoots(),
): boolean {
  const pkg = packageNameOf(specifier)
  const subpath = specifier.slice(pkg.length)
  for (const root of roots) {
    let dir = root
    for (;;) {
      const manifestPath = join(dir, 'node_modules', pkg, 'package.json')
      if (existsSync(manifestPath)) {
        if (subpath === '') return true
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { exports?: Record<string, unknown> }
          const exports = manifest.exports
          if (exports === undefined) return false
          const key = `.${subpath}`
          if (Object.prototype.hasOwnProperty.call(exports, key)) return true
          // Wildcard exports count as installed; otherwise capability probes miss shipped source
          // files and fall back to a weaker preset.
          for (const [pattern, target] of Object.entries(exports)) {
            const star = pattern.indexOf('*')
            if (star < 0) continue
            const prefix = pattern.slice(0, star)
            const suffix = pattern.slice(star + 1)
            if (!key.startsWith(prefix) || !key.endsWith(suffix) || key.length < prefix.length + suffix.length) continue
            const filled = key.slice(prefix.length, key.length - suffix.length)
            if (exportTargets(target).some(value => existsSync(join(dirname(manifestPath), value.replaceAll('*', filled))))) return true
          }
          return false
        } catch {
          return false
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return false
}

/**
 * Packages intentionally loaded from this plugin's dependency closure. Every other
 * harness row must resolve from the installation that mounts the preset.
 */
const PLUGIN_RESOLVED_PACKAGES: readonly string[] = [
  '@eddyskywalker/dsh-chatgpt-subscription',
]

function pathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Whether a plugin-side resolution points into the harness installation, walking
 * ancestors the way Node resolves node_modules.
 */
function resolvedFromHarness(resolved: unknown, entryDir: string, specifier: string): boolean {
  if (typeof resolved !== 'string') return false
  let path: string
  try {
    path = fileURLToPath(resolved)
  } catch {
    return false
  }
  const pkg = packageNameOf(specifier)
  let dir = entryDir
  for (;;) {
    if (pathInside(join(dir, 'node_modules', pkg), path)) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

type ModuleResolver = (specifier: string) => unknown

/**
 * Resolve against the installation that actually mounts the preset: `import.meta.resolve`
 * is based at this plugin, while the harness mounts rows from its own context.
 */
export function resolvesFromInstallation(
  specifier: string,
  entryScript: string | undefined,
  resolveFromPlugin: ModuleResolver | undefined,
): boolean {
  const entryDir = harnessEntryDir(entryScript)
  if (entryDir !== undefined && packageInstalled(specifier, [entryDir])) return true

  let resolved: unknown
  let didResolve = false
  if (resolveFromPlugin !== undefined) {
    try {
      resolved = resolveFromPlugin(specifier)
      didResolve = true
    } catch {
    }
  }

  if (entryDir === undefined) {
    if (didResolve) return true
    return packageInstalled(specifier, candidatePackageRoots(entryScript))
  }
  if (didResolve && PLUGIN_RESOLVED_PACKAGES.includes(packageNameOf(specifier))) return true
  return didResolve && resolvedFromHarness(resolved, entryDir, specifier)
}

/** Whether a bare specifier resolves in the installation that mounts presets. */
export function resolvesFromHere(specifier: string): boolean {
  const resolveFromPlugin = (import.meta as { resolve?: ModuleResolver }).resolve
  return resolvesFromInstallation(specifier, process.argv[1], resolveFromPlugin)
}

/**
 * Point every renamed package at the spelling this installation ships. A name that still
 * resolves is left alone, as is a rename whose replacement does not resolve.
 */
export function reconcilePackageNames(content: string, resolves: (specifier: string) => boolean): string {
  let out = content
  for (const [renamed, current] of RENAMED_PACKAGES) {
    if (out.includes(renamed) && !resolves(renamed) && resolves(current)) {
      out = out.split(renamed).join(current)
    } else if (out.includes(current) && !resolves(current) && resolves(renamed)) {
      out = out.split(current).join(renamed)
    }
  }
  return out
}

function indentationOf(line: string): number {
  return line.length - line.trimStart().length
}

function rowPackageName(line: string): string | undefined {
  return /^\s*name:\s*'([^']+)'\s*$/.exec(line)?.[1]
}

function rowDeclaresDisabled(lines: readonly string[], index: number): boolean {
  const indent = indentationOf(lines[index] ?? '')
  // A row's own keys sit at the name key's indentation; deeper lines are nested values
  // and shallower lines start the next row.
  for (const line of lines.slice(index + 1)) {
    if (line.trim() === '') continue
    const own = indentationOf(line)
    if (own < indent) return false
    if (own === indent && line.trimStart().startsWith('disabled:')) return true
  }
  return false
}

/** Disable every row whose package this installation does not ship. */
function disableRowsForAbsentPackages(content: string, resolves: (specifier: string) => boolean): string {
  const lines = content.split('\n')
  const out: string[] = []
  for (const [index, line] of lines.entries()) {
    out.push(line)
    const specifier = rowPackageName(line)
    if (specifier === undefined || !OPTIONALLY_ABSENT_PACKAGES.includes(specifier)) continue
    if (resolves(specifier) || rowDeclaresDisabled(lines, index)) continue
    out.push(`${' '.repeat(indentationOf(line))}disabled: true`)
  }
  return out.join('\n')
}

/** Reconcile one bundled preset file: apply renames, then disable unmountable rows. */
export function reconcilePreset(content: string, resolves: (specifier: string) => boolean): string {
  return disableRowsForAbsentPackages(reconcilePackageNames(content, resolves), resolves)
}

export type PresetFileRewrite = (relativePath: string, content: string) => string

export const rewritePresetFile: PresetFileRewrite = (_relativePath, content) =>
  reconcilePreset(content, resolvesFromHere)

export interface PresetSyncResult {
  synced: string[]
  current: string[]
  failed: { id: string; error: string }[]
  /** Retired preset ids removed from the target root this run. */
  retired: string[]
}

/**
 * The package root, found by walking up to the nearest package.json. A fixed relative path
 * is wrong under both `src/host/` and bundled `lib/`.
 */
export function packageRoot(): string {
  let dir = fileURLToPath(new URL('.', import.meta.url))
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error('dsh-chatgpt-subscription: could not locate the package root')
    dir = parent
  }
}

export function bundledPresetsRoot(): string {
  return join(packageRoot(), 'presets')
}

export function presetTargetRoot(home: string): string {
  return join(home, '.agent-presets')
}

function filesUnder(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else out.push(path)
    }
  }
  walk(root)
  return out
}

/**
 * Whether two files are byte-identical. Size and mtime only rule a pair out cheaply; an
 * equal size and close mtime still fall through to a byte compare.
 */
function sameFile(a: string, b: string): boolean {
  const sourceStat = statSync(a)
  const targetStat = statSync(b)
  if (sourceStat.size !== targetStat.size) return false
  if (Math.abs(sourceStat.mtimeMs - targetStat.mtimeMs) > MTIME_TOLERANCE_MS) return false
  return readFileSync(a).equals(readFileSync(b))
}

/** Remove target files not in `keep`, then directories those removals emptied. */
function pruneExtras(root: string, keep: ReadonlySet<string>): void {
  const parents = new Set<string>()
  for (const file of filesUnder(root)) {
    if (!keep.has(relative(root, file))) {
      parents.add(dirname(file))
      rmSync(file, { force: true })
    }
  }
  for (const start of parents) {
    let dir: string | undefined = start
    while (dir !== undefined && relative(root, dir) !== '') {
      if (existsSync(dir) && readdirSync(dir).length === 0) {
        rmSync(dir, { recursive: true, force: true })
        dir = dirname(dir)
      } else {
        dir = undefined
      }
    }
  }
}

/** Both bundled markers distinguish our synced copy from a same-id user preset. */
function hasBundledExploreMarkers(root: string): boolean {
  try {
    const metadata = readFileSync(join(root, 'preset.yml'), 'utf8')
    const composition = readFileSync(join(root, 'agent.cordis.yml'), 'utf8')
    return /^name:\s*探索模式\s*$/m.test(metadata)
      && composition.includes('@eddyskywalker/dsh-chatgpt-subscription/supervisor')
  } catch {
    return false
  }
}

/** Leave user presets and customized copies in place, even when their id coincides. */
function hasBundledSwarmMarkers(root: string): boolean {
  try {
    const files = ['agent.cordis.yml', 'preset.yml', 'README.md']
    if (!readdirSync(root).every(entry => files.includes(entry) && lstatSync(join(root, entry)).isFile())) return false
    return /^name:\s*蜂窝模式\s*$/m.test(readFileSync(join(root, 'preset.yml'), 'utf8'))
      && readFileSync(join(root, 'agent.cordis.yml'), 'utf8').includes('@eddyskywalker/dsh-chatgpt-subscription/swarm-board')
  } catch {
    return false
  }
}

/**
 * Remove one retired preset tree without a recursive delete or following links. The whole
 * tree is inspected first; any link or unknown entry aborts before one file is removed.
 */
function removeRetiredPresetTree(root: string, owned?: (root: string) => boolean): boolean {
  const pending = [root]
  for (let index = 0; index < pending.length; index += 1) {
    const directory = pending[index]!
    const directoryStat = lstatSync(directory)
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new Error(`refusing to retire non-directory preset entry: ${directory}`)
    }
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) throw new Error(`refusing to retire preset tree containing a symbolic link: ${path}`)
      if (stat.isDirectory()) pending.push(path)
      else if (!stat.isFile()) throw new Error(`refusing to retire unknown preset entry: ${path}`)
    }
  }

  // Check ownership only after preflight so marker reads never follow a link.
  if (owned !== undefined && !owned(root)) return false

  for (const directory of pending) {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry)
      if (lstatSync(path).isFile()) rmSync(path, { force: true })
    }
  }
  for (let index = pending.length - 1; index >= 0; index -= 1) rmdirSync(pending[index]!)
  return true
}

function copyTreeSync(sourceDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(sourceDir)) {
    const source = join(sourceDir, entry)
    const target = join(targetDir, entry)
    const stat = statSync(source)
    if (stat.isDirectory()) {
      copyTreeSync(source, target)
    } else {
      copyFileSync(source, target)
      utimesSync(target, stat.atime, stat.mtime)
    }
  }
}

/** Text files whose content the rewrite changes, keyed by path relative to the source. */
function collectRewrites(sourceDir: string, rewrite: PresetFileRewrite): Map<string, string> {
  const rewrites = new Map<string, string>()
  for (const file of filesUnder(sourceDir)) {
    if (!REWRITABLE_EXTENSIONS.some(extension => file.endsWith(extension))) continue
    const content = readFileSync(file, 'utf8')
    const rewritten = rewrite(relative(sourceDir, file), content)
    if (rewritten !== content) rewrites.set(relative(sourceDir, file), rewritten)
  }
  return rewrites
}

function writeRewrites(targetDir: string, rewrites: ReadonlyMap<string, string>): void {
  for (const [rel, content] of rewrites) writeFileSync(join(targetDir, rel), content)
}

/** Copy a preset tree idempotently and write only files whose rewritten text changed. */
export function syncOnePreset(
  sourceDir: string,
  targetDir: string,
  rewrites: ReadonlyMap<string, string> = new Map(),
): 'synced' | 'current' {
  const sourceFiles = filesUnder(sourceDir)
  const sourceSet = new Set(sourceFiles.map(file => relative(sourceDir, file)))

  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    rmSync(targetDir, { recursive: true, force: true })
  }
  if (!existsSync(targetDir)) {
    copyTreeSync(sourceDir, targetDir)
    writeRewrites(targetDir, rewrites)
    pruneExtras(targetDir, sourceSet)
    return 'synced'
  }

  let dirty = false
  for (const file of sourceFiles) {
    const rel = relative(sourceDir, file)
    const dest = join(targetDir, rel)
    const replacement = rewrites.get(rel)
    if (replacement !== undefined) {
      if (!existsSync(dest) || readFileSync(dest, 'utf8') !== replacement) {
        dirty = true
        break
      }
      continue
    }
    if (!existsSync(dest) || !sameFile(file, dest)) {
      dirty = true
      break
    }
  }
  if (!dirty) {
    for (const file of filesUnder(targetDir)) {
      if (!sourceSet.has(relative(targetDir, file))) {
        dirty = true
        break
      }
    }
  }
  if (!dirty) return 'current'

  // Drop target-only entries first so a file/dir type clash never reaches the copy.
  pruneExtras(targetDir, sourceSet)
  copyTreeSync(sourceDir, targetDir)
  writeRewrites(targetDir, rewrites)
  pruneExtras(targetDir, sourceSet)
  return 'synced'
}

/**
 * Remove retired preset trees inside an existing discovery root without creating
 * the root directory or writing any new files.
 */
export function retirePresetTrees(
  targetRoot: string,
  retire: readonly string[],
  shipped: ReadonlySet<string> = new Set(),
): { readonly retired: string[]; readonly failed: { id: string; error: string }[] } {
  const retired: string[] = []
  const failed: { id: string; error: string }[] = []
  if (!existsSync(targetRoot)) return { retired, failed }
  for (const id of retire) {
    if (shipped.has(id)) continue
    const stale = join(targetRoot, id)
    if (!existsSync(stale)) continue
    try {
      const owned = id === 'explore' ? hasBundledExploreMarkers : id === 'swarm' ? hasBundledSwarmMarkers : undefined
      const removed = removeRetiredPresetTree(stale, owned)
      if (removed) retired.push(id)
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { retired, failed }
}

/**
 * Sync every bundled preset into `targetRoot`, then remove retired ids the bundle no longer
 * ships. Only those exact ids are removed; every other target directory is left alone.
 */
export function syncPresetTrees(
  sourceRoot: string,
  targetRoot: string,
  retire: readonly string[] = [],
  rewrite?: PresetFileRewrite,
): PresetSyncResult {
  const result: PresetSyncResult = { synced: [], current: [], failed: [], retired: [] }
  if (!existsSync(sourceRoot)) return result
  mkdirSync(targetRoot, { recursive: true })

  const shipped = new Set<string>()
  for (const entry of readdirSync(sourceRoot)) {
    const source = join(sourceRoot, entry)
    if (!statSync(source).isDirectory()) continue
    const id = basename(source)
    shipped.add(id)
    try {
      const rewrites = rewrite === undefined ? new Map<string, string>() : collectRewrites(source, rewrite)
      const outcome = syncOnePreset(source, join(targetRoot, id), rewrites)
      if (outcome === 'synced') result.synced.push(id)
      else result.current.push(id)
    } catch (error) {
      result.failed.push({ id, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const cleanup = retirePresetTrees(targetRoot, retire, shipped)
  result.retired.push(...cleanup.retired)
  result.failed.push(...cleanup.failed)
  return result
}

/**
 * Make the bundled presets available on the running harness: runtime declaration where
 * supported, harness-home copy as the fallback for older generations. Even on declaration
 * hosts, sweep retired preset directories left over from earlier legacy syncs.
 */
export function installBundledPresets(host: PresetHost, install: PresetInstall): () => void {
  if (install === 'registered') {
    try {
      const target = presetTargetRoot(dshHomeDir())
      const cleanup = retirePresetTrees(target, [...RETIRED_PRESET_IDS], new Set(BUNDLED_PRESET_IDS))
      for (const { id, error } of cleanup.failed) {
        host.logger.warn(`[dsh-chatgpt-subscription] retired agent preset "${id}" cleanup failed: ${error}`)
      }
      if (cleanup.retired.length > 0) {
        host.logger.info(`[dsh-chatgpt-subscription] retired agent presets removed from ${target}: ${cleanup.retired.join(', ')}`)
      }
    } catch (error) {
      host.logger.warn(`[dsh-chatgpt-subscription] retired agent preset cleanup skipped: ${String(error)}`)
    }
    return () => undefined
  }
  try {
    const target = presetTargetRoot(dshHomeDir())
    const result = syncPresetTrees(bundledPresetsRoot(), target, [...RETIRED_PRESET_IDS], rewritePresetFile)
    for (const { id, error } of result.failed) {
      host.logger.warn(`[dsh-chatgpt-subscription] agent preset "${id}" sync failed: ${error}`)
    }
    if (result.synced.length > 0) {
      host.logger.info(`[dsh-chatgpt-subscription] agent presets synced into ${target}: ${result.synced.join(', ')}`)
    }
  } catch (error) {
    // A read-only home or locked directory must not fail plugin load: the preset is a
    // convenience, not a capability this plugin provides.
    host.logger.warn(`[dsh-chatgpt-subscription] agent preset sync skipped: ${String(error)}`)
  }
  return () => undefined
}
