/** Verified, restart-applied plugin packages. No staged file is imported while the current runtime is active. */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { copyFile, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { dshHomeDir } from '../../common/home.ts'
import { UPDATE_PACKAGE_NAME } from '../../../shared/update-contracts.ts'

export const UPDATE_STAGING_SCHEMA = 1 as const
export const UPDATE_PENDING_FILE = 'pending.json' as const
export const UPDATE_BOOT_REPORT_FILE = 'last-boot.json' as const
export const UPDATE_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
export const UPDATE_MAX_UNPACKED_BYTES = 256 * 1024 * 1024
const MAX_METADATA_BYTES = 2 * 1024 * 1024

export interface StagedUpdateRecord {
  schema: typeof UPDATE_STAGING_SCHEMA
  version: string
  integrity: string
  tarballUrl: string
  directory: string
  tarballFile: string
  stagedAt: number
}

export interface UpdateBootReport {
  status: 'applied' | 'fallback'
  version: string
  activeVersion: string | null
  message?: string
}

export interface StagePublishedUpdateOptions {
  fetchFn?: typeof fetch
  registry: string
  version: string
  stagingRoot?: string
  now?: () => number
}

export function updateStagingRoot(): string {
  return join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-update')
}

export function updatePendingPath(root = updateStagingRoot()): string {
  return join(root, UPDATE_PENDING_FILE)
}

function registryBase(registry: string): string {
  return registry.endsWith('/') ? registry : `${registry}/`
}

async function readLimitedBytes(response: Response, limit: number, label: string): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new Error(`${label} exceeds the ${limit}-byte limit.`)
  if (response.body === null) throw new Error(`${label} returned no body.`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    length += part.value.byteLength
    if (length > limit) {
      await reader.cancel()
      throw new Error(`${label} exceeds the ${limit}-byte limit.`)
    }
    chunks.push(part.value)
  }
  return Buffer.concat(chunks, length)
}

interface RegistryTarget {
  version: string
  dist: { tarball: string; integrity?: unknown; shasum?: unknown }
}

