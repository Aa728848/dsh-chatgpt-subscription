/**
 * Zero-dependency deterministic property-based testing (PBT) harness with
 * integrated shrinking and stateful model-checking support.
 *
 * Every failure prints the exact seed, iteration index, original input, and
 * minimal shrunk counterexample so any failure reproduces deterministically.
 */

export interface Rng {
  /** Unsigned 32-bit integer in [0, 0xffff_ffff]. */
  nextU32(): number
  /** Float in [0, 1). */
  nextFloat(): number
  /** Integer in [min, max] inclusive. */
  int(min: number, max: number): number
  /** Boolean with probability p of being true. */
  bool(p?: number): boolean
  /** Pick one element from a non-empty readonly array. */
  pick<T>(items: readonly T[]): T
}

/** Deterministic SplitMix32 -> xoshiro128** PRNG (fast, zero external deps). */
export function createRng(seed: number): Rng {
  let sm = (seed | 0) >>> 0
  const splitmix = (): number => {
    sm = (sm + 0x9e3779b9) >>> 0
    let z = sm
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0
    return (z ^ (z >>> 16)) >>> 0
  }
  let s0 = splitmix()
  let s1 = splitmix()
  let s2 = splitmix()
  let s3 = splitmix()
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1

  const nextU32 = (): number => {
    const t0 = Math.imul(s1, 5) >>> 0
    const result = Math.imul(((t0 << 7) | (t0 >>> 25)) >>> 0, 9) >>> 0
    const t = (s1 << 9) >>> 0
    s2 ^= s0
    s3 ^= s1
    s1 ^= s2
    s0 ^= s3
    s2 ^= t
    s3 = ((s3 << 11) | (s3 >>> 21)) >>> 0
    return result >>> 0
  }

  const nextFloat = (): number => nextU32() / 0x1_0000_0000

  const int = (min: number, max: number): number => {
    if (min > max) throw new RangeError(`int(${min}, ${max}): min > max`)
    if (min === max) return min
    const span = max - min + 1
    if (span <= 0x1_0000_0000) {
      return min + Math.floor(nextFloat() * span)
    }
    return min + Math.floor(nextFloat() * span)
  }

  const bool = (p = 0.5): boolean => nextFloat() < p

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError('pick(): empty array')
    return items[int(0, items.length - 1)]!
  }

  return { nextU32, nextFloat, int, bool, pick }
}

export interface Arbitrary<T> {
  generate(rng: Rng, size: number): T
  shrink?(value: T): Iterable<T>
}

function* shrinkInt(value: number, min: number, max: number): Iterable<number> {
  const target = min <= 0 && max >= 0 ? 0 : min > 0 ? min : max
  if (value === target) return
  yield target
  let diff = value - target
  while (Math.abs(diff) > 1) {
    diff = diff > 0 ? Math.floor(diff / 2) : Math.ceil(diff / 2)
    const cand = value - diff
    if (cand !== value && cand >= min && cand <= max) yield cand
  }
  const step = value > target ? value - 1 : value + 1
  if (step !== target && step >= min && step <= max) yield step
}

function* shrinkString(value: string, minLength: number): Iterable<string> {
  if (value.length <= minLength) return
  if (minLength === 0) yield ''
  const half = Math.max(minLength, Math.floor(value.length / 2))
  if (half < value.length) {
    yield value.slice(0, half)
    yield value.slice(value.length - half)
  }
  const maxDrops = Math.min(value.length, 16)
  for (let i = 0; i < maxDrops && value.length - 1 >= minLength; i++) {
    yield value.slice(0, i) + value.slice(i + 1)
  }
}

function* shrinkArray<T>(
  value: readonly T[],
  minLength: number,
  itemShrink?: (item: T) => Iterable<T>,
): Iterable<T[]> {
  if (value.length > minLength) {
    if (minLength === 0) yield []
    const half = Math.max(minLength, Math.floor(value.length / 2))
    if (half < value.length) {
      yield value.slice(0, half)
      yield value.slice(value.length - half)
    }
    const maxDrops = Math.min(value.length, 16)
    for (let i = 0; i < maxDrops && value.length - 1 >= minLength; i++) {
      yield [...value.slice(0, i), ...value.slice(i + 1)]
    }
  }
  if (itemShrink) {
    const maxItems = Math.min(value.length, 12)
    for (let i = 0; i < maxItems; i++) {
      let count = 0
      for (const shrunk of itemShrink(value[i]!)) {
        yield [...value.slice(0, i), shrunk, ...value.slice(i + 1)]
        if (++count >= 6) break
      }
    }
  }
}

const ASCII_PRINTABLE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:@#?=&[]{}()<>,;!\'"\\|~`'
const IDENT_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789_-'
const HEX_CHARS = '0123456789abcdefABCDEF'

