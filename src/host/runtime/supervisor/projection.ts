import { z } from 'zod'
import {
  commandOf,
  emptySupervisorState,
  fingerprintOf,
  stringArray,
  stringOf,
  SUPERVISOR_PROJECTION_KEY,
  SUPERVISOR_STATE_VERSION,
  type SupervisorBudget,
  type SupervisorCommand,
  type SupervisorState,
} from './types.ts'

const contractSchema = z.object({
  goal: z.string(), deliverable: z.string(), acceptance: z.string(),
  constraints: z.array(z.string()),
  budget: z.object({
    maxActions: z.number().int().positive().optional(),
    maxConsecutiveStalls: z.number().int().positive().optional(),
    maxParallel: z.number().int().positive().optional(),
  }),
})

const actionSchema = z.object({
  fingerprint: z.string(), action: z.string(), basis: z.string(),
  expectedArtifact: z.string(), toolRequirements: z.array(z.string()),
  stopWhen: z.string(), alternative: z.string(),
  status: z.enum(['open', 'reported', 'dead-end']),
  artifactCountAtCreation: z.number(), externalChangesAtCreation: z.number(), seq: z.number(),
})

const artifactSchema = z.object({ path: z.string(), hash: z.string().optional(), note: z.string().optional(), seq: z.number() })
const acceptanceSchema = z.object({
  kind: z.enum(['command', 'artifact', 'manual']),
  status: z.enum(['pending', 'pass', 'fail']),
  evidence: z.string(),
})

export const supervisorStateSchema = z.object({
  contract: contractSchema.optional(),
  actions: z.record(z.string(), actionSchema),
  actionCount: z.number().int().nonnegative(),
  open: z.array(z.string()),
  artifacts: z.array(artifactSchema),
  deadEnds: z.array(z.string()),
  externalChanges: z.number(),
  externalEvidence: z.array(z.string()),
  stalls: z.number(),
  waiting: z.string().optional(),
  acceptance: acceptanceSchema.optional(),
  manualConfirmationCode: z.string().optional(),
  complete: z.boolean(),
  pendingCalls: z.record(z.string(), z.string()).optional(),
})

export interface SupervisorProjectionEventLike {
  readonly type?: unknown
  readonly seq?: unknown
  readonly data?: unknown
}

export interface SupervisorProjectionHeaderLike { readonly id?: unknown }

export interface SupervisorProjectionDefinition {
  readonly key: 'supervisor'
  readonly stateVersion: number
  readonly stateSchema: z.ZodType<SupervisorState>
  init(header: SupervisorProjectionHeaderLike, inheritedEventCount: unknown): SupervisorState
  apply(state: SupervisorState, event: SupervisorProjectionEventLike): SupervisorState
}