async function readTargetMetadata(fetchFn: typeof fetch, registry: string, version: string): Promise<RegistryTarget> {
  const targetUrl = `${registryBase(registry)}${UPDATE_PACKAGE_NAME}/${encodeURIComponent(version)}`
  let response: Response
  try {
    response = await fetchFn(targetUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  } catch (error) {
    throw new Error(`Could not fetch the exact package metadata: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw new Error(`The exact package metadata request failed with HTTP ${response.status}.`)
  let value: unknown
  try { value = JSON.parse((await readLimitedBytes(response, MAX_METADATA_BYTES, 'Package metadata')).toString('utf8')) }
  catch (error) { throw new Error(`The package metadata is unreadable: ${error instanceof Error ? error.message : String(error)}`) }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('The package metadata is malformed.')
  const fields = value as { name?: unknown; version?: unknown; dist?: unknown }
  if (fields.name !== UPDATE_PACKAGE_NAME || fields.version !== version) throw new Error('The package metadata identity does not match the selected update.')
  if (typeof fields.dist !== 'object' || fields.dist === null || Array.isArray(fields.dist)) throw new Error('The package metadata has no distribution record.')
  const dist = fields.dist as RegistryTarget['dist']
  if (typeof dist.tarball !== 'string' || dist.tarball === '') throw new Error('The package metadata has no tarball URL.')
  return { version, dist }
}

function verifyIntegrity(archive: Buffer, integrity: unknown, shasum: unknown): string {
  const supported: Record<string, number> = { sha512: 64, sha384: 48, sha256: 32, sha1: 20 }
  if (typeof integrity === 'string' && integrity.trim() !== '') {
    let recognized = 0
    for (const token of integrity.trim().split(/\s+/)) {
      const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+=*)$/.exec(token)
      if (match === null) continue
      const algorithm = match[1] as string
      const expected = Buffer.from(match[2] as string, 'base64')
      if (expected.length !== supported[algorithm]) continue
      recognized += 1
      const actual = createHash(algorithm).update(archive).digest()
      if (actual.length === expected.length && timingSafeEqual(actual, expected)) return token
    }
    if (recognized === 0) throw new Error('The registry supplied no supported SHA integrity value.')
    throw new Error('The downloaded package failed its SHA integrity check.')
  }
  if (typeof shasum === 'string' && /^[0-9a-f]{40}$/i.test(shasum)) {
    const actual = createHash('sha1').update(archive).digest('hex')
    if (timingSafeEqual(Buffer.from(actual), Buffer.from(shasum.toLowerCase()))) return `sha1-${createHash('sha1').update(archive).digest('base64')}`
    throw new Error('The downloaded package failed its SHA-1 checksum.')
  }
  throw new Error('The registry supplied no verifiable package integrity value.')
}

function tarString(block: Buffer, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length)
  const end = field.indexOf(0)
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8')
}

function tarOctal(block: Buffer, offset: number, length: number, label: string): number {
  const value = tarString(block, offset, length).trim()
  if (value === '') return 0
  if (!/^[0-7]+$/.test(value)) throw new Error(`The package archive has an invalid ${label}.`)
  const parsed = Number.parseInt(value, 8)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`The package archive has an oversized ${label}.`)
  return parsed
}

function paxFields(data: Buffer): Map<string, string> {
  const fields = new Map<string, string>()
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space < 0) throw new Error('The package archive has a malformed PAX header.')
    const length = Number.parseInt(data.subarray(offset, space).toString('ascii'), 10)
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) throw new Error('The package archive has an invalid PAX record length.')
    const record = data.subarray(space + 1, offset + length).toString('utf8').replace(/\n$/, '')
    const equals = record.indexOf('=')
    if (equals > 0) fields.set(record.slice(0, equals), record.slice(equals + 1))
    offset += length
  }
  return fields
}

function packageRelativePath(raw: string): string {
  const normalized = posix.normalize(raw.replace(/^\.\//, ''))
  if (!normalized.startsWith('package/')) throw new Error(`The package archive contains a path outside package/: ${raw}`)
  const relative = normalized.slice('package/'.length)
  if (relative === '' || relative === '.') return ''
  if (relative.includes('\\') || relative.includes(':') || relative.includes('\0')) throw new Error(`The package archive contains an unsafe path: ${raw}`)
  if (relative.split('/').some((segment) => segment === '..' || segment === '')) throw new Error(`The package archive contains an unsafe path: ${raw}`)
  return relative
}

export function extractNpmTarball(archive: Buffer): Map<string, Buffer> {
  let tar: Buffer
  try { tar = gunzipSync(archive, { maxOutputLength: UPDATE_MAX_UNPACKED_BYTES }) }
  catch { throw new Error('The downloaded package is not a valid npm gzip archive within the size limit.') }
  const files = new Map<string, Buffer>()
  const seen = new Set<string>()
  let offset = 0
  let pendingPath: string | undefined
  let total = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const size = tarOctal(header, 124, 12, 'entry size')
    const start = offset + 512
    const end = start + size
    if (end > tar.length) throw new Error('The package archive is truncated.')
    const type = String.fromCharCode(header[156] ?? 0)
    const data = tar.subarray(start, end)
    if (type === 'x') {
      const fields = paxFields(data)
      if (fields.has('size')) throw new Error('The package archive uses an unsupported PAX size override.')
      if (fields.has('path')) pendingPath = fields.get('path')
    } else if (type === 'L') {
      pendingPath = data.toString('utf8').replace(/\0+$/, '')
    } else if (type === '0' || type === '\0') {
      const rawName = pendingPath ?? (() => {
        const name = tarString(header, 0, 100)
        const prefix = tarString(header, 345, 155)
        return prefix === '' ? name : `${prefix}/${name}`
      })()
      const relative = packageRelativePath(rawName)
      if (size > UPDATE_MAX_UNPACKED_BYTES || total + size > UPDATE_MAX_UNPACKED_BYTES) throw new Error('The unpacked package exceeds the size limit.')
      if (relative !== '') {
        const key = relative.toLowerCase()
        if (seen.has(key)) throw new Error(`The package archive contains a duplicate path: ${relative}`)
        seen.add(key)
        total += size
        files.set(relative, Buffer.from(data))
      }
      pendingPath = undefined
    } else if (type === '5') {
      pendingPath = undefined
    } else if (type !== 'g') {
      throw new Error(`The package archive contains an unsupported entry type: ${type}`)
    }
    offset = start + Math.ceil(size / 512) * 512
  }
  if (files.size === 0) throw new Error('The package archive is empty.')
  return files
}

function validateStagedPackage(files: Map<string, Buffer>, version: string): void {
  const manifestBytes = files.get('package.json')
  if (manifestBytes === undefined) throw new Error('The staged package has no package.json.')
  let manifest: { name?: unknown; version?: unknown; main?: unknown; dsh?: { bundle?: { patch?: unknown } } }
  try { manifest = JSON.parse(manifestBytes.toString('utf8')) }
  catch { throw new Error('The staged package manifest is not valid JSON.') }
  if (manifest.name !== UPDATE_PACKAGE_NAME || manifest.version !== version) throw new Error('The staged package manifest identity does not match the selected update.')
  if (manifest.main !== 'lib/launcher.js') throw new Error('The staged package does not use the restart-safe launcher entry.')
  for (const required of ['lib/launcher.js', 'lib/index.js']) if (!files.has(required)) throw new Error(`The staged package is missing ${required}.`)
  const bundlePatch = manifest.dsh?.bundle?.patch
  if (typeof bundlePatch !== 'string' || packageRelativePath(`package/${bundlePatch}`) === '' || !files.has(packageRelativePath(`package/${bundlePatch}`))) {
    throw new Error('The staged package has no usable DSH bundle patch.')
  }
}

async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx')
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally { await handle.close() }
  await rename(temporary, path)
}

export async function stagePublishedUpdate(options: StagePublishedUpdateOptions): Promise<StagedUpdateRecord> {
  const fetchFn = options.fetchFn ?? fetch
  const root = options.stagingRoot ?? updateStagingRoot()
  const target = await readTargetMetadata(fetchFn, options.registry, options.version)
  let tarball: URL
  try { tarball = new URL(target.dist.tarball) }
  catch { throw new Error('The package tarball URL is invalid.') }
  if (tarball.protocol !== 'https:' && tarball.protocol !== 'http:') throw new Error('The package tarball must use HTTP or HTTPS.')
  let response: Response
  try { response = await fetchFn(tarball, { headers: { accept: 'application/octet-stream' }, redirect: 'follow', signal: AbortSignal.timeout(120_000) }) }
  catch (error) { throw new Error(`Could not download the package: ${error instanceof Error ? error.message : String(error)}`) }
  if (!response.ok) throw new Error(`The package download failed with HTTP ${response.status}.`)
  const archive = await readLimitedBytes(response, UPDATE_MAX_ARCHIVE_BYTES, 'Package download')
  const verifiedIntegrity = verifyIntegrity(archive, target.dist.integrity, target.dist.shasum)
  const files = extractNpmTarball(archive)
  validateStagedPackage(files, options.version)
  const id = `${options.version}-${createHash('sha256').update(verifiedIntegrity).digest('hex').slice(0, 12)}-${randomUUID().slice(0, 8)}`
  const versionDir = join(root, 'versions', id)
  const tarballFile = `downloads/${id}.tgz`
  await mkdir(join(root, 'downloads'), { recursive: true })
  await writeFile(join(root, tarballFile), archive, { flag: 'wx' })
  try {
    for (const [relative, contents] of files) {
      const destination = resolve(versionDir, ...relative.split('/'))
      if (!destination.startsWith(`${resolve(versionDir)}${sep}`)) throw new Error(`The staged path escapes its directory: ${relative}`)
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, contents, { flag: 'wx' })
    }
    const record: StagedUpdateRecord = {
      schema: UPDATE_STAGING_SCHEMA, version: options.version, integrity: verifiedIntegrity,
      tarballUrl: tarball.href, directory: id, tarballFile,
      stagedAt: options.now?.() ?? Date.now(),
    }
    await writeAtomic(updatePendingPath(root), `${JSON.stringify(record, null, 2)}\n`)
    return record
  } catch (error) {
    await unlink(join(root, tarballFile)).catch(() => undefined)
    throw error
  }
}

export async function readPendingStagedUpdate(root = updateStagingRoot()): Promise<StagedUpdateRecord | null> {
  let raw: string
  try { raw = await readFile(updatePendingPath(root), 'utf8') } catch { return null }
  try {
    const value = JSON.parse(raw) as Partial<StagedUpdateRecord>
    if (value.schema !== UPDATE_STAGING_SCHEMA || typeof value.version !== 'string' || typeof value.directory !== 'string'
      || typeof value.integrity !== 'string' || typeof value.tarballFile !== 'string' || typeof value.tarballUrl !== 'string'
      || value.directory === '' || basename(value.directory) !== value.directory || value.directory === '.' || value.directory === '..') return null
    return value as StagedUpdateRecord
  } catch { return null }
}

async function regularFiles(root: string, current = root, prefix = ''): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = join(current, entry.name)
    if (entry.isDirectory()) found.push(...await regularFiles(root, full, relative))
    else if (entry.isFile()) found.push(relative)
    else throw new Error(`The staged package contains an unsupported filesystem entry: ${relative}`)
  }
  return found
}

/** Apply a fully verified stage only during startup, before its runtime is imported. */
export async function deployStagedUpdate(record: StagedUpdateRecord, installedRoot: string, root = updateStagingRoot()): Promise<void> {
  const source = join(root, 'versions', record.directory)
  const files = await regularFiles(source)
  const last = new Set(['package.json', 'lib/launcher.js'])
  files.sort((left, right) => Number(last.has(left)) - Number(last.has(right)) || left.localeCompare(right))
  for (const relative of files) {
    const from = join(source, ...relative.split('/'))
    const destination = join(installedRoot, ...relative.split('/'))
    await mkdir(dirname(destination), { recursive: true })
    const temporary = `${destination}.${randomUUID()}.staged`
    await copyFile(from, temporary)
    await rename(temporary, destination)
  }
}

export async function clearPendingStagedUpdate(root = updateStagingRoot()): Promise<void> {
  await unlink(updatePendingPath(root)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
}

export async function writeUpdateBootReport(report: UpdateBootReport, root = updateStagingRoot()): Promise<void> {
  await writeAtomic(join(root, UPDATE_BOOT_REPORT_FILE), `${JSON.stringify(report)}\n`)
}

export async function readUpdateBootReport(root = updateStagingRoot()): Promise<UpdateBootReport | null> {
  try {
    const value = JSON.parse(await readFile(join(root, UPDATE_BOOT_REPORT_FILE), 'utf8')) as Partial<UpdateBootReport>
    if ((value.status === 'applied' || value.status === 'fallback') && typeof value.version === 'string') return value as UpdateBootReport
  } catch { /* No report means a normal launch. */ }
  return null
}
