import * as zlib from 'node:zlib'

export type ZstdCompressor = (input: Buffer) => Promise<Buffer>

/** Compress a request body as a zstd frame at level 1, rejecting when the runtime lacks zstd. */
export function zstdCompressLevel1(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fn = (zlib as unknown as {
      zstdCompress?: (buffer: Buffer, options: unknown, callback: (error: Error | null, result: Buffer) => void) => void
    }).zstdCompress
    if (typeof fn !== 'function') {
      reject(new Error('zstd is unavailable'))
      return
    }
    const constants = zlib.constants as unknown as { ZSTD_c_compressionLevel?: number }
    const level = constants.ZSTD_c_compressionLevel
    fn(input, level === undefined ? {} : { params: { [level]: 1 } }, (error, result) => {
      if (error !== null) reject(error)
      else resolve(result)
    })
  })
}
