import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions as MapperGenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  buildResponsesPayload,
  maxRequestImageBytes,
  offloadOldestInputImages,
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

describe('offloadOldestInputImages', () => {
  it('leaves a request that fits untouched', () => {
    const input = [imageItem(100), imageItem(100)]
    expect(offloadOldestInputImages(input, 1000)).toBe(0)
    expect(omittedImages(input)).toBe(0)
  })

  it('replaces oldest-first until the request fits its budget', () => {
    // Three 400-byte images against a 1000-byte budget: dropping the oldest one
    // alone leaves 800, which fits — so exactly one goes.
    const input = [imageItem(400), imageItem(400), imageItem(400)]
    expect(offloadOldestInputImages(input, 1000)).toBe(1)

    const kept = input.flatMap((item) => item.content as Array<Record<string, unknown>>)
      .filter((block) => block.type === 'input_image')
    expect(kept).toHaveLength(2)
    // The two NEWEST survive: the placeholder lands on the first occurrence.
    const first = (input[0]!.content as Array<Record<string, unknown>>)[0]!
    expect(first.type).toBe('input_text')
    expect(String(first.text)).toContain('[image omitted')
  })

  it('keeps dropping while the total is still over budget', () => {
    const input = [imageItem(600), imageItem(600), imageItem(600)]
    expect(offloadOldestInputImages(input, 700)).toBe(2)
    expect(imageBytes(input)).toBeLessThanOrEqual(700)
    expect(omittedImages(input)).toBe(2)
  })

  it('bounds every image form, including ones the message-level pass cannot see', () => {
    // The reporter's tool-read images become top-level input_image items while
    // the payload is built, so the message-level shared offload never sees them.
    // This asserts the budget applies to the BUILT input for that reason.
    const input = [
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'B'.repeat(300) }] },
      { role: 'user', content: [{ type: 'input_text', text: '![图片](/describe-image/raw/sha256:abc)' }] },
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'C'.repeat(300) }] },
    ]
    expect(offloadOldestInputImages(input, 500)).toBe(1)
    expect(imageBytes(input)).toBeLessThanOrEqual(500)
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
})

describe('An image that alone exceeds the request budget', () => {
  // Raw bytes whose data URL (~2.4 MB) is over the 2 MiB budget on its own.
  const oversized = 1_800_000
  const options = (width = 1992, height = 778) => ({
    provider: 'codex-chatgpt', model: 'gpt-6-sol', messages: [{
      id: 'm1', role: 'user', source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'big', mediaType: 'image/png', bytes: oversized, width, height } }],
    }],
  }) as unknown as MapperGenerateOptions
  const readImage = async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(oversized) })

  it('is sent as a byte-bounded request version instead of being omitted', async () => {
    const targets: Array<Record<string, number>> = []
    const payload = await buildResponsesPayload(options(), {
      readImage,
      readImageRequest: async (_ref: unknown, target: Record<string, number>) => {
        targets.push(target)
        return { mediaType: 'image/webp', data: new Uint8Array(400_000), width: target.width, height: target.height }
      },
    } as never)

    expect(omittedImages(payload.input)).toBe(0)
    expect(imageBytes(payload.input)).toBeLessThanOrEqual(DEFAULT_MAX_REQUEST_IMAGE_BYTES / 2)
    // Same dimensions; only the bytes are bounded, to half the budget once base64-encoded.
    expect(targets).toEqual([expect.objectContaining({
      width: 1992,
      height: 778,
      maxImageBytes: DEFAULT_MAX_REQUEST_IMAGE_BYTES * 3 / 8,
      imageTargetBytes: DEFAULT_MAX_REQUEST_IMAGE_BYTES * 3 / 8,
    })])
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

  it('caps the long edge where the API would scale the image anyway', async () => {
    const targets: Array<Record<string, number>> = []
    await buildResponsesPayload(options(4096, 1024), {
      readImage,
      readImageRequest: async (_ref: unknown, target: Record<string, number>) => {
        targets.push(target)
        return { mediaType: 'image/webp', data: new Uint8Array(1_000), width: target.width, height: target.height }
      },
    } as never)
    expect(targets).toEqual([expect.objectContaining({ width: 2048, height: 512 })])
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
