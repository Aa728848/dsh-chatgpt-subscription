/** Offline image-request projection and rollout-boundary tests for Doubao Work. */
import { describe, expect, it } from 'vitest'
import type { DoubaoWorkImageAttachment } from '../../../src/host/providers/doubao-work/image-upload.ts'
import { buildDoubaoWorkRequest } from '../../../src/host/providers/doubao-work/mapper.ts'
import { resolveDoubaoWorkModel } from '../../../src/host/providers/doubao-work/model-catalog.ts'

type BuilderOptions = Parameters<typeof buildDoubaoWorkRequest>[0]

const IMAGE_PAYLOAD = 'SYNTHETIC_IMAGE_BYTES_MUST_NOT_REACH_THE_PROMPT'

function imageBlock(payload = IMAGE_PAYLOAD): Record<string, unknown> {
  return {
    type: 'image',
    source: { type: 'base64', mediaType: 'image/png', data: payload },
  }
}

function attachment(identifier: string): DoubaoWorkImageAttachment {
  return {
    type: 1,
    identifier,
    image: {
      name: `${identifier}.png`,
      uri: `synthetic-bucket/${identifier}`,
      image_ori: {
        url: '',
        width: 320,
        height: 240,
        format: '',
        url_formats: {},
      },
    },
    parse_state: 0,
    review_state: 1,
    upload_status: 1,
    progress: 100,
    src: '',
  }
}

function generate(overrides: Record<string, unknown> = {}): BuilderOptions {
  return {
    model: 'deepseek-v4-1-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...overrides,
  } as unknown as BuilderOptions
}

function contentBlocks(built: ReturnType<typeof buildDoubaoWorkRequest>): Array<Record<string, any>> {
  return (built.body.messages as Array<Record<string, any>>)[0]!.content_block
}

describe('Doubao Work opt-in image request projection', () => {
  it('rejects every image by default and never enables attachments without the opt-in', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    expect(() => buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [imageBlock()] }],
    }), flash)).toThrow(/图片/)
    expect(() => buildDoubaoWorkRequest(generate({
      messages: [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [imageBlock()] }] }],
    }), flash)).toThrow(/图片/)

    const disabled = attachment('disabled-attachment')
    const built = buildDoubaoWorkRequest(generate(), flash, {
      allowImages: false,
      attachments: [disabled],
    })
    expect(contentBlocks(built)).toHaveLength(1)
    expect(JSON.stringify(built.body)).not.toContain(disabled.image.uri)
  })

  it('projects only visible text beside one ordered 10052 attachment block', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const uploaded = attachment('text-with-image')
    const built = buildDoubaoWorkRequest(generate({
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'describe this image' }, imageBlock()],
      }],
    }), flash, { allowImages: true, attachments: [uploaded] })

    expect(built.promptText).toBe('describe this image')
    const blocks = contentBlocks(built)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({
      block_type: 10_000,
      parent_id: '',
      meta_info: [],
      append_fields: [],
      content: { text_block: { text: 'describe this image', icon_url: '', icon_url_dark: '', summary: '' } },
    })
    expect(blocks[1]).toMatchObject({
      block_type: 10_052,
      parent_id: '',
      meta_info: [],
      append_fields: [],
    })
    expect(blocks[1]!.content).toEqual({ attachment_block: { attachments: [uploaded] } })
    expect(blocks[1]!.block_id).not.toBe(blocks[0]!.block_id)
    expect(blocks[1]!.block_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(JSON.stringify(built.body)).not.toContain(IMAGE_PAYLOAD)
  })

  it('keeps a text-only projection for a pure image message', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const uploaded = attachment('pure-image')
    const built = buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [imageBlock()] }],
    }), flash, { allowImages: true, attachments: [uploaded] })

    expect(built.promptText).toBe('[图片]')
    const blocks = contentBlocks(built)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]!.content.text_block.text).toBe('[图片]')
    expect(blocks[1]!.content.attachment_block.attachments).toEqual([uploaded])
    expect(JSON.stringify(built.body)).not.toContain(IMAGE_PAYLOAD)
  })

  it('forwards uploader objects with their exact fields and order', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const first = attachment('first-upload')
    const second = attachment('second-upload')
    const built = buildDoubaoWorkRequest(generate(), flash, {
      allowImages: true,
      attachments: [second, first],
    })
    const retry = buildDoubaoWorkRequest(generate(), flash, {
      allowImages: true,
      attachments: [second, first],
    }, 1_700_000_000_000)

    const forwarded = contentBlocks(built)[1]!.content.attachment_block.attachments as DoubaoWorkImageAttachment[]
    expect(forwarded).toEqual([second, first])
    expect(forwarded[0]).toBe(second)
    expect(forwarded[1]).toBe(first)
    expect(forwarded[0]).toMatchObject({
      type: 1,
      identifier: 'second-upload',
      image: { name: 'second-upload.png', uri: 'synthetic-bucket/second-upload' },
      parse_state: 0,
      review_state: 1,
      upload_status: 1,
      progress: 100,
      src: '',
    })
    expect(contentBlocks(retry)[1]!.block_id).not.toBe(contentBlocks(built)[1]!.block_id)
  })

  it('never infers an attachment from unknown image history', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const uploaded = attachment('explicit-upload')
    const unknown = {
      type: 'image',
      source: {
        type: 'attachment',
        attachmentId: 'unknown-attachment-id',
        uri: 'https://unknown.invalid/image',
      },
    }
    const unknownBlock = {
      type: 'attachment',
      attachment_id: 'unknown-block-id',
      uri: 'https://unknown.invalid/block',
    }
    const built = buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'only this text is visible' },
        unknown,
        unknownBlock,
      ] }],
    }), flash, { allowImages: true, attachments: [uploaded] })

    expect(built.promptText).toBe('only this text is visible')
    const blocks = contentBlocks(built)
    expect(blocks[1]!.content.attachment_block.attachments).toEqual([uploaded])
    const serialized = JSON.stringify(built.body)
    expect(serialized).not.toContain('unknown-attachment-id')
    expect(serialized).not.toContain('unknown-block-id')
    expect(serialized).not.toContain('unknown.invalid')
  })

  it('still enforces the explicit prompt budget after images are enabled', () => {
    const auto = resolveDoubaoWorkModel('auto')
    const uploaded = attachment('budget-image')
    let budgetError: unknown
    try {
      buildDoubaoWorkRequest(generate({
        messages: [{ role: 'user', content: [{ type: 'text', text: '字'.repeat(100_000) }] }],
      }), auto, { allowImages: true, attachments: [uploaded] })
    } catch (error) { budgetError = error }

    expect(budgetError).toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
    expect((budgetError as Error).message).toContain('95232')
  })

  it('keeps historical reasoning and compression out of opted-in image requests', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const reasoning = 'SYNTHETIC_HISTORY_REASONING_MUST_STAY_LOCAL'
    const built = buildDoubaoWorkRequest(generate({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'describe' }, imageBlock()] },
        { role: 'assistant', content: [
          { type: 'reasoning', text: reasoning },
          { type: 'text', text: 'visible answer' },
        ] },
      ],
    }), flash, { allowImages: true, attachments: [attachment('history-image')] })

    expect(built.promptText).toContain('describe')
    const serialized = JSON.stringify(built.body)
    expect(serialized).not.toContain(reasoning)
    expect(serialized).not.toContain('reasoning_content')
    expect(serialized).not.toContain('thinking_block')
    expect(serialized).not.toMatch(/gzip|zstd/i)
  })
})
