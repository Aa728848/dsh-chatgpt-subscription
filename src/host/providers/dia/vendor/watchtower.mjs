/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/watchtower.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * Watchtower：Dia 的请求体 / 响应事件加解密。
 *
 * 线上形状：
 *   请求  wire = nonce(12) || ChaCha20-Poly1305(plaintext, key, nonce, AAD_req)
 *   响应  data: 的值 = base64( nonce(12) || ChaCha20-Poly1305(json, key, nonce, AAD_resp) )
 *   key   = SHA256(P-256 ECDH shared secret)
 *
 * 两个 AAD 都是确定长度的拼接，长度前缀一律 big-endian uint64。
 * 这套参数来自对 Dia.dll 的静态逆向（LLM.WatchtowerEncryption）与真机抓包解密，
 * 不是猜的：改一个字节都会 InvalidTag。
 */
import crypto from "node:crypto"
import {
  WATCHTOWER_LABEL,
  NONCE_LEN,
  CONTEXT_LEN,
  TAG_LEN,
} from "./constants.mjs"

const LABEL = Buffer.from(WATCHTOWER_LABEL, "utf8")
const METHOD = "POST"

export class WatchtowerError extends Error {
  constructor(message, code = "watchtower_error") {
    super(message)
    this.name = "WatchtowerError"
    this.code = code
  }
}

const ZERO16 = Buffer.alloc(16)

function u64(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(BigInt(n))
  return b
}

function lenPrefixed(buf) {
  return Buffer.concat([u64(buf.length), buf])
}

/** 请求体的 AAD：label ‖ 00 00 ‖ context ‖ "POST" ‖ path ‖ 16×00 ‖ "body" */
export function buildRequestBodyAad(context, path) {
  requireContext(context)
  return Buffer.concat([
    LABEL,
    Buffer.from([0x00, 0x00]),
    context,
    lenPrefixed(Buffer.from(METHOD, "utf8")),
    lenPrefixed(Buffer.from(path, "utf8")),
    ZERO16,
    lenPrefixed(Buffer.from("body", "utf8")),
  ])
}

/** 响应事件的 AAD：label ‖ 00 01 ‖ context ‖ method ‖ path ‖ seq ‖ status ‖ "sse:"+event */
export function buildResponseEventAad(context, { path, seq, status = "200", event }) {
  requireContext(context)
  // 事件名统一成线上的形状：调用方给 "message_start" 或 "sse:message_start" 都一样
  const wireEvent = String(event || "").startsWith("sse:") ? String(event) : `sse:${event}`
  return Buffer.concat([
    LABEL,
    Buffer.from([0x00, 0x01]),
    context,
    lenPrefixed(Buffer.from(METHOD, "utf8")),
    lenPrefixed(Buffer.from(path, "utf8")),
    u64(seq),
    lenPrefixed(Buffer.from(String(status), "utf8")),
    lenPrefixed(Buffer.from(wireEvent, "utf8")),
  ])
}

function requireContext(context) {
  if (!Buffer.isBuffer(context) || context.length !== CONTEXT_LEN) {
    throw new WatchtowerError(`encryption context must be ${CONTEXT_LEN} bytes`, "watchtower_context")
  }
}

export function newContext(seed) {
  if (seed === undefined) return crypto.randomBytes(CONTEXT_LEN)
  requireContext(Buffer.from(seed))
  return Buffer.from(seed)
}

/** 头里的形状：v1:<base64url 无填充> */
export function contextHeader(context) {
  requireContext(context)
  return "v1:" + context.toString("base64url")
}

export function parseContextHeader(header) {
  const text = String(header || "")
  if (!text.startsWith("v1:")) {
    throw new WatchtowerError("unsupported encryption context version", "watchtower_context_version")
  }
  const raw = Buffer.from(text.slice(3), "base64url")
  requireContext(raw)
  return raw
}

// ── ChaCha20-Poly1305：优先原生 OpenSSL，Bun 上退回纯 JS（RFC 8439） ──

const HAS_NATIVE = (() => {
  try {
    crypto.createCipheriv("chacha20-poly1305", Buffer.alloc(32), Buffer.alloc(NONCE_LEN), {
      authTagLength: TAG_LEN,
    })
    return true
  } catch {
    return false
  }
})()

const P1305 = (1n << 130n) - 5n
const CLAMP1305 = 0x0ffffffc0ffffffc0ffffffc0fffffffn

