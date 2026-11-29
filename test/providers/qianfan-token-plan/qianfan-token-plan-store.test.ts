import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  QIANFAN_SELECTION_VERSION,
  QianfanSettingsStore,
  defaultQianfanSettings,
  parseQianfanCredentials,
  parseQianfanSettings,
} from '../../../src/host/providers/qianfan-token-plan/token-store.ts'

const created: string[] = []
afterEach(async () => {
  for (const file of created.splice(0)) await fs.unlink(file).catch(() => undefined)
})

describe('qianfan credential payload', () => {
  it('requires an api key', () => {
    expect(() => parseQianfanCredentials({})).toThrow()
    expect(parseQianfanCredentials({ apiKey: ' bce-v3-abc ' }).apiKey).toBe('bce-v3-abc')
  })
})

describe('qianfan settings', () => {
  it('defaults to every model on and no reasoning override', () => {
    const settings = defaultQianfanSettings()
    expect(settings.enabledModelIds).toBeNull()
    expect(settings.defaultReasoningEffort).toBeNull()
    expect(settings.deployment).toBe('personal')
  })

  it('keeps an explicit empty selection distinct from unset', () => {
    expect(parseQianfanSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(parseQianfanSettings({}).enabledModelIds).toBeNull()
  })

  it('migrates the pre-release default once and stamps the marker', async () => {
    const file = path.join(os.tmpdir(), 'qianfan-settings-' + process.pid + '-' + Math.random().toString(16).slice(2) + '.json')
    created.push(file)
    await fs.writeFile(file, JSON.stringify({ enabledModelIds: ['qianfan-code-latest', 'deepseek-v4.1-flash'] }), 'utf8')
    const store = new QianfanSettingsStore(file)
    const migrated = await store.read()
    expect(migrated.enabledModelIds).toBeNull()
    expect(migrated.selectionVersion).toBe(QIANFAN_SELECTION_VERSION)
    const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    expect(persisted.selectionVersion).toBe(QIANFAN_SELECTION_VERSION)
    expect((await store.read()).enabledModelIds).toBeNull()
  })
})
