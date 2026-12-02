import { beforeEach, describe, expect, it } from 'vitest'
import {
  QODER_AFFINITY_MAX_SESSIONS,
  qoderAffinityHint,
  rememberQoderAffinity,
  resetQoderAffinityForTests,
} from '../../../src/host/providers/qoder/account-affinity.ts'

describe('Qoder 会话账号亲和', () => {
  beforeEach(() => resetQoderAffinityForTests())

  it('同一会话优先上一轮账号，不同会话互不影响', () => {
    rememberQoderAffinity('session-a', 'account-1')
    expect(qoderAffinityHint('session-a')).toEqual({ preferAccountIds: ['account-1'] })
    expect(qoderAffinityHint('session-b')).toBeUndefined()
  })

  it('会话没有记录或 id 为空时不下发偏好', () => {
    expect(qoderAffinityHint(undefined)).toBeUndefined()
    expect(qoderAffinityHint('  ')).toBeUndefined()
  })

  it('只保留最近使用的若干个会话', () => {
    for (let i = 0; i < QODER_AFFINITY_MAX_SESSIONS + 2; i += 1) {
      rememberQoderAffinity('session-' + i, 'account-' + i)
    }
    expect(qoderAffinityHint('session-0')).toBeUndefined()
    expect(qoderAffinityHint('session-' + (QODER_AFFINITY_MAX_SESSIONS + 1))).toEqual({
      preferAccountIds: ['account-' + (QODER_AFFINITY_MAX_SESSIONS + 1)],
    })
  })
})

