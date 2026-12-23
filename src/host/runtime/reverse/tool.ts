import { isRecord } from '../../common/json-utils.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { findReverseRunByMember, openReverseStore, type ReverseEvidenceInput, type ReverseStore } from './store.ts'
import {
  REVERSE_GUIDES,
  REVERSE_GUIDE_TOPICS,
  actionableReverseErrorHint,
  resolveReverseGuideTopic,
  type ReverseGuideTopic,
} from './guides.ts'
import { ReverseError, type ReversePlane, type ReverseScope, type ReverseStopReason } from './types.ts'
import { detectReverseTooling } from './tooling.ts'
import type { ReverseToolingReport } from './tool-contract.ts'

export const REVERSE_BOARD_TOOL = 'reverse_board'
export const REVERSE_BOARD_DESCRIPTION = 'Operate a scoped reverse graph: init, frontier (hides live claims), claim/next/renew/release/expire, record, generic evidence, read-only tooling detection, explicit route Cells, leases, handoff request/complete/cancel, watchdog, stop/finish, report and audit. Mounted only by the reverse preset.'

interface SessionLike {
  readonly id?: unknown
  readonly header?: {
    readonly parentSession?: unknown
    readonly delegationDepth?: unknown
    readonly rootSession?: unknown
    readonly rootSessionId?: unknown
  }
}

interface SessionsLike { get(id: string): SessionLike | undefined }

export interface ReverseToolDeps {
  readonly sessions?: () => SessionsLike | undefined
  readonly storeFor?: (runId: string) => Promise<ReverseStore>
  /** Optional member lookup override (e.g. custom baseDir in tests) when a parent session is unloaded. */
  readonly findRunByMember?: (actor: string) => Promise<{ readonly runId: string; readonly plane: ReversePlane } | undefined>
  /** Called after a Steward creates a run so the host can start its heartbeat. */
  readonly onInitialized?: (runId: string, agent: unknown) => void
  readonly detectTooling?: () => Promise<ReverseToolingReport>
  readonly onScope?: (runId: string, scope: ReverseScope) => void
}

const MAX_LINEAGE_ENTRIES = 512
const lineageCache = new Map<string, { readonly runId: string; readonly depth: number }>()

function rememberLineage(actor: string, runId: string, depth: number): void {
  if (actor.length === 0 || runId.length === 0) return
  lineageCache.delete(actor)
  lineageCache.set(actor, { runId, depth })
  while (lineageCache.size > MAX_LINEAGE_ENTRIES) {
    const oldest = lineageCache.keys().next()
    if (oldest.done === true) break
    lineageCache.delete(oldest.value)
  }
}

export function clearReverseLineageCache(): void {
  lineageCache.clear()
}

