import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { detectReverseTooling } from '../../src/host/runtime/reverse/tooling.ts'

const slash = (value: string): string => value.replaceAll('\\', '/')
const endingIn = (suffixes: readonly string[]) => async (path: string): Promise<boolean> => (
  suffixes.some(suffix => slash(path).endsWith(suffix))
)
const nowhere = async (): Promise<boolean> => false

describe('reverse tooling discovery', () => {
  it('returns a fixed order, discovers PATH/install tools and reports each missing engine', async () => {
    const runVersion = vi.fn(async (command: string) => command.includes('r2') ? 'radare2 5.9.0\nextra output' : 'jadx 1.5.0')
    const report = await detectReverseTooling({
      platform: 'linux',
      env: {
        PATH: '/opt/empty:/opt/bin',
        GHIDRA_INSTALL_DIR: '/opt/ghidra',
        IDADIR: '/opt/ida',
      },
      pathExists: endingIn(['/support/analyzeHeadless', '/opt/bin/r2']),
      directoryExists: endingIn(['/opt/ghidra', '/opt/ida']),
      runVersion,
    })

    expect(report.tools.map(tool => tool.provider)).toEqual(['ghidra', 'radare2', 'jadx', 'ida', 'binary-ninja'])
    expect(report.available).toBe(2)
    expect(report.tools[0]).toMatchObject({ available: true, transport: 'install', engine: 'Ghidra' })
    expect(report.tools[1]).toMatchObject({ available: true, transport: 'cli', version: 'radare2 5.9.0' })
    expect(report.tools[2]).toMatchObject({ available: false, reason: expect.stringContaining('not found on PATH') })
    expect(report.tools[3]).toMatchObject({ available: false, reason: expect.stringContaining('does not contain') })
    expect(report.tools[4]).toMatchObject({ available: false, reason: expect.stringContaining('BINARY_NINJA_INSTALL_DIR') })
    expect(runVersion).toHaveBeenCalledTimes(1)
    expect(runVersion).toHaveBeenCalledWith(expect.stringMatching(/[\\/]r2$/), ['-v'])
    expect(report.available).toBe(report.tools.filter(tool => tool.available).length)
  })

  it('skips empty PATH entries and probes only the discovered launcher with fixed flags', async () => {
    const runVersion = vi.fn<(command: string, args: readonly string[]) => Promise<string>>(async () => 'radare2 5.9.0')
    const separator = process.platform === 'win32' ? ';' : ':'
    const launcher = process.platform === 'win32' ? 'r2.exe' : 'r2'
    const toolDirectory = resolve('/tools/bin')
    const report = await detectReverseTooling({
      platform: process.platform,
      env: { PATH: `${separator}${resolve('/first/missing')}${separator}${separator}${toolDirectory}` },
      pathExists: endingIn([`/tools/bin/${launcher}`]),
      directoryExists: nowhere,
      runVersion,
    })
    const r2 = report.tools.find(tool => tool.provider === 'radare2')!
    expect(r2.available).toBe(true)
    expect(slash(r2.path!)).toBe(slash(resolve(toolDirectory, launcher)))
    expect(runVersion).toHaveBeenCalledTimes(1)
    expect(runVersion.mock.calls[0]?.[0]).toBe(r2.path)
    expect(runVersion.mock.calls[0]?.[1]).toEqual(['-v'])
    expect(runVersion.mock.calls[0]?.[1]).not.toContain('target.bin')
  })

  it('keeps only the first bounded version line', async () => {
    const longLine = 'JADX ' + 'x'.repeat(300)
    const runVersion = vi.fn(async () => `\r\n  ${longLine}  \r\nsecond line`)
    const report = await detectReverseTooling({
      platform: 'linux',
      env: { PATH: '/tools/bin' },
      pathExists: endingIn(['/tools/bin/jadx']),
      directoryExists: nowhere,
      runVersion,
    })
    const jadx = report.tools.find(tool => tool.provider === 'jadx')!
    expect(jadx.available).toBe(true)
    expect(jadx.version).toHaveLength(256)
    expect(jadx.version).toBe(longLine.slice(0, 256))
    expect(jadx.version).not.toContain('second line')
  })

  it('reports a failed version probe without dropping the discovered path', async () => {
    const runVersion = vi.fn(async () => { throw new Error('probe timed out') })
    const report = await detectReverseTooling({
      platform: 'linux',
      env: { PATH: '/tools/bin' },
      pathExists: endingIn(['/tools/bin/r2']),
      directoryExists: nowhere,
      runVersion,
    })
    const r2 = report.tools.find(tool => tool.provider === 'radare2')!
    expect(r2).toMatchObject({ available: false, transport: 'cli', reason: expect.stringContaining('failed or timed out') })
    expect(r2.path).toBeDefined()
    expect(report.available).toBe(0)
  })

  it('does not execute a Windows batch launcher during discovery', async () => {
    const runVersion = vi.fn(async () => { throw new Error('batch launcher must not run') })
    const report = await detectReverseTooling({
      platform: 'win32',
      env: { PATH: 'C:\\Tools' },
      pathExists: endingIn(['/jadx.bat']),
      directoryExists: nowhere,
      runVersion,
    })
    const jadx = report.tools.find(tool => tool.provider === 'jadx')!
    expect(jadx).toMatchObject({ available: true, transport: 'cli' })
    expect(jadx.path).toMatch(/jadx\.bat$/)
    expect(jadx.version).toBeUndefined()
    expect(runVersion).not.toHaveBeenCalled()
  })

  it('uses a native launcher before a batch fallback on Windows', async () => {
    const runVersion = vi.fn(async () => 'jadx 1.5.0')
    const report = await detectReverseTooling({
      platform: 'win32',
      env: { PATH: 'C:\\Tools' },
      pathExists: endingIn(['/jadx.exe', '/jadx.bat']),
      directoryExists: nowhere,
      runVersion,
    })
    const jadx = report.tools.find(tool => tool.provider === 'jadx')!
    expect(jadx.path).toMatch(/jadx\.exe$/)
    expect(jadx.version).toBe('jadx 1.5.0')
    expect(runVersion).toHaveBeenCalledWith(expect.stringMatching(/jadx\.exe$/), ['--version'])
  })
})