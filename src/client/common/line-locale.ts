/** Dictionary-shaped view whose values resolve through the active locale, without remounting cards. */
import { useMemo, useSyncExternalStore } from 'react'
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'

type BoundTranslate = (key: string, params?: Record<string, unknown>) => string

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const ZERO_REVISION = (): number => 0

let runtime: LocaleRuntime | undefined
let subscribe: (listener: () => void) => () => void = NOOP_SUBSCRIBE
let revision: () => number = ZERO_REVISION
const bound = new Map<string, BoundTranslate>()

export function installLineLocale(locale: LocaleRuntime): void {
  runtime = locale
  // `register`/`bind` are the whole contract a dictionary needs; getSnapshot/subscribe makes a locale switch reach a mounted card.
  // A test double with only the first half still renders, keeping its text until something else re-renders it.
  subscribe = typeof locale?.subscribe === 'function' ? (listener) => locale.subscribe(listener) : NOOP_SUBSCRIBE
  revision = typeof locale?.getSnapshot === 'function' ? () => locale.getSnapshot().revision : ZERO_REVISION
  bound.clear()
}

function translatorOf(ns: string): BoundTranslate | undefined {
  if (runtime === undefined) return undefined
  const cached = bound.get(ns)
  if (cached !== undefined) return cached
  let translate: BoundTranslate
  try {
    translate = runtime.bind(ns) as BoundTranslate
  } catch {
    // An older harness without the locale service: fall back to the dictionary.
    return undefined
  }
  bound.set(ns, translate)
  return translate
}

export function useLineDict<D extends Record<string, string>>(ns: string, fallback: D): D {
  // A locale switch or late dictionary registration bumps the revision; without it a card outside a slot outlet would keep old strings.
  // The card keeps rendering until something else re-renders it.
  useSyncExternalStore(subscribe, revision, revision)
  return useMemo(() => liveDict(ns, fallback) as D, [ns, fallback])
}

function liveDict<D extends Record<string, string>>(ns: string, fallback: D): Record<string, string> {
  const translate = translatorOf(ns)
  const view: Record<string, string> = {}
  for (const key of Object.keys(fallback)) {
    Object.defineProperty(view, key, {
      enumerable: true,
      configurable: false,
      get: () => translate === undefined ? fallback[key] : translate(key),
    })
  }
  return view
}
