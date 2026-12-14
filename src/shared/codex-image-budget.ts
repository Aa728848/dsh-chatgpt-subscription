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

/** Reject values that would make the byte budget meaningless or unsafe to compare. */
export function isCodexImageByteBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
