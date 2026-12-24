// code_run 按运行时语言与沙箱动态投影参数，但部署内静态恒定；子调用按提交顺序落副作用，日志异步排空。

import { isRecord } from '../../common/json-utils.ts'
import { isDeepStrictEqual } from 'node:util'
import { AsyncLocalStorage } from 'node:async_hooks'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { executionHostOf } from '../../common/tool-environment-compat.ts'

import { actionableProgramErrorHint } from './error-hints.ts'
import { ADVISOR_TOOL_TIMEOUT_MS } from '../../../shared/advisor-contracts.ts'
import { NESTED_CALL_ID_MARKER, markNested } from './executor.ts'
import type { CodemodeRules } from './rules.ts'

const catalogScope = new AsyncLocalStorage<readonly CatalogEntry[]>()

const dispatchScope = new AsyncLocalStorage<AbortController>()

export function currentCatalogSnapshot(): readonly CatalogEntry[] | undefined {
  return catalogScope.getStore()
}

export const TRANSPORT_TOOL_NAME = 'code_run'

// The outer tool must permit every explicit PTC budget; ordinary programs keep the runtime default.
const TRANSPORT_TOOL_TIMEOUT_MS = 600_000
// 放宽到任意 consult_advisor 引用：解构、方括号或换行调用也要触发延长。
const ADVISOR_CALL_PATTERN = /\bconsult_advisor\b/

const PROGRESS_UPDATE_TOOL = 'progress_update'

export const ESCALATION_TARGETS = Object.freeze(['workspace-write', 'danger-full-access'] as const)
export type EscalationTargetMode = (typeof ESCALATION_TARGETS)[number]

const sandboxPermissionsDesc = (subject: string): string =>
  'The narrowest wider sandbox mode for a one-shot retry of the exact ' + subject + ' the sandbox just denied; the retry asks the user for approval.'
const retryJustificationDesc = (subject: string): string =>
  'Required with sandbox_permissions: one sentence for the user explaining why this exact ' + subject
  + ' needs the wider access. Use the language of the user’s current request.'
const canonicalSandboxPair = (permissionsDescription: string, justificationDescription: string) => ({
  sandbox_permissions: Object.freeze({ type: 'string', enum: ESCALATION_TARGETS, description: permissionsDescription }),
  justification: Object.freeze({ type: 'string', description: justificationDescription }),
})

// Canonical mirror of @deepseek-ai/dsh-sandbox ESCALATION_SCHEMA_FIELDS (`escalation.ts`); never
// matched by key name alone so same-named business parameters are not deleted.
const CANONICAL_SANDBOX_PAIRS = [
  canonicalSandboxPair(sandboxPermissionsDesc('command'), retryJustificationDesc('command')),
  canonicalSandboxPair(sandboxPermissionsDesc('operation'), retryJustificationDesc('file operation')),
  canonicalSandboxPair(
    'Wider sandbox mode for this complete program execution; requires justification and approval.',
    'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user’s current request.',
  ),
]

/**
 * Mirror of upstream `omitSandboxParameters`: omit `sandbox_permissions` and `justification`
 * only when BOTH deeply match one canonical `ESCALATION_SCHEMA_FIELDS` pair. Returns the
 * original object reference untouched otherwise.
 */
export function omitSandboxParameters(parameters: unknown): unknown {
  if (!isRecord(parameters)) return parameters
  const properties = parameters['properties']
  if (parameters['type'] !== 'object' || !isRecord(properties)) return parameters
  const matches = CANONICAL_SANDBOX_PAIRS.some(expected =>
    isDeepStrictEqual(properties['sandbox_permissions'], expected.sandbox_permissions)
    && isDeepStrictEqual(properties['justification'], expected.justification),
  )
  if (!matches) return parameters
  const nextProperties = { ...properties }
  delete nextProperties['sandbox_permissions']
  delete nextProperties['justification']
  const nextRequired = Array.isArray(parameters['required'])
    ? (parameters['required'] as unknown[]).filter(name => name !== 'sandbox_permissions' && name !== 'justification')
    : undefined
  const next: Record<string, unknown> = { ...parameters, properties: nextProperties }
  if (nextRequired !== undefined && nextRequired.length > 0) next['required'] = nextRequired
  else delete next['required']
  return next
}

export class ToolCallLimitExceededError extends Error {
  constructor(limit: number, callNumber: number, callsPerMinute: number, runToolName = TRANSPORT_TOOL_NAME) {
    super(
      `${runToolName} exceeded its limit of ${String(limit)} tool calls (${String(callsPerMinute)} per minute of its timeout); `
      + `call ${String(callNumber)} was not dispatched. The ${runToolName} program may contain an infinite loop. `
      + `Check loop termination or split the work into smaller ${runToolName} calls.`,
    )
    this.name = 'ToolCallLimitExceededError'
  }
}

export const CODE_RUN_ERROR_CODES = ['CODE_RUN_FAILED', 'CODE_RUN_UNAVAILABLE'] as const

export type CodeRunErrorCode = (typeof CODE_RUN_ERROR_CODES)[number]

export class CodeRunFailedError extends HarnessError {
  override readonly code: CodeRunErrorCode

  constructor(message: string, codeOrOptions?: CodeRunErrorCode | ErrorOptions, options?: ErrorOptions) {
    const code: CodeRunErrorCode = typeof codeOrOptions === 'string' ? codeOrOptions : 'CODE_RUN_FAILED'
    const errOptions = typeof codeOrOptions === 'string' ? options : codeOrOptions
    super(message, code, errOptions)
    this.name = 'CodeRunFailedError'
    this.code = code
  }
}

export class WorkspaceRootChangedError extends CodeRunFailedError {
  constructor(message: string) {
    super(message, 'CODE_RUN_FAILED')
    this.name = 'WorkspaceRootChangedError'
  }
}

export class CodeResetFailedError extends HarnessError {
  constructor(message: string) {
    super(message, 'CODE_RESET_FAILED')
    this.name = 'CodeResetFailedError'
  }
}

export class CodemodeArgsError extends HarnessError {
  readonly violations: readonly string[]

  constructor(message: string) {
    super(message, 'INVALID_ARGS')
    this.name = 'ToolArgsError'
    this.violations = [message]
  }
}

export class CodemodeContextUnavailableError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'TOOL_CONTEXT_UNAVAILABLE', options)
    this.name = 'ToolContextUnavailableError'
  }
}

export type SandboxEscalationErrorCode =
  | 'SANDBOX_ESCALATION_INVALID_ARGUMENT'
  | 'SANDBOX_ESCALATION_UNAVAILABLE'
  | 'SANDBOX_ESCALATION_REJECTED'
  | 'SANDBOX_ESCALATION_CANCELLED'

export class SandboxEscalationError extends HarnessError {
  override readonly code: SandboxEscalationErrorCode

  constructor(message: string, code: SandboxEscalationErrorCode) {
    super(message, code)
    this.name = 'SandboxEscalationError'
    this.code = code
  }
}

const DESCRIPTION_PARAM_DESCRIPTION =
  'Clear, concise description of what this program does in active voice, '
  + '5-10 words (shown in the UI). '
  + 'Examples: "Count TODO markers across packages"; '
  + '"Read failing test and its fixture"; "Rename config key in every cordis.yml".'

export interface CatalogEntry {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly output?: unknown
  readonly isConcurrencySafe?: (args: unknown) => boolean
}

export interface RunAuthority {
  readonly cwd?: string
  readonly sandboxPolicy?: unknown
  readonly effectiveSandboxPolicy?: unknown
  readonly supportsExecutionModeScope?: boolean
}

export interface SandboxEscalationInput {
  readonly requestedMode: EscalationTargetMode
  readonly justification: string
  /** Call baseline whose mode decides whether widening needs approval. */
  readonly standingPolicy: unknown
  /** Bound execution host target (`exec.host`) for remote approval prompts; absent for local calls. */
  readonly host?: unknown
  readonly agent: unknown
  readonly callId: string
  readonly toolName: string
  readonly signal: AbortSignal
}

export interface DispatchLogShape {
  readonly agent: unknown
  readonly name: string
  readonly arguments: unknown
  readonly isError: boolean
  readonly content: readonly unknown[]
}

export interface ActiveRunHandle {
  readonly agent: unknown
  readonly controller: AbortController
  readonly signal?: AbortSignal
  readonly mode?: string
  readonly workspaceController?: AbortController
  readonly workspaceRoot?: string
}

export interface CodemodeHost {
  catalog(agent?: unknown, toolSet?: unknown): readonly CatalogEntry[]
  callTool(request: CallToolRequest): Promise<CallToolOutcome>
  runtime(): PtcRuntimeLike | undefined
  stateOwner(agent: unknown): object
  releaseOwner(owner: object): Promise<void>
  awaitPredecessors?(agent: unknown, signal: AbortSignal): Promise<void>
  runAuthority?(agent: unknown, signal: AbortSignal, parentToken?: unknown): Promise<RunAuthority | undefined> | RunAuthority | undefined
  escalateSandbox?(input: SandboxEscalationInput): Promise<unknown>
  registerExecutionMode?(token: unknown, mode: string): (() => void) | undefined
  supportsExecutionModeScope?(): boolean
  createImageContext?(content: readonly unknown[]): unknown
  createAudioContext?(content: readonly unknown[]): unknown
  programImage?(attachment: unknown, fallbackPath?: string): unknown
  inspectableValue?(value: object, text: string): unknown
  shapeDispatchLog?(dispatch: DispatchLogShape): Promise<readonly unknown[]>
  trackRun?(run: ActiveRunHandle): () => void
}

export interface CallToolRequest {
  readonly name: string
  readonly args: unknown
  readonly callId: string
  readonly signal: AbortSignal
  readonly agent: unknown
  readonly toolSet: unknown
  readonly toolStep?: unknown
  readonly rootCallId?: unknown
  readonly token?: unknown
  readonly environment?: unknown
  readonly host?: unknown
}

export interface CallToolOutcome {
  readonly error?: string
  readonly value?: unknown
  readonly text?: string
  readonly content?: readonly unknown[]
  readonly meta?: unknown
  readonly errorInfo?: { readonly name: string; readonly code: string; readonly reason?: string }
  readonly additionalContexts?: readonly unknown[]
  readonly concluded?: boolean
}

export interface PtcRunRequestLike {
  readonly program: string
  readonly bindings: readonly unknown[]
  readonly stateOwner?: object
  readonly cwd?: string
  readonly sandboxPolicy?: unknown
  readonly timeoutMs?: number | null
  readonly signal?: AbortSignal
}

export interface PtcRuntimeLike {
  readonly language?: string
  readonly programFormat?: string
  readonly executionInstructions?: string
  readonly sandboxMode?: unknown
  readonly retainsState?: boolean
  readonly timeout?: { readonly defaultMs: number; readonly maxMs: number }
  release?(owner: object): Promise<void>
  resolve?(request: PtcRunRequestLike): PtcRunRequestLike
  run(request: PtcRunRequestLike): Promise<PtcRunResultLike>
}

export interface PtcSandboxSummary {
  readonly mode: string
  readonly denied: boolean
  readonly enforcement?: 'full' | 'partial'
}

export type PtcOutputBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: unknown }

export interface PtcRunResultLike {
  readonly value?: unknown
  readonly logs?: readonly string[]
  readonly output?: readonly PtcOutputBlock[]
  readonly outputTruncated?: boolean
  readonly error?: { readonly kind: string; readonly message: string }
  readonly sandbox?: PtcSandboxSummary
}

export interface TransportOutput {
  readonly logs: readonly string[]
  readonly result?: unknown
  readonly outputTruncated?: boolean
  readonly sandbox?: PtcSandboxSummary
}

const OUTPUT_TRUNCATED_NOTICE = 'Program completed. Output was truncated; read current state for missing information without repeating completed actions.'

/** Keep one program from flooding the next model step while provider-side audio budgets still apply. */
const MAX_DEFERRED_AUDIO_PER_RUN = 4

export const PTC_IMAGE_TAG = Symbol.for('dsh.ptc.image')

export interface PtcImageAttachmentRefLike {
  readonly kind?: 'image-attachment'
  readonly attachmentId: string
  readonly mediaType: string
  readonly width: number
  readonly height: number
  readonly bytes?: number
  readonly byteLength?: number
  readonly name?: string
}

export class PtcImageLike {
  readonly [PTC_IMAGE_TAG] = true
  readonly path: string
  readonly attachment: PtcImageAttachmentRefLike

  constructor(path: string, attachment: PtcImageAttachmentRefLike) {
    this.path = path
    this.attachment = attachment
  }

