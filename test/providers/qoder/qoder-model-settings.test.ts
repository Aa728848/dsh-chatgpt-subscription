import { mkdtempSync, readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  QODER_SELECTION_VERSION,
  QoderModelSettingsStore,
  defaultQoderModelSettings,
  mergeQoderSettings,
  needsQoderSelectionMigration,
  parseQoderModelSettings,
  registerQoderPreferenceStore,
  type QoderModelSettings,
} from '../../../src/host/providers/qoder/token-store.ts'
import { QODER_MAX_OUTPUT_TOKENS_CEILING } from '../../../src/host/providers/qoder/output-budget.ts'

function settings(overrides: Partial<QoderModelSettings> = {}): QoderModelSettings {
  return { ...defaultQoderModelSettings(), ...overrides }
}

describe('parseQoderModelSettings（三态解析）', () => {
  it('出厂是 null：不过滤，而不是一份写死的白名单', () => {
    expect(defaultQoderModelSettings().enabledModelIds).toBeNull()
    expect(parseQoderModelSettings({}).enabledModelIds).toBeNull()
    expect(parseQoderModelSettings(undefined).enabledModelIds).toBeNull()
  })

  it('空数组如实保留：用户明确全关，不许被读成缺省', () => {
    expect(parseQoderModelSettings({
      enabledModelIds: [],
      selectionVersion: QODER_SELECTION_VERSION,
    }).enabledModelIds).toEqual([])
  })

  it('非数组（字符串 / 数字 / 对象）一律回落成 null', () => {
    expect(parseQoderModelSettings({ enabledModelIds: 'Lite' }).enabledModelIds).toBeNull()
    expect(parseQoderModelSettings({ enabledModelIds: 3 }).enabledModelIds).toBeNull()
    expect(parseQoderModelSettings({ enabledModelIds: { a: 1 } }).enabledModelIds).toBeNull()
    expect(parseQoderModelSettings({ enabledModelIds: null }).enabledModelIds).toBeNull()
  })

  it('数组里混进来的非字符串被丢掉，剩下的顺序不变', () => {
    expect(parseQoderModelSettings({ enabledModelIds: [1, 'Lite', null, 'Ultimate'] }).enabledModelIds)
      .toEqual(['Lite', 'Ultimate'])
  })
})

describe('mergeQoderSettings（三态补丁）', () => {
  it('null 与 [] 都是真实值，只有 undefined 才是「没带这个字段」', () => {
    expect(mergeQoderSettings(settings({ enabledModelIds: ['Lite'] }), { enabledModelIds: [] }).enabledModelIds)
      .toEqual([])
    expect(mergeQoderSettings(settings({ enabledModelIds: [] }), { enabledModelIds: null }).enabledModelIds)
      .toBeNull()
    expect(mergeQoderSettings(settings({ enabledModelIds: ['Lite'] }), {}).enabledModelIds)
      .toEqual(['Lite'])
    expect(mergeQoderSettings(settings({ enabledModelIds: null }), { enabled: false }).enabledModelIds)
      .toBeNull()
  })

  it('SOTA 保护默认关闭，只有显式补丁才会改变', () => {
    expect(defaultQoderModelSettings().sotaModelsRequireCredits).toBe(false)
    expect(parseQoderModelSettings({}).sotaModelsRequireCredits).toBe(false)
    expect(parseQoderModelSettings({ sotaModelsRequireCredits: 'true' }).sotaModelsRequireCredits).toBe(false)
    expect(mergeQoderSettings(settings(), { sotaModelsRequireCredits: true }).sotaModelsRequireCredits).toBe(true)
    expect(mergeQoderSettings(settings({ sotaModelsRequireCredits: true }), {}).sotaModelsRequireCredits).toBe(true)
    expect(mergeQoderSettings(settings({ sotaModelsRequireCredits: true }), { enabled: false }).sotaModelsRequireCredits).toBe(true)
  })
})

