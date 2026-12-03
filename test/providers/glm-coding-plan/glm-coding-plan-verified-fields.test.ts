import { describe, expect, it } from 'vitest'
import {
  glmModelSupportsImages,
  resolveGlmModel,
} from '../../../src/host/providers/glm-coding-plan/model-catalog.ts'

describe('已核验的 GLM 模型字段', () => {
  it('GLM-5.1 使用配置值 202752 与 128K 输出，且为纯文本', () => {
    const model = resolveGlmModel('GLM-5.1')
    expect(model.defaultContextWindow).toBe(202_752)
    expect(model.defaultMaxTokens).toBe(128_000)
    expect(model.supportsImages).toBe(false)
  })

  it('GLM-5.3/5.2 原生纯文本，但保留 Coding Plan 端点的图片桥接能力', () => {
    for (const id of ['GLM-5.3', 'GLM-5.2']) {
      const model = resolveGlmModel(id)
      expect(model.defaultContextWindow).toBe(1_000_000)
      expect(model.defaultMaxTokens).toBe(128_000)
      expect(glmModelSupportsImages(id)).toBe(true)
    }
  })

  it('GLM-5.4 保持 1M / 128K，不引入未披露的 sliding window 数值', () => {
    const model = resolveGlmModel('GLM-5.4')
    expect(model.defaultContextWindow).toBe(1_000_000)
    expect(model.defaultMaxTokens).toBe(128_000)
    expect('slidingWindow' in model).toBe(false)
  })
})