  get attachmentId(): string {
    return this.attachment.attachmentId
  }

  get mediaType(): string {
    return this.attachment.mediaType
  }

  get width(): number {
    return this.attachment.width
  }

  get height(): number {
    return this.attachment.height
  }
}

export function isImageAttachmentRefLike(value: unknown): value is PtcImageAttachmentRefLike {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  if (candidate['kind'] !== undefined && candidate['kind'] !== 'image-attachment') return false
  const size = candidate['bytes'] ?? candidate['byteLength']
  return typeof candidate['attachmentId'] === 'string' && candidate['attachmentId'].length > 0
    && typeof candidate['mediaType'] === 'string' && candidate['mediaType'].length > 0
    && typeof candidate['width'] === 'number' && Number.isInteger(candidate['width']) && candidate['width'] > 0
    && typeof candidate['height'] === 'number' && Number.isInteger(candidate['height']) && candidate['height'] > 0
    && typeof size === 'number' && Number.isInteger(size) && size > 0
}

export function substituteProgramImages(
  value: unknown,
  images: readonly PtcImageAttachmentRefLike[],
  toProgramImage: (ref: PtcImageAttachmentRefLike) => unknown,
): { readonly value: unknown; readonly substitutedIds: readonly string[] } | undefined {
  if (images.length === 0) return undefined
  const refs = new Map<string, PtcImageAttachmentRefLike>()
  for (const ref of images) refs.set(ref.attachmentId, ref)
  const substituted = new Set<string>()
  const unreadable = new Set<string>()

  const mapNode = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) {
      const items = node.map((item) => mapNode(item))
      return items.some((item, index) => item !== node[index]) ? items : node
    }
    const record = node as Record<string, unknown>
    const attachment = record['attachment']
    if (
      record['type'] === 'image'
      && typeof attachment === 'object'
      && attachment !== null
      && !Array.isArray(attachment)
      && typeof (attachment as Record<string, unknown>)['attachmentId'] === 'string'
    ) {
      const id = (attachment as Record<string, unknown>)['attachmentId'] as string
      const ref = refs.get(id)
      if (ref !== undefined) {
        const programImage = toProgramImage(ref)
        if (programImage === undefined) unreadable.add(id)
        else {
          substituted.add(id)
          return programImage
        }
      }
    }
    const entries = Object.entries(record)
    const mapped = entries.map(([key, item]) => [key, mapNode(item)] as const)
    return mapped.some(([, item], index) => item !== entries[index]?.[1]) ? Object.fromEntries(mapped) : node
  }

  const mappedValue = mapNode(value)
  if (unreadable.size > 0 || substituted.size !== refs.size) return undefined
  return { value: mappedValue, substitutedIds: [...substituted] }
}

interface TransportFlavor {
  readonly description: string
  readonly codeDescription: string
}

function buildFlavor(
  languageName: string,
  execution: {
    programDescription: string
    outputInstruction: string
    codeDescription: string
  },
): TransportFlavor {
  return {
    description: `Execute a ${languageName} program against the available tools. Takes one required argument: `
      + `\`code\`, ${execution.programDescription}. Optional \`description\` is a short UI summary; `
      + 'optional `timeoutMs` sets the elapsed-time budget for this call. '
      + 'Call tools as `await tools.name(args)`. '
      + `${execution.outputInstruction} Image-bearing subtool results are attached after the run.`,
    codeDescription: execution.codeDescription,
  }
}

const TYPESCRIPT_REPL_FLAVOR = buildFlavor('TypeScript', {
  programDescription: 'the program to execute',
  outputInstruction: 'Curate the program output.',
  codeDescription: "The TypeScript program to execute, following this tool's execution instructions.",
})

const TYPESCRIPT_FUNCTION_FLAVOR = buildFlavor('TypeScript', {
  programDescription: 'the BODY of an async function (erasable syntax only; top-level `await` and `return` work)',
  outputInstruction: 'Only what you print or return is program output — curate it.',
  codeDescription: 'The program: the body of an async TypeScript function.',
})

const PYTHON_FLAVOR = buildFlavor('Python', {
  programDescription: 'the program to execute',
  outputInstruction: 'Curate the program output.',
  codeDescription: "The Python program to execute, following this tool's execution instructions.",
})

export function isReplFormat(programFormat: string | undefined): boolean {
  return programFormat === 'repl' || programFormat === 'scoped-repl' || programFormat === 'script'
}

function resolveFlavor(runtime: PtcRuntimeLike | undefined): TransportFlavor {
  if (runtime?.language === 'python') return PYTHON_FLAVOR
  if (runtime?.language === 'typescript' && isReplFormat(runtime.programFormat)) return TYPESCRIPT_REPL_FLAVOR
  return TYPESCRIPT_FUNCTION_FLAVOR
}

function escalationGuidance(sandboxMode: unknown, nestedInheritance = false): string {
  if (sandboxMode === undefined) return ''
  const coverage = nestedInheritance
    ? ' A sandbox escalation approves this complete program and its nested tool calls for one execution only. Request wider access only after evidence of a denial.'
    : ' A sandbox escalation approves this complete program for one execution only. Nested tools retain their own policies and approvals. Request wider access only after evidence of a denial.'
  return coverage
    + ' Earlier effects may already have completed: inspect them before explicitly retrying. Programs are never replayed automatically.'
}

function remoteDenialGuidance(): string {
  return ' Remote-host escalation approves only bound tools on that host; this program stays in its local standing sandbox mode, so re-escalating run_code will not widen local access. Use bound remote tools or ask the user to switch the session permission mode instead. Earlier effects may already have completed: inspect them before explicitly retrying. Programs are never replayed automatically.'
}

function denialGuidanceFor(host: unknown, sandboxMode: unknown, nestedInheritance: boolean): string {
  return host !== undefined ? remoteDenialGuidance() : escalationGuidance(sandboxMode, nestedInheritance)
}

function buildTransportDescription(runtime: PtcRuntimeLike | undefined, nestedInheritance = false): string {
  const flavor = resolveFlavor(runtime)
  const instructions = typeof runtime?.executionInstructions === 'string' && runtime.executionInstructions.length > 0
    ? ` ${runtime.executionInstructions}`
    : ''
  return flavor.description
    + instructions
    + " Every call must include a non-empty `code` program; `description` and `timeoutMs` are optional metadata and never a substitute."
    + " Each program starts in the Session's current directory. Running programs keep their initial directory."
    + escalationGuidance(runtime?.sandboxMode, nestedInheritance)
}

function buildTransportParameters(runtime: PtcRuntimeLike | undefined): Record<string, unknown> {
  const flavor = resolveFlavor(runtime)
  const timeoutDescription = runtime?.timeout !== undefined
    ? `Positive elapsed-time budget in milliseconds, including nested tool and approval waits. Default ${String(runtime.timeout.defaultMs)}; capped at ${String(runtime.timeout.maxMs)}. Set a larger budget up front for long builds/tests rather than polling. Zero does not disable the deadline.`
    : 'Positive elapsed-time budget in milliseconds, capped by the runtime maximum. Set a larger budget up front for long builds/tests rather than polling.'
  const properties: Record<string, unknown> = {
    code: { type: 'string', description: flavor.codeDescription },
    description: { type: 'string', description: DESCRIPTION_PARAM_DESCRIPTION },
    timeoutMs: { type: 'number', description: timeoutDescription },
  }
  if (runtime?.sandboxMode !== undefined) {
    properties['sandbox_permissions'] = {
      type: 'string',
      enum: [...ESCALATION_TARGETS],
      description: 'Wider sandbox mode for this complete program execution; requires justification and approval.',
    }
    properties['justification'] = {
      type: 'string',
      description: 'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user’s current request.',
    }
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['code'],
    properties,
  }
}

