/**
 * MiniMax video vocabulary; block type and media list are shared with the Kimi line, byte budget and model facts are MiniMax own.
 */

import { VIDEO_MEDIA_TYPES, type VideoOmissionReason } from '../../common/video.ts'

export { VIDEO_MEDIA_TYPES, type VideoOmissionReason }

/**
 * Deterministic text replacing a video the request cannot carry; the model is told why instead of seeing an empty message.
 */
export function videoOmissionText(reason: VideoOmissionReason, label?: string): string {
  const subject = label === undefined || label === '' ? 'the attached video' : label
  switch (reason) {
    case 'unsupported-model':
      return '[video omitted: ' + subject + ' cannot be sent because the selected MiniMax model does not accept video input; switch to MiniMax-M3 or MiniMax-M3.1-Flash, or ask the user to describe the video.]'
    case 'unsupported-container':
      return '[video omitted: ' + subject + ' uses a container the MiniMax coding endpoint does not accept; supported formats are ' + VIDEO_MEDIA_TYPES.join(', ') + '.]'
    case 'unreadable':
      return '[video omitted: ' + subject + ' could not be read from storage; ask the user to attach it again if its contents are needed.]'
    case 'unsupported-wire':
      return '[video omitted: ' + subject + ' cannot be sent on the Anthropic Messages protocol, which documents no video content part. MiniMax video input is an OpenAI-surface feature; ask the user to describe the video.]'
  }
}
