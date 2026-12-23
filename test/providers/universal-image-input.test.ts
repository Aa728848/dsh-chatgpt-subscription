import { describe, expect, it } from 'vitest'
import { withUniversalImageInput } from '../../src/host/common/model-input-modalities.ts'
import { appendImageRejectionGuidance, isExplicitImageRejection } from '../../src/host/common/image-input-guidance.ts'
import { collectRequestImageBlocks } from '../../src/host/common/request-images.ts'
import { classifyOpenAiChatFailure } from '../../src/host/providers/_openai-chat/mapper.ts'
import { classifyJsonOpenAiFailure } from '../../src/host/providers/_shared/openai-chat-compat-mapper.ts'
import { projectDshMessages } from '../../src/host/providers/copilot/mapper.ts'
import { inputModalitiesForEntry } from '../../src/host/providers/kimi-code/client.ts'
import { inputModalitiesFor as kimiStaticModalities } from '../../src/host/providers/kimi-code/types.ts'
import { codexModelSupportsImageInput } from '../../src/shared/model-catalog.ts'

describe('universal image-input boundary', () => {
  it('adds image without losing declared video or audio or duplicating entries', () => {
    expect(withUniversalImageInput(['text', 'video'])).toEqual(['text', 'video', 'image'])
    expect(withUniversalImageInput(['text', 'image', 'audio'])).toEqual(['text', 'image', 'audio'])
    expect(withUniversalImageInput(['text'])).toEqual(['text', 'image'])
    expect(withUniversalImageInput(undefined)).toEqual(['text', 'image'])
  })

  it('collects only images from deeply nested tool-result blocks', () => {
    const nested = [
      { type: 'text', text: 'outer' },
      { type: 'tool-result', content: [
        { type: 'image', attachment: { attachmentId: 'a' } },
        { type: 'tool-result', content: [{ type: 'image', attachment: { attachmentId: 'b' } }, { type: 'text', text: 'inside' }] },
      ] },
      { type: 'image', attachment: { attachmentId: 'c' } },
    ]
    expect(collectRequestImageBlocks(nested).map(block => (block.attachment as { attachmentId: string }).attachmentId)).toEqual(['a', 'b', 'c'])
  })

  it('Kimi live rows and unknown ids report image while preserving video', () => {
    const live = [{ id: 'text-only-row', inputModalities: ['text'] }] as never
    expect(inputModalitiesForEntry('text-only-row', live)).toEqual(['text', 'image'])
    expect(inputModalitiesForEntry('not-in-live', [])).toEqual(['text', 'image'])
    expect(kimiStaticModalities('unknown-kimi')).toEqual(['text', 'image'])
  })

  it('Codex treats unknown and legacy sparse rows as image-capable', () => {
    expect(codexModelSupportsImageInput('gpt-5.3-codex-spark')).toBe(true)
    expect(codexModelSupportsImageInput('future-live-model')).toBe(true)
  })
})

describe('Copilot attachment and tool-result image projection', () => {
  it('resolves durable attachments and lifts nested tool-result pixels after contiguous tool rows', () => {
    const resolved = new Map([
      ['img-user', { kind: 'inline' as const, mediaType: 'image/png', data: 'AQID' }],
      ['img-tool', { kind: 'inline' as const, mediaType: 'image/jpeg', data: 'BAUG' }],
    ])
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { attachmentId: 'img-user', name: 'u.png', mediaType: 'image/png' } }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_1', content: [
        { type: 'text', text: 'image bytes follow' },
        { type: 'image', attachment: { attachmentId: 'img-tool', name: 't.jpg', mediaType: 'image/jpeg' } },
      ] }] },
    ]
    const projected = projectDshMessages(messages, resolved as never)
    expect(projected[0]).toEqual({ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
    ] })
    expect(projected[1]).toMatchObject({ role: 'assistant', toolCalls: [{ id: 'call_1', name: 'read_image' }] })
    expect(projected[2]).toMatchObject({ role: 'tool', toolCallId: 'call_1', content: 'image bytes follow' })
    expect(projected[3]).toEqual({ role: 'user', content: [
      { type: 'text', text: 'Attached image(s) from tool result:' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BAUG' } },
    ] })
  })
})

describe('upstream image refusal guidance', () => {
  it('recognizes explicit modality refusals without misclassifying generic errors', () => {
    expect(isExplicitImageRejection(400, 'Invalid content type. image_url is only supported by certain models.')).toBe(true)
    expect(isExplicitImageRejection(415, 'multimodal input is not supported for this endpoint')).toBe(true)
    expect(isExplicitImageRejection(422, '{"error":{"message":"vision is not enabled for this model"}}')).toBe(true)
    expect(isExplicitImageRejection(400, '未知字段：图片输入不支持')).toBe(true)
    expect(isExplicitImageRejection(400, 'invalid model name')).toBe(false)
    expect(isExplicitImageRejection(400, 'unsupported parameter: temperature')).toBe(false)
    expect(isExplicitImageRejection(401, 'invalid image token credential')).toBe(false)
    expect(isExplicitImageRejection(500, 'image processor crashed')).toBe(false)
  })

  it('adds recovery steps to shared OpenAI-compatible classifiers while preserving ordinary errors', () => {
    const hint = 'Switch to a model or line that accepts images, or remove the image attachment(s) and retry.'
    const shared = classifyOpenAiChatFailure('Demo', 400, 'image input is not supported', false)
    expect(shared.message).toContain(hint)
    expect(shared.code).toBe('PROVIDER_ERROR')
    const compat = classifyJsonOpenAiFailure('Gateway', 415, '{"error":{"message":"unsupported image format modality"}}')
    expect(compat.message).toContain(hint)
    const ordinary = classifyOpenAiChatFailure('Demo', 400, 'invalid temperature parameter', false)
    expect(ordinary.message).not.toContain(hint)
    expect(ordinary.message).toBe('Demo: invalid temperature parameter')
    expect(appendImageRejectionGuidance('plain', 500, 'image not supported')).toBe('plain')
  })
})
