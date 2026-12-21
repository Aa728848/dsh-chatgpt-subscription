/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/constants.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 固定常量。改厂商地址、模型目录、工具白名单只改这一个文件。
 */

export const PROVIDER = "dia"

/** 聊天网关（Anthropic 原生负载，但请求体要过 Watchtower 加密）。 */
export const API_ORIGIN = "https://ai-service.diabrowser.engineering"
export const CHAT_PATH = "/claude/messages"
export const KEY_PATH = "/key-exchange"

/** 账号域（Atlassian 身份系统）。 */
export const AUTH_ORIGIN = "https://account.diabrowser.engineering"

/** 官方客户端的自称；上游按它做版本闸门与 UA 判定。 */
export const CLIENT_VERSION = "Dia Windows 1.9.0 (292)"
export const CHROME_VERSION = "158"
export const ANTHROPIC_VERSION = "2023-06-01"
export const ANTHROPIC_BETA = [
  "claude-code-20250219",
  "interleaved-thinking-2025-05-14",
  "web-search-2025-03-05",
  "thinking-token-count-2026-05-13",
  "tool-search-tool-2025-10-19",
  "effort-2025-11-24",
].join(",")

/** Watchtower 加密参数。 */
export const WATCHTOWER_LABEL = "ai-watchtower/e2e/v1"
export const NONCE_LEN = 12
export const CONTEXT_LEN = 16
export const TAG_LEN = 16

/** 上游反滥用状态码：加密通道正常，但请求不是真客户端发出来的。 */
export const COUNTERABUSE_STATUS = 470
export const BLOCKED_STATUS = 403

/**
 * 上游只认这些工具名，别的一律整单 400（"Request contains an unrecognized tool"）。
 * 名单外的工具要么丢掉，要么走提示词桥接。
 */
export const ALLOWED_TOOLS = Object.freeze([
  "AskUserQuestion",
  "Bash",
  "Edit",
  "Glob",
  "Grep",
  "PowerShell",
  "Read",
  "Skill",
  "ToolSearch",
  "Write",
  "DeferredToolPlaceholder",
  "mcp__dia-tools__fetch_web_content",
  "mcp__dia-tools__lookup_person",
  "mcp__dia-tools__open_tabs",
  "mcp__dia-tools__read_chat",
  "mcp__dia-tools__read_tabs",
  "mcp__dia-tools__search_chats",
  "mcp__dia-tools__search_dia_product_knowledge",
  "mcp__dia-tools__search_history",
  "mcp__dia-tools__search_web",
  "mcp__dia-tools__upload_artifact",
])

/** Dia 内置的 Claude 目录。上游实际按账号开放，这里给的是静态兜底表。 */
export const MODELS = Object.freeze([
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", context: 200000, output: 32000, reasoning: true },
  { id: "claude-opus-5", name: "Claude Opus 5", context: 200000, output: 32000, reasoning: true },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8", context: 200000, output: 32000, reasoning: true },
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", context: 200000, output: 32000, reasoning: true },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", context: 200000, output: 16384, reasoning: true },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", context: 200000, output: 16384, reasoning: true },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", context: 200000, output: 8192, reasoning: false },
])

/** 计费用的单位名，原样来自 Dia 的定价页。 */
export const TASK_UNIT = "Tasks"