function depthOfPlane(plane: ReversePlane): number {
  if (plane === 'steward') return 0
  if (plane === 'cell') return 1
  if (plane === 'worker') return 2
  return 3
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

function reply(data: Record<string, unknown>): { ok: true; data: Record<string, JsonValue> } {
  return { ok: true, data: asJson(data) as Record<string, JsonValue> }
}

function sessionOf(agent: unknown): SessionLike | undefined {
  if (!isRecord(agent)) return undefined
  return isRecord(agent.session) ? agent.session as SessionLike : undefined
}

export function sessionDepth(session: SessionLike, sessions?: SessionsLike): number {
  const declared = session.header?.delegationDepth
  if (typeof declared === 'number' && Number.isFinite(declared) && declared >= 0) return Math.trunc(declared)
  let depth = 0
  let current: SessionLike | undefined = session
  const seen = new Set<string>()
  while (current !== undefined && depth < 16) {
    const parent = asString(current.header?.parentSession)
    if (parent === undefined || seen.has(parent)) break
    seen.add(parent)
    depth += 1
    const next = sessions?.get(parent)
    if (next === undefined) {
      const cached = lineageCache.get(parent)
      if (cached !== undefined) return depth + cached.depth
      break
    }
    current = next
  }
  return depth
}

export function rootSessionId(session: SessionLike, sessions?: SessionsLike): string {
  const explicit = asString(session.header?.rootSession) ?? asString(session.header?.rootSessionId)
  if (explicit !== undefined) return explicit
  let current = session
  const seen = new Set<string>()
  while (true) {
    const parent = asString(current.header?.parentSession)
    if (parent === undefined || seen.has(parent)) break
    seen.add(parent)
    const next = sessions?.get(parent)
    if (next === undefined) return lineageCache.get(parent)?.runId ?? parent
    current = next
  }
  return asString(current.id) ?? asString(session.id) ?? ''
}

async function resolveSessionIdentity(
  session: SessionLike,
  sessions: SessionsLike | undefined,
  findByMember: (actor: string) => Promise<{ readonly runId: string; readonly plane: ReversePlane } | undefined>,
): Promise<{ readonly runId: string; readonly depth: number }> {
  const declaredRaw = session.header?.delegationDepth
  const declared = typeof declaredRaw === 'number' && Number.isFinite(declaredRaw) && declaredRaw >= 0
    ? Math.trunc(declaredRaw)
    : undefined
  const explicitRoot = asString(session.header?.rootSession) ?? asString(session.header?.rootSessionId)
  let hops = 0
  let current = session
  const seen = new Set<string>()
  while (hops < 16) {
    const parent = asString(current.header?.parentSession)
    if (parent === undefined || seen.has(parent)) {
      const id = explicitRoot ?? asString(current.id) ?? asString(session.id) ?? ''
      return { runId: id, depth: declared ?? hops }
    }
    seen.add(parent)
    hops += 1
    const next = sessions?.get(parent)
    if (next === undefined) {
      const cached = lineageCache.get(parent)
      if (cached !== undefined) {
        return { runId: explicitRoot ?? cached.runId, depth: declared ?? (hops + cached.depth) }
      }
      const recovered = await findByMember(parent)
      if (recovered !== undefined) {
        const parentDepth = depthOfPlane(recovered.plane)
        rememberLineage(parent, recovered.runId, parentDepth)
        return { runId: explicitRoot ?? recovered.runId, depth: declared ?? (hops + parentDepth) }
      }
      if (explicitRoot !== undefined) return { runId: explicitRoot, depth: declared ?? hops }
      // Never silently split a nested Worker/Subworker into a brand-new run keyed by its parent Cell.
      if ((declared !== undefined && declared >= 2) || hops >= 2) {
        throw new ReverseError('NO_SESSION', 'cannot resolve root reverse session for nested child; parent lineage is unavailable')
      }
      return { runId: parent, depth: declared ?? hops }
    }
    current = next
  }
  return { runId: explicitRoot ?? asString(current.id) ?? asString(session.id) ?? '', depth: declared ?? hops }
}

export function planeOfDepth(depth: number): ReversePlane {
  if (depth <= 0) return 'steward'
  if (depth === 1) return 'cell'
  if (depth === 2) return 'worker'
  return 'subworker'
}

function requirePlane(plane: ReversePlane, allowed: readonly ReversePlane[]): void {
  if (!allowed.includes(plane)) throw new ReverseError('PLANE_DENIED', `the ${plane} plane cannot run this action`)
}

function arrayOfRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

const workerPlanes: readonly ReversePlane[] = ['cell', 'worker', 'subworker']
const stopReasons: readonly ReverseStopReason[] = ['deadline', 'budget', 'watchdog', 'operator']

export function createReverseTool(deps: ReverseToolDeps = {}): ToolDefinition {
  const storeFor = deps.storeFor ?? ((runId: string) => openReverseStore(runId))
  const findByMember = deps.findRunByMember ?? ((actor: string) => findReverseRunByMember(actor))
  return withToolEnvironment(defineTool({
    name: REVERSE_BOARD_TOOL,
    description: REVERSE_BOARD_DESCRIPTION,
    parameters: {
      action: {
        type: 'string', required: true,
        enum: ['init', 'frontier', 'claim', 'record', 'evidence', 'cell', 'member', 'lease', 'handoff', 'watchdog', 'finish', 'stop', 'report', 'audit', 'guide', 'tooling'],
        description: 'Graph operation. tooling detect performs bounded read-only engine discovery; guide returns on-demand protocol checklists.',
      },
      topic: {
        type: 'string',
        enum: [...REVERSE_GUIDE_TOPICS],
        description: 'guide: checklist topic (planes, graph, routes, acceptance, handoff, tooling, or evidence).',
      },
      goal: { type: 'string', description: 'init: goal.' },
      acceptance: { type: 'string', description: 'init: acceptance summary; Jeopardy gets a flag/reproduction default.' },
      criteria: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'init: structured acceptance criteria with id/text/required and optional proof independent/cross-engine/behavioral; omission derives one required criterion.' },
      engagement: { type: 'string', enum: ['reverse', 'jeopardy'], description: 'init: engagement template.' },
      flagFormat: { type: 'string', description: 'init: Jeopardy flag format.' },
      authorization: { type: 'string', description: 'init: required authorization reference.' },
      roots: { type: 'array', items: { type: 'string' }, description: 'init: allowed artifact roots; paths outside are rejected.' },
      resources: { type: 'array', items: { type: 'string' }, description: 'init: allowed resource keys or prefix* patterns; empty denies all leases.' },
      deny: { type: 'array', items: { type: 'string' }, description: 'init: denied path roots.' },
      permissions: { type: 'array', items: { type: 'string', enum: ['target-execute', 'debugger-write', 'analysis-database-write', 'target-patch', 'network-egress'] }, description: 'init: explicitly granted sensitive capabilities; empty by default.' },
      artifacts: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'init: artifact descriptors; attrs.path (or top-level path alias) is indexed and scope checked, with key/id optional when a path is present.' },
      budget: { type: 'object', additionalProperties: true, description: 'init: deadline/maxActions/maxAgents/diversityReserve (0..0.5).' },
      cell: { type: 'string', description: 'Cell id. Pass it on the first frontier call to choose the Cell; omission defaults to root, and an unclaimed Cell member may correct that implicit binding before its first claim.' },
      targetCell: { type: 'string', description: 'cell merge: open destination Cell.' },
      targetActor: { type: 'string', description: 'member release: actor session id to release; omit to release yourself.' },
      brief: { type: 'string', description: 'cell: Markdown brief persisted under briefs/<cell>.md.' },
      route: { type: 'object', additionalProperties: true, description: 'cell open: surface/method/toolFamily/expectedArtifact/stopWhen/timeboxSeconds/maxAttempts plus optional permissions/resources contract.' },
      posture: { type: 'string', description: 'frontier/claim next: posture filter.' },
      island: { type: 'string', description: 'frontier/claim next: route surface filter.' },
      limit: { type: 'number', description: 'frontier/audit: result cap.' },
      actionId: { type: 'string', description: 'claim/handoff: action id; omit for claim operation next.' },
      handoffId: { type: 'string', description: 'handoff cancel: pending handoff id from watchdog.' },
      ttlSeconds: { type: 'number', description: 'claim/lease: TTL seconds, 10..86400; route timebox and run deadline still cap it.' },
      operation: { type: 'string', enum: ['acquire', 'next', 'renew', 'release', 'expire', 'open', 'close', 'merge', 'request', 'complete', 'cancel', 'propose', 'settle', 'detect'], description: 'claim/lease/cell/handoff/finish operation or tooling detect.' },
      claimToken: { type: 'string', description: 'record/evidence/claim renew/release/handoff complete token. Claim renew/release can identify the action from this token alone.' },
      token: { type: 'string', description: 'lease renew/release token; claimToken is preferred for claims.' },
      node: { type: 'object', additionalProperties: true, description: 'record: node; Finding needs attrs.criteriaIds and Jeopardy flag Findings need attrs.submission; producer, criteria and submission freeze after evidence.' },
      edge: { type: 'object', additionalProperties: true, description: 'record: edge; both endpoints must exist in the claiming Cell and an existing edge id is immutable.' },
      findingId: { type: 'string', description: 'evidence: legacy Finding target alias.' },
      targetId: { type: 'string', description: 'evidence: node or edge id; preferred over findingId.' },
      evidence: { type: 'object', additionalProperties: true, description: 'evidence: nested object with tool, command and inputHash plus outputHash, content or rawOutputPath; limitations is a string array; location requires artifactSha256 (file digest), space and value. Optional provider/operation/mode/effect/coverage/mutation. Independent Finding evidence requires its verify claim.' },
      resource: { type: 'string', description: 'lease: resource key, checked against scope.resources.' },
      findingIds: { type: 'array', items: { type: 'string' }, description: 'finish propose: verified Finding ids covering every required criterion; Jeopardy also needs a matching attrs.submission.' },
      note: { type: 'string', description: 'finish/stop/handoff note.' },
      reason: { type: 'string', enum: ['deadline', 'budget', 'watchdog', 'operator'], description: 'stop: terminal reason.' },
      factsWritten: { type: 'array', items: { type: 'string' }, description: 'handoff complete: fact/finding ids written.' },
      leases: { type: 'array', items: { type: 'string' }, description: 'handoff complete: resource leases still held.' },
      nextStep: { type: 'string', description: 'handoff complete: next safe action.' },
      safeToStop: { type: 'boolean', description: 'handoff complete: whether the actor can stop safely.' },
      format: { type: 'string', enum: ['markdown', 'json'], description: 'report: output format.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, data: { type: 'object', additionalProperties: true } },
      },
      render(_args, value): ContentBlock[] { return [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    },
    async execute(args, exec) {
      const session = sessionOf(exec.agent)
      if (session === undefined) throw new ReverseError('NO_SESSION', 'tool call has no session')
      const actor = asString(session.id)
      if (actor === undefined) throw new ReverseError('NO_SESSION', 'calling session has no id')
      const sessions = deps.sessions?.()
      const identity = await resolveSessionIdentity(session, sessions, findByMember)
      const plane = planeOfDepth(identity.depth)
      const runId = identity.runId
      if (runId.length === 0) throw new ReverseError('NO_SESSION', 'cannot find root session')
      rememberLineage(actor, runId, identity.depth)
      const action = String(args.action ?? '')
      if (action === 'guide') {
        const topic: ReverseGuideTopic = resolveReverseGuideTopic(args.topic) ?? 'planes'
        return reply({ runId, plane, topic, guide: REVERSE_GUIDES[topic] })
      }
      if (action === 'tooling') {
        const operation = String(args.operation ?? 'detect')
        if (operation !== 'detect') {
          const error = new ReverseError('INVALID_INPUT', 'tooling supports only operation=detect')
          const hint = actionableReverseErrorHint(error.code, plane, action)
          if (hint !== undefined) error.message = `${error.message}. ${hint}`
          throw error
        }
        const tooling = await (deps.detectTooling ?? detectReverseTooling)()
        return reply({ runId, plane, tooling })
      }
      const store = await storeFor(runId)
      const parentActor = asString(session.header?.parentSession)
      const requestedCell = typeof args.cell === 'string' ? args.cell : undefined
      const bind = () => store.bindMember(actor, plane, parentActor, requestedCell)
      try {
        if (action === 'init') {
          requirePlane(plane, ['steward'])
          const goal = String(args.goal ?? '').trim()
          if (!goal) throw new ReverseError('INVALID_INPUT', 'init needs a goal')
          const state = await store.init({
            goal, acceptance: typeof args.acceptance === 'string' ? args.acceptance : '',
            engagement: args.engagement === 'jeopardy' ? 'jeopardy' : 'reverse',
            flagFormat: typeof args.flagFormat === 'string' ? args.flagFormat : undefined,
            authorization: typeof args.authorization === 'string' ? args.authorization : '',
            roots: stringArray(args.roots), resources: stringArray(args.resources), deny: stringArray(args.deny),
            permissions: (Array.isArray(args.permissions) ? args.permissions : []) as never,
            artifacts: arrayOfRecords(args.artifacts) as never,
            budget: isRecord(args.budget) ? args.budget as never : undefined,
            criteria: arrayOfRecords(args.criteria) as never,
          }, actor)
          if (state.scope !== undefined) deps.onScope?.(runId, state.scope)
          deps.onInitialized?.(runId, exec.agent)
          return reply({ runId, seq: state.seq, frontier: store.frontier({ limit: 20 }) })
        }

        if (action === 'frontier') {
          let member: Awaited<ReturnType<typeof bind>> | undefined
          if (plane !== 'steward') {
            requirePlane(plane, workerPlanes)
            member = await bind()
          }
          const view = store.frontierView({
            cell: member?.cell ?? requestedCell, posture: typeof args.posture === 'string' ? args.posture : undefined,
            island: typeof args.island === 'string' ? args.island : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          })
          const now = Date.now()
          const activeClaims = view.activeClaims.map(claim => ({
            actionId: claim.actionId, actor: claim.actor, expiresAt: new Date(claim.expiresAt).toISOString(),
            heldByYou: claim.actor === actor,
          }))
          const status = view.actions.length > 0 ? 'ready' : activeClaims.length > 0 ? 'blocked' : 'empty'
          const hint = status === 'ready'
            ? undefined
            : activeClaims.some(claim => claim.heldByYou)
              ? 'You already hold a live claim in this Cell; finish, renew, or release it before asking for more work.'
              : status === 'blocked'
                ? 'No unclaimed action is available. Do not poll, wait for the TTL, or retry a held claim; stop or hand off until the holder releases it or new actions are recorded.'
                : 'No action is available yet. Do not poll; report to the Cell/Steward and stop.'
          return reply({ runId, cell: member?.cell ?? requestedCell ?? 'all', status, actions: view.actions, available: view.available, activeClaims, criteria: view.criteria, ...(hint === undefined ? {} : { hint }) })
        }

        if (action === 'claim') {
          const actionId = typeof args.actionId === 'string' ? args.actionId : undefined
          const operation = args.operation === 'renew' || args.operation === 'release' || args.operation === 'next' || args.operation === 'expire' ? args.operation : 'acquire'
          if (operation === 'expire') {
            requirePlane(plane, ['steward'])
            return reply({ runId, claims: await store.expireClaims(actor) })
          }
          requirePlane(plane, workerPlanes)
          await bind()
          const token = typeof args.claimToken === 'string' ? args.claimToken : typeof args.token === 'string' ? args.token : undefined
          const tokenCanResolveAction = (operation === 'renew' || operation === 'release') && token !== undefined && token.length > 0
          if (operation !== 'next' && !actionId && !tokenCanResolveAction) throw new ReverseError('INVALID_INPUT', 'claim needs actionId unless operation is next, or claimToken for renew/release')
          const ttlSeconds = typeof args.ttlSeconds === 'number' ? args.ttlSeconds : 900
          const claim = operation === 'next'
            ? await store.claimNext(actor, ttlSeconds, {
              posture: typeof args.posture === 'string' ? args.posture : undefined,
              island: typeof args.island === 'string' ? args.island : undefined,
            })
            : await store.claim(actionId, actor, ttlSeconds, operation, token)
          const hint = claim.actionType === 'plan'
            ? 'This plan claim is intake only; record a Step/Question, release it, then claim the next trace/ingest/reproduce/verify action.'
            : undefined
          return reply({ runId, claim, ...(hint === undefined ? {} : { hint }) })
        }

        if (action === 'record') {
          requirePlane(plane, workerPlanes)
          await bind()
          const token = String(args.claimToken ?? '')
          const node = isRecord(args.node) ? args.node : undefined
          const edge = isRecord(args.edge) ? args.edge : undefined
          if (!token || (!node && !edge)) throw new ReverseError('INVALID_INPUT', 'record needs claimToken and node/edge')
          const state = await store.record(token, actor, { node: node as never, edge: edge as never })
          return reply({ runId, seq: state.seq })
        }

        if (action === 'evidence') {
          requirePlane(plane, workerPlanes)
          await bind()
          const token = String(args.claimToken ?? '')
          const targetId = typeof args.targetId === 'string' ? args.targetId : typeof args.findingId === 'string' ? args.findingId : undefined
          if (!token || !isRecord(args.evidence) || targetId === undefined) throw new ReverseError('INVALID_INPUT', 'evidence needs claimToken, targetId and evidence')
          const evidence = args.evidence
          const item = await store.evidence(token, actor, {
            targetId, tool: String(evidence.tool ?? ''), command: String(evidence.command ?? ''),
            toolVersion: String(evidence.toolVersion ?? ''), inputHash: String(evidence.inputHash ?? ''),
            outputHash: typeof evidence.outputHash === 'string' ? evidence.outputHash : undefined,
            offset: typeof evidence.offset === 'string' ? evidence.offset : undefined,
            artifactPath: typeof evidence.artifactPath === 'string' ? evidence.artifactPath : undefined,
            rawOutputPath: typeof evidence.rawOutputPath === 'string' ? evidence.rawOutputPath : undefined,
            content: typeof evidence.content === 'string' ? evidence.content : undefined,
            reproduction: stringArray(evidence.reproduction),
            provider: evidence.provider as string | undefined, operation: evidence.operation as string | undefined,
            mode: evidence.mode as never, effect: evidence.effect as never, location: evidence.location as never,
            coverage: evidence.coverage as string | undefined, limitations: evidence.limitations as ReverseEvidenceInput['limitations'],
            mutation: evidence.mutation as string | undefined,
          })
          return reply({ runId, evidence: item })
        }

        if (action === 'cell') {
          const operation = String(args.operation ?? '')
          requirePlane(plane, operation === 'close' ? ['steward', 'cell'] : ['steward'])
          if (plane === 'cell') await bind()
          if (!['open', 'close', 'merge'].includes(operation) || !requestedCell) throw new ReverseError('INVALID_INPUT', 'cell needs cell and open/close/merge')
          const state = await store.cell(operation as 'open' | 'close' | 'merge', requestedCell, actor,
            typeof args.targetCell === 'string' ? args.targetCell : undefined, typeof args.brief === 'string' ? args.brief : undefined, args.route)
          return reply({ runId, seq: state.seq })
        }

        if (action === 'member') {
          const operation = String(args.operation ?? 'release')
          if (operation !== 'release') throw new ReverseError('INVALID_INPUT', 'member supports only operation=release')
          const member = await store.releaseMember(actor, typeof args.targetActor === 'string' ? args.targetActor : undefined)
          return reply({ runId, member })
        }

        if (action === 'lease') {
          requirePlane(plane, workerPlanes)
          const operation = String(args.operation ?? '')
          if (operation !== 'release') await bind()
          const resource = String(args.resource ?? '')
          if (!['acquire', 'renew', 'release'].includes(operation) || !resource) throw new ReverseError('INVALID_INPUT', 'lease needs resource and acquire/renew/release')
          const lease = await store.lease(operation as 'acquire' | 'renew' | 'release', resource, actor,
            typeof args.ttlSeconds === 'number' ? args.ttlSeconds : 600, typeof args.token === 'string' ? args.token : undefined)
          return reply({ runId, lease })
        }

        if (action === 'handoff') {
          const operation = String(args.operation ?? '')
          if (operation === 'request') {
            requirePlane(plane, ['steward'])
            const handoff = await store.requestHandoff(String(args.actionId ?? ''), actor, typeof args.note === 'string' ? args.note : '')
            return reply({ runId, handoff })
          }
          if (operation === 'cancel') {
            requirePlane(plane, ['steward'])
            const handoff = await store.cancelHandoff(String(args.handoffId ?? ''), actor, typeof args.note === 'string' ? args.note : '')
            return reply({ runId, handoff })
          }
          requirePlane(plane, workerPlanes)
          await bind()
          if (operation !== 'complete') throw new ReverseError('INVALID_INPUT', 'handoff needs request/complete')
          const handoff = await store.completeHandoff(String(args.claimToken ?? ''), actor, {
            note: typeof args.note === 'string' ? args.note : undefined, factsWritten: stringArray(args.factsWritten),
            leases: stringArray(args.leases), nextStep: typeof args.nextStep === 'string' ? args.nextStep : '',
            safeToStop: args.safeToStop === true,
          })
          return reply({ runId, handoff })
        }

        if (action === 'watchdog') {
          requirePlane(plane, ['steward'])
          return reply({ runId, ...(await store.watchdog(actor)) })
        }

        if (action === 'finish') {
          const operation = String(args.operation ?? '')
          if (operation === 'settle') {
            requirePlane(plane, ['steward'])
            return reply({ runId, finish: await store.finish('settle', actor) })
          }
          requirePlane(plane, workerPlanes)
          await bind()
          if (operation !== 'propose') throw new ReverseError('INVALID_INPUT', 'finish needs propose/settle')
          return reply({ runId, finish: await store.finish('propose', actor, stringArray(args.findingIds), typeof args.note === 'string' ? args.note : '') })
        }

        if (action === 'stop') {
          requirePlane(plane, ['steward'])
          const reason = String(args.reason ?? '') as ReverseStopReason
          if (!stopReasons.includes(reason)) throw new ReverseError('INVALID_INPUT', 'stop needs reason=deadline|budget|watchdog|operator')
          return reply({ runId, stop: await store.stop(reason, actor, typeof args.note === 'string' ? args.note : '') })
        }

        if (action === 'report') {
          requirePlane(plane, ['steward'])
          const format = args.format === 'json' ? 'json' : 'markdown'
          return format === 'json'
            ? reply({ runId, format, report: store.report('json') })
            : reply({ runId, format, report: store.report('markdown') })
        }

        if (action === 'audit') {
          requirePlane(plane, ['steward'])
          return reply({ runId, events: store.audit(typeof args.limit === 'number' ? args.limit : 50) })
        }
        throw new ReverseError('INVALID_INPUT', `unknown action ${action}`)
      } catch (error) {
        if (error instanceof ReverseError) {
          await store.denied(actor, action, error.code, error.message).catch(() => undefined)
          const hint = actionableReverseErrorHint(error.code, plane, action)
          if (hint !== undefined && !error.message.includes('Next:')) {
            error.message = `${error.message}. ${hint}`
          }
        }
        throw error
      }
    },
  }), 'independent')
}
