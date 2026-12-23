import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { artifactIdFromSha, shortHash } from './ids.ts'
import { ReverseError, type ReverseNode } from './types.ts'

export interface ArtifactIndexInput {
  readonly id?: string
  readonly key?: string
  readonly label?: string
  /** Convenience alias for attrs.path on untrusted init input; the normalized node always stores attrs.path. */
  readonly path?: string
  readonly attrs?: Readonly<Record<string, unknown>>
}

export interface ReverseArtifactClassification {
  readonly format: 'pe' | 'elf' | 'mach-o' | 'apk' | 'dex' | 'zip' | 'unknown'
  readonly architecture: string
  readonly endianness: 'little' | 'big' | 'unknown'
  readonly managed: boolean | 'unknown'
  readonly limitations: readonly string[]
}

const HEADER_READ_BYTES = 4096
const PE_READ_BYTES = 512
const ARCHIVE_TAIL_BYTES = 64 * 1024

export async function hashArtifactFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function readAt(handle: Awaited<ReturnType<typeof open>>, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}

function u16(buffer: Buffer, offset: number, little: boolean): number | undefined {
  return offset + 2 <= buffer.length ? buffer[little ? 'readUInt16LE' : 'readUInt16BE'](offset) : undefined
}

function u32(buffer: Buffer, offset: number, little: boolean): number | undefined {
  return offset + 4 <= buffer.length ? buffer[little ? 'readUInt32LE' : 'readUInt32BE'](offset) : undefined
}

function elfArchitecture(machine: number | undefined): string {
  return ({ 3: 'x86', 8: 'mips', 20: 'ppc', 40: 'arm', 62: 'x86-64', 183: 'aarch64', 243: 'riscv' } as Record<number, string>)[machine ?? -1] ?? 'unknown'
}

function peArchitecture(machine: number | undefined): string {
  return ({ 0x14c: 'x86', 0x1c0: 'arm', 0x8664: 'x86-64', 0xaa64: 'aarch64' } as Record<number, string>)[machine ?? -1] ?? 'unknown'
}

function machArchitecture(cpu: number | undefined): string {
  return ({ 7: 'x86', 0x01000007: 'x86-64', 12: 'arm', 0x0100000c: 'aarch64' } as Record<number, string>)[cpu ?? -1] ?? 'unknown'
}

function classifyElf(header: Buffer): ReverseArtifactClassification | undefined {
  if (header.length < 20 || header[0] !== 0x7f || header.subarray(1, 4).toString('ascii') !== 'ELF') return undefined
  const little = header[5] !== 2
  return {
    format: 'elf',
    architecture: elfArchitecture(u16(header, 18, little)),
    endianness: little ? 'little' : 'big',
    managed: false,
    limitations: header[4] === 1 || header[4] === 2 ? [] : ['ELF class is unknown'],
  }
}

function classifyPe(pe: Buffer): ReverseArtifactClassification {
  const limitations: string[] = []
  if (pe.length < 28 || pe.subarray(0, 4).toString('ascii') !== 'PE\0\0') {
    return { format: 'pe', architecture: 'unknown', endianness: 'little', managed: 'unknown', limitations: ['PE header is truncated or invalid'] }
  }
  const architecture = peArchitecture(u16(pe, 4, true))
  const optional = 24
  const magic = u16(pe, optional, true)
  const pe32Plus = magic === 0x20b
  if (magic !== 0x10b && !pe32Plus) {
    return { format: 'pe', architecture, endianness: 'little', managed: 'unknown', limitations: ['PE optional header is missing or unsupported'] }
  }
  const directoryCount = u32(pe, optional + (pe32Plus ? 108 : 92), true)
  const directory = optional + (pe32Plus ? 112 : 96) + 14 * 8
  if ((directoryCount ?? 0) <= 14 || directory + 8 > pe.length) {
    return { format: 'pe', architecture, endianness: 'little', managed: 'unknown', limitations: ['PE CLI directory is unavailable'] }
  }
  const cliRva = u32(pe, directory, true) ?? 0
  const cliSize = u32(pe, directory + 4, true) ?? 0
  return { format: 'pe', architecture, endianness: 'little', managed: cliRva !== 0 && cliSize !== 0, limitations }
}

