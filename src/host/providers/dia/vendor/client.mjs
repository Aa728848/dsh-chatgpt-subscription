/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/client.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 把 magpie 发来的 Anthropic 请求改成 Dia 认的形状，并把上游的加密 SSE 解开。
 *
 * 上游吐出来的就是 Anthropic 事件（message_start / content_block_delta / …），
 * 所以这里不做协议翻译，只做两件事：改请求体、解响应帧。
 */
import {
  ANTHROPIC_BETA,
  ANTHROPIC_VERSION,
  ALLOWED_TOOLS,
  CHAT_PATH,
  CLIENT_VERSION,
} from "./constants.mjs"
import { chromeUserAgent } from "./auth.mjs"
import { log } from "./log.mjs"
import { capturePrivateEvent } from "./private-capture.mjs"
import { contextHeader, openEvent } from "./watchtower.mjs"

/** 上游会发、magpie 侧没有对应形状的事件：解密后直接吃掉。 */
const DROP_EVENTS = new Set([
  "safety_check_result",
  "tool_safety_check_result",
  "safety_advisories",
  "session_metadata",
  "subagent_metadata",
])

export function chatHeaders({ token, deviceHeader, context, kms, messageId, sessionId }) {
  const traceId = globalThis.crypto.randomUUID().replace(/-/g, "")
  const spanId = traceId.slice(0, 16)
  const headers = {
    "Content-Type": "application/octet-stream",
    Authorization: `Bearer ${token}`,
    "User-Agent": chromeUserAgent(),
    "X-Client-Version": CLIENT_VERSION,
    "Anthropic-Version": ANTHROPIC_VERSION,
    "Anthropic-Beta": ANTHROPIC_BETA,
    "x-bcny-message-id": messageId,
    "x-bcny-dlp-resource-reporting": "1",
    "x-bcny-encryption-context": contextHeader(context),
    "x-server-data-encrypted": kms,
    traceparent: `00-${traceId}-${spanId}-01`,
    "sec-fetch-site": "none",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "empty",
    priority: "u=4, i",
  }
  if (deviceHeader) headers["X-Dia-Device-Id"] = deviceHeader
  if (sessionId) headers["X-Bcny-Session-Id"] = sessionId
  return headers
}

/** magpie 的 Anthropic 请求体 → Dia 的请求体。 */
export function buildPayload(incoming, { model, deviceId, sessionId, accountUuid = "" }) {
  const payload = {
    model: model || incoming?.model,
    max_tokens: Number(incoming?.max_tokens) > 0 ? Number(incoming.max_tokens) : 32000,
    stream: true,
    messages: Array.isArray(incoming?.messages) ? incoming.messages : [],
    system: incoming?.system,
    tools: incoming?.tools,
    tool_choice: incoming?.tool_choice,
    temperature: incoming?.temperature,
    stop_sequences: incoming?.stop_sequences,
    thinking: incoming?.thinking || { type: "adaptive", display: "summarized" },
    output_config: incoming?.output_config || { effort: "medium" },
    metadata: {
      user_id: JSON.stringify({ device_id: deviceId, account_uuid: accountUuid, session_id: sessionId }),
    },
    anthropic_version: "vertex-2023-10-16",
    feature: "clia",
    sub_feature: "chat",
    qos: "user_blocking",
  }
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined) delete payload[key]
  }
  return payload
}

/**
 * 工具白名单过滤。上游对名单外的工具名整单 400，所以要么剔除、要么桥接。
 */
export function filterTools(tools, { enabled = true } = {}) {
  if (!enabled || !Array.isArray(tools)) return { kept: tools, removed: [] }
  const kept = []
  const removed = []
  for (const tool of tools) {
    const name = String(tool?.name || "")
    if (ALLOWED_TOOLS.includes(name)) kept.push(tool)
    else removed.push(tool)
  }
  return { kept, removed }
}

