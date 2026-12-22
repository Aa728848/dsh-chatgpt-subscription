import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { imageCatalog, pinImages } from '../../src/host/runtime/advisor/images.ts'
import { advisorJobs } from '../../src/host/runtime/advisor/jobs.ts'
import type { AdvisorTranscriptProjection } from '../../src/host/runtime/advisor/transcript.ts'
import type { AdvisorResult } from '../../src/shared/advisor-contracts.ts'

it('pins selected session images in order after trimming and rejects unrelated IDs', async () => {
  const original = [createUserMessage({
    source: { kind: 'user' },
    content: ['one', 'two', 'three'].map(attachmentId => ({
      type: 'image' as const, attachment: { attachmentId } as ImageAttachmentRef,
    })),
  })]
  const transcript: AdvisorTranscriptProjection = { messages: [], sourceSystem: '', omittedMessages: 1, orphanedToolCalls: 0 }
  const readImage = vi.fn(async (ref: ImageAttachmentRef) => ({ ref, data: new Uint8Array([1]) }))
  const options = {
    original, transcript, reader: { readImage }, supportsImages: true, acp: true,
    budget: 32_000, signal: new AbortController().signal,
  }
  expect(await pinImages({ ...options, ids: ['unrelated'] })).toMatch(/not attached/)
  expect(readImage).not.toHaveBeenCalled()
  expect(await pinImages({ ...options, ids: ['three', 'one'] })).toBeUndefined()
  expect([...imageCatalog(transcript.messages).keys()]).toEqual(['three', 'one'])
  expect(transcript.imageCount).toBe(2)
})

it('deduplicates pending ACP consultations, scopes lookup by session and propagates cancellation', async () => {
  const file = join(tmpdir(), randomUUID() + '.sqlite')
  const hooks = new Map<string, (event: unknown, next: () => void) => void>()
  const ctx = { on(name: string, fn: Parameters<typeof hooks.set>[1]) {
    hooks.set(name, fn)
    return () => hooks.delete(name)
  } } as unknown as Context
  const consult = vi.fn((_args: unknown, _actor: unknown, signal: AbortSignal) => new Promise<AdvisorResult>(resolve => {
    signal.addEventListener('abort', () => resolve({ status: 'cancelled', advice: '' }), { once: true })
  }))
  const jobs = advisorJobs(ctx, { consult }, file)
  const agent = { session: { id: 'first', deriveMessages: () => [] } }
  const other = { session: { ...agent.session, id: 'second' } }
  const { signal } = new AbortController()
  try {
    hooks.get('agent/pre-step')!({ agent, signal, turn: 1, modelSelection: { provider: 'antigravity-acp' } }, () => {})
    const ask = () => jobs.submit(agent, { question: 'Review the change' }, signal)
    const [a, b] = await Promise.all([ask(), ask()])
    expect(a.status).toBe('running')
    expect(b.consultationId).toBe(a.consultationId)
    expect(consult).toHaveBeenCalledTimes(1)
    await expect(jobs.poll(other, a.consultationId!, 0, true, signal)).rejects.toThrow(/Unknown consultation/)
    expect((await jobs.poll(agent, a.consultationId!, 1, true, signal)).status).toBe('cancelled')
    expect(consult.mock.calls[0]![2].aborted).toBe(true)
  } finally {
    jobs.dispose()
    rmSync(file, { force: true })
  }
})
