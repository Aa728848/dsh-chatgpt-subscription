import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions as MapperGenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import { CODEX_REQUEST_IMAGE_SHARE } from '../../../src/shared/codex-image-budget.ts'
import {
  CODEX_ORIGINAL_IMAGE_TARGET_LIMIT,
  CODEX_IMAGE_TARGET_LIMIT,
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  buildResponsesPayload,
  codexImageShareBytes,
  maxRequestImageBytes,
  offloadWireInputImages,
} from '../../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { ResponsesClient } from '../../../src/host/providers/codex-chatgpt/responses-client.ts'

/** One inlined image item of exactly `bytes` characters, as the wire carries it. */
function imageItem(bytes: number): Record<string, unknown> {
  return { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(bytes) }] }
}

/** Total base64 image payload across a built input. */
function imageBytes(input: Array<Record<string, unknown>>): number {
  let total = 0
  for (const item of input) {
    if (!Array.isArray(item.content)) continue
    for (const block of item.content) {
      const record = block as Record<string, unknown>
      if (record.type === 'input_image' && typeof record.image_url === 'string') total += record.image_url.length
    }
  }
  return total
}

/** How many of a built input's images were replaced by the placeholder. */
function omittedImages(input: Array<Record<string, unknown>>): number {
  let omitted = 0
  for (const item of input) {
    if (!Array.isArray(item.content)) continue
    for (const block of item.content) {
      const record = block as Record<string, unknown>
      if (record.type === 'input_text' && String(record.text).startsWith('[image omitted')) omitted += 1
    }
  }
  return omitted
}

function wireImages(count: number, bytes: number, prefix = 'img') {
  const input: Array<Record<string, unknown>> = []
  const ids = new Map<Record<string, unknown>, string>()
  for (let index = 0; index < count; index += 1) {
    const block: Record<string, unknown> = { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(bytes) }
    ids.set(block, `${prefix}${index}`)
    input.push({ role: 'user', content: [block] })
  }
  return { input, ids }
}

/** The built input's image items, in request order. */
function inputImages(input: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return input.flatMap((item) => Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [])
    .filter((block) => block.type === 'input_image')
}

/** A user message carrying one stored 1920×1080 image. */
function screenshotMessage(id: string, bytes: number, attachmentId = id): Record<string, unknown> {
  return {
    id, role: 'user', source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes, width: 1920, height: 1080 } }],
  }
}

/** An attachment store whose request versions are exactly as large as the target allows. */
function versionedAttachments(storedBytes: number): Record<string, unknown> {
  const fill = (id: string): number => [...id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 251
  return {
    readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(storedBytes).fill(fill(ref.attachmentId)) }),
    readImageRequest: async (ref: { attachmentId: string }, target: Record<string, number>) => ({
      mediaType: 'image/jpeg',
      data: new Uint8Array(target.imageTargetBytes!).fill(fill(ref.attachmentId)),
      width: target.width,
      height: target.height,
    }),
  }
}