export function commandError(state: SupervisorState, command: SupervisorCommand): string | undefined {
  if (command.action === 'status' || command.action === 'guide') return undefined
  if (command.action === 'contract') {
    if (state.contract !== undefined) return 'the work contract is already frozen for this session'
    for (const key of ['goal', 'deliverable', 'acceptance']) {
      if (stringOf(command[key]) === undefined) return `contract needs ${key}`
    }
    if (contractBudget(command.budget) === undefined) return 'contract budgets must be positive integers'
    return undefined
  }
  if (state.contract === undefined) return 'set the work contract before any other action'
  if (command.action === 'action') {
    if (state.complete) return 'the work is already complete'
    if (state.waiting !== undefined) return 'the Supervisor is waiting; call resume before starting another Action'
    for (const key of ['actionText', 'basis', 'expectedArtifact', 'stopWhen']) {
      if (stringOf(command[key]) === undefined) return `action needs ${key}`
    }
    const budget = state.contract.budget
    if (state.open.length >= (budget.maxParallel ?? 1)) return 'the parallel Action budget is exhausted'
    if (budget.maxActions !== undefined && state.actionCount >= budget.maxActions) return 'the Action budget is exhausted'
    const fingerprint = fingerprintOf({
      action: String(command.actionText), basis: String(command.basis),
      expectedArtifact: String(command.expectedArtifact), toolRequirements: stringArray(command.toolRequirements),
      stopWhen: String(command.stopWhen), alternative: String(command.alternative ?? ''),
    })
    if (state.open.includes(fingerprint)) return 'the same Action is already open'
    const previous = state.actions[fingerprint]
    const hasNewArtifact = previous === undefined || state.artifacts.length > previous.artifactCountAtCreation
    const hasExternalChange = previous === undefined || state.externalChanges > previous.externalChangesAtCreation
    if (previous !== undefined && !hasNewArtifact && !hasExternalChange) return 'the same Action was already attempted without a new Artifact or external state change'
    const threshold = budget.maxConsecutiveStalls ?? 3
    if (state.stalls >= threshold && stringOf(command.alternative) === undefined) return 'the route is stalled; provide an Alternative before continuing'
    return undefined
  }
  if (command.action === 'report') {
    const fingerprint = reportFingerprintOf(state, command)
    if (fingerprint === undefined) return 'report needs the Action fingerprint'
    if (!state.open.includes(fingerprint)) return 'report does not name an open Action'
    const action = state.actions[fingerprint]
    if (action === undefined || action.status !== 'open') return 'the reported Action is not open'
    if (artifactInputs(command.artifacts) === undefined) return 'report artifacts need a non-empty path'
    const evidence = stringOf(command.externalEvidence)
    if (command.externalChange === true && evidence === undefined) return 'an external state change needs externalEvidence'
    if (command.externalChange === true && state.externalEvidence.includes(evidence as string)) return 'that external state change was already reported'
    if (command.verdict !== undefined) {
      if (command.verdict !== 'pass' && command.verdict !== 'fail' && command.verdict !== 'undecidable') {
        return 'report verdict must be pass, fail, or undecidable'
      }
      if (stringOf(command.summary) === undefined) return 'verification report needs summary'
      if (!hasReportedProgress(state)) return 'verification report requires prior reported progress'
    }
    return undefined
  }
  if (command.action === 'waiting') {
    if (state.complete) return 'the work is already complete'
    if (state.open.length > 0) return 'report every open Action before waiting'
    if (stringOf(command.reason) === undefined) return 'waiting needs a reason'
    return undefined
  }
  if (command.action === 'resume') return state.waiting === undefined ? 'the Supervisor is not waiting' : undefined
  if (command.action === 'accept') {
    const kind = command.kind
    if (kind !== 'command' && kind !== 'artifact' && kind !== 'manual') return 'accept needs kind command, artifact or manual'
    if (state.complete) return 'the work is already complete'
    if (state.open.length > 0) return 'report every open Action before acceptance'
    if (!hasReportedProgress(state)) return 'acceptance requires reported progress from at least one Action'
    if (kind === 'command' && stringOf(command.command) === undefined) return 'command acceptance needs command'
    if (kind === 'artifact' && stringOf(command.path) === undefined) return 'artifact acceptance needs path'
    if (kind === 'artifact' && !state.artifacts.some(item => item.path === stringOf(command.path))) return 'artifact acceptance must name an Artifact reported by an Action'
    return undefined
  }
  if (command.action === 'confirm') {
    return 'manual acceptance is confirmed only by the human sending `supervisor confirm <code> pass|fail`'
  }
  if (command.action === 'complete') {
    if (state.complete) return 'the work is already complete'
    if (state.acceptance?.status !== 'pass') return 'completion requires a passing Acceptance'
    if (state.open.length > 0) return 'an Action is still open; report it before completion'
    if (state.waiting !== undefined) return 'the Supervisor is still waiting'
    return undefined
  }
  return `unknown supervisor action: ${command.action}`
}