export function bridgeSection(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ""
  const lines = tools.map((tool) => {
    const schema = JSON.stringify(tool?.input_schema ?? tool?.inputSchema ?? {})
    return `- ${tool.name}: ${String(tool.description || "").slice(0, 400)}\n  input_schema: ${schema.slice(0, 1200)}`
  })
  return (
    "\n\n<client_tools>\n" +
    "下面这些工具没有原生通道。要用它们时不要解释，单独输出一行：\n" +
    '<client_tool_call>{"name":"<工具名>","input":{...}}</client_tool_call>\n' +
    "客户端执行后会把结果作为下一轮 user 消息给你。一次只发一个。\n" +
    lines.join("\n") +
    "\n</client_tools>"
  )
}

export function systemWithBridge(system, bridgeText) {
  if (!bridgeText) return system
  if (system === undefined || system === null) return bridgeText.trim()
  if (typeof system === "string") return system + bridgeText
  if (Array.isArray(system)) {
    const copy = system.map((block) => ({ ...block }))
    const last = copy[copy.length - 1]
    if (last && typeof last.text === "string") last.text += bridgeText
    else copy.push({ type: "text", text: bridgeText.trim() })
    return copy
  }
  return system
}

/**
 * 修工具配对：Anthropic 要求每个 tool_use 后面必须跟同 id 的 tool_result。
 * 桥接模式会重写历史，客户端也可能只发了一半 —— 上游见到半截直接 400。
 * 做法（与两份反推实现同思路）：
 *   · 孤儿 tool_result（找不到对应 tool_use）→ 丢掉
 *   · 缺结果的 tool_use → 补一条「没有返回」的 tool_result，而不是删调用（删了模型会以为自己没调过）
 */
export function repairToolPairs(messages) {
  if (!Array.isArray(messages)) return messages
  const out = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const blocks = Array.isArray(msg?.content) ? msg.content : null
    if (!blocks) {
      out.push(msg)
      continue
    }

    if (msg.role === "assistant") {
      out.push(msg)
      const toolUses = blocks.filter((b) => b?.type === "tool_use")
      if (toolUses.length === 0) continue
      const next = messages[i + 1]
      const nextBlocks = Array.isArray(next?.content) ? next.content : []
      const answered = new Set(nextBlocks.filter((b) => b?.type === "tool_result").map((b) => String(b.tool_use_id)))
      const missing = toolUses.filter((b) => !answered.has(String(b.id)))
      if (missing.length === 0) continue
      // 补一条结果消息（如果下一条本来就是 user 的 tool_result 消息，就并进去）
      const patch = missing.map((b) => ({
        type: "tool_result",
        tool_use_id: b.id,
        content: "(没有拿到这个工具的返回)",
        is_error: true,
      }))
      if (next && next.role === "user" && nextBlocks.some((b) => b?.type === "tool_result")) {
        messages = messages.map((m, idx) => (idx === i + 1 ? { ...m, content: [...nextBlocks, ...patch] } : m))
      } else {
        messages = [...messages.slice(0, i + 1), { role: "user", content: patch }, ...messages.slice(i + 1)]
      }
      continue
    }

    if (msg.role === "user" && blocks.some((b) => b?.type === "tool_result")) {
      // 孤儿 tool_result：上游会认为配对断了
      const prev = out[out.length - 1]
      const prevIds = new Set(
        (Array.isArray(prev?.content) ? prev.content : []).filter((b) => b?.type === "tool_use").map((b) => String(b.id)),
      )
      const kept = blocks.filter((b) => b?.type !== "tool_result" || prevIds.has(String(b.tool_use_id)))
      if (kept.length === 0) continue
      out.push({ ...msg, content: kept })
      continue
    }

    out.push(msg)
  }
  return out
}

/** 估算 token：中文按 1 字≈1 token 太保守，统一用 chars/3.5（与 count_tokens 的估算一致）。 */
export function estimateTokens(messages) {
  const text = JSON.stringify(messages ?? [])
  return Math.ceil(text.length / 3.5)
}

/**
 * 裁历史：保留第一条（通常是系统性的开场）与最后两条，从中间最老的开始丢，
 * 直到估算 token 落进预算。丢的时候成对丢，别把 tool_use 和它的结果拆开。
 */
