import { describe, expect, it, vi } from 'vitest'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'
import {
  MAX_REQUEST_IMAGE_BYTES,
  offloadOldestRequestImages,
  requestImageTarget,
  requestImageTargetWithinBudget,
  resolveRequestImages,
} from '../../src/host/common/request-images.ts'

const imageRef = {
  attachmentId: 'sha256:small-dimensions',
  mediaType: 'image/png',
  bytes: 2_000_000,
  width: 800,
  height: 600,
} as ImageAttachmentRef

function options(): GenerateOptions {
  return {
    provider: 'workbuddy-subscription',
    model: 'gpt-6.2-sol',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: imageRef }] }],
  } as GenerateOptions
}

describe('single-image request budget', () => {
  it('keeps dimensions and adds a byte target only when the stored image cannot fit alone', () => {
    expect(requestImageTarget(imageRef)).toBeUndefined()
    expect(requestImageTargetWithinBudget(imageRef, MAX_REQUEST_IMAGE_BYTES)).toEqual({
      width: 800,
      height: 600,
      maxPixels: 480_000,
      maxBytes: 562_500,
      maxImageBytes: 562_500,
      imageTargetBytes: 562_500,
    })
    expect(requestImageTargetWithinBudget({ ...imageRef, bytes: 1024 }, MAX_REQUEST_IMAGE_BYTES)).toBeUndefined()
  })

  it('resolves a byte-bounded version before applying the request budget', async () => {
    const version = new Uint8Array([1, 2, 3])
    const attachments = {
      readImage: vi.fn(),
      readImageRequest: vi.fn(async () => ({ mediaType: 'image/webp', data: version, width: 800, height: 600 })),
    }
    const images = await resolveRequestImages(options(), attachments as never, undefined, undefined, MAX_REQUEST_IMAGE_BYTES)
    expect(images.get(imageRef.attachmentId)).toEqual({ kind: 'inline', mediaType: 'image/webp', data: 'AQID' })
    expect(attachments.readImage).not.toHaveBeenCalled()
    expect(attachments.readImageRequest).toHaveBeenCalledWith(imageRef, expect.objectContaining({ width: 800, height: 600 }), undefined)
    expect(JSON.stringify(offloadOldestRequestImages(options(), MAX_REQUEST_IMAGE_BYTES, images))).not.toContain('image omitted')
  })

  it('falls back to the original so a failed projection keeps the old visible omission', async () => {
    const stored = new Uint8Array(1_200_000)
    const attachments = {
      readImage: vi.fn(async (ref: ImageAttachmentRef) => ({ ref, data: stored })),
      readImageRequest: vi.fn(async () => { throw new Error('projection unavailable') }),
    }
    const images = await resolveRequestImages(options(), attachments as never, undefined, undefined, MAX_REQUEST_IMAGE_BYTES)
    expect(images.get(imageRef.attachmentId)?.kind).toBe('inline')
    expect(attachments.readImage).toHaveBeenCalledOnce()
    const offloaded = offloadOldestRequestImages(options(), MAX_REQUEST_IMAGE_BYTES, images)
    expect(JSON.stringify(offloaded)).toContain('image omitted')
    expect(JSON.stringify(offloaded)).not.toContain('image unavailable')
  })
})
