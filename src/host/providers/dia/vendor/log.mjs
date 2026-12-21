/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/log.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 一行一事件的诊断日志。
 *
 * 为什么需要：宿主把插件的 stdout/stderr 收进自己的日志，但插件平时什么都不说 ——
 * 出问题时只能看到「回答变短了」这种结果，看不到原因（例如丢了几帧、密钥重协商了几次）。
 *
 * 规矩：
 *   · **只写 stderr**，一行一个 JSON，方便 grep；不写文件、不占用户磁盘。
 *   · **绝不写凭据**：按字段名 + 递归值模式双重脱敏；嵌套对象/数组里的 token、JWT、
 *     邮箱、回调 code、设备签名一律替换为 [redacted]。只写计数、状态码、路径。
 *   · 默认只输出 warn/error；`DIA_DEBUG=1` 时把 info 也打出来。
 */
const DEBUG = process.env.DIA_DEBUG === "1" || process.env.DIA_DEBUG === "true"

const SECRET_KEYS =
  /(token$|^token$|token_|_token|secret|cookie|authorization|signature|password|email|device_?seed|sessionkey|nonce|kms|apikey|^code$|^state$)/i
const SECRET_VALUE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /(?:code|state|token|refresh_token|access_token|deviceSignature)=[^&\s]+/i,
]
const MAX_DEPTH = 5

function redactString(value) {
  let out = String(value)
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(out)) return "[redacted]"
  }
  if (out.length > 200) out = out.slice(0, 200) + "…"
  return out
}

function scrubValue(value, depth = 0) {
  if (value === null || value === undefined) return value
  if (typeof value === "string") return redactString(value)
  if (typeof value === "number" || typeof value === "boolean") return value
  if (depth >= MAX_DEPTH) return "[truncated]"
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrubValue(v, depth + 1))
  if (typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.test(k)) out[k] = "[redacted]"
      else out[k] = scrubValue(v, depth + 1)
    }
    return out
  }
  return String(value)
}

export function scrub(fields) {
  const out = {}
  for (const [k, v] of Object.entries(fields || {})) {
    if (SECRET_KEYS.test(k)) {
      out[k] = "[redacted]"
      continue
    }
    out[k] = scrubValue(v, 0)
  }
  return out
}

function emit(level, event, fields) {
  if (level === "info" && !DEBUG) return
  const line = JSON.stringify({ t: new Date().toISOString(), lvl: level, ev: event, ...scrub(fields) })
  try {
    process.stderr.write("dia-plugin " + line + "\n")
  } catch {
    // 宿主不收 stderr 也不能让插件崩
  }
}

export const log = {
  info: (event, fields) => emit("info", event, fields),
  warn: (event, fields) => emit("warn", event, fields),
  error: (event, fields) => emit("error", event, fields),
  get debug() {
    return DEBUG
  },
}
