/**
 * DSH's pinned resolver fails behind a fake-ip proxy, so literals must be public
 * while names may resolve to fake-ip; the proxy still resolves the hostname.
 */

import { lookup } from 'node:dns/promises'
import { WebError } from '@deepseek-ai/dsh-web'

/** Resolution failure is not proof of a local destination: the proxy may still serve the name. */
export async function lookupHostAddresses(hostname: string): Promise<readonly string[]> {
  try {
    const answers = await lookup(hostname, { all: true, verbatim: true })
    return answers.map(answer => answer.address)
  } catch {
    return []
  }
}

/** True for IPv4 or IPv6 literals, bracketed or not. */
export function isIpLiteral(hostname: string): boolean {
  const s = unbracket(hostname)
  return parseIpv4(s, 0, s.length) !== -1 || parseIpv6Words(s) !== undefined
}

/** Fake-ip (`198.18.0.0/15`, including canonical IPv4-mapped IPv6) means the proxy claimed the name. */
export function isProxyFakeIpAddress(address: string): boolean {
  const s = unbracket(address)
  const v4 = parseIpv4(s, 0, s.length)
  if (v4 !== -1) return isFakeIpv4Value(v4)
  const words = parseIpv6Words(s)
  if (words === undefined) return false
  const mapped = mappedIpv4Of(words)
  return mapped !== -1 && isFakeIpv4Value(mapped)
}

/** IPv4-mapped IPv6 (dotted or hex, compressed or expanded) is judged by its IPv4 part; other IPv6 must be inside `2000::/3`. */
export function isPublicIpAddress(address: string): boolean {
  const s = unbracket(address)
  const v4 = parseIpv4(s, 0, s.length)
  if (v4 !== -1) return isPublicIpv4Value(v4)
  const words = parseIpv6Words(s)
  if (words === undefined) return false
  const mapped = mappedIpv4Of(words)
  if (mapped !== -1) return isPublicIpv4Value(mapped)
  return isPublicIpv6Words(words)
}

/** True for a literal address that is not public. */
export function isNonPublicIpLiteral(hostname: string): boolean {
  const s = unbracket(hostname)
  const v4 = parseIpv4(s, 0, s.length)
  if (v4 !== -1) return !isPublicIpv4Value(v4)
  const words = parseIpv6Words(s)
  if (words === undefined) return false
  const mapped = mappedIpv4Of(words)
  return mapped !== -1 ? !isPublicIpv4Value(mapped) : !isPublicIpv6Words(words)
}

/** Throw `WEB_BLOCKED_URL` before the request for a non-public literal or private resolved name. */
export function assertPublicFetchTarget(hostname: string, addresses: readonly string[]): void {
  if (isNonPublicIpLiteral(hostname)) {
    throw new WebError(`URL hostname "${hostname}" is not a public IP address`, 'WEB_BLOCKED_URL')
  }
  // IPv6 fake-ip is accepted ONLY beside the IPv4 proof; alone it would be unique-local.
  const claimedByProxy = addresses.some(isProxyFakeIpAddress)
  for (const address of addresses) {
    if (isPublicIpAddress(address) || isProxyFakeIpAddress(address)) continue
    if (claimedByProxy && isUnassignedUniqueLocal(address)) continue
    throw new WebError(`URL hostname "${hostname}" resolves to a non-public IP address`, 'WEB_BLOCKED_URL')
  }
}

/** `fc00::/8` is the unassigned unique-local half where proxies put IPv6 fake-ip. */
function isUnassignedUniqueLocal(address: string): boolean {
  const words = parseIpv6Words(unbracket(address))
  return words !== undefined && (words[0]! >> 8) === 0xfc
}

/** `198.18.0.0/15` proxy fake-ip range. */
function isFakeIpv4Value(value: number): boolean {
  return (value >>> 17) === ((198 << 7) | 9)
}

/**
 * Exact O(1) complement of the 15 non-public IPv4 CIDRs:
 * 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24,
 * 192.88.99/24, 192.168/16, 198.18/15, 198.51.100/24, 203.0.113/24, 224/4, 240/4.
 */
function isPublicIpv4Value(value: number): boolean {
  const b0 = value >>> 24
  if (b0 === 0 || b0 === 10 || b0 === 127 || b0 >= 224) return false
  const b1 = (value >>> 16) & 0xff
  if (b0 === 100) return (b1 & 0xc0) !== 64
  if (b0 === 169) return b1 !== 254
  if (b0 === 172) return (b1 & 0xf0) !== 16
  const b2 = (value >>> 8) & 0xff
  if (b0 === 192) {
    if (b1 === 168) return false
    if (b1 === 0 && (b2 === 0 || b2 === 2)) return false
    if (b1 === 88 && b2 === 99) return false
    return true
  }
  if (b0 === 198) {
    if ((b1 & 0xfe) === 18) return false
    if (b1 === 51 && b2 === 100) return false
    return true
  }
  if (b0 === 203) return !(b1 === 0 && b2 === 113)
  return true
}

