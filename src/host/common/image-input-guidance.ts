/**
 * Turn an upstream image-modality refusal into an actionable user-facing error without
 * pretending the local client classified the model as text-only. Ordinary request errors
 * and context-window failures are left byte-for-byte unchanged.
 */

const REJECTION_STATUSES = new Set([400, 415, 422])
const IMAGE_TERM = /\bimages?\b|\bvision\b|\bmultimodal\b|\bimage url\b|\bimage input\b|图片|图像|视觉|多模态/
const REJECTION_TERM = /\bnot\s+(?:support(?:ed)?|accept(?:ed)?|allow(?:ed)?|enabled?|available)\b|\bunsupported\b|\bdoes\s+not\s+(?:support|accept|allow)\b|\bdoesn['’]?t\s+(?:support|accept|allow)\b|\bcannot\s+(?:accept|process|use)\b|\bcan['’]?t\s+(?:accept|process|use)\b|\bonly\s+support(?:s|ed)?\b|\bnot\s+allowed\b|\bdisallowed\b|\bunknown\s+(?:content\s+)?type\b|\binvalid\s+(?:content\s+)?type\b|\bno\s+support\b|不支持|不允许|无法处理|无效/

/** Whether an upstream 400/415/422 explicitly identifies image/vision input as the refusal reason. */
export function isExplicitImageRejection(status: number, detail: string): boolean {
  if (!REJECTION_STATUSES.has(status)) return false
  const normalized = detail.replace(/[_\-]+/g, ' ').toLowerCase()
  return IMAGE_TERM.test(normalized) && REJECTION_TERM.test(normalized)
}

/** Append concrete recovery steps when the upstream itself refused image input. */
export function appendImageRejectionGuidance(message: string, status: number, detail: string): string {
  if (!isExplicitImageRejection(status, detail)) return message
  return message + ' The upstream endpoint rejected image input for this model or line. Switch to a model or line that accepts images, or remove the image attachment(s) and retry.'
}