/** Apply a command's intent; invalid commands are ignored during replay. */
export function applyCommand(state: SupervisorState, command: SupervisorCommand, seq: number): SupervisorState {
  if (commandError(state, command) !== undefined) return state
  switch (command.action) {
    case 'contract': {
      const budget = contractBudget(command.budget) ?? {}
      return {
        ...state,
        contract: {
          goal: String(command.goal), deliverable: String(command.deliverable), acceptance: String(command.acceptance),
          constraints: stringArray(command.constraints),
          budget,
        },
      }
    }
    case 'action': {
      const input = {
        action: String(command.actionText),
        basis: String(command.basis), expectedArtifact: String(command.expectedArtifact),
        toolRequirements: stringArray(command.toolRequirements), stopWhen: String(command.stopWhen),
        alternative: String(command.alternative ?? ''),
      }
      const fingerprint = fingerprintOf(input)
      return {
        ...state,
        actions: {
          ...state.actions,
          [fingerprint]: {
            ...input, fingerprint, status: 'open', artifactCountAtCreation: state.artifacts.length,
            externalChangesAtCreation: state.externalChanges, seq,
          },
        },
        actionCount: state.actionCount + 1,
        open: [...state.open, fingerprint],
        acceptance: undefined,
        manualConfirmationCode: undefined,
      }
    }
    case 'report': {
      const fingerprint = reportFingerprintOf(state, command) as string
      const action = state.actions[fingerprint]
      if (action === undefined) return state
      const merged = mergeArtifacts(state.artifacts, artifactInputs(command.artifacts) ?? [], seq)
      const evidence = command.externalChange === true ? stringOf(command.externalEvidence) : undefined
      const nextExternalEvidence = evidence !== undefined && !state.externalEvidence.includes(evidence) ? [evidence] : []
      const hasNewProgress = merged.added > 0 || nextExternalEvidence.length > 0
      // A read-only final verification verdict produces no new file and must neither
      // penalize stalls nor clear prior stalls / count as new delivery progress.
      const readOnlyVerification = command.verdict !== undefined && hasReportedProgress(state)
      const noProgress = !hasNewProgress && !readOnlyVerification
      return {
        ...state,
        actions: { ...state.actions, [fingerprint]: { ...action, status: noProgress ? 'dead-end' : 'reported' } },
        open: state.open.filter(item => item !== fingerprint),
        artifacts: merged.artifacts,
        externalChanges: state.externalChanges + nextExternalEvidence.length,
        externalEvidence: [...state.externalEvidence, ...nextExternalEvidence],
        stalls: hasNewProgress ? 0 : (readOnlyVerification ? state.stalls : state.stalls + 1),
        deadEnds: noProgress ? (state.deadEnds.includes(fingerprint) ? state.deadEnds : [...state.deadEnds, fingerprint]) : state.deadEnds,
      }
    }
    case 'waiting': return { ...state, waiting: String(command.reason) }
    case 'resume': return { ...state, waiting: undefined }
    case 'accept': return {
      ...state,
      acceptance: { kind: command.kind as 'command' | 'artifact' | 'manual', status: 'pending', evidence: '' },
      manualConfirmationCode: undefined,
    }
    case 'complete': return { ...state, complete: true, open: [] }
    default: return state
  }
}

export function applyResult(state: SupervisorState, value: unknown): SupervisorState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return state
  const data = (value as { data?: unknown }).data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return state
  const acceptance = (data as { acceptance?: unknown }).acceptance
  if (typeof acceptance === 'object' && acceptance !== null && !Array.isArray(acceptance)) {
    const item = acceptance as { kind?: unknown; status?: unknown; evidence?: unknown }
    if ((item.kind === 'command' || item.kind === 'artifact' || item.kind === 'manual')
      && (item.status === 'pending' || item.status === 'pass' || item.status === 'fail')) {
      // A model tool result may record machine evidence, but a manual verdict is folded
      // only from a real user message below.
      if (item.kind === 'manual' && item.status !== 'pending') return state
      const code = stringOf((data as { manualConfirmationCode?: unknown }).manualConfirmationCode)
      return {
        ...state,
        acceptance: { kind: item.kind, status: item.status, evidence: typeof item.evidence === 'string' ? item.evidence : '' },
        manualConfirmationCode: item.kind === 'manual' && item.status === 'pending' ? code : undefined,
      }
    }
  }
  return state
}

