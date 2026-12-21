/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/status.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 上游 400/422 的语义错误重分类。
 *
 * 来源：dia-gateway FAQ 记录的上游原文（prefill / temperature 范围 / 未识别工具），
 * 以及社交帖记录的 429 reached_token_limit。只做「翻译成人话 + 稳定 code」，
 * 不改 401/403/470 的风控语义，也不触发任何重试。未知错误原样透传。
 */
import { CODES } from "./errors.mjs"

export function classifyUpstreamError(status, text) {
  const raw = String(text || "")
  const low = raw.toLowerCase()
  if (status === 429 && /(reached_token_limit|usage limit exceeded|quota|token limit)/i.test(low)) {
    return {
      code: CODES.RATE_LIMITED,
      status: 429,
      message: "上游额度或用量到顶了（429 reached_token_limit）。等额度重置，或换一个账号/模型。",
    }
  }
  if (status === 400 || status === 422) {
    if (/does not support assistant message prefill|assistant message prefill/i.test(raw)) {
      return {
        code: CODES.BAD_REQUEST,
        status,
        message: "这个模型不支持末尾是 assistant 的预填充消息。把最后一条改成 user 再试（插件不会自动改你的对话）。",
      }
    }
    if (/temperature.*range|range.*0\.\.1|temperature.*0.*1/i.test(raw)) {
      return {
        code: CODES.BAD_REQUEST,
        status,
        message: "temperature 超出上游允许的 0..1 范围，请调到 0 到 1 之间。",
      }
    }
    if (/unrecognized tool|unknown tool/i.test(raw)) {
      return {
        code: CODES.BAD_REQUEST,
        status,
        message: "上游不认识客户端发来的某个工具名（工具白名单不匹配）。",
      }
    }
    if (/sso_state_expired|state expired/i.test(raw)) {
      return {
        code: CODES.UNAUTHORIZED,
        status: 401,
        message: "登录流程的 state 过期了（约 15 分钟有效）。重新点一次登录。",
      }
    }
  }
  if (/sso_state_expired/i.test(raw)) {
    return {
      code: CODES.UNAUTHORIZED,
      status: 401,
      message: "登录流程的 state 过期了（约 15 分钟有效）。重新点一次登录。",
    }
  }
  return null
}