const rotl32 = (v, n) => ((v << n) | (v >>> (32 - n))) >>> 0

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0
  s[d] = rotl32(s[d] ^ s[a], 16)
  s[c] = (s[c] + s[d]) >>> 0
  s[b] = rotl32(s[b] ^ s[c], 12)
  s[a] = (s[a] + s[b]) >>> 0
  s[d] = rotl32(s[d] ^ s[a], 8)
  s[c] = (s[c] + s[d]) >>> 0
  s[b] = rotl32(s[b] ^ s[c], 7)
}

function chachaBlock(key, counter, nonce) {
  const st = new Uint32Array(16)
  st[0] = 0x61707865
  st[1] = 0x3320646e
  st[2] = 0x79622d32
  st[3] = 0x6b206574
  for (let i = 0; i < 8; i++) st[4 + i] = key.readUInt32LE(i * 4)
  st[12] = counter >>> 0
  for (let i = 0; i < 3; i++) st[13 + i] = nonce.readUInt32LE(i * 4)

  const w = new Uint32Array(st)
  for (let i = 0; i < 10; i++) {
    quarterRound(w, 0, 4, 8, 12)
    quarterRound(w, 1, 5, 9, 13)
    quarterRound(w, 2, 6, 10, 14)
    quarterRound(w, 3, 7, 11, 15)
    quarterRound(w, 0, 5, 10, 15)
    quarterRound(w, 1, 6, 11, 12)
    quarterRound(w, 2, 7, 8, 13)
    quarterRound(w, 3, 4, 9, 14)
  }

  const out = Buffer.allocUnsafe(64)
  for (let i = 0; i < 16; i++) out.writeUInt32LE((w[i] + st[i]) >>> 0, i * 4)
  return out
}

function chachaXor(key, counter, nonce, input) {
  const out = Buffer.allocUnsafe(input.length)
  let ctr = counter >>> 0
  for (let off = 0; off < input.length; off += 64) {
    const ks = chachaBlock(key, ctr, nonce)
    ctr = (ctr + 1) >>> 0
    const end = Math.min(64, input.length - off)
    for (let i = 0; i < end; i++) out[off + i] = input[off + i] ^ ks[i]
  }
  return out
}

function leBigInt(buf, start, len) {
  let n = 0n
  for (let i = len - 1; i >= 0; i--) n = (n << 8n) | BigInt(buf[start + i])
  return n
}

function poly1305(oneTimeKey, msg) {
  const r = leBigInt(oneTimeKey, 0, 16) & CLAMP1305
  const s = leBigInt(oneTimeKey, 16, 16)
  let acc = 0n
  for (let off = 0; off < msg.length; off += 16) {
    const chunk = Math.min(16, msg.length - off)
    const n = leBigInt(msg, off, chunk) | (1n << BigInt(chunk * 8))
    acc = ((acc + n) * r) % P1305
  }
  acc = (acc + s) & ((1n << 128n) - 1n)
  const tag = Buffer.allocUnsafe(16)
  for (let i = 0; i < 16; i++) tag[i] = Number((acc >> BigInt(i * 8)) & 0xffn)
  return tag
}

function polyData(aad, ct) {
  const aadPad = (16 - (aad.length % 16)) % 16
  const ctPad = (16 - (ct.length % 16)) % 16
  const lens = Buffer.alloc(16)
  lens.writeBigUInt64LE(BigInt(aad.length), 0)
  lens.writeBigUInt64LE(BigInt(ct.length), 8)
  return Buffer.concat([aad, Buffer.alloc(aadPad), ct, Buffer.alloc(ctPad), lens])
}

function pureSeal(key, nonce, plaintext, aad) {
  const otkBlock = chachaBlock(key, 0, nonce)
  const oneTimeKey = otkBlock.subarray(0, 32)
  const ct = chachaXor(key, 1, nonce, plaintext)
  const tag = poly1305(oneTimeKey, polyData(aad, ct))
  return Buffer.concat([ct, tag])
}

function pureOpen(key, nonce, sealed, aad) {
  if (sealed.length < TAG_LEN) throw new WatchtowerError("ciphertext too short", "watchtower_short")
  const ct = sealed.subarray(0, sealed.length - TAG_LEN)
  const tag = sealed.subarray(sealed.length - TAG_LEN)
  const otkBlock = chachaBlock(key, 0, nonce)
  const expected = poly1305(otkBlock.subarray(0, 32), polyData(aad, ct))
  // 常量时间比较
  let diff = 0
  for (let i = 0; i < TAG_LEN; i++) diff |= expected[i] ^ tag[i]
  if (diff !== 0) {
    throw new WatchtowerError("watchtower tag mismatch", "watchtower_tag")
  }
  return chachaXor(key, 1, nonce, ct)
}