export const arb = {
  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => value }
  },

  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    if (values.length === 0) throw new RangeError('constantFrom(): empty')
    return {
      generate: (rng) => rng.pick(values),
      *shrink(value) {
        const idx = values.indexOf(value)
        if (idx > 0) yield values[0]!
      },
    }
  },

  boolean(p = 0.5): Arbitrary<boolean> {
    return {
      generate: (rng) => rng.bool(p),
      *shrink(value) {
        if (value) yield false
      },
    }
  },

  integer(opts: { min?: number; max?: number } = {}): Arbitrary<number> {
    const min = opts.min ?? -10_000
    const max = opts.max ?? 10_000
    return {
      generate(rng, size) {
        // Bias edge values 15% of the time so boundary bugs trigger quickly.
        if (rng.bool(0.15)) {
          const edges = [min, max, 0, 1, -1].filter(v => v >= min && v <= max)
          if (edges.length > 0) return rng.pick(edges)
        }
        const scaledMin = min < 0 ? Math.max(min, -Math.max(10, size * 40)) : min
        const scaledMax = max > 0 ? Math.min(max, Math.max(10, size * 40)) : max
        if (rng.bool(0.6) && scaledMin <= scaledMax) return rng.int(scaledMin, scaledMax)
        return rng.int(min, max)
      },
      shrink: (v) => shrinkInt(v, min, max),
    }
  },

  nat(max = 10_000): Arbitrary<number> {
    return arb.integer({ min: 0, max })
  },

  double(opts: { min?: number; max?: number; allowSpecial?: boolean } = {}): Arbitrary<number> {
    const min = opts.min ?? -1000
    const max = opts.max ?? 1000
    return {
      generate(rng) {
        if (opts.allowSpecial && rng.bool(0.15)) {
          return rng.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 0])
        }
        return min + rng.nextFloat() * (max - min)
      },
      *shrink(v) {
        if (!Number.isFinite(v)) { yield 0; return }
        if (v !== 0 && min <= 0 && max >= 0) yield 0
        const t = Math.trunc(v)
        if (t !== v && t >= min && t <= max) yield t
      },
    }
  },

  string(opts: { minLength?: number; maxLength?: number; alphabet?: string } = {}): Arbitrary<string> {
    const minLength = opts.minLength ?? 0
    const maxLength = opts.maxLength ?? 48
    const alphabet = opts.alphabet ?? ASCII_PRINTABLE
    return {
      generate(rng, size) {
        const cap = Math.max(minLength, Math.min(maxLength, minLength + Math.ceil((size / 20) * (maxLength - minLength))))
        const len = rng.int(minLength, rng.bool(0.3) ? maxLength : cap)
        let out = ''
        for (let i = 0; i < len; i++) {
          out += alphabet[rng.int(0, alphabet.length - 1)]
        }
        return out
      },
      shrink: (v) => shrinkString(v, minLength),
    }
  },

  ident(minLength = 1, maxLength = 20): Arbitrary<string> {
    return arb.string({ minLength, maxLength, alphabet: IDENT_CHARS })
  },

  unicodeString(opts: { minLength?: number; maxLength?: number } = {}): Arbitrary<string> {
    const pool = [
      'a', 'Z', '0', ' ', '\t', '\n', '\r', '\0', '/', '\\', ':', '.', '~', '<', '>', '|',
      '中', '文', '测试', 'é', 'ß', 'я', '🚀', '\uff5c', '\u200b', '\ufeff',
    ]
    const minLength = opts.minLength ?? 0
    const maxLength = opts.maxLength ?? 32
    return {
      generate(rng) {
        const len = rng.int(minLength, maxLength)
        let out = ''
        for (let i = 0; i < len; i++) out += rng.pick(pool)
        return out
      },
      shrink: (v) => shrinkString(v, minLength),
    }
  },

  hex(minLength = 1, maxLength = 16): Arbitrary<string> {
    return arb.string({ minLength, maxLength, alphabet: HEX_CHARS })
  },

  array<T>(item: Arbitrary<T>, opts: { minLength?: number; maxLength?: number } = {}): Arbitrary<T[]> {
    const minLength = opts.minLength ?? 0
    const maxLength = opts.maxLength ?? 16
    return {
      generate(rng, size) {
        const cap = Math.max(minLength, Math.min(maxLength, minLength + Math.ceil((size / 15) * (maxLength - minLength))))
        const len = rng.int(minLength, rng.bool(0.25) ? maxLength : cap)
        const out: T[] = []
        for (let i = 0; i < len; i++) out.push(item.generate(rng, size))
        return out
      },
      shrink: (v) => shrinkArray(v, minLength, item.shrink),
    }
  },

  uniqueArray<T>(
    item: Arbitrary<T>,
    opts: { minLength?: number; maxLength?: number; key?: (v: T) => string } = {},
  ): Arbitrary<T[]> {
    const minLength = opts.minLength ?? 0
    const maxLength = opts.maxLength ?? 16
    const keyOf = opts.key ?? ((v: T) => String(v))
    return {
      generate(rng, size) {
        const target = rng.int(minLength, maxLength)
        const seen = new Set<string>()
        const out: T[] = []
        let attempts = 0
        while (out.length < target && attempts < target * 12 + 20) {
          attempts++
          const v = item.generate(rng, size)
          const k = keyOf(v)
          if (!seen.has(k)) {
            seen.add(k)
            out.push(v)
          }
        }
        return out
      },
      shrink(v) {
        return shrinkArray(v, minLength)
      },
    }
  },

  tuple<T extends readonly Arbitrary<unknown>[]>(
    ...arbs: T
  ): Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never }> {
    type Out = { [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never }
    return {
      generate: (rng, size) => arbs.map(a => a.generate(rng, size)) as unknown as Out,
      *shrink(value) {
        for (let i = 0; i < arbs.length; i++) {
          const s = arbs[i]!.shrink
          if (!s) continue
          let count = 0
          for (const cand of s(value[i])) {
            const next: unknown[] = [...value]
            next[i] = cand
            yield next as unknown as Out
            if (++count >= 8) break
          }
        }
      },
    }
  },

  record<T extends Record<string, Arbitrary<unknown>>>(
    shape: T,
  ): Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never }> {
    type Out = { [K in keyof T]: T[K] extends Arbitrary<infer U> ? U : never }
    const keys = Object.keys(shape) as Array<keyof T>
    return {
      generate(rng, size) {
        const out = {} as Out
        for (const k of keys) {
          out[k] = shape[k]!.generate(rng, size) as Out[typeof k]
        }
        return out
      },
      *shrink(value) {
        for (const k of keys) {
          const s = shape[k]!.shrink
          if (!s) continue
          let count = 0
          for (const cand of s(value[k])) {
            yield { ...value, [k]: cand }
            if (++count >= 6) break
          }
        }
      },
    }
  },

  option<T>(inner: Arbitrary<T>, nilProb = 0.25): Arbitrary<T | undefined> {
    return {
      generate: (rng, size) => rng.bool(nilProb) ? undefined : inner.generate(rng, size),
      *shrink(value) {
        if (value === undefined) return
        yield undefined
        if (inner.shrink) yield* inner.shrink(value)
      },
    }
  },

  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    if (arbs.length === 0) throw new RangeError('oneOf(): empty')
    return {
      generate: (rng, size) => rng.pick(arbs).generate(rng, size),
    }
  },

  frequency<T>(...entries: readonly (readonly [number, Arbitrary<T>])[]): Arbitrary<T> {
    const total = entries.reduce((sum, [w]) => sum + w, 0)
    if (total <= 0) throw new RangeError('frequency(): total weight must be > 0')
    return {
      generate(rng, size) {
        let r = rng.nextFloat() * total
        for (const [w, a] of entries) {
          r -= w
          if (r <= 0) return a.generate(rng, size)
        }
        return entries[entries.length - 1]![1].generate(rng, size)
      },
    }
  },

  map<A, B>(inner: Arbitrary<A>, fn: (a: A) => B): Arbitrary<B> {
    return {
      generate: (rng, size) => fn(inner.generate(rng, size)),
    }
  },

  ipv4(): Arbitrary<string> {
    return {
      generate(rng) {
        if (rng.bool(0.35)) {
          const prefixes = [
            [0, rng.int(0, 255)],
            [10, rng.int(0, 255)],
            [100, rng.int(64, 127)],
            [127, rng.int(0, 255)],
            [169, 254],
            [172, rng.int(16, 31)],
            [192, 0],
            [192, 168],
            [198, rng.int(18, 19)],
            [198, 51],
            [203, 0],
            [rng.int(224, 255), rng.int(0, 255)],
          ]
          const [a, b] = rng.pick(prefixes)!
          return `${a}.${b}.${rng.int(0, 255)}.${rng.int(0, 255)}`
        }
        return `${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`
      },
    }
  },

  jsonValue(maxDepth = 3): Arbitrary<unknown> {
    const leaf = arb.oneOf<unknown>(
      arb.constant(null),
      arb.boolean(),
      arb.integer({ min: -1000, max: 1000 }),
      arb.string({ maxLength: 16 }),
    )
    if (maxDepth <= 0) return leaf
    const child = arb.jsonValue(maxDepth - 1)
    return arb.frequency<unknown>(
      [5, leaf],
      [2, arb.array(child, { maxLength: 4 })],
      [2, arb.map(
        arb.array(arb.tuple(arb.ident(1, 8), child), { maxLength: 4 }),
        (pairs) => Object.fromEntries(pairs),
      )],
    )
  },
}

