// 只读工具，描述与参数表是编译期常量；self 尾部附协议，ledger 查折叠结果，均不追加会话事件。

import { isRecord } from '../../common/json-utils.ts'
import { swarmRegistry } from '../swarm/registry.ts'
import { defaultOrchestration } from '../../../shared/orchestration.ts'
import { SUBAGENT_ROLE_IDS } from '../../../shared/contracts.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import {
  MANDATE_HEADER_VERSION,
  MANDATE_PROTOCOL_ID,
  MANDATE_SUPPORTED_MANDATE_VERSION,
  mandateNamespaceKey,
  parseMandateHeader,
  type MandateHeader,
} from './header.ts'
import {
  parentSessionIdOfSession,
  sessionIdOf,
} from './binding.ts'
import {
  bindChildMandates,
  dispatchLedgerCapacity,
  type DispatchLedgerState,
  type LedgerRun,
} from './ledger.ts'
import {
  ownMandateOf,
  type DispatchLedgerCache,
  type DispatchLedgerSessionLike,
  type DispatchLedgerSessions,
} from './guard.ts'
import type { DispatchPolicyDescriptor } from './policy.ts'
import { DISPATCH_MANDATE_PROTOCOL } from './protocol.ts'
import {
  DISPATCH_GUIDES,
  DISPATCH_GUIDE_TOPICS,
  resolveDispatchGuideTopic,
  type DispatchGuideTopic,
} from './guides.ts'

export const DISPATCH_LEDGER_TOOL = 'dispatch_ledger'

export const DISPATCH_LEDGER_DESCRIPTION = 'Read the dispatch ledger of this session (mandate bookings, their '
  + 'state, and the child holding them), or read your own dispatch context and the v2 mandate '
  + 'protocol. Read-only: it never dispatches and never writes.'

const EMPTY_COUNTERS = {
  unmandated: 0,
  malformed: 0,
  duplicates: 0,
  briefBusy: 0,
  policyStale: 0,
  orphanReports: 0,
  notHeld: 0,
}

export const DISPATCH_LEDGER_MAX_LIMIT = 200

export const DISPATCH_LEDGER_DEFAULT_LIMIT = 50

export const DISPATCH_LEDGER_MAX_CANDIDATES = 512

export interface DispatchLedgerToolDeps {
  readonly cache: DispatchLedgerCache
  readonly sessions?: () => DispatchLedgerSessions | undefined
  readonly policyFor?: (session: DispatchLedgerSessionLike) => DispatchPolicyDescriptor | undefined
  readonly promptRef?: string
}

export interface DispatchLedgerToolArgs {
  readonly action?: string
  readonly scope?: string
  readonly topic?: string
  readonly brief_id?: string
  readonly run_id?: string
  readonly idem?: string
  readonly state?: string
  readonly limit?: number
}

export type DispatchLedgerMandateValue = {
  brief_id: string
  run_id: string
  idem: string
  mandate_version: number
  prompt_ref: string
  policy: { id: string; version: string; sha256: string }
  role?: 'executor' | 'uiux' | 'architect' | 'optimizer' | 'reviewer'
  task: string[]
  boundary: string[]
  followup: string[]
  parent_mandate?: { brief_id: string; run_id: string; idem: string }
}

export type DispatchLedgerRow = {
  brief_id: string
  run_id: string
  idem: string
  ns: string
  state: string
  release: string | null
  tool: string
  seq: number
  at: number
  settled: boolean
  attempts: number
  prompt_ref: string
  mandate_version: number
  role: string | null
  childId: string | null
  report: { status: string; seq: number; at: number } | null
  parent_run: string | null
}

function sessionOfAgent(agent: unknown): DispatchLedgerSessionLike | undefined {
  if (!isRecord(agent)) return undefined
  const session = agent['session']
  if (!isRecord(session)) return undefined
  return session as DispatchLedgerSessionLike
}

