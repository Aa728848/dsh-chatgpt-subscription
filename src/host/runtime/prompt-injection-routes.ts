/** Read-only preset catalog for the prompt-injection exclusion picker. */

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { PROMPT_INJECTION_PRESETS_PATH, type PromptInjectionPresetOption } from '../../shared/prompt-injection.ts'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
} satisfies OutgoingHttpHeaders

export interface PromptInjectionPresetReader {
  list(): Promise<readonly unknown[]> | readonly unknown[]
}

export interface PromptInjectionPresetRouteOptions {
  /** Resolved per request because the optional registry may mount after this plugin. */
  readonly reader?: () => PromptInjectionPresetReader | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, JSON_HEADERS)
  response.end(JSON.stringify(body))
}

/** Locate the optional agent-preset registry without requiring it in the main plugin's dependency list. */
export function promptInjectionPresetReaderOf(ctx: unknown): PromptInjectionPresetReader | undefined {
  const record = isRecord(ctx) ? ctx : undefined
  if (record === undefined) return undefined
  let candidate: unknown
  if (typeof record.get === 'function') {
    try { candidate = (record.get as (name: string) => unknown).call(record, 'agentPresets') } catch { candidate = undefined }
  }
  if (candidate === undefined) {
    try { candidate = record.agentPresets } catch { candidate = undefined }
  }
  return isRecord(candidate) && typeof candidate.list === 'function' ? candidate as unknown as PromptInjectionPresetReader : undefined
}

function publicPresetRows(rows: readonly unknown[]): PromptInjectionPresetOption[] {
  const seen = new Set<string>()
  const presets: PromptInjectionPresetOption[] = []
  for (const entry of rows) {
    if (!isRecord(entry)) continue
    const id = trimmedString(entry.id)
    if (id === undefined || seen.has(id.toLowerCase())) continue
    seen.add(id.toLowerCase())
    const name = trimmedString(entry.name)
    const description = trimmedString(entry.description)
    presets.push({ id, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }) })
  }
  return presets
}

/** Register `GET /api/dsh-chatgpt-subscription/prompt-injection/presets`. */
export function makePromptInjectionPresetsRoute(options: PromptInjectionPresetRouteOptions = {}): WebRoute {
  return {
    kind: 'exact',
    path: PROMPT_INJECTION_PRESETS_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      if (request.method !== 'GET') {
        response.setHeader?.('allow', 'GET')
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      let reader: PromptInjectionPresetReader | undefined
      try { reader = options.reader?.() } catch { reader = undefined }
      if (reader === undefined || typeof reader.list !== 'function') {
        sendJson(response, 503, { ok: false, error: 'presets-unavailable' })
        return
      }
      try {
        const rows = await reader.list()
        if (!Array.isArray(rows)) throw new Error('invalid preset roster')
        sendJson(response, 200, { ok: true, presets: publicPresetRows(rows) })
      } catch {
        sendJson(response, 503, { ok: false, error: 'presets-unavailable' })
      }
    },
  }
}
