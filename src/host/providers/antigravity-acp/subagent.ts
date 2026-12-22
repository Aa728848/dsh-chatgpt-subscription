/**
 * Antigravity (ACP) subagent backend. A subagent is a whole agent, not a model call: it gets the ACP server's tools,
 * session, and working directory, so it advertises only capabilities it can honour. As a subagent there is no DSH
 * agent loop in the child to execute bridge calls, so the official agent's tools run there; the main-model line
 * routes those calls through the MCP bridge instead. The subagent seam is declared locally because
 * `@deepseek-ai/dsh-subagent` does not exist on every supported harness generation.
 */

import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '../../common/llm-compat.ts'
import type { ContentBlock } from '../../common/llm-compat.ts'
import { AcpClient, closeAcpSession, initializeAcpClient, type AcpClientHandlers } from './acp-client.ts'
import { AcpPromptText, readChunkText } from './prompt-text.ts'
import type { AcpLaunch } from './adapter.ts'
import { acpError } from './errors.ts'
import type { AntigravityAcpSettingsStore } from './settings.ts'
import { checkActive, configureModel, promptFailure, terminalReason } from './turn-engine.ts'
import { permissionOption } from './tool-policy.ts'
import { asRecord } from '../../common/json-utils.ts'

/** Provider name this line registers under. */
export const SUBAGENT_PROVIDER_NAME = 'antigravity-acp'

/** Budget for one subagent run's single prompt. */
export const SUBAGENT_PROMPT_TIMEOUT_MS = 30 * 60_000

/**
 * How many delegated runs may be in flight at once. The same number the main-model half allows
 * (`DEFAULT_MAX_ACTIVE_TURNS` in `adapter.ts`), applied to this backend's own runs. Kept as a separate
 * budget rather than shared with the main-model turns so a burst of delegation cannot lock the user
 * out of their own conversation.
 */
export const DEFAULT_MAX_ACTIVE_RUNS = 4

/** Why one subagent run ended, in the seam's vocabulary. */
export type AntigravitySubagentStopReason = 'completed' | 'max-tokens' | 'refusal' | 'aborted' | 'error'

/** One run's terminal result, in the seam's vocabulary. */
export interface AntigravitySubagentResult {
  output: readonly ContentBlock[]
  diagnostic?: string
  stopReason: AntigravitySubagentStopReason
}

/** One run handle, in the seam's vocabulary. */
export interface AntigravitySubagentRun {
  id: unknown
  result: Promise<AntigravitySubagentResult>
  dispose(): Promise<void>
}

/**
 * The agent options this backend can honour.
 *
 * ACP can select a model and a thinking level on a session and nothing else: it
 * has no temperature, no stop sequence and no output-token cap. `maxTokens` is
 * therefore read and dropped rather than refused - refusing it would make every
 * caller that passes a cap fail for a bound the protocol cannot express.
 */
export interface AntigravitySubagentAgentOptions {
  /** Model id to select on the child's ACP session. */
  readonly model?: string
  /** Thinking level to apply, when the server publishes one for that model. */
  readonly reasoningEffort?: string
  /** Dropped: ACP has no output-token cap. */
  readonly maxTokens?: number
}

/** The part of `SubagentStartRequest` this backend reads. */
export interface AntigravitySubagentStartRequest {
  readonly cwd: string
  readonly prompt: readonly ContentBlock[]
  /** Host-requested model and effort, when the caller selected them. */
  readonly agentOptions?: AntigravitySubagentAgentOptions
  readonly signal?: AbortSignal
}

/** The part of `SubagentProvider` this backend implements. */
export interface AntigravitySubagentProvider {
  readonly name: string
  readonly capabilities: {
    readonly agentOptions: boolean
    readonly agentPreset: boolean
    readonly outputSchema: boolean
    readonly depthLimit: boolean
  }
  readonly inheritsParentContext: boolean
  start(request: AntigravitySubagentStartRequest): Promise<AntigravitySubagentRun>
}

/** What the backend needs from the line. */
export interface AntigravityAcpSubagentOptions {
  resolveLaunch(): Promise<AcpLaunch>
  /** This line's preferences (permission policy and default effort). */
  settings: AntigravityAcpSettingsStore
  /** Delegated runs allowed in flight at once. */
  reserve?: () => () => void
  maxActiveRuns?: number
  spawnClient?(launch: AcpLaunch, cwd: string, handlers: AcpClientHandlers): AcpClient
}

/**
 * Register the backend when the host offers a `subagents` service. A host without that service is not
 * a failure: this line's main-model half works on every supported generation, and the subagent half
 * simply does not exist there. The disposer is returned so plugin unload removes the backend.
 */
export function registerAntigravityAcpSubagent(
  ctx: Context,
  options: AntigravityAcpSubagentOptions,
): (() => void) | undefined {
  const service = (ctx as unknown as { get?(name: string): unknown }).get?.('subagents') as
    | { registerProvider?(provider: AntigravitySubagentProvider): () => void }
    | undefined
  if (typeof service?.registerProvider !== 'function') return undefined
  try {
    return service.registerProvider(createProvider(options))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(
      '[dsh-chatgpt-subscription] could not register the ' + SUBAGENT_PROVIDER_NAME + ' subagent backend: ' + detail,
    )
    return undefined
  }
}