describe('QoderModelSettingsStore（落盘往返）', () => {
  it('三种状态都能写进去再原样读回来（写后回读校验不会把 null 折成 []）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-settings-'))
    const store = new QoderModelSettingsStore(path.join(dir, 'models.json'))

    const cleared = await store.updateSettings({ enabledModelIds: [] })
    expect(cleared.enabledModelIds).toEqual([])
    expect((await store.read()).enabledModelIds).toEqual([])
    // 文件里真的写着 []，不是被省略成一个「缺省」。
    expect(JSON.parse(readFileSync(store.path(), 'utf8')).enabledModelIds).toEqual([])

    const whitelisted = await store.updateSettings({ enabledModelIds: ['Lite'] })
    expect(whitelisted.enabledModelIds).toEqual(['Lite'])

    const unfiltered = await store.updateSettings({ enabledModelIds: null })
    expect(unfiltered.enabledModelIds).toBeNull()
    expect((await store.read()).enabledModelIds).toBeNull()
    expect(JSON.parse(readFileSync(store.path(), 'utf8')).enabledModelIds).toBeNull()
  })

  it('SOTA 保护在文件后端原样往返', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-settings-sota-'))
    const store = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    expect((await store.read()).sotaModelsRequireCredits).toBe(false)
    await store.updateSettings({ sotaModelsRequireCredits: true })
    expect((await store.read()).sotaModelsRequireCredits).toBe(true)
    expect(JSON.parse(readFileSync(store.path(), 'utf8')).sotaModelsRequireCredits).toBe(true)
  })
})

describe('旧版本 \`[]\` 的一次性迁移（selectionVersion）', () => {
  function legacyDocument(): Record<string, unknown> {
    return {
      enabled: true,
      enabledModelIds: [],
      contextWindowOverrides: {},
      defaultReasoningEffort: null,
      selectedAccountId: null,
    }
  }

  it('无标记 + [] → 读成 null（不过滤），并且落盘后带上标记', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-migrate-'))
    const store = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await fs.writeFile(store.path(), JSON.stringify(legacyDocument(), null, 2) + '\n', 'utf8')

    expect((await store.read()).enabledModelIds).toBeNull()

    const onDisk = JSON.parse(readFileSync(store.path(), 'utf8')) as Record<string, unknown>
    expect(onDisk.selectionVersion).toBe(QODER_SELECTION_VERSION)
    expect(onDisk.enabledModelIds).toBeNull()
  })

  it('迁移后用户点「全不选」写入 [] → 再读仍然是 []（不被二次迁移翻回 null）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-migrate2-'))
    const store = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await fs.writeFile(store.path(), JSON.stringify(legacyDocument(), null, 2) + '\n', 'utf8')

    expect((await store.read()).enabledModelIds).toBeNull()

    const cleared = await store.updateSettings({ enabledModelIds: [] })
    expect(cleared.enabledModelIds).toEqual([])

    expect((await store.read()).enabledModelIds).toEqual([])
    const onDisk = JSON.parse(readFileSync(store.path(), 'utf8')) as Record<string, unknown>
    expect(onDisk.enabledModelIds).toEqual([])
    expect(onDisk.selectionVersion).toBe(QODER_SELECTION_VERSION)
  })

  it('有标记 + [] → 如实保留 []（这就是用户明确全关）', () => {
    expect(parseQoderModelSettings({
      enabled: true,
      enabledModelIds: [],
      contextWindowOverrides: {},
      defaultReasoningEffort: null,
      selectedAccountId: null,
      selectionVersion: QODER_SELECTION_VERSION,
    }).enabledModelIds).toEqual([])
  })

  it('幂等：连续解析两次结果相同，迁移判据在第二次就是 false', () => {
    const legacy = legacyDocument()
    const once = parseQoderModelSettings(legacy)
    const twice = parseQoderModelSettings(legacy)
    expect(twice).toEqual(once)
    expect(needsQoderSelectionMigration(legacy)).toBe(true)
    expect(needsQoderSelectionMigration(once)).toBe(false)
    expect(parseQoderModelSettings(once).enabledModelIds).toBeNull()
  })

  it('无标记但非空白名单不迁移：那本来就是显式选择', () => {
    expect(parseQoderModelSettings({ enabledModelIds: ['Lite'] }).enabledModelIds).toEqual(['Lite'])
    expect(needsQoderSelectionMigration({ enabledModelIds: ['Lite'] })).toBe(false)
  })

  it('无标记且缺字段 → null（缺失本来就不是「全关」）', () => {
    expect(parseQoderModelSettings({ enabled: true }).enabledModelIds).toBeNull()
    expect(needsQoderSelectionMigration({ enabled: true })).toBe(false)
  })

  it('写出去的文档一定带标记：merge 与 store 两条路径都不例外', async () => {
    expect(mergeQoderSettings(defaultQoderModelSettings(), { enabledModelIds: [] }).selectionVersion)
      .toBe(QODER_SELECTION_VERSION)

    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-migrate3-'))
    const store = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await store.updateSettings({ enabledModelIds: [] })
    expect(JSON.parse(readFileSync(store.path(), 'utf8')).selectionVersion).toBe(QODER_SELECTION_VERSION)
  })
})

