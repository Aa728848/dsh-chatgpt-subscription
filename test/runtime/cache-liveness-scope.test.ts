import { describe, expect, it } from 'vitest'
import { evaluateSessionCacheLiveness, resolveEffectiveCacheTtl } from '../../src/host/common/cache-liveness.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

describe('cache TTL baseline scope', () => {
  it('OpenAI 官方基线只覆盖精确登记的 GPT 型号，未登记后缀与未知型号不冒领倒计时', () => {
    expect(resolveEffectiveCacheTtl({ provider: 'openai', model: 'gpt-6.3-astra' })).toEqual({ ttlMs: 30 * MINUTE, source: 'official-provider' })
    expect(resolveEffectiveCacheTtl({ provider: 'chatgpt-api', model: 'gpt-6.3-astra' })).toEqual({ ttlMs: 30 * MINUTE, source: 'official-provider' })
    expect(resolveEffectiveCacheTtl({ provider: 'codex-chatgpt', model: 'gpt-6-astra' })).toEqual({ ttlMs: 30 * MINUTE, source: 'official-provider' })
    expect(resolveEffectiveCacheTtl({ provider: 'openai', model: 'gpt-5.5' })).toEqual({ ttlMs: HOUR, source: 'official-provider' })
    expect(resolveEffectiveCacheTtl({ provider: 'openai', model: 'gpt-5.4' })).toEqual({ ttlMs: 5 * MINUTE, source: 'official-provider' })
    // 共享 Codex 精确目录中的型号即使未进入能力分档表，也仍是已确认的官方型号。
    expect(resolveEffectiveCacheTtl({ provider: 'openai', model: 'gpt-5.3-codex-spark' })).toEqual({ ttlMs: 5 * MINUTE, source: 'official-provider' })

    for (const model of [
      'gpt-6.1-sol-preview',
      'gpt-6.99-unknown',
      'gpt-5.5-preview',
      'gpt-5.6-sol:free',
      'gpt-4.1-unregistered',
      'totally-unknown',
      '',
    ]) {
      expect(resolveEffectiveCacheTtl({ provider: 'codex-chatgpt', model })).toEqual({ source: 'unknown' })
    }
    // 能力分档表里的非 OpenAI 型号不能借 OpenAI 官方线路获得基线。
    expect(resolveEffectiveCacheTtl({ provider: 'openai', model: 'claude-opus-5-5' })).toEqual({ source: 'unknown' })
  })

  it('多上游网关只给已登记的精确型号按家族基线，未知型号、未登记后缀和动态路由不放行', () => {
    expect(resolveEffectiveCacheTtl({ provider: 'copilot', model: 'claude-sonnet-5-5' })).toEqual({ ttlMs: 5 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'relayone', model: 'openai/gpt-6.1-sol' })).toEqual({ ttlMs: 30 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'relayone', model: 'openai/gpt-5.5' })).toEqual({ ttlMs: HOUR, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'workbuddy-subscription', model: 'gpt-6-astra' })).toEqual({ ttlMs: 30 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'command-code', model: 'google/gemini-4-argon' })).toEqual({ ttlMs: HOUR, source: 'gateway-model' })

    for (const [provider, model] of [
      ['copilot', 'claude-sonnet-5-5-preview'],
      ['copilot', 'gpt-6.1-sol-preview'],
      ['copilot', 'kimi-k3.1-pro-latest'],
      ['copilot', 'minimax-m4-highspeed'],
      ['copilot', 'qwen3.8-max-latest'],
      ['copilot', 'gemini-4-neon-latest'],
      ['copilot', 'gpt-7-unknown'],
      ['copilot', 'claude-foo-99'],
      ['copilot', 'kimi-foo'],
      ['copilot', 'minimax-foo'],
      ['copilot', 'qwen-foo'],
      ['copilot', 'gemini-foo'],
      ['copilot', 'o3-foo'],
      ['copilot', ''],
    ] as const) {
      expect(resolveEffectiveCacheTtl({ provider, model })).toEqual({ source: 'unknown' })
    }

    // 模型目录里的动态/默认路由不是精确模型身份。
    for (const model of ['default-model', 'fast-model', 'balanced-model', 'primary-model']) {
      expect(resolveEffectiveCacheTtl({ provider: 'workbuddy-subscription', model })).toEqual({ source: 'unknown' })
    }
  })

  it('网关私有精确别名和已登记的特殊后缀仍保留对应家族基线，不因后缀一概拒绝', () => {
    // relayone 的 qwen-3.8-flash 是线路作用域别名（全局能力表没有同名项）。
    expect(resolveEffectiveCacheTtl({ provider: 'relayone', model: 'qwen-3.8-flash' })).toEqual({ ttlMs: 5 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'command-code', model: 'minimax/minimax-m3.1-flash:free' })).toEqual({ ttlMs: 30 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'command-code', model: 'MiniMaxAI/MiniMax-M3-Free' })).toEqual({ ttlMs: 30 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'workbuddy-subscription', model: 'kimi-k3.1-pro-highspeed' })).toEqual({ ttlMs: 25 * MINUTE, source: 'gateway-model' })
    expect(resolveEffectiveCacheTtl({ provider: 'copilot', model: 'claude-opus-4-5-20251101' })).toEqual({ ttlMs: 5 * MINUTE, source: 'gateway-model' })
  })

  it('命中 unknown 时退回真实命中率自感知，不再产生伪造 TTL；用户覆盖、recorded、policy 优先级不变', () => {
    const unknownTtl = resolveEffectiveCacheTtl({ provider: 'copilot', model: 'gpt-6.1-sol-preview' })
    expect(unknownTtl).toEqual({ source: 'unknown' })
    expect(evaluateSessionCacheLiveness({ ttl: unknownTtl, lastActiveAt: 1_000, now: 1_000 + 30 * MINUTE }).state).toBe('unknown')
    expect(evaluateSessionCacheLiveness({ ttl: unknownTtl, now: 2_000, latestHitRatio: 0.91, latestPromptTokens: 20_000 })).toEqual({ state: 'warm', reason: 'observed-warm-hit' })

    expect(resolveEffectiveCacheTtl({
      provider: 'copilot', model: 'gpt-6.1-sol-preview', overrides: { copilot: { ttlMs: 42_000 } },
    })).toEqual({ ttlMs: 42_000, source: 'override' })
    expect(resolveEffectiveCacheTtl({ provider: 'codex-chatgpt', model: 'gpt-6.1-sol-preview', recordedTtlMs: 90 * MINUTE })).toEqual({
      ttlMs: 90 * MINUTE, source: 'recorded',
    })
    expect(resolveEffectiveCacheTtl({ provider: 'qoder', model: 'Auto' })).toEqual({ ttlMs: 30 * MINUTE, source: 'policy' })
    expect(resolveEffectiveCacheTtl({ provider: 'anthropic', model: 'claude-unknown-default' })).toEqual({ ttlMs: 5 * MINUTE, source: 'official-provider' })
  })

  it('动态 TTL 线路保持 unknown，没有混入固定基线', () => {
    for (const [provider, model] of [
      ['deepseek', 'deepseek-v4.1-flash'],
      ['glm-coding-plan', 'glm-5.4'],
      ['xiaomi-mimo', 'mimo-v2.6-pro'],
    ] as const) {
      expect(resolveEffectiveCacheTtl({ provider, model })).toEqual({ source: 'unknown' })
    }
  })
})