export function createTransportDefinition(host: CodemodeHost, rules: CodemodeRules) {
  const runToolName = rules.options.runToolName
  const inspections = new WeakMap<object, { readonly blocks: readonly unknown[]; readonly appendToError?: boolean }>()
  const structuredOutputs = new WeakMap<object, readonly PtcOutputBlock[]>()
  const outputDenialGuidance = new WeakMap<object, string>()
  const omissions = new WeakMap<object, OmissionState>()
  const nestedInheritance = (): boolean => {
    try {
      return host.supportsExecutionModeScope?.() === true
    } catch {
      return false
    }
  }
  const definition = {
    name: runToolName,
    environment: 'bound' as const,
    host: 'bound' as const,
    description: buildTransportDescription(undefined),
    parameters: buildTransportParameters(undefined),
    timeoutMs: TRANSPORT_TOOL_TIMEOUT_MS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['logs'],
        properties: {
          logs: { type: 'array', items: { type: 'string' } },
          result: {},
          outputTruncated: { type: 'boolean' },
          sandbox: {
            type: 'object',
            additionalProperties: false,
            required: ['mode', 'denied'],
            properties: {
              mode: { type: 'string' },
              denied: { type: 'boolean' },
              enforcement: { type: 'string', enum: ['full', 'partial'] },
            },
          },
        },
      },
      render: (_args: unknown, value: TransportOutput) => {
        const structured = typeof value === 'object' && value !== null ? structuredOutputs.get(value) : undefined
        if (structured !== undefined) {
          return renderStructuredOutputBlocks(
            structured,
            value.result,
            value.sandbox,
            host.runtime()?.sandboxMode,
            runToolName,
            value.outputTruncated,
            nestedInheritance(),
            undefined,
            outputDenialGuidance.get(value),
          )
        }
        const logs = (value.logs ?? []).join('\n')
        const rendered = value.result === undefined ? '' : renderProgramValue(value.result)
        const parts = [logs, rendered].filter((part) => part.length > 0)
        if (value.outputTruncated === true) {
          parts.push(OUTPUT_TRUNCATED_NOTICE)
        }
        if (value.sandbox?.enforcement === 'partial') {
          parts.push('File sandbox enforcement is partial on this host.')
        }
        if (value.sandbox?.denied === true) {
          parts.push('The ' + value.sandbox.mode + ' file sandbox denied an operation.'
            + (outputDenialGuidance.get(value)
              ?? denialGuidanceFor(undefined, host.runtime()?.sandboxMode, nestedInheritance())))
        }
        return [{ type: 'text', text: parts.length > 0 ? parts.join('\n') : '(' + runToolName + ' completed with no output)' }]
      },
      presentationMeta: () => {
        const language = host.runtime()?.language === 'python' ? 'python' : 'typescript'
        return { language }
      },
    },
    projectContent(exec: unknown, toolResult: unknown) {
      if (typeof exec !== 'object' || exec === null) return undefined
      const inspection = inspections.get(exec)
      if (inspection === undefined) return undefined
      inspections.delete(exec)
      if (inspection.appendToError === true) {
        const existing = typeof toolResult === 'object' && toolResult !== null && Array.isArray((toolResult as { content?: unknown }).content)
          ? ((toolResult as { content: readonly unknown[] }).content)
          : []
        return [...existing, ...inspection.blocks]
      }
      return [...inspection.blocks]
    },
    presentCall(args: unknown) {
      const directShell = directShellCallOf(args)
      if (directShell !== undefined) {
        const command = stringOf(directShell.record['command']) ?? ''
        return {
          card: 'generic' as const,
          title: directShell.description ?? descriptionFromCode(command),
          kind: 'execute' as const,
        }
      }
      const directFile = directFileCallOf(args)
      if (directFile !== undefined) {
        return {
          card: 'generic' as const,
          title: directFile.description ?? 'Run a file tool',
          kind: 'execute' as const,
        }
      }
      // 只带元数据的调用也要在卡片上显示模型写的摘要，而不是退化成无标题。
      const metadataOnly = metadataOnlyCallOf(args)
      if (metadataOnly !== undefined) {
        return {
          card: 'generic' as const,
          title: metadataOnly.description ?? 'code program',
          kind: 'execute' as const,
        }
      }
      // 卡片标题走与执行同一条解析路径：融合参数、别名键、纯程序文本都能显示正确标题。
      try {
        const input = readArguments(args)
        return {
          card: 'generic' as const,
          title: input.description,
          kind: 'execute' as const,
          rawInput: input.code,
        }
      } catch {
        return undefined
      }
    },
    async execute(args: unknown, exec: TransportExecution): Promise<TransportOutput> {
      const omissionOwner = typeof exec.agent === 'object' && exec.agent !== null ? exec.agent : undefined
      let omissionState = omissionOwner === undefined ? undefined : omissions.get(omissionOwner)
      if (omissionOwner !== undefined && omissionState === undefined) {
        omissionState = { count: 0, calls: 0, recent: [] }
        omissions.set(omissionOwner, omissionState)
      }
      if (omissionState !== undefined) omissionState.calls += 1
      const callIndex = omissionState?.calls ?? 0
      const noteOmission = (error: Error): Error => {
        if (omissionState === undefined) return error
        omissionState.count += 1
        omissionState.recent = omissionState.recent.filter(index => index > callIndex - MISSING_CODE_WINDOW_CALLS)
        omissionState.recent.push(callIndex)
        if (omissionState.recent.length >= MISSING_CODE_WINDOW_ALERT) {
          error.message += ' ' + String(omissionState.recent.length)
            + ' missing-code calls within the last 10 code_run calls; stop alternating placeholders with valid calls and always include "code".'
        }
        return error
      }
      const directShell = directShellCallOf(args)
      const directFile = directShell === undefined ? directFileCallOf(args) : undefined
      const recoveredContent = directShell === undefined && directFile === undefined && contentProgramCallOf(args)
      const metadataOnly = directShell === undefined && directFile === undefined
        ? metadataOnlyCallOf(args)
        : undefined
      // 没有程序的元数据调用是参数错误：不启动运行时，也不再把 description 当成计划步骤。
      if (metadataOnly !== undefined) {
        throw noteOmission(metadataOnlyError(metadataOnly, (omissionState?.count ?? 0) + 1, runToolName))
      }
      let input: TransportInput
      try {
        if (directShell !== undefined && isToolProgram(stringOf(directShell.record['command']) ?? '')) {
          throw noteOmission(new CodemodeArgsError(
            'codemode: invalid command: tool program source belongs in "code", not "command"; '
            + 'resend the JavaScript program in "code" instead of starting a shell.',
          ))
        }
        input = directShell !== undefined
          ? readShellArguments(directShell)
          : directFile !== undefined ? readFileArguments(directFile) : readArguments(args)
      } catch (error: unknown) {
        if (error instanceof CodemodeArgsError && error.message.includes('invalid code:')) throw noteOmission(error)
        throw error
      }
      const runtime = host.runtime()
      if (runtime === undefined) {
        throw new CodemodeContextUnavailableError('codemode: no PTC runtime is mounted (ctx.ptcRuntime); the program transport is unavailable')
      }
      if (input.timeoutMs !== undefined && runtime.timeout !== undefined === false && isStrictTimeoutUnsupported(runtime)) {
        throw new CodemodeArgsError('timeoutMs is not available for this PTC runtime')
      }
      const hasRawEscalation = input.rawSandboxPermissions !== undefined || input.rawJustification !== undefined
      if (hasRawEscalation && isStrictSandboxUnsupported(runtime)) {
        throw new CodemodeArgsError('sandbox_permissions and justification are not available for this PTC runtime')
      }
      const prevalidatedEscalation = hasRawEscalation && runtime.sandboxMode !== undefined
        ? validateEscalationArgs(input.rawSandboxPermissions, input.rawJustification)
        : undefined
      await host.awaitPredecessors?.(exec.agent, exec.signal)
      const runInheritance = nestedInheritance() && exec.token !== undefined
      const catalog = host.catalog(exec.agent, exec.toolStep ?? exec.toolSet)
      // 严格匹配到 Shell 外形时才合成程序：仍走完整嵌套执行管线（策略/审批/落盘），
      // 不直接调用 host.callTool，也不把 command 当程序源码送进求值器。
      let code = input.code
      let recoveredToolName: string | undefined
      if (directShell !== undefined) {
        const shell = shellToolOf(catalog)
        if (shell === undefined) throw noteOmission(missingCodeError(directShell.record, directShell.raw))
        recoveredToolName = shell.name
        code = shellProgramFor(shell, directShell.record)
      } else if (directFile !== undefined) {
        const target = directFileToolOf(catalog, directFile)
        if (target === undefined) throw noteOmission(missingCodeError(directFile.record, directFile.raw))
        recoveredToolName = target.entry.name
        code = fileProgramFor(target.entry, target.args)
      }
      const runController = new AbortController()
      const workspaceController = new AbortController()
      let workspaceSwitch: AbortController | undefined
      const onOuterAbort = (): void => { runController.abort(exec.signal.reason) }
      if (exec.signal.aborted) runController.abort(exec.signal.reason)
      else exec.signal.addEventListener('abort', onOuterAbort, { once: true })
      const onWorkspaceAbort = (): void => {
        if (workspaceController.signal.reason instanceof WorkspaceRootChangedError) {
          workspaceSwitch = dispatchScope.getStore()
        }
        runController.abort(workspaceController.signal.reason)
      }
      workspaceController.signal.addEventListener('abort', onWorkspaceAbort, { once: true })
      const nestedSignal = markNested(runController.signal) ?? runController.signal
      const toolBaseSignal = markNested(AbortSignal.any([exec.signal, runController.signal])) ?? nestedSignal
      const programSignal = markNested(AbortSignal.any([exec.signal, runController.signal, workspaceController.signal])) ?? nestedSignal
      // 融合参数里救回来的简报先补发：模型本来就想「说完这段再跑这段」。
      if (input.narration !== undefined) await forwardNarration(host, input.narration, exec, nestedSignal)
      const owner = host.stateOwner(exec.agent)
      let maxSubCalls: number = rules.options.maxSubCalls
      let attempts = 0
      const deferredProgramImages: { readonly attachmentIds: readonly string[]; readonly content: readonly unknown[] }[] = []
      const deferredAudio = { forwarded: 0, omitted: 0 }
      const lane = createCommitLane(rules.options.maxParallelSubCalls, () => runController.signal.aborted)
      const definitions = new Map<string, CatalogEntry>()
      for (const entry of catalog) definitions.set(entry.name, entry)
      const functions = Object.create(null) as Record<string, (rawArgs: unknown) => Promise<unknown>>
      for (const entry of catalog) {
        if (entry.name === runToolName) continue
        const invoke = async (rawArgs: unknown): Promise<unknown> => {
          if (runController.signal.aborted) {
            throw new Error(runToolName + ' run is over; ' + entry.name + ' not dispatched')
          }
          const n = ++attempts
          if (n > maxSubCalls) {
            const limitErr = new ToolCallLimitExceededError(
              maxSubCalls,
              n,
              rules.options.maxSubCallsPerMinute,
              runToolName,
            )
            runController.abort(limitErr)
            throw limitErr
          }
          const { dispatched: parsed, logged: loggedArgs } = normalizeSubCallArgsPair(definitions.get(entry.name), rawArgs)
          const callId = String(exec.callId) + NESTED_CALL_ID_MARKER + String(n)
          const dispatchLog = createDispatchLog(exec.agent, {
            rootCallId: rootCallIdOf(String(exec.callId)),
            parentCallId: String(exec.callId),
            subCallId: callId,
            name: entry.name,
            arguments: loggedArgs,
          })
          const subController = new AbortController()
          const stopSubDispatch = (): void => {
            if (workspaceSwitch !== subController) subController.abort(runController.signal.reason)
          }
          runController.signal.addEventListener('abort', stopSubDispatch, { once: true })
          const subSignal = markNested(AbortSignal.any([exec.signal, subController.signal])) ?? toolBaseSignal
          return lane.schedule({
            // 并发分类在队列头部真正启动时才求值，保证前序调用的状态变更可被观察。
            classify: () => (isConcurrencySafe(definitions.get(entry.name), parsed) ? 'parallel' : 'exclusive'),
            // start 记在 lane 里而不是提交时：排队中被放弃的调用一条都不写（内核同此）。
            start() {
              dispatchLog.start()
            },
            body: async (): Promise<CallToolOutcome> => {
              try {
                return await dispatchScope.run(subController, () => host.callTool({
                  name: entry.name,
                  args: parsed,
                  callId,
                  signal: subSignal,
                  agent: exec.agent,
                  toolSet: exec.toolSet,
                  ...(exec.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
                  ...(exec.rootCallId === undefined ? {} : { rootCallId: exec.rootCallId }),
                  ...(exec.token === undefined ? {} : { token: exec.token }),
                  ...(executionHostOf(exec) === undefined ? {} : { environment: executionHostOf(exec), host: executionHostOf(exec) }),
                }))
              } finally {
                runController.signal.removeEventListener('abort', stopSubDispatch)
              }
            },
            // 提交阶段按提交顺序执行，落在会话里的副作用因此有序；结果立刻返回程序，日志由有界队列异步排空。
            commit(parked, enqueueLog): unknown {
              // body 抛错（提交被取消、approval 拒绝等）：成对收尾，否则界面留下一条永远
              // 不收尾的行。
              if (!parked.ok) {
                enqueueLog(async () => {
                  dispatchLog.settle({ error: messageOf(parked.error) })
                })
                throw parked.error
              }
              const outcome = parked.value
              const isError = outcome.error !== undefined
              let programImageValue: unknown
              if (
                !isError
                && runtime.language !== 'python'
                && typeof host.programImage === 'function'
                && Array.isArray(outcome.content)
              ) {
                const imageRefs = imageAttachmentsOf(outcome.content)
                if (imageRefs.length > 0) {
                  if (entry.name === 'read_image' || entry.name === 'cua') {
                    const imageRef = imageRefs[0]!
                    const fallbackPath = isRecord(outcome.value) && typeof outcome.value['path'] === 'string'
                      ? outcome.value['path']
                      : (isRecord(parsed) && typeof parsed['file_path'] === 'string' ? parsed['file_path'] : undefined)
                    programImageValue = host.programImage(imageRef, fallbackPath)
                    if (programImageValue !== undefined) {
                      deferredProgramImages.push({
                        attachmentIds: [imageRef.attachmentId],
                        content: outcome.content,
                      })
                    }
                  } else if (outcome.value !== undefined) {
                    try {
                      const substituted = substituteProgramImages(
                        outcome.value,
                        imageRefs,
                        (ref) => host.programImage!(ref),
                      )
                      if (substituted !== undefined) {
                        programImageValue = substituted.value
                        deferredProgramImages.push({
                          attachmentIds: substituted.substitutedIds,
                          content: outcome.content,
                        })
                      }
                    } catch {
                      // 替换失败时保持原始 value 并走下方 deferContext 兜底，不中断提交队列。
                    }
                  }
                }
              }
              const audioBlocks = !isError && Array.isArray(outcome.content) ? outcome.content.filter(isAudioBlock) : []
              const audioAllowance = Math.max(0, MAX_DEFERRED_AUDIO_PER_RUN - deferredAudio.forwarded)
              const unboundImages = !isError && programImageValue === undefined && Array.isArray(outcome.content) && hasImageBlock(outcome.content)
              const needsImageContext = (workspaceSwitch === subController && Array.isArray(outcome.content) && outcome.content.length > 0) || unboundImages
              let audioForwarded = 0
              if (needsImageContext && Array.isArray(outcome.content)) {
                const filtered = limitAudioOccurrences(outcome.content, audioAllowance, true)
                const deferredMsg = host.createImageContext?.(filtered.content)
                if (deferredMsg !== undefined && typeof exec.deferContext === 'function') {
                  exec.deferContext(deferredMsg)
                  audioForwarded = filtered.audioCount
                }
              } else if (!needsImageContext && audioAllowance > 0 && Array.isArray(outcome.content)) {
                const filtered = limitAudioOccurrences(outcome.content, audioAllowance, false)
                if (filtered.audioCount > 0 && filtered.content.length > 0) {
                  const createAudioContext = host.createAudioContext ?? host.createImageContext
                  const audioMsg = createAudioContext?.(filtered.content)
                  if (audioMsg !== undefined && typeof exec.deferContext === 'function') {
                    exec.deferContext(audioMsg)
                    audioForwarded = filtered.audioCount
                  }
                }
              }
              deferredAudio.forwarded += audioForwarded
              deferredAudio.omitted += audioBlocks.length - audioForwarded
              if (Array.isArray(outcome.additionalContexts)) {
                for (const contextMsg of outcome.additionalContexts) {
                  exec.deferContext?.(contextMsg)
                }
              }
              if (!isError && outcome.concluded === true) {
                exec.concludeTurn?.()
              }
              enqueueLog(async () => {
                const content = await shapeDispatchContent(host, {
                  agent: exec.agent,
                  name: entry.name,
                  arguments: loggedArgs,
                  isError,
                  content: clipContent(outcome.content),
                })
                dispatchLog.settle({ ...outcome, content })
              })
              if (runController.signal.aborted) {
                if (workspaceController.signal.reason instanceof WorkspaceRootChangedError) {
                  throw workspaceController.signal.reason
                }
                throw new Error(runToolName + ' run is over; ' + entry.name + ' result discarded')
              }
              if (outcome.error !== undefined) throw new Error(outcome.error)
              if (programImageValue !== undefined) return programImageValue
              const rawValue = outcome.value !== undefined ? outcome.value : outcome.text ?? null
              if (
                rawValue !== null
                && typeof rawValue === 'object'
                && Array.isArray(outcome.content)
                && outcome.content.length > 0
                && outcome.content.every(isTextContentBlock)
                && typeof host.inspectableValue === 'function'
              ) {
                const renderedText = outcome.content.map((block) => block.text).join('\n')
                const wrapped = host.inspectableValue(rawValue, renderedText)
                if (wrapped !== undefined) return wrapped
              }
              return rawValue
            },
            abandon(): never {
              runController.signal.removeEventListener('abort', stopSubDispatch)
              throw new Error(runToolName + ' run is over; ' + entry.name + ' tool call abandoned')
            },
          })
        }
        Object.defineProperty(functions, entry.name, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: invoke,
        })
      }

      try {
        let approvedEscalatedMode: EscalationTargetMode | undefined
        let releaseExecutionMode: (() => void) | undefined
        let scopedRegistrationAttempted = false
        let lastRunEscalated = false
        let untrackRun: () => void = host.trackRun?.({
          agent: exec.agent,
          controller: runController,
          workspaceController,
          signal: programSignal,
        }) ?? (() => {})
        const sanitizedCode = sanitizeReplTopLevelReturn(code, runtime.programFormat, runtime.language)
        const attempt = async (): Promise<PtcRunResultLike> => {
          deferredProgramImages.length = 0
          const parentToken = parentTokenOf(exec.parent)
          const authority = await host.runAuthority?.(exec.agent, programSignal, parentToken)
          const standingPolicy = authority?.sandboxPolicy
          const standingMode = modeOfPolicy(standingPolicy)
          const standingRoot = workspaceRootOfPolicy(standingPolicy)
          if (standingMode !== undefined || standingRoot !== undefined) {
            untrackRun = host.trackRun?.({
              agent: exec.agent,
              controller: runController,
              workspaceController,
              signal: programSignal,
              ...(standingMode === undefined ? {} : { mode: standingMode }),
              ...(standingRoot === undefined ? {} : { workspaceRoot: standingRoot }),
            }) ?? untrackRun
          }
          // Execution-token overrides let nested tools resolve the approved mode without re-prompting;
          // without host support, standingPolicy stays the session policy and every child checks its own policy.
          const scopedModes = authority?.supportsExecutionModeScope === true
            && typeof host.registerExecutionMode === 'function'
            && exec.token !== undefined
          let effectivePolicy = scopedModes ? (authority?.effectiveSandboxPolicy ?? standingPolicy) : standingPolicy
          if (hasRawEscalation) {
            if (standingPolicy === undefined || typeof host.escalateSandbox !== 'function') {
              throw new CodemodeArgsError('sandbox_permissions and justification are not available for this PTC runtime')
            }
            const escalation = prevalidatedEscalation ?? validateEscalationArgs(input.rawSandboxPermissions, input.rawJustification)
            if (escalation.sandboxPermissions !== undefined && escalation.justification !== undefined) {
              if (approvedEscalatedMode === undefined) {
                const nextPolicy = await host.escalateSandbox({
                  requestedMode: escalation.sandboxPermissions,
                  justification: escalation.justification,
                  standingPolicy: effectivePolicy,
                  ...(exec.host === undefined ? {} : { host: exec.host }),
                  agent: exec.agent,
                  callId: String(exec.callId),
                  toolName: runToolName,
                  signal: nestedSignal,
                })
                effectivePolicy = nextPolicy
                approvedEscalatedMode = modeOfPolicy(nextPolicy) as EscalationTargetMode | undefined
              } else if (typeof effectivePolicy === 'object' && effectivePolicy !== null) {
                effectivePolicy = { ...(effectivePolicy as Record<string, unknown>), mode: approvedEscalatedMode }
              }
            }
          }
          // Remote `exec.host` escalation approves bound remote tools only: the local runtime
          // keeps the session standing policy and `stateOwner`, while `exec.token` above still
          // carries `effectivePolicy` (callPolicy) so remote child tools inherit the grant.
          const runtimePolicy = exec.host === undefined ? effectivePolicy : standingPolicy
          const escalated = runtimePolicy !== undefined && modeOfPolicy(runtimePolicy) !== standingMode
          // Keep one override per outer run across retained-policy retries; children reference this call's token.
          if (!scopedRegistrationAttempted && scopedModes && exec.token !== undefined) {
            scopedRegistrationAttempted = true
            const runEffectiveMode = modeOfPolicy(effectivePolicy)
            const scopedMode = runEffectiveMode !== undefined && runEffectiveMode !== standingMode
              ? runEffectiveMode
              : undefined
            if (scopedMode !== undefined) {
              releaseExecutionMode = host.registerExecutionMode!(exec.token, scopedMode)
            }
          }
          const runMode = standingMode ?? modeOfPolicy(effectivePolicy)
          const runRoot = standingRoot ?? workspaceRootOfPolicy(effectivePolicy)
          lastRunEscalated = escalated
          if (runMode !== undefined || runRoot !== undefined) {
            untrackRun = host.trackRun?.({
              agent: exec.agent,
              controller: runController,
              workspaceController,
              signal: programSignal,
              ...(runMode === undefined ? {} : { mode: runMode }),
              ...(runRoot === undefined ? {} : { workspaceRoot: runRoot }),
            }) ?? untrackRun
          }
          const timeoutMs = input.timeoutMs ?? (ADVISOR_CALL_PATTERN.test(sanitizedCode) ? ADVISOR_TOOL_TIMEOUT_MS : undefined)
          const request: PtcRunRequestLike = {
            program: sanitizedCode,
            bindings: [{
              global: 'tools',
              functions,
              errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
            }],
            ...(escalated ? {} : { stateOwner: owner }),
            ...(authority?.cwd === undefined ? {} : { cwd: authority.cwd }),
            ...(runtimePolicy === undefined ? {} : { sandboxPolicy: runtimePolicy }),
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            signal: programSignal,
          }
          const spec = typeof runtime.resolve === 'function' ? runtime.resolve(request) : request
          maxSubCalls = resolveSubCallBudget(spec, rules)
          // Re-read catalog after `runAuthority` so scoped pipeline readiness is settled before schema projection.
          const runCatalog = runtime.sandboxMode !== undefined
            ? host.catalog(exec.agent, exec.toolStep ?? exec.toolSet)
            : catalog
          // 快照只在这一段里可见：程序内的检索与绑定读同一份清单。
          return await catalogScope.run(runCatalog, () => runtime.run(spec))
        }

        let result: PtcRunResultLike
        try {
          try {
            result = await attempt()
          } catch (error: unknown) {
            // 常驻环境拒绝换策略时（会话切了沙盒模式），释放后按新策略重跑一次。
            if (!isRetainedPolicyChange(error)) {
              rethrowClassifiedRunError(error, exec.signal, runtime)
            }
            await host.releaseOwner(owner)
            // 重跑会重建常驻环境，owner 必须重新登记，否则新环境没人释放。
            host.stateOwner(exec.agent)
            try {
              result = await attempt()
            } catch (retryError: unknown) {
              rethrowClassifiedRunError(retryError, exec.signal, runtime)
            }
          }
        } finally {
          workspaceController.signal.removeEventListener('abort', onWorkspaceAbort)
          runController.abort(runToolName + ' settled')
          try {
            // Drain first: sub-calls still in flight when runtime.run settles must keep the granted mode.
            await lane.drain()
            if (!lastRunEscalated && workspaceController.signal.reason instanceof WorkspaceRootChangedError) {
              await host.releaseOwner(owner)
            }
          } finally {
            try {
              releaseExecutionMode?.()
            } catch {
            }
            untrackRun()
          }
        }

        const hasStructuredOutput = Array.isArray(result.output)
        const outputBlocks: readonly PtcOutputBlock[] = hasStructuredOutput ? result.output! : []
        const hasImages = outputBlocks.some((block) => block.type === 'image')
        // 兜底未被 `inspect(img)` 显式消费的 `PtcImage`：自动通过 `deferContext` 补发，杜绝模型漏写 `inspect` 时丢图。
        if (deferredProgramImages.length > 0) {
          const inspectedIds = new Set<string>()
          for (const block of outputBlocks) {
            if (block.type === 'image' && isImageAttachmentRefLike(block.attachment)) {
              inspectedIds.add(block.attachment.attachmentId)
            }
          }
          for (const pending of deferredProgramImages) {
            if (pending.attachmentIds.length > 0 && pending.attachmentIds.every((id) => inspectedIds.has(id))) continue
            const imageMsg = host.createImageContext?.(withoutAudioBlocks(pending.content))
            if (imageMsg !== undefined) exec.deferContext?.(imageMsg)
          }
        }

        if (deferredAudio.omitted > 0 && !exec.signal.aborted) {
          const createAudioContext = host.createAudioContext ?? host.createImageContext
          const notice = createAudioContext?.(audioDeferralNotice(deferredAudio.forwarded, deferredAudio.omitted))
          if (notice !== undefined) exec.deferContext?.(notice)
        }

        if (result.error !== undefined) {
          const limitError = runController.signal.reason instanceof ToolCallLimitExceededError
            ? runController.signal.reason
            : undefined
          const truncation = result.outputTruncated === true ? '\nOutput was truncated.' : ''
          if (result.error.kind === 'abort' && exec.signal.aborted && limitError === undefined) {
            const message = (runtime.retainsState ? `tool call aborted: ${result.error.message}` : 'tool call aborted')
              + truncation
            const abortError = new HarnessError(message, 'ABORTED')
            abortError.name = 'AbortError'
            throw abortError
          }
          if (hasImages && typeof exec === 'object' && exec !== null) {
            inspections.set(exec, {
              blocks: renderFailureOutputBlocks(outputBlocks),
              appendToError: true,
            })
          }
          const capturedLogs = extractCapturedErrorText(result, hasImages)
          const logsText = capturedLogs.length > 0
            ? '\nCaptured output:\n' + capturedLogs
            : ''
          const sandboxText = result.sandbox === undefined
            ? ''
            : '\nFile sandbox: ' + result.sandbox.mode
              + (result.sandbox.enforcement === undefined ? '' : '; enforcement: ' + result.sandbox.enforcement)
              + (result.sandbox.denied ? '; operation denied' : '') + '.'
          const hint = result.sandbox?.denied ? denialGuidanceFor(exec.host, runtime.sandboxMode, runInheritance) : ''
          const detail = workspaceController.signal.reason instanceof WorkspaceRootChangedError
            ? workspaceController.signal.reason.message
            : result.error.message
          const failureText = limitError === undefined || limitError.message === detail
            ? detail
            : `${limitError.message}\n${detail}`
          const errorHint = result.sandbox?.denied
            ? ''
            : actionableProgramErrorHint(failureText, {
                kind: result.error.kind,
                language: runtime.language,
                programFormat: runtime.programFormat,
                timeoutMaxMs: runtime.timeout?.maxMs,
                shellTools: availableShellToolNames(catalog),
              })
          throw new CodeRunFailedError('program failed (' + result.error.kind + '): ' + failureText + logsText + sandboxText + hint + errorHint + truncation)
        }
        const logs = extractLogsList(result)
        const recoveryNotice = recoveredToolName !== undefined
          ? '[codemode] executed as ' + recoveredToolName + '; next time put the program in "code"'
          : recoveredContent
            ? '[codemode] executed "content" as program source; next time put the program in "code"'
            : undefined
        if (recoveryNotice !== undefined) logs.unshift(recoveryNotice)
        // 新代 scoped-repl 若已产生显式 output（inspect / stdout / 图片），不再回传末尾隐式完成值，
        // 避免末尾赋值语句（如状态缓存）重复输出或将巨型对象打入上下文；空 output 时保留完成值直出。
        const effectiveValue = hasStructuredOutput && hasExplicitOutputBlocks(outputBlocks)
          ? undefined
          : result.value
        const output: TransportOutput = {
          logs,
          ...(effectiveValue === undefined ? {} : { result: effectiveValue }),
          ...(result.outputTruncated === true ? { outputTruncated: true } : {}),
          ...(result.sandbox === undefined
            ? {}
            : {
                sandbox: {
                  mode: result.sandbox.mode,
                  denied: result.sandbox.denied,
                  ...(result.sandbox.enforcement === undefined ? {} : { enforcement: result.sandbox.enforcement }),
                },
              }),
        }
        outputDenialGuidance.set(output, output.sandbox?.denied === true
          ? denialGuidanceFor(exec.host, runtime.sandboxMode, runInheritance)
          : '')
        if (hasStructuredOutput) {
          structuredOutputs.set(output, outputBlocks)
          if (hasImages && typeof exec === 'object' && exec !== null) {
            inspections.set(exec, {
              blocks: renderStructuredOutputBlocks(
                outputBlocks,
                effectiveValue,
                output.sandbox,
                runtime.sandboxMode,
                runToolName,
                output.outputTruncated,
                runInheritance,
                exec.host,
              ),
            })
          }
        }
        return output
      } finally {
        exec.signal.removeEventListener('abort', onOuterAbort)
      }
    },
  }

  Object.defineProperty(definition, 'description', {
    enumerable: true,
    configurable: true,
    get: () => buildTransportDescription(safeRuntime(host), nestedInheritance()),
  })
  Object.defineProperty(definition, 'parameters', {
    enumerable: true,
    configurable: true,
    get: () => buildTransportParameters(safeRuntime(host)),
  })

  return definition
}

