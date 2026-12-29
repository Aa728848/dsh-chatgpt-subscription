/** Persistent guards for the opt-in Doubao Work image live probe. */
import { describe, expect, it, vi } from 'vitest'
import {
  PROBE_COLOR_PALETTE,
  createProbeLayout,
  createQuadrantPng,
  main,
  parseQuadrantColors,
  recognizedQuadrantColors,
  type ProbeLayout,
} from '../../../scripts/probes/probe-doubao-work-image.ts'

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

const LABELS = Object.fromEntries(PROBE_COLOR_PALETTE.map(color => [color.id, color.label]))

describe('Doubao Work randomized image probe', () => {
  it('always selects four distinct colours and covers the whole palette', () => {
    const random = seededRandom(0x5eed)
    const seen = new Set<string>()
    for (let index = 0; index < 4000; index += 1) {
      const layout = createProbeLayout(random)
      expect(new Set(layout).size).toBe(4)
      for (const color of layout) seen.add(color)
    }
    expect([...seen].sort()).toEqual(PROBE_COLOR_PALETTE.map(color => color.id).sort())
  })

  it('renders one deterministic PNG per layout', () => {
    const layout: ProbeLayout = ['red', 'green', 'blue', 'white']
    const first = createQuadrantPng(64, layout)
    expect(first.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(createQuadrantPng(64, layout)).toEqual(first)
    expect(createQuadrantPng(64, ['blue', 'green', 'red', 'white'])).not.toEqual(first)
  })

  it('requires exactly the expected quadrant order', () => {
    const expected: ProbeLayout = ['red', 'green', 'blue', 'white']
    const answer = expected.map(color => LABELS[color]).join('、')
    expect(parseQuadrantColors(answer)).toEqual(expected)
    expect(recognizedQuadrantColors(answer, expected).allFour).toBe(true)

    for (const invalid of [
      expected.map(color => LABELS[color]).reverse().join('、'),
      [...expected, 'purple'].map(color => LABELS[color]).join('、'),
      [expected[0], expected[0], expected[2], expected[3]].map(color => LABELS[color]).join('、'),
      `不是${answer}`,
      `我看到${answer}，仅供参考`,
      expected.slice(0, 3).map(color => LABELS[color]).join('、'),
    ]) {
      expect(recognizedQuadrantColors(invalid, expected).allFour).toBe(false)
    }
  })

  it('does not read credentials or touch the network without --live', async () => {
    const fetchFn = vi.fn(async () => { throw new Error('network must stay untouched') })
    const output: string[] = []
    const errors: string[] = []
    const exitCode = await main({
      args: [],
      env: {
        DOUBAO_WORK_IMAGE_PROBE_COOKIE: 'synthetic-cookie-secret',
        DOUBAO_WORK_IMAGE_PROBE_DEVICE_ID: 'synthetic-device-secret',
      },
      fetchFn,
      random: seededRandom(7),
      write: line => output.push(line),
      writeError: line => errors.push(line),
    })
    expect(exitCode).toBe(0)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(errors).toEqual([])
    expect(output.join('\n')).toContain('DRY-RUN')
    expect(output.join('\n')).not.toContain('synthetic-cookie-secret')
    expect(output.join('\n')).not.toContain('synthetic-device-secret')
  })

  it('fails before networking when --live has no dedicated credentials', async () => {
    const fetchFn = vi.fn(async () => { throw new Error('network must stay untouched') })
    const output: string[] = []
    const errors: string[] = []
    const exitCode = await main({ args: ['--live'], env: {}, fetchFn, write: line => output.push(line), writeError: line => errors.push(line) })
    expect(exitCode).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(errors.join('\n')).toContain('configuration')
  })
})