describe('registerQoderPreferenceStore（register 接缝上的三态）', () => {
  function memorySettings(initial: Record<string, unknown> = {}): {
    service: unknown
    written: Record<string, unknown>[]
  } {
    let value: Record<string, unknown> = { ...initial }
    const written: Record<string, unknown>[] = []
    const scope = {
      get: () => value,
      update: async (patch: Record<string, unknown>) => {
        written.push(patch)
        value = { ...value, ...patch }
      },
      watch: () => () => undefined,
    }
    return {
      service: { register: () => scope },
      written,
    }
  }

  it('null 写进去还是 null，不会被折成 []', async () => {
    const { service, written } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg-')), 'models.json')))
    await store.update({ enabledModelIds: null })
    expect(written[written.length - 1]?.enabledModelIds).toBeNull()
    expect(store.status().enabledModelIds).toBeNull()
  })

  it('[] 读回来还是 []（旧实现在这里把空数组当缺省丢掉了）', async () => {
    const { service } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg2-')), 'models.json')))
    await store.update({ enabledModelIds: [] })
    expect(store.status().enabledModelIds).toEqual([])
  })

  it('白名单原样往返', async () => {
    const { service } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg3-')), 'models.json')))
    await store.update({ enabledModelIds: ['Lite', 'Ultimate'] })
    expect(store.status().enabledModelIds).toEqual(['Lite', 'Ultimate'])
  })

  it('缺省时读出来是 null（不过滤），不是 []', () => {
    const { service } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg4-')), 'models.json')))
    expect(store.status().enabledModelIds).toBeNull()
  })

  it('旧版 register 文档（无标记 + []）也迁移成 null：两条后端同一套规则', async () => {
    // 所以 register 文档里同样会留下没有标记的 []。schema 的缺省值必须是 0（旧版），
    // 否则这些文档会被读成「全关」——文件后端修好了、register 还坏着的经典来路。
    const { service, written } = memorySettings({ enabledModelIds: [] })
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg5-')), 'models.json')))
    expect(store.status().enabledModelIds).toBeNull()

    await store.update({ enabled: true })
    expect(written[written.length - 1]?.selectionVersion).toBe(QODER_SELECTION_VERSION)

    await store.update({ enabledModelIds: [] })
    expect(store.status().enabledModelIds).toEqual([])
  })

  it('签到开关也存得下：schema 与 update 两条路都带着它', async () => {
    // 那是「文件后端修好了、register 还坏着」的同一个坑。
    const { service, written } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg6-')), 'models.json')))

    expect(store.status().checkinEnabled).toBe(false)

    await store.update({ checkinEnabled: true })
    expect(written[written.length - 1]?.checkinEnabled).toBe(true)
    expect(store.status().checkinEnabled).toBe(true)

    await store.update({ enabled: false })
    expect(store.status().checkinEnabled).toBe(true)
  })

  it('自动领取开关也存得下，且不随其它设置补丁丢失', async () => {
    const { service, written } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg7-')), 'models.json')))

    expect(store.status().checkinAutoClaim).toBe(false)

    await store.update({ checkinAutoClaim: true })
    expect(written[written.length - 1]?.checkinAutoClaim).toBe(true)
    expect(store.status().checkinAutoClaim).toBe(true)

    await store.update({ enabled: false })
    expect(store.status().checkinAutoClaim).toBe(true)
  })

  it('SOTA 保护在 register 后端存得下，旧文档缺字段时保持关闭', async () => {
    const { service, written } = memorySettings()
    const store = registerQoderPreferenceStore(service, new QoderModelSettingsStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'qoder-reg-sota-')), 'models.json')))

    expect(store.status().sotaModelsRequireCredits).toBe(false)
    await store.update({ sotaModelsRequireCredits: true })
    expect(written[written.length - 1]?.sotaModelsRequireCredits).toBe(true)
    expect(store.status().sotaModelsRequireCredits).toBe(true)

    await store.update({ enabled: false })
    expect(store.status().sotaModelsRequireCredits).toBe(true)
  })
})

/**
 * 签到开关的默认值与解析。
 *
 * 默认必须是**关闭**：签到会以用户账号真的调上游并领取奖励，不能因为升级插件就悄悄开始做。
 * 解析同样只认显式 true——旧文档里没有这个键，不能被读成开启。
 */
