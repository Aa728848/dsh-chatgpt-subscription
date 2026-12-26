import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearPendingStagedUpdate, deployStagedUpdate, extractNpmTarball, readPendingStagedUpdate, stagePublishedUpdate,
  updatePendingPath,
} from '../../src/host/infra/hub/update-staging.ts'
import { UPDATE_PACKAGE_NAME } from '../../src/shared/update-contracts.ts'

const roots: string[] = []
async function cleanup(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) await cleanup(path)
    else await unlink(path)
  }
  await rmdir(root).catch(() => undefined)
}
afterEach(async () => { for (const root of roots.splice(0)) await cleanup(root) })

function header(name: string, size: number, type = '0'): Buffer {
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write('0000644\0', 100, 8, 'ascii')
  block.write('0000000\0', 108, 8, 'ascii')
  block.write('0000000\0', 116, 8, 'ascii')
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  block.write('00000000000\0', 136, 12, 'ascii')
  block.fill(0x20, 148, 156)
  block.write(type, 156, 1, 'ascii')
  block.write('ustar\0' + '00', 257, 8, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return block
}

function tarball(files: Record<string, Buffer | string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, value] of Object.entries(files)) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
    blocks.push(header(name, data.length), data, Buffer.alloc((512 - data.length % 512) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

function packageFiles(version = '2.0.0'): Record<string, string> {
  return {
    'package/package.json': JSON.stringify({ name: UPDATE_PACKAGE_NAME, version, main: 'lib/launcher.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
    'package/cordis.patch.yml': '- insert: []\n',
    'package/lib/launcher.js': 'export const launcher = true\n',
    'package/lib/index.js': `export const version = ${JSON.stringify(version)}\n`,
  }
}

async function harness(version = '2.0.0', files = packageFiles(version), integrity?: string) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-update-staging-'))
  roots.push(root)
  const archive = tarball(files)
  const digest = integrity ?? `sha512-${createHash('sha512').update(archive).digest('base64')}`
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('.tgz')) return new Response(archive, { headers: { 'content-type': 'application/octet-stream' } })
    return Response.json({ name: UPDATE_PACKAGE_NAME, version, dist: { tarball: 'https://registry.example/pkg.tgz', integrity: digest } })
  }) as typeof fetch
  return { root, fetchFn, archive }
}

describe('verified update staging', () => {
  it('downloads, checks SHA-512, safely extracts, and publishes the pending pointer last', async () => {
    const fixture = await harness()
    const record = await stagePublishedUpdate({ fetchFn: fixture.fetchFn, registry: 'https://registry.example/', version: '2.0.0', stagingRoot: fixture.root, now: () => 123 })
    expect(record).toMatchObject({ schema: 1, version: '2.0.0', stagedAt: 123 })
    expect(await readPendingStagedUpdate(fixture.root)).toEqual(record)
    const source = join(fixture.root, 'versions', record.directory)
    expect(await readFile(join(source, 'lib', 'index.js'), 'utf8')).toContain('2.0.0')
    expect(await readFile(join(fixture.root, record.tarballFile))).toEqual(fixture.archive)
    const replacement = await stagePublishedUpdate({ fetchFn: fixture.fetchFn, registry: 'https://registry.example/', version: '2.0.0', stagingRoot: fixture.root })
    expect(replacement.directory).not.toBe(record.directory)
    expect((await readPendingStagedUpdate(fixture.root))?.directory).toBe(replacement.directory)
  })

  it('refuses a tarball whose bytes do not match the registered integrity', async () => {
    const fixture = await harness('2.0.0', packageFiles(), 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==')
    await expect(stagePublishedUpdate({ fetchFn: fixture.fetchFn, registry: 'https://registry.example/', version: '2.0.0', stagingRoot: fixture.root }))
      .rejects.toThrow(/integrity/i)
    expect(await readPendingStagedUpdate(fixture.root)).toBeNull()
  })

  it('rejects traversal entries before anything becomes pending', async () => {
    const files = packageFiles()
    files['package/../escape.txt'] = 'bad'
    expect(() => extractNpmTarball(tarball(files))).toThrow(/outside package|unsafe path/i)
  })

  it('rejects symlinks and packages without the stable launcher', async () => {
    const valid = packageFiles()
    const archive = tarball(valid)
    const tar = gunzipSync(archive)
    const marker = tar.indexOf(Buffer.from('package/lib/launcher.js'))
    expect(marker).toBeGreaterThanOrEqual(0)
    tar[marker + 156] = '2'.charCodeAt(0)
    expect(() => extractNpmTarball(gzipSync(tar))).toThrow(/unsupported entry type/i)
    const missing = { ...packageFiles() }
    delete missing['package/lib/launcher.js']
    const fixture = await harness('2.0.0', missing)
    await expect(stagePublishedUpdate({ fetchFn: fixture.fetchFn, registry: 'https://registry.example/', version: '2.0.0', stagingRoot: fixture.root }))
      .rejects.toThrow(/missing lib\/launcher\.js/i)
  })

  it('ignores an invalid pointer instead of loading an arbitrary directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-update-pointer-'))
    roots.push(root)
    await mkdir(join(root, 'versions'), { recursive: true })
    await writeFile(updatePendingPath(root), JSON.stringify({ schema: 1, version: '9.9.9', directory: '../outside' }))
    expect(await readPendingStagedUpdate(root)).toBeNull()
  })

  it('deploys only during startup and clears the pointer after copied files are complete', async () => {
    const fixture = await harness()
    const record = await stagePublishedUpdate({ fetchFn: fixture.fetchFn, registry: 'https://registry.example/', version: '2.0.0', stagingRoot: fixture.root })
    const installed = join(fixture.root, 'installed')
    await mkdir(join(installed, 'lib'), { recursive: true })
    await writeFile(join(installed, 'package.json'), '{"version":"1.0.0"}')
    await writeFile(join(installed, 'lib', 'launcher.js'), 'old launcher')
    await deployStagedUpdate(record, installed, fixture.root)
    await clearPendingStagedUpdate(fixture.root)
    expect(JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')).version).toBe('2.0.0')
    expect(await readFile(join(installed, 'lib', 'index.js'), 'utf8')).toContain('2.0.0')
    expect(await readPendingStagedUpdate(fixture.root)).toBeNull()
  })
})
