// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CodeRunToolView } from '../../src/client/features/codemode/CodeRunToolView.tsx'
import {
  extractCodeRunPreviewImages,
  supportsInlinePreviewImages,
} from '../../src/client/features/codemode/code-run-images.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const VALID_ATT = {
  attachmentId: 'att-1',
  mediaType: 'image/png',
  bytes: 1280,
  width: 640,
  height: 480,
  name: 'shot.png',
}

describe('code_run 折叠行内联图片缩略图预览', () => {
  let container: HTMLDivElement
  let root: Root
  let originalLoader: unknown

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    originalLoader = (globalThis as { __ModuleLoader__?: unknown }).__ModuleLoader__
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
    if (originalLoader === undefined) {
      delete (globalThis as { __ModuleLoader__?: unknown }).__ModuleLoader__
    } else {
      (globalThis as { __ModuleLoader__?: unknown }).__ModuleLoader__ = originalLoader
    }
  })

  it('提取本地附件图与合法 http/https 远程搜索图，并过滤非法协议与错误子调用', () => {
    const images = extractCodeRunPreviewImages({
      subCalls: [
        {
          call: { name: 'read_image' },
          content: [
            { type: 'image', attachment: VALID_ATT },
            { type: 'image', attachment: { ...VALID_ATT, attachmentId: 'att-dup', bytes: -1 } },
            { type: 'image', attachment: VALID_ATT },
          ],
        },
        {
          call: { name: 'web_search' },
          meta: {
            sources: [
              {
                title: 'Safe photo',
                url: 'https://example.com/page',
                image: {
                  url: 'https://cdn.example.com/full.png',
                  thumbnailUrl: 'https://cdn.example.com/thumb.png',
                },
              },
              {
                title: 'JS scheme',
                url: 'javascript:alert(1)',
                image: { url: 'javascript:alert(1)' },
              },
              {
                title: 'Data scheme',
                image: { url: 'data:image/png;base64,AAAA' },
              },
              {
                title: 'File scheme',
                image: { url: 'file:///etc/passwd' },
              },
            ],
          },
        },
        {
          isError: true,
          call: { name: 'read_image' },
          content: [{ type: 'image', attachment: { ...VALID_ATT, attachmentId: 'att-err' } }],
        },
      ],
    })

    expect(images).toEqual([
      { attachment: VALID_ATT },
      {
        remote: {
          url: 'https://cdn.example.com/thumb.png',
          name: 'Safe photo',
          href: 'https://example.com/page',
        },
      },
    ])
  })

  it('对深层嵌套和超量子调用施加有界上限', () => {
    let deep: Record<string, unknown> = {
      content: [{ type: 'image', attachment: { ...VALID_ATT, attachmentId: 'too-deep' } }],
    }
    for (let i = 0; i < 12; i += 1) deep = { subCalls: [deep] }
    expect(extractCodeRunPreviewImages(deep)).toEqual([])

    const many = Array.from({ length: 40 }, (_, i) => ({
      content: [{ type: 'image', attachment: { ...VALID_ATT, attachmentId: `att-${i}` } }],
    }))
    expect(extractCodeRunPreviewImages({ subCalls: many })).toHaveLength(16)
  })

  it('以 ui-primitives.webImagePreviews 作为 0.4.1-alpha.2 内联预览能力探针', () => {
    delete (globalThis as { __ModuleLoader__?: unknown }).__ModuleLoader__
    expect(supportsInlinePreviewImages()).toBe(false)

    ;(globalThis as { __ModuleLoader__?: unknown }).__ModuleLoader__ = {
      require: (spec: string) => spec === '@deepseek-ai/dsh-client-ui-primitives/client' ? {} : null,
    }
    expect(supportsInlinePreviewImages()).toBe(false)

    ;(globalThis as { __ModuleLoader__?: unknown }).__ModuleLoader__ = {
      require: (spec: string) => spec === '@deepseek-ai/dsh-client-ui-primitives/client'
        ? { webImagePreviews: () => [] }
        : null,
    }
    expect(supportsInlinePreviewImages()).toBe(true)
  })

  it('折叠且新宿主支持时渲染 inline 缩略图，展开、错误态或旧宿主时不调用 factory', () => {
    const loadImage = vi.fn(async () => 'blob:mock')
    const renderFactorySlot = vi.fn(() => createElement('span', { 'data-testid': 'thumb-strip' }, 'thumb'))
    const block = {
      callId: 'c1',
      kind: 'tool-result',
      isError: false,
      call: { name: 'code_run', argsRaw: JSON.stringify({ code: 'return 1', description: '检查截图' }) },
      content: [{ type: 'text', text: 'ok' }],
      subCalls: [{ call: { name: 'read_image' }, content: [{ type: 'image', attachment: VALID_ATT }] }],
    }

    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'c1',
        phase: 'result',
        block,
        supportsInlineImages: true,
        renderFactorySlot,
        loadImage,
      }))
    })
    expect(container.querySelector('[data-testid="thumb-strip"]')).not.toBeNull()
    expect(renderFactorySlot).toHaveBeenCalledWith('conversation.images.content', {
      images: [{ attachment: VALID_ATT }],
      loadImage,
      align: 'start',
      inline: true,
    })

    renderFactorySlot.mockClear()
    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'c1',
        phase: 'result',
        block,
        supportsInlineImages: false,
        renderFactorySlot,
        loadImage,
      }))
    })
    expect(renderFactorySlot).not.toHaveBeenCalled()

    renderFactorySlot.mockClear()
    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'c1',
        phase: 'result',
        block: { ...block, isError: true },
        supportsInlineImages: true,
        renderFactorySlot,
        loadImage,
      }))
    })
    expect(renderFactorySlot).not.toHaveBeenCalled()
  })
})