export function supervisorProjection(): SupervisorProjectionDefinition {
  return {
    key: SUPERVISOR_PROJECTION_KEY,
    stateVersion: SUPERVISOR_STATE_VERSION,
    stateSchema: supervisorStateSchema as z.ZodType<SupervisorState>,
    init() { return emptySupervisorState() },
    apply(state, event) {
      if (event.type === 'user/message') return applyManualConfirmation(state, event.data)
      if (event.type === 'turn/end') return state.pendingCalls === undefined ? state : { ...state, pendingCalls: undefined }
      if (event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'tool/ptc-dispatch') return state
      const data = event.data
      if (typeof data !== 'object' || data === null) return state
      const seqValue = event.seq
      const seq = typeof seqValue === 'number' ? seqValue : 0
      if (event.type === 'tool/call') {
        const record = data as { name?: unknown; callId?: unknown; arguments?: unknown }
        if (record.name !== 'supervisor' || typeof record.callId !== 'string') return state
        const command = commandOf(typeof record.arguments === 'string' ? parseJson(record.arguments) : record.arguments)
        if (command === undefined) return state
        const pendingCalls = { ...(state.pendingCalls ?? {}) }
        pendingCalls[record.callId] = JSON.stringify(command)
        return { ...state, pendingCalls }
      }
      if (event.type === 'tool/ptc-dispatch') {
        const record = data as { name?: unknown; callId?: unknown; arguments?: unknown; content?: unknown; isError?: unknown }
        if (record.name !== 'supervisor' || record.isError === true) return state
        const command = commandOf(typeof record.arguments === 'string' ? parseJson(record.arguments) : record.arguments)
        if (command === undefined) return state
        const text = contentTextOf(record.content)
        if (text === '') return state
        const withIntent = applyCommand(state, command, seq)
        return command.action === 'accept'
          ? applyResult(withIntent, parseResultText(text))
          : withIntent
      }
      const message = (data as { message?: unknown }).message
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return state
      const result = message as { toolCallId?: unknown; source?: unknown; content?: unknown; isError?: unknown }
      const sourceCallId = typeof result.source === 'object' && result.source !== null && !Array.isArray(result.source)
        ? (result.source as { callId?: unknown }).callId : undefined
      const callId = typeof result.toolCallId === 'string' ? result.toolCallId : typeof sourceCallId === 'string' ? sourceCallId : undefined
      if (callId === undefined || state.pendingCalls?.[callId] === undefined) return state
      const pendingCalls = { ...state.pendingCalls }
      delete pendingCalls[callId]
      const pending = Object.keys(pendingCalls).length === 0 ? undefined : pendingCalls
      if (result.isError === true) return { ...state, pendingCalls: pending }
      const command = commandOf(parseJson(state.pendingCalls[callId] ?? '{}'))
      if (command === undefined) return { ...state, pendingCalls: pending }
      const withIntent = applyCommand(state, command, seq)
      const folded = command.action === 'accept'
        ? applyResult(withIntent, parseResultText(contentTextOf(result.content)))
        : withIntent
      return { ...folded, pendingCalls: pending }
    },
  }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

/**
 * Recover an acceptance verdict from a dispatch log that truncates a large
 * rendered result. The verdict fields precede the state blob, so a prefix scan
 * preserves evidence that would otherwise be lost with the invalid JSON tail.
 */
function parseResultText(text: string): unknown {
  const parsed = parseJson(text)
  if (parsed !== undefined) return parsed
  const acceptance = /"acceptance"\s*:\s*\{\s*"kind"\s*:\s*"(command|artifact|manual)"\s*,\s*"status"\s*:\s*"(pending|pass|fail)"/.exec(text)
  if (acceptance === null) return undefined
  const evidence = /"evidence"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text.slice(acceptance.index, acceptance.index + 512))?.[1]
  const code = /"manualConfirmationCode"\s*:\s*"([^"\\]*)"/.exec(text)?.[1]
  const decodedEvidence = evidence === undefined ? undefined : parseJson('"' + evidence + '"')
  return {
    data: {
      acceptance: {
        kind: acceptance[1],
        status: acceptance[2],
        evidence: typeof decodedEvidence === 'string' ? decodedEvidence : evidence ?? '',
      },
      ...(code === undefined ? {} : { manualConfirmationCode: code }),
    },
  }
}

