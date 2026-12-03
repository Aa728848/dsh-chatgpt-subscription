/**
 * 签到界面的两条硬约束。
 *
 * 1. **默认关闭时什么都不渲染**：签到会以用户账号调上游，界面不能让人误以为它是默认开着的；
 * 2. **三语齐全**：签到的每个键在 zh / en / ru 都存在——漏一个，非中文用户就会看到原始键名
 *    （或者干脆看到中文），而类型系统只能管住 zh 与 en 的字典互相覆盖。
 */
import { describe, expect, it } from 'vitest'
import { checkinBodyVisible } from '../../../src/client/providers/qoder/QoderCheckin.tsx'
import { en, zh } from '../../../src/client/providers/qoder/locales.ts'
import { dictionary as qoderRu } from '../../../src/client/locales-ru/qoder.ts'

const CHECKIN_KEYS = [
  'checkinTitle', 'checkinHint', 'checkinToggle', 'campaignsEmpty',
  'claim', 'claiming', 'claimSucceeded', 'checkinFailed', 'campaignClaimed',
  'campaignNotClaimable', 'campaignReward',
] as const

describe('签到界面', () => {
  it('默认关闭时不渲染任何签到内容', () => {
    expect(checkinBodyVisible(false)).toBe(false)
    expect(checkinBodyVisible(true)).toBe(true)
  })

  it('签到文案在三种语言里都存在且非空', () => {
    for (const key of CHECKIN_KEYS) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
      expect((qoderRu as Record<string, string>)[key]?.length ?? 0).toBeGreaterThan(0)
    }
  })
})
