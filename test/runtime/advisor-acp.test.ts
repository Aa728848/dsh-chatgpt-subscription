import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { imageCatalog, listImages, pinImages } from '../../src/host/runtime/advisor/images.ts'
import { advisorJobs } from '../../src/host/runtime/advisor/jobs.ts'
import type { AdvisorTranscriptProjection } from '../../src/host/runtime/advisor/transcript.ts'
import type { AdvisorResult } from '../../src/shared/advisor-contracts.ts'
import { resolveRequestImages } from '../../src/host/common/request-images.ts'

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

function nestedImageMessage(attachmentId: string, text: string) {
  return {
    role: 'tool',
    content: [{
      type: 'tool-result', toolCallId: 'call-' + attachmentId, isError: false,
      content: [{ type: 'text', text }, { type: 'image', attachment: { attachmentId } as ImageAttachmentRef }],
    }],
  } as never
}

it('lists and pins nested tool-result images and removes unselected nested pixels from the wire', async () => {
  const userMsg = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId: 'user-img' } as ImageAttachmentRef }, { type: 'text', text: 'user note' }],
  })
  const original = [userMsg, nestedImageMessage('tool-img', 'tool screenshot text')]
  expect(listImages(original)).toContain('tool-img')
  expect(listImages(original)).toContain('user-img')

  const transcript: AdvisorTranscriptProjection = { messages: [...original], sourceSystem: '', omittedMessages: 0, orphanedToolCalls: 0 }
  const readImage = vi.fn(async (ref: ImageAttachmentRef) => ({ ref, data: new Uint8Array(1024) }))
  const err = await pinImages({
    ids: ['user-img'], original, transcript, reader: { readImage },
    supportsImages: true, acp: false, budget: 32_000, signal: new AbortController().signal,
  })
  expect(err).toBeUndefined()
  expect([...imageCatalog(transcript.messages).keys()]).toEqual(['user-img'])
  // Preserve tool-result metadata and text while replacing its unselected image.
  const toolMsg = transcript.messages.find(m => m.role === 'tool') as unknown as { content: Array<Record<string, unknown>> }
  const tr = toolMsg.content[0]!
  expect(tr.toolCallId).toBe('call-tool-img')
  expect(Array.isArray(tr.content)).toBe(true)

  // Downstream image resolver must never read the unselected nested image bytes.
  const readForWire = vi.fn(async (ref: ImageAttachmentRef) => ({ ref, data: new Uint8Array(64), mediaType: 'image/png' }))
  await resolveRequestImages({ messages: transcript.messages } as never, { readImage: readForWire } as never)
  const wireIds = readForWire.mock.calls.map(c => (c[0] as ImageAttachmentRef).attachmentId)
  expect(wireIds).not.toContain('tool-img')
})

it('survives pre-step payloads without modelSelection on older DSH and only deduplicates pending or uncollected ok jobs', async () => {
  const file = join(tmpdir(), randomUUID() + '.sqlite')
  const hooks = new Map<string, (...args: never[]) => unknown>()
  const ctx = {
    logger: { warn: vi.fn() },
    on(name: string, fn: (...args: never[]) => unknown) {
      if (!hooks.has(name)) hooks.set(name, fn)
      return () => undefined
    },
  } as unknown as Context
  let nextResult: AdvisorResult = { status: 'ok', advice: 'advice' }
  const signals: AbortSignal[] = []
  const consult = vi.fn(async (_args: unknown, _actor: unknown, signal: AbortSignal) => {
    signals.push(signal)
    return nextResult
  })
  const jobs = advisorJobs(ctx, { consult }, file)
  const sessionObj = {
    id: 'legacy-session', deriveMessages: () => [],
    requestHeader: () => ({ config: { provider: 'antigravity-acp', model: 'agy' } }),
  }
  const agent = { session: sessionObj } // deliberately no .steer method
  const { signal } = new AbortController()
  try {
    // Older DSH (<0.2.3-alpha.3) omits modelSelection; hook must not throw and must still resolve ACP route via header.
    expect(() => (hooks.get('agent/pre-step') as (...a: unknown[]) => unknown)?.({ agent, turn: 1, signal }, () => ({}))).not.toThrow()
    expect(() => (hooks.get('agent/turn-stopping') as (...a: unknown[]) => unknown)?.({ agent, turn: 1, signal })).not.toThrow()

    const c1 = await jobs.submit(agent, { question: 'Q1' }, signal)
    const firstDone = await jobs.poll(agent, c1.consultationId!, 5, false, signal)
    expect(firstDone.status).toBe('ok')
    // Collected ok result must NOT be reused by a later submission of the same question.
    const secondSubmit = await jobs.submit(agent, { question: 'Q1' }, signal)
    expect(secondSubmit.consultationId).not.toBe(c1.consultationId)
    await jobs.poll(agent, secondSubmit.consultationId!, 5, false, signal)

    // Uncollected ok result CAN be reused when resubmitted before collection.
    const third = await jobs.submit(agent, { question: 'Q2' }, signal)
    await vi.waitFor(() => expect(signals.length).toBe(3))
    const uncollectedRepeat = await jobs.submit(agent, { question: 'Q2' }, signal)
    expect(uncollectedRepeat.consultationId).toBe(third.consultationId)
    await jobs.poll(agent, third.consultationId!, 5, false, signal)

    // An uncollected cancelled result must not be reused by a later submission of the same question.
    const ctrl2 = new AbortController()
    ;(hooks.get('agent/pre-step') as (...a: unknown[]) => unknown)?.({ agent, turn: 6, signal: ctrl2.signal }, () => ({}))
    consult.mockImplementationOnce(async (_a: unknown, _actor: unknown, s: AbortSignal) => await new Promise<AdvisorResult>((resolve) => {
      if (s.aborted) { resolve({ status: 'cancelled', advice: '' }); return }
      s.addEventListener('abort', () => resolve({ status: 'cancelled', advice: '' }), { once: true })
    }))
    const q5 = await jobs.submit(agent, { question: 'Q5' }, signal)
    ctrl2.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    nextResult = { status: 'ok', advice: 'fresh run' }
    ;(hooks.get('agent/pre-step') as (...a: unknown[]) => unknown)?.({ agent, turn: 7, signal: new AbortController().signal }, () => ({}))
    const retryQ5 = await jobs.submit(agent, { question: 'Q5' }, signal)
    expect(retryQ5.consultationId).not.toBe(q5.consultationId)
    expect((await jobs.poll(agent, retryQ5.consultationId!, 5, false, signal)).status).toBe('ok')

    // dispose aborts all active jobs and closes DB without throwing; repeated dispose is also safe.
    expect(() => jobs.dispose()).not.toThrow()
    expect(() => jobs.dispose()).not.toThrow()
  } finally {
    jobs.dispose()
    rmSync(file, { force: true })
    rmSync(file + '-journal', { force: true })
  }
})
