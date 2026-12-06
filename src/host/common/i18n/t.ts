import { SUPPORTED_LOCALES, type LocaleId } from '../../../shared/i18n-contracts.ts'
import { en } from './en.ts'
import { ru } from './ru.ts'
import { zh, type HostLocaleKey } from './zh.ts'
import { currentLocale } from './runtime.ts'

const DICTIONARIES: Readonly<Record<LocaleId, Readonly<Record<HostLocaleKey, string>>>> = { zh, en, ru }

export function translate(locale: LocaleId, key: HostLocaleKey, params?: Record<string, unknown>): string {
  const table = DICTIONARIES[locale] ?? zh
  const template = table[key] ?? zh[key] ?? key
  return interpolate(template, params)
}

export function t(key: HostLocaleKey, params?: Record<string, unknown>): string {
  return translate(currentLocale(), key, params)
}

/**
 * An absent placeholder stays visible instead of becoming silently empty, so a
 * mis-wired call shows up.
 */
export function interpolate(template: string, params?: Record<string, unknown>): string {
  if (params === undefined) return template
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (whole, name: string) => {
    const value = params[name]
    if (value === undefined || value === null) return whole
    return String(value)
  })
}

export const HOST_LOCALES: readonly LocaleId[] = SUPPORTED_LOCALES