describe('offloadWireInputImages', () => {
  it('leaves a request that fits untouched', () => {
    const { input, ids } = wireImages(2, 100)
    const result = offloadWireInputImages(input, ids, 1000)
    expect(result.newlyDroppedKeys).toEqual([])
    expect(omittedImages(input)).toBe(0)
  })

  it('drops oldest-first down to the low mark so retention is stable across turns', () => {
    const { input, ids } = wireImages(3, 400)
    const result = offloadWireInputImages(input, ids, 1000)
    // 1200 goes below 1000; the low mark is half the budget, so two images go.
    expect(result.newlyDroppedKeys).toEqual(['attachment:img0', 'attachment:img1'])
    expect(imageBytes(input)).toBe(422)
    expect(omittedImages(input)).toBe(2)
    const first = (input[0]!.content as Array<Record<string, unknown>>)[0]!
    expect(first.type).toBe('input_text')
    expect(String(first.text)).toContain('[image omitted')
  })

  it('keeps a picture omitted after earlier turns recorded its identity', () => {
    const first = wireImages(3, 400)
    const firstResult = offloadWireInputImages(first.input, first.ids, 1000)
    const second = wireImages(2, 400)
    // Same stable ids, but the second request carries only img0 and img2 (img1 left history).
    const secondBlock = (second.input[1]!.content as Array<Record<string, unknown>>)[0]!
    second.ids.delete(secondBlock)
    second.ids.set(secondBlock, 'img2')
    const secondResult = offloadWireInputImages(second.input, second.ids, 10_000, firstResult.allDroppedKeys)
    expect(secondResult.newlyDroppedKeys).toEqual([])
    expect(omittedImages(second.input)).toBe(1)
    expect(imageBytes(second.input)).toBe(422)
    expect(secondResult.allDroppedKeys).toEqual(firstResult.allDroppedKeys)
  })

  it('counts images from every form in built input', () => {
    const { input, ids } = wireImages(2, 300)
    const extra: Record<string, unknown> = { type: 'input_image', image_url: 'data:image/png;base64,' + 'B'.repeat(300) }
    ids.set(extra, 'raw:/describe-image/raw/sha256:abc')
    input.push({ role: 'user', content: [extra] })
    const result = offloadWireInputImages(input, ids, 500)
    expect(result.newlyDroppedKeys).toEqual([
      'attachment:img0',
      'attachment:img1',
      'attachment:raw:/describe-image/raw/sha256:abc',
    ])
    expect(imageBytes(input)).toBe(0)
  })
})

describe('maxRequestImageBytes', () => {
  it('defaults to this route own budget, not another line\'s', () => {
    expect(maxRequestImageBytes({} as NodeJS.ProcessEnv)).toBe(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
    // Kimi's 1.5 MB and MiniMax's 16 MB are sized for their own gateways.
    expect(DEFAULT_MAX_REQUEST_IMAGE_BYTES).not.toBe(1_500_000)
    expect(DEFAULT_MAX_REQUEST_IMAGE_BYTES).not.toBe(16 * 1024 * 1024)
  })

  it('honours the deployment override and ignores a value that would disable the guard', () => {
    expect(maxRequestImageBytes({ DSH_CODEX_MAX_IMAGE_BYTES: '2000000' } as NodeJS.ProcessEnv)).toBe(2_000_000)
    for (const raw of ['', 'abc', '0', '-1', 'NaN']) {
      expect(maxRequestImageBytes({ DSH_CODEX_MAX_IMAGE_BYTES: raw } as NodeJS.ProcessEnv))
        .toBe(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
    }
  })

  it('uses the line setting unless a deployment override is present', () => {
    expect(maxRequestImageBytes({} as NodeJS.ProcessEnv, 8 * 1024 * 1024)).toBe(8 * 1024 * 1024)
    expect(maxRequestImageBytes({ DSH_CODEX_MAX_IMAGE_BYTES: '3000000' } as NodeJS.ProcessEnv, 8 * 1024 * 1024))
      .toBe(3_000_000)
    for (const configured of [0, -1, 1.5, Number.NaN]) {
      expect(maxRequestImageBytes({} as NodeJS.ProcessEnv, configured)).toBe(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
    }
  })
})

describe('Codex request image budget is enforced on the built payload', () => {
  it('bounds an image-heavy conversation instead of sending it unbounded', async () => {
    // 40 pasted images, each about 200 KB of base64: ~8 MB of images against a 2 MB budget.
    const perImage = 200_000
    const messages = Array.from({ length: 40 }, (_, index) => ({
      id: 'm' + index,
      role: 'user' as const,
      source: { kind: 'user' },
      content: [{
        type: 'image' as const,
        attachment: { attachmentId: 'img' + index, mediaType: 'image/png', bytes: perImage, width: 1, height: 1 },
      }],
    }))
    const options = { provider: 'codex-chatgpt', model: 'gpt-6-sol', messages } as unknown as MapperGenerateOptions
    const attachments = {
      readImage: async (ref: { attachmentId: string }) => ({
        ref,
        data: new Uint8Array(perImage),
      }),
    }

    const payload = await buildResponsesPayload(options, attachments as never)
    expect(imageBytes(payload.input)).toBeLessThanOrEqual(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
    // Bounded by dropping the oldest, not by emptying the request.
    expect(omittedImages(payload.input)).toBeGreaterThan(0)
    expect(payload.input.some((item) => Array.isArray(item.content)
      && item.content.some((block) => (block as { type?: string }).type === 'input_image'))).toBe(true)
  })

  it('leaves a small image request byte-for-byte as before', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [{
        id: 'm1', role: 'user', source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'img1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }],
      }],
    } as unknown as MapperGenerateOptions
    const payload = await buildResponsesPayload(options, {
      readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array([1, 2, 3]) }),
    } as never)

    expect(payload.input).toContainEqual({
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,AQID' }],
    })
  })

  it('keeps a previously omitted identity omitted when the request shrinks', async () => {
    const image = (id: string) => ({
      id,
      role: 'user' as const,
      source: { kind: 'user' },
      content: [{
        type: 'image' as const,
        attachment: { attachmentId: id, mediaType: 'image/png', bytes: 300, width: 1, height: 1 },
      }],
    })
    const attachments = {
      readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(300) }),
    }
    let dropped: ReadonlySet<string> = new Set()
    const first = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [image('a'), image('b'), image('c')],
    } as unknown as MapperGenerateOptions, attachments as never, {}, null, false, null, undefined, {
      imageBudget: 900,
      onImageKeysDropped: (keys) => { dropped = keys },
    })
    expect(omittedImages(first.input)).toBe(2)
    // Remembered per occurrence: the message the picture arrived in, then the picture.
    expect([...dropped]).toEqual(['attachment:m:a#0:a', 'attachment:m:b#0:b'])
    const second = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-5.4', messages: [image('a'), image('c')],
    } as unknown as MapperGenerateOptions, attachments as never, {}, null, false, null, undefined, {
      imageBudget: 10_000,
      priorDroppedImageKeys: dropped,
    })
    expect(omittedImages(second.input)).toBe(1)
    expect(imageBytes(second.input)).toBeGreaterThan(0)
  })
})

