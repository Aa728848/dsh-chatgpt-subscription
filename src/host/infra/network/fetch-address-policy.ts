/**
 * DSH's pinned resolver fails behind a fake-ip proxy, so literals must be public
 * while names may resolve to fake-ip; the proxy still resolves the hostname.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { WebError } from '@deepseek-ai/dsh-web'

/** IPv4 ranges a fetch may not target: private, loopback, link-local, CGNAT, documentation, benchmarking, multicast and reserved. */
const NON_PUBLIC_IPV4: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
]

/** The fake-ip range mainstream proxy tools hand out for names they own. */
const FAKE_IP_RANGE = '198.18.0.0/15'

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
  return isIP(unbracket(hostname)) !== 0
}

/** Fake-ip means the proxy claimed the name, not that the destination is private. */
export function isProxyFakeIpAddress(address: string): boolean {
  const value = ipv4Value(unbracket(address).replace(/^::ffff:/i, ''))
  return value !== undefined && inRange(value, FAKE_IP_RANGE)
}

/** IPv4-mapped IPv6 is judged by its IPv4 part; other IPv6 must be inside `2000::/3`. */
export function isPublicIpAddress(address: string): boolean {
  const unbracketed = unbracket(address)
  const family = isIP(unbracketed)
  if (family === 4) return isPublicIpv4(unbracketed)
  if (family !== 6) return false
  const mapped = unbracketed.replace(/^::ffff:/i, '')
  if (isIP(mapped) === 4) return isPublicIpv4(mapped)
  return isPublicIpv6(unbracketed)
}

/** True for a literal address that is not public. */
export function isNonPublicIpLiteral(hostname: string): boolean {
  const unbracketed = unbracket(hostname)
  return isIP(unbracketed) !== 0 && !isPublicIpAddress(unbracketed)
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
  const words = ipv6Words(unbracket(address))
  return words !== undefined && ((words[0] ?? 0) >> 8) === 0xfc
}

function isPublicIpv4(address: string): boolean {
  const value = ipv4Value(address)
  if (value === undefined) return false
  return !NON_PUBLIC_IPV4.some(cidr => inRange(value, cidr))
}

function inRange(value: number, cidr: string): boolean {
  const slash = cidr.indexOf('/')
  const network = ipv4Value(cidr.slice(0, slash))
  const prefix = Number(cidr.slice(slash + 1))
  if (network === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return ((value & mask) >>> 0) === ((network & mask) >>> 0)
}

function ipv4Value(address: string): number | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet > 255) return undefined
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

function isPublicIpv6(address: string): boolean {
  const words = ipv6Words(address)
  if (words === undefined) return false

  const [first = 0, second = 0] = words

  if (((first >> 8) & 0xe0) !== 0x20) return false
  if (first === 0x2001) {
    if (second === 0x0db8) return false
    if (second === 0x0000) return false
    if (second === 0x0002) return false
    if ((second & 0xfff0) === 0x0010) return false
    if ((second & 0xfff0) === 0x0020) return false
  }
  if (first === 0x2002) return false
  if (first === 0x3fff && second <= 0x0fff) return false
  return true
}

function ipv6Words(address: string): number[] | undefined {
  const zone = address.indexOf('%')
  const text = zone === -1 ? address : address.slice(0, zone)
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const head = parseIpv6Half(halves[0] ?? '')
  if (head === undefined) return undefined
  if (halves.length === 1) return head.length === 8 ? head : undefined
  const tail = parseIpv6Half(halves[1] ?? '')
  if (tail === undefined) return undefined
  const gap = 8 - head.length - tail.length
  // '::' stands for at least one word, so a full head and tail cannot surround it.
  if (gap < 1) return undefined
  return [...head, ...new Array<number>(gap).fill(0), ...tail]
}

function parseIpv6Half(segment: string): number[] | undefined {
  if (segment === '') return []
  const words: number[] = []
  for (const piece of segment.split(':')) {
    if (piece.includes('.')) {
      const value = ipv4Value(piece)
      if (value === undefined) return undefined
      words.push(value >>> 16, value & 0xffff)
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return undefined
    words.push(parseInt(piece, 16))
  }
  return words
}

// WHATWG URL keeps brackets around IPv6; IP parsers do not.
function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}
