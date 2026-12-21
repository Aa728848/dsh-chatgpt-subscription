/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/bridge-stream.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 流式桥接改写器。
 *
 * 问题：上游只认它白名单里的工具名，名单外的工具只能写进系统提示、由模型用
 * `<client_tool_call>{...}</client_tool_call>` 文本调用。天真的做法是「等整条流跑完再解析」——
 * 那样一个带思考的长回答会让客户端干等几分钟，只看到 keepalive。
 *
 * 办法借用编译器的「增量词法 + 保留缓冲」：正文照常一段段往下发，只把**可能还是个标签开头**
 * 的尾巴留在手里（最多 18 个字符），凑成完整标签就现场翻成 tool_use 块。
 *
 * 这样三件事同时成立：
 *   · 流是真流（延迟与不桥接时一样）
 *   · 标签不会漏给客户端（半截标签永远留在缓冲里）
 *   · 一次回答里有多个工具调用、或工具调用前后还有正文，都能正确分块
 */

const TAG_OPEN = "<client_tool_call>"
const TAG_CLOSE = "</client_tool_call>"
const MAX_TAG = TAG_OPEN.length

/** 决定「这段能不能立刻发出去」：从哪个位置开始必须留在缓冲里。 */
export function safeSplitPoint(buffer) {
  // 完整标签已经在里面了：调用方应当先解析，不在这里切
  if (buffer.includes(TAG_OPEN) && buffer.includes(TAG_CLOSE, buffer.indexOf(TAG_OPEN))) return buffer.length
  // 开了头还没收尾：整段留着，别把 "<client_tool_call>" 当正文发出去
  const openAt = buffer.lastIndexOf(TAG_OPEN)
  if (openAt !== -1 && buffer.indexOf(TAG_CLOSE, openAt) === -1) return openAt
  // 从尾巴往前找一个可能是标签开头的 "<"
  const from = Math.max(0, buffer.length - MAX_TAG + 1)
  for (let i = buffer.length - 1; i >= from; i--) {
    if (buffer[i] !== "<") continue
    const tail = buffer.slice(i)
    if (TAG_OPEN.startsWith(tail)) return i
  }
  return buffer.length
}

/** 从缓冲里抠出所有完整调用，返回剩下还得留着的尾巴。 */
export function drainToolCalls(buffer) {
  const calls = []
  let rest = buffer
  for (;;) {
    const start = rest.indexOf(TAG_OPEN)
    if (start === -1) break
    const end = rest.indexOf(TAG_CLOSE, start + TAG_OPEN.length)
    if (end === -1) break
    const body = rest.slice(start + TAG_OPEN.length, end).trim()
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed === "object" && parsed.name) {
        calls.push({ name: String(parsed.name), input: parsed.input ?? parsed.arguments ?? {} })
      }
    } catch {
      // 不是合法 JSON 就当普通文本留着，别把模型的话吞掉
      return { calls, rest, malformed: body }
    }
    rest = rest.slice(0, start) + rest.slice(end + TAG_CLOSE.length)
  }
  return { calls, rest, pending: rest }
}

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

/**
 * 事件进、SSE 出。用法：
 *   const rw = createBridgeRewriter()
 *   for (const frame of rewriter.push({event, json})) emit(frame)
 *   for (const frame of rewriter.finish()) emit(frame)
 */