describe('An image that alone exceeds the request budget', () => {
  // Raw bytes whose data URL (~2.4 MB) is over the 2 MiB budget on its own.
  const oversized = 1_800_000
  const share = codexImageShareBytes(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
  const options = (width = 1992, height = 778) => ({
    provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [{
      id: 'm1', role: 'user', source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'big', mediaType: 'image/png', bytes: oversized, width, height } }],
    }],
  }) as unknown as MapperGenerateOptions
  const readImage = async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(oversized) })

  it('is sent as a request version within its share instead of being omitted', async () => {
    const targets: Array<Record<string, number>> = []
    const payload = await buildResponsesPayload(options(), {
      readImage,
      readImageRequest: async (_ref: unknown, target: Record<string, number>) => {
        targets.push(target)
        return { mediaType: 'image/webp', data: new Uint8Array(target.imageTargetBytes!), width: target.width, height: target.height }
      },
    } as never)

    expect(omittedImages(payload.input)).toBe(0)
    expect(imageBytes(payload.input)).toBeLessThanOrEqual(share)
    // Same dimensions; only the bytes are bounded, to the image's share once sent as a data URL.
    expect(targets).toEqual([expect.objectContaining({ width: 1992, height: 778 })])
    const target = targets[0]!
    expect(target.imageTargetBytes).toBe(target.maxImageBytes)
    expect('data:image/webp;base64,'.length + Math.ceil(target.maxImageBytes! / 3) * 4).toBeLessThanOrEqual(share)
    expect(target.maxImageBytes).toBeGreaterThan(share * 0.7)
  })

  it('reaches an image a tool returned, as read_image does', async () => {
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [
        { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }] },
        {
          id: 'a', role: 'assistant', source: { kind: 'model' },
          content: [{ type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' }],
        },
        {
          id: 't', role: 'user', source: { kind: 'tool' },
          content: [{
            type: 'tool-result', toolCallId: 'call_1', isError: false,
            content: [{ type: 'image', attachment: { attachmentId: 'big', mediaType: 'image/png', bytes: oversized, width: 1992, height: 778 } }],
          }],
        },
      ],
    } as unknown as MapperGenerateOptions, {
      readImage,
      readImageRequest: async (_ref: unknown, target: Record<string, number>) => (
        { mediaType: 'image/webp', data: new Uint8Array(400_000), width: target.width, height: target.height }
      ),
    } as never)
    expect(omittedImages(payload.input)).toBe(0)
    expect(imageBytes(payload.input)).toBeGreaterThan(0)
  })

  async function targetsFor(width: number, height: number, useResponsesLite: boolean): Promise<Array<Record<string, number>>> {
    const targets: Array<Record<string, number>> = []
    await buildResponsesPayload(options(width, height), {
      readImage,
      readImageRequest: async (_ref: unknown, target: Record<string, number>) => {
        targets.push(target)
        return { mediaType: 'image/webp', data: new Uint8Array(1_000), width: target.width, height: target.height }
      },
    } as never, {}, null, false, null, undefined, { useResponsesLite })
    return targets
  }

  it('keeps a Lite model\'s image at the size the official unified image budget allows', async () => {
    // 4096×1024 is 4,096 patches: within the original-detail limits the official client gives Lite models.
    expect(await targetsFor(4096, 1024, true)).toEqual([expect.objectContaining({ width: 4096, height: 1024 })])
    // openai/codex utils/image detail_modes_apply_expected_budgets: ORIGINAL_DETAIL turns 6401×100 into 6000×94.
    expect(await targetsFor(6401, 100, true)).toEqual([expect.objectContaining({ width: 6000, height: 94 })])
  })

  it('caps another model\'s image at the official high-detail limits', async () => {
    expect(await targetsFor(4096, 1024, false)).toEqual([expect.objectContaining({ width: 2048, height: 512 })])
  })

  it('keeps square targets inside each detail level\'s patch limit', async () => {
    for (const [useResponsesLite, limit, side] of [
      [true, CODEX_ORIGINAL_IMAGE_TARGET_LIMIT, 3200],
      [false, CODEX_IMAGE_TARGET_LIMIT, 1600],
    ] as const) {
      const targets = await targetsFor(4096, 4096, useResponsesLite)
      expect(targets).toEqual([expect.objectContaining({ width: side, height: side })])
      const target = targets[0]!
      expect(Math.ceil(target.width! / limit.patchSize!) * Math.ceil(target.height! / limit.patchSize!))
        .toBeLessThanOrEqual(limit.maxPatches!)
    }
  })

  it('keeps the previous behaviour when the store cannot derive a version', async () => {
    const withoutVersions = await buildResponsesPayload(options(), { readImage } as never)
    expect(omittedImages(withoutVersions.input)).toBe(1)
    const failing = await buildResponsesPayload(options(), {
      readImage,
      readImageRequest: async () => { throw new Error('ATTACHMENT_PROJECTION_UNSUPPORTED') },
    } as never)
    expect(omittedImages(failing.input)).toBe(1)
  })

  it('does not ask for a version of an image that fits', async () => {
    const readImageRequest = vi.fn()
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [{
        id: 'm1', role: 'user', source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'img1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }],
      }],
    } as unknown as MapperGenerateOptions, {
      readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array([1, 2, 3]) }),
      readImageRequest,
    } as never)
    expect(readImageRequest).not.toHaveBeenCalled()
    expect(imageBytes(payload.input)).toBe('data:image/png;base64,AQID'.length)
  })
})

