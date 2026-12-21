import { createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto'
import type { DiaDeviceRecord, DiaDeviceStore } from './token-store.ts'

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

function privateKeyFromSeed(seed: Buffer) {
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' })
}
function publicKeyFromSeed(seed: Buffer): Buffer {
  const spki = createPublicKey(privateKeyFromSeed(seed)).export({ type: 'spki', format: 'der' })
  return spki.subarray(spki.length - 32)
}

export interface DiaDeviceAccess {
  readonly deviceId: string
  readonly telemetryId: string
  signedHeader(nowMs?: number): string
  deviceFields(nowMs?: number): { deviceId: string; deviceSignature: string }
}

export function createDiaDeviceAccess(record: DiaDeviceRecord): DiaDeviceAccess {
  const seed = Buffer.from(record.seed, 'base64url')
  const signedBlob = (nowMs = Date.now()) => {
    const ts = String(Math.floor(Number(nowMs)))
    const tsHex = Buffer.from(ts, 'utf8').toString('hex')
    const sigHex = sign(null, Buffer.from(record.deviceId + '|' + ts, 'utf8'), privateKeyFromSeed(seed)).toString('hex')
    const pubHex = publicKeyFromSeed(seed).toString('hex')
    return Buffer.from(tsHex + '|' + sigHex + '|' + pubHex, 'utf8').toString('base64url')
  }
  return {
    deviceId: record.deviceId,
    telemetryId: record.telemetryId,
    signedHeader(nowMs) { return record.deviceId + ':' + signedBlob(nowMs) },
    deviceFields(nowMs) { return { deviceId: record.deviceId, deviceSignature: signedBlob(nowMs) } },
  }
}

/** Load one stable per-installation identity; a corrupt record is an error, never a reason to rotate. */
export async function ensureDiaDevice(store: DiaDeviceStore): Promise<DiaDeviceAccess> {
  const existing = await store.read()
  if (existing !== null) return createDiaDeviceAccess(existing)
  const fresh: DiaDeviceRecord = {
    seed: randomBytes(32).toString('base64url'),
    deviceId: randomUUID().toUpperCase(),
    telemetryId: randomBytes(32).toString('hex'),
  }
  await store.write(fresh)
  return createDiaDeviceAccess(fresh)
}
