import { describe, expect, it } from 'vitest'
import { listReasoningSeedRoutes, type ReasoningSeedCatalogReader } from '../../src/host/runtime/deepseek-v41-flash/routes.ts'

function reader(
  models: Record<string, readonly { id: string; name?: string }[]>,
  providerIds: readonly string[] = Object.keys(models),
): ReasoningSeedCatalogReader & { calls: string[] } {
  const calls: string[] = []
  const providers = providerIds.map((id) => ({ id, name: id === 'qoder' ? 'Qoder' : id }))
  return {
    calls,
    listProviders: () => providers,
    listModels: async (provider) => {
      calls.push(provider)
      const entries = models[provider]
      if (entries === undefined) throw new Error('catalog unavailable')
      return entries
    },
  }
}

describe('reasoning seed route catalog', () => {
  it('lists every replayable model and omits blocked or signed-thinking models', async () => {
    const catalog = reader({
      qoder: [
        { id: 'DeepSeek-Flash', name: 'DeepSeek Flash' },
        { id: 'MiniMax-M4', name: 'MiniMax M4' },
        { id: 'MiniMax-M3', name: 'MiniMax M3' },
        { id: 'Qwen4-Max', name: 'Qwen4 Max' },
        { id: 'Step-5', name: 'Step 5' },
        { id: 'Kimi-K3.1-Pro', name: 'Kimi K3.1 Pro' },
        { id: 'GLM-5.4', name: 'GLM 5.4' },
        { id: 'Claude-Opus-4.5', name: 'Claude Opus 4.5' },
        { id: 'gpt-5.2', name: 'GPT-5.2' },
      ],
      'minimax-code': [
        { id: 'MiniMax-M4', name: 'MiniMax M4' },
        { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash' },
        { id: 'MiniMax-M3', name: 'MiniMax M3' },
      ],
      'deepseek-account': [
        { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      ],
      'tencent-tokenhub': [
        { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash' },
        { id: 'MiniMax-M4', name: 'MiniMax M4' },
      ],
      opendesign: [
        { id: 'deepseek-v4.1-flash-eco', name: 'DeepSeek V4.1 Flash Eco' },
        { id: 'GLM-5.4', name: 'GLM 5.4' },
      ],
      'workbuddy-subscription': [{ id: 'deepseek-v4.1-flash' }],
    })
    const result = await listReasoningSeedRoutes(catalog)
    expect(result.failures).toEqual([])
    expect(result.routes).toEqual([
      { provider: 'qoder', providerName: 'Qoder', model: 'DeepSeek-Flash', modelName: 'DeepSeek Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
      { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M3', modelName: 'MiniMax M3', legacyDefault: false },
      { provider: 'qoder', providerName: 'Qoder', model: 'GLM-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
      { provider: 'minimax-code', providerName: 'minimax-code', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
      { provider: 'minimax-code', providerName: 'minimax-code', model: 'MiniMax-M3.1-Flash', modelName: 'MiniMax M3.1 Flash', family: 'minimax-m3.1', legacyDefault: false },
      { provider: 'minimax-code', providerName: 'minimax-code', model: 'MiniMax-M3', modelName: 'MiniMax M3', legacyDefault: false },
      { provider: 'deepseek-account', providerName: 'deepseek-account', model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'tencent-tokenhub', providerName: 'tencent-tokenhub', model: 'minimax-m3.1-flash', modelName: 'MiniMax M3.1 Flash', family: 'minimax-m3.1', legacyDefault: false },
      { provider: 'tencent-tokenhub', providerName: 'tencent-tokenhub', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
      { provider: 'opendesign', providerName: 'opendesign', model: 'deepseek-v4.1-flash-eco', modelName: 'DeepSeek V4.1 Flash Eco', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'opendesign', providerName: 'opendesign', model: 'GLM-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
    ])
    for (const model of ['Qwen4-Max', 'Step-5', 'Kimi-K3.1-Pro', 'deepseek-v4-pro', 'Claude-Opus-4.5', 'gpt-5.2']) {
      expect(result.routes.some((route) => route.model === model), model).toBe(false)
    }
    expect(catalog.calls).not.toContain('workbuddy-subscription')
  })

  it('honors the runtime provider gate and isolates one failing catalog', async () => {
    const catalog = reader({
      'command-code': [{ id: 'deepseek/deepseek-v4.1-flash' }],
      qoder: [{ id: 'MiniMax-M4' }],
    }, ['command-code', 'relayone', 'qoder'])
    const denied = await listReasoningSeedRoutes(catalog, { allowProvider: (provider) => provider !== 'command-code' })
    expect(denied.routes.map((route) => route.provider)).toEqual(['qoder'])
    expect(denied.failures).toEqual(['relayone'])
    expect(catalog.calls).toContain('qoder')

    const allowed = await listReasoningSeedRoutes(catalog, { allowProvider: () => true })
    expect(allowed.routes.some((route) => route.provider === 'command-code')).toBe(true)
    expect(allowed.failures).toEqual(['relayone'])
  })
})
