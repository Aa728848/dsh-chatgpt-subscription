import { describe, expect, it } from 'vitest'
import { createDiaPrintedCallNormalizer, createDiaReasoningSanitizer, DiaReasoningDisplayFilter } from '../../../src/host/providers/dia/printed-calls.ts'

const invoke = (name: string, code: string) => `<invoke name="${name}"><parameter name="code">${code}</parameter></invoke>`

describe('Dia printed invoke recovery', () => {
  it('recovers fragmented invoke XML, restores native aliases, and keeps surrounding prose', () => {
    const normalizer = createDiaPrintedCallNormalizer({ Read: 'read' })
    const input = 'Before ' + invoke('code_run', 'const x = 1 < 2 && x > 0') + ' after'
    let output = ''
    for (let index = 0; index < input.length; index += 7) output += normalizer.push(input.slice(index, index + 7))
    output += normalizer.finish()
    expect(output).toContain('Before ')
    expect(output).toContain(' after')
    expect(output).not.toContain('invoke')
    expect(output.match(/<client_tool_call>/g)).toHaveLength(1)
    const payload = JSON.parse(output.slice(output.indexOf('<client_tool_call>') + 18, output.indexOf('</client_tool_call>')))
    expect(payload).toEqual({ name: 'code_run', input: { code: 'const x = 1 < 2 && x > 0' } })
    expect(normalizer.finish()).toBe('')
    expect(createDiaPrintedCallNormalizer({ Bash: 'bash' }).push(invoke('Bash', 'pwd'))).toContain('"name":"bash"')
  })
  it('collapses repeated identical printed calls and drops incomplete markup', () => {
    const normalizer = createDiaPrintedCallNormalizer()
    const sample = invoke('code_run', 'console.log(1)')
    const out = normalizer.push(Array.from({ length: 50 }, () => sample).join('')) + normalizer.finish()
    expect(out.match(/<client_tool_call>/g)).toHaveLength(1)
    expect(normalizer.recovered).toBe(1)
    expect(normalizer.push('still normal <invo')).toContain('still normal')
    expect(normalizer.finish()).toBe('')
  })
  it('keeps ordinary comparisons and prose intact', () => {
    const normalizer = createDiaPrintedCallNormalizer()
    expect(normalizer.push('1 < 2 and a < b. ')).toBe('1 < 2 and a < b. ')
    expect(normalizer.finish()).toBe('')
  })
  it('removes only printed markup from displayed reasoning', () => {
    const sanitizer = createDiaReasoningSanitizer()
    const text = 'Thinking first. ' + invoke('code_run', 'secret()') + ' Then answer.'
    let out = ''
    for (let index = 0; index < text.length; index += 5) out += sanitizer.push(text.slice(index, index + 5))
    out += sanitizer.finish()
    expect(out).toBe('Thinking first.  Then answer.')
    expect(createDiaReasoningSanitizer().push('<invoke name="x"><parameter name="code">partial')).toBe('')
  })
  it('cleans streamed reasoning deltas and the closing display block', () => {
    const filter = new DiaReasoningDisplayFilter()
    const chunks: any[] = [
      { type: 'reasoning-delta', index: 0, text: 'Read ' }, { type: 'reasoning-delta', index: 0, text: invoke('code_run', 'x') },
      { type: 'reasoning-delta', index: 0, text: ' and answer.' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'RAW SIGNED ' + invoke('code_run', 'x') } },
    ]
    const visible = filter.filter(chunks)
    expect(visible.filter((c: any) => c.type === 'reasoning-delta').map((c: any) => c.text).join('')).toBe('Read  and answer.')
    expect((visible.find((c: any) => c.type === 'block-end') as any).block.text).toBe('Read  and answer.')
  })
})
