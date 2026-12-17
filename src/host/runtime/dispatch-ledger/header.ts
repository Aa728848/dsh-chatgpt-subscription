// 纯函数解析 Mandate v2 头部；命名空间 (brief_id, run_id, idem) 一经派发永久占用。

import { z } from 'zod'
import { SUBAGENT_ROLE_IDS, type SubagentRole } from '../../../shared/contracts.ts'

export const MANDATE_PROTOCOL_ID = 'dsh-mandate-v2'

export const MANDATE_HEADER_VERSION = 2

export const MANDATE_SUPPORTED_MANDATE_VERSION = 1

export const MANDATE_HEADER_MAX_BYTES = 4096

export const MANDATE_ID_PATTERN = /^[A-Za-z0-9._:-]+$/

export const MANDATE_FENCE_OPEN = '```' + MANDATE_PROTOCOL_ID

export const MANDATE_FENCE_CLOSE = '```'

export type MandateKind = 'dispatch' | 'report' | 'steer'

export type MandateReportStatus = 'ready' | 'hand_back' | 'blocked' | 'failed' | 'dropped'

export interface MandatePolicyRef {
  readonly id: string
  readonly version: string
  readonly sha256: string
}

export interface MandateRunRef {
  readonly brief_id: string
  readonly run_id: string
  readonly idem: string
}

export interface MandateGrant {
  readonly context: readonly string[]
}

export interface MandateHeader {
  readonly v: 2
  readonly kind: MandateKind
  readonly brief_id: string
  readonly run_id: string
  readonly idem: string
  readonly mandate_version: number
  readonly prompt_ref: string
  readonly policy: MandatePolicyRef
  readonly role?: SubagentRole
  readonly review_chain?: string
  readonly review_target?: string
  readonly review_axis?: 'standards' | 'spec'
  readonly task?: readonly string[]
  readonly boundary?: readonly string[]
  readonly followup?: readonly string[]
  readonly parent_mandate?: MandateRunRef | null
  readonly grant?: MandateGrant | null
  readonly status?: MandateReportStatus
}

export type MandateParseState = 'none' | 'invalid' | 'ok'

export interface MandateParseResult {
  readonly state: MandateParseState
  readonly header?: MandateHeader
  readonly reason?: string
  readonly body?: string
}

const ID_SCHEMA = z.string().min(1).max(64).regex(MANDATE_ID_PATTERN)
const TASK_REFERENCE_SCHEMA = z.string().min(1).max(160)
const BOUNDARY_SCHEMA = z.string().min(1).max(120)
const CONTEXT_SCHEMA = z.string().min(1).max(120)

const POLICY_SCHEMA = z.strictObject({
  id: z.string().min(1).max(64),
  version: z.string().min(1).max(32),
  sha256: z.string().regex(/^[0-9a-f]{12,64}$/),
})

const RUN_REF_SCHEMA = z.strictObject({
  brief_id: ID_SCHEMA,
  run_id: ID_SCHEMA,
  idem: ID_SCHEMA,
})

const GRANT_SCHEMA = z.strictObject({
  context: z.array(CONTEXT_SCHEMA).max(8),
})

const HEADER_SCHEMA = z.strictObject({
  v: z.literal(MANDATE_HEADER_VERSION),
  kind: z.enum(['dispatch', 'report', 'steer']),
  brief_id: ID_SCHEMA,
  run_id: ID_SCHEMA,
  idem: ID_SCHEMA,
  mandate_version: z.literal(MANDATE_SUPPORTED_MANDATE_VERSION),
  prompt_ref: ID_SCHEMA,
  policy: POLICY_SCHEMA,
  role: z.enum(SUBAGENT_ROLE_IDS).optional(),
  review_chain: ID_SCHEMA.optional(),
  review_target: ID_SCHEMA.optional(),
  review_axis: z.enum(['standards', 'spec']).optional(),
  task: z.array(TASK_REFERENCE_SCHEMA).max(4).optional(),
  boundary: z.array(BOUNDARY_SCHEMA).max(16).optional(),
  followup: z.array(CONTEXT_SCHEMA).max(8).optional(),
  parent_mandate: RUN_REF_SCHEMA.nullable().optional(),
  grant: GRANT_SCHEMA.nullable().optional(),
  status: z.enum(['ready', 'hand_back', 'blocked', 'failed', 'dropped']).optional(),
})

export const MANDATE_KIND_FIELDS: Readonly<Record<MandateKind, string>> = {
  dispatch: 'v, kind, brief_id, run_id, idem, mandate_version, prompt_ref, policy, role, review_chain, review_target, review_axis, task, boundary, followup, parent_mandate',
  report: 'v, kind, brief_id, run_id, idem, mandate_version, prompt_ref, policy, status',
  steer: 'v, kind, brief_id, run_id, idem, mandate_version, prompt_ref, policy, grant',
}

function kindRepairHint(kind: MandateKind): string {
  return ' (a ' + kind + ' header carries exactly: ' + MANDATE_KIND_FIELDS[kind]
    + '; copy the ready-to-send block from dispatch_ledger {action:"self"})'
}

