/** Offline image-upload protocol, security, and failure-boundary tests. */
import { createHash, createHmac } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const undiciHarness = vi.hoisted(() => ({
  agentOptions: [] as unknown[],
  closedAgents: 0,
  fetchImpl: null as null | ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>),
}))

vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  class FakeAgent {
    readonly options: unknown
    constructor(options: unknown) {
      this.options = options
      undiciHarness.agentOptions.push(options)
    }
    async close(): Promise<void> { undiciHarness.closedAgents += 1 }
  }
  return {
    ...actual,
    Agent: FakeAgent,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      if (undiciHarness.fetchImpl === null) throw new Error('unexpected default dynamic transport request')
      return await undiciHarness.fetchImpl(input, init)
    },
  }
})

vi.mock('../../../src/host/infra/network/fetch-address-policy.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/host/infra/network/fetch-address-policy.ts')>()
  return { ...actual, lookupHostAddresses: vi.fn(async () => ['93.184.216.34']) }
})

import { lookupHostAddresses } from '../../../src/host/infra/network/fetch-address-policy.ts'
import { LlmError } from '../../../src/host/common/llm-compat.ts'
import { DoubaoWorkClient } from '../../../src/host/providers/doubao-work/client.ts'
import {
  createPinnedUploadLookup,
  hasDoubaoWorkImageExplicitZeroRetryAfter,
  type DoubaoWorkImageInput,
  type DoubaoWorkImageMediaType,
} from '../../../src/host/providers/doubao-work/image-upload.ts'
import type { DoubaoWorkCredentials } from '../../../src/host/providers/doubao-work/token-store.ts'

const CLOCK = Date.UTC(2026, 0, 2, 3, 4, 5)
const AWS_TIME = '20260102T030405Z'
const SESSION = 'synthetic-session-image-upload'
const CSRF = 'synthetic-csrf-image-upload'
const FINGERPRINT = 'synthetic-fingerprint-image-upload'
const ACCESS_KEY = 'synthetic-access-key-image'
const SECRET_KEY = 'synthetic-secret-key-image'
const SESSION_TOKEN = 'synthetic-sts-token-image'
const TOS_AUTH = 'synthetic-tos-one-shot-auth'
const IMAGEX_SESSION = 'synthetic-imagex-session-key'
const STORE_URI = 'bucket/path/created-image'
const SECRETS = [SESSION, CSRF, FINGERPRINT, ACCESS_KEY, SECRET_KEY, SESSION_TOKEN, TOS_AUTH, IMAGEX_SESSION]
const CREDS: DoubaoWorkCredentials = {
  id: 'account-image', alias: 'Synthetic Image Account',
  cookie: `sessionid=${SESSION}; passport_csrf_token=${CSRF}; s_v_web_id=${FINGERPRINT}; theme=light`,
  deviceId: 'device-image', webId: 'web-image', uid: null, nickname: null,
  createdAt: 1, updatedAt: 2,
}

interface CapturedCall {
  readonly url: URL
  readonly input: string
  readonly init: RequestInit
}

type Stage = (call: CapturedCall) => Response | Promise<Response>

interface FixtureOverrides {
  prepare?: Stage
  apply?: Stage
  tos?: Stage
  commit?: Stage
}

function jsonResponse(value: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return new Response(JSON.stringify(value), { ...init, headers })
}

function preparePayload(uploadHost = 'imagex.example.test'): Record<string, unknown> {
  return {
    code: 0,
    data: {
      upload_host: uploadHost,
      service_id: 'svc-images',
      region: 'cn-north-1',
      upload_auth_token: {
        access_key: ACCESS_KEY, secret_key: SECRET_KEY, session_token: SESSION_TOKEN,
      },
    },
  }
}

function applyPayload(uploadHost = 'tos.example.test'): Record<string, unknown> {
  return {
    Result: {
      UploadAddress: {
        UploadHosts: [uploadHost],
        StoreInfos: [{ StoreUri: STORE_URI, Auth: TOS_AUTH }],
        SessionKey: IMAGEX_SESSION,
      },
    },
  }
}

