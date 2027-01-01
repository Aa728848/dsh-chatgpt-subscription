/**
 * `code_run` 折叠态图片缩略图提取与 DSH >=0.4.1-alpha.2 内联预览探测。
 * 绝不声明 `tool.call.images` 子槽位（官方 `read-image-toolview` 独占）。
 */

export interface PreviewImageAttachment {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

export interface PreviewImageRemote {
  readonly url: string
  readonly name?: string
  readonly href?: string
}

export type CodeRunPreviewImage =
  | { readonly attachment: PreviewImageAttachment }
  | { readonly remote: PreviewImageRemote }

const MAX_SCAN_DEPTH = 8
const MAX_SCAN_NODES = 256
const MAX_PREVIEW_IMAGES = 16
const SUPPORTED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

type LoaderRequire = (specifier: string) => unknown

/**
 * 探测宿主是否支持 `inline` 布局与 `remote` 图片源（DSH >=0.4.1-alpha.2 与 `webImagePreviews` 同步新增）。
 * 在 <=0.4.1-alpha.1 宿主上必须返回 `false`，避免旧 `MessageImage` 撑爆折叠行或读取 `preview.url` 崩溃。
 */
export function supportsInlinePreviewImages(): boolean {
  try {
    const loader = (globalThis as {
      __ModuleLoader__?: { require?: LoaderRequire; get?: (id: string) => unknown }
    }).__ModuleLoader__
    const candidate = loader?.require?.('@deepseek-ai/dsh-client-ui-primitives/client')
      ?? loader?.get?.('@deepseek-ai/dsh-client-ui-primitives/client')
    if (typeof candidate !== 'object' || candidate === null) return false
    return typeof (candidate as { webImagePreviews?: unknown }).webImagePreviews === 'function'
  } catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

function safeHttpUrl(value: unknown): { url: string; hostname: string } | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return { url: parsed.toString(), hostname: parsed.hostname }
  } catch {
    return null
  }
}

function readAttachmentImage(item: unknown): CodeRunPreviewImage | null {
  const entry = asRecord(item)
  if (entry?.['type'] !== 'image') return null
  const att = asRecord(entry['attachment'])
  if (att === null) return null
  const attachmentId = typeof att['attachmentId'] === 'string' ? att['attachmentId'].trim() : ''
  const mediaType = typeof att['mediaType'] === 'string' ? att['mediaType'].trim().toLowerCase() : ''
  const bytes = positiveInt(att['bytes'])
  const width = positiveInt(att['width'])
  const height = positiveInt(att['height'])
  if (attachmentId === '' || !SUPPORTED_IMAGE_MIME.has(mediaType) || bytes === null || width === null || height === null) {
    return null
  }
  const name = typeof att['name'] === 'string' && att['name'].trim() !== '' ? att['name'].trim() : undefined
  return {
    attachment: {
      attachmentId,
      mediaType,
      bytes,
      width,
      height,
      ...(name !== undefined ? { name } : {}),
    },
  }
}

function collectRemoteImages(node: Record<string, unknown>, out: CodeRunPreviewImage[], seen: Set<string>): void {
  const meta = asRecord(node['meta'])
  const sources = meta?.['sources']
  if (!Array.isArray(sources)) return
  for (const raw of sources) {
    if (out.length >= MAX_PREVIEW_IMAGES) return
    const source = asRecord(raw)
    if (source === null) continue
    const image = asRecord(source['image'])
    if (image === null) continue
    const thumb = safeHttpUrl(image['thumbnailUrl'])
    const full = safeHttpUrl(image['url'])
    const chosen = thumb ?? full
    if (chosen === null) continue
    const key = `remote:${chosen.url}`
    if (seen.has(key)) continue
    seen.add(key)
    const href = safeHttpUrl(source['url'])
    const alt = typeof image['alt'] === 'string' && image['alt'].trim() !== '' ? image['alt'].trim() : undefined
    const title = typeof source['title'] === 'string' && source['title'].trim() !== '' ? source['title'].trim() : undefined
    const name = alt ?? title ?? (chosen.hostname !== '' ? chosen.hostname : undefined)
    out.push({
      remote: {
        url: chosen.url,
        ...(name !== undefined ? { name } : {}),
        ...(href !== null ? { href: href.url } : {}),
      },
    })
  }
}

/** 从 `code_run` 子调用树有界提取本地附件图与 `web_search` 远程图片。 */
export function extractCodeRunPreviewImages(block: unknown): readonly CodeRunPreviewImage[] {
  const root = asRecord(block)
  const initial = root?.['subCalls']
  if (!Array.isArray(initial) || initial.length === 0) return []

  const results: CodeRunPreviewImage[] = []
  const seen = new Set<string>()
  const stack: Array<{ node: unknown; depth: number }> = []
  for (let i = initial.length - 1; i >= 0; i -= 1) {
    stack.push({ node: initial[i], depth: 1 })
  }

  let visited = 0
  while (stack.length > 0 && visited < MAX_SCAN_NODES && results.length < MAX_PREVIEW_IMAGES) {
    const current = stack.pop()!
    visited += 1
    const node = asRecord(current.node)
    if (node === null || node['isError'] === true) continue

    const content = node['content']
    if (Array.isArray(content)) {
      for (const item of content) {
        if (results.length >= MAX_PREVIEW_IMAGES) break
        const image = readAttachmentImage(item)
        if (image === null) continue
        const key = 'attachment' in image ? `att:${image.attachment.attachmentId}` : ''
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        results.push(image)
      }
    }

    const call = asRecord(node['call'])
    const callName = typeof call?.['name'] === 'string'
      ? call['name']
      : (typeof node['name'] === 'string' ? node['name'] : '')
    if (callName === 'web_search') {
      collectRemoteImages(node, results, seen)
    }

    if (current.depth < MAX_SCAN_DEPTH && Array.isArray(node['subCalls'])) {
      for (let i = node['subCalls'].length - 1; i >= 0; i -= 1) {
        stack.push({ node: node['subCalls'][i], depth: current.depth + 1 })
      }
    }
  }

  return results
}
