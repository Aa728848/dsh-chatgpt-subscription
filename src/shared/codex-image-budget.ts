/**
 * Shared image-budget facts for the Codex line. The budget counts base64 image
 * payload only; the default sized for the commonly measured HTTP/2 band, while
 * a deployment override and the line setting can raise or lower it.
 */

export const DEFAULT_CODEX_MAX_IMAGE_BYTES = 2 * 1024 * 1024

/** GPT high-detail preprocessing caps the long edge at 2048 px. */
export const CODEX_IMAGE_MAX_EDGE = 2048

/** High-detail preprocessing also caps the patch grid; one patch is 32 px. */
export const CODEX_IMAGE_PATCH_SIZE = 32
export const CODEX_IMAGE_MAX_PATCHES = 2500

/**
 * The official client's original-detail limits. Its unified image budget (stable, on by default)
 * prepares every image a Responses Lite model receives to these limits rather than to high detail.
 */
export const CODEX_ORIGINAL_IMAGE_MAX_EDGE = 6000
export const CODEX_ORIGINAL_IMAGE_MAX_PATCHES = 10_000

/**
 * How many images the request budget always holds at once: each image is prepared to at most
 * this share of it. Below the low mark the sticky budget trims to (half the budget), so the
 * newest images always survive a trim.
 */
export const CODEX_REQUEST_IMAGE_SHARE = 4

/** Reject values that would make the byte budget meaningless or unsafe to compare. */
export function isCodexImageByteBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
