import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, readdirSync, rmSync, rmdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BUNDLED_PRESET_IDS,
  RETIRED_PRESET_IDS,
  bundledPresetsRoot,
  candidatePackageRoots,
  packageInstalled,
  presetTargetRoot,
  reconcilePackageNames,
  reconcilePreset,
  resolvesFromHere,
  resolvesFromInstallation,
  rewritePresetFile,
  syncPresetTrees,
} from '../../src/host/runtime/presets/preset-sync.ts'

const NATIVE_EXECUTOR = '@deepseek-ai/dsh-tool-executor-native'

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-preset-sync-'))
  roots.push(dir)
  return dir
}

function removeTempTree(root: string): void {
  const stat = lstatSync(root)
  if (stat.isSymbolicLink()) throw new Error(`temporary cleanup refused a symbolic link: ${root}`)
  if (stat.isFile()) { rmSync(root); return }
  for (const entry of readdirSync(root)) removeTempTree(join(root, entry))
  rmdirSync(root)
}

function sourceTree(files: Record<string, string>): string {
  const root = tempDir()
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

afterEach(() => {
  for (const dir of roots.splice(0)) removeTempTree(dir)
})

describe('bundled preset location', () => {
  it('ships the dispatch preset with its metadata beside the composition', () => {
    const root = bundledPresetsRoot()
    expect(existsSync(join(root, 'dispatch', 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(join(root, 'dispatch', 'preset.yml'))).toBe(true)
    expect(BUNDLED_PRESET_IDS).toContain('dispatch')
    expect(BUNDLED_PRESET_IDS).toContain('reverse')
    expect(BUNDLED_PRESET_IDS).toContain('direct')
    expect(BUNDLED_PRESET_IDS).not.toContain('explore')
    expect(BUNDLED_PRESET_IDS).not.toContain('worker')
    expect(BUNDLED_PRESET_IDS).not.toContain('verifier')
    expect(RETIRED_PRESET_IDS).toContain('team')
    expect(RETIRED_PRESET_IDS).toContain('worker')
    expect(RETIRED_PRESET_IDS).toContain('verifier')
    expect(RETIRED_PRESET_IDS).toContain('explore')
    expect(existsSync(join(root, 'reverse', 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(join(root, 'reverse', 'preset.yml'))).toBe(true)
    expect(existsSync(join(root, 'direct', 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(join(root, 'direct', 'preset.yml'))).toBe(true)
    expect(existsSync(join(root, 'explore'))).toBe(false)
    expect(existsSync(join(root, 'team'))).toBe(false)
    expect(existsSync(join(root, 'worker'))).toBe(false)
    expect(existsSync(join(root, 'verifier'))).toBe(false)
  })

  it('derives the target root from the harness home', () => {
    expect(presetTargetRoot('/home/u/.dsh')).toBe(join('/home/u/.dsh', '.agent-presets'))
  })
})

describe('syncPresetTrees', () => {
  it('copies a bundled preset into the discovery root', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'name: x\n', 'alpha/preset.yml': 'name: A\n' })
    const target = join(tempDir(), '.agent-presets')

    const first = syncPresetTrees(source, target)
    expect(first.synced).toEqual(['alpha'])
    expect(first.failed).toEqual([])
    expect(readFileSync(join(target, 'alpha', 'agent.cordis.yml'), 'utf8')).toBe('name: x\n')

    const second = syncPresetTrees(source, target)
    expect(second.synced).toEqual([])
    expect(second.current).toEqual(['alpha'])
  })

  it('rewrites on a content change and prunes files the source dropped', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'v1\n', 'alpha/extra.txt': 'gone\n' })
    const target = join(tempDir(), '.agent-presets')
    syncPresetTrees(source, target)

    rmSync(join(source, 'alpha', 'extra.txt'))
    writeFileSync(join(source, 'alpha', 'agent.cordis.yml'), 'v2\n')
    const result = syncPresetTrees(source, target)

    expect(result.synced).toEqual(['alpha'])
    expect(readFileSync(join(target, 'alpha', 'agent.cordis.yml'), 'utf8')).toBe('v2\n')
    expect(existsSync(join(target, 'alpha', 'extra.txt'))).toBe(false)
  })

  it('never touches preset directories the plugin does not own', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'name: x\n' })
    const target = join(tempDir(), '.agent-presets')
    mkdirSync(join(target, 'user-authored'), { recursive: true })
    writeFileSync(join(target, 'user-authored', 'agent.cordis.yml'), 'mine\n')

    syncPresetTrees(source, target)

    expect(readFileSync(join(target, 'user-authored', 'agent.cordis.yml'), 'utf8')).toBe('mine\n')
  })

  it('retires a previously bundled id and leaves other directories alone', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'name: x\n' })
    const target = join(tempDir(), '.agent-presets')
    mkdirSync(join(target, 'old'), { recursive: true })
    writeFileSync(join(target, 'old', 'agent.cordis.yml'), 'stale\n')
    mkdirSync(join(target, 'keepme'), { recursive: true })
    writeFileSync(join(target, 'keepme', 'agent.cordis.yml'), 'mine\n')

    const result = syncPresetTrees(source, target, ['old'])

    expect(result.retired).toEqual(['old'])
    expect(existsSync(join(target, 'old'))).toBe(false)
    expect(existsSync(join(target, 'keepme'))).toBe(true)
  })

  it('retires only recognizable swarm copies, never a user preset sharing the id', () => {
    const target = tempDir()
    const folder = join(target, 'swarm')
    mkdirSync(folder)
    writeFileSync(join(folder, 'preset.yml'), 'name: 蜂窝模式\n')
    const composition = join(folder, 'agent.cordis.yml')
    writeFileSync(composition, 'name: local\n')
    expect(syncPresetTrees(bundledPresetsRoot(), target, ['swarm']).retired).toEqual([])
    expect(readFileSync(composition, 'utf8')).toContain('local')
    writeFileSync(composition, "name: '@eddyskywalker/dsh-chatgpt-subscription/swarm-board'\n")
    expect(syncPresetTrees(bundledPresetsRoot(), target, ['swarm']).retired).toEqual(['swarm'])
    expect(existsSync(folder)).toBe(false)
  })

  it('retires the legacy explore copy without touching other presets', () => {
    const source = sourceTree({ 'dispatch/agent.cordis.yml': 'name: dispatch\n' })
    const target = join(tempDir(), '.agent-presets')
    mkdirSync(join(target, 'explore'), { recursive: true })
    writeFileSync(join(target, 'explore', 'agent.cordis.yml'), "name: '@eddyskywalker/dsh-chatgpt-subscription/supervisor'\n")
    writeFileSync(join(target, 'explore', 'preset.yml'), 'name: 探索模式\n')
    mkdirSync(join(target, 'user-authored'), { recursive: true })
    writeFileSync(join(target, 'user-authored', 'agent.cordis.yml'), 'mine\n')

    const result = syncPresetTrees(source, target, [...RETIRED_PRESET_IDS])

    expect(result.retired).toEqual(['explore'])
    expect(existsSync(join(target, 'explore'))).toBe(false)
    expect(readFileSync(join(target, 'user-authored', 'agent.cordis.yml'), 'utf8')).toBe('mine\n')
  })

  it('does not delete a user-authored preset that happens to use the explore id', () => {
    const source = sourceTree({ 'dispatch/agent.cordis.yml': 'name: dispatch\n' })
    const target = join(tempDir(), '.agent-presets')
    mkdirSync(join(target, 'explore'), { recursive: true })
    writeFileSync(join(target, 'explore', 'agent.cordis.yml'), 'name: user-composition\n')
    writeFileSync(join(target, 'explore', 'preset.yml'), 'name: Custom Explore\n')

    const result = syncPresetTrees(source, target, [...RETIRED_PRESET_IDS])

    expect(result.retired).toEqual([])
    expect(readFileSync(join(target, 'explore', 'agent.cordis.yml'), 'utf8')).toBe('name: user-composition\n')
    expect(readFileSync(join(target, 'explore', 'preset.yml'), 'utf8')).toBe('name: Custom Explore\n')
  })

  it('keeps shipping a bundled id instead of retiring it', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'name: x\n' })
    const target = join(tempDir(), '.agent-presets')
    const result = syncPresetTrees(source, target, ['alpha'])
    expect(result.retired).toEqual([])
    expect(existsSync(join(target, 'alpha', 'agent.cordis.yml'))).toBe(true)
  })

  it('refuses to retire a tree containing a link and leaves every file intact', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'name: x\n' })
    const target = join(tempDir(), '.agent-presets')
    const outside = tempDir()
    const outsideFile = join(outside, 'proof.txt')
    const staleFile = join(target, 'old', 'agent.cordis.yml')
    const link = join(target, 'old', 'linked')
    mkdirSync(join(target, 'old'), { recursive: true })
    writeFileSync(staleFile, 'stale\n')
    writeFileSync(outsideFile, 'outside\n')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      const result = syncPresetTrees(source, target, ['old'])

      expect(result.retired).toEqual([])
      expect(result.failed).toEqual([{ id: 'old', error: expect.stringContaining('symbolic link') }])
      expect(readFileSync(staleFile, 'utf8')).toBe('stale\n')
      expect(readFileSync(outsideFile, 'utf8')).toBe('outside\n')
    } finally {
      if (lstatSync(link).isSymbolicLink()) rmSync(link)
    }
  })

  it('reports a missing source root without creating anything', () => {
    const target = join(tempDir(), '.agent-presets')
    const result = syncPresetTrees(join(tempDir(), 'absent'), target)
    expect(result).toEqual({ synced: [], current: [], failed: [], retired: [] })
    expect(existsSync(target)).toBe(false)
  })

  it('writes rewritten text, converges, and rewrites back when the installation changes', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': 'row: bundled\n', 'alpha/preset.yml': 'name: A\n' })
    const target = join(tempDir(), '.agent-presets')
    const rename = (_rel: string, content: string): string => content.replace('bundled', 'current')

    expect(syncPresetTrees(source, target, [], rename).synced).toEqual(['alpha'])
    expect(readFileSync(join(target, 'alpha', 'agent.cordis.yml'), 'utf8')).toBe('row: current\n')

    // The rewritten target is what the next run expects, so it is not a difference.
    expect(syncPresetTrees(source, target, [], rename)).toMatchObject({ synced: [], current: ['alpha'] })

    expect(syncPresetTrees(source, target, [], (_rel, content) => content).synced).toEqual(['alpha'])
    expect(readFileSync(join(target, 'alpha', 'agent.cordis.yml'), 'utf8')).toBe('row: bundled\n')
  })

  it('offers only the extensions a package name can appear in', () => {
    const source = sourceTree({ 'alpha/notes.txt': 'bundled\n', 'alpha/agent.cordis.yml': 'bundled\n' })
    const target = join(tempDir(), '.agent-presets')
    const seen: string[] = []
    syncPresetTrees(source, target, [], (rel, content) => {
      seen.push(rel)
      return content
    })
    expect(seen).toEqual(['agent.cordis.yml'])
  })
})