function commitPayload(): Record<string, unknown> {
  return { Result: { Results: [{ UriStatus: 2000, Uri: STORE_URI }] } }
}

function makeFixture(overrides: FixtureOverrides = {}) {
  const calls: CapturedCall[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (typeof input !== 'string') throw new Error('synthetic transport must receive a URL string')
    const url = new URL(input)
    const call = { url, input, init }
    calls.push(call)
    if (url.origin === 'https://www.doubao.com' && url.pathname === '/alice/resource/prepare_upload') {
      return overrides.prepare ? overrides.prepare(call) : jsonResponse(preparePayload())
    }
    const action = url.searchParams.get('Action')
    if (url.origin === 'https://imagex.example.test' && action === 'ApplyImageUpload') {
      return overrides.apply ? overrides.apply(call) : jsonResponse(applyPayload())
    }
    if (url.origin === 'https://tos.example.test' && url.pathname.startsWith('/upload/v1/')) {
      return overrides.tos ? overrides.tos(call) : jsonResponse({ code: 2000 })
    }
    if (url.origin === 'https://imagex.example.test' && action === 'CommitImageUpload') {
      return overrides.commit ? overrides.commit(call) : jsonResponse(commitPayload())
    }
    throw new Error(`unexpected synthetic request: ${url.href}`)
  })
  return { calls, fetchFn: fetchMock as unknown as typeof fetch }
}

function makeClient(
  fetchFn: typeof fetch,
  dynamicFetchFn: typeof fetch | null = fetchFn,
): DoubaoWorkClient {
  return new DoubaoWorkClient({
    fetchFn,
    ...(dynamicFetchFn === null ? {} : { dynamicFetchFn }),
    now: () => CLOCK,
    randomUUID: () => 'fixed-upload-id',
    queryOverrides: { runtime_version: 'captured-runtime' },
    userAgent: 'Synthetic Image Agent/1.0',
  })
}

function headersOf(call: CapturedCall): Record<string, string> {
  return call.init.headers as Record<string, string>
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest()
}

function encodeRfc3986(value: string): string {
  return [...Buffer.from(value, 'utf8')].map(byte => {
    const unreserved = (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90)
      || (byte >= 97 && byte <= 122) || byte === 45 || byte === 46 || byte === 95 || byte === 126
    return unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }).join('')
}

function expectedAuthorization(method: string, host: string, canonicalQuery: string, body: string): string {
  const canonicalHeaders = `host:${host}\nx-amz-date:${AWS_TIME}\nx-amz-security-token:${SESSION_TOKEN}\n`
  const signedHeaders = 'host;x-amz-date;x-amz-security-token'
  const canonicalRequest = `${method}\n/\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${sha256(body)}`
  const scope = '20260102/cn-north-1/imagex/aws4_request'
  const text = `AWS4-HMAC-SHA256\n${AWS_TIME}\n${scope}\n${sha256(canonicalRequest)}`
  const key = hmac(hmac(hmac(hmac(`AWS4${SECRET_KEY}`, '20260102'), 'cn-north-1'), 'imagex'), 'aws4_request')
  const signature = createHmac('sha256', key).update(text).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

function png(width: number, height: number, size = 33): Buffer {
  const bytes = Buffer.alloc(size)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes[24] = 8
  bytes[25] = 2
  return bytes
}

function jpeg(width: number, height: number): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >>> 8) & 0xff, height & 0xff, (width >>> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
  ])
}