export interface PropertyOptions {
  readonly numRuns?: number
  readonly seed?: number
  readonly maxShrinkSteps?: number
}

function formatValue(v: unknown): string {
  try {
    const s = JSON.stringify(v)
    return s && s.length > 400 ? s.slice(0, 400) + '…' : String(s)
  } catch {
    return String(v)
  }
}

export function assertProperty<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | void,
  options: PropertyOptions = {},
): void {
  const numRuns = options.numRuns ?? 200
  const seed = options.seed ?? 0x5eed_c0de
  const maxShrinkSteps = options.maxShrinkSteps ?? 200
  const rng = createRng(seed)

  const check = (value: T): { ok: true } | { ok: false; error: unknown } => {
    try {
      const res = predicate(value)
      if (res === false) return { ok: false, error: new Error('Property returned false') }
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  for (let run = 0; run < numRuns; run++) {
    const size = Math.min(40, 1 + Math.floor((run * 40) / Math.max(1, numRuns)))
    const original = arbitrary.generate(rng, size)
    const outcome = check(original)
    if (outcome.ok) continue

    let best = original
    let bestErr = outcome.error
    let shrinks = 0
    if (arbitrary.shrink) {
      let improved = true
      while (improved && shrinks < maxShrinkSteps) {
        improved = false
        for (const cand of arbitrary.shrink(best)) {
          shrinks++
          const next = check(cand)
          if (!next.ok) {
            best = cand
            bestErr = next.error
            improved = true
            break
          }
          if (shrinks >= maxShrinkSteps) break
        }
      }
    }
    const reason = bestErr instanceof Error ? bestErr.message : String(bestErr)
    const err = new Error(
      `Property failed after ${run + 1}/${numRuns} runs (seed=${seed}, shrinks=${shrinks})\n`
      + `Counterexample: ${formatValue(best)}\n`
      + (shrinks > 0 ? `Original input: ${formatValue(original)}\n` : '')
      + `Failure: ${reason}`,
    )
    if (bestErr instanceof Error) err.cause = bestErr
    throw err
  }
}

export async function assertAsyncProperty<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => Promise<boolean | void>,
  options: PropertyOptions = {},
): Promise<void> {
  const numRuns = options.numRuns ?? 100
  const seed = options.seed ?? 0x5eed_c0de
  const maxShrinkSteps = options.maxShrinkSteps ?? 80
  const rng = createRng(seed)

  const check = async (value: T): Promise<{ ok: true } | { ok: false; error: unknown }> => {
    try {
      const res = await predicate(value)
      if (res === false) return { ok: false, error: new Error('Async property returned false') }
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  for (let run = 0; run < numRuns; run++) {
    const size = Math.min(30, 1 + Math.floor((run * 30) / Math.max(1, numRuns)))
    const original = arbitrary.generate(rng, size)
    const outcome = await check(original)
    if (outcome.ok) continue

    let best = original
    let bestErr = outcome.error
    let shrinks = 0
    if (arbitrary.shrink) {
      let improved = true
      while (improved && shrinks < maxShrinkSteps) {
        improved = false
        for (const cand of arbitrary.shrink(best)) {
          shrinks++
          const next = await check(cand)
          if (!next.ok) {
            best = cand
            bestErr = next.error
            improved = true
            break
          }
          if (shrinks >= maxShrinkSteps) break
        }
      }
    }
    const reason = bestErr instanceof Error ? bestErr.message : String(bestErr)
    const err = new Error(
      `Async property failed after ${run + 1}/${numRuns} runs (seed=${seed}, shrinks=${shrinks})\n`
      + `Counterexample: ${formatValue(best)}\n`
      + (shrinks > 0 ? `Original input: ${formatValue(original)}\n` : '')
      + `Failure: ${reason}`,
    )
    if (bestErr instanceof Error) err.cause = bestErr
    throw err
  }
}

export interface ModelCommand<TModel, TReal> {
  readonly label: string
  check(model: Readonly<TModel>): boolean
  run(model: TModel, real: TReal): void | Promise<void>
}

export async function runModelCommands<TModel, TReal>(
  setup: () => { model: TModel; real: TReal } | Promise<{ model: TModel; real: TReal }>,
  commands: readonly ModelCommand<TModel, TReal>[],
  checkInvariant?: (model: Readonly<TModel>, real: TReal, step: number, lastLabel: string) => void | Promise<void>,
): Promise<void> {
  const { model, real } = await setup()
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!
    if (!cmd.check(model)) continue
    await cmd.run(model, real)
    if (checkInvariant) await checkInvariant(model, real, i, cmd.label)
  }
}