describe('签到开关', () => {
  it('全新安装默认关闭', () => {
    expect(defaultQoderModelSettings().checkinEnabled).toBe(false)
    expect(defaultQoderModelSettings().checkinAutoClaim).toBe(false)
  })

  it('只有显式 true 才开启，其它值一律关', () => {
    expect(parseQoderModelSettings({ checkinEnabled: true }).checkinEnabled).toBe(true)
    expect(parseQoderModelSettings({ checkinEnabled: false }).checkinEnabled).toBe(false)
    expect(parseQoderModelSettings({ checkinEnabled: 'yes' }).checkinEnabled).toBe(false)
    expect(parseQoderModelSettings({}).checkinEnabled).toBe(false)
    expect(parseQoderModelSettings({ checkinAutoClaim: true }).checkinAutoClaim).toBe(true)
    expect(parseQoderModelSettings({ checkinAutoClaim: 'yes' }).checkinAutoClaim).toBe(false)
    expect(parseQoderModelSettings({}).checkinAutoClaim).toBe(false)
  })

  it('补丁只改自己带的字段：不带 checkinEnabled 时保持原值', () => {
    const current = { ...defaultQoderModelSettings(), checkinEnabled: true }
    expect(mergeQoderSettings(current, { enabled: false }).checkinEnabled).toBe(true)
    expect(mergeQoderSettings(current, { checkinEnabled: false }).checkinEnabled).toBe(false)
    expect(mergeQoderSettings(current, { enabled: false }).checkinAutoClaim).toBe(false)
    expect(mergeQoderSettings(current, { checkinAutoClaim: true }).checkinAutoClaim).toBe(true)
  })
})

describe('maxTokensOverrides（逐模型单次输出上限）', () => {
  it('默认为空对象，严格校验正安全整数与上限并静默忽略非法项', () => {
    expect(defaultQoderModelSettings().maxTokensOverrides).toEqual({})
    expect(parseQoderModelSettings({}).maxTokensOverrides).toEqual({})
    expect(parseQoderModelSettings({
      maxTokensOverrides: {
        'Kimi-K3.2-Flash': 100_000,
        Maxed: QODER_MAX_OUTPUT_TOKENS_CEILING,
        Over: QODER_MAX_OUTPUT_TOKENS_CEILING + 1,
        Zero: 0,
        Negative: -1,
        Decimal: 64_000.5,
        Text: '100000',
        NullValue: null,
        '   ': 32_000,
      },
    }).maxTokensOverrides).toEqual({
      'Kimi-K3.2-Flash': 100_000,
      Maxed: QODER_MAX_OUTPUT_TOKENS_CEILING,
    })
  })

  it('merge 支持 null 删除单个覆盖且忽略非法补丁值不损坏已有项', () => {
    const start = mergeQoderSettings(defaultQoderModelSettings(), {
      maxTokensOverrides: { 'Kimi-K3.2-Flash': 100_000, Lite: 64_000 },
    })
    expect(start.maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 100_000, Lite: 64_000 })

    const ignored = mergeQoderSettings(start, {
      maxTokensOverrides: { 'Kimi-K3.2-Flash': QODER_MAX_OUTPUT_TOKENS_CEILING + 1, Bad: -5 },
    })
    expect(ignored.maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 100_000, Lite: 64_000 })

    const removed = mergeQoderSettings(ignored, { maxTokensOverrides: { Lite: null } })
    expect(removed.maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 100_000 })
  })

  it('在文件后端和 register 后端都能持久化、删除并过滤超限值', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qoder-max-tokens-'))
    const fileStore = new QoderModelSettingsStore(path.join(dir, 'models.json'))
    await fileStore.updateSettings({ maxTokensOverrides: { 'Kimi-K3.2-Flash': 100_000, Lite: 64_000 } })
    expect((await fileStore.read()).maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 100_000, Lite: 64_000 })
    await fileStore.updateSettings({ maxTokensOverrides: { Lite: null, Over: QODER_MAX_OUTPUT_TOKENS_CEILING + 1 } })
    expect((await fileStore.read()).maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 100_000 })

    let value: Record<string, unknown> = {}
    const written: Record<string, unknown>[] = []
    const scope = {
      get: () => value,
      update: async (patch: Record<string, unknown>) => {
        written.push(patch)
        value = { ...value, ...patch }
      },
      watch: () => () => undefined,
    }
    const regStore = registerQoderPreferenceStore({ register: () => scope }, new QoderModelSettingsStore(path.join(dir, 'fallback.json')))
    await regStore.update({ maxTokensOverrides: { 'Kimi-K3.2-Flash': 128_000, Invalid: -10 } })
    expect(written[written.length - 1]?.maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 128_000 })
    expect(regStore.status().maxTokensOverrides).toEqual({ 'Kimi-K3.2-Flash': 128_000 })
    await regStore.update({ maxTokensOverrides: { 'Kimi-K3.2-Flash': null } })
    expect(regStore.status().maxTokensOverrides).toEqual({})
  })
})
