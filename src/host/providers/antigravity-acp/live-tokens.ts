/**
 * Read-only best-effort live context token reader for active Antigravity ACP turns.
 * Reads the latest PLANNER_RESPONSE split so meter readings and turn settlement
 * reflect single-request context occupancy rather than cumulative turn totals.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_TRACKED_SESSIONS = 64
const SMALL_TAIL_BYTES = 32_768
const LARGE_TAIL_BYTES = 131_072
const ACP_UUID_PATTERN = /^[0-9a-f-]{36}$/i

export interface AcpLiveTokenSample {
  readonly promptTokens: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheHitRatio?: number
  readonly at: number
}

interface TrackedAcpSession {
  readonly acpSessionId: string
  readonly model: string
}

interface CachedTranscriptSample {
  readonly mtimeMs: number
  readonly size: number
  readonly data: AcpLiveTokenSample | undefined
}

const liveSessions = new Map<string, TrackedAcpSession>()
const transcriptCache = new Map<string, CachedTranscriptSample>()

export function trackAcpLiveSession(sessionId: string, acpSessionId: string, model: string): void {
  if (!sessionId || !ACP_UUID_PATTERN.test(acpSessionId)) return
  liveSessions.delete(sessionId)
  liveSessions.set(sessionId, { acpSessionId, model })
  if (liveSessions.size > MAX_TRACKED_SESSIONS) {
    const oldest = liveSessions.keys().next().value
    if (oldest !== undefined) liveSessions.delete(oldest)
  }
}

export function dropAcpLiveSession(sessionId: string): void {
  if (!sessionId) return
  const live = liveSessions.get(sessionId)
  if (live !== undefined) transcriptCache.delete(live.acpSessionId)
  liveSessions.delete(sessionId)
}

export function clearAcpLiveSessions(): void {
  liveSessions.clear()
  transcriptCache.clear()
}

function acpTranscriptPath(acpSessionId: string): string {
  const root = process.env.DSH_ACP_BRAIN_ROOT || join(homedir(), '.gemini', 'antigravity-cli', 'brain')
  return join(root, acpSessionId, '.system_generated', 'logs', 'transcript.jsonl')
}

export function acpTranscriptSize(acpSessionId: string): number {
  if (!ACP_UUID_PATTERN.test(acpSessionId)) return 0
  try {
    return statSync(acpTranscriptPath(acpSessionId)).size
  } catch {
    return 0
  }
}

function parseAcpPlannerTail(
  file: string,
  size: number,
  bytes: number,
): { promptTokens: number; inputTokens: number; cacheReadTokens: number; cacheHitRatio?: number; rowAt?: number } | undefined {
  const take = Math.min(size, bytes)
  const buf = Buffer.alloc(take)
  const fd = openSync(file, 'r')
  let readBytes = 0
  try {
    readBytes = readSync(fd, buf, 0, take, size - take)
  } finally {
    closeSync(fd)
  }
  const lines = buf.subarray(0, readBytes).toString('utf8').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? ''
    if (!line.startsWith('{') || !line.includes('"PLANNER_RESPONSE"')) continue
    try {
      const row = JSON.parse(line) as Record<string, unknown>
      if (row['type'] !== 'PLANNER_RESPONSE') continue
      const inp = Number(row['input_tokens'] ?? 0)
      const cr = Number(row['cache_read_tokens'] ?? 0)
      if (!Number.isSafeInteger(inp) || inp < 0 || !Number.isSafeInteger(cr) || cr < 0) continue
      const total = inp + cr
      if (!Number.isSafeInteger(total) || total <= 0) continue
      const rawAt = row['created_at']
      const parsedAt = typeof rawAt === 'string' ? Date.parse(rawAt) : Number(rawAt)
      const rowAt = Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : undefined
      const ratio = Number.isFinite(cr) && cr >= 0 ? Math.min(1, Math.max(0, cr / total)) : undefined
      return {
        promptTokens: Math.round(total),
        inputTokens: Math.round(inp),
        cacheReadTokens: Math.round(cr),
        ...(ratio === undefined ? {} : { cacheHitRatio: ratio }),
        ...(rowAt === undefined ? {} : { rowAt }),
      }
    } catch {
      // Ignore truncated or malformed lines in the tail window.
    }
  }
  return undefined
}

export function readAcpLiveTokens(
  sessionId: string,
  model?: string,
  resetAt?: number,
): AcpLiveTokenSample | undefined {
  const live = liveSessions.get(sessionId)
  if (live === undefined || (model && live.model && live.model !== model)) return undefined
  const freshAfterReset = (data: AcpLiveTokenSample | undefined): AcpLiveTokenSample | undefined =>
    data !== undefined && resetAt !== undefined && data.at <= resetAt ? undefined : data
  try {
    const file = acpTranscriptPath(live.acpSessionId)
    const st = statSync(file)
    if (!st.size || (resetAt !== undefined && st.mtimeMs <= resetAt)) return undefined
    const cached = transcriptCache.get(live.acpSessionId)
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return freshAfterReset(cached.data)
    }
    let parsed = parseAcpPlannerTail(file, st.size, SMALL_TAIL_BYTES)
    if (parsed === undefined && st.size > SMALL_TAIL_BYTES) {
      parsed = parseAcpPlannerTail(file, st.size, LARGE_TAIL_BYTES)
    }
    const data: AcpLiveTokenSample | undefined = parsed === undefined
      ? undefined
      : {
          promptTokens: parsed.promptTokens,
          inputTokens: parsed.inputTokens,
          cacheReadTokens: parsed.cacheReadTokens,
          ...(parsed.cacheHitRatio === undefined ? {} : { cacheHitRatio: parsed.cacheHitRatio }),
          at: parsed.rowAt ?? st.mtimeMs,
        }
    transcriptCache.delete(live.acpSessionId)
    transcriptCache.set(live.acpSessionId, { mtimeMs: st.mtimeMs, size: st.size, data })
    if (transcriptCache.size > MAX_TRACKED_SESSIONS) {
      const oldest = transcriptCache.keys().next().value
      if (oldest !== undefined) transcriptCache.delete(oldest)
    }
    return freshAfterReset(data)
  } catch {
    return undefined
  }
}