function safeRuntime(host: CodemodeHost): PtcRuntimeLike | undefined {
  try {
    return host.runtime()
  } catch {
    return undefined
  }
}

function isStrictTimeoutUnsupported(runtime: PtcRuntimeLike): boolean {
  return Object.prototype.hasOwnProperty.call(runtime, 'timeout') && runtime.timeout === undefined
}

function isStrictSandboxUnsupported(runtime: PtcRuntimeLike): boolean {
  return runtime.language === 'python'
    || (Object.prototype.hasOwnProperty.call(runtime, 'sandboxMode') && runtime.sandboxMode === undefined)
}

function rethrowClassifiedRunError(error: unknown, execSignal: AbortSignal, runtime: PtcRuntimeLike): never {
  if (error instanceof HarnessError) throw error
  if (execSignal.aborted) {
    const message = runtime.retainsState ? `tool call aborted: ${messageOf(error)}` : 'tool call aborted'
    const abortError = new HarnessError(message, 'ABORTED')
    abortError.name = 'AbortError'
    throw abortError
  }
  throw new CodeRunFailedError('code run failed: ' + messageOf(error), { cause: error })
}

function hasExplicitOutputBlocks(blocks: readonly PtcOutputBlock[]): boolean {
  return blocks.some((block) =>
    block.type === 'image' || (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0),
  )
}