function webpVp8x(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(30)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(22, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8X', 12, 'ascii')
  bytes.writeUInt32LE(10, 16)
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff; bytes[25] = (w >>> 8) & 0xff; bytes[26] = (w >>> 16) & 0xff
  bytes[27] = h & 0xff; bytes[28] = (h >>> 8) & 0xff; bytes[29] = (h >>> 16) & 0xff
  return bytes
}

function webpVp8l(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(25)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(17, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8L', 12, 'ascii')
  bytes.writeUInt32LE(5, 16)
  bytes[20] = 0x2f
  bytes.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21)
  return bytes
}

function webpVp8(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(30)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(22, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8 ', 12, 'ascii')
  bytes.writeUInt32LE(10, 16)
  bytes[23] = 0x9d; bytes[24] = 0x01; bytes[25] = 0x2a
  bytes.writeUInt16LE(width & 0x3fff, 26)
  bytes.writeUInt16LE(height & 0x3fff, 28)
  return bytes
}

function imageInput(
  bytes: Buffer,
  mediaType: DoubaoWorkImageMediaType = 'image/png',
  name = 'photo.png',
): DoubaoWorkImageInput {
  return { mediaType, base64: bytes.toString('base64'), name }
}

async function rejected(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise
  } catch (error) {
    return error as { code?: string; message: string }
  }
  throw new Error('synthetic upload unexpectedly succeeded')
}

function expectNoSecrets(message: string): void {
  for (const secret of SECRETS) expect(message).not.toContain(secret)
  expect(message).not.toMatch(/Signature=|Cookie:|x-amz-security-token/i)
}

function callPinnedLookup(
  lookup: ReturnType<typeof createPinnedUploadLookup>,
  all: boolean,
): Promise<{ address: string | readonly { address: string; family: number }[]; family?: number }> {
  return new Promise((resolve, reject) => {
    lookup('rebind.example.test', { all }, (error, address, family) => {
      if (error !== null) reject(error)
      else resolve({ address, family })
    })
  })
}

beforeEach(() => {
  vi.mocked(lookupHostAddresses).mockReset()
  vi.mocked(lookupHostAddresses).mockResolvedValue(['93.184.216.34'])
  undiciHarness.agentOptions.length = 0
  undiciHarness.closedAgents = 0
  undiciHarness.fetchImpl = null
})

describe('Doubao Work image upload protocol', () => {
  it('runs prepare, signed Apply, CRC32 TOS upload, and signed Commit with account-scoped preparation only', async () => {
    const bytes = png(640, 480)
    const fixture = makeFixture()
    const client = makeClient(fixture.fetchFn)
    const attachment = await client.uploadImage(CREDS, imageInput(bytes, 'image/png', 'camera.png'))
    expect(attachment).toEqual({
      type: 1,
      identifier: 'image_fixed-upload-id',
      image: {
        name: 'camera.png',
        uri: STORE_URI,
        image_ori: { url: '', width: 640, height: 480, format: '', url_formats: {} },
      },
      parse_state: 0,
      review_state: 1,
      upload_status: 1,
      progress: 100,
      src: '',
    })
    expect(fixture.calls).toHaveLength(4)
    const [prepare, apply, tos, commit] = fixture.calls
    expect(prepare!.url.origin).toBe('https://www.doubao.com')
    expect(prepare!.url.pathname).toBe('/alice/resource/prepare_upload')
    expect(prepare!.url.searchParams.get('device_id')).toBe('device-image')
    expect(prepare!.url.searchParams.get('web_id')).toBe('web-image')
    expect(prepare!.url.searchParams.get('runtime_version')).toBe('captured-runtime')
    expect(prepare!.url.searchParams.get('web_tab_id')).toBe('fixed-upload-id')
    expect(prepare!.init.method).toBe('POST')
    expect(prepare!.init.redirect).toBe('error')
    expect(JSON.parse(String(prepare!.init.body))).toEqual({ tenant_id: '5', scene_id: '4', resource_type: 2 })
    expect(headersOf(prepare!)).toMatchObject({
      Cookie: CREDS.cookie, 'User-Agent': 'Synthetic Image Agent/1.0',
    })

    const applyQuery = `Action=ApplyImageUpload&FileExtension=.png&FileSize=${bytes.length}&ServiceId=svc-images&Version=2018-08-01`
    expect(apply!.url.origin).toBe('https://imagex.example.test')
    expect(apply!.url.pathname).toBe('/')
    expect(apply!.url.search.slice(1)).toBe(applyQuery)
    expect(apply!.init.method).toBe('GET')
    expect(apply!.init.redirect).toBe('error')
    expect(apply!.init.body).toBeUndefined()
    expect(headersOf(apply!)).toEqual({
      'x-amz-date': AWS_TIME,
      'x-amz-security-token': SESSION_TOKEN,
      Authorization: expectedAuthorization('GET', 'imagex.example.test', applyQuery, ''),
    })

    expect(tos!.url.href).toBe(`https://tos.example.test/upload/v1/${STORE_URI}`)
    expect(tos!.init.method).toBe('POST')
    expect(tos!.init.redirect).toBe('error')
    expect(Buffer.from(tos!.init.body as Uint8Array)).toEqual(bytes)
    const expectedCrc = (crc32(bytes) >>> 0).toString(16).padStart(8, '0')
    expect(headersOf(tos!)).toEqual({
      Authorization: TOS_AUTH, 'Content-CRC32': expectedCrc, 'Content-Type': 'application/octet-stream',
    })

    const commitQuery = 'Action=CommitImageUpload&ServiceId=svc-images&Version=2018-08-01'
    const commitBody = JSON.stringify({ SessionKey: IMAGEX_SESSION })
    expect(commit!.url.origin).toBe('https://imagex.example.test')
    expect(commit!.url.search.slice(1)).toBe(commitQuery)
    expect(commit!.init.method).toBe('POST')
    expect(commit!.init.redirect).toBe('error')
    expect(commit!.init.body).toBe(commitBody)
    expect(headersOf(commit!)).toEqual({
      'Content-Type': 'application/json',
      'x-amz-date': AWS_TIME,
      'x-amz-security-token': SESSION_TOKEN,
      Authorization: expectedAuthorization('POST', 'imagex.example.test', commitQuery, commitBody),
    })
    for (const call of fixture.calls) {
      const names = Object.keys(headersOf(call)).map(name => name.toLowerCase())
      expect(call.init.redirect).toBe('error')
      expect(names).not.toContain('accept-encoding')
      expect(names).not.toContain('content-encoding')
    }
    for (const call of fixture.calls.slice(1)) {
      expect(Object.keys(headersOf(call)).map(name => name.toLowerCase())).not.toContain('cookie')
    }
  })

  it.each([
    ['PNG', png(640, 480), 'image/png', 640, 480],
    ['JPEG', jpeg(321, 123), 'image/jpeg', 321, 123],
    ['WebP VP8X', webpVp8x(16384, 1), 'image/webp', 16384, 1],
    ['WebP VP8L', webpVp8l(1, 16384), 'image/webp', 1, 16384],
    ['WebP VP8', webpVp8(1024, 768), 'image/webp', 1024, 768],
  ] as const)('parses %s dimensions and carries the matching attachment metadata', async (_label, bytes, mediaType, width, height) => {
    const fixture = makeFixture()
    const client = makeClient(fixture.fetchFn)
    const attachment = await client.uploadImage(CREDS, imageInput(bytes, mediaType, 'boundary.image'))
    expect(attachment.image.name).toBe('boundary.image')
    expect(attachment.image.image_ori).toMatchObject({ width, height, url: '', format: '' })
    expect(attachment.image.uri).toBe(STORE_URI)
    const tos = fixture.calls[2]!
    expect(headersOf(tos)['Content-CRC32']).toBe((crc32(bytes) >>> 0).toString(16).padStart(8, '0'))
  })
})

describe('Doubao Work image input boundaries', () => {
  it.each([
    ['unsupported GIF', { mediaType: 'image/gif', base64: Buffer.from('GIF89a').toString('base64'), name: 'x.gif' }],
    ['media-type mismatch', { ...imageInput(png(2, 2)), mediaType: 'image/jpeg' }],
    ['empty base64', { mediaType: 'image/png', base64: '', name: 'empty.png' }],
    ['invalid base64 characters', { mediaType: 'image/png', base64: 'not base64!', name: 'bad.png' }],
    ['invalid base64 padding', { mediaType: 'image/png', base64: 'YWJj==', name: 'bad.png' }],
    ['zero width', { ...imageInput(png(0, 2)), name: 'zero.png' }],
    ['oversize width', { ...imageInput(png(16385, 2)), name: 'wide.png' }],
    ['oversize height', { ...imageInput(jpeg(2, 16385)), mediaType: 'image/jpeg', name: 'tall.jpg' }],
    ['truncated JPEG', { ...imageInput(Buffer.from([0xff, 0xd8, 0xff, 0xc0])), mediaType: 'image/jpeg', name: 'cut.jpg' }],
    ['malformed WebP', { ...imageInput(Buffer.from('RIFF\0\0\0\0WEBPVP8X', 'binary')), mediaType: 'image/webp', name: 'bad.webp' }],
    ['control character in name', { ...imageInput(png(2, 2)), name: 'bad\nname.png' }],
    ['oversize name', { ...imageInput(png(2, 2)), name: 'x'.repeat(256) }],
  ])('rejects %s without any network request', async (_label, rawInput) => {
    const fixture = makeFixture()
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, rawInput as DoubaoWorkImageInput))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(0)
  })

  it('rejects more than 20 MiB before uploading and accepts exactly 20 MiB', async () => {
    const over = png(1, 1, 20 * 1024 * 1024 + 1)
    const fixture = makeFixture()
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(over)))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(0)

    const exact = png(1, 1, 20 * 1024 * 1024)
    const accepted = makeFixture()
    const attachment = await makeClient(accepted.fetchFn).uploadImage(CREDS, imageInput(exact))
    expect(attachment.image.image_ori).toMatchObject({ width: 1, height: 1 })
    expect(accepted.calls).toHaveLength(4)
  }, 30_000)
})