describe('candidate package roots', () => {
  it('reaches the harness packages beside the CLI entry script', () => {
    const root = tempDir()
    const entry = join(root, 'harness', 'bin', 'dsh')
    mkdirSync(join(entry, '..'), { recursive: true })
    writeFileSync(entry, '#!/usr/bin/env node\n')
    const pkgDir = join(root, 'harness', 'node_modules', '@deepseek-ai', 'dsh-sample-pkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), '{}')

    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg', candidatePackageRoots(entry))).toBe(true)
    expect(packageInstalled('@deepseek-ai/dsh-missing-pkg', candidatePackageRoots(entry))).toBe(false)
  })

  it('treats an empty entry script as no entry at all', () => {
    // `undefined` is the parameter's own default, so it re-reads
    // `process.argv[1]` and never exercises the absent case; an empty string is
    // what a process with no entry script actually passes.
    const absent = candidatePackageRoots('')
    const entry = join(tempDir(), 'harness', 'bin', 'dsh')
    const withEntry = candidatePackageRoots(entry)

    expect(withEntry).toContain(dirname(entry))
    expect(withEntry).toHaveLength(absent.length + 1)
  })

  it('tolerates a dangling entry script', () => {
    const gone = join(tempDir(), 'gone', 'bin', 'dsh')
    // realpath fails, so the absolute dirname is used as the candidate root
    // rather than the whole probe being abandoned.
    expect(candidatePackageRoots(gone)).toContain(dirname(gone))
  })
})

describe('resolution from the installation that mounts the preset', () => {
  const LEGACY_LIST_AGENTS = '@deepseek-ai/dsh-tool-subagent-control/list-agents'

  function harnessEntry(root: string): string {
    const entry = join(root, 'harness', 'bin', 'dsh')
    mkdirSync(join(entry, '..'), { recursive: true })
    writeFileSync(entry, '#!/usr/bin/env node\n')
    return entry
  }

  it('ignores a stale profile export the current harness no longer ships', () => {
    const root = tempDir()
    const entry = harnessEntry(root)
    const current = join(root, 'harness', 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control')
    const stale = join(root, 'profile', 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control')
    mkdirSync(current, { recursive: true })
    mkdirSync(stale, { recursive: true })
    writeFileSync(join(current, 'package.json'), JSON.stringify({ exports: { '.': './lib/index.js' } }))
    writeFileSync(join(stale, 'package.json'), JSON.stringify({
      exports: { '.': './lib/index.js', './list-agents': './lib/list-agents.js' },
    }))
    const staleResolution = pathToFileURL(join(stale, 'lib', 'list-agents.js')).href

    expect(resolvesFromInstallation(LEGACY_LIST_AGENTS, entry, () => staleResolution)).toBe(false)

    writeFileSync(join(current, 'package.json'), JSON.stringify({
      exports: { '.': './lib/index.js', './list-agents': './lib/list-agents.js' },
    }))
    expect(resolvesFromInstallation(LEGACY_LIST_AGENTS, entry, () => staleResolution)).toBe(true)
  })

  it('keeps resolving the plugin-owned rows from the plugin itself', () => {
    const root = tempDir()
    const entry = harnessEntry(root)
    const specifier = '@eddyskywalker/dsh-chatgpt-subscription/plan-mode'
    const resolved = pathToFileURL(join(root, 'profile', 'plugin-dependency', `${packageNameForTest(specifier)}.js`)).href
    expect(resolvesFromInstallation(specifier, entry, () => resolved)).toBe(true)
  })

  it('refuses a native executor that only resolves beside the plugin', () => {
    const root = tempDir()
    const entry = harnessEntry(root)
    const beside = pathToFileURL(join(root, 'profile', 'plugin-dependency', 'native-executor.js')).href
    expect(resolvesFromInstallation(NATIVE_EXECUTOR, entry, () => beside)).toBe(false)

    const hosted = join(root, 'harness', 'node_modules', '@deepseek-ai', 'dsh-tool-executor-native')
    mkdirSync(hosted, { recursive: true })
    writeFileSync(join(hosted, 'package.json'), JSON.stringify({ exports: { '.': './lib/index.js' } }))
    expect(resolvesFromInstallation(NATIVE_EXECUTOR, entry, () => beside)).toBe(true)

    const hostedResolution = pathToFileURL(join(hosted, 'lib', 'index.js')).href
    const bare = tempDir()
    const bareEntry = harnessEntry(bare)
    expect(resolvesFromInstallation(NATIVE_EXECUTOR, bareEntry, () => hostedResolution)).toBe(false)
  })

  it('retains the plugin-local resolver fallback without a harness entry', () => {
    expect(resolvesFromInstallation('@deepseek-ai/dsh-not-a-published-package', '', () => 'file:///legacy.js')).toBe(true)
    expect(resolvesFromInstallation('@deepseek-ai/dsh-not-a-published-package', '', undefined)).toBe(false)
  })
})

function packageNameForTest(specifier: string): string {
  return specifier.replaceAll('/', '-').replaceAll('@', '')
}

describe('package name reconciliation', () => {
  const BUNDLED_ROW = "      name: '@deepseek-ai/dsh-workflow-worker-thread'\n"
  const RENAMED = '@deepseek-ai/dsh-workflow-worker-thread'
  const CURRENT = '@deepseek-ai/dsh-workflow-ptc'

  it('keeps the bundled spelling while the installation still ships it', () => {
    expect(reconcilePackageNames(BUNDLED_ROW, name => name === RENAMED)).toBe(BUNDLED_ROW)
  })

  it('rewrites to the spelling a renamed installation ships', () => {
    expect(reconcilePackageNames(BUNDLED_ROW, name => name === CURRENT))
      .toBe("      name: '@deepseek-ai/dsh-workflow-ptc'\n")
  })

  it('rewrites the newer spelling back to the pre-0.1.6 name on an older installation', () => {
    const modernRow = "      name: '@deepseek-ai/dsh-workflow-ptc'\n"
    expect(reconcilePackageNames(modernRow, name => name === RENAMED))
      .toBe(BUNDLED_ROW)
  })

  it('keeps the bundled spelling when neither spelling resolves', () => {
    expect(reconcilePackageNames(BUNDLED_ROW, () => false)).toBe(BUNDLED_ROW)
  })

  it.each([
    ['legacy', BUNDLED_ROW],
    ['current', "      name: '@deepseek-ai/dsh-workflow-ptc'\n"],
  ])('disables the %s workflow row after the package is removed', (_label, row) => {
    expect(reconcilePreset(row, () => false)).toBe(`${row}      disabled: true\n`)
  })

  it('leaves text naming no renamed package alone', () => {
    expect(reconcilePackageNames('name: A\n', () => false)).toBe('name: A\n')
  })

  it('leaves text with no renamed package alone on the default rewrite', () => {
    expect(rewritePresetFile('dispatch/agent.cordis.yml', 'name: A\n')).toBe('name: A\n')
  })

  it('reports an uninstalled specifier as unresolvable', () => {
    expect(resolvesFromHere('@deepseek-ai/dsh-not-a-published-package')).toBe(false)
  })

  it('detects packages installed across candidate root node_modules', () => {
    const root = tempDir()
    const pkgDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-sample-pkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), '{}')

    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg', [root])).toBe(true)
    expect(packageInstalled('@deepseek-ai/dsh-missing-pkg', [root])).toBe(false)
  })

  it('distinguishes a removed subpath export from the installed package root', () => {
    const root = tempDir()
    const pkgDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-sample-pkg')
    const manifest = join(pkgDir, 'package.json')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(manifest, JSON.stringify({
      exports: { '.': './lib/index.js', './list-agents': './lib/list-agents.js' },
    }))
    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg/list-agents', [root])).toBe(true)

    writeFileSync(manifest, JSON.stringify({ exports: { '.': './lib/index.js' } }))
    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg/list-agents', [root])).toBe(false)
    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg', [root])).toBe(true)
  })

  it('recognizes a subpath covered by a wildcard export that ships its file', () => {
    const root = tempDir()
    const pkgDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-sample-pkg')
    mkdirSync(join(pkgDir, 'src'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      exports: { '.': './lib/index.js', './src/*': './src/*' },
    }))
    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg/src/preset-selection.ts', [root])).toBe(false)

    writeFileSync(join(pkgDir, 'src', 'preset-selection.ts'), 'export {}\n')
    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg/src/preset-selection.ts', [root])).toBe(true)
    expect(packageInstalled('@deepseek-ai/dsh-sample-pkg/src/absent.ts', [root])).toBe(false)
  })

  it('does not let an older package in another root override the nearest manifest', () => {
    const currentRoot = tempDir()
    const staleRoot = tempDir()
    const pkg = '@deepseek-ai/dsh-sample-pkg'
    const currentDir = join(currentRoot, 'node_modules', '@deepseek-ai', 'dsh-sample-pkg')
    const staleDir = join(staleRoot, 'node_modules', '@deepseek-ai', 'dsh-sample-pkg')
    mkdirSync(currentDir, { recursive: true })
    mkdirSync(staleDir, { recursive: true })
    writeFileSync(join(currentDir, 'package.json'), JSON.stringify({ exports: { '.': './lib/index.js' } }))
    writeFileSync(join(staleDir, 'package.json'), JSON.stringify({
      exports: { '.': './lib/index.js', './list-agents': './lib/list-agents.js' },
    }))

    expect(packageInstalled(`${pkg}/list-agents`, [currentRoot, staleRoot])).toBe(false)
    expect(packageInstalled(`${pkg}/list-agents`, [staleRoot])).toBe(true)
  })

  it('ships the row the harness renamed, under its pre-0.1.6 name', () => {
    const bundled = readFileSync(join(bundledPresetsRoot(), 'dispatch', 'agent.cordis.yml'), 'utf8')
    expect(bundled).toContain(`name: '${RENAMED}'`)
  })
})

