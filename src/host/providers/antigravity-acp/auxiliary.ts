import { createHash } from 'node:crypto'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '../../common/llm-compat.ts'
import { checkActive } from './turn-engine.ts'
import { acpError } from './errors.ts'

type SharedResult = { chunks: StreamChunk[] } | { error: unknown }

/** Share only concurrent, identical, text-only auxiliary transformations. No transcript cache. */
export class AuxiliaryRequests {
  private readonly inflight = new Map<string, Promise<SharedResult>>()

  async *run(
    options: GenerateOptions, connection: string, effort: string | undefined, signal: AbortSignal,
    generate: () => Promise<AsyncGenerator<StreamChunk>>,
  ): AsyncGenerator<StreamChunk> {
    if (!options.sessionId || !options.messages.every(message => message.content.every(block => block.type === 'text'))) {
      yield* await generate()
      return
    }
    const key = createHash('sha256').update(JSON.stringify([
      connection, options.model, effort, options.purpose, options.messages,
    ])).digest('hex')
    const pending = this.inflight.get(key)
    if (pending) {
      const shared = await pending
      checkActive(signal)
      if ('error' in shared) throw shared.error
      yield* shared.chunks.filter(chunk => chunk.type !== 'usage')
      return
    }
    let resolve!: (result: SharedResult) => void
    this.inflight.set(key, new Promise(done => { resolve = done }))
    const chunks: StreamChunk[] = []
    let outcome: SharedResult | undefined
    try {
      for await (const chunk of await generate()) {
        if (chunks.length < 2048) chunks.push(chunk)
        yield chunk
      }
      if (chunks.length < 2048) outcome = { chunks }
    } catch (error) {
      outcome = { error }
      throw error
    } finally {
      this.inflight.delete(key)
      resolve(outcome ?? { error: acpError('ACP_PROMPT_INTERRUPTED') })
    }
  }
}
