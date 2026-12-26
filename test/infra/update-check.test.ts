import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { compareVersions, installKindFromPath, readOwnManifest } from '../../src/host/infra/hub/update-check.ts'

describe('install kind from the installed path', () => {
  it('reads a resolved copy as a registry install and a checkout as a link', () => {
    expect(installKindFromPath('/home/u/.dsh/profiles/web/node_modules/@scope/pkg')).toBe('registry')
    expect(installKindFromPath('C:\\Users\\u\\.dsh\\profiles\\web\\node_modules\\@scope\\pkg')).toBe('registry')
    expect(installKindFromPath('/home/u/src/pkg')).toBe('link')
    expect(installKindFromPath('/home/u/node_modules-backup/pkg')).toBe('link')
  })
})

describe('readOwnManifest', () => {
  it('finds this checkout through the bounded walk and reads its version', async () => {
    const manifest = await readOwnManifest()
    expect(manifest).not.toBeNull()
    // Read the same file independently so a version bump cannot break the pin.
    const expected = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(manifest?.version).toBe(expected.version)
    // This test itself runs from the source tree, which is a development link.
    expect(manifest === null ? null : installKindFromPath(manifest.root)).toBe('link')
  })

  it('answers null when no ancestor directory holds this package', async () => {
    expect(await readOwnManifest('/definitely/not/this/package/index.js')).toBeNull()
  })
})

describe('semver comparison', () => {
  /** The comparison, with an unparsable answer spelled as NaN so the assertions stay numeric. */
  const cmp = (left: string, right: string): number => compareVersions(left, right) ?? Number.NaN

  it('orders the numeric triple', () => {
    expect(cmp('0.34.0', '0.35.0')).toBeLessThan(0)
    expect(cmp('1.0.0', '0.99.99')).toBeGreaterThan(0)
    expect(cmp('0.34.0', '0.34.0')).toBe(0)
    expect(cmp('v0.34.0', '0.34.0')).toBe(0)
  })

  it('sorts a prerelease below the release of the same numbers', () => {
    expect(cmp('0.34.0-alpha.0', '0.34.0')).toBeLessThan(0)
    expect(cmp('0.34.0', '0.34.0-rc.1')).toBeGreaterThan(0)
    expect(cmp('0.34.0-alpha.0', '0.34.0-alpha.1')).toBeLessThan(0)
    expect(cmp('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0)
  })

  it('answers null for anything it cannot order', () => {
    expect(compareVersions('latest', '0.34.0')).toBeNull()
    expect(compareVersions('0.34', '0.34.0')).toBeNull()
  })
})