describe('Images that together exceed the request budget (#213)', () => {
  // An 800 KB screenshot is a ~1.07 MB data URL, over the 1 MiB low mark the sticky budget trims to.
  const screenshot = 800_000

  it('keeps both of two 800 KB screenshots instead of omitting both', async () => {
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol',
      messages: [screenshotMessage('first', screenshot), screenshotMessage('second', screenshot)],
    } as unknown as MapperGenerateOptions, versionedAttachments(screenshot) as never)

    expect(omittedImages(payload.input)).toBe(0)
    expect(inputImages(payload.input)).toHaveLength(2)
    expect(imageBytes(payload.input)).toBeLessThanOrEqual(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
  })

  it('holds for two images a tool read, as a comparison reads them', async () => {
    const toolRound = (call: string, image: string) => [
      { id: 'a-' + call, role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: call, name: 'read_image', arguments: '{}' }] },
      {
        id: 't-' + call, role: 'user', source: { kind: 'tool' },
        content: [{
          type: 'tool-result', toolCallId: call, isError: false,
          content: [{ type: 'image', attachment: { attachmentId: image, mediaType: 'image/png', bytes: screenshot, width: 1920, height: 1080 } }],
        }],
      },
    ]
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol',
      messages: [
        { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'compare the two charts' }] },
        ...toolRound('call_1', 'chart-a'),
        ...toolRound('call_2', 'chart-b'),
      ],
    } as unknown as MapperGenerateOptions, versionedAttachments(screenshot) as never)

    expect(omittedImages(payload.input)).toBe(0)
    expect(inputImages(payload.input)).toHaveLength(2)
  })

  it('fits as many full-share images as the share promises', async () => {
    const messages = Array.from({ length: CODEX_REQUEST_IMAGE_SHARE }, (_, index) => screenshotMessage('shot' + index, screenshot))
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol', messages,
    } as unknown as MapperGenerateOptions, versionedAttachments(screenshot) as never)

    expect(omittedImages(payload.input)).toBe(0)
    expect(inputImages(payload.input)).toHaveLength(CODEX_REQUEST_IMAGE_SHARE)
  })

  it('always leaves the newest images in place when it trims', async () => {
    const messages = Array.from({ length: 9 }, (_, index) => screenshotMessage('shot' + index, screenshot))
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6-sol', messages,
    } as unknown as MapperGenerateOptions, versionedAttachments(screenshot) as never)

    expect(omittedImages(payload.input)).toBeGreaterThan(0)
    const last = payload.input.at(-1)!.content as Array<Record<string, unknown>>
    expect(last[0]!.type).toBe('input_image')
  })
})

