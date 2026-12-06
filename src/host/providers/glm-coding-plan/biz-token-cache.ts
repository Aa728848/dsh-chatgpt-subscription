
import type { GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import {
  BIZ_TOKEN_REFRESH_JITTER_SECONDS,
  BIZ_TOKEN_REFRESH_MARGIN_SECONDS,
} from './types.ts'
import { GlmExchangeError, loginBizToken, type GlmExchangeOptions } from './exchange.ts'

/** 缓存里的一条业务 JWT。host 侧专用，不进共享契约。 */
export interface GlmBizTokenEntry {
  token: string
  expiresAt: number
  expiresInSec: number
  fetchedAt: number
}

/**
 * 抽成带 `random` 入参的函数是为了让测试能钉住抖动值——用真实随机数的话，
 * 「提前量是 120~180 秒」这条断言每次跑都可能落在边界附近。
 */
export function refreshJitterSeconds(random: () => number = Math.random): number {
  const raw = Math.floor(random() * BIZ_TOKEN_REFRESH_JITTER_SECONDS)
  return Math.min(BIZ_TOKEN_REFRESH_JITTER_SECONDS - 1, Math.max(0, raw))
}

/**
 * 提前量：120 秒（官方固定值）+ 本次抽到的抖动秒数。
 */
export function refreshThresholdMs(jitterSeconds: number): number {
  return (BIZ_TOKEN_REFRESH_MARGIN_SECONDS + Math.max(0, jitterSeconds)) * 1000
}

/** 一个账号的身份：缓存按它分桶，两区账号各自一份。 */
export interface GlmBizTokenIdentity {
  accountKey: string
  region: GlmRegion
}

/**
 * 一个账号的业务 JWT 缓存。
 */
export class GlmBizTokenCache {
  readonly accountKey: string
  readonly region: GlmRegion
  private readonly flightKey: string
  private entry: GlmBizTokenEntry | null = null
  private readonly jitterSeconds: number
  private readonly thresholdMs: number

  constructor(identity: GlmBizTokenIdentity, options: { random?: () => number } = {}) {
    this.accountKey = identity.accountKey
    this.region = identity.region
    this.flightKey = identity.region + ':' + identity.accountKey
    this.jitterSeconds = refreshJitterSeconds(options.random)
    this.thresholdMs = refreshThresholdMs(this.jitterSeconds)
  }

  /** 本缓存抽到的抖动秒数（诊断用，也让测试能断言抖动确实落在 0~60）。 */
  get jitter(): number {
    return this.jitterSeconds
  }

  /** 当前缓存里有没有一条还没到提前量的业务 JWT。 */
  peek(now: number = Date.now()): GlmBizTokenEntry | null {
    if (this.entry === null) return null
    if (!this.isFresh(this.entry, now)) return null
    return this.entry
  }

  put(entry: GlmBizTokenEntry): void {
    this.entry = entry
  }

  /** 丢掉缓存。access_token 重登之后必须调，否则会继续用上一段登录态的 JWT。 */
  clear(): void {
    this.entry = null
  }

  private isFresh(entry: GlmBizTokenEntry, now: number): boolean {
    return entry.expiresAt - now > this.thresholdMs
  }

  /**
   * 返回一条可用的业务 JWT，必要时重取。
   *
   * 重取失败不写缓存：宁可让这一次调用失败，也不能拿一条没验证过的 JWT 顶上去。
   */
  async ensure(input: { accessToken: string }, options: GlmExchangeOptions = {}): Promise<GlmBizTokenEntry> {
    // 国区没有业务 JWT 这一层：它的 /api/biz/* 用的是裸 access_token。
    // 在这里硬跑一次 z/login 只会得到一份谁也不用的凭据，还每 5 分钟重打一次上游。
    if (this.region === 'cn') {
      throw new GlmExchangeError(
        '国区（bigmodel.cn）兑换链不使用业务 JWT：/api/biz/* 直接带裸 access_token，'
        + '所以国区账号没有可缓存的业务令牌。请只对国际区账号建立本缓存。',
      )
    }

    const now = Date.now()
    const cached = this.peek(now)
    if (cached !== null) return cached

    const joined = inFlightBizTokenFetches.get(this.flightKey)
    if (joined !== undefined) return joined

    const pending = (async (): Promise<GlmBizTokenEntry> => {
      const biz = await loginBizToken(input.accessToken, this.region, options)
      const entry: GlmBizTokenEntry = {
        token: biz.token,
        expiresAt: biz.expiresAt,
        expiresInSec: biz.expiresInSec,
        fetchedAt: Date.now(),
      }
      this.entry = entry
      return entry
    })()

    // 先登记再 await：登记必须在第一个 await 之前完成，否则两个并发调用
    inFlightBizTokenFetches.set(this.flightKey, pending)
    try {
      return await pending
    } finally {
      if (inFlightBizTokenFetches.get(this.flightKey) === pending) {
        inFlightBizTokenFetches.delete(this.flightKey)
      }
    }
  }
}

/**
 * 在飞的重取，按「区域 + 账号」分桶。
 *
 * 与 kimi-code 的单例 `inFlightRefresh` 同源，但必须按账号分桶：
 * 那条线只有一份凭据，这里一个池里可以有两区多个账号，模块级单例会让第二个账号
 * 拿到第一个账号的 JWT——那是一次不会被任何鉴权发现的串号。
 */
const inFlightBizTokenFetches = new Map<string, Promise<GlmBizTokenEntry>>()

/** 测试缝：忘掉所有在飞的重取。 */
export function resetInFlightBizTokenFetches(): void {
  inFlightBizTokenFetches.clear()
}
