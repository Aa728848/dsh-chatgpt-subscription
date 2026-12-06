
import fs from 'node:fs/promises'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/**
 * Raised when an ISO BMFF container has no readable duration.
 */
export class IsoBmffDurationError extends HarnessError {
  constructor(message: string, code: string) {
    super(message, code)
    this.name = 'IsoBmffDurationError'
  }
}

/** Bytes of a box header before its payload: a 32-bit size and a four-letter type. */
const BOX_HEADER_BYTES = 8
/** Bytes of a LARGE box header: `size == 1` moves the size into a 64-bit field. */
const BOX_LARGE_HEADER_BYTES = 16

/**
 * Enough bytes for either `mvhd` version: 32 for version 1, 20 for version 0.
 */
const MVHD_MAX_READ_BYTES = 32
/** Shortest version 0 `mvhd` payload that still contains a duration. */
const MVHD_V0_MIN_BYTES = 20
/** Shortest version 1 `mvhd` payload that still contains a duration. */
const MVHD_V1_MIN_BYTES = 32

/**
 * Real first-box types that identify ISO BMFF; printable bytes alone would accept WebM, PNG or text.
 */
const ISO_BMFF_LEADING_BOX_TYPES: readonly string[] = [
  'ftyp', 'styp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'uuid',
]

/** One parsed box header. */
interface BoxHeader {
  /** The four-character box type, as ASCII. */
  readonly type: string
  /** Offset of the header's first byte. */
  readonly start: number
  /** Offset of the first payload byte. */
  readonly payloadStart: number
  /** Offset one past the box's last byte. */
  readonly end: number
}

/** Read exactly `length` bytes at `position`, or fewer at end of file. */
type ReadAt = (position: number, length: number) => Promise<Uint8Array>

/** Four bytes as ASCII, whatever they happen to be. */
function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let text = ''
  for (let index = offset; index < offset + length && index < bytes.length; index += 1) {
    text += String.fromCharCode(bytes[index] ?? 0)
  }
  return text
}

/** Whether four bytes look like a box type at all: printable ASCII, no control bytes. */
function isPrintableBoxType(type: string): boolean {
  return type.length === 4 && Array.from(type).every(char => {
    const code = char.charCodeAt(0)
    return code >= 0x20 && code <= 0x7e
  })
}

/** A big-endian reader over one small slice. */
function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/**
 * Parse one box header, handling 32-bit, 64-bit and run-to-container size spellings.
 * @throws IsoBmffDurationError for an invalid or truncated header.
 */
async function readBoxHeader(
  readAt: ReadAt,
  offset: number,
  limit: number,
  what: string,
): Promise<BoxHeader> {
  const head = await readAt(offset, BOX_HEADER_BYTES)
  if (head.length < BOX_HEADER_BYTES) {
    throw new IsoBmffDurationError(
      'cannot read the video duration: ' + what + ' ends after only ' + head.length + ' byte(s) at offset '
      + offset + ', which is too short to hold a box header. This file is truncated or is not an mp4/mov '
      + 'container.',
      'MINIMAX_VIDEO_NOT_ISO_BMFF',
    )
  }
  const headView = viewOf(head)
  const declared = headView.getUint32(0)
  const type = asciiAt(head, 4, 4)
  if (!isPrintableBoxType(type)) {
    throw new IsoBmffDurationError(
      'cannot read the video duration: the four bytes at offset ' + (offset + 4) + ' of ' + what + ' are not a '
      + 'box type (' + JSON.stringify(type) + '), so this is not an ISO BMFF (mp4/mov) file and it has no '
      + 'moov/mvhd to read a length from.',
      'MINIMAX_VIDEO_NOT_ISO_BMFF',
    )
  }

  let payloadStart = offset + BOX_HEADER_BYTES
  let boxEnd: number
  if (declared === 1) {
    const large = await readAt(offset + BOX_HEADER_BYTES, 8)
    if (large.length < 8) {
      throw new IsoBmffDurationError(
        'cannot read the video duration: the large-size box "' + type + '" at offset ' + offset + ' of ' + what
        + ' declares a 64-bit size but the file ends before that field does.',
        'MINIMAX_VIDEO_NOT_ISO_BMFF',
      )
    }
    payloadStart = offset + BOX_LARGE_HEADER_BYTES
    boxEnd = offset + Number(viewOf(large).getBigUint64(0))
  } else if (declared === 0) {
    // "Runs to the end of the container" - legal only for the last box.
    boxEnd = limit
  } else {
    boxEnd = offset + declared
  }

  if (boxEnd < payloadStart) {
    throw new IsoBmffDurationError(
      'cannot read the video duration: the box "' + type + '" at offset ' + offset + ' of ' + what + ' declares a '
      + 'size of ' + (boxEnd - offset) + ' byte(s), which is smaller than its own header. The container is corrupt.',
      'MINIMAX_VIDEO_NOT_ISO_BMFF',
    )
  }
  if (boxEnd > limit) {
    throw new IsoBmffDurationError(
      'cannot read the video duration: the box "' + type + '" at offset ' + offset + ' of ' + what + ' declares '
      + 'that it ends at ' + boxEnd + ', past the end of the container at ' + limit + '. This file is truncated.',
      'MINIMAX_VIDEO_NOT_ISO_BMFF',
    )
  }
  return { type, start: offset, payloadStart, end: boxEnd }
}