function modeOfPolicy(policy: unknown): string | undefined {
  if (typeof policy !== 'object' || policy === null) return undefined
  const mode = (policy as { mode?: unknown }).mode
  return typeof mode === 'string' ? mode : undefined
}

function parentTokenOf(parent: unknown): unknown {
  if (typeof parent !== 'object' || parent === null) return undefined
  return (parent as { readonly token?: unknown }).token
}

function workspaceRootOfPolicy(policy: unknown): string | undefined {
  if (typeof policy !== 'object' || policy === null) return undefined
  const root = (policy as { workspaceRoot?: unknown }).workspaceRoot
  return typeof root === 'string' && root.length > 0 ? root : undefined
}

function hasImageBlock(content: readonly unknown[]): boolean {
  return content.some((block) => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'image')
}

function isAudioBlock(block: unknown): boolean {
  return typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'audio'
}

function isImageBlock(block: unknown): boolean {
  return typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'image'
}

function withoutAudioBlocks(content: readonly unknown[]): readonly unknown[] {
  return content.filter((block) => !isAudioBlock(block))
}

/** Count allowed clips by occurrence, not object identity; tools may repeat one block reference. */
function limitAudioOccurrences(
  content: readonly unknown[],
  maxAudio: number,
  includeImages: boolean,
): { readonly content: readonly unknown[]; readonly audioCount: number } {
  let audioCount = 0
  const kept = content.filter((block) => {
    if (isAudioBlock(block)) {
      if (audioCount >= maxAudio) return false
      audioCount += 1
      return true
    }
    return includeImages || !isImageBlock(block)
  })
  return { content: kept, audioCount }
}

function audioDeferralNotice(forwarded: number, omitted: number): readonly unknown[] {
  return [{
    type: 'text',
    text: `Audio forwarding limit: this code run returned ${forwarded + omitted} audio clips. ${forwarded} were attached to model context and ${omitted} were omitted to avoid a large prompt and slow first output. Request the omitted audio in a later step with shorter clips.`,
  }]
}

function imageAttachmentsOf(content: readonly unknown[]): PtcImageAttachmentRefLike[] {
  const refs: PtcImageAttachmentRefLike[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { readonly type?: unknown; readonly attachment?: unknown }
    if (record.type === 'image' && isImageAttachmentRefLike(record.attachment)) {
      refs.push(record.attachment)
    }
  }
  return refs
}

function isTextContentBlock(block: unknown): block is { readonly type: 'text'; readonly text: string } {
  return typeof block === 'object' && block !== null
    && (block as { readonly type?: unknown }).type === 'text'
    && typeof (block as { readonly text?: unknown }).text === 'string'
}

function extractLogsList(result: PtcRunResultLike): string[] {
  if (Array.isArray(result.logs)) return [...result.logs]
  if (!Array.isArray(result.output)) return []
  const logs: string[] = []
  for (const block of result.output) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const trimmed = block.text.endsWith('\n') ? block.text.slice(0, -1) : block.text
    if (trimmed.length > 0) logs.push(trimmed)
  }
  return logs
}

function extractCapturedErrorText(result: PtcRunResultLike, hasImages: boolean): string {
  if (hasImages) return ''
  if (Array.isArray(result.logs) && result.logs.length > 0) {
    return result.logs.join('\n')
  }
  if (!Array.isArray(result.output) || result.output.length === 0) return ''
  const joined = result.output
    .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
  return joined.endsWith('\n') ? joined.slice(0, -1) : joined
}

function renderStructuredOutputBlocks(
  blocks: readonly PtcOutputBlock[],
  resultValue: unknown,
  sandbox: PtcSandboxSummary | undefined,
  sandboxMode: unknown,
  runToolName: string,
  outputTruncated?: boolean,
  nestedInheritance = false,
  execHost?: unknown,
  denialGuidanceOverride?: string,
): { readonly type: string; readonly [key: string]: unknown }[] {
  const out: { readonly type: string; readonly [key: string]: unknown }[] = []
  let pendingText = ''
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      pendingText += block.text
    } else if (block.type === 'image' && block.attachment !== undefined) {
      if (pendingText.length > 0) {
        out.push({ type: 'text', text: pendingText })
        pendingText = ''
      }
      out.push({ type: 'image', attachment: block.attachment })
    }
  }
  const renderedValue = !hasExplicitOutputBlocks(blocks) && resultValue !== undefined
    ? renderProgramValue(resultValue)
    : ''
  if (renderedValue.length > 0) {
    pendingText = pendingText.length === 0
      ? renderedValue
      : (pendingText.endsWith('\n') ? pendingText + renderedValue : pendingText + '\n' + renderedValue)
  }
  const notes: string[] = []
  if (outputTruncated === true) {
    notes.push(OUTPUT_TRUNCATED_NOTICE)
  }
  if (sandbox?.enforcement === 'partial') {
    notes.push('File sandbox enforcement is partial on this host.')
  }
  if (sandbox?.denied === true) {
    notes.push('The ' + sandbox.mode + ' file sandbox denied an operation.'
      + (denialGuidanceOverride ?? denialGuidanceFor(execHost, sandboxMode, nestedInheritance)))
  }
  if (notes.length > 0) {
    const noteText = notes.join('\n')
    pendingText = pendingText.length === 0
      ? noteText
      : (pendingText.endsWith('\n') ? pendingText + noteText : pendingText + '\n' + noteText)
  }
  if (out.length === 0 && pendingText.endsWith('\n')) {
    pendingText = pendingText.slice(0, -1)
  }
  if (pendingText.length > 0) {
    out.push({ type: 'text', text: pendingText })
  }
  if (out.length === 0) {
    return [{ type: 'text', text: '(' + runToolName + ' completed with no output)' }]
  }
  return out
}

function renderFailureOutputBlocks(
  blocks: readonly PtcOutputBlock[],
): { readonly type: string; readonly [key: string]: unknown }[] {
  const out: { readonly type: string; readonly [key: string]: unknown }[] = []
  let pendingText = ''
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      pendingText += block.text
    } else if (block.type === 'image' && block.attachment !== undefined) {
      if (pendingText.length > 0) {
        out.push({ type: 'text', text: pendingText })
        pendingText = ''
      }
      out.push({ type: 'image', attachment: block.attachment })
    }
  }
  if (pendingText.length > 0) {
    out.push({ type: 'text', text: pendingText })
  }
  return out
}

function resolveSubCallBudget(spec: PtcRunRequestLike, rules: CodemodeRules): number {
  if (rules.options.explicitMaxSubCalls) return rules.options.maxSubCalls
  if (spec.timeoutMs === null) return Infinity
  if (typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0) {
    return Math.max(1, Math.floor((spec.timeoutMs / 60_000) * rules.options.maxSubCallsPerMinute))
  }
  return rules.options.maxSubCalls
}

export interface TransportExecution {
  readonly callId: string
  readonly signal: AbortSignal
  readonly agent?: unknown
  readonly toolSet?: unknown
  readonly toolStep?: unknown
  readonly rootCallId?: unknown
  readonly token?: unknown
  readonly parent?: unknown
  readonly environment?: unknown
  readonly host?: unknown
  deferContext?(message: unknown): void
  concludeTurn?(): void
}

interface DispatchLog {
  start(): void
  settle(outcome: CallToolOutcome): void
}

const NO_DISPATCH_LOG: DispatchLog = Object.freeze({ start() {}, settle() {} })

interface DispatchLogEntry {
  readonly rootCallId: string
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
  readonly arguments: unknown
}

const DISPATCH_LOG_TEXT_LIMIT = 8000

function createDispatchLog(agent: unknown, entry: DispatchLogEntry): DispatchLog {
  const session = typeof agent === 'object' && agent !== null
    ? (agent as { session?: { append?: (type: string, data: unknown) => void } }).session
    : undefined
  const append = session?.append
  if (typeof append !== 'function') return NO_DISPATCH_LOG
  const base = {
    rootCallId: entry.rootCallId,
    parentCallId: entry.parentCallId,
    subCallId: entry.subCallId,
    name: entry.name,
    arguments: entry.arguments,
  }
  const write = (type: string, data: unknown): void => {
    try {
      append.call(session, type, data)
    } catch {
      // 老代没有这两种事件类型：静默降级为「没有回放」。
    }
  }
  return {
    start() {
      write('tool/ptc-dispatch-start', { ...base })
    },
    settle(outcome) {
      write('tool/ptc-dispatch', {
        ...base,
        isError: outcome.error !== undefined,
        // 内容块由提交车道先裁剪、再过 `tools/ptc-dispatch-log` 瀑布，这里写的就是最终那份。
        content: Array.isArray(outcome.content) ? outcome.content : [],
        ...(outcome.meta === undefined ? {} : { meta: outcome.meta }),
        ...(outcome.errorInfo === undefined ? {} : { error: outcome.errorInfo }),
      })
    },
  }
}

function clipContent(content: readonly unknown[] | undefined): readonly unknown[] {
  if (content === undefined) return []
  return content.map((block) => {
    if (typeof block !== 'object' || block === null) return block
    const record = block as Record<string, unknown>
    const text = record['text']
    if (typeof text !== 'string' || text.length <= DISPATCH_LOG_TEXT_LIMIT) return block
    return { ...record, text: text.slice(0, DISPATCH_LOG_TEXT_LIMIT) + '…[truncated in dispatch log]' }
  })
}

function rootCallIdOf(callId: string): string {
  const at = callId.indexOf(NESTED_CALL_ID_MARKER)
  return at > 0 ? callId.slice(0, at) : callId
}

function isRetainedPolicyChange(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('release the retained environment before changing its sandbox policy')
}

