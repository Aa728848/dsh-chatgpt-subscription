import { describe, expect, it } from 'vitest'
import {
  KIMI_CODE_MODELS,
  kimiCodeModelDef,
} from '../../../src/host/providers/kimi-code/model-catalog.ts'

describe('已核验的 Kimi Code 模型字段', () => {
  it('k3 默认 256K、最高 1M，支持文本/图片/视频与 low/high/max，默认 high', () => {
    const model = kimiCodeModelDef('k3')!
    expect(model.contextWindow).toBe(262_144)
    expect(model.maxContextWindow).toBe(1_048_576)
    expect(model.inputModalities).toEqual(['text', 'image', 'video'])
    expect(model.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(model.defaultReasoningEffort).toBe('high')
  })

  it('k3-256k 只有 256K，支持文本/图片但不支持视频', () => {
    const model = kimiCodeModelDef('k3-256k')!
    expect(model.contextWindow).toBe(262_144)
    expect(model.maxContextWindow).toBeNull()
    expect(model.inputModalities).toEqual(['text', 'image'])
    expect(model.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(model.defaultReasoningEffort).toBe('high')
  })

  it('kimi-for-coding 是可原地升级的 alias，版本不写死为 K3', () => {
    const model = kimiCodeModelDef('kimi-for-coding')!
    expect(model.version).toBe('K2.8 Preview')
    expect(model.contextWindow).toBe(1_048_576)
    expect(model.inputModalities).toEqual(['text', 'image', 'video'])
    expect(model.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(model.defaultReasoningEffort).toBe('max')
  })

  it('kimi-for-coding-highspeed 只暴露 high，不能调低', () => {
    const model = kimiCodeModelDef('kimi-for-coding-highspeed')!
    expect(model.version).toBe('K2.7 Code HighSpeed')
    expect(model.contextWindow).toBe(262_144)
    expect(model.inputModalities).toEqual(['text', 'image', 'video'])
    expect(model.reasoningEfforts).toEqual(['high'])
    expect(model.defaultReasoningEffort).toBe('high')
    expect(model.reasoningEfforts).not.toContain('low')
  })

  it('Kimi Code 入口的 K3.1 Pro 默认 high；API 的 max 由另一入口承载', () => {
    const model = kimiCodeModelDef('k3.1-pro')!
    expect(model.defaultReasoningEffort).toBe('high')
    expect(KIMI_CODE_MODELS.find((entry) => entry.id === 'k3.1-pro')).toBe(model)
  })
})
