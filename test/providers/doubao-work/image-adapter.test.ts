/** Offline account-scoped image upload integration tests for Doubao Work. */
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DoubaoWorkAdapter, type DoubaoWorkAdapterOptions } from '../../../src/host/providers/doubao-work/adapter.ts'
import {
  DoubaoWorkAccountPool,
  type DoubaoWorkPoolAccount,
} from '../../../src/host/providers/doubao-work/account-pool.ts'
import {
  DoubaoWorkCredentialStore,
  type DoubaoWorkCredentialDocument,
} from '../../../src/host/providers/doubao-work/token-store.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import {
  DoubaoWorkClient,
} from '../../../src/host/providers/doubao-work/client.ts'
import { DOUBAO_WORK_FALLBACK_MODELS } from '../../../src/host/providers/doubao-work/model-catalog.ts'
import type {
  DoubaoWorkImageAttachment,
  DoubaoWorkImageInput,
} from '../../../src/host/providers/doubao-work/image-upload.ts'
import { uploadDoubaoWorkImage } from '../../../src/host/providers/doubao-work/image-upload.ts'
import type { AttachmentImageReader } from '../../../src/host/common/request-images.ts'
import { LlmError } from '../../../src/host/common/llm-compat.ts'

class MemoryBackend<T> implements CredentialStore<T> {
  value: T | null = null
  async load(): Promise<T | null> { return this.value === null ? null : structuredClone(this.value) }
  async save(value: T): Promise<void> { this.value = structuredClone(value) }
  async clear(): Promise<void> { this.value = null }
}

let sequence = 0
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function png(width = 2, height = 2): Uint8Array {
  const bytes = Buffer.alloc(33)
  PNG_SIGNATURE.copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return new Uint8Array(bytes)
}

function jpeg(width: number, height: number): Uint8Array {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >>> 8) & 0xff, height & 0xff, (width >>> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
  ])
}

function webpVp8x(width: number, height: number): Uint8Array {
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
  return new Uint8Array(bytes)
}

function webpVp8l(width: number, height: number): Uint8Array {
  const bytes = Buffer.alloc(25)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(17, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8L', 12, 'ascii')
  bytes.writeUInt32LE(5, 16)
  bytes[20] = 0x2f
  bytes.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21)
  return new Uint8Array(bytes)
}

function webpVp8(width: number, height: number): Uint8Array {
  const bytes = Buffer.alloc(30)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(22, 4)
  bytes.write('WEBP', 8, 'ascii')
  bytes.write('VP8 ', 12, 'ascii')
  bytes.writeUInt32LE(10, 16)
  bytes[23] = 0x9d; bytes[24] = 0x01; bytes[25] = 0x2a
  bytes.writeUInt16LE(width & 0x3fff, 26)
  bytes.writeUInt16LE(height & 0x3fff, 28)
  return new Uint8Array(bytes)
}

function imageBlock(bytes: Uint8Array, mediaType = 'image/png'): Record<string, unknown> {
  return {
    type: 'image',
    source: { type: 'base64', mediaType, data: Buffer.from(bytes).toString('base64') },
  }
}

function storedImageBlock(): Record<string, unknown> {
  return {
    type: 'image',
    attachment: {
      attachmentId: 'synthetic-stored-image',
      name: 'stored.png',
      mediaType: 'image/png',
      bytes: png(3, 4).byteLength,
      width: 3,
      height: 4,
    },
  }
}

function attachmentStore(bytes = png(3, 4)): AttachmentImageReader & { readImage: ReturnType<typeof vi.fn> } {
  const readImage = vi.fn(async () => ({
    data: bytes,
    ref: {
      attachmentId: 'synthetic-stored-image',
      name: 'stored.png',
      mediaType: 'image/png',
      bytes: bytes.byteLength,
      width: 3,
      height: 4,
    },
  }))
  return { readImage } as unknown as AttachmentImageReader & { readImage: ReturnType<typeof vi.fn> }
}

function settings() {
  return {
    enabled: true,
    enabledModelIds: null as string[] | null,
    contextWindowOverrides: {} as Record<string, number>,
    defaultReasoningEffort: null as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null,
  }
}

