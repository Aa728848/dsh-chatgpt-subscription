/**
 * Build server compaction through buildClaudeApiRequest so the shared prefix matches a
 * main turn; remove client-only fields and add `compaction` with >=8192 output tokens.
 */

import type { GenerateOptions } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { COMPACTION_INSTRUCTION, SHIPPED_INSTRUCTION_OPENING } from '../../infra/hub/compaction-prompt.ts'
import { buildClaudeApiRequest, type ClaudeApiRequestContext } from './mapper.ts'
import { CLAUDE_API_BETA_COMPACT } from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** The compaction engine's auxiliary call is the one with purpose 'compaction'. */
export function isClaudeApiCompactionRequest(options: GenerateOptions): boolean {
  return options.purpose === 'compaction'
}

const INSTRUCTION_FIRST_LINE = COMPACTION_INSTRUCTION.split('\n')[0] ?? ''

/**
 * Strip the trailing compaction directive, or null when the last message is not
 * one. Recognition uses the first line only; the harness may reword later sections.
 */
export function stripClaudeApiCompactionDirective(options: GenerateOptions): GenerateOptions | null {
  const messages = options.messages
  const last = messages[messages.length - 1]
  if (last === undefined || last.role !== 'user') return null
  const isDirective = last.content.some(block => block.type === 'text' && typeof block.text === 'string'
    && (block.text.startsWith(SHIPPED_INSTRUCTION_OPENING) || block.text.startsWith(INSTRUCTION_FIRST_LINE)))
  if (!isDirective) return null
  return { ...options, messages: messages.slice(0, -1) }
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
  const stripped = stripClaudeApiCompactionDirective(options)
  const body = buildClaudeApiRequest(stripped ?? options, images, context)
  // A compaction request must not carry these (upstream 400 on context_management).
  delete body.context_management
  delete body.stop_sequences
  delete body.tool_choice
  delete body.response_format
  body.compaction = { type: 'summarize', instructions: COMPACTION_INSTRUCTION }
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

/** Text between the harness checkpoint markers, or null when absent. */
export function extractCheckpointSummary(text: string): string | null {
  const match = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/.exec(text)
  if (match === null) return null
  return (match[1] ?? '').trim()
}