/**
 * Read duration from version 0 (32-bit) or version 1 (64-bit) `mvhd`; version 0 misreads v1.
 * @throws IsoBmffDurationError for truncation, unknown version, zero timescale or unknown duration.
 */
function durationFromMvhd(payload: Uint8Array): number {
  if (payload.length === 0) {
    throw new IsoBmffDurationError(
      'cannot read the video duration: the mvhd box is empty.',
      'MINIMAX_VIDEO_DURATION_UNREADABLE',
    )
  }
  const view = viewOf(payload)
  const version = payload[0] ?? 0
  let timescale: number
  let duration: number
  if (version === 0) {
    if (payload.length < MVHD_V0_MIN_BYTES) {
      throw new IsoBmffDurationError(
        'cannot read the video duration: the version 0 mvhd payload is ' + payload.length + ' byte(s), and it '
        + 'needs at least ' + MVHD_V0_MIN_BYTES + ' to reach the timescale and duration fields.',
        'MINIMAX_VIDEO_DURATION_UNREADABLE',
      )
    }
    timescale = view.getUint32(12)
    duration = view.getUint32(16)
    // All bits set is the format's "unknown" sentinel, not a real length.
    if (duration === 0xffffffff) {
      throw new IsoBmffDurationError(
        'cannot read the video duration: the mvhd box records its duration as 0xFFFFFFFF, which ISO BMFF defines '
        + 'as "unknown". The file plays, but the container does not state how long it is.',
        'MINIMAX_VIDEO_DURATION_UNREADABLE',
      )
    }
  } else if (version === 1) {
    if (payload.length < MVHD_V1_MIN_BYTES) {
      throw new IsoBmffDurationError(
        'cannot read the video duration: the version 1 mvhd payload is ' + payload.length + ' byte(s), and it '
        + 'needs at least ' + MVHD_V1_MIN_BYTES + ' to reach the 64-bit timescale and duration fields.',
        'MINIMAX_VIDEO_DURATION_UNREADABLE',
      )
    }
    timescale = view.getUint32(20)
    const wide = view.getBigUint64(24)
    if (wide === 0xffffffffffffffffn) {
      throw new IsoBmffDurationError(
        'cannot read the video duration: the version 1 mvhd box records its duration as all-ones, which ISO BMFF '
        + 'defines as "unknown". The file plays, but the container does not state how long it is.',
        'MINIMAX_VIDEO_DURATION_UNREADABLE',
      )
    }
    // A duration this large is already beyond every limit this route applies to
    // a reference clip; Number() is exact enough for the seconds it divides into.
    duration = Number(wide)
  } else {
    throw new IsoBmffDurationError(
      'cannot read the video duration: the mvhd box declares version ' + version + ', and only versions 0 and 1 '
      + 'define where the timescale and duration fields sit. Nothing is guessed here, because reading a version '
      + '1 payload with version 0 offsets yields a plausible but wrong length.',
      'MINIMAX_VIDEO_DURATION_UNREADABLE',
    )
  }
  if (timescale === 0) {
    throw new IsoBmffDurationError(
      'cannot read the video duration: the mvhd box declares a timescale of 0, so its duration field cannot be '
      + 'converted into seconds.',
      'MINIMAX_VIDEO_DURATION_UNREADABLE',
    )
  }
  return duration / timescale
}

