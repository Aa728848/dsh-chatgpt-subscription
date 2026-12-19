import { AcpPromptText, readChunkText } from './prompt-text.ts'

/** One consumer owns a single cancellable wait for text, bridge work, settlement or exit. */
export class TurnEvents {
  private readonly text = new AcpPromptText()
  private readonly items: Record<string, unknown>[] = []
  private waiter: (() => void) | undefined
  private closed = false
  compacted = false

  readonly bridgeReady = (): void => this.wake()

  get cancelled(): boolean { return this.closed }

  update(update: Record<string, unknown>): void {
    if (this.closed || update.sessionUpdate === 'compaction_summary_chunk') return
    if (update.sessionUpdate === 'compaction_update' && update.status === 'completed') this.compacted = true
    if (update.sessionUpdate !== 'agent_message_chunk') return this.push(update)
    const chunk = readChunkText(update)
    const text = this.text.push(chunk)
    if (text !== '') this.push(text === chunk ? update : { ...update, content: text })
  }

  finishText(stopReason?: string): boolean {
    const text = this.text.finish(stopReason)
    if (text !== '') this.push({ sessionUpdate: 'agent_message_chunk', content: text })
    return text !== ''
  }

  push(update: Record<string, unknown>): void {
    if (this.closed) return
    this.items.push(update)
    this.wake()
  }

  close(): void {
    this.closed = true
    this.items.length = 0
    this.wake()
  }

  take(): Record<string, unknown> | undefined {
    return this.items.shift()
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.items.length > 0 || this.closed) return Promise.resolve()
    this.wake()
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.waiter = undefined
        signal?.removeEventListener('abort', done)
        resolve()
      }
      this.waiter = done
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  private wake(): void {
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.()
  }
}
