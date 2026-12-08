/**
 * Zero-split incremental UTF-8 line reader for Web `ReadableStream<Uint8Array>` SSE bodies.
 * Always releases the reader lock in `finally` and avoids quadratic array/buffer allocations.
 */
import type { StreamActivity } from './idle-watchdog.ts'

export interface ReadStreamLinesOptions {
  readonly activity?: StreamActivity
  readonly cancelOnEarlyReturn?: boolean
  readonly trimCr?: boolean
}

export async function* readStreamLines(
  body: ReadableStream<Uint8Array>,
  options: ReadStreamLinesOptions = {},
): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const trimCr = options.trimCr ?? true
  let buffer = ''
  let completed = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        completed = true
        break
      }
      if (value !== undefined && value.byteLength > 0) {
        options.activity?.pulse()
        buffer += decoder.decode(value, { stream: true })
        let start = 0
        for (let nl = buffer.indexOf('\n', start); nl !== -1; nl = buffer.indexOf('\n', start)) {
          const end = trimCr && nl > start && buffer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
          options.activity?.pulse()
          yield buffer.slice(start, end)
          start = nl + 1
        }
        if (start > 0) buffer = start === buffer.length ? '' : buffer.slice(start)
      }
    }
    const tail = buffer + decoder.decode()
    if (tail.length > 0) {
      let start = 0
      for (let nl = tail.indexOf('\n', start); nl !== -1; nl = tail.indexOf('\n', start)) {
        const end = trimCr && nl > start && tail.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
        yield tail.slice(start, end)
        start = nl + 1
      }
      if (start < tail.length) {
        const end = trimCr && tail.charCodeAt(tail.length - 1) === 13 ? tail.length - 1 : tail.length
        yield tail.slice(start, end)
      }
    }
  } finally {
    if (options.cancelOnEarlyReturn && !completed) {
      void reader.cancel().catch(() => undefined)
    } else {
      reader.releaseLock()
    }
  }
}
