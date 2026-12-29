import { createHash } from 'node:crypto'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import { runtimeModelId } from '../../common/runtime-model-id.ts'
import { directCheckName } from '../compaction/task-evidence.ts'
import { rememberToolEvidence } from '../deepseek-v41-flash/progress-governor.ts'
import { isRealUserMessage } from '../deepseek-v41-flash/goal-intake.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'
import { asRuntimeEventHost, disposeRuntimeSubscriptions, isRuntimeHookEnabled, subscribeRuntimeEvent } from '../event-host.ts'
import { allowsModelGuidance, type ModelScaffoldingOptions } from '../scaffolding-policy.ts'
import { matchOpenModelScope, type OpenModelProfile } from './profiles.ts'

export function repeatedCheckHint(profile: OpenModelProfile | undefined, provider: string | undefined, model: string | undefined): string | undefined {
  const rule = profile?.executionPolicy?.repeatedCheck
  return typeof rule === 'string' ? rule : model && rule?.[runtimeModelId(model, provider?.trim().toLowerCase())]
}

interface RecoveryOptions extends ModelScaffoldingOptions {
  readonly enabled: () => boolean
  readonly runawayEnabled?: (() => boolean) | undefined
}

interface Checks {
  readonly route: string
  readonly last: Map<string, string>
  readonly batch: Map<string, string | null>
  readonly reads?: Map<string, true>
  reminded: boolean
}

const SHELLS = new Set(['bash', 'win_bash', 'pwsh', 'shell', 'run_command'])
const MAX_CHECKS = 8
const MAX_STREAM = 16_384

function streamText(stream: unknown): string | undefined {
  if (stream === undefined) return ''
  const text = isRecord(stream) && stream.truncated !== true ? stream.text : stream
  return typeof text === 'string' && text.length <= MAX_STREAM ? text : undefined
}

/** Only compare complete, structured foreground exits. A timeout or an error message is not a test verdict. */
export function failureSignature(result: unknown): string | null {
  if (!isRecord(result) || result.isError || !isRecord(result.value)) return null
  const value = result.value
  if (typeof value.exitCode !== 'number' || !Number.isSafeInteger(value.exitCode) || value.exitCode <= 0
    || value.aborted || value.timedOut || value.signal || value.jobId || value.stdoutTruncated || value.stderrTruncated
    || (value.kind !== undefined && value.kind !== 'foreground')
    || (isRecord(value.sandbox) && (value.sandbox.denied || value.sandbox.runnerFailed))) return null
  const stdout = streamText(value.stdout)
  const stderr = streamText(value.stderr)
  if (stdout === undefined || stderr === undefined || !(stdout.trim() || stderr.trim())) return null
  return createHash('sha256').update(JSON.stringify([value.exitCode, stdout, stderr])).digest('hex')
}

/** A parallel batch counts once. Conflicting outcomes for a command invalidate the comparison in either order. */
function finishBatch(state: Checks): boolean {
  let repeated = false
  for (const [key, signature] of state.batch) {
    if (signature !== null && state.last.get(key) === signature) repeated = true
    state.last.delete(key)
    if (signature !== null) state.last.set(key, signature)
    if (state.last.size > MAX_CHECKS) state.last.delete(state.last.keys().next().value!)
  }
  state.batch.clear()
  return repeated
}

export function installCheckRecovery(ctx: unknown, options: RecoveryOptions): () => void {
  const host = asRuntimeEventHost(ctx)
  const checks = new WeakMap<object, Checks>()
  let disposed = false
  const enabled = () => !disposed && isRuntimeHookEnabled(options.enabled) && isRuntimeHookEnabled(options.runawayEnabled)

  const onStep = async (
    payload: { agent?: object; modelSelection?: unknown; messages?: unknown[]; signal?: AbortSignal },
    next: () => Promise<{ kind?: string; messages?: unknown[] } | undefined>,
  ) => {
    const decision = await next()
    const agent = payload?.agent
    if (!isRecord(agent) || !decision || decision.kind === 'reject' || payload.signal?.aborted || disposed) return decision
    const matched = enabled() ? matchOpenModelScope(agent, payload.modelSelection) : undefined
    const { provider, model, sessionId } = matched?.route ?? {}
    const hint = repeatedCheckHint(matched?.profile, provider, model)
    if (!hint || !model || !sessionId || !matched || !allowsModelGuidance(options, agent, matched.route)) {
      checks.delete(agent)
      return decision
    }
    const route = JSON.stringify([sessionId, provider, model])
    const state = checks.get(agent)
    const messages = Array.isArray(decision.messages) ? decision.messages : Array.isArray(payload.messages) ? payload.messages : []
    if (state?.route !== route || messages.some(isRealUserMessage)) {
      checks.set(agent, { route, last: new Map(), batch: new Map(), reminded: false,
        ...(matched.profile.family === 'kimi-k32-flash' ? { reads: new Map<string, true>() } : {}),
      })
      return decision
    }
    if (state.reminded || !finishBatch(state)) return decision
    state.reminded = true
    const notice = createUserMessage({
      content: [{
        type: 'text',
        text: `[Check recovery] The same check returned the same failing output again. ${hint} Stay within the requested scope and permissions.`,
      }],
      source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: boundContextSummary('Repeated check failure') },
    })
    return { ...decision, messages: [...messages, notice] }
  }

  // Observe final subcall results, not user-controlled descriptions, code strings or a wrapper’s success flag.
  const onResult = (exec: { agent?: object; name: string; arguments?: unknown }, result: unknown) => {
    if (!exec?.agent || (exec.name !== 'read' && !SHELLS.has(exec.name))) return
    const state = checks.get(exec.agent)
    if (!state || state.reminded) return
    const { sessionId, provider, model } = readScopeRoute(exec.agent)
    if (!enabled() || state.route !== JSON.stringify([sessionId, provider, model])) {
      checks.delete(exec.agent)
      return
    }
    const args = exec.arguments
    // A newly inspected caller invalidates the previous diagnosis, even in a parallel batch.
    if (exec.name === 'read') {
      if (state.reads && isRecord(args) && typeof (args.file_path ?? args.path) === 'string' && isRecord(result) && !result.isError
        && rememberToolEvidence(state.reads, 'read', { path: args.file_path ?? args.path, offset: args.offset, limit: args.limit }, result)) {
        state.last.clear()
      }
      return
    }
    if (!isRecord(args) || typeof args.command !== 'string' || args.command.length > 4096
      || args.run_in_background || !directCheckName(args.command)) return
    const dir = isRecord(result) && isRecord(result.value) ? result.value.cwd ?? args.workdir : args.workdir
    if (dir !== undefined && (typeof dir !== 'string' || dir.length > 2048)) return
    const key = createHash('sha256').update(JSON.stringify([exec.name, args.command, dir])).digest('hex')
    const prior = state.batch.get(key)
    if (prior === undefined && state.batch.size >= MAX_CHECKS) return
    const signature = failureSignature(result)
    state.batch.set(key, prior === undefined || prior === signature ? signature : null)
  }

  const off = [
    subscribeRuntimeEvent(host, 'tools/result', onResult),
    subscribeRuntimeEvent(host, 'agent/pre-step', onStep),
    subscribeRuntimeEvent(host, 'agent/disposed', (payload: { agent?: object }) => {
      if (payload?.agent) checks.delete(payload.agent)
    }),
  ]
  return () => { disposed = true; disposeRuntimeSubscriptions(off) }
}
