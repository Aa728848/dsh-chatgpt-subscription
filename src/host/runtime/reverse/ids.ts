/** Deterministic graph identifiers. @module */
import { createHash } from 'node:crypto'
import { ReverseError } from './types.ts'

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function shortHash(value: string): string {
  return sha256Hex(value).slice(0, 16)
}

export function cellId(value: string): string {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug.length === 0) throw new ReverseError('INVALID_INPUT', 'cell id must contain a letter or number')
  return `cell:${slug}`
}

export function artifactIdFromSha(sha: string): string {
  if (!/^[a-f0-9]{64}$/i.test(sha)) throw new ReverseError('INVALID_INPUT', 'artifact SHA-256 must contain 64 hex characters')
  return `artifact:sha256:${sha.toLowerCase()}`
}

export function functionId(cell: string, address: string): string {
  const normalized = address.trim().toLowerCase()
  if (normalized.length === 0) throw new ReverseError('INVALID_INPUT', 'function needs attrs.address')
  return `fn:${cell}:${normalized}`
}

export function findingId(cell: string, key: string): string {
  if (key.trim().length === 0) throw new ReverseError('INVALID_INPUT', 'finding needs a stable key')
  return `finding:${cell}:${shortHash(key)}`
}

export function actionId(type: string, targetId: string, params: unknown): string {
  return `action:${shortHash(JSON.stringify([type, targetId, params]))}`
}
