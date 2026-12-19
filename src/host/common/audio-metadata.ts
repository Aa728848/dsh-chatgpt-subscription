/** Bounded in-memory metadata/duration cache shared by admission and request budgeting. */

import type { AudioMetadata } from './audio-read.ts'

const MAX_REMEMBERED = 512
const metadata = new Map<string, AudioMetadata>()
const durations = new Map<string, number>()

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_REMEMBERED) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function rememberAudioMetadata(attachmentId: string, value: AudioMetadata): void {
  remember(metadata, attachmentId, value)
  rememberAudioDuration(attachmentId, value.duration_seconds)
}

export function recallAudioMetadata(attachmentId: string): AudioMetadata | undefined {
  return metadata.get(attachmentId)
}

export function rememberAudioDuration(attachmentId: string, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds <= 0) return
  remember(durations, attachmentId, seconds)
}

/** Carry a read summary's span onto the stored attachment before projection hides it. */
export function rememberAudioBlockDuration(block: unknown, seconds: number | undefined): void {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return
  const attachment = (block as { attachment?: { attachmentId?: unknown } } | null)?.attachment
  if (typeof attachment?.attachmentId === 'string') rememberAudioDuration(attachment.attachmentId, seconds)
}

export function recallAudioDuration(attachmentId: string): number | undefined {
  return durations.get(attachmentId)
}

export function forgetAudioMetadata(): void {
  metadata.clear()
  durations.clear()
}