export function createBridgeRewriter({ fallbackModel = "" } = {}) {
  let outIndex = -1
  let openBlock = null // {type, index}
  let buffer = ""
  let started = false
  let sawMessageStop = false
  let messageDelta = null
  const toolCalls = []
  const out = []

  function startBlock(type, extra = {}) {
    outIndex += 1
    openBlock = { type, index: outIndex }
    if (type === "text") return sse("content_block_start", { type: "content_block_start", index: outIndex, content_block: { type: "text", text: "" } })
    if (type === "tool_use") {
      return sse("content_block_start", {
        type: "content_block_start",
        index: outIndex,
        content_block: { type: "tool_use", id: extra.id, name: extra.name, input: {} },
      })
    }
    return sse("content_block_start", { type: "content_block_start", index: outIndex, content_block: { type, ...extra } })
  }

  function stopBlock() {
    if (!openBlock) return ""
    const frame = sse("content_block_stop", { type: "content_block_stop", index: openBlock.index })
    openBlock = null
    return frame
  }

  function emitText(text) {
    if (!text) return ""
    let frames = ""
    if (!openBlock || openBlock.type !== "text") {
      frames += stopBlock()
      frames += startBlock("text")
    }
    frames += sse("content_block_delta", {
      type: "content_block_delta",
      index: openBlock.index,
      delta: { type: "text_delta", text },
    })
    return frames
  }

  function emitToolCall(call) {
    toolCalls.push(call)
    let frames = stopBlock()
    const id = `toolu_${Math.random().toString(36).slice(2, 20)}`
    frames += startBlock("tool_use", { id, name: call.name })
    frames += sse("content_block_delta", {
      type: "content_block_delta",
      index: openBlock.index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
    })
    frames += stopBlock()
    return frames
  }

  /** 处理正文增量：先解析出完整标签，再把安全的尾巴发出去。 */
  function consumeText(text) {
    buffer += text
    let frames = ""
    for (;;) {
      const { calls, rest, malformed } = drainToolCalls(buffer)
      if (malformed !== undefined) {
        // 坏 JSON：当普通文本发出去，别让模型的话消失
        buffer = rest
        frames += emitText(safePrefix())
        continue
      }
      if (calls.length === 0) break
      buffer = rest
      // 标签前的正文先发
      frames += emitText(safePrefix())
      for (const call of calls) frames += emitToolCall(call)
    }
    frames += emitText(safePrefix())
    return frames
  }

  function safePrefix() {
    const cut = safeSplitPoint(buffer)
    const head = buffer.slice(0, cut)
    buffer = buffer.slice(cut)
    return head
  }

  return {
    get toolCallCount() {
      return toolCalls.length
    },
    push({ event, json }) {
      out.length = 0
      let data = null
      try {
        data = JSON.parse(json)
      } catch {
        // 解不开的帧原样透传，别自己造
        out.push(`event: ${event}\ndata: ${json}\n\n`)
        return out.slice()
      }

      if (event === "message_start") {
        started = true
        out.push(`event: message_start\ndata: ${json}\n\n`)
        return out.slice()
      }
      if (event === "content_block_start") {
        const block = data.content_block || {}
        if (block.type === "text") {
          // 开新的一段正文：不马上开块，等真有字再开（避免空块）
          buffer = buffer
          out.push(stopBlock())
          return out.slice().filter(Boolean)
        }
        // 思考块 / 原生工具块：原样透传，但按我们自己的序号重排
        out.push(stopBlock())
        out.push(startBlock(block.type, block))
        return out.slice().filter(Boolean)
      }
      if (event === "content_block_delta") {
        const delta = data.delta || {}
        if (delta.type === "text_delta") {
          out.push(consumeText(delta.text || ""))
          return out.slice()
        }
        if (!openBlock) return []
        const frames = []
        const mapped = { ...data, index: openBlock.index }
        frames.push(`event: content_block_delta\ndata: ${JSON.stringify(mapped)}\n\n`)
        out.push(frames.join(""))
        return out.slice()
      }
      if (event === "content_block_stop") {
        out.push(stopBlock())
        return out.slice().filter(Boolean)
      }
      if (event === "message_delta") {
        messageDelta = data
        return [] // 等收尾时再发，stop_reason 可能因为桥接调用而改变
      }
      if (event === "message_stop") {
        sawMessageStop = true
        return []
      }
      // ping / 未知事件：透传
      out.push(`event: ${event}\ndata: ${json}\n\n`)
      return out.slice()
    },

    /** 流结束：把缓冲里剩下的发出去，补上收尾帧。 */
    finish() {
      const frames = []
      if (buffer) {
        // 走完还是半截标签，就当普通文本发出去（总比吞掉强）
        frames.push(emitText(safePrefix()))
        if (buffer) {
          const rest = buffer
          buffer = ""
          frames.push(emitText(rest))
        }
      }
      frames.push(stopBlock())
      const stopReason = toolCalls.length > 0 ? "tool_use" : messageDelta?.delta?.stop_reason || "end_turn"
      frames.push(
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: messageDelta?.usage || { output_tokens: 0 },
        }),
      )
      if (!sawMessageStop) frames.push(sse("message_stop", { type: "message_stop" }))
      else frames.push(sse("message_stop", { type: "message_stop" }))
      return frames.filter(Boolean)
    },
    get started() {
      return started
    },
    get model() {
      return fallbackModel
    },
    toolCalls,
  }
}
