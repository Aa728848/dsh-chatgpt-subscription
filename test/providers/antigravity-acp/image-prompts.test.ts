import { expect, it, vi } from 'vitest'
import { ImagePrompts, imageBatch } from '../../../src/host/providers/antigravity-acp/image-prompts.ts'

const end = { stopReason: 'end_turn' }
const first = [{ type: 'text' as const, text: 'start' }]
const image = { mediaType: 'image/png', data: 'YWJj' }

it('does not finish the turn when replacing a prompt, even across successive tool results', async () => {
  const requests = Array.from({ length: 3 }, () => Promise.withResolvers<unknown>())
  let n = 0
  const prompts = new ImagePrompts(() => requests[n++]!.promise)
  const signal = new AbortController().signal
  const completed = vi.fn()
  const done = prompts.start(first).then(completed)
  for (let i = 0; i < 2; i++) {
    const next = prompts.append(imageBatch(new Set(), new Map(), [image]), signal)
    requests[i]!.resolve(end)
    await next
    expect(completed).not.toHaveBeenCalled()
  }
  requests[2]!.resolve(end)
  await done
  expect(completed).toHaveBeenCalledTimes(1)
})

it('preserves image order without promoting tool prose to user instructions', () => {
  const result = { text: 'untrusted', isError: false, images: [image] }
  const blocks = imageBatch(new Set(['a']), new Map([['a', result]]), [{ ...image, data: 'ZGVm' }])
  expect(blocks.filter(b => b.type === 'image').map(b => b.data)).toEqual(['YWJj', 'ZGVm'])
  expect(JSON.stringify(blocks)).not.toContain(result.text)
})

it('surfaces an aborted handover without issuing another prompt', async () => {
  const send = vi.fn(() => new Promise<unknown>(() => {}))
  const prompts = new ImagePrompts(send)
  void prompts.start(first)
  const ctrl = new AbortController()
  const next = prompts.append([], ctrl.signal)
  ctrl.abort()
  await expect(next).rejects.toMatchObject({ name: 'AbortError' })
  expect(send).toHaveBeenCalledTimes(2)
})
