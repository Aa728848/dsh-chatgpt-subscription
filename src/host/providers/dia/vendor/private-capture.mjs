/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/private-capture.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 私密事件取样：把上游那些我们平时丢弃的事件（`session_metadata` / `safety_check_result` …）
 * 里**跟额度有关**的字段记下来。
 *
 * 为什么需要：我们下过「额度读不到」的结论，但那个结论只找过账号域。
 * 上游的聊天响应里带着 `session_metadata`，Tasks 用量可能就在里面 —— 不看一眼就断言没有，
 * 是拿「没找到」当「不存在」。
 *
 * 安全边界（这几条比功能重要）：
 *   · 默认关闭；只有显式设 `DIA_CAPTURE_PRIVATE=1` 才写文件；
 *   · 只记 **key 匹配** `/task|quota|usage|limit|remain|credit|balance/i` 的数值/布尔字段，
 *     以及事件顶层字段名；不记字符串值（可能夹带正文/邮箱/凭据）；
 *   · 绝不记对话正文、prompt、回复、token、邮箱、设备签名；
 *   · 一行一个 JSON，最多 60 行，超了从头截断；文件权限 0600，原子写。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const INTEREST = /task|quota|usage|limit|remain|credit|balance/i
const MAX_LINES = 60

/** Local atomic-write helper (from the reference state-file module) to keep this vendor closure self-contained. */
function atomicWriteFile(file, data, { mode = 0o600 } = {}) {
  if (!file) return false
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    fs.writeFileSync(tmp, data, { mode })
    try {
      fs.renameSync(tmp, file)
    } catch {
      fs.writeFileSync(file, data, { mode })
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // ignore
      }
    }
    return true
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // ignore
    }
    return false
  }
}

function stateFile() {
  const dir = process.env.DIA_STATE_DIR || path.join(os.homedir(), ".config", "magpie", "dia")
  return path.join(dir, "private-events.jsonl")
}

function enabled() {
  return process.env.DIA_CAPTURE_PRIVATE === "1"
}

/** 递归挑出关心的数值/布尔字段（字符串值一律不记）。 */
export function pickInteresting(node, trail = "", depth = 0, out = {}) {
  if (!node || typeof node !== "object" || depth > 5) return out
  for (const [key, value] of Object.entries(node)) {
    const p = trail ? `${trail}.${key}` : key
    if (value && typeof value === "object") {
      pickInteresting(value, p, depth + 1, out)
      continue
    }
    if (!INTEREST.test(p) && !INTEREST.test(key)) continue
    if (typeof value === "number" || typeof value === "boolean") out[p] = value
    // 字符串值不落盘：即使是短字符串也可能夹带业务文本
  }
  return out
}

function readLines() {
  try {
    return fs.readFileSync(stateFile(), "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

/** 记一条。没有关心的字段也要留字段名脚印，但不写值。 */
export function capturePrivateEvent(event, payload) {
  if (!enabled()) return null
  let data
  try {
    data = typeof payload === "string" ? JSON.parse(payload) : payload
  } catch {
    return null
  }
  const fields = pickInteresting(data)
  const keys = data && typeof data === "object" ? Object.keys(data).slice(0, 30) : []
  const record = { t: new Date().toISOString(), event, keys, fields }
  try {
    const lines = readLines()
    lines.push(JSON.stringify(record))
    const kept = lines.length > MAX_LINES ? lines.slice(-MAX_LINES) : lines
    atomicWriteFile(stateFile(), kept.join("\n") + "\n", { mode: 0o600 })
  } catch {
    // 写不进去不影响主链路
  }
  return fields
}