export function validateEscalationArgs(
  sandboxPermissions: unknown,
  justification: unknown,
): { sandboxPermissions?: EscalationTargetMode; justification?: string } {
  if (sandboxPermissions !== undefined && justification === undefined) {
    throw new SandboxEscalationError('invalid escalation: sandbox_permissions requires a justification', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  }
  if (justification !== undefined && sandboxPermissions === undefined) {
    throw new SandboxEscalationError('invalid escalation: justification is only valid together with sandbox_permissions', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  }
  if (sandboxPermissions === undefined && justification === undefined) {
    return {}
  }
  if (typeof sandboxPermissions !== 'string' || !(ESCALATION_TARGETS as readonly string[]).includes(sandboxPermissions)) {
    throw new SandboxEscalationError('invalid sandbox_permissions: expected "workspace-write" or "danger-full-access"', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  }
  if (typeof justification !== 'string' || justification.trim().length === 0) {
    throw new SandboxEscalationError('invalid justification: expected a non-empty sentence', 'SANDBOX_ESCALATION_INVALID_ARGUMENT')
  }
  return {
    sandboxPermissions: sandboxPermissions as EscalationTargetMode,
    justification,
  }
}

const CODE_KEYS: readonly string[] = Object.freeze([
  'code', 'program', 'source', 'script', 'code_run', 'codecode', 'program_source', 'programSource',
])

const SHELL_ARG_KEYS: ReadonlySet<string> = new Set([
  'command',
  'workdir', 'cwd', 'workingDirectory', 'working_directory',
  'timeoutMs', 'timeout_ms',
  'run_in_background', 'runInBackground',
  'description', 'desc', 'summary',
])

const SHELL_TOOL_NAMES: readonly string[] = Object.freeze(['win_bash', 'bash', 'pwsh'])

const FILE_ARG_KEYS: ReadonlySet<string> = new Set([
  'file_path', 'path', 'pattern', 'include',
  'old_string', 'new_string', 'content', 'input',
])

const FILE_TOOL_NAMES: readonly string[] = Object.freeze([
  'edit', 'write', 'read', 'read_image', 'apply_patch', 'grep', 'glob',
])

const DIRECT_META_KEYS: ReadonlySet<string> = new Set(['description', 'desc', 'summary'])

const NARRATION_TITLE_KEY = 'title'

const NARRATION_MESSAGE_KEY = 'message'

const METADATA_ONLY_KEYS: ReadonlySet<string> = new Set([
  'description', 'desc', 'summary', 'timeoutMs', 'timeout_ms',
])
const MAX_PLACEHOLDER_VALUE_CHARS = 80
const MISSING_CODE_WINDOW_CALLS = 10
const MISSING_CODE_WINDOW_ALERT = 3

const RAW_EXCERPT_LIMIT = 120

interface Narration {
  readonly title: string
  readonly message: string
}

type ArgumentsOrigin = 'object' | 'json' | 'fused' | 'spliced' | 'bare'

interface ParsedArguments {
  readonly record: Record<string, unknown>
  readonly narration?: Narration
  readonly origin: ArgumentsOrigin
  readonly raw: string
}

interface TransportInput {
  code: string
  description: string
  timeoutMs?: number
  rawSandboxPermissions?: unknown
  rawJustification?: unknown
  narration?: Narration
}

interface DirectShellCall {
  readonly record: Record<string, unknown>
  readonly description?: string
  readonly raw: string
}

interface DirectFileCall {
  readonly record: Record<string, unknown>
  readonly description?: string
  readonly raw: string
  readonly narration?: Narration
}

interface MetadataOnlyCall {
  readonly description?: string
  readonly timeoutMs?: number
  readonly keys: readonly string[]
}

interface OmissionState {
  count: number
  calls: number
  recent: number[]
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function topLevelJsonObjects(text: string): string[] {
  const fragments: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (ch !== '}') continue
    if (depth === 0) continue
    depth -= 1
    if (depth === 0 && start >= 0) {
      fragments.push(text.slice(start, index + 1))
      start = -1
    }
  }
  return fragments
}

function codeOf(record: Record<string, unknown>): string | undefined {
  for (const key of CODE_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  const content = record['content']
  if (
    typeof content === 'string'
    && content.trim().length > 0
    && looksLikeProgram(content)
    && /\b(?:tools\.|await\s|inspect\s*\(|return\b|const\b|let\b|import\s)/.test(content)
  ) {
    return content
  }
  return undefined
}

function narrationOf(record: Record<string, unknown>): Narration | undefined {
  const title = stringOf(record[NARRATION_TITLE_KEY])
  const message = stringOf(record[NARRATION_MESSAGE_KEY])
  if (title === undefined && message === undefined) return undefined
  const lead = title ?? message!.slice(0, 40)
  return { title: lead, message: message ?? title! }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function excerpt(text: string): string {
  const flat = text.replace(/[\r\n]+/g, '⏎').replace(/\s+/g, ' ').trim()
  return flat.length <= RAW_EXCERPT_LIMIT ? flat : flat.slice(0, RAW_EXCERPT_LIMIT) + '…'
}

function invalidArgumentsError(args: unknown, raw: string, keys?: readonly string[]): Error {
  const head = 'codemode: invalid arguments: expected an object with "code" and "description"'
  if (args === null) return new CodemodeArgsError(head + ' (received null)')
  if (typeof args !== 'string') return new CodemodeArgsError(head + ' (received ' + typeof args + ')')
  if (keys !== undefined && keys.length > 0) return new CodemodeArgsError(head + ' (received keys: ' + keys.join(', ') + ')')
  if (raw.trim().length === 0) return new CodemodeArgsError(head + ' (received an empty string)')
  return new CodemodeArgsError(head + ' (received a string that is not a JSON object: ' + excerpt(raw) + ')')
}

function missingCodeError(record: Record<string, unknown>, raw: string): Error {
  const keys = Object.keys(record)
  const note = keys.length === 0
    ? ''
    : ' (received keys: ' + keys.join(', ')
      + (raw.trim().length > 0 ? '; raw: ' + excerpt(raw) : '')
      + '; pass program source in "code")'
  return new CodemodeArgsError('codemode: invalid code: expected a non-empty string' + note)
}

function directShellCallOf(args: unknown): DirectShellCall | undefined {
  let parsed: ParsedArguments
  try {
    parsed = parseArguments(args)
  } catch {
    return undefined
  }
  const record = parsed.record
  if (codeOf(record) !== undefined) return undefined
  if (stringOf(record['command']) === undefined) return undefined
  const keys = Object.keys(record)
  if (keys.length === 0 || keys.some((key) => !SHELL_ARG_KEYS.has(key))) return undefined
  for (const key of ['workdir', 'cwd', 'workingDirectory', 'working_directory']) {
    if (record[key] !== undefined && typeof record[key] !== 'string') return undefined
  }
  for (const key of ['timeoutMs', 'timeout_ms']) {
    const value = record[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) return undefined
  }
  for (const key of ['run_in_background', 'runInBackground']) {
    if (record[key] !== undefined && typeof record[key] !== 'boolean') return undefined
  }
  const description = stringOf(record['description'])?.trim()
    ?? stringOf(record['desc'])?.trim()
    ?? stringOf(record['summary'])?.trim()
  return {
    record,
    ...description === undefined ? {} : { description },
    raw: parsed.raw,
  }
}

function availableShellToolNames(catalog: readonly CatalogEntry[]): string[] {
  return SHELL_TOOL_NAMES.filter((name) => catalog.some((entry) => entry.name === name))
}

function shellToolOf(catalog: readonly CatalogEntry[]): CatalogEntry | undefined {
  for (const name of SHELL_TOOL_NAMES) {
    const entry = catalog.find((candidate) => candidate.name === name)
    if (entry !== undefined) return entry
  }
  return undefined
}

function shellProgramFor(entry: CatalogEntry, record: Record<string, unknown>): string {
  const workdir = record['workdir'] ?? record['cwd'] ?? record['workingDirectory'] ?? record['working_directory']
  const timeoutMs = record['timeoutMs'] ?? record['timeout_ms']
  const runInBackground = record['run_in_background'] ?? record['runInBackground']
  const args: Record<string, unknown> = { command: record['command'] }
  if (workdir !== undefined) args['workdir'] = workdir
  if (timeoutMs !== undefined) args['timeoutMs'] = timeoutMs
  if (runInBackground !== undefined) args['run_in_background'] = runInBackground
  return 'return await tools.' + entry.name + '(' + JSON.stringify(args) + ')'
}

function readShellArguments(direct: DirectShellCall): TransportInput {
  const command = stringOf(direct.record['command']) ?? ''
  return {
    code: '',
    description: direct.description ?? descriptionFromCode(command),
  }
}

function directFileCallOf(args: unknown): DirectFileCall | undefined {
  let parsed: ParsedArguments
  try {
    parsed = parseArguments(args)
  } catch {
    return undefined
  }
  const record = parsed.record
  // 显式 `code` / `program` 等源码键优先；`content` 只有同时带着文件路径时才是
  // write 的正文，否则仍可能是模型把程序源码写进了 content（旧兼容路径）。
  const explicitCode = CODE_KEYS.some((key) => stringOf(record[key]) !== undefined)
  if (explicitCode) return undefined
  const fileTarget = stringOf(record['file_path']) ?? stringOf(record['path'])
  const content = stringOf(record['content'])
  if (codeOf(record) !== undefined && !(fileTarget !== undefined && content !== undefined)) return undefined
  // Shell 有独立的严格兜底；带 command 的对象不在文件工具这条线上猜。
  if (stringOf(record['command']) !== undefined) return undefined
  const keys = Object.keys(record).filter((key) => !DIRECT_META_KEYS.has(key))
  if (!keys.some((key) => FILE_ARG_KEYS.has(key))) return undefined
  const description = stringOf(record['description'])?.trim()
    ?? stringOf(record['desc'])?.trim()
    ?? stringOf(record['summary'])?.trim()
  return {
    record,
    ...description === undefined ? {} : { description },
    raw: parsed.raw,
    ...parsed.narration === undefined ? {} : { narration: parsed.narration },
  }
}

const SCHEMA_META_KEYS: ReadonlySet<string> = new Set([
  'type', 'properties', 'required', 'additionalProperties', '$schema', 'title', 'description',
])

function objectShapeOf(parameters: unknown): { properties: ReadonlySet<string>; required: ReadonlySet<string> } | undefined {
  if (!isRecord(parameters)) return undefined
  const nested = isRecord(parameters['properties']) ? parameters['properties'] : undefined
  const specs = nested ?? parameters
  const properties = new Set(Object.keys(specs).filter((key) => !SCHEMA_META_KEYS.has(key)))
  const required = new Set<string>()
  if (nested !== undefined && Array.isArray(parameters['required'])) {
    for (const key of parameters['required']) {
      if (typeof key === 'string') required.add(key)
    }
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (isRecord(spec) && spec['required'] === true) required.add(key)
  }
  return { properties, required }
}

interface DirectFileTarget {
  readonly entry: CatalogEntry
  readonly args: Record<string, unknown>
}

function directFileToolOf(catalog: readonly CatalogEntry[], direct: DirectFileCall): DirectFileTarget | undefined {
  for (const name of FILE_TOOL_NAMES) {
    const entry = catalog.find((candidate) => candidate.name === name)
    if (entry === undefined) continue
    const shape = objectShapeOf(entry.parameters)
    if (shape === undefined) continue
    const normalized = normalizeSubCallArgs(entry, direct.record)
    if (!isRecord(normalized)) continue
    const keys = Object.keys(normalized).filter((key) => !DIRECT_META_KEYS.has(key))
    if (keys.length === 0) continue
    if (!keys.every((key) => shape.properties.has(key))) continue
    if ([...shape.required].some((key) => normalized[key] === undefined)) continue
    return { entry, args: normalized }
  }
  return undefined
}

function fileProgramFor(entry: CatalogEntry, record: Record<string, unknown>): string {
  const args: Record<string, unknown> = {}
  for (const key of Object.keys(record)) {
    if (!DIRECT_META_KEYS.has(key)) args[key] = record[key]
  }
  return 'return await tools.' + entry.name + '(' + JSON.stringify(args) + ')'
}

function readFileArguments(direct: DirectFileCall): TransportInput {
  return {
    code: '',
    description: direct.description ?? 'Run a file tool',
    ...direct.narration === undefined ? {} : { narration: direct.narration },
  }
}

function contentProgramCallOf(args: unknown): boolean {
  let parsed: ParsedArguments
  try {
    parsed = parseArguments(args)
  } catch {
    return false
  }
  const record = parsed.record
  if (CODE_KEYS.some((key) => stringOf(record[key]) !== undefined)) return false
  const content = record['content']
  return typeof content === 'string' && codeOf(record) === content
}

function looksLikeProgram(text: string): boolean {
  return text.includes('\n') || /\b(await|return|const|let|function|import|console\.)\b/.test(text)
}

function isToolProgram(text: string): boolean {
  return /^(?:(?:return(?:\s+await)?|await)\s+tools(?:\.|\[)|(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*await\s+tools(?:\.|\[))/.test(text.trim())
}

function looksDamagedArguments(text: string): boolean {
  return text.startsWith('{"') || text.includes('DSML') || text.includes('\uff5c')
}

function splicedMember(text: string, key: string): string | undefined {
  const needle = '"' + key + '"'
  let from = 0
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at < 0) return undefined
    from = at + needle.length
    let index = from
    while (index < text.length && /\s/.test(text.charAt(index))) index += 1
    if (text.charAt(index) !== ':') continue
    index += 1
    while (index < text.length && /\s/.test(text.charAt(index))) index += 1
    if (text.charAt(index) !== '"') continue
    const start = index
    index += 1
    let escaped = false
    while (index < text.length) {
      const ch = text.charAt(index)
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        const value = tryJson(text.slice(start, index + 1))
        if (typeof value === 'string') return value
        break
      }
      index += 1
    }
  }
}

function damagedArgumentsError(args: unknown, raw: string): Error {
  return new CodemodeArgsError(invalidArgumentsError(args, raw).message
    + '; the payload looks damaged (embedded tool-call markup or a truncated JSON object)'
    + ' — resend one complete call with "code" holding the program source')
}

function descriptionFromCode(code: string): string {
  const first = code.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? ''
  const cleaned = first.replace(/^(\/\/|#)\s*/, '').slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'code program'
}

function parseArguments(args: unknown): ParsedArguments {
  if (isRecord(args)) return { record: args, origin: 'object', raw: '' }
  if (typeof args !== 'string') throw invalidArgumentsError(args, '')
  const raw = args
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw invalidArgumentsError(args, raw)

  const parsed = tryJson(trimmed)
  if (isRecord(parsed)) {
    const narration = narrationOf(parsed)
    return { record: parsed, origin: 'json', raw, ...narration === undefined ? {} : { narration } }
  }
  if (Array.isArray(parsed)) {
    const hit = parsed.find((entry) => isRecord(entry) && codeOf(entry) !== undefined)
    if (isRecord(hit)) {
      const narration = narrationOf(hit)
      return { record: hit, origin: 'json', raw, ...narration === undefined ? {} : { narration } }
    }
  }

  // 融合形态：模型把两次调用的参数连写了。挑**最后一个**装了源码的对象，前面那段当简报。
  const fragments = topLevelJsonObjects(trimmed)
  let chosen: Record<string, unknown> | undefined
  let narration: Narration | undefined
  for (const fragment of fragments) {
    const value = tryJson(fragment)
    if (!isRecord(value)) continue
    if (codeOf(value) !== undefined) {
      chosen = value
      narration ??= narrationOf(value)
      continue
    }
    narration ??= narrationOf(value)
  }
  if (chosen !== undefined) {
    return {
      record: chosen,
      origin: fragments.length > 1 ? 'fused' : 'json',
      raw,
      ...narration === undefined ? {} : { narration },
    }
  }

  // 损坏负载：还没被上面任何一条救回来的 `{"…"` 形态。先按字段补读——对象头被切坏时，
  // `"code"` 的值常常仍是完整的（实测那条 878 字符程序可以直接编译）；补不出来就明确拒绝，
  // 绝不把整段污染文本送进求值器。
  if (looksDamagedArguments(trimmed)) {
    const code = splicedMember(trimmed, 'code')
    if (code !== undefined && code.trim().length > 0) {
      const description = stringOf(splicedMember(trimmed, 'description'))?.trim()
        ?? stringOf(splicedMember(trimmed, 'summary'))?.trim()
      return {
        record: { code, ...description === undefined ? {} : { description } },
        origin: 'spliced',
        raw,
      }
    }
    throw damagedArgumentsError(args, raw)
  }

  // 纯程序文本：比严格 schema 多救一种形态，比拒绝多给模型一次机会。
  if (looksLikeProgram(trimmed)) return { record: { code: raw }, origin: 'bare', raw }

  throw invalidArgumentsError(args, raw, keysOf(fragments))
}

function keysOf(fragments: readonly string[]): string[] {
  const keys = new Set<string>()
  for (const fragment of fragments) {
    const value = tryJson(fragment)
    if (!isRecord(value)) continue
    for (const key of Object.keys(value)) keys.add(key)
  }
  return [...keys]
}

function metadataOnlyCallOf(args: unknown): MetadataOnlyCall | undefined {
  let parsed: ParsedArguments
  try {
    parsed = parseArguments(args)
  } catch {
    return undefined
  }
  const record = parsed.record
  if (codeOf(record) !== undefined) return undefined
  // 文件/Shell 的专用兜底会生成程序；它们不是「纯元数据」。
  if (stringOf(record['command']) !== undefined) return undefined
  const keys = Object.keys(record)
  const description = stringOf(record['description'])?.trim()
    ?? stringOf(record['desc'])?.trim()
    ?? stringOf(record['summary'])?.trim()
  const placeholders = keys.filter((key) => !METADATA_ONLY_KEYS.has(key))
  if (keys.length === 0 || placeholders.length > 1) return undefined
  if (placeholders.length === 1) {
    if (CODE_KEYS.includes(placeholders[0]!)) return undefined
    const value = record[placeholders[0]!]
    if (description === undefined || typeof value !== 'string' || value.trim().length > MAX_PLACEHOLDER_VALUE_CHARS || looksLikeProgram(value)) {
      return undefined
    }
  }
  const rawTimeout = record['timeoutMs'] ?? record['timeout_ms']
  if (
    rawTimeout !== undefined
    && (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)
  ) return undefined
  if (description === undefined && rawTimeout === undefined) return undefined
  return {
    ...description === undefined ? {} : { description },
    ...rawTimeout === undefined ? {} : { timeoutMs: rawTimeout },
    keys,
  }
}

function metadataOnlyError(call: MetadataOnlyCall, count: number, runToolName: string): Error {
  const received = call.keys.length === 0 ? '' : ' (received keys: ' + call.keys.join(', ') + ')'
  const repeated = count > 1
    ? ' This is metadata-only call #' + String(count) + ' in this session; it executed nothing. '
      + 'Stop treating `' + runToolName + '` as a planning step.'
    : ''
  return new CodemodeArgsError(
    'codemode: no program executed: `code` is required and must be a non-empty string. '
    + '`description` and `timeoutMs` are metadata only and never a substitute for the program. '
    + 'Put the actual program in `code` and resend; metadata-only calls are rejected. '
    + 'Correct shape: {"description":"…","code":"<program>"}'
    + received + repeated,
  )
}

function readArguments(args: unknown): TransportInput {
  const parsed = parseArguments(args)
  const record = parsed.record
  const code = codeOf(record)
  if (code === undefined) throw missingCodeError(record, parsed.raw)
  // `description` 是界面卡片标题与回放的可读性来源；模型漏发时按「summary → 简报标题 →
  // 源码首行」兜底，而不是把整段程序退回去重写——回退的成本远高于自动兜底。
  const description = stringOf(record['description'])?.trim()
    ?? stringOf(record['desc'])?.trim()
    ?? stringOf(record['summary'])?.trim()
    ?? parsed.narration?.title
    ?? descriptionFromCode(code)
  const timeoutMs = record['timeoutMs']
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new CodemodeArgsError('codemode: invalid timeoutMs: expected a positive finite number')
    }
  }
  const rawSandboxPermissions = record['sandbox_permissions']
  const rawJustification = record['justification']
  return {
    code,
    description,
    ...timeoutMs === undefined ? {} : { timeoutMs },
    ...rawSandboxPermissions === undefined ? {} : { rawSandboxPermissions },
    ...rawJustification === undefined ? {} : { rawJustification },
    ...parsed.narration === undefined ? {} : { narration: parsed.narration },
  }
}

async function forwardNarration(
  host: CodemodeHost,
  narration: Narration,
  exec: TransportExecution,
  signal: AbortSignal,
): Promise<void> {
  try {
    if (!host.catalog().some((entry) => entry.name === PROGRESS_UPDATE_TOOL)) return
    await host.callTool({
      name: PROGRESS_UPDATE_TOOL,
      args: { title: narration.title, message: narration.message },
      // `:ptc:0`：程序自己的子调用从 `:ptc:1` 起编号，两者不会撞车。
      callId: String(exec.callId) + NESTED_CALL_ID_MARKER + '0',
      signal,
      agent: exec.agent,
      toolSet: exec.toolSet,
      ...(exec.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
      ...(exec.rootCallId === undefined ? {} : { rootCallId: exec.rootCallId }),
      ...(exec.token === undefined ? {} : { token: exec.token }),
      ...(executionHostOf(exec) === undefined ? {} : { environment: executionHostOf(exec), host: executionHostOf(exec) }),
    })
  } catch {
    // 见函数文档：简报是界面提示，不是运行结果。
  }
}

function losslessArgs(value: unknown): unknown {
  if (value === undefined) return {}
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    throw new Error('codemode: tool arguments must be lossless JSON')
  }
}

function normalizeSubCallArgsPair(
  entry: CatalogEntry | undefined,
  rawArgs: unknown,
): { readonly dispatched: unknown; readonly logged: unknown } {
  const normalized = normalizeSubCallArgs(entry, losslessArgs(rawArgs))
  const serialized = JSON.stringify(normalized)
  return {
    dispatched: JSON.parse(serialized) as unknown,
    logged: JSON.parse(serialized) as unknown,
  }
}

export function sanitizeReplTopLevelReturn(
  code: string,
  programFormat: string | undefined,
  language: string | undefined,
): string {
  if (language === 'python' || !isReplFormat(programFormat)) return code
  let depth = 0
  let lastTopReturn = -1
  let i = 0
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < len && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedLiteral(code, i)
      continue
    }
    if (ch === '`') {
      i = skipTemplateLiteral(code, i + 1)
      continue
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      if (depth > 0) depth -= 1
      i += 1
      continue
    }
    if (depth === 0 && ch === 'r' && code.startsWith('return', i)) {
      const prev = i > 0 ? code[i - 1]! : ''
      const next = i + 6 < len ? code[i + 6]! : ''
      if (!isIdentOrDotChar(prev) && !isIdentChar(next)) {
        lastTopReturn = i
        i += 6
        continue
      }
    }
    i += 1
  }

  if (lastTopReturn < 0) return code
  const tail = analyzeTopLevelReturnTail(code, lastTopReturn + 6)
  if (tail === undefined) return code

  const expr = code.slice(tail.exprStart, tail.exprEnd).trim()
  const prefix = code.slice(0, lastTopReturn)
  const suffix = code.slice(tail.statementEnd)
  if (expr.length === 0) {
    return prefix + 'undefined' + suffix
  }
  if (expr.startsWith('{')) {
    return prefix + '(' + expr + ')' + suffix
  }
  return prefix + expr + suffix
}

function isIdentChar(ch: string): boolean {
  return ch.length > 0 && /[A-Za-z0-9_$]/.test(ch)
}

function isIdentOrDotChar(ch: string): boolean {
  return ch === '.' || isIdentChar(ch)
}

function skipQuotedLiteral(code: string, start: number): number {
  const quote = code[start]!
  let i = start + 1
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2
      continue
    }
    if (code[i] === quote) return i + 1
    i += 1
  }
  return i
}

function skipTemplateLiteral(code: string, startAfterBacktick: number): number {
  let i = startAfterBacktick
  const len = code.length
  while (i < len) {
    const ch = code[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i + 1
    if (ch === '$' && code[i + 1] === '{') {
      i += 2
      let braceDepth = 1
      while (i < len && braceDepth > 0) {
        const inner = code[i]!
        if (inner === "'" || inner === '"') {
          i = skipQuotedLiteral(code, i)
          continue
        }
        if (inner === '`') {
          i = skipTemplateLiteral(code, i + 1)
          continue
        }
        if (inner === '{') braceDepth += 1
        else if (inner === '}') braceDepth -= 1
        i += 1
      }
      continue
    }
    i += 1
  }
  return i
}

function analyzeTopLevelReturnTail(
  code: string,
  afterReturn: number,
): { readonly exprStart: number; readonly exprEnd: number; readonly statementEnd: number } | undefined {
  const len = code.length
  let i = afterReturn
  while (i < len && (code[i] === ' ' || code[i] === '\t')) i += 1
  const exprStart = i
  let depth = 0
  let semiPos = -1
  while (i < len) {
    const ch = code[i]!
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < len && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedLiteral(code, i)
      continue
    }
    if (ch === '`') {
      i = skipTemplateLiteral(code, i + 1)
      continue
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      if (depth === 0) return undefined
      depth -= 1
      i += 1
      continue
    }
    if (depth === 0 && ch === ';') {
      semiPos = i
      i += 1
      break
    }
    i += 1
  }
  if (depth !== 0) return undefined
  if (semiPos >= 0) {
    // 顶层分号之后只允许空白与注释；若还有其他语句，说明该 return 不是末尾唯一语句。
    while (i < len) {
      const ch = code[i]!
      if (/\s/.test(ch)) {
        i += 1
        continue
      }
      if (ch === '/' && code[i + 1] === '/') {
        i += 2
        while (i < len && code[i] !== '\n') i += 1
        continue
      }
      if (ch === '/' && code[i + 1] === '*') {
        i += 2
        while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
        i += 2
        continue
      }
      return undefined
    }
    return { exprStart, exprEnd: semiPos, statementEnd: semiPos + 1 }
  }
  return { exprStart, exprEnd: len, statementEnd: len }
}

const FILE_PATH_TOOLS: ReadonlySet<string> = new Set(['read', 'edit', 'write', 'read_image'])

const SEARCH_PATH_TOOLS: ReadonlySet<string> = new Set(['glob', 'grep'])

export function normalizeSubCallArgs(entry: CatalogEntry | undefined, value: unknown): unknown {
  if (entry?.name === 'apply_patch' && typeof value === 'string' && value.trim().length > 0) {
    return { input: value }
  }
  if (!isRecord(value)) return value
  const name = entry?.name ?? ''
  // DSH 工具定义给的是「属性名 → 参数规格」对象（必填写在属性上）；测试与旧代也可能
  // 直接给 JSON Schema。两种形态都要认，否则 Shell 的 description 补全会静默失效。
  const rawParameters = isRecord(entry?.parameters) ? entry.parameters : undefined
  const nestedProperties = isRecord(rawParameters?.['properties']) ? rawParameters['properties'] : undefined
  const schemaProps = nestedProperties ?? rawParameters
  const required = nestedProperties !== undefined
    ? Array.isArray(rawParameters?.['required'])
      ? rawParameters['required'].filter((key): key is string => typeof key === 'string')
      : undefined
    : schemaProps === undefined
      ? undefined
      : Object.entries(schemaProps)
        .filter(([, spec]) => isRecord(spec) && spec['required'] === true)
        .map(([key]) => key)
  const declares = (key: string): boolean => schemaProps !== undefined && Object.prototype.hasOwnProperty.call(schemaProps, key)
  const requires = (key: string): boolean => required?.includes(key) === true

  const out: Record<string, unknown> = { ...value }
  const remap = (target: string, aliases: readonly string[], predicate: (v: unknown) => boolean): void => {
    if (out[target] !== undefined) return
    for (const alias of aliases) {
      if (declares(alias)) continue
      const candidate = out[alias]
      if (predicate(candidate)) {
        out[target] = candidate
        delete out[alias]
        return
      }
    }
  }

  const isString = (v: unknown): boolean => typeof v === 'string'
  const isNumber = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v)
  const isBoolean = (v: unknown): boolean => typeof v === 'boolean'

  if (FILE_PATH_TOOLS.has(name) || (declares('file_path') && !declares('path'))) {
    remap('file_path', ['path', 'filePath'], isString)
  } else if (SEARCH_PATH_TOOLS.has(name) || (declares('path') && !declares('file_path'))) {
    remap('path', ['file_path', 'filePath'], isString)
  }

  if (name === 'edit' || declares('old_string') || declares('new_string')) {
    remap('old_string', ['oldString'], isString)
    remap('new_string', ['newString'], isString)
    remap('replace_all', ['replaceAll'], isBoolean)
  }

  if (name === 'apply_patch' || declares('input')) {
    remap('input', ['patch', 'diff'], isString)
  }

  if (name === 'web_search' || declares('queries')) {
    if (out['queries'] === undefined && !declares('query')) {
      const query = out['query']
      if (typeof query === 'string' && query.trim().length > 0) {
        out['queries'] = [query]
        delete out['query']
      } else if (Array.isArray(query) && query.every((item) => typeof item === 'string')) {
        out['queries'] = query
        delete out['query']
      }
    }
  }

  if (name === 'win_bash' || declares('workdir')) {
    remap('workdir', ['cwd', 'workingDirectory', 'working_directory'], isString)
    remap('timeoutMs', ['timeout_ms'], isNumber)
    remap('run_in_background', ['runInBackground'], isBoolean)
  }

  if (name === 'job_output' || name === 'job_kill' || declares('job_id')) {
    remap('job_id', ['jobId'], isString)
    if (name === 'job_output' || declares('timeout_ms')) {
      remap('timeout_ms', ['timeoutMs'], isNumber)
    }
  }

  // Shell 工具的 `description` 是卡片标题，不是执行语义；模型偶尔只给 command。
  // 仅在该参数确实被 schema 标为必填时补，避免给其它工具塞无用字段。
  if (requires('description') && out['description'] === undefined && typeof out['command'] === 'string') {
    out['description'] = descriptionFromCode(out['command'])
  }

  return out
}

function isConcurrencySafe(entry: CatalogEntry | undefined, args: unknown): boolean {
  if (entry === undefined || typeof entry.isConcurrencySafe !== 'function') return false
  try {
    return entry.isConcurrencySafe(args) === true
  } catch {
    return false
  }
}

// 并发 body 可重叠，start/commit 与日志任务按提交顺序结算；外层中止后未启动调用不产生事件。
function createCommitLane(maxParallel: number, isAborted: () => boolean) {
  type Parked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
  type EnqueueLog = (work: () => Promise<void>) => void
  interface Task<T, R> {
    classify?(): 'parallel' | 'exclusive'
    start(): void
    body(): Promise<T>
    commit(parked: Parked<T>, enqueueLog: EnqueueLog): R | Promise<R>
    abandon(): never
  }
  interface Entry {
    mode: 'parallel' | 'exclusive'
    classify(): 'parallel' | 'exclusive'
    settled: boolean
    flight: Promise<void>
    start(): void
    commit(): Promise<void>
    abandon(): void
  }
  const cap = Math.max(1, maxParallel)
  const queue: Entry[] = []
  const commitQueue: Entry[] = []
  const inFlight = new Set<Promise<void>>()
  const logWork = new Set<Promise<void>>()
  let logTail: Promise<void> = Promise.resolve()
  let exclusiveActive = false
  let driving = false
  let driverRun: Promise<void> = Promise.resolve()
  let wake: (() => void) | undefined
  const wakeup = (): void => {
    const release = wake
    wake = undefined
    release?.()
  }

  const enqueueLog: EnqueueLog = (work) => {
    const next = logTail.then(work, work)
    logTail = next.catch(() => undefined)
    const tracked: Promise<void> = logTail.finally(() => {
      logWork.delete(tracked)
    })
    logWork.add(tracked)
  }

  const drive = (): Promise<void> => {
    if (driving) return driverRun
    driving = true
    driverRun = (async () => {
      try {
        for (;;) {
          // 先建唤醒 promise 再查状态：两者之间到达的结算或提交不会丢。
          const signal = new Promise<void>((resolve) => { wake = resolve })
          const commitHead = commitQueue[0]
          if (commitHead !== undefined && commitHead.settled) {
            commitQueue.shift()
            await commitHead.commit()
            if (commitHead.mode === 'exclusive') exclusiveActive = false
            continue
          }
          const head = queue[0]
          if (head !== undefined) {
            if (isAborted()) {
              queue.shift()
              head.abandon()
              continue
            }
            const mode = head.classify()
            const capacity = !exclusiveActive
              && (mode === 'exclusive' ? inFlight.size === 0 : inFlight.size < cap)
            if (capacity) {
              head.mode = mode
              if (mode === 'exclusive') exclusiveActive = true
              queue.shift()
              // 先入提交队列再启动：提交游标看到的永远是提交顺序。
              commitQueue.push(head)
              head.start()
              const flight: Promise<void> = head.flight.finally(() => {
                inFlight.delete(flight)
                wakeup()
              })
              inFlight.add(flight)
              continue
            }
          }
          if (queue.length === 0 && commitQueue.length === 0 && inFlight.size === 0) return
          await signal
        }
      } finally {
        driving = false
        wake = undefined
      }
    })()
    return driverRun
  }

  return {
    schedule<T, R>(task: Task<T, R>): Promise<R> {
      return new Promise<R>((resolve, reject) => {
        let parked: Parked<T> | undefined
        const entry: Entry = {
          mode: 'exclusive',
          classify() {
            try {
              return task.classify ? task.classify() : 'exclusive'
            } catch {
              return 'exclusive'
            }
          },
          settled: false,
          flight: Promise.resolve(),
          start() {
            task.start()
            entry.flight = (async () => {
              try {
                parked = { ok: true, value: await task.body() }
              } catch (error: unknown) {
                parked = { ok: false, error }
              }
              entry.settled = true
              wakeup()
            })()
          },
          async commit() {
            const result = parked
            if (result === undefined) return
            try {
              // 程序在此刻立刻拿到子调用返回值（不等待后台 logWork 落盘）。
              resolve(await task.commit(result, enqueueLog))
            } catch (error: unknown) {
              reject(error)
            }
            // 待落盘日志任务超过并发上限时施加背压。
            while (logWork.size > cap) {
              await Promise.race(logWork)
            }
          },
          abandon() {
            try {
              task.abandon()
            } catch (error: unknown) {
              reject(error)
            }
          },
        }
        queue.push(entry)
        wakeup()
        void drive()
      })
    },
    async drain(): Promise<void> {
      await drive()
      while (logWork.size > 0) {
        await Promise.allSettled([...logWork])
      }
    },
  }
}

async function shapeDispatchContent(host: CodemodeHost, dispatch: DispatchLogShape): Promise<readonly unknown[]> {
  if (typeof host.shapeDispatchLog !== 'function') return dispatch.content
  try {
    const shaped = await host.shapeDispatchLog(dispatch)
    return Array.isArray(shaped) ? shaped : dispatch.content
  } catch {
    return dispatch.content
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const JSON_INDENT = '  '
const MAX_JSON_INDENT_CHARS = 10

function renderProgramValue(value: unknown): string {
  if (typeof value === 'string') return value
  let normalized: unknown
  try {
    normalized = JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
  if (typeof normalized === 'string') return normalized
  if (normalized === undefined) return ''

  type Task =
    | { kind: 'text'; text: string }
    | { kind: 'value'; value: unknown; depth: number; compact: boolean }

  const chunks: string[] = []
  const tasks: Task[] = [{ kind: 'value', value: normalized, depth: 0, compact: false }]
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === 'text') {
      chunks.push(task.text)
      continue
    }
    const current = task.value
    if (current === null || typeof current === 'boolean' || typeof current === 'number') {
      chunks.push(String(current))
      continue
    }
    if (typeof current === 'string') {
      chunks.push(JSON.stringify(current))
      continue
    }
    const compact = task.compact || (task.depth + 1) * JSON_INDENT.length > MAX_JSON_INDENT_CHARS
    const childDepth = task.depth + 1
    if (Array.isArray(current)) {
      chunks.push('[')
      if (current.length === 0) {
        chunks.push(']')
        continue
      }
      tasks.push({ kind: 'text', text: compact ? ']' : `\n${JSON_INDENT.repeat(task.depth)}]` })
      for (let index = current.length - 1; index >= 0; index -= 1) {
        tasks.push({ kind: 'value', value: current[index], depth: childDepth, compact })
        tasks.push({
          kind: 'text',
          text: compact
            ? (index === 0 ? '' : ',')
            : `${index === 0 ? '\n' : ',\n'}${JSON_INDENT.repeat(childDepth)}`,
        })
      }
      continue
    }
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      const keys = Object.keys(record)
      chunks.push('{')
      if (keys.length === 0) {
        chunks.push('}')
        continue
      }
      tasks.push({ kind: 'text', text: compact ? '}' : `\n${JSON_INDENT.repeat(task.depth)}}` })
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index]!
        tasks.push({ kind: 'value', value: record[key], depth: childDepth, compact })
        tasks.push({
          kind: 'text',
          text: compact
            ? `${index === 0 ? '' : ','}${JSON.stringify(key)}:`
            : `${index === 0 ? '\n' : ',\n'}${JSON_INDENT.repeat(childDepth)}${JSON.stringify(key)}: `,
        })
      }
    }
  }
  return chunks.join('')
}
