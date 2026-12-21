import { isRecord } from '../../common/json-utils.ts'
import type { WorkBuddyModelRule } from '../../../shared/workbuddy-contracts.ts'

function strings(value: unknown, allowEmpty: boolean): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) throw new Error('Expected a string array.')
  const out = value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') throw new Error('Expected non-empty strings.')
    return entry.trim()
  })
  if (new Set(out).size !== out.length) throw new Error('Duplicate entries are not allowed.')
  return out
}

export function validateWorkBuddyModelRules(value: unknown): WorkBuddyModelRule[] {
  if (!Array.isArray(value)) throw new Error('modelRules must be an array.')
  const ids = new Set<string>()
  return value.map((raw) => {
    if (!isRecord(raw)) throw new Error('Each model rule must be an object.')
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (id === '' || name === '' || name.length > 40) throw new Error('Model rule id and name are required; names are limited to 40 characters.')
    if (ids.has(id)) throw new Error(`Duplicate model rule id: ${id}`)
    ids.add(id)
    if (raw.mode !== 'allow' && raw.mode !== 'deny') throw new Error(`Unsupported model rule mode for ${name}.`)
    return {
      id,
      name,
      mode: raw.mode,
      modelIds: strings(raw.modelIds, false),
      accountIds: strings(raw.accountIds, true),
    }
  })
}

export function normalizeWorkBuddyModelRules(value: unknown): WorkBuddyModelRule[] {
  if (!Array.isArray(value)) return []
  const out: WorkBuddyModelRule[] = []
  const ids = new Set<string>()
  for (const raw of value) {
    try {
      const [rule] = validateWorkBuddyModelRules([raw])
      if (ids.has(rule.id)) continue
      ids.add(rule.id)
      out.push(rule)
    } catch {
      // A malformed stored rule is inert; a malformed settings patch is rejected above instead.
    }
  }
  return out
}

export function workBuddyModelRuleAllows(
  rules: readonly WorkBuddyModelRule[],
  accountAliases: readonly string[],
  model: string,
): boolean {
  const aliases = new Set(accountAliases)
  const assigned = rules.filter((rule) => rule.accountIds.some((id) => aliases.has(id)))
  if (assigned.some((rule) => rule.mode === 'deny' && rule.modelIds.includes(model))) return false
  const allows = assigned.filter((rule) => rule.mode === 'allow')
  return allows.length === 0 || allows.some((rule) => rule.modelIds.includes(model))
}

export interface WorkBuddyRuleAccount {
  id: string
  aliases: readonly string[]
}

export function workBuddyModelRuleBlockedIds(
  rules: readonly WorkBuddyModelRule[],
  accounts: readonly WorkBuddyRuleAccount[],
  model: string,
): Set<string> {
  const blocked = new Set<string>()
  for (const account of accounts) {
    if (!workBuddyModelRuleAllows(rules, account.aliases, model)) blocked.add(account.id)
  }
  return blocked
}