/** Each delegated agent owns an isolated process and an independent concurrency slot. */
export function createProvider(options: AntigravityAcpSubagentOptions): AntigravitySubagentProvider {
  // One budget per registered provider: every run is a whole agent process, and a
  // burst of delegation must be bounded the way the main-model turns are.
  const cap = options.maxActiveRuns ?? DEFAULT_MAX_ACTIVE_RUNS
  let active = 0
  return {
    name: SUBAGENT_PROVIDER_NAME,
    // Presets and output schemas cannot be applied to an independent native agent.
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
    inheritsParentContext: false,
    async start(request): Promise<AntigravitySubagentRun> {
      // The registry outlives the switch: a provider is registered once, while
      // `enabled` is a setting the user can flip at any time and the host offers no
      // per-start gate of its own. Without this check a switched-off line would
      // still spawn the official agent for every delegated task.
      const settings = await options.settings.read()
      if (!settings.enabled) {
        throw new LlmError(
          'The Antigravity (ACP) line is switched off. Enable it in the subscription overview before delegating to it.',
          'ACP_DISABLED',
        )
      }
      if (active >= cap) {
        throw acpError('ACP_SESSION_LIMIT', `${active} delegated runs are already in flight (limit ${cap}).`)
      }
      const releaseSlot = options.reserve?.()
      active += 1
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        releaseSlot?.()
        active = Math.max(0, active - 1)
      }
      try {
        checkActive(request.signal)
        const launch = await options.resolveLaunch()
        checkActive(request.signal)
        if (!(await options.settings.read()).enabled) throw new LlmError('The Antigravity (ACP) line is switched off.', 'ACP_DISABLED')
        checkActive(request.signal)
        const run = startRun(launch, request.cwd, promptText(request.prompt), options, request)
        void run.result.then(release, release)
        return run
      } catch (error) {
        release()
        throw error
      }
    },
  }
}

function startRun(
  launch: AcpLaunch,
  cwd: string,
  task: string,
  options: AntigravityAcpSubagentOptions,
  request: AntigravitySubagentStartRequest,
): AntigravitySubagentRun {
  const owner = new AbortController()
  const deadline = AbortSignal.timeout(SUBAGENT_PROMPT_TIMEOUT_MS)
  const signal = AbortSignal.any([owner.signal, deadline, ...(request.signal ? [request.signal] : [])])
  const messages = new AcpPromptText()
  let sessionId: string | undefined
  let text = ''
  const output = (): readonly ContentBlock[] => text ? [{ type: 'text', text }] : []
  const handlers: AcpClientHandlers = {
    onSessionUpdate: (id, update) => {
      if (signal.aborted || !sessionId || id !== sessionId || update.sessionUpdate !== 'agent_message_chunk') return
      text += messages.push(readChunkText(update))
    },
    onPermissionRequest: async (id, params) => {
      if (signal.aborted || !sessionId || id !== sessionId) return undefined
      // Standalone subagents have no DSH bridge: nativeToolPolicy is a main-model bridge rule, not a subagent gate.
      const current = await options.settings.read()
      const allow = current.enabled && current.permissionPolicy === 'allow'
      return !signal.aborted && id === sessionId ? permissionOption(params, allow) : undefined
    },
  }
  const client = options.spawnClient?.(launch, cwd, handlers)
    ?? new AcpClient({ command: launch.command, args: launch.args, proxyEnv: launch.proxyEnv, cwd }, handlers)
  let cleanup: Promise<void> | undefined
  const execute = async (): Promise<AntigravitySubagentResult> => {
    try {
      await initializeAcpClient(client, signal)
      checkActive(signal)
      const session = asRecord(await client.request('session/new', { cwd, mcpServers: [] }, signal))
      sessionId = textField(session?.sessionId)
      if (!sessionId) throw acpError('ACP_UNKNOWN_STOP')
      await configureModel(client, sessionId, textField(request.agentOptions?.model),
        textField(request.agentOptions?.reasoningEffort), signal, session)
      checkActive(signal)
      if (!(await options.settings.read()).enabled) throw new LlmError('The Antigravity (ACP) line is switched off.', 'ACP_DISABLED')
      checkActive(signal)
      const cancel = () => client.notify('session/cancel', { sessionId })
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const answer = await client.request('session/prompt', {
          sessionId, prompt: [{ type: 'text', text: task }],
        }, signal)
        checkActive(signal)
        const reason = terminalReason(answer)
        text += messages.finish(reason)
        return { output: output(), stopReason: reason === 'cancelled' ? 'aborted' : reason === 'max_tokens' ? 'max-tokens' : 'completed' }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    } catch (error) {
      if (deadline.aborted) return { output: output(), stopReason: 'error', diagnostic: 'Antigravity ACP subagent timed out.' }
      if (signal.aborted) return { output: output(), stopReason: 'aborted' }
      const failure = promptFailure(error).error
      if (failure.code === 'ACP_REFUSAL') return { output: output(), stopReason: 'refusal' }
      return { output: output(), stopReason: 'error', diagnostic: failure.message }
    } finally {
      if (sessionId) await closeAcpSession(client, sessionId)
      // Publish after the bounded session close, not after the much longer process EOF grace.
      cleanup = client.dispose().catch(() => undefined)
    }
  }
  const result = execute()
  return {
    id: SUBAGENT_PROVIDER_NAME, result,
    dispose: async () => {
      owner.abort()
      await result
      await cleanup
    },
  }
}

/** A non-empty string, or undefined; the host's own values are untrusted input here. */
function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Flatten the prompt blocks a caller supplied into the one text the agent gets. */
function promptText(prompt: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of prompt) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}
