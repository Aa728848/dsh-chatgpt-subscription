import { describe, expect, it } from 'vitest'
import { kimiToSnapshot } from '../../src/client/features/session-quota/adapters.ts'
import { en, zh } from '../../src/client/features/session-quota/locales.ts'
import { formatWindowDurationLabel } from '../../src/client/features/session-quota/model.ts'
import { dictionary as ru } from '../../src/client/locales-ru/session-quota.ts'
import type { KimiCodeUsageWindow, KimiCodeWebStatus } from '../../src/shared/kimi-code-contracts.ts'

const NOW = Date.parse('2026-09-23T18:00:00Z')
const RESETS_AT = Date.parse('2026-10-01T00:00:00Z')

function monthWindow(id: string, label: string, usedPercent: number): KimiCodeUsageWindow {
  return {
    id,
    label,
    usedFraction: usedPercent / 100,
    usedPercent,
    windowDurationMins: 43_200,
    resetsAt: RESETS_AT,
    limit: null,
    used: null,
    remaining: null,
  }
}

function kimiStatus(windows: KimiCodeUsageWindow[]): KimiCodeWebStatus {
  return {
    authenticated: true,
    quota: { planName: 'Allegretto', windows, extraUsage: null, fetchedAt: NOW },
  } as unknown as KimiCodeWebStatus
}

const membership = monthWindow('limit_month_total', 'Monthly (membership)', 84)
const code = monthWindow('limit_month_code', 'Monthly (Kimi Code)', 48)

describe('Kimi Code session quota', () => {
  it('shows the membership-wide and Kimi Code monthly pools as distinct limits', () => {
    const snapshot = kimiToSnapshot(kimiStatus([membership, code]), undefined, zh, NOW)

    expect(snapshot?.planBadge).toBe('Allegretto')
    expect(snapshot?.bars.map(({ key, label, remainingPercent, resetText }) => ({ key, label, remainingPercent, resetText }))).toEqual([
      { key: 'limit_month_total', label: '会员共享月限额', remainingPercent: 16, resetText: '7 天 6 小时后重置' },
      { key: 'limit_month_code', label: 'Kimi Code 月限额', remainingPercent: 52, resetText: '7 天 6 小时后重置' },
    ])
    expect(snapshot?.summaryPercent).toBe(16)
  })

  it('keeps each label attached to its own pool when the upstream order changes', () => {
    const snapshot = kimiToSnapshot(kimiStatus([code, membership]), undefined, zh, NOW)
    const byKey = Object.fromEntries(snapshot!.bars.map(bar => [bar.key, { label: bar.label, remainingPercent: bar.remainingPercent }]))

    expect(byKey).toEqual({
      limit_month_total: { label: '会员共享月限额', remainingPercent: 16 },
      limit_month_code: { label: 'Kimi Code 月限额', remainingPercent: 52 },
    })
  })

  it.each([
    [zh, '会员共享月限额', 'Kimi Code 月限额'],
    [en, 'Membership monthly limit', 'Kimi Code monthly limit'],
    [ru, 'Месячный лимит подписки', 'Месячный лимит Kimi Code'],
  ])('localizes both monthly pools', (dict, membershipLabel, codeLabel) => {
    const snapshot = kimiToSnapshot(kimiStatus([membership, code]), undefined, dict, NOW)
    expect(snapshot?.bars.map(bar => bar.label)).toEqual([membershipLabel, codeLabel])
  })

  it.each([
    [monthWindow('monthTotal', 'ignored', 20), '会员共享月限额'],
    [monthWindow('monthCode', 'ignored', 20), 'Kimi Code 月限额'],
    [monthWindow('renamed', 'Monthly (membership)', 20), '会员共享月限额'],
    [monthWindow('renamed', 'Monthly (Kimi Code)', 20), 'Kimi Code 月限额'],
    [monthWindow('another-month-pool', 'Custom monthly pool', 20), '月限额'],
  ])('resolves known pools by id or host label and leaves unknown pools generic', (win, expected) => {
    const snapshot = kimiToSnapshot(kimiStatus([win]), undefined, zh, NOW)
    expect(snapshot?.bars.map(bar => bar.label)).toEqual([expected])
  })

  it('leaves the generic formatter unchanged for other providers', () => {
    expect(formatWindowDurationLabel(43_200, 'custom', zh)).toBe('月限额')
    expect(formatWindowDurationLabel(43_200, 'custom', en)).toBe('Monthly limit')
    expect(formatWindowDurationLabel(43_200, 'custom', ru)).toBe('Месячный лимит')
  })
})
