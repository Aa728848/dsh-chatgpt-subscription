import { describe, expect, it } from 'vitest'
import {
  isQoderSotaBucketUsable,
  isQoderSotaModel,
  isQoderSotaModelEntry,
  isQoderSotaPackage,
  qoderSotaRemaining,
} from '../../../src/host/providers/qoder/sota.ts'
import type { QoderQuotaBucketDto, QoderQuotaSnapshotDto } from '../../../src/shared/qoder-contracts.ts'

const NOW = 1_796_000_000_000

function bucket(overrides: Partial<QoderQuotaBucketDto> = {}): QoderQuotaBucketDto {
  return {
    kind: 'sota',
    total: 10_000,
    used: 0,
    remaining: 10_000,
    unit: 'credits',
    expiresAt: NOW + 60_000,
    available: true,
    ...overrides,
  }
}

function snapshot(buckets: QoderQuotaBucketDto[]): QoderQuotaSnapshotDto {
  return {
    buckets,
    expiresAt: null,
    quotaExceeded: false,
    upgradeUrl: null,
    fetchedAt: NOW,
    region: 'global',
  }
}

describe('Qoder SOTA 模型身份', () => {
  it('只认实时目录证明的四个精确 id / key', () => {
    for (const model of ['Sonus', 'Cantus', 'smodel', 'cmodel']) expect(isQoderSotaModel(model)).toBe(true)
    for (const model of ['sonus', 'Sonus-Pro', 'smodel_latest', 'CantusX', 'cmodel-preview', ' Sonus']) {
      expect(isQoderSotaModel(model)).toBe(false)
    }
  })

  it('目录行按公开 id 或上游 key 精确识别，不从相似名称继承', () => {
    expect(isQoderSotaModelEntry({ id: 'Sonus', upstreamKey: 'smodel' })).toBe(true)
    expect(isQoderSotaModelEntry({ id: 'Cantus', upstreamKey: 'cmodel' })).toBe(true)
    expect(isQoderSotaModelEntry({ id: 'Sonus-Pro', upstreamKey: 'smodel_latest' })).toBe(false)
  })
})

describe('Qoder SOTA 专属积分包身份', () => {
  it('只认 title 维度里的 sota model series', () => {
    expect(isQoderSotaPackage({
      displayLabels: [
        { dimension: 'description', value: 'sota model series description' },
        { dimension: 'title', value: 'sota model series' },
      ],
    })).toBe(true)
    expect(isQoderSotaPackage({
      displayLabels: [{ dimension: 'description', value: 'used by the Sonus model' }],
    })).toBe(false)
    expect(isQoderSotaPackage({
      displayLabels: [{ dimension: 'title', value: 'sota model series pro' }],
    })).toBe(false)
    expect(isQoderSotaPackage({
      displayLabels: [{ dimension: 'title', value: 'SOTA MODEL SERIES' }],
    })).toBe(false)
    expect(isQoderSotaPackage({ displayLabels: [{ dimension: 'title', value: 'qbot model series' }] })).toBe(false)
  })
})

describe('Qoder SOTA 可用性', () => {
  it('多份有效包按余额求和，普通 Credits 不参与', () => {
    const value = snapshot([
      bucket({ remaining: 7_000 }),
      bucket({ remaining: 3_000, expiresAt: NOW + 120_000 }),
      { kind: 'personal', total: 20_000, used: 0, remaining: 20_000, unit: 'credits' },
    ])
    expect(qoderSotaRemaining(value, NOW)).toBe(10_000)
  })

  it('用完、过期、不可用、未知状态、缺到期时间或读不到余额都算没有', () => {
    const unusable: QoderQuotaBucketDto[] = [
      bucket({ remaining: 0 }),
      bucket({ expiresAt: NOW }),
      bucket({ expiresAt: NOW - 1 }),
      bucket({ available: false }),
      bucket({ expiresAt: null }),
      bucket({ expiresAt: undefined }),
      bucket({ remaining: null }),
      { kind: 'add-on', total: 500, used: 0, remaining: 500, unit: 'credits' },
    ]
    for (const row of unusable) expect(isQoderSotaBucketUsable(row, NOW)).toBe(false)
    expect(qoderSotaRemaining(snapshot(unusable), NOW)).toBe(0)
  })
})