describe('rows the installation cannot mount', () => {
  const PRESENT = '@deepseek-ai/dsh-tool-present'
  const PRESENT_ROW = `- id: present\n  name: '${PRESENT}'\n`

  it('disables a row whose package this installation does not ship', () => {
    expect(reconcilePreset(PRESENT_ROW, () => false)).toBe(`${PRESENT_ROW}  disabled: true\n`)
  })

  it('leaves the row enabled when this installation ships the package', () => {
    expect(reconcilePreset(PRESENT_ROW, name => name === PRESENT)).toBe(PRESENT_ROW)
  })

  it('disables the row at its own indentation', () => {
    const nested = `  - id: present\n    name: '${PRESENT}'\n`
    expect(reconcilePreset(nested, () => false)).toBe(`${nested}    disabled: true\n`)
  })

  it('leaves a row that already declares disabled alone', () => {
    const disabled = `${PRESENT_ROW}  disabled: true\n`
    expect(reconcilePreset(disabled, () => false)).toBe(disabled)
  })

  it('keeps a nested config block under the row it disables', () => {
    const withConfig = `- id: present\n  name: '${PRESENT}'\n  config:\n    mode: ptc\n`
    expect(reconcilePreset(withConfig, () => false))
      .toBe(`- id: present\n  name: '${PRESENT}'\n  disabled: true\n  config:\n    mode: ptc\n`)
  })

  it('leaves a row outside the optional set alone', () => {
    const other = "- id: other\n  name: '@deepseek-ai/dsh-not-installed'\n"
    expect(reconcilePreset(other, () => false)).toBe(other)
  })

  it('deploys the row disabled and converges on the next run', () => {
    const source = sourceTree({ 'alpha/agent.cordis.yml': PRESENT_ROW })
    const target = join(tempDir(), '.agent-presets')
    const rewrite = (_rel: string, content: string): string => reconcilePreset(content, () => false)

    expect(syncPresetTrees(source, target, [], rewrite).synced).toEqual(['alpha'])
    expect(readFileSync(join(target, 'alpha', 'agent.cordis.yml'), 'utf8'))
      .toBe(`${PRESENT_ROW}  disabled: true\n`)

    // The rewritten target is what the next run expects, so it is not a difference.
    expect(syncPresetTrees(source, target, [], rewrite)).toMatchObject({ synced: [], current: ['alpha'] })
  })

  it('ships the row enabled in the bundle, for the sync to disable where it must', () => {
    const bundled = readFileSync(join(bundledPresetsRoot(), 'dispatch', 'agent.cordis.yml'), 'utf8')
    expect(bundled).toContain(`- id: present\n  name: '${PRESENT}'`)
  })

  const PROGRESS = '@deepseek-ai/dsh-progress-updates'
  const PROGRESS_ROW = `- id: progress-updates\n  name: '${PROGRESS}'\n`

  it('disables the official progress prompt where the harness predates it', () => {
    expect(reconcilePreset(PROGRESS_ROW, () => false)).toBe(`${PROGRESS_ROW}  disabled: true\n`)
    expect(reconcilePreset(PROGRESS_ROW, name => name === PROGRESS)).toBe(PROGRESS_ROW)
  })

  const LEGACY_LIST_AGENTS = '@deepseek-ai/dsh-tool-subagent-control/list-agents'
  const LEGACY_LIST_AGENTS_ROW = `    - id: tool-subagent-list-agents\n      name: '${LEGACY_LIST_AGENTS}'\n`

  it('disables only the standalone list-agents row where its export is absent', () => {
    const withSibling = `${LEGACY_LIST_AGENTS_ROW}    - id: tool-subagent\n      name: '@deepseek-ai/dsh-tool-subagent'\n`
    expect(reconcilePreset(withSibling, () => false)).toBe(
      `${LEGACY_LIST_AGENTS_ROW}      disabled: true\n    - id: tool-subagent\n      name: '@deepseek-ai/dsh-tool-subagent'\n`,
    )
    expect(reconcilePreset(LEGACY_LIST_AGENTS_ROW, name => name === LEGACY_LIST_AGENTS))
      .toBe(LEGACY_LIST_AGENTS_ROW)
  })

  const PIPELINE = '@eddyskywalker/dsh-chatgpt-subscription/plan-mode-pipeline'
  const PIPELINE_ROW = `    - id: plan-mode-pipeline\n      name: '${PIPELINE}'\n`

  it('disables the plan-mode-pipeline row where the plugin on disk predates its export', () => {
    expect(reconcilePreset(PIPELINE_ROW, () => false)).toBe(`${PIPELINE_ROW}      disabled: true\n`)
  })

  it('leaves the plan-mode-pipeline row enabled where the subpath export resolves', () => {
    expect(reconcilePreset(PIPELINE_ROW, name => name === PIPELINE)).toBe(PIPELINE_ROW)
  })

  const FORKED_ROWS: readonly { id: string; specifier: string }[] = [
    { id: 'plan-mode', specifier: '@eddyskywalker/dsh-chatgpt-subscription/plan-mode' },
    { id: 'tool-result-pruner', specifier: '@eddyskywalker/dsh-chatgpt-subscription/tool-result-pruner' },
  ]

  for (const row of FORKED_ROWS) {
    it(`disables the ${row.id} row where the plugin on disk predates its export`, () => {
      const text = `    - id: ${row.id}\n      name: '${row.specifier}'\n`
      expect(reconcilePreset(text, () => false)).toBe(`${text}      disabled: true\n`)
    })

    it(`leaves the ${row.id} row enabled where the subpath export resolves`, () => {
      const text = `    - id: ${row.id}\n      name: '${row.specifier}'\n`
      expect(reconcilePreset(text, name => name === row.specifier)).toBe(text)
    })
  }

  it('disables the pipeline row in the bundled composition without touching the row it follows', () => {
    // The two rows share the `planning` group. Disabling the pipeline must be
    // surgical: `plan-mode` carries the approval section, so losing it would
    // change the flow far more than the row that caused the rewrite.
    const bundled = readFileSync(join(bundledPresetsRoot(), 'dispatch', 'agent.cordis.yml'), 'utf8')
    const reconciled = reconcilePreset(bundled, name => name !== PIPELINE)
    expect(reconciled).toContain(`- id: plan-mode-pipeline\n      name: '${PIPELINE}'\n      disabled: true\n`)
    expect(reconciled).toContain(`- id: plan-mode\n      name: '@eddyskywalker/dsh-chatgpt-subscription/plan-mode'`)
    expect(reconciled).not.toContain(`- id: plan-mode\n      name: '@eddyskywalker/dsh-chatgpt-subscription/plan-mode'\n      disabled: true`)
    // Untouched when the export is there, so the row stays enabled for everyone
    // running the plugin version that ships it.
    const intact = reconcilePreset(bundled, () => true)
    expect(intact).toContain(`- id: plan-mode-pipeline\n      name: '${PIPELINE}'`)
    expect(intact).not.toContain(`- id: plan-mode-pipeline\n      name: '${PIPELINE}'\n      disabled: true`)
  })
})