describe('Doubao Work image upload target security', () => {
  it('rejects an empty DNS answer before any dynamic host request', async () => {
    vi.mocked(lookupHostAddresses).mockResolvedValue([])
    const fixture = makeFixture()
    const error = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(1)
    expect(lookupHostAddresses).toHaveBeenCalledTimes(1)
    expectNoSecrets(error.message)
  })

  it('uses only prevalidated address families and never calls DNS from the pinned lookup', async () => {
    const lookup = createPinnedUploadLookup(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'])
    vi.mocked(lookupHostAddresses).mockResolvedValue(['127.0.0.1'])
    const all = await callPinnedLookup(lookup, true)
    expect(all.address).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ])
    const first = await callPinnedLookup(lookup, false)
    expect(first).toMatchObject({ address: '93.184.216.34', family: 4 })
    expect(lookupHostAddresses).not.toHaveBeenCalled()
    expect(() => createPinnedUploadLookup([])).toThrow(RangeError)
  })

  it('keeps one validated ImageX resolution when a later DNS answer would rebind', async () => {
    const lookups = new Map<string, number>()
    vi.mocked(lookupHostAddresses).mockImplementation(async hostname => {
      const count = (lookups.get(hostname) ?? 0) + 1
      lookups.set(hostname, count)
      if (hostname === 'imagex.example.test' && count > 1) return ['127.0.0.1']
      return ['93.184.216.34']
    })
    const fixture = makeFixture()
    await expect(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
      .resolves.toMatchObject({ image: { uri: STORE_URI } })
    expect(lookups).toEqual(new Map([['imagex.example.test', 1], ['tos.example.test', 1]]))
    expect(fixture.calls).toHaveLength(4)
  })

  it('defaults to direct undici Agents whose lookup stays pinned after a DNS answer changes', async () => {
    const fixture = makeFixture()
    undiciHarness.fetchImpl = async (input, init) => await fixture.fetchFn(input, init)
    await expect(makeClient(fixture.fetchFn, null).uploadImage(CREDS, imageInput(png(2, 2))))
      .resolves.toMatchObject({ image: { uri: STORE_URI } })
    expect(fixture.calls).toHaveLength(4)
    expect(undiciHarness.agentOptions).toHaveLength(2)
    expect(undiciHarness.closedAgents).toBe(2)
    const agents = undiciHarness.agentOptions as Array<{
      allowH2?: boolean
      connect?: { lookup?: ReturnType<typeof createPinnedUploadLookup> }
    }>
    vi.mocked(lookupHostAddresses).mockResolvedValue(['127.0.0.1'])
    for (const agent of agents) {
      expect(agent.allowH2).toBe(false)
      expect(agent.connect?.lookup).toEqual(expect.any(Function))
      const answer = await callPinnedLookup(agent.connect!.lookup!, true)
      expect(answer.address).toContainEqual({ address: '93.184.216.34', family: 4 })
    }
    for (const call of fixture.calls.slice(1)) {
      expect((call.init as RequestInit & { dispatcher?: unknown }).dispatcher).toBeDefined()
    }
  })

  it.each([
    ['plain HTTP', 'http://imagex.example.test'],
    ['userinfo', 'https://user:userinfo-secret@imagex.example.test'],
    ['non-origin path', 'https://imagex.example.test/collect'],
  ])('rejects an upload host with %s before sending dynamic traffic', async (_label, uploadHost) => {
    const fixture = makeFixture({ prepare: () => jsonResponse(preparePayload(uploadHost)) })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(1)
    expect(error.message).not.toContain('userinfo-secret')
    expectNoSecrets(error.message)
  })

  it('rejects a resolved private ImageX address and never reuses the Cookie', async () => {
    vi.mocked(lookupHostAddresses).mockImplementation(async hostname => (
      hostname === 'imagex.example.test' ? ['127.0.0.1'] : ['93.184.216.34']
    ))
    const fixture = makeFixture()
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(1)
    expect(headersOf(fixture.calls[0]!).Cookie).toBe(CREDS.cookie)
    expectNoSecrets(error.message)
  })

  it.each([
    ['proxy fake-IP', ['198.18.0.1']],
    ['fake-IP plus unique-local IPv6', ['198.18.0.1', 'fc00::2']],
    ['public IPv4 plus unique-local IPv6', ['93.184.216.34', 'fc00::2']],
  ] as const)('rejects %s for the direct pinned transport', async (_label, addresses) => {
    vi.mocked(lookupHostAddresses).mockResolvedValue([...addresses])
    const fixture = makeFixture()
    const error = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(1)
    expectNoSecrets(error.message)
  })

  it('rejects a private TOS host returned by Apply without uploading image bytes', async () => {
    vi.mocked(lookupHostAddresses).mockImplementation(async hostname => (
      hostname === 'tos.example.test' ? ['10.0.0.1'] : ['93.184.216.34']
    ))
    const fixture = makeFixture()
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.calls[1]!.url.searchParams.get('Action')).toBe('ApplyImageUpload')
    expectNoSecrets(error.message)
  })

  it.each(['http://tos.example.test', 'https://user:secret@tos.example.test'])(
    'rejects an unsafe dynamic TOS URL returned by Apply: %s',
    async tosHost => {
      const fixture = makeFixture({ apply: () => jsonResponse(applyPayload(tosHost)) })
      const client = makeClient(fixture.fetchFn)
      const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
      expect(error.code).toBe('INVALID_REQUEST')
      expect(fixture.calls).toHaveLength(2)
      expect(error.message).not.toContain('secret')
      expectNoSecrets(error.message)
    },
  )

  it('rejects a redirect response without following it', async () => {
    const fixture = makeFixture({
      apply: () => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/steal' } }),
    })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.calls[1]!.init.redirect).toBe('error')
    expect(fixture.calls.some(call => call.url.hostname === 'evil.example.test')).toBe(false)
  })

  it('stops reading a chunked response once it exceeds the bounded body budget', async () => {
    const oversized = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ padding: 'x'.repeat(300 * 1024) })))
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const fixture = makeFixture({ apply: () => oversized })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(fixture.calls).toHaveLength(2)
    expectNoSecrets(error.message)
  })

  it('rejects an oversized declared response before reading it', async () => {
    const fixture = makeFixture({
      apply: () => new Response('{}', { status: 200, headers: { 'content-length': String(300 * 1024) } }),
    })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(fixture.calls).toHaveLength(2)
  })
})

