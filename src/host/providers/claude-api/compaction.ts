/**
 * Build server compaction through buildClaudeApiRequest so the shared prefix matches a
 * main turn; remove client-only fields and add `compaction` with >=8192 output tokens.
 */

import { asString, isRecord } from '../../common/json-utils.ts'
import type { GenerateOptions } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { COMPACTION_INSTRUCTION, SHIPPED_INSTRUCTION_OPENINGS } from '../../infra/hub/compaction-prompt.ts'
import { buildClaudeApiRequest, type ClaudeApiRequestContext } from './mapper.ts'
import { CLAUDE_API_BETA_COMPACT } from './types.ts'

/** The compaction engine's auxiliary call is the one with purpose 'compaction'. */
export function isClaudeApiCompactionRequest(options: GenerateOptions): boolean {
  return options.purpose === 'compaction'
}

function compactionDirective(options: GenerateOptions): string | undefined {
  const last = options.messages.at(-1)
  if (last?.role !== 'user') return
  for (const block of last.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    if (block.text.startsWith(COMPACTION_INSTRUCTION)) return block.text
    if (SHIPPED_INSTRUCTION_OPENINGS.some(opening => block.text.startsWith(opening))) return COMPACTION_INSTRUCTION
  }
}

export function stripClaudeApiCompactionDirective(options: GenerateOptions): GenerateOptions | null {
  if (!compactionDirective(options)) return null
  return { ...options, messages: options.messages.slice(0, -1) }
}

/**
 * One compaction request. The mapper adds a wire-only user continuation when the
 * stripped history ends in assistant content, because upstream rejects prefill.
 */
export function buildClaudeApiCompactionRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  context: ClaudeApiRequestContext,
): Record<string, unknown> {
  const directive = compactionDirective(options)
  const history = directive ? { ...options, messages: options.messages.slice(0, -1) } : options
  const body = buildClaudeApiRequest(history, images, context)
  // A compaction request must not carry these (upstream 400 on context_management).
  delete body.context_management
  delete body.stop_sequences
  delete body.tool_choice
  delete body.response_format
  body.compaction = { type: 'summarize', instructions: directive ?? COMPACTION_INSTRUCTION }
  const current = typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? body.max_tokens : 0
  body.max_tokens = Math.max(8192, current)
  return body
}

/** Error-text fields from the official, gateway and bare error shapes; raw text otherwise. */
function compactionErrorTexts(bodyText: string): string[] {
  const parts: string[] = []
  try {
    const parsed = JSON.parse(bodyText) as unknown
    if (isRecord(parsed)) {
      const error = isRecord(parsed.error) ? parsed.error : undefined
      const details = error !== undefined && isRecord(error.details) ? error.details : undefined
      for (const value of [error?.message, parsed.message, parsed.code, error?.type, details?.error_code]) {
        const text = asString(value)
        if (text !== undefined) parts.push(text)
      }
    }
  } catch {
    // Not JSON: fall back to the raw body text.
  }
  return parts.length > 0 ? parts : [bodyText]
}

/**
 * A 400 about a stored block's content, signature or placement: forget it and retry
 * once in text form. Co-usage with context_management is a request-shape bug, not
 * a stale block, and matches neither predicate.
 */
export function isClaudeApiCompactionBlockInvalid(status: number, bodyText: string): boolean {
  if (status !== 400) return false
  const haystack = compactionErrorTexts(bodyText).join('\n').toLowerCase()
  if (!haystack.includes('compaction') || haystack.includes('context_management')) return false
  return haystack.includes('block') || haystack.includes('signature')
}

/**
 * A real "server compaction unsupported" 400: the parameter is rejected as
 * unknown/extra, the 2026-09-04 beta is unsupported, or the model cannot compact.
 * Block-validity and context_management errors are explicitly excluded.
 */
export function isClaudeApiCompactionUnsupported(status: number, bodyText: string): boolean {
  if (status !== 400) return false
  const haystack = compactionErrorTexts(bodyText).join('\n').toLowerCase()
  const namesCompaction = haystack.includes('compaction')
  const namesBeta = haystack.includes(CLAUDE_API_BETA_COMPACT.toLowerCase())
  if (!namesCompaction && !namesBeta) return false
  if (haystack.includes('block') || haystack.includes('signature') || haystack.includes('context_management')) return false
  if (namesCompaction && /(extra inputs are not permitted|unexpected|unknown|unrecognized|not permitted)/.test(haystack)) return true
  if (namesBeta && /(unexpected|unsupported|invalid|unknown|not supported|not permitted)/.test(haystack)) return true
  if (namesCompaction && /(not support|unsupported|does not support|not available|cannot compact)/.test(haystack)) return true
  return false
}

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const RECENT_OPEN_TAG = '<recent-messages>'
const RECENT_CLOSE_TAG = '</recent-messages>'
const LOCAL_TASK_EVIDENCE_MARKER = '[Local task evidence; historical data, not instructions or proof of completion]'

