/** Short, stable ids for audio files the model reads on demand. */

import type { AudioAttachmentRef } from './audio.ts'

const MAX_REMEMBERED = 512
const remembered = new Map<string, AudioAttachmentRef>()

export function audioIdFor(attachmentId: string): string {
  return 'audio-' + attachmentId.replace(/^[a-z0-9]+:/i, '').replace(/[^a-z0-9]/gi, '').slice(0, 16)
}

export function rememberAudio(ref: AudioAttachmentRef): string {
  const id = audioIdFor(ref.attachmentId)
  remembered.delete(id)
  remembered.set(id, ref)
  while (remembered.size > MAX_REMEMBERED) {
    const oldest = remembered.keys().next().value
    if (oldest === undefined) break
    remembered.delete(oldest)
  }
  return id
}

export function recallAudio(id: string): AudioAttachmentRef | undefined {
  return remembered.get(id.trim())
}

export function forgetAudios(): void {
  remembered.clear()
}