/**
 * Walk top-level boxes to `moov`, then its children to `mvhd`; `mdat` and `trak` are skipped by size.
 * Works for faststart and trailing-`moov` files without decoding a frame.
 */
export async function readIsoBmffDurationSeconds(filePath: string): Promise<number> {
  const handle = await fs.open(filePath, 'r').catch((error: unknown) => {
    throw new IsoBmffDurationError(
      'cannot read the video duration: ' + filePath + ' could not be opened ('
      + (error instanceof Error ? error.message : String(error)) + ').',
      'MINIMAX_VIDEO_MEDIA_NOT_FOUND',
    )
  })
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw new IsoBmffDurationError(
        'cannot read the video duration: ' + filePath + ' is not a regular file.',
        'MINIMAX_VIDEO_MEDIA_NOT_FOUND',
      )
    }
    const fileSize = stats.size
    // Positioned read: the seek this module is built around; a short read only returns bytes that exist.
    const readAt: ReadAt = async (position, length) => {
      const buffer = new Uint8Array(Math.max(0, length))
      let filled = 0
      while (filled < buffer.byteLength) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.byteLength - filled, position + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      return buffer.subarray(0, filled)
    }

    let sawLeadingBox = false
    for (let offset = 0; offset < fileSize;) {
      if (fileSize - offset < BOX_HEADER_BYTES) break
      const box = await readBoxHeader(readAt, offset, fileSize, 'the file')
      if (!sawLeadingBox) {
        sawLeadingBox = true
        if (!ISO_BMFF_LEADING_BOX_TYPES.includes(box.type)) {
          throw new IsoBmffDurationError(
            'cannot read the video duration: ' + filePath + ' starts with the box "' + box.type + '", which is not '
            + 'a box an mp4/mov file begins with (expected one of '
            + ISO_BMFF_LEADING_BOX_TYPES.join(', ') + '). This is not an ISO BMFF container, so it has no '
            + 'moov/mvhd to read a length from.',
            'MINIMAX_VIDEO_NOT_ISO_BMFF',
          )
        }
      }
      if (box.type === 'moov') {
        // Walk `moov` children; sample tables and tracks are skipped by their declared sizes.
        for (let child = box.payloadStart; child < box.end;) {
          if (box.end - child < BOX_HEADER_BYTES) break
          const entry = await readBoxHeader(readAt, child, box.end, 'the moov box')
          if (entry.type === 'mvhd') {
            const available = entry.end - entry.payloadStart
            const wanted = Math.min(MVHD_MAX_READ_BYTES, available)
            return durationFromMvhd(await readAt(entry.payloadStart, wanted))
          }
          child = entry.end
        }
        throw new IsoBmffDurationError(
          'cannot read the video duration: ' + filePath + ' has a moov box with no mvhd child, so the container '
          + 'states no length. Nothing is inferred from the sample tables: this reader answers from mvhd only.',
          'MINIMAX_VIDEO_DURATION_UNREADABLE',
        )
      }
      offset = box.end
    }

    throw new IsoBmffDurationError(
      'cannot read the video duration: ' + filePath + (sawLeadingBox ? ' has no moov box' : ' is empty')
      + ', so the container states no length. A file that is still being written, or one whose moov was '
      + 'truncated off, looks exactly like this.',
      'MINIMAX_VIDEO_DURATION_UNREADABLE',
    )
  } finally {
    await handle.close().catch(() => undefined)
  }
}