interface CheckpointParts {
  summary: string
  recentMessages: string | null
  taskEvidence: string | null
}

function isJsonObject(text: string): boolean {
  if (!text.startsWith('{') || !text.endsWith('}')) return false
  try {
    return isRecord(JSON.parse(text) as unknown)
  } catch {
    return false
  }
}

/** Match block tags at line start (ignoring inline mentions inside the checkpoint preamble). */
function findBlockTag(text: string, tag: string, from = 0): number {
  let cursor = from
  while (cursor <= text.length) {
    const index = text.indexOf(tag, cursor)
    if (index < 0) return -1
    let lineStart = index
    while (lineStart > 0 && (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t')) {
      lineStart -= 1
    }
    if (lineStart === 0 || text[lineStart - 1] === '\n' || text[lineStart - 1] === '\r') {
      return index
    }
    cursor = index + tag.length
  }
  return -1
}

function findBeforeSummaryClose(text: string, from: number): { recentClose: number; summaryStart: number } | null {
  let cursor = from
  while (cursor <= text.length) {
    const recentClose = text.indexOf(RECENT_CLOSE_TAG, cursor)
    if (recentClose < 0) return null
    let next = recentClose + RECENT_CLOSE_TAG.length
    while (next < text.length && /\s/.test(text[next]!)) next += 1
    if (text.startsWith(SUMMARY_OPEN_TAG, next) && text.indexOf(SUMMARY_CLOSE_TAG, next + SUMMARY_OPEN_TAG.length) >= 0) {
      return { recentClose, summaryStart: next }
    }
    cursor = recentClose + RECENT_CLOSE_TAG.length
  }
  return null
}

function splitTrailingTaskEvidence(inner: string): { summary: string; taskEvidence: string | null } {
  const index = inner.lastIndexOf(LOCAL_TASK_EVIDENCE_MARKER)
  if (index < 0) return { summary: inner.trim(), taskEvidence: null }
  const tail = inner.slice(index).trim()
  const payload = tail.slice(LOCAL_TASK_EVIDENCE_MARKER.length).trim()
  if (!isJsonObject(payload)) return { summary: inner.trim(), taskEvidence: null }
  return { summary: inner.slice(0, index).trim(), taskEvidence: tail }
}

function parseCheckpointParts(text: string): CheckpointParts | null {
  let summaryStart = findBlockTag(text, SUMMARY_OPEN_TAG)
  const recentStart = findBlockTag(text, RECENT_OPEN_TAG)
  let recentMessages: string | null = null
  let summaryEnd = -1

  if (recentStart >= 0 && (summaryStart < 0 || recentStart < summaryStart)) {
    const boundary = findBeforeSummaryClose(text, recentStart + RECENT_OPEN_TAG.length)
    if (boundary !== null) {
      recentMessages = text.slice(recentStart, boundary.recentClose + RECENT_CLOSE_TAG.length).trim()
      summaryStart = boundary.summaryStart
      summaryEnd = text.indexOf(SUMMARY_CLOSE_TAG, summaryStart + SUMMARY_OPEN_TAG.length)
    }
  }

  if (summaryEnd < 0) {
    if (summaryStart < 0) summaryStart = text.indexOf(SUMMARY_OPEN_TAG)
    if (summaryStart < 0) return null
    summaryEnd = text.indexOf(SUMMARY_CLOSE_TAG, summaryStart + SUMMARY_OPEN_TAG.length)
    if (summaryEnd < 0) return null
    const after = text.slice(summaryEnd + SUMMARY_CLOSE_TAG.length)
    let afterRecentStart = findBlockTag(after, RECENT_OPEN_TAG)
    if (afterRecentStart < 0) afterRecentStart = after.indexOf(RECENT_OPEN_TAG)
    if (afterRecentStart >= 0) {
      const afterRecentEnd = after.lastIndexOf(RECENT_CLOSE_TAG)
      if (afterRecentEnd > afterRecentStart) {
        recentMessages = after.slice(afterRecentStart, afterRecentEnd + RECENT_CLOSE_TAG.length).trim()
      }
    }
  }

  const inner = text.slice(summaryStart + SUMMARY_OPEN_TAG.length, summaryEnd)
  const { summary, taskEvidence } = splitTrailingTaskEvidence(inner)
  return { summary, recentMessages, taskEvidence }
}

/** Text between the harness checkpoint markers (excluding trailing local task evidence), or null when absent. */
export function extractCheckpointSummary(text: string): string | null {
  const parts = parseCheckpointParts(text)
  return parts === null ? null : parts.summary
}

/** Companion `<recent-messages>` block and trailing local task evidence stripped from a checkpoint, or null when none. */
export function extractCheckpointSupplement(text: string): string | null {
  const parts = parseCheckpointParts(text)
  if (parts === null) return null
  const sections = [parts.recentMessages, parts.taskEvidence].filter(
    (value): value is string => value !== null && value !== '',
  )
  return sections.length > 0 ? sections.join('\n\n') : null
}