describe('A dropped picture is remembered per occurrence', () => {
  const photo = 350_000
  const attachments = {
    readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(photo).fill(Number(ref.attachmentId.slice(5)) + 1) }),
  }
  const build = (messages: Array<Record<string, unknown>>, prior: ReadonlySet<string>, onDropped: (keys: ReadonlySet<string>) => void) =>
    buildResponsesPayload(
      { provider: 'codex-chatgpt', model: 'gpt-6-sol', messages } as unknown as MapperGenerateOptions,
      attachments as never,
      {}, null, false, null, undefined,
      { priorDroppedImageKeys: prior, onImageKeysDropped: onDropped },
    )
  // Six ~467 KB data URLs: 2.8 MB against the 2 MiB budget, each within its share.
  const six = () => Array.from({ length: 6 }, (_, index) => screenshotMessage('photo' + index, photo))

  it('sends a fresh read of a dropped picture while its earlier occurrence stays omitted', async () => {
    let dropped: ReadonlySet<string> = new Set()
    const first = await build(six(), new Set(), (keys) => { dropped = keys })
    expect(omittedImages(first.input)).toBe(4)

    const reread = screenshotMessage('reread', photo, 'photo0')
    let droppedAgain: ReadonlySet<string> | undefined
    const second = await build([...six(), reread], dropped, (keys) => { droppedAgain = keys })
    expect(droppedAgain).toBeUndefined()
    expect(omittedImages(second.input)).toBe(4)
    expect(inputImages(second.input)).toHaveLength(3)
    expect((second.input.at(-1)!.content as Array<Record<string, unknown>>)[0]!.type).toBe('input_image')
    // Everything the first request sent is sent again unchanged.
    expect(JSON.stringify(second.input.slice(0, first.input.length))).toBe(JSON.stringify(first.input))
  })

  it('tells the model a read brings the picture back', async () => {
    const first = await build(six(), new Set(), () => {})
    const texts = first.input.flatMap((item) => Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [])
      .filter((block) => block.type === 'input_text').map((block) => String(block.text))
    expect(texts).toHaveLength(4)
    for (const text of texts) {
      expect(text).toContain('read its file again')
      expect(text).not.toContain('will stay omitted')
    }
  })
})