/** Strict zero-allocation dotted-quad parser rejecting leading zeros (no octal ambiguity). */
function parseIpv4(s: string, start: number, end: number): number {
  const len = end - start
  if (len < 7 || len > 15) return -1
  let value = 0
  let octets = 0
  let i = start
  while (i < end) {
    if (octets === 4) return -1
    const c0 = s.charCodeAt(i)
    if (c0 < 48 || c0 > 57) return -1
    let octet = c0 - 48
    let digits = 1
    i += 1
    while (i < end) {
      const c = s.charCodeAt(i)
      if (c === 46) break
      if (c < 48 || c > 57 || digits === 3) return -1
      // Leading zeros are ambiguous between octal and decimal; reject like net.isIP.
      if (digits === 1 && octet === 0) return -1
      octet = octet * 10 + (c - 48)
      digits += 1
      i += 1
    }
    if (octet > 255) return -1
    value = ((value << 8) | octet) >>> 0
    octets += 1
    if (i < end) {
      i += 1
      if (i === end) return -1
    }
  }
  return octets === 4 ? value : -1
}

/** Extract IPv4 from canonical `::ffff:0:0/96` regardless of compression or hex/dotted form. */
function mappedIpv4Of(words: Uint16Array): number {
  if (
    words[0] === 0 && words[1] === 0 && words[2] === 0
    && words[3] === 0 && words[4] === 0 && words[5] === 0xffff
  ) {
    return ((words[6]! << 16) | words[7]!) >>> 0
  }
  return -1
}

function isPublicIpv6Words(words: Uint16Array): boolean {
  const first = words[0]!
  const second = words[1]!
  if ((first & 0xe000) !== 0x2000) return false
  if (first === 0x2001) {
    if (second === 0x0db8 || second === 0x0000 || second === 0x0002) return false
    if ((second & 0xfff0) === 0x0010 || (second & 0xfff0) === 0x0020) return false
  }
  if (first === 0x2002) return false
  if (first === 0x3fff && second <= 0x0fff) return false
  return true
}

const IPV6_SCRATCH = new Uint16Array(8)

/**
 * Strict RFC 4291 parser returning a shared scratch buffer (callers consume synchronously).
 * Embedded IPv4 is accepted only as the trailing 32 bits.
 */
function parseIpv6Words(address: string): Uint16Array | undefined {
  let end = address.length
  const zone = address.indexOf('%')
  if (zone !== -1) {
    if (zone === end - 1) return undefined
    end = zone
  }
  if (end < 2 || address.indexOf(':') === -1) return undefined

  let headCount = 0
  let tailStart = -1
  let tailCount = 0
  let i = 0
  let compressAt = -1

  if (address.charCodeAt(0) === 58) {
    if (address.charCodeAt(1) !== 58) return undefined
    compressAt = 0
    i = 2
    if (i === end) {
      IPV6_SCRATCH.fill(0)
      return IPV6_SCRATCH
    }
  }

  let sawIpv4 = false
  const temp = IPV6_SCRATCH
  let writeIdx = 0
  while (i < end) {
    if (sawIpv4 || writeIdx >= 8) return undefined
    const colon = address.indexOf(':', i)
    const segEnd = colon === -1 || colon >= end ? end : colon
    if (segEnd === i) return undefined

    let hasDot = false
    for (let k = i; k < segEnd; k++) {
      if (address.charCodeAt(k) === 46) { hasDot = true; break }
    }
    if (hasDot) {
      // Embedded IPv4 may appear only at the end of the address.
      if (segEnd !== end || writeIdx > 6) return undefined
      const v4 = parseIpv4(address, i, segEnd)
      if (v4 === -1) return undefined
      temp[writeIdx++] = v4 >>> 16
      temp[writeIdx++] = v4 & 0xffff
      sawIpv4 = true
      i = end
      break
    }

    const segLen = segEnd - i
    if (segLen > 4) return undefined
    let word = 0
    for (let k = i; k < segEnd; k++) {
      const c = address.charCodeAt(k)
      const nib = c >= 48 && c <= 57 ? c - 48
        : c >= 65 && c <= 70 ? c - 55
        : c >= 97 && c <= 102 ? c - 87
        : -1
      if (nib === -1) return undefined
      word = (word << 4) | nib
    }
    temp[writeIdx++] = word
    if (segEnd === end) {
      i = end
      break
    }
    i = segEnd + 1
    if (i === end) return undefined
    if (address.charCodeAt(i) === 58) {
      if (compressAt !== -1) return undefined
      compressAt = writeIdx
      i += 1
      if (i === end) break
    }
  }

  if (compressAt === -1) {
    return writeIdx === 8 ? temp : undefined
  }
  headCount = compressAt
  tailStart = compressAt
  tailCount = writeIdx - compressAt
  const gap = 8 - headCount - tailCount
  // '::' stands for at least one 16-bit zero word.
  if (gap < 1) return undefined
  for (let k = tailCount - 1; k >= 0; k--) {
    temp[headCount + gap + k] = temp[tailStart + k]!
  }
  for (let k = 0; k < gap; k++) {
    temp[headCount + k] = 0
  }
  return temp
}

// WHATWG URL keeps brackets around IPv6; IP parsers do not.
function unbracket(hostname: string): string {
  return hostname.length >= 2
    && hostname.charCodeAt(0) === 91
    && hostname.charCodeAt(hostname.length - 1) === 93
    ? hostname.slice(1, -1)
    : hostname
}