function mandateValueOf(header: MandateHeader | undefined): DispatchLedgerMandateValue | undefined {
  if (header === undefined) return undefined
  return {
    brief_id: header.brief_id,
    run_id: header.run_id,
    idem: header.idem,
    mandate_version: header.mandate_version,
    prompt_ref: header.prompt_ref,
    policy: { id: header.policy.id, version: header.policy.version, sha256: header.policy.sha256 },
    ...(header.role === undefined ? {} : { role: header.role }),
    task: [...(header.task ?? [])],
    boundary: [...(header.boundary ?? [])],
    followup: [...(header.followup ?? [])],
    ...(header.parent_mandate === undefined || header.parent_mandate === null
      ? {}
      : { parent_mandate: { ...header.parent_mandate } }),
  }
}

function candidatesOf(sessions: DispatchLedgerSessions | undefined): DispatchLedgerSessionLike[] {
  const list = sessions?.list
  if (typeof list !== 'function') return []
  let listed: unknown
  try {
    listed = list.call(sessions)
  } catch {
    return []
  }
  if (!Array.isArray(listed)) return []
  return listed.slice(0, DISPATCH_LEDGER_MAX_CANDIDATES) as DispatchLedgerSessionLike[]
}

function treeOf(
  session: DispatchLedgerSessionLike | undefined,
  sessions: DispatchLedgerSessions | undefined,
): DispatchLedgerSessionLike[] {
  if (session === undefined) return []
  const rootId = sessionIdOf(session)
  if (rootId === undefined) return [session]
  const all = [session, ...candidatesOf(sessions)]
  const childrenOf = new Map<string, DispatchLedgerSessionLike[]>()
  for (const candidate of all) {
    const parentId = parentSessionIdOfSession(candidate)
    if (parentId === undefined) continue
    const list = childrenOf.get(parentId) ?? []
    list.push(candidate)
    childrenOf.set(parentId, list)
  }
  const collected: DispatchLedgerSessionLike[] = [session]
  const queue = [rootId]
  const seen = new Set<string>([rootId])
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    for (const child of childrenOf.get(current) ?? []) {
      const childId = sessionIdOf(child)
      if (childId === undefined || seen.has(childId)) continue
      seen.add(childId)
      collected.push(child)
      queue.push(childId)
    }
  }
  return collected
}

function rowOf(run: LedgerRun, childId: string | undefined): DispatchLedgerRow {
  return {
    brief_id: run.brief_id,
    run_id: run.run_id,
    idem: run.idem,
    ns: run.ns,
    state: run.state,
    release: run.release ?? null,
    tool: run.tool,
    seq: run.seq,
    at: run.at,
    settled: run.attemptTotals.unknown === 0,
    attempts: run.attemptTotals.total,
    prompt_ref: run.prompt_ref,
    mandate_version: run.mandate_version,
    role: run.role ?? null,
    childId: childId ?? null,
    report: run.report === undefined ? null : { ...run.report },
    parent_run: run.parent_run ?? null,
  }
}

function matchesFilters(row: DispatchLedgerRow, args: DispatchLedgerToolArgs): boolean {
  if (args.brief_id !== undefined && row.brief_id !== args.brief_id) return false
  if (args.run_id !== undefined && row.run_id !== args.run_id) return false
  if (args.idem !== undefined && row.idem !== args.idem) return false
  if (args.state !== undefined && args.state !== '') {
    if (args.state === 'unsettled') {
      if (row.settled) return false
    } else if (row.state !== args.state) {
      return false
    }
  }
  return true
}

const SKELETON_ID_NOISE = 6

function skeletonId(prefix: string): string {
  const stamp = Date.now().toString(36)
  const noise = Math.random().toString(36).slice(2, 2 + SKELETON_ID_NOISE)
  return prefix + '-' + (stamp + noise).slice(-(SKELETON_ID_NOISE + 2))
}

export function prettyHeaderJson(header: Record<string, unknown>): string {
  const rows: string[] = []
  for (const [key, value] of Object.entries(header)) {
    const rendered = isRecord(value)
      ? '{\n' + Object.entries(value).map(([innerKey, innerValue]) => '    ' + JSON.stringify(innerKey) + ': ' + JSON.stringify(innerValue)).join(',\n') + '\n  }'
      : JSON.stringify(value)
    rows.push('  ' + JSON.stringify(key) + ': ' + rendered)
  }
  return '{\n' + rows.join(',\n') + '\n}'
}