describe('ResponsesClient sticky request image budget', () => {
  it('remembers omitted identities across turns and keeps them when the request shrinks', async () => {
    const tokenStore = new MemoryTokenStore()
    await tokenStore.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const bodies: Array<Record<string, unknown>> = []
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response: {} })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    })
    const client = new ResponsesClient(
      new OAuthService(tokenStore),
      { readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(300) }) } as never,
      { fetchFn: fetchFn as unknown as typeof fetch, maxImageBytes: () => 900 },
    )
    const message = (id: string) => ({
      id,
      role: 'user' as const,
      source: { kind: 'user' },
      content: [{
        type: 'image' as const,
        attachment: { attachmentId: id, mediaType: 'image/png', bytes: 300, width: 1, height: 1 },
      }],
    })
    const run = async (ids: string[]) => {
      for await (const _chunk of client.stream({
        provider: 'codex-chatgpt',
        model: 'gpt-6-sol',
        sessionId: 'codex-sticky-budget-test',
        messages: ids.map(message),
      } as unknown as GenerateOptions)) { /* consume */ }
    }
    await run(['a', 'b', 'c'])
    await run(['a', 'c'])
    const first = bodies[0]!.input as Array<Record<string, unknown>>
    const second = bodies[1]!.input as Array<Record<string, unknown>>
    expect(omittedImages(first)).toBe(2)
    expect(omittedImages(second)).toBe(1)
    expect(imageBytes(second)).toBeGreaterThan(0)
  })
})

describe('Codex request-path transport failures keep their cause', () => {
  async function failingClient(cause: unknown): Promise<ResponsesClient> {
    const store = new MemoryTokenStore()
    await store.save({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    })
    const fetchFn = vi.fn(async () => { throw cause })
    return new ResponsesClient(
      new OAuthService(store),
      { readImage: async () => { throw new Error('unused') } },
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
  }

  it('names the transport error instead of only saying the service was unreachable', async () => {
    // The exact shape from the issue: an HTTP/2 stream error whose message is
    // the only thing that distinguishes it from a dead network. DSH persists
    // only {message, code}, so the message is where the cause has to live.
    const cause = Object.assign(
      new Error('NGHTTP2_ENHANCE_YOUR_CALM'),
      { code: 'ERR_HTTP2_STREAM_ERROR' },
    )
    const client = await failingClient(cause)

    const failure = await collectFailure(async () => {
      for await (const _chunk of client.stream({
        provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }],
      } as unknown as GenerateOptions)) {   }
    })

    expect(failure.code).toBe('NETWORK')
    expect(failure.message).toContain('NGHTTP2_ENHANCE_YOUR_CALM')
    expect(failure.message).not.toBe('Codex could not be reached.')
  })

  it('still reports a cancellation as an abort rather than a transport fault', async () => {
    const controller = new AbortController()
    controller.abort()
    const client = await failingClient(new Error('ECONNRESET'))

    const failure = await collectRawFailure(async () => {
      for await (const _chunk of client.stream({
        provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
      } as unknown as GenerateOptions)) {   }
    })

    // A caller abort is a cancellation, not a transport fault: the signal's own
    // reason is rethrown untouched rather than being wrapped as NETWORK.
    expect((failure as { name?: string }).name).toBe('AbortError')
  })
})

async function collectRawFailure(run: () => Promise<void>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('the request was expected to fail')
}

async function collectFailure(run: () => Promise<void>): Promise<{ code: string; message: string }> {
  try {
    await run()
  } catch (error) {
    return error as { code: string; message: string }
  }
  throw new Error('the request was expected to fail')
}
