/**
 * Calls to the subscription's non-chat surfaces: the growth centre, billing rewards and the agent tools
 * (search, fetch, images, video). They answer a `{code, msg, data}` envelope and are served from the
 * desktop app's own host on CN; an international account uses its own deployment host. Not yet
 * measured on this line.
 */

import { isRecord } from '../../common/json-utils.ts'
import { workBuddyHeaders } from './client.ts'
import { DEFAULT_OUTBOUND_SETTING, type WorkBuddyOutboundProduct } from './outbound-identity.ts'
import { isIntlDomain } from './types.ts'
import type { WorkBuddyCredentials } from './token-store.ts'

/** Host the CN desktop app sends growth-centre and agent-tool calls to. */
export const WORKBUDDY_DESKTOP_BASE_CN = 'https://www.workbuddy.cn'

/** Largest envelope body read into memory; these answers are small JSON. */
const MAX_ENVELOPE_BYTES = 1024 * 1024

type GrowthCredentials = Pick<WorkBuddyCredentials, 'accessToken' | 'domain' | 'uid' | 'enterpriseId' | 'backend'>

/** Base URL for growth-centre and agent-tool calls of one account. */
export function workBuddyGrowthBase(credentials: Pick<WorkBuddyCredentials, 'domain' | 'backend'>): string {
  return isIntlDomain(credentials.domain) ? credentials.backend : WORKBUDDY_DESKTOP_BASE_CN
}

/** Whether one account belongs to the international deployment. */
export function isIntlAccount(credentials: Pick<WorkBuddyCredentials, 'domain'>): boolean {
  return isIntlDomain(credentials.domain)
}

export interface WorkBuddyEnvelope {
  status: number
  /** Business code; 0 is success, null when the body carried none. */
  code: number | null
  msg: string
  data: unknown
  /** Raw body text, already bounded, for error reporting. */
  text: string
}

/** Whether an envelope reports success: a 2xx status and a zero (or absent) business code. */
export function envelopeOk(envelope: WorkBuddyEnvelope): boolean {
  return envelope.status >= 200 && envelope.status < 300 && (envelope.code === null || envelope.code === 0)
}

/** Headers for one non-chat call, using the account's own client persona without a mismatched UA override. */
export function workBuddyGrowthHeaders(
  credentials: GrowthCredentials,
  extra: Record<string, string> = {},
  product: WorkBuddyOutboundProduct = DEFAULT_OUTBOUND_SETTING,
): Record<string, string> {
  return workBuddyHeaders(credentials, extra, undefined, { product })
}

/** Send one call and read its envelope. Transport failures throw; HTTP and business refusals are returned. */
export async function workBuddyEnvelopeCall(
  fetchFn: typeof fetch,
  credentials: GrowthCredentials,
  method: 'GET' | 'POST',
  url: string,
  options: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; product?: WorkBuddyOutboundProduct } = {},
): Promise<WorkBuddyEnvelope> {
  const response = await fetchFn(url, {
    method,
    headers: workBuddyGrowthHeaders(credentials, options.headers, options.product),
    // A body-less POST is sent as `{}`, the shape the desktop client sends.
    ...(method === 'POST' ? { body: JSON.stringify(options.body ?? {}) } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const text = (await response.text().catch(() => '')).slice(0, MAX_ENVELOPE_BYTES)
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const record = isRecord(parsed) ? parsed : {}
  const code = typeof record.code === 'number' ? record.code : null
  const msg = typeof record.msg === 'string' ? record.msg : (typeof record.message === 'string' ? record.message : '')
  return { status: response.status, code, msg, data: 'data' in record ? record.data : parsed, text }
}

/** A refusal as one short line, never carrying the bearer. */
export function envelopeError(envelope: WorkBuddyEnvelope, token: string): string {
  const detail = envelope.msg !== '' ? envelope.msg : envelope.text.slice(0, 200)
  const line = `HTTP ${envelope.status}${envelope.code === null ? '' : ` code ${envelope.code}`}: ${detail}`
  return token === '' ? line : line.split(token).join('[redacted]')
}