/** Resolve an omitted report fingerprint when exactly one Action is open so replay matches tool execution. */
function reportFingerprintOf(state: SupervisorState, command: SupervisorCommand): string | undefined {
  if (command.fingerprint === undefined && state.open.length === 1) return state.open[0]
  return stringOf(command.fingerprint)
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

interface ArtifactInput { readonly path: string; readonly hash?: string; readonly note?: string }

function artifactInputs(value: unknown): ArtifactInput[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const artifacts: ArtifactInput[] = []
  for (const item of value) {
    const record = recordOf(item)
    const path = record === undefined ? undefined : stringOf(record.path)
    if (path === undefined) return undefined
    const hash = record === undefined ? undefined : stringOf(record.hash)
    const note = record === undefined ? undefined : stringOf(record.note)
    artifacts.push({ path, ...(hash === undefined ? {} : { hash }), ...(note === undefined ? {} : { note }) })
  }
  return artifacts
}

function mergeArtifacts(
  existing: SupervisorState['artifacts'],
  inputs: readonly ArtifactInput[],
  seq: number,
): { readonly artifacts: SupervisorState['artifacts']; readonly added: number } {
  const artifacts = [...existing]
  let added = 0
  inputs.forEach((item, index) => {
    let match = -1
    for (let position = artifacts.length - 1; position >= 0; position -= 1) {
      if (artifacts[position]?.path === item.path) { match = position; break }
    }
    if (match === -1) {
      artifacts.push({ ...item, seq: seq + index })
      added += 1
      return
    }
    const current = artifacts[match] as SupervisorState['artifacts'][number]
    // Adding a hash to an already reported path enriches evidence but proves no change;
    // only two different declared hashes do.
    if (current.hash !== undefined && item.hash !== undefined && current.hash !== item.hash) {
      artifacts.push({ ...item, seq: seq + index })
      added += 1
      return
    }
    const hash = current.hash ?? item.hash
    const note = item.note ?? current.note
    artifacts[match] = {
      ...current,
      ...(hash === undefined ? {} : { hash }),
      ...(note === undefined ? {} : { note }),
      seq: seq + index,
    }
  })
  return { artifacts, added }
}

function contractBudget(value: unknown): SupervisorBudget | undefined {
  if (value === undefined) return {}
  const record = recordOf(value)
  if (record === undefined) return undefined
  const budget: Record<string, number> = {}
  for (const key of ['maxActions', 'maxConsecutiveStalls', 'maxParallel']) {
    const item = record[key]
    if (item === undefined) continue
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) return undefined
    budget[key] = item
  }
  return budget as SupervisorBudget
}

function hasReportedProgress(state: SupervisorState): boolean {
  return state.artifacts.length > 0 || state.externalChanges > 0
}

function applyManualConfirmation(state: SupervisorState, data: unknown): SupervisorState {
  const code = state.manualConfirmationCode
  if (state.acceptance?.kind !== 'manual' || state.acceptance.status !== 'pending' || code === undefined) return state
  const root = recordOf(data)
  const message = recordOf(root?.message) ?? root
  const source = recordOf(message?.source)
  if (message === undefined || source?.kind !== 'user' || message.form !== undefined) return state
  const text = contentTextOf(message.content)
  const match = /^supervisor confirm (\S+) (pass|fail)$/.exec(text)
  if (match === null || match[1] !== code) return state
  return {
    ...state,
    acceptance: { ...state.acceptance, status: match[2] as 'pass' | 'fail', evidence: `human confirmation: ${match[2]}` },
    manualConfirmationCode: undefined,
  }
}

function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.map((block) => typeof block === 'object' && block !== null && !Array.isArray(block)
    && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
    ? (block as { text: string }).text : '').filter(Boolean).join('\n').trim()
}
