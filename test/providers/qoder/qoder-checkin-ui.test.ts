import { describe, expect, it } from 'vitest'
import { autoClaimVisible, checkinBodyVisible } from '../../../src/client/providers/qoder/QoderCheckin.tsx'
import { en, zh } from '../../../src/client/providers/qoder/locales.ts'
import { dictionary as qoderRu } from '../../../src/client/locales-ru/qoder.ts'

const CHECKIN_KEYS = [
  'checkinTitle', 'checkinHint', 'checkinToggle', 'campaignsEmpty',
  'checkinAutoToggle', 'checkinAutoHint',
  'claim', 'claiming', 'claimSucceeded', 'checkinFailed', 'campaignClaimed',
  'campaignNotClaimable', 'campaignReward',
] as const

describe('签到界面', () => {
  it('默认关闭时不渲染任何签到内容', () => {
    expect(checkinBodyVisible(false)).toBe(false)
    expect(checkinBodyVisible(true)).toBe(true)
    expect(autoClaimVisible(false)).toBe(false)
    expect(autoClaimVisible(true)).toBe(true)
  })

  it('签到文案在三种语言里都存在且非空', () => {
    for (const key of CHECKIN_KEYS) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
      expect((qoderRu as Record<string, string>)[key]?.length ?? 0).toBeGreaterThan(0)
    }
  })
})
