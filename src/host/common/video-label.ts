/**
 * How a conversation video appears to a model that reads it through the
 * `video_read` tool: a label carrying the id the tool takes. The video itself
 * is never inlined.
 */

import { isRecord } from './json-utils.ts'
import { rememberVideo } from './video-ids.ts'
import { VIDEO_READ_TOOL_NAME } from './video-read-tool.ts'
import type { VideoAttachmentRef } from './video.ts'

export interface VideoLabelState {
  readonly accepted: boolean
  /** Labels count the videos actually offered, in request order. */
  labelled: number
}

export function createVideoLabelState(accepted: boolean): VideoLabelState {
  return { accepted, labelled: 0 }
}

/** A composer video DSH stores, as the native video admission records it. */
export function nativeVideoRefOf(block: Record<string, unknown>): VideoAttachmentRef | undefined {
  const attachment = block.attachment
  if (!isRecord(attachment) || typeof attachment.attachmentId !== 'string' || attachment.origin !== 'dsh-file') return undefined
  return attachment as unknown as VideoAttachmentRef
}

function quoted(name: string): string {
  return name.replace(/["\r\n]/g, "'")
}

export function videoLabelText(block: Record<string, unknown>, state: VideoLabelState): string {
  const ref = nativeVideoRefOf(block)
  const attachment = isRecord(block.attachment) ? block.attachment : {}
  const name = typeof attachment.name === 'string' && attachment.name !== ''
    ? attachment.name
    : typeof attachment.attachmentId === 'string' ? attachment.attachmentId : 'video'
  if (!state.accepted || ref === undefined) {
    return '[video omitted: ' + name + ' - the selected model cannot inspect video on this route]'
  }
  const id = rememberVideo(ref)
  state.labelled += 1
  return '<video name=[Video #' + state.labelled + '] id="' + id + '" file="' + quoted(name) + '">\n'
    + 'This video is not sent inline. Inspect it with the ' + VIDEO_READ_TOOL_NAME + ' tool: call it with video="' + id
    + '" and metadata_only=true first, then read time ranges as frames, adding "audio" to the modalities to hear them.\n'
    + '</video>'
}