function generate(content: unknown[] = [{ type: 'text', text: 'synthetic hello' }], overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    model: 'deepseek-v4-1-flash',
    messages: [{ role: 'user', content }],
    ...overrides,
  } as unknown as GenerateOptions
}

function streamResponse(text = 'served'): Response {
  const frames = [
    ['SSE_ACK', { ack_client_meta: { conversation_id: 'remote-synthetic' } }],
    ['STREAM_CHUNK', {
      message_id: 'message-1',
      patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{
        block_id: 'text-1', block_type: 10_000, parent_id: '', content: { text_block: { text } },
      }] } }],
    }],
    ['SSE_REPLY_END', { end_type: 3 }],
  ]
  return new Response(frames.map(([event, data]) => `event: ${String(event)}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function rejected(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise
  } catch (error) {
    return error as { code?: string; message: string }
  }
  throw new Error('synthetic request unexpectedly succeeded')
}

async function readyPool(accounts = [
  { cookie: 'sessionid=synthetic-account-a-session', alias: 'Synthetic A' },
  { cookie: 'sessionid=synthetic-account-b-session', alias: 'Synthetic B' },
]) {
  sequence += 1
  const credentialBackend = new MemoryBackend<DoubaoWorkCredentialDocument>()
  const poolBackend = new MemoryBackend<PoolData<DoubaoWorkPoolAccount>>()
  const store = new DoubaoWorkCredentialStore(`/virtual/doubao-work-image/${sequence}/credentials.json`, credentialBackend)
  const pool = new DoubaoWorkAccountPool({
    store,
    filePath: `/virtual/doubao-work-image/${sequence}/pool.json`,
    backend: poolBackend,
  })
  const added = await store.addMany(accounts)
  await pool.ensureSynced()
  return { pool, accounts: added }
}

function clientSpies() {
  const client = new DoubaoWorkClient({
    fetchFn: (async () => { throw new Error('unexpected real network request') }) as unknown as typeof fetch,
  })
  return {
    client,
    upload: vi.spyOn(client, 'uploadImage'),
    open: vi.spyOn(client, 'openChat'),
  }
}

function makeAdapter(
  pool: DoubaoWorkAccountPool,
  client: DoubaoWorkClient,
  options: Partial<DoubaoWorkAdapterOptions> = {},
  adapterOptions: { attachments?: AttachmentImageReader } = {},
): DoubaoWorkAdapter {
  return new DoubaoWorkAdapter({
    pool,
    client,
    readSettings: async () => settings(),
    readCatalog: async () => DOUBAO_WORK_FALLBACK_MODELS,
    ...options,
  }, adapterOptions)
}

function uploaded(identifier: string, uri: string, input: DoubaoWorkImageInput): DoubaoWorkImageAttachment {
  return {
    type: 1,
    identifier,
    image: {
      name: input.name,
      uri,
      image_ori: { url: '', width: 2, height: 2, format: '', url_formats: {} },
    },
    parse_state: 0,
    review_state: 1,
    upload_status: 1,
    progress: 100,
    src: '',
  }
}

function requestAttachments(body: Record<string, unknown>): DoubaoWorkImageAttachment[] {
  const messages = body.messages as Array<Record<string, any>>
  return messages[0]!.content_block.find((block: Record<string, any>) => block.block_type === 10_052)
    .content.attachment_block.attachments as DoubaoWorkImageAttachment[]
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Doubao Work adapter image rollout gate', () => {
  it('keeps image capability unadvertised and the request path closed by default', async () => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    const acquire = vi.spyOn(pool, 'acquireLease')
    const disabled = makeAdapter(pool, client)
    const listed = await disabled.listModels('doubao-work')
    const resolved = await disabled.resolveModel('doubao-work', 'deepseek-v4-1-flash')
    expect(listed.every(model => JSON.stringify(model.inputModalities) === '["text"]')).toBe(true)
    expect(resolved.inputModalities).toEqual(['text'])

    const error = await rejected(drain(disabled.stream(generate([imageBlock(png())]))))
    expect(error).toMatchObject({ code: 'INVALID_REQUEST' })
    expect(acquire).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('advertises text and image on the internal opt-in without uploading during capability discovery', async () => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    const enabled = makeAdapter(pool, client, { enableImageUpload: true })
    const listed = await enabled.listModels('doubao-work')
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.every(model => JSON.stringify(model.inputModalities) === '["text","image"]')).toBe(true)
    expect((await enabled.resolveModel('doubao-work', 'deepseek-v4-1-flash')).inputModalities)
      .toEqual(['text', 'image'])
    expect(upload).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
})

describe('Doubao Work adapter pre-lease image validation', () => {
  it.each([
    ['unsupported declared media type', () => imageBlock(png(), 'image/gif'), /PNG, JPEG, or WebP/],
    ['actual bytes that disagree with the declared format', () => imageBlock(png(), 'image/jpeg'), /PNG, JPEG, or WebP/],
    ['a dimension above 16384 pixels', () => imageBlock(png(16_385, 1)), /16384 pixels/],
    ['malformed base64', () => ({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: '***' } }), /PNG, JPEG, or WebP/],
    ['an unreadable attachment reference', () => storedImageBlock(), /could not read an image/],
  ] as const)('rejects %s before taking an account lease', async (_name, content, message) => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    const acquire = vi.spyOn(pool, 'acquireLease')
    const adapter = makeAdapter(pool, client, { enableImageUpload: true })
    const error = await rejected(drain(adapter.stream(generate([content()]))))
    expect(error).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(message) })
    expect(acquire).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('rejects an image over the 20 MiB upload ceiling before taking an account lease', async () => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    const acquire = vi.spyOn(pool, 'acquireLease')
    const oversized = Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64')
    const error = await rejected(drain(makeAdapter(pool, client, { enableImageUpload: true }).stream(generate([
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: oversized } },
    ]))))
    expect(error).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringMatching(/20 MiB/) })
    expect(acquire).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('still rejects the explicit prompt budget before taking an account lease when images are enabled', async () => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    const acquire = vi.spyOn(pool, 'acquireLease')
    const error = await rejected(drain(makeAdapter(pool, client, { enableImageUpload: true }).stream(
      generate([{ type: 'text', text: '字'.repeat(100_000) }], { model: 'auto' }),
    )))
    expect(error).toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
    expect(acquire).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
})

describe('Doubao Work adapter account-scoped uploads', () => {
  it.each([
    ['JPEG', jpeg(321, 123), 'image/jpeg'],
    ['WebP VP8X at the edge', webpVp8x(16_384, 1), 'image/webp'],
    ['WebP VP8L at the edge', webpVp8l(1, 16_384), 'image/webp'],
    ['WebP VP8', webpVp8(1024, 768), 'image/webp'],
  ] as const)('accepts valid %s bytes at the account-scoped upload boundary', async (_label, bytes, mediaType) => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    upload.mockImplementation(async (credentials, input) => uploaded(
      'format-attachment',
      `synthetic-bucket/${credentials.id}/format-image`,
      input,
    ))
    open.mockResolvedValue(streamResponse())
    const adapter = makeAdapter(pool, client, { enableImageUpload: true })

    await drain(adapter.stream(generate([imageBlock(bytes, mediaType)])))
    expect(upload).toHaveBeenCalledTimes(1)
    expect(upload.mock.calls[0]![1]).toMatchObject({
      mediaType,
      base64: Buffer.from(bytes).toString('base64'),
    })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('resolves inline and nested tool-result images through the shared attachment seam before uploading', async () => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    const inlineBytes = png(2, 2)
    const storedBytes = png(3, 4)
    const attachments = attachmentStore(storedBytes)
    upload.mockImplementation(async (credentials, input) => uploaded(
      `image-${upload.mock.calls.length}`,
      `synthetic-bucket/${credentials.id}/image-${upload.mock.calls.length}`,
      input,
    ))
    open.mockResolvedValue(streamResponse())
    const adapter = makeAdapter(pool, client, { enableImageUpload: true }, { attachments })
    const request = generate([], {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'describe' }, imageBlock(inlineBytes)] },
        { role: 'tool', content: [
          { type: 'tool-result', toolCallId: 'call-image', content: [storedImageBlock()] },
        ] },
      ],
    })

    const chunks = await drain(adapter.stream(request))
    expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(attachments.readImage).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(2)
    const inputs = upload.mock.calls.map(([, input]) => input)
    expect(inputs.map(input => input.name)).toEqual(['image-1.png', 'image-2.png'])
    expect(inputs[0]).toMatchObject({ mediaType: 'image/png', base64: Buffer.from(inlineBytes).toString('base64') })
    expect(inputs[1]).toMatchObject({ mediaType: 'image/png', base64: Buffer.from(storedBytes).toString('base64') })
    expect(open).toHaveBeenCalledTimes(1)
    const sent = requestAttachments(open.mock.calls[0]![1])
    expect(sent).toHaveLength(2)
    expect(sent.map(item => item.image.uri)).toEqual([
      `synthetic-bucket/${upload.mock.calls[0]![0].id}/image-1`,
      `synthetic-bucket/${upload.mock.calls[1]![0].id}/image-2`,
    ])
  })

  it('performs zero uploads for an enabled text-only request', async () => {
    const { pool } = await readyPool()
    const { client, upload, open } = clientSpies()
    open.mockResolvedValue(streamResponse())
    const chunks = await drain(makeAdapter(pool, client, { enableImageUpload: true }).stream(generate()))
    expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(upload).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it.each(['AUTH', 'RATE_LIMIT'] as const)(
    're-uploads the image on the replacement account after an upload %s refusal',
    async (code) => {
      const { pool, accounts } = await readyPool()
      const [first, second] = accounts as [typeof accounts[number], typeof accounts[number]]
      const { client, upload, open } = clientSpies()
      const uploads: string[] = []
      upload.mockImplementation(async (credentials, input) => {
        uploads.push(credentials.id)
        if (uploads.length === 1) {
          throw new LlmError('synthetic upload refusal', code, { status: code === 'AUTH' ? 401 : 429 })
        }
        return uploaded('image-on-second-account', `synthetic-bucket/${credentials.id}/replacement`, input)
      })
      open.mockResolvedValue(streamResponse('served after re-upload'))
      const adapter = makeAdapter(pool, client, { enableImageUpload: true })

      const chunks = await drain(adapter.stream(generate([{ type: 'text', text: 'describe' }, imageBlock(png())])))
      expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''))
        .toBe('served after re-upload')
      expect(uploads).toEqual([first.id, second.id])
      expect(open).toHaveBeenCalledTimes(1)
      expect(open.mock.calls[0]![0].id).toBe(second.id)
      expect(requestAttachments(open.mock.calls[0]![1])[0]!.image.uri)
        .toBe(`synthetic-bucket/${second.id}/replacement`)
      const summary = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
      if (code === 'AUTH') expect(summary.authStatus).toBe('expired')
      else expect(summary.cooldownReason).toBeDefined()
    },
  )

  it.each(['AUTH', 'RATE_LIMIT'] as const)(
    'rebuilds the body with newly uploaded account-scoped URIs after a chat %s refusal',
    async (code) => {
      const { pool, accounts } = await readyPool()
      const [first, second] = accounts as [typeof accounts[number], typeof accounts[number]]
      const { client, upload, open } = clientSpies()
      upload.mockImplementation(async (credentials, input) => uploaded(
        `attachment-${upload.mock.calls.length}`,
        `synthetic-bucket/${credentials.id}/photo-${upload.mock.calls.length}`,
        input,
      ))
      const bodies: Array<Record<string, unknown>> = []
      open.mockImplementation(async (_credentials, body) => {
        bodies.push(body)
        if (bodies.length === 1) {
          throw new LlmError('synthetic chat refusal', code, { status: code === 'AUTH' ? 401 : 429 })
        }
        return streamResponse('served after body rebuild')
      })
      const adapter = makeAdapter(pool, client, { enableImageUpload: true })

      const chunks = await drain(adapter.stream(generate([{ type: 'text', text: 'describe' }, imageBlock(png())])))
      expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
      expect(upload.mock.calls.map(([credentials]) => credentials.id)).toEqual([first.id, second.id])
      const firstAttachment = requestAttachments(bodies[0]!)[0]!
      const secondAttachment = requestAttachments(bodies[1]!)[0]!
      expect(firstAttachment.image.uri).toBe(`synthetic-bucket/${first.id}/photo-1`)
      expect(secondAttachment.image.uri).toBe(`synthetic-bucket/${second.id}/photo-2`)
      expect(secondAttachment.identifier).not.toBe(firstAttachment.identifier)
      expect(JSON.stringify(bodies[1])).not.toContain(firstAttachment.image.uri)
    },
  )

  it('keeps an upload explicit-zero retry delay through sanitizing and applies the shared ten-second floor', async () => {
    const clock = 1_000_000
    vi.spyOn(Date, 'now').mockReturnValue(clock)
    const { pool, accounts } = await readyPool()
    const [first, second] = accounts as [typeof accounts[number], typeof accounts[number]]
    const explicitZero = await rejected(uploadDoubaoWorkImage({
      prepareImageUpload: async () => Response.json(
        { error: { failure: { providerRetryAfterMs: 0 } } },
        { status: 429, headers: { 'retry-after': '30' } },
      ),
    } as unknown as DoubaoWorkClient, first, {
      mediaType: 'image/png',
      base64: Buffer.from(png()).toString('base64'),
      name: 'zero.png',
    }))
    const { client, upload, open } = clientSpies()
    upload.mockRejectedValueOnce(explicitZero).mockImplementation(async (credentials, input) => uploaded(
      'attachment-zero',
      `synthetic-bucket/${credentials.id}/zero`,
      input,
    ))
    open.mockResolvedValue(streamResponse('served after explicit zero'))

    const chunks = await drain(makeAdapter(pool, client, { enableImageUpload: true }).stream(
      generate([{ type: 'text', text: 'describe' }, imageBlock(png())]),
    ))
    expect(chunks.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(upload.mock.calls.map(([credentials]) => credentials.id)).toEqual([first.id, second.id])
    const summary = (await pool.poolStatus()).accounts.find(account => account.id === first.id)!
    expect(summary.cooldownUntil).toBe(clock + 10_000)
  })

  it('fails immediately without rotation or chat for a non-retryable upload refusal', async () => {
    const { pool, accounts } = await readyPool()
    const { client, upload, open } = clientSpies()
    upload.mockRejectedValue(new LlmError('synthetic upload service failure', 'SERVER', { status: 502 }))
    const adapter = makeAdapter(pool, client, { enableImageUpload: true })

    const error = await rejected(drain(adapter.stream(generate([imageBlock(png())]))))
    expect(error).toMatchObject({ code: 'SERVER' })
    expect(upload).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
    const summary = (await pool.poolStatus()).accounts.find(account => account.id === accounts[0]!.id)!
    expect(summary.authStatus).toBeUndefined()
    expect(summary.cooldownReason).toBeUndefined()
  })

  it('switches at most once even when an upload auth refusal leaves a third account available', async () => {
    const { pool } = await readyPool([
      { cookie: 'sessionid=synthetic-upload-limit-a', alias: 'A' },
      { cookie: 'sessionid=synthetic-upload-limit-b', alias: 'B' },
      { cookie: 'sessionid=synthetic-upload-limit-c', alias: 'C' },
    ])
    const { client, upload, open } = clientSpies()
    upload.mockRejectedValue(new LlmError('synthetic upload auth refusal', 'AUTH', { status: 401 }))
    const adapter = makeAdapter(pool, client, { enableImageUpload: true })

    const error = await rejected(drain(adapter.stream(generate([imageBlock(png())]))))
    expect(error).toMatchObject({ code: 'AUTH' })
    expect(upload).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
    expect(new Set(upload.mock.calls.map(([credentials]) => credentials.id)).size).toBe(2)
  })

  it('enables image upload in the production adapter construction', () => {
    const source = readFileSync(new URL('../../../src/index.ts', import.meta.url), 'utf8')
    const start = source.indexOf('const doubaoWorkAdapter = new DoubaoWorkAdapter({')
    const end = source.indexOf('const doubaoWorkClaim', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    expect(source.slice(start, end)).toContain('enableImageUpload: true')
  })
})