function readyToSendBlock(lead: string, header: Record<string, unknown>): string | undefined {
  const block = '```' + MANDATE_PROTOCOL_ID + '\n' + prettyHeaderJson(header) + '\n' + '```'
  if (parseMandateHeader(block).state !== 'ok') return undefined
  return lead + '\n' + block
}

function policyBlockOf(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  return { id: value['id'], version: value['version'], sha256: value['sha256'] }
}

function reportSkeletonOf(mandate: Record<string, unknown> | undefined): string | undefined {
  if (mandate === undefined) return undefined
  const policy = policyBlockOf(mandate['policy'])
  if (policy === undefined) return undefined
  return readyToSendBlock(
    'report header - copy this block into send_message and change ONLY status'
    + ' (ready | hand_back | blocked | failed | dropped); every other field is yours already:',
    {
      v: 2,
      kind: 'report',
      brief_id: mandate['brief_id'],
      run_id: mandate['run_id'],
      idem: mandate['idem'],
      mandate_version: mandate['mandate_version'],
      prompt_ref: mandate['prompt_ref'],
      policy,
      status: 'ready',
    },
  )
}

// 在发起工具调用前生成完整的机器字段：执行守卫、收件方和日志回放看到的是同一份策略快照。
function dispatchBaseOf(policy: DispatchPolicyDescriptor | undefined, promptRef: string | undefined) {
  if (policy === undefined || !promptRef) return undefined
  return {
    v: MANDATE_HEADER_VERSION,
    kind: 'dispatch' as const,
    brief_id: skeletonId('b'),
    run_id: skeletonId('r'),
    idem: skeletonId('i'),
    mandate_version: MANDATE_SUPPORTED_MANDATE_VERSION,
    prompt_ref: promptRef,
    policy: { id: policy.id, version: policy.version, sha256: policy.sha256 },
    parent_mandate: null,
  }
}

function dispatchSkeletonOf(base: unknown): string | undefined {
  if (!isRecord(base)) return undefined
  return readyToSendBlock(
    'New brief: in code_run, spread (await tools.dispatch_ledger({action:"self"})).dispatch_base once per child.'
    + ' Add role, task, boundary and followup; start the body with the matching Role line. Manual template:',
    {
      ...base,
      role: 'executor',
      task: ['task://what-this-dispatch-delivers'],
      boundary: ['files or module this child may touch'],
      followup: ['ctx://context-it-may-ask-for-later'],
    },
  )
}

const POLICY_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    version: { type: 'string', required: true },
    sha256: { type: 'string', required: true },
  },
} as const

