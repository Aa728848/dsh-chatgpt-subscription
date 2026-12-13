import { describe, expect, it } from 'vitest'
import { GatewaySummaryRequests } from '../../src/host/providers/_shared/gateway-responses.ts'
import { ResponsesSummary } from '../../src/host/providers/_shared/responses-summary.ts'

describe('Responses gateway negotiation', () => {
  const url = 'https://gateway.example/v1/responses'
  const model = 'gpt-5.4'
  const body = { model, reasoning: { effort: 'high', summary: 'auto' }, input: [], prompt_cache_key: 'affinity' }
  const signal = new AbortController().signal

  it('scopes a field refusal by URL, credential and wire model without changing the original request', async () => {
    const requests = new GatewaySummaryRequests()
    const attempts: unknown[] = []
    const post = async (serialized: string) => {
      const request = JSON.parse(serialized)
      attempts.push(request)
      return request.reasoning.summary ? Response.json({ error: { param: 'reasoning.summary', code: 'unsupported_parameter' } }, { status: 422 }) : new Response()
    }
    const reduced = { ...body, reasoning: { effort: 'high' } }
    await requests.send(body, url, 'first', signal, post, true)
    await requests.send(body, url, 'first', signal, post)
    await requests.send(body, url, 'first', signal, post)
    await requests.send(body, url, 'second', signal, post)
    await requests.send(body, url + '/other', 'first', signal, post)
    const other = { ...body, model: 'gpt-6.2-astra' }
    await requests.send(other, url, 'first', signal, post)
    expect(attempts).toEqual([reduced, body, reduced, reduced, body, reduced, body, reduced, other, { ...reduced, model: other.model }])
    expect(body.reasoning.summary).toBe('auto')
  })

  it.each([
    [400, 'maximum context length exceeded: reasoning.summary'],
    [400, 'unsupported parameter: reasoning.effort'],
    [422, 'invalid input'],
    [403, 'reasoning.summary is not supported'],
    [429, 'reasoning.summary is not supported'],
  ] as const)('preserves the original %s response for %s', async (status, message) => {
    const requests = new GatewaySummaryRequests()
    let attempts = 0
    const response = await requests.send(body, url, 'test', signal, async () => {
      attempts++
      return new Response(message, { status })
    })
    expect(attempts).toBe(1)
    expect(await response.text()).toBe(message)
  })

  it('does not collapse distinct ids when a relay omits the output index', () => {
    const summary = new ResponsesSummary()
    const done = (id: string) => summary.consume({ type: 'response.reasoning_summary_text.done', item_id: id, text: id })
    expect(summary.consume({ type: 'response.reasoning_summary_text.delta', item_id: 'first', output_index: 0, delta: 'first' })).toBe('first')
    expect(done('second').trim()).toBe('second')
    expect(done('first')).toBe('')
    expect(done('second')).toBe('')
  })
})
