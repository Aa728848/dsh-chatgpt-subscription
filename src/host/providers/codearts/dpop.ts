/** DPoP proof generation (RFC 9449) for the CodeArts STS token endpoint. */
import { createPrivateKey, createSign, generateKeyPairSync, randomBytes, type JsonWebKey } from 'node:crypto'

export interface CodeartsDpopPrivateJwk {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
  d: string
}

const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
const P256_HALF = P256_ORDER >> 1n

export function newCodeartsDpopKey(): CodeartsDpopPrivateJwk {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, string>
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || !jwk.d) {
    throw new Error('CodeArts DPoP key generation returned an unexpected JWK')
  }
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }
}

export function parseCodeartsDpopKey(value: unknown): CodeartsDpopPrivateJwk {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('CodeArts DPoP key is not an object')
  const record = value as Record<string, unknown>
  if (record.kty !== 'EC' || record.crv !== 'P-256') throw new Error('CodeArts DPoP key must be an EC P-256 JWK')
  for (const field of ['x', 'y', 'd'] as const) {
    if (typeof record[field] !== 'string' || record[field] === '') throw new Error('CodeArts DPoP key is missing ' + field)
  }
  return { kty: 'EC', crv: 'P-256', x: record.x as string, y: record.y as string, d: record.d as string }
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url')
}

/** `htu` must be the exact token endpoint URL; the STS server binds the proof to it. */
export function signCodeartsDpopProof(
  jwk: CodeartsDpopPrivateJwk,
  htu: string,
  options: { now?: number; jti?: string } = {},
): string {
  const privateKey = createPrivateKey({ key: { ...jwk } as unknown as JsonWebKey, format: 'jwk' })
  const header = { alg: 'ES256', typ: 'dpop+jwt', jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } }
  const payload = {
    htm: 'POST', htu,
    iat: Math.floor((options.now ?? Date.now()) / 1000),
    jti: options.jti ?? randomBytes(16).toString('hex'),
  }
  const input = base64url(JSON.stringify(header)) + '.' + base64url(JSON.stringify(payload))
  const signature = createSign('SHA256').update(input).sign({ key: privateKey, dsaEncoding: 'ieee-p1363' })
  let s = Buffer.from(signature.subarray(32, 64))
  let sValue = BigInt('0x' + s.toString('hex'))
  if (sValue > P256_HALF) {
    sValue = P256_ORDER - sValue
    s = Buffer.from(sValue.toString(16).padStart(64, '0'), 'hex')
  }
  return input + '.' + base64url(Buffer.concat([signature.subarray(0, 32), s]))
}