export function aeadSeal(key, nonce, plaintext, aad) {
  if (!HAS_NATIVE) return pureSeal(key, nonce, plaintext, aad)
  const c = crypto.createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_LEN })
  c.setAAD(aad, { plaintextLength: plaintext.length })
  const body = Buffer.concat([c.update(plaintext), c.final()])
  return Buffer.concat([body, c.getAuthTag()])
}

export function aeadOpen(key, nonce, sealed, aad) {
  if (sealed.length < TAG_LEN) throw new WatchtowerError("ciphertext too short", "watchtower_short")
  if (!HAS_NATIVE) return pureOpen(key, nonce, sealed, aad)
  const ct = sealed.subarray(0, sealed.length - TAG_LEN)
  const tag = sealed.subarray(sealed.length - TAG_LEN)
  const d = crypto.createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_LEN })
  d.setAAD(aad, { plaintextLength: ct.length })
  d.setAuthTag(tag)
  try {
    return Buffer.concat([d.update(ct), d.final()])
  } catch (err) {
    throw new WatchtowerError("watchtower tag mismatch", "watchtower_tag")
  }
}

/** 封一个请求体：返回完整 wire（含 12 字节 nonce 前缀）。 */
export function sealBody(plaintext, sessionKey, context, path) {
  const aad = buildRequestBodyAad(context, path)
  const nonce = crypto.randomBytes(NONCE_LEN)
  const sealed = aeadSeal(sessionKey, nonce, Buffer.from(plaintext), aad)
  return Buffer.concat([nonce, sealed])
}

/** 开一条 SSE 事件的 data 值。 */
export function openEvent(dataText, sessionKey, context, { path, seq, status = "200", event }) {
  const raw = Buffer.from(String(dataText).trim(), "base64")
  if (raw.length < NONCE_LEN + TAG_LEN) {
    throw new WatchtowerError("sse ciphertext too short", "watchtower_short")
  }
  const nonce = raw.subarray(0, NONCE_LEN)
  const sealed = raw.subarray(NONCE_LEN)
  const aad = buildResponseEventAad(context, { path, seq, status, event })
  return aeadOpen(sessionKey, nonce, sealed, aad)
}

/**
 * 非 200 的加密错误体。
 *
 * 上游在错误时也会加密，但用的不是 SSE 分帧，而是一整块密文，AAD 里的事件名是 `"body"`。
 * seq 上游没有明说：两份反推实现都是按 [1, 0] 依次试 —— 试错成本很低（tag 不对立刻返回 null）。
 */
export function openErrorBody(wireText, sessionKey, context, { path = "/claude/messages", status = "400" } = {}) {
  let raw
  try {
    raw = Buffer.from(String(wireText).trim(), "base64")
  } catch {
    return null
  }
  if (raw.length < NONCE_LEN + TAG_LEN) return null
  const nonce = raw.subarray(0, NONCE_LEN)
  const sealed = raw.subarray(NONCE_LEN)
  for (const seq of [1, 0]) {
    try {
      const aad = buildResponseEventAad(context, { path, seq, status: String(status), event: "body" })
      return aeadOpen(sessionKey, nonce, sealed, aad)
    } catch {
      // 换下一个 seq 再试
    }
  }
  return null
}

/** ECDH：客户端 P-256 私钥 → 公钥（未压缩 65 字节）。 */
export function generateClientKeyPair() {
  const ecdh = crypto.createECDH("prime256v1")
  ecdh.generateKeys()
  return {
    publicKey: ecdh.getPublicKey(), // SEC1 uncompressed
    finish(serverPublicRaw) {
      let pub = Buffer.from(serverPublicRaw)
      if (pub.length === 64) pub = Buffer.concat([Buffer.from([0x04]), pub])
      const shared = ecdh.computeSecret(pub)
      return crypto.createHash("sha256").update(shared).digest()
    },
  }
}

/** 仅供测试：强制走纯 JS 实现，验证与原生一致。 */
export const _pureAead = { seal: pureSeal, open: pureOpen }