export function createDispatchLedgerTool(deps: DispatchLedgerToolDeps): ToolDefinition {
  return withToolEnvironment(defineTool({
    name: DISPATCH_LEDGER_TOOL,
    description: DISPATCH_LEDGER_DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['self', 'ledger', 'guide'],
        description: 'self: your own dispatch context and the v2 mandate protocol. '
          + 'ledger: the bookings recorded for this session or its delegation tree. '
          + 'guide: on-demand detailed workflow checklist (roles, collaboration, interview, review, wayfinding, retro, or plan).',
      },
      topic: {
        type: 'string',
        enum: [...DISPATCH_GUIDE_TOPICS],
        description: 'guide only: workflow guide topic (roles, collaboration, interview, review, wayfinding, retro, or plan).',
      },
      scope: {
        type: 'string',
        enum: ['session', 'tree'],
        description: 'ledger only: session = this session; tree = this session plus its descendant subagents.',
      },
      brief_id: { type: 'string', description: 'ledger only: keep only this work item.' },
      run_id: { type: 'string', description: 'ledger only: keep only this run.' },
      idem: { type: 'string', description: 'ledger only: keep only this idempotency key.' },
      state: {
        type: 'string',
        enum: ['booked', 'completed', 'blocked', 'released', 'denied', 'unsettled'],
        description: 'ledger only: keep only runs in this state.',
      },
      limit: { type: 'number', description: 'ledger only: max rows (1-200, default 50).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          parentSessionId: { type: 'string' },
          prompt_ref: { type: 'string' },
          scope: { type: 'string' },
          policy: POLICY_OUTPUT,
          dispatch_base: {
            type: 'object',
            additionalProperties: false,
            properties: {
              v: { type: 'number', required: true },
              kind: { type: 'string', required: true },
              brief_id: { type: 'string', required: true },
              run_id: { type: 'string', required: true },
              idem: { type: 'string', required: true },
              mandate_version: { type: 'number', required: true },
              prompt_ref: { type: 'string', required: true },
              policy: { ...POLICY_OUTPUT, required: true },
              parent_mandate: { type: 'null', required: true },
            },
          },
          mandate: {
            type: 'object',
            additionalProperties: false,
            properties: {
              brief_id: { type: 'string', required: true },
              run_id: { type: 'string', required: true },
              idem: { type: 'string', required: true },
              mandate_version: { type: 'number', required: true },
              prompt_ref: { type: 'string', required: true },
              policy: { ...POLICY_OUTPUT, required: true },
              role: { type: 'string', enum: [...SUBAGENT_ROLE_IDS] },
              task: { type: 'array' },
              boundary: { type: 'array' },
              followup: { type: 'array' },
              parent_mandate: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  brief_id: { type: 'string', required: true },
                  run_id: { type: 'string', required: true },
                  idem: { type: 'string', required: true },
                },
              },
            },
          },
          open: {
            type: 'object',
            additionalProperties: false,
            properties: {
              runs: { type: 'number', required: true },
              briefs: { type: 'number', required: true },
              runsFull: { type: 'boolean', required: true },
              briefsFull: { type: 'boolean', required: true },
            },
          },
          entries: { type: 'array' },
          truncated: { type: 'boolean' },
          counters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              unmandated: { type: 'number', required: true },
              malformed: { type: 'number', required: true },
              duplicates: { type: 'number', required: true },
              briefBusy: { type: 'number', required: true },
              policyStale: { type: 'number', required: true },
              orphanReports: { type: 'number', required: true },
              notHeld: { type: 'number', required: true },
            },
          },
          protocol: { type: 'string' },
          topic: { type: 'string' },
          guide: { type: 'string' },
        },
      },
      render(_args, value): ContentBlock[] {
        const record = value as Record<string, unknown>
        if (record['action'] === 'guide') {
          return [{ type: 'text', text: String(record['guide'] ?? '') }]
        }
        if (record['action'] === 'self') {
          const mandate = record['mandate'] as Record<string, unknown> | undefined
          const policy = record['policy'] as Record<string, unknown> | undefined
          const head = [
            'session ' + String(record['sessionId'])
            + (record['parentSessionId'] === undefined
              ? ''
              : ' (parent ' + String(record['parentSessionId']) + ')'),
            'policy ' + String(policy?.['id'] ?? 'none') + ' ' + JSON.stringify(policy?.['version'] ?? '')
            + ' sha256 ' + String(policy?.['sha256'] ?? ''),
            'prompt_ref (copy into a dispatch header): '
            + String(record['prompt_ref'] ?? 'not provided by this host'),
            mandate === undefined
              ? 'mandate: none held by this session'
              : 'mandate: brief ' + String(mandate['brief_id']) + ' run ' + String(mandate['run_id'])
              + ' idem ' + String(mandate['idem']) + ' prompt_ref ' + String(mandate['prompt_ref']),
            'open: ' + JSON.stringify(record['open'] ?? {}),
          ].join('\n')
          // 骨架在头部行之后、协议正文之前：先给"抄这段"，再给协议全文。
          const held = record['mandate']
          const skeleton = (held === undefined
            ? undefined
            : reportSkeletonOf(held as Record<string, unknown>))
            ?? dispatchSkeletonOf(record['dispatch_base'])
          // 协议正文在**尾部**：模型读到的最后一块就是协议。
          const text = skeleton === undefined
            ? head + '\n\n' + DISPATCH_MANDATE_PROTOCOL
            : head + '\n\n' + skeleton + '\n\n' + DISPATCH_MANDATE_PROTOCOL
          return [{ type: 'text', text }]
        }
        const entries = (record['entries'] ?? []) as DispatchLedgerRow[]
        const lines = entries.map(entry => [
          entry.brief_id + '/' + entry.run_id + '/' + entry.idem,
          entry.state,
          entry.settled ? 'settled' : 'unsettled',
          'attempts ' + entry.attempts,
          entry.childId === undefined ? '' : 'child ' + entry.childId,
        ].join('  '))
        const head = lines.length === 0
          ? 'no dispatch ledger entries'
          : lines.join('\n')
        return [{
          type: 'text',
          text: head + '\n\nRun dispatch_ledger {action:"self"} for the v2 mandate protocol.',
        }]
      },
    },
    async execute(args, exec) {
      const session = sessionOfAgent(exec.agent)
      const sessionId = session === undefined ? '' : (sessionIdOf(session) ?? '')
      if (args.action === 'guide') {
        const topic: DispatchGuideTopic = resolveDispatchGuideTopic(args.topic) ?? 'interview'
        const policy = topic === 'collaboration' ? swarmRegistry().orchestrationSource?.() ?? defaultOrchestration() : undefined
        return {
          action: 'guide',
          sessionId,
          topic,
          guide: policy ? [DISPATCH_GUIDES[topic],
            `Preferences: execution=${policy.execution}; competition=${policy.competition}; candidateLimit=${policy.candidateLimit}; swarm=${policy.strategy}; routing=${policy.routing}.`,
          ].join('\n') : DISPATCH_GUIDES[topic],
        }
      }
      const action = args.action === 'ledger' ? 'ledger' : 'self'
      if (action === 'self') {
        const state: DispatchLedgerState = session === undefined
          ? { ledger: 2, runs: {}, briefs: {}, children: {}, pending: {}, counters: EMPTY_COUNTERS }
          : deps.cache.fold(session)
        const policy = deps.policyFor?.(session ?? { id: '' })
        const dispatchBase = dispatchBaseOf(policy, deps.promptRef)
        const capacity = dispatchLedgerCapacity(state)
        const parentSessionId = session === undefined ? undefined : parentSessionIdOfSession(session)
        // 协议正文是**最后一个键**：value 与 render 的尾部都是协议。
        return {
          action: 'self',
          sessionId,
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          ...(policy === undefined
            ? {}
            : { policy: { id: policy.id, version: policy.version, sha256: policy.sha256 } }),
          ...(deps.promptRef === undefined ? {} : { prompt_ref: deps.promptRef }),
          ...(dispatchBase === undefined ? {} : { dispatch_base: dispatchBase }),
          ...(mandateValueOf(ownMandateOf(session)) === undefined
            ? {}
            : { mandate: mandateValueOf(ownMandateOf(session)) }),
          open: {
            runs: capacity.runs,
            briefs: capacity.briefs,
            runsFull: capacity.runsFull,
            briefsFull: capacity.briefsFull,
          },
          protocol: DISPATCH_MANDATE_PROTOCOL,
        }
      }
      const scope = args.scope === 'tree' ? 'tree' : 'session'
      const sessions = deps.sessions?.()
      const targets = scope === 'tree' ? treeOf(session, sessions) : (session === undefined ? [] : [session])
      const rows: DispatchLedgerRow[] = []
      const counters = session === undefined ? EMPTY_COUNTERS : deps.cache.fold(session).counters
      for (const target of targets) {
        const state = deps.cache.fold(target)
        const bound = bindChildMandates(
          state,
          target,
          childId => sessions?.get(childId),
          candidatesOf(sessions),
        )
        const childByRun = new Map<string, string>()
        for (const [childId, binding] of Object.entries(bound.children)) childByRun.set(binding.ns, childId)
        for (const run of Object.values(bound.runs)) {
          const row = rowOf(run, childByRun.get(run.ns))
          if (matchesFilters(row, args)) rows.push(row)
        }
      }
      rows.sort((left, right) => right.seq - left.seq)
      const requested = typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(DISPATCH_LEDGER_MAX_LIMIT, Math.trunc(args.limit)))
        : DISPATCH_LEDGER_DEFAULT_LIMIT
      const truncated = rows.length > requested
      const limited = truncated ? rows.slice(0, requested) : rows
      return {
        action: 'ledger',
        sessionId,
        scope,
        entries: limited,
        truncated,
        counters,
      }
    },
  }), 'independent')
}