describe('the bundled composition against the package sets harness generations ship', () => {
  const PRESENT = '@deepseek-ai/dsh-tool-present'
  const PROGRESS = '@deepseek-ai/dsh-progress-updates'
  const WORKFLOW_BEFORE_RENAME = '@deepseek-ai/dsh-workflow-worker-thread'

  const GENERATIONS: readonly { label: string; lacks: readonly string[] }[] = [
    { label: 'one shipping every referenced package', lacks: [] },
    { label: '0.1.6, which renamed the workflow engine', lacks: [WORKFLOW_BEFORE_RENAME] },
    { label: 'one older than the `present` tool', lacks: [PRESENT] },
    { label: 'one older than the progress prompt', lacks: [PROGRESS] },
    { label: 'one missing both', lacks: [WORKFLOW_BEFORE_RENAME, PRESENT] },
  ]

  const indentation = (line: string): number => line.length - line.trimStart().length

  function rowStarts(lines: readonly string[], index: number): boolean {
    const indent = indentation(lines[index] ?? '')
    for (const line of lines.slice(index + 1)) {
      const text = line.trim()
      if (text === '' || text.startsWith('#')) continue
      const own = indentation(line)
      if (own < indent) break
      if (own === indent && text.startsWith('disabled:')) return false
    }
    return true
  }

  function unmountableRows(content: string, ships: (name: string) => boolean): string[] {
    const lines = content.split('\n')
    const found: string[] = []
    for (const [index, line] of lines.entries()) {
      const name = /^\s*name:\s*'(@deepseek-ai\/[^']+)'\s*$/.exec(line)?.[1]
      if (name === undefined || !rowStarts(lines, index) || ships(name)) continue
      found.push(name)
    }
    return found
  }

  const bundled = readFileSync(join(bundledPresetsRoot(), 'dispatch', 'agent.cordis.yml'), 'utf8')

  for (const generation of GENERATIONS) {
    const ships = (name: string): boolean => !generation.lacks.includes(name)
    it(`leaves no row unresolvable on a harness ${generation.label}`, () => {
      expect(unmountableRows(reconcilePreset(bundled, ships), ships)).toEqual([])
    })
  }

  it('disables the `present` row only where the package is absent', () => {
    const withoutPresent = reconcilePreset(bundled, name => name !== PRESENT)
    expect(withoutPresent).toContain(`- id: present\n  name: '${PRESENT}'\n  disabled: true\n`)

    const withPresent = reconcilePreset(bundled, () => true)
    expect(withPresent).toContain(`- id: present\n  name: '${PRESENT}'\n`)
    expect(withPresent).not.toContain(`- id: present\n  name: '${PRESENT}'\n  disabled: true`)
  })
})