function classifyMachO(header: Buffer): ReverseArtifactClassification | undefined {
  if (header.length < 8) return undefined
  const magic = header.readUInt32BE(0)
  const layouts: Record<number, { little: boolean, architecture: string }> = {
    0xfeedface: { little: false, architecture: machArchitecture(u32(header, 4, false)) },
    0xfeedfacf: { little: false, architecture: machArchitecture(u32(header, 4, false)) },
    0xcefaedfe: { little: true, architecture: machArchitecture(u32(header, 4, true)) },
    0xcffaedfe: { little: true, architecture: machArchitecture(u32(header, 4, true)) },
  }
  const layout = layouts[magic]
  if (layout !== undefined) return { format: 'mach-o', architecture: layout.architecture, endianness: layout.little ? 'little' : 'big', managed: false, limitations: [] }
  if (magic === 0xcafebabe || magic === 0xbebafeca) {
    return { format: 'mach-o', architecture: 'universal', endianness: magic === 0xbebafeca ? 'little' : 'big', managed: false, limitations: ['Universal binary members require separate architecture inspection'] }
  }
  return undefined
}

/** Classification uses bounded bytes only; extensions are metadata, never proof of format. */
export function classifyArtifact(header: Buffer, peHeader: Buffer = Buffer.alloc(0), archiveTail: Buffer = Buffer.alloc(0)): ReverseArtifactClassification {
  const elf = classifyElf(header)
  if (elf !== undefined) return elf
  if (header.length >= 64 && header.subarray(0, 2).toString('ascii') === 'MZ') return classifyPe(peHeader)
  const mach = classifyMachO(header)
  if (mach !== undefined) return mach
  if (header.length >= 8 && header.subarray(0, 4).toString('ascii') === 'dex\n' && header[7] === 0) {
    return { format: 'dex', architecture: 'dalvik', endianness: 'little', managed: true, limitations: [] }
  }
  if (header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b) {
    const hasManifest = archiveTail.includes(Buffer.from('AndroidManifest.xml'))
    const hasDex = archiveTail.includes(Buffer.from('classes.dex'))
    if (hasManifest && hasDex) return { format: 'apk', architecture: 'android', endianness: 'little', managed: true, limitations: [] }
    return { format: 'zip', architecture: 'unknown', endianness: 'unknown', managed: 'unknown', limitations: ['ZIP contents do not establish an Android package'] }
  }
  return { format: 'unknown', architecture: 'unknown', endianness: 'unknown', managed: 'unknown', limitations: ['Format is unknown from the bounded header inspection'] }
}

async function inspectArtifact(path: string, size: number): Promise<{ readonly magic: string, readonly classification: ReverseArtifactClassification }> {
  const handle = await open(path, 'r')
  try {
    const header = await readAt(handle, HEADER_READ_BYTES, 0)
    let peHeader: Buffer = Buffer.alloc(0)
    if (header.length >= 64 && header.subarray(0, 2).toString('ascii') === 'MZ') {
      const offset = header.readUInt32LE(0x3c)
      if (offset < size) peHeader = await readAt(handle, PE_READ_BYTES, offset)
    }
    const archiveTail = header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b
      ? await readAt(handle, Math.min(ARCHIVE_TAIL_BYTES, size), Math.max(0, size - ARCHIVE_TAIL_BYTES))
      : Buffer.alloc(0)
    return { magic: header.subarray(0, 16).toString('hex'), classification: classifyArtifact(header, peHeader, archiveTail) }
  } finally {
    await handle.close()
  }
}

export async function indexArtifact(input: ArtifactIndexInput, cell: string): Promise<ReverseNode> {
  const path = typeof input.attrs?.path === 'string' ? input.attrs.path : typeof input.path === 'string' ? input.path : undefined
  const key = input.key ?? path ?? input.id
  if (key === undefined || key.trim().length === 0) throw new ReverseError('INVALID_INPUT', 'artifact needs key, id or attrs.path')
  if (path === undefined) {
    return {
      id: input.id ?? `artifact:${shortHash(key)}`, kind: 'Artifact', key, label: input.label ?? key, status: 'queued',
      attrs: { ...(input.attrs ?? {}), cell }, evidenceIds: [], revision: 1,
    }
  }
  const absolute = resolve(path)
  const info = await stat(absolute)
  if (!info.isFile()) throw new ReverseError('INVALID_INPUT', `artifact is not a file: ${absolute}`)
  const [sha256, inspected] = await Promise.all([hashArtifactFile(absolute), inspectArtifact(absolute, info.size)])
  return {
    id: artifactIdFromSha(sha256),
    kind: 'Artifact',
    key: absolute,
    label: input.label ?? basename(absolute),
    status: 'queued',
    attrs: {
      ...(input.attrs ?? {}), cell, path: absolute, sha256, sizeBytes: info.size, extension: extname(absolute).toLowerCase(),
      magic: inspected.magic, format: inspected.classification.format, architecture: inspected.classification.architecture,
      endianness: inspected.classification.endianness, managed: inspected.classification.managed,
      classificationLimitations: inspected.classification.limitations,
    },
    evidenceIds: [],
    revision: 1,
  }
}
