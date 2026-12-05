/** Model-facing supervisor tool, mounted by the explore preset only. @module */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import { applyCommand, commandError } from './projection.ts'
import {
  commandOf,
  emptySupervisorState,
  fingerprintOf,
  type SupervisorState,
} from './types.ts'

export const SUPERVISOR_TOOL = 'supervisor'

export interface SupervisorToolDeps {
  /** Read the projected state for the calling session. */
  readonly stateOf: (session: unknown) => SupervisorState
  /** Run a declared command through the session's existing shell tool. */
  readonly runCommand: (input: { command: string; workdir?: string; signal: AbortSignal; agent: unknown }) => Promise<{ exitCode: number; output: string }>
}

function sessionOf(agent: unknown): unknown {
  return typeof agent === 'object' && agent !== null && !Array.isArray(agent)
    ? (agent as { session?: unknown }).session : undefined
}

function summary(state: SupervisorState): Record<string, unknown> {
  return {
    contract: state.contract,
    current: state.current === undefined ? undefined : state.actions[state.current],
    actions: Object.values(state.actions),
    artifacts: state.artifacts,
    stalls: state.stalls,
    waiting: state.waiting,
    acceptance: state.acceptance,
    complete: state.complete,
    deadEnds: state.deadEnds,
  }
}

function acceptanceOf(kind: 'command' | 'artifact' | 'manual', status: 'pending' | 'pass' | 'fail', evidence: string) {
  return { kind, status, evidence }
}

function jsonOf(value: unknown): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(value)) as Record<string, JsonValue>
}

export function createSupervisorTool(deps: SupervisorToolDeps): ToolDefinition {
  return withToolEnvironment(defineTool({
    name: SUPERVISOR_TOOL,
    description: 'Run the general Supervisor loop: freeze a work contract, register one bounded Action, report its Progress Envelope, mark waiting, evaluate command/artifact/manual acceptance, and complete only after acceptance passes. Mounted only by the explore preset.',
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    parameters: {
      action: {
        type: 'string', required: true,
        enum: ['contract', 'action', 'report', 'waiting', 'resume', 'accept', 'confirm', 'complete', 'status'],
        description: 'Supervisor operation. Set contract first; then register and report one bounded Action at a time.',
      },
      goal: { type: 'string', description: 'contract: what the human actually wants.' },
      deliverable: { type: 'string', description: 'contract: the final artifact or answer.' },
      acceptance: { type: 'string', description: 'contract: who or what may judge completion.' },
      constraints: { type: 'array', items: { type: 'string' }, description: 'contract: authorization, scope and forbidden actions.' },
      budget: {
        type: 'object', additionalProperties: true,
        description: 'contract: maxActions, maxConsecutiveStalls and maxParallel; the first two are enforced, maxParallel is advisory in this release.',
      },
      actionText: { type: 'string', description: 'action: the bounded work to execute.' },
      basis: { type: 'string', description: 'action: the fact or hypothesis this Action relies on.' },
      expectedArtifact: { type: 'string', description: 'action: what must exist after this Action.' },
      toolRequirements: { type: 'array', items: { type: 'string' }, description: 'action: existing tools or skills the Action needs.' },
      stopWhen: { type: 'string', description: 'action: the loss condition that stops this Action.' },
      alternative: { type: 'string', description: 'action: a genuinely different route after failure; required once the route is stalled.' },
      fingerprint: { type: 'string', description: 'report: the Action fingerprint returned by action; omit to use the open Action.' },
      summary: { type: 'string', description: 'report: one-line outcome summary.' },
      artifacts: {
        type: 'array', items: { type: 'object', additionalProperties: true },
        description: 'report: new Artifacts, each with path and optional hash/note. No artifact and no externalChange means no increment.',
      },
      externalChange: { type: 'boolean', description: 'report: whether an external acceptance state changed without a new Artifact.' },
      reason: { type: 'string', description: 'waiting: the concrete external event or person being awaited.' },
      kind: { type: 'string', enum: ['command', 'artifact', 'manual'], description: 'accept: acceptance adapter.' },
      command: { type: 'string', description: 'accept command: a real command to run through the session shell.' },
      workdir: { type: 'string', description: 'accept command: optional working directory.' },
      path: { type: 'string', description: 'accept artifact: path whose existence proves the criterion.' },
      pass: { type: 'boolean', description: 'confirm: the human verdict for a pending manual acceptance.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          data: { type: 'object', additionalProperties: true },
        },
      },
      render(_args, value): ContentBlock[] { return [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    },
    async execute(args, exec) {
      const session = sessionOf(exec.agent)
      if (session === undefined) throw new Error('SUPERVISOR_NO_SESSION: tool call has no session')
      const raw = args as Record<string, unknown>
      let command = commandOf(raw)
      if (command === undefined) throw new Error('SUPERVISOR_REJECTED: action is required')
      const state = deps.stateOf(session) ?? emptySupervisorState()
      if (command.action === 'report' && command.fingerprint === undefined && state.current !== undefined) {
        command = { ...command, fingerprint: state.current }
      }
      const error = commandError(state, command)
      if (error !== undefined) throw new Error('SUPERVISOR_REJECTED: ' + error)

      if (command.action === 'status') return { ok: true, data: jsonOf({ state: summary(state) }) }

      if (command.action === 'accept') {
        const kind = command.kind as 'command' | 'artifact' | 'manual'
        if (kind === 'manual') {
          return { ok: true, data: jsonOf({ acceptance: acceptanceOf('manual', 'pending', 'awaiting human confirmation'), state: summary(applyCommand(state, command, 0)) }) }
        }
        if (kind === 'artifact') {
          const path = String(command.path)
          const exists = existsSync(path)
          const evidence = exists ? 'artifact exists: ' + path : 'artifact is missing: ' + path
          return { ok: true, data: jsonOf({ acceptance: acceptanceOf('artifact', exists ? 'pass' : 'fail', evidence), state: summary(applyCommand(state, command, 0)) }) }
        }
        const result = await deps.runCommand({
          command: String(command.command), workdir: typeof command.workdir === 'string' ? command.workdir : undefined,
          signal: exec.signal, agent: exec.agent,
        })
        const status = result.exitCode === 0 ? 'pass' : 'fail'
        const evidence = 'exit code ' + String(result.exitCode) + '; ' + result.output.slice(-1200)
        return { ok: true, data: jsonOf({ acceptance: acceptanceOf('command', status, evidence), exitCode: result.exitCode, state: summary(applyCommand(state, command, 0)) }) }
      }

      if (command.action === 'complete') {
        return { ok: true, data: jsonOf({ complete: true, state: summary(applyCommand(state, command, 0)) }) }
      }

      const applied = applyCommand(state, command, 0)
      const data: Record<string, unknown> = { state: summary(applied) }
      if (command.action === 'action') {
        const input = {
          action: String(command.actionText), basis: String(command.basis),
          expectedArtifact: String(command.expectedArtifact), toolRequirements: Array.isArray(command.toolRequirements) ? command.toolRequirements.filter((x): x is string => typeof x === 'string') : [],
          stopWhen: String(command.stopWhen), alternative: typeof command.alternative === 'string' ? command.alternative : '',
        }
        data.fingerprint = fingerprintOf(input)
      }
      if (command.action === 'confirm') data.acceptance = applied.acceptance
      return { ok: true, data: jsonOf(data) }
    },
  }), 'independent')
}
