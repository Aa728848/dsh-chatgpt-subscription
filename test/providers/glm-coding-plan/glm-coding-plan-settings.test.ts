
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GlmCodingPlanModelSettingsStore } from '../../../src/host/providers/glm-coding-plan/token-store.ts'

const temporaryDirectories: string[] = []

async function storeWith(contents?: unknown): Promise<{
  store: GlmCodingPlanModelSettingsStore
  file: string
}> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-glm-settings-'))
  temporaryDirectories.push(directory)
  const file = path.join(directory, 'settings.json')
  if (contents !== undefined) await fs.writeFile(file, JSON.stringify(contents, null, 2) + '\n', 'utf8')
  return { store: new GlmCodingPlanModelSettingsStore(file), file }
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await fs.rm(path.join(directory, 'settings.json'), { force: true })
    await fs.rmdir(directory).catch(() => undefined)
  }
})

describe('GLM 设置存储：模型 ID 归一化', () => {
  it('读取旧大小写时只在内存中归一，不回写文件', async () => {
    const { store, file } = await storeWith({
      enabled: true,
      enabledModelIds: ['glm-5.4', 'GLM-5.4', 'custom-model'],
      contextWindowOverrides: { 'glm-5.4': 1_000_000, 'custom-model': 32_000 },
      defaultReasoningEffort: null,
      selectedAccountId: null,
    })
    const before = await fs.readFile(file, 'utf8')
    const settings = await store.read()
    expect(settings.enabledModelIds).toEqual(['GLM-5.4', 'custom-model'])
    expect(settings.contextWindowOverrides)
      .toEqual({ 'GLM-5.4': 1_000_000, 'custom-model': 32_000 })
    expect(await fs.readFile(file, 'utf8')).toBe(before)
  })

  it('写入前把已知 ID 归一、去重，并原样保留未知 ID', async () => {
    const { store, file } = await storeWith()
    await store.updateSettings({
      enabledModelIds: ['glm-5.4', 'GLM-5.4', 'glm-5.3-flash', 'GLM-5.3-Flash', 'custom-model', 'custom-model'],
      contextWindowOverrides: { 'glm-5.4': 900_000, 'custom-model': 12_000 },
    })
    const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as {
      enabledModelIds: string[]
      contextWindowOverrides: Record<string, number>
    }
    expect(persisted.enabledModelIds).toEqual(['GLM-5.4', 'GLM-5.3-Flash', 'custom-model'])
    expect(persisted.contextWindowOverrides)
      .toEqual({ 'GLM-5.4': 900_000, 'custom-model': 12_000 })
  })

  it('规范键与旧别名并存时规范键优先，null 删除与空数组语义不变', async () => {
    const { store } = await storeWith({
      enabled: true,
      enabledModelIds: ['GLM-5.4'],
      contextWindowOverrides: { 'GLM-5.4': 111_000, 'glm-5.4': 222_000, 'keep-model': 3_000 },
      defaultReasoningEffort: null,
      selectedAccountId: null,
    })
    const read = await store.read()
    expect(read.contextWindowOverrides).toEqual({ 'GLM-5.4': 111_000, 'keep-model': 3_000 })

    const cleared = await store.updateSettings({ contextWindowOverrides: { 'glm-5.4': null } })
    expect(cleared.contextWindowOverrides).toEqual({ 'keep-model': 3_000 })

    const none = await store.updateSettings({ enabledModelIds: [] })
    expect(none.enabledModelIds).toEqual([])
    expect(none.contextWindowOverrides).toEqual({ 'keep-model': 3_000 })
  })
})