function kindViolation(header: MandateHeader): string | undefined {
  const carriedParent = header.parent_mandate !== undefined && header.parent_mandate !== null
  const carriedGrant = header.grant !== undefined && header.grant !== null
  const carriedReview = header.review_chain !== undefined
    || header.review_target !== undefined
    || header.review_axis !== undefined
  if (header.kind === 'dispatch') {
    if (header.task === undefined) return 'a dispatch header must carry task' + kindRepairHint('dispatch')
    if (header.boundary === undefined) return 'a dispatch header must carry boundary' + kindRepairHint('dispatch')
    if (header.followup === undefined) return 'a dispatch header must carry followup' + kindRepairHint('dispatch')
    if (header.parent_mandate === undefined) return 'a dispatch header must carry parent_mandate' + kindRepairHint('dispatch')
    if (carriedGrant) return 'a dispatch header must not carry grant' + kindRepairHint('dispatch')
    if (header.status !== undefined) return 'a dispatch header must not carry status' + kindRepairHint('dispatch')
    if (carriedReview && header.role !== 'reviewer') {
      return 'only a reviewer dispatch may carry review_chain, review_target, or review_axis' + kindRepairHint('dispatch')
    }
    return undefined
  }
  if (header.kind === 'report') {
    if (header.status === undefined) return 'a report header must carry status' + kindRepairHint('report')
    if (header.task !== undefined) return 'a report header must not carry task' + kindRepairHint('report')
    if (header.boundary !== undefined) return 'a report header must not carry boundary' + kindRepairHint('report')
    if (header.followup !== undefined) return 'a report header must not carry followup' + kindRepairHint('report')
    if (carriedParent) return 'a report header must not carry parent_mandate' + kindRepairHint('report')
    if (carriedGrant) return 'a report header must not carry grant' + kindRepairHint('report')
    if (header.role !== undefined) return 'a report header must not carry role' + kindRepairHint('report')
    if (carriedReview) return 'a report header must not carry review fields' + kindRepairHint('report')
    return undefined
  }
  if (header.grant === undefined) return 'a steer header must carry grant' + kindRepairHint('steer')
  if (header.status !== undefined) return 'a steer header must not carry status' + kindRepairHint('steer')
  if (carriedReview) return 'a steer header must not carry review fields' + kindRepairHint('steer')
  if (header.task !== undefined) return 'a steer header must not carry task' + kindRepairHint('steer')
  if (header.boundary !== undefined) return 'a steer header must not carry boundary' + kindRepairHint('steer')
  if (header.followup !== undefined) return 'a steer header must not carry followup' + kindRepairHint('steer')
  if (carriedParent) return 'a steer header must not carry parent_mandate' + kindRepairHint('steer')
  if (header.role !== undefined) return 'a steer header must not carry role' + kindRepairHint('steer')
  return undefined
}

export function parseMandateHeader(text: unknown): MandateParseResult {
  if (typeof text !== 'string') return { state: 'none' }
  const trimmed = text.trimStart()
  if (!trimmed.startsWith(MANDATE_FENCE_OPEN)) return { state: 'none' }
  const rest = trimmed.slice(MANDATE_FENCE_OPEN.length)
  if (!rest.startsWith('\n')) {
    return { state: 'invalid', reason: 'the mandate fence must be followed by a newline' }
  }
  const close = rest.indexOf('\n' + MANDATE_FENCE_CLOSE)
  if (close < 0) return { state: 'invalid', reason: 'the mandate block is not closed' }
  const json = rest.slice(1, close)
  if (Buffer.byteLength(json, 'utf8') > MANDATE_HEADER_MAX_BYTES) {
    return { state: 'invalid', reason: 'the mandate header exceeds the byte budget' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { state: 'invalid', reason: 'the mandate header is not valid JSON' }
  }
  const result = HEADER_SCHEMA.safeParse(parsed)
  if (!result.success) {
    return { state: 'invalid', reason: 'the mandate header does not match the v2 schema' }
  }
  const header = result.data
  const violation = kindViolation(header)
  if (violation !== undefined) return { state: 'invalid', reason: violation }
  const tail = rest.slice(close + 1 + MANDATE_FENCE_CLOSE.length)
  // 收尾围栏所在那一行以换行结束：正文从**下一行**开始，所以去掉恰好一个换行。
  const body = tail.startsWith('\n') ? tail.slice(1) : tail
  return { state: 'ok', header, body }
}

export function mandateBodyOf(text: unknown): string | undefined {
  const parsed = parseMandateHeader(text)
  return parsed.state === 'ok' ? parsed.body : undefined
}

export function mandateNamespaceKey(header: MandateHeader): string {
  return mandateNamespaceKeyOf(header.brief_id, header.run_id, header.idem)
}

export function mandateNamespaceKeyOf(brief_id: string, run_id: string, idem: string): string {
  return brief_id + '\u0000' + run_id + '\u0000' + idem
}

export function mandateBriefKey(header: MandateHeader): string {
  return header.brief_id
}

export function mandateRunRefOf(header: MandateHeader): MandateRunRef {
  return { brief_id: header.brief_id, run_id: header.run_id, idem: header.idem }
}
