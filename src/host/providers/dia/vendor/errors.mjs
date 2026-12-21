/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/errors.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 错误：每条都带稳定 code（机器读）与一句人话（人读），
 * 并且能按 Anthropic 的形状吐出去 —— 上游的原始消息优先，不自己编。
 */
export const CODES = {
  NETWORK: "dia_network",
  BLOCKED: "dia_blocked",
  COUNTERABUSE: "dia_counterabuse",
  BANNED: "dia_banned",
  UNAUTHORIZED: "dia_unauthorized",
  RATE_LIMITED: "dia_rate_limited",
  QUOTA: "dia_quota",
  UPSTREAM: "dia_upstream",
  WATCHTOWER: "dia_watchtower",
  TIMEOUT: "dia_timeout",
  CHROMIUM: "dia_chromium",
  BAD_REQUEST: "dia_bad_request",
}

export class DiaError extends Error {
  /**
   * reason 是给内部判断用的细分原因，不面向用户：
   * 例如 `no-launch` 表示「本次调用只允许复用浏览器，而当时没有可复用的」——
   * 这既不是通道故障，也不是风控信号，上层据此换通道而不记失败。
   */
  constructor(message, { code = CODES.UPSTREAM, status = 0, body = null, signIn = "", reason = "" } = {}) {
    super(message)
    this.name = "DiaError"
    this.code = code
    this.status = status
    this.body = body
    this.signIn = signIn
    this.reason = reason
  }
}

export function describe(err) {
  if (err instanceof DiaError) return { code: err.code, message: err.message, status: err.status }
  return { code: CODES.UPSTREAM, message: String(err?.message || err), status: 0 }
}

/** Anthropic 的错误信封；magpie 会把 message 原样显示给用户。 */
export function anthropicError(err, fallbackStatus = 502) {
  const { code, message, status } = describe(err)
  const httpStatus = status >= 400 && status < 600 ? status : fallbackStatus
  return {
    status: httpStatus,
    body: {
      type: "error",
      error: { type: code.replace(/^dia_/, ""), message, code },
    },
  }
}

/**
 * 470 其实是两类，不能混为一谈（两份反推实现的分歧就在这）：
 *   `suspicious_activity` → 账号被封：换号或申诉，重试一万次也没用
 *   `counterabuse`        → 传输层判定：等一会儿、换回真浏览器还有救
 * 混成一类会让「号已经封了」的用户一直看到「稍等十分钟」。
 */
export function classify470(text) {
  const low = String(text || "").toLowerCase()
  // 2026-12 的第三方记录（dia-bridge / dia-gateway / nircikt）：470 的 body 常同时带
  // code=suspicious_activity 与 message=request blocked by counterabuse。
  // 先看 message：counterabuse 是传输层风控；账号级关键词才是封禁。
  if (low.includes("counterabuse")) return "counterabuse"
  if (/account_mining|ai_farming|brute_forcing|bot_identity/.test(low)) return "banned"
  if (low.includes("suspicious_activity")) return "banned"
  return "counterabuse"
}

export function isCounterAbuse(status, text) {
  if (status === 470) return true
  const low = String(text || "").toLowerCase()
  return low.includes("counterabuse") || low.includes("suspicious_activity")
}

export function isCloudflareBlock(status, text) {
  if (status !== 403) return false
  const low = String(text || "").toLowerCase()
  return ["attention required", "just a moment", "cf-error", "ray id", "cloudflare"].some((m) => low.includes(m))
}
