/**
 * Short, stable ids for videos the conversation carries. The request builders
 * label each attached video with one, and the `video_read` tool (or the API's
 * own `video_id`) names it back; this map resolves the id to the DSH file.
 * Entries are re-learned whenever a request is built, so a restart only needs
 * the next request.
 */

import type { VideoAttachmentRef } from './video.ts'

const MAX_REMEMBERED = 512
const remembered = new Map<string, VideoAttachmentRef>()

export function videoIdFor(attachmentId: string): string {
  return 'video-' + attachmentId.replace(/^[a-z0-9]+:/i, '').replace(/[^a-z0-9]/gi, '').slice(0, 16)
}

/** Record a conversation video and return the id its label carries. */
export function rememberVideo(ref: VideoAttachmentRef): string {
  const id = videoIdFor(ref.attachmentId)
  remembered.delete(id)
  remembered.set(id, ref)
  while (remembered.size > MAX_REMEMBERED) {
    const oldest = remembered.keys().next().value
    if (oldest === undefined) break
    remembered.delete(oldest)
  }
  return id
}

export function recallVideo(id: string): VideoAttachmentRef | undefined {
  return remembered.get(id.trim())
}

/** Test seam. */
export function forgetVideos(): void {
  remembered.clear()
}
