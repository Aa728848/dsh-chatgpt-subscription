import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const ROOT_DIR = path.resolve(__dirname, '../..')

function getFilesRecursively(dir: string, extensions: string[]): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const result: string[] = []
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'lib') {
        continue
      }
      result.push(...getFilesRecursively(fullPath, extensions))
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      result.push(fullPath)
    }
  }
  return result
}

describe('Package Integrity & BOM Checks', () => {
  it('ensures package.json has no UTF-8 BOM and is valid JSON', () => {
    const pkgPath = path.join(ROOT_DIR, 'package.json')
    const rawBuffer = fs.readFileSync(pkgPath)

    const hasBom = rawBuffer.length >= 3 && rawBuffer[0] === 0xef && rawBuffer[1] === 0xbb && rawBuffer[2] === 0xbf
    expect(hasBom, 'package.json must not contain UTF-8 BOM').toBe(false)

    const rawText = rawBuffer.toString('utf8')
    expect(rawText.charCodeAt(0), 'package.json first char must not be 0xFEFF').not.toBe(0xfeff)
    expect(() => JSON.parse(rawText), 'package.json must parse successfully without BOM stripping').not.toThrow()
  })

  it('declares an engines.dsh range that covers every supported harness generation', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
    expect(pkg.engines?.dsh).toBe('>=0.2.1-alpha.5 <0.4.2-0')
  })

  it('keeps the DSH host row on the package root so the web client is discovered', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      name: string
      main: string
      exports: Record<string, string | { types?: string; default?: string }>
    }
    const patch = parseYaml(fs.readFileSync(path.join(ROOT_DIR, 'cordis.patch.yml'), 'utf8')) as Array<{
      insert?: Array<{ id?: string; name?: string }>
    }>
    const rows = patch[0]?.insert ?? []
    const mainRow = rows.find((row) => row.id === 'dsh-chatgpt-subscription')
    const progressRow = rows.find((row) => row.id === 'dsh-chatgpt-subscription-progress-updates')

    // DSH's dsh-client-modules only treats an exact package specifier as a client source.
    expect(mainRow?.name).toBe(pkg.name)
    expect(progressRow?.name).toBe(`${pkg.name}/plugin-progress-updates`)

    const rootExport = pkg.exports['.']
    const rootDefault = typeof rootExport === 'string' ? rootExport : rootExport?.default
    expect(rootDefault).toBe('./lib/launcher.js')
    expect(pkg.main).toBe('lib/launcher.js')
    expect(pkg.exports['./plugin']).toBe('./lib/launcher.js')
    expect(pkg.exports['./api']).toEqual({ types: './lib/types/index.d.ts', default: './lib/index.js' })
  })

  it('keeps optional DPAPI native module resolution out of the workspace', () => {
    const source = fs.readFileSync(path.join(ROOT_DIR, 'src/host/infra/storage/token-store-windows.ts'), 'utf8')
    expect(source).not.toContain('process.cwd()')
  })

  it.runIf(fs.existsSync(path.join(ROOT_DIR, 'lib/index.js')))('emits every type entry advertised by the built package', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      types: string
      exports: Record<string, string | { types?: string }>
    }
    const declarations = new Set([pkg.types])
    for (const entry of Object.values(pkg.exports)) {
      if (typeof entry !== 'string' && entry.types) declarations.add(entry.types)
    }
    for (const declaration of declarations) {
      expect(fs.statSync(path.join(ROOT_DIR, declaration), { throwIfNoEntry: false })?.isFile(), declaration).toBe(true)
    }
  })

  it('ensures all source, config, and documentation files contain no UTF-8 BOM', () => {
    const files = [
      path.join(ROOT_DIR, 'package.json'),
      path.join(ROOT_DIR, 'cordis.patch.yml'),
      path.join(ROOT_DIR, 'docs/CHANGELOG.md'),
      path.join(ROOT_DIR, 'README.md'),
      path.join(ROOT_DIR, 'tsconfig.json'),
      path.join(ROOT_DIR, 'config/tsconfig.host.json'),
      path.join(ROOT_DIR, 'config/tsconfig.client.json'),
      path.join(ROOT_DIR, 'tsdown.config.ts'),
      path.join(ROOT_DIR, 'vitest.config.ts'),
      ...getFilesRecursively(path.join(ROOT_DIR, 'src'), ['.ts', '.tsx', '.json', '.css']),
      ...getFilesRecursively(path.join(ROOT_DIR, 'test'), ['.ts', '.tsx']),
    ]

    const filesWithBom: string[] = []
    for (const file of files) {
      if (fs.existsSync(file)) {
        const buf = fs.readFileSync(file)
        if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
          filesWithBom.push(path.relative(ROOT_DIR, file))
        }
      }
    }

    expect(filesWithBom, 'No project files should contain UTF-8 BOM').toEqual([])
  })

  it('ensures every @deepseek-ai devDependency range is one its peerDependency also declares', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
    const peerDeps = pkg.peerDependencies || {}
    const devDeps = pkg.devDependencies || {}

    const rangesOf = (spec: string): string[] => spec.split('||').map((part) => part.trim())
    const dshPeerKeys = Object.keys(peerDeps).filter((k) => k.startsWith('@deepseek-ai/'))
    for (const key of dshPeerKeys) {
      if (!devDeps[key]) continue
      // The dev harness range must be a subset of the peer range, so every tested
      // generation is also a supported one.
      const peerRanges = new Set(rangesOf(peerDeps[key]))
      for (const devRange of rangesOf(devDeps[key])) {
        expect(
          peerRanges.has(devRange),
          `devDependency ${key} range ${devRange} must appear in peerDependency ${key}`,
        ).toBe(true)
      }
    }
  })

  it('keeps 0.3.x and adds 0.4.0-alpha.1 through 0.4.1-alpha.2 peers while advancing dev baseline to 0.4.0-rc.2', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
    const peerDeps = pkg.peerDependencies || {}
    const devDeps = pkg.devDependencies || {}
    const rangesOf = (spec: string): string[] => spec.split('||').map((part) => part.trim())

    for (const [key, value] of Object.entries(peerDeps)) {
      if (!key.startsWith('@deepseek-ai/dsh-')) continue
      if (!rangesOf(String(value)).includes('^0.3.0-rc.4')) continue
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.0-alpha.1`).toContain('^0.4.0-alpha.1')
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.0-alpha.2`).toContain('^0.4.0-alpha.2')
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.0-alpha.3`).toContain('^0.4.0-alpha.3')
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.0-rc.1`).toContain('^0.4.0-rc.1')
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.0-rc.2`).toContain('^0.4.0-rc.2')
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.1-alpha.1`).toContain('^0.4.1-alpha.1')
      expect(rangesOf(String(value)), `${key} must keep rc.4 and add 0.4.1-alpha.2`).toContain('^0.4.1-alpha.2')
      if (devDeps[key] !== undefined) {
        expect(rangesOf(String(value))).toContain('^0.3.0-rc.5')
        expect(devDeps[key]).toBe('^0.4.0-rc.2')
      }
    }

    const clientCommandRanges = rangesOf(String(peerDeps['@deepseek-ai/dsh-client-commands'] ?? ''))
    expect(clientCommandRanges).toContain('^0.4.0-alpha.2')
    expect(clientCommandRanges).toContain('^0.4.0-alpha.3')
    expect(clientCommandRanges).toContain('^0.4.0-rc.1')
    expect(clientCommandRanges).toContain('^0.4.0-rc.2')
    expect(clientCommandRanges).toContain('^0.4.1-alpha.1')
    expect(clientCommandRanges).toContain('^0.4.1-alpha.2')
    expect(devDeps['@deepseek-ai/dsh-client-commands']).toBe('^0.4.0-rc.2')

    expect(peerDeps['@deepseek-ai/dsh-tool-executor-native']).toBe(
      '^0.2.2-alpha.3 || ^0.2.2-rc.1 || ^0.2.2-rc.2 || ^0.2.2-rc.3 || ^0.2.2-rc.5 || ^0.2.3-alpha.1 || ^0.2.3-alpha.2',
    )
    expect(devDeps['@deepseek-ai/dsh-tool-executor-native']).toBeUndefined()

    for (const [key, expectedRanges, stable] of [
      ['@deepseek-ai/cordis', ['4.2.2-alpha.1', '^4.2.2-alpha.1', '4.2.2-alpha.4', '^4.2.2-alpha.4', '4.2.2', '^4.2.2', '4.3.0', '^4.3.0', '4.3.1-alpha.1', '^4.3.1-alpha.1', '4.3.1-alpha.2', '^4.3.1-alpha.2', '4.3.1-alpha.3', '^4.3.1-alpha.3'], '4.3.0'],
      ['@deepseek-ai/cordis-plugin-loader', ['1.2.2-alpha.1', '^1.2.2-alpha.1', '1.2.2-alpha.4', '^1.2.2-alpha.4', '1.2.2', '^1.2.2', '1.3.0', '^1.3.0', '1.3.1-alpha.1', '^1.3.1-alpha.1', '1.3.1-alpha.2', '^1.3.1-alpha.2', '1.3.1-alpha.3', '^1.3.1-alpha.3'], '1.3.0'],
      ['@deepseek-ai/schemastery', ['3.20.2-alpha.1', '^3.20.2-alpha.1', '3.20.2-alpha.4', '^3.20.2-alpha.4', '3.20.2', '^3.20.2', '3.21.0', '^3.21.0', '3.21.1-alpha.1', '^3.21.1-alpha.1', '3.21.1-alpha.2', '^3.21.1-alpha.2', '3.21.1-alpha.3', '^3.21.1-alpha.3'], '3.21.0'],
    ] as const) {
      const peerRanges = rangesOf(peerDeps[key])
      for (const expectedRange of expectedRanges) {
        expect(peerRanges).toContain(expectedRange)
      }
      expect(devDeps[key]).toBe(stable)
    }
  })

  it('never installs a kernel package into the profile beside the running harness', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
    const dependents = pkg.dependencies || {}
    const peerDeps = pkg.peerDependencies || {}
    const peerMeta = pkg.peerDependenciesMeta || {}

    // Kernel packages must stay peers: a real dependency shadows the harness's own
    // copy in a profile and breaks presets whenever versions drift.
    const kernelDeps = Object.keys(dependents).filter((key) => key.startsWith('@deepseek-ai/'))
    expect(kernelDeps, 'kernel packages must be peers, never dependencies').toEqual([])

    // Optional native kernel packages stay peers so npm never installs a second
    // copy; Code Mode falls back when the running harness lacks them.
    for (const nativePkg of [
      '@deepseek-ai/dsh-tool-executor-native',
      '@deepseek-ai/dsh-tool-registry-native',
    ]) {
      expect(peerDeps[nativePkg], `${nativePkg} must be a peer`).toBeTruthy()
      expect(
        peerMeta[nativePkg]?.optional,
        `${nativePkg} must be an optional peer so npm does not install a second copy`,
      ).toBe(true)
    }
  })

  it('declares a Node engines floor at least as new as the transport it bundles', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
    const node = pkg.engines?.node

    // Without an engines floor the plugin installs on unsupported Node versions and
    // fails later inside the bundled transport.
    expect(node, 'package.json must declare engines.node').toBeTruthy()

    const floor = String(node).match(/^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
    expect(floor, `engines.node must be a plain ">=X.Y.Z" floor, got ${String(node)}`).toBeTruthy()

    const declared = [Number(floor![1]), Number(floor![2] ?? 0), Number(floor![3] ?? 0)]
    // The bundled undici transport requires Node >=22.19; a lower floor would
    // advertise support the runtime cannot provide.
    const required = [22, 19, 0]
    const comparison = declared[0] - required[0] || declared[1] - required[1] || declared[2] - required[2]
    expect(
      comparison >= 0,
      `engines.node ${String(node)} is weaker than the bundled undici floor >=22.19.0`,
    ).toBe(true)
  })

  it('keeps the kernel tool pipeline and legacy executor external in the built Code Mode bundle', () => {
    const bundlePath = path.join(ROOT_DIR, 'lib', 'codemode.js')
    if (!fs.existsSync(bundlePath)) return
    const content = fs.readFileSync(bundlePath, 'utf8')

    // Code Mode reuses the kernel's executor rather than bundling one, and must not
    // import packages removed from 0.2.2.
    expect(content).not.toMatch(/from\s*["']@deepseek-ai\/dsh-tool-executor-native["']/)
    expect(content).toContain('@deepseek-ai/dsh-tools/pipeline')
    expect(content).toContain('@deepseek-ai/dsh-tool-executor-native')
    expect(content).not.toContain('class ToolExecutionPipeline')
  })

  it('ensures built lib/index.js does not statically import CallId from @deepseek-ai/dsh-llm', () => {
    const libIndexPath = path.join(ROOT_DIR, 'lib', 'index.js')
    if (fs.existsSync(libIndexPath)) {
      const content = fs.readFileSync(libIndexPath, 'utf8')
      const topImports = content.slice(0, 2000)
      expect(topImports).not.toMatch(/import\s*\{[^}]*\bCallId\b[^}]*\}\s*from\s*["']@deepseek-ai\/dsh-llm["']/)
    }
  })
})
