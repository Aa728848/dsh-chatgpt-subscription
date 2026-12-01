/**
 * 协议族（cosy-clienttype）的回落判定。
 *
 * 钉的是：请求成功且拿到目录就用新族；**只有上游答了空目录**才用旧族再探一次；请求本身
 * 失败（离线/鉴权）不探测，直接交给随包兜底；判定结果在进程内记住且只探一次。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { resolveQoderCatalog, type QoderCatalogEntry } from '../../../src/host/providers/qoder/client.ts'
import { qoderActiveClientType, resetQoderClientType } from '../../../src/host/providers/qoder/client-type.ts'
import { COSY_CLIENT_TYPE, COSY_CLIENT_TYPE_LEGACY } from '../../../src/host/providers/qoder/types.ts'

type ProbeResult = { ok: boolean; entries: QoderCatalogEntry[] }
type Probe = (clientType: string) => Promise<ProbeResult>

/** 记录每次探测用了哪一族的探针：`table` 给条数，缺省 0 条但成功。 */
function probeOf(
  table: Record<string, number>,
  options: { fail?: boolean } = {},
): { probe: Probe; calls: string[] } {
  const calls: string[] = []
  const probe: Probe = async (clientType) => {
    calls.push(clientType)
    if (options.fail === true) return { ok: false, entries: [] }
    const count = table[clientType] ?? 0
    // 判定只看条数，不读字段：形状用断言造假数据即可。
    const entries = Array.from({ length: count }, (_, index) => ({ id: clientType + '-' + index })) as unknown as QoderCatalogEntry[]
    return { ok: true, entries }
  }
  return { probe, calls }
}

beforeEach(() => {
  resetQoderClientType()
})

describe('Qoder 协议族回落', () => {
  it('新协议族拿到目录就到此为止：不额外探测旧族', async () => {
    const { probe, calls } = probeOf({ [COSY_CLIENT_TYPE]: 3 })
    const entries = await resolveQoderCatalog(probe)
    expect(entries).toHaveLength(3)
    expect(calls).toEqual([COSY_CLIENT_TYPE])
    expect(qoderActiveClientType()).toBe(COSY_CLIENT_TYPE)
  })

  it('新协议族答了空目录 → 用旧族再探一次，谁有目录用谁', async () => {
    const { probe, calls } = probeOf({ [COSY_CLIENT_TYPE]: 0, [COSY_CLIENT_TYPE_LEGACY]: 5 })
    const entries = await resolveQoderCatalog(probe)
    expect(entries).toHaveLength(5)
    expect(calls).toEqual([COSY_CLIENT_TYPE, COSY_CLIENT_TYPE_LEGACY])
    // 判定被记住：后续请求直接用旧族（对话请求的头也走同一个取值）。
    expect(qoderActiveClientType()).toBe(COSY_CLIENT_TYPE_LEGACY)
  })

  it('请求本身失败不是「这一族没目录」的证据：不探测，直接交给随包兜底', async () => {
    const { probe, calls } = probeOf({}, { fail: true })
    expect(await resolveQoderCatalog(probe)).toEqual([])
    expect(calls).toEqual([COSY_CLIENT_TYPE])
  })

  it('回落到旧族之后不再回头试新族，也不再探测', async () => {
    const first = probeOf({ [COSY_CLIENT_TYPE]: 0, [COSY_CLIENT_TYPE_LEGACY]: 4 })
    await resolveQoderCatalog(first.probe)
    const second = probeOf({ [COSY_CLIENT_TYPE]: 9, [COSY_CLIENT_TYPE_LEGACY]: 4 })
    const entries = await resolveQoderCatalog(second.probe)
    expect(entries).toHaveLength(4)
    expect(second.calls).toEqual([COSY_CLIENT_TYPE_LEGACY])
  })

  it('两族都是空目录：钉住新协议族，且一个进程只探一次', async () => {
    const first = probeOf({ [COSY_CLIENT_TYPE]: 0, [COSY_CLIENT_TYPE_LEGACY]: 0 })
    expect(await resolveQoderCatalog(first.probe)).toEqual([])
    expect(first.calls).toEqual([COSY_CLIENT_TYPE, COSY_CLIENT_TYPE_LEGACY])
    expect(qoderActiveClientType()).toBe(COSY_CLIENT_TYPE)

    const second = probeOf({ [COSY_CLIENT_TYPE]: 0, [COSY_CLIENT_TYPE_LEGACY]: 0 })
    await resolveQoderCatalog(second.probe)
    expect(second.calls).toEqual([COSY_CLIENT_TYPE])
  })
})