describe('Doubao Work image upload failure boundaries', () => {
  it('preserves the provider retry delay on a rate-limited prepare response', async () => {
    const fixture = makeFixture({
      prepare: () => jsonResponse(
        { error: { failure: { providerRetryAfterMs: 4321 } }, echo: SESSION_TOKEN },
        { status: 429, headers: { 'retry-after': '30' } },
      ),
    })
    const error: any = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('RATE_LIMIT')
    expect(error.failure).toMatchObject({ code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 4321 })
    expectNoSecrets(error.message)
    expectNoSecrets(JSON.stringify(error))
  })

  it('preserves an explicit zero retry delay without weakening LlmError validation', async () => {
    const fixture = makeFixture({
      prepare: () => jsonResponse(
        { error: { failure: { providerRetryAfterMs: 0 } } },
        { status: 429, headers: { 'retry-after': '30' } },
      ),
    })
    const error: any = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('RATE_LIMIT')
    expect(error.failure.providerRetryAfterMs).toBeUndefined()
    expect(hasDoubaoWorkImageExplicitZeroRetryAfter(error)).toBe(true)
    expectNoSecrets(JSON.stringify(error))
  })

  it.each([
    [401, {}, 'AUTH', 401, undefined],
    [403, {}, 'AUTH', 401, undefined],
    [429, { error: { failure: { providerRetryAfterMs: 4321 } } }, 'RATE_LIMIT', 429, 4321],
    [429, {}, 'RATE_LIMIT', 429, 30_000],
    [200, { code: 710012001, message: 'upstream prose' }, 'AUTH', 401, undefined],
  ] as const)('classifies Apply HTTP %s without losing rotation or retry facts', async (
    status, payload, code, expectedStatus, expectedRetryAfterMs,
  ) => {
    const fixture = makeFixture({
      apply: () => jsonResponse(
        { ...payload, echo: [SESSION, SESSION_TOKEN, SECRET_KEY].join(' ') },
        { status, headers: status === 429 ? { 'retry-after': '30' } : {} },
      ),
    })
    const error: any = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe(code)
    expect(fixture.calls).toHaveLength(2)
    expect(error.failure).toMatchObject({ code, status: expectedStatus })
    if (expectedRetryAfterMs === undefined) expect(error.failure.providerRetryAfterMs).toBeUndefined()
    else expect(error.failure.providerRetryAfterMs).toBe(expectedRetryAfterMs)
    expectNoSecrets(error.message)
    expectNoSecrets(JSON.stringify(error))
  })

  it('strips the native cause chain and custom fields from a prepare transport error', async () => {
    const fixture = makeFixture({
      prepare: () => {
        const native = Object.assign(new Error(`native echoed ${SESSION} ${CSRF}`), { cookie: CREDS.cookie })
        throw native
      },
    })
    const error: any = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error).toBeInstanceOf(LlmError)
    expect(error.code).toBe('TRANSPORT')
    expect('cause' in error).toBe(false)
    expect(error.message).not.toContain('native')
    expectNoSecrets(error.message)
    expectNoSecrets(JSON.stringify(error))
  })

  it('rebuilds a leaking LlmError while retaining its safe rotation and retry facts', async () => {
    const cause = Object.assign(new Error(`cause ${SESSION_TOKEN} ${TOS_AUTH}`), { cookie: CREDS.cookie })
    const leaking = new LlmError(`upstream echoed ${SESSION_TOKEN} ${SECRET_KEY}`, 'AUTH', {
      status: 403, providerRetryAfterMs: 1234, cause,
    })
    Object.assign(leaking, { cookie: CREDS.cookie, sts: SESSION_TOKEN, authorization: `Signature=${SECRET_KEY}` })
    const fixture = makeFixture({ apply: () => { throw leaking } })
    const error: any = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error).toBeInstanceOf(LlmError)
    expect(error.code).toBe('AUTH')
    expect(error.failure).toMatchObject({ code: 'AUTH', status: 403, providerRetryAfterMs: 1234 })
    expect(error.message).not.toContain('upstream')
    expect('cause' in error).toBe(false)
    expect(Object.getOwnPropertyNames(error)).not.toContain('cookie')
    expect(Object.getOwnPropertyNames(error)).not.toContain('sts')
    expectNoSecrets(error.message)
    expectNoSecrets(JSON.stringify(error))
  })

  it('does not retry an uncertain TOS transport result and reports it as unconfirmed', async () => {
    const fixture = makeFixture({
      tos: () => { throw new Error(`tos transport echoed ${SESSION_TOKEN} ${TOS_AUTH} ${ACCESS_KEY}`) },
    })
    const error: any = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(error.message).toMatch(/not confirmed.*do not retry/i)
    expect(fixture.calls).toHaveLength(3)
    expect('cause' in error).toBe(false)
    expectNoSecrets(error.message)
    expectNoSecrets(JSON.stringify(error))
  })

  it.each([
    [401, {}, 'AUTH'],
    [403, {}, 'AUTH'],
    [429, { message: 'upstream prose' }, 'RATE_LIMIT'],
    [400, {}, 'INVALID_REQUEST'],
    [503, {}, 'SERVER'],
    [200, { code: 710012001, message: 'echoed upstream prose' }, 'AUTH'],
  ] as const)('classifies prepare HTTP %s and never exposes echoed secrets', async (status, payload, code) => {
    const echoed = { ...payload, echo: [SESSION, SESSION_TOKEN, SECRET_KEY].join(' ') }
    const fixture = makeFixture({ prepare: () => jsonResponse(echoed, { status }) })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe(code)
    expect(fixture.calls).toHaveLength(1)
    expectNoSecrets(error.message)
    expect(error.message).not.toContain('upstream prose')
  })

  it('does not retry or commit when TOS reports a business failure', async () => {
    const fixture = makeFixture({ tos: () => jsonResponse({ code: 4001, message: 'tos refused' }) })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(fixture.calls).toHaveLength(3)
    expect(fixture.calls[2]!.url.pathname).toBe(`/upload/v1/${STORE_URI}`)
    expectNoSecrets(error.message)
  })

  it('does not retry an Apply transport failure or expose token-bearing native errors', async () => {
    const fixture = makeFixture({
      apply: () => { throw new Error(`native transport echoed ${SESSION_TOKEN} ${SECRET_KEY}`) },
    })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('TRANSPORT')
    expect(fixture.calls).toHaveLength(2)
    expectNoSecrets(error.message)
  })

  it('reports an uncertain Commit and never reissues it when Results are missing', async () => {
    const fixture = makeFixture({ commit: () => jsonResponse({ Result: { Results: [] } }) })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(error.message).toMatch(/not confirmed.*do not retry/i)
    expect(fixture.calls).toHaveLength(4)
    expectNoSecrets(error.message)
  })

  it.each([
    [{ code: 710010702, message: 'commit conflict' }],
    [{ ResponseMetadata: { Error: { Code: 'CommitConflict' } } }],
  ])('rejects a Commit business failure even when UriStatus is successful', async payload => {
    const fixture = makeFixture({
      commit: () => jsonResponse({ ...payload, ...commitPayload() }),
    })
    const error = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(error.message).toMatch(/not confirmed.*do not retry/i)
    expect(fixture.calls).toHaveLength(4)
    expectNoSecrets(error.message)
  })

  it('converts a Commit transport throw into the unconfirmed result without another attempt', async () => {
    const fixture = makeFixture({
      commit: () => { throw new Error(`lost commit carrying ${SESSION_TOKEN} ${SECRET_KEY} ${TOS_AUTH}`) },
    })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2))))
    expect(error.code).toBe('PROVIDER_ERROR')
    expect(error.message).toMatch(/not confirmed.*do not retry/i)
    expect(fixture.calls).toHaveLength(4)
    expectNoSecrets(error.message)
  })

  it('honours caller cancellation in flight without copying the native abort text', async () => {
    const controller = new AbortController()
    const fixture = makeFixture({
      tos: () => {
        controller.abort()
        throw new Error(`caller abort carried ${SESSION_TOKEN} ${TOS_AUTH}`)
      },
    })
    const client = makeClient(fixture.fetchFn)
    const error = await rejected(client.uploadImage(CREDS, imageInput(png(2, 2)), controller.signal))
    expect(error.code).toBe('ABORTED')
    expect(fixture.calls).toHaveLength(3)
    expectNoSecrets(error.message)
  })

  it('does not begin work when the caller signal is already aborted', async () => {
    const fixture = makeFixture()
    const controller = new AbortController()
    controller.abort()
    const error = await rejected(makeClient(fixture.fetchFn).uploadImage(CREDS, imageInput(png(2, 2)), controller.signal))
    expect(error.code).toBe('ABORTED')
    expect(fixture.calls).toHaveLength(0)
  })
})
