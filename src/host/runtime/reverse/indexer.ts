/** Deterministic, streaming artifact indexing. @module */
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
  readonly attrs?: Readonly<Record<string, unknown>>
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function magic(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(16)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString('hex')
  } finally {
    await handle.close()
  }
}

export async function indexArtifact(input: ArtifactIndexInput, cell: string): Promise<ReverseNode> {
  const path = typeof input.attrs?.path === 'string' ? input.attrs.path : undefined
  const key = input.key ?? path ?? input.id
  if (key === undefined || key.trim().length === 0) throw new ReverseError('INVALID_INPUT', 'artifact needs key, id or attrs.path')
  if (path === undefined) {
    return {
      id: input.id ?? `artifact:${shortHash(key)}`,
      kind: 'Artifact', key, label: input.label ?? key, status: 'queued',
      attrs: { ...(input.attrs ?? {}), cell }, evidenceIds: [], revision: 1,
    }
  }
  const absolute = resolve(path)
  const info = await stat(absolute)
  if (!info.isFile()) throw new ReverseError('INVALID_INPUT', `artifact is not a file: ${absolute}`)
  const [sha256, header] = await Promise.all([hashFile(absolute), magic(absolute)])
  return {
    id: artifactIdFromSha(sha256),
    kind: 'Artifact',
    key: absolute,
    label: input.label ?? basename(absolute),
    status: 'queued',
    attrs: { ...(input.attrs ?? {}), cell, path: absolute, sha256, sizeBytes: info.size, extension: extname(absolute).toLowerCase(), magic: header },
    evidenceIds: [],
    revision: 1,
  }
}