export function trimHistory(messages, maxTokens = 12000) {
  if (!Array.isArray(messages) || messages.length <= 3) return messages
  if (estimateTokens(messages) <= maxTokens) return messages
  const head = messages[0]
  const tail = messages.slice(-2)
  let middle = messages.slice(1, -2)
  while (middle.length > 0 && estimateTokens([head, ...middle, ...tail]) > maxTokens) {
    middle = middle.slice(1)
  }
  return [head, ...middle, ...tail]
}

const TOOL_CALL_RE = /<client_tool_call>\s*([\s\S]*?)\s*<\/client_tool_call>/g

/** 从模型正文里把 <client_tool_call> 抠出来。 */
export function extractToolCalls(text) {
  const calls = []
  let cleaned = String(text || "")
  TOOL_CALL_RE.lastIndex = 0
  let match
  while ((match = TOOL_CALL_RE.exec(cleaned)) !== null) {
    try {
      const parsed = JSON.parse(match[1])
      if (parsed && typeof parsed === "object" && parsed.name) {
        calls.push({ name: String(parsed.name), input: parsed.input ?? parsed.arguments ?? {} })
      }
    } catch {
      // 解析不了就留作普通文本
    }
  }
  if (calls.length > 0) cleaned = cleaned.replace(TOOL_CALL_RE, "").trim()
  return { calls, text: cleaned }
}

/**
 * 上游 SSE → 明文事件。
 * 每个 `data:` 是 base64(nonce‖sealed)，AAD 里带 seq / 状态码 / `sse:<事件名>`，
 * 所以顺序和事件名都不能错位 —— 解不开也要照样消耗一个 seq。
 */
export function createSseDecryptor({ sessionKey, context, path = CHAT_PATH, status = "200" }) {
  let buffer = ""
  let seq = 0
  let eventName = ""
  let dropped = 0
  let passedThrough = 0

  return {
    get dropped() {
      return dropped
    },
    get passedThrough() {
      return passedThrough
    },
    get seq() {
      return seq
    },
    push(chunk) {
      buffer += chunk
      const out = []
      for (;;) {
        // 分帧既可能是 LF 也可能是 CRLF；只认 "\n\n" 的话，CRLF 的流永远切不开
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match) break
        const raw = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        let dataText = ""
        const name = eventName
        eventName = ""
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim()
          else if (line.startsWith("data:")) dataText += line.slice(5).trim()
          else if (line.startsWith(":")) continue
        }
        const frameEvent = eventName || name
        eventName = ""
        if (!dataText || dataText === "[DONE]") continue

        let plain
        try {
          plain = openEvent(dataText, sessionKey, context, { path, seq, status, event: frameEvent })
        } catch {
          seq += 1
          log.warn("sse-frame-undecryptable", { seq: seq - 1, event: frameEvent || "(无名)", hadCiphertext: dataText.length })
          // 明文错误帧（上游偶发）原样透出，其它解不开的丢弃并计数
          if (dataText.startsWith("{")) {
            passedThrough += 1
            out.push({ event: frameEvent || "message", json: dataText })
          } else {
            dropped += 1
          }
          continue
        }
        seq += 1
        // 安全策略拦截：允许就丢掉，**被拦必须让客户端知道**，否则表现为「回答凭空结束」
        if (frameEvent === "safety_check_result") {
          try {
            const d = JSON.parse(plain.toString("utf8"))
            const result = String(d.result || d.status || "allowed")
            if (result !== "allowed") {
              out.push({
                event: "error",
                json: JSON.stringify({
                  type: "error",
                  error: { type: "safety_block", message: `上游安全策略拦截了这一轮（${result}）` },
                }),
              })
            }
          } catch {
            // 解不出结构就当普通私有事件丢掉
          }
          continue
        }
        if (DROP_EVENTS.has(frameEvent)) {
          // 平时丢弃，但先把「跟额度有关的字段」记一眼 —— 额度到底在不在这些事件里，得看数据
          capturePrivateEvent(frameEvent, plain.toString("utf8"))
          continue
        }
        out.push({ event: frameEvent, json: plain.toString("utf8") })
      }
      return out
    },
  }
}
