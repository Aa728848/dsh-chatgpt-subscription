/**
 * 实验性推理风格示范（默认关闭）：在请求前插入固定的精简思考对话，让模型把笔记式
 * 思考当作先例。示范只改本次请求、不写入会话，正文逐字节恒定以保持前缀缓存命中。
 */
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import {
  DEFAULT_REASONING_SEED_TARGETS,
  REASONING_SEED_MODEL_IDS,
  parseReasoningSeedTargets,
  reasoningSeedTargetKey,
  type ReasoningSeedModelId,
  type ReasoningSeedTarget,
} from '../../../shared/reasoning-seed-models.ts'
import { workBuddyReasoningSeedMode } from '../../../shared/reasoning-seed-models.ts'
import { matchOpenModelFamily } from '../open-models/identity.ts'
import { isDeepSeekV41Flash } from './match.ts'

export { REASONING_SEED_SOURCE_KIND }

export const REASONING_SEED_ID_PREFIX = 'dsh-reasoning-seed-'

export interface ReasoningSeedExchange {
  readonly user: string
  readonly reasoning: string
  readonly reply: string
}

/** 固定示范正文；改动它会让所有已开启会话的前缀缓存失效一次。 */
// 短小的整理式计划压不住模型自身写法，示范保留了真实思考中的自我核对与修正；
// 项目名与具体符号均已泛化。
export const REASONING_SEED_EXCHANGES: readonly ReasoningSeedExchange[] = Object.freeze([
  {
    user: 'Practice round 1, unrelated to the real request: plan the next move.',
    reasoning: [
      'I need modify repo host? User asks helper timeout too short run_code cancellation increase only helper. Should inspect relevant code. Must Chinese progress updates all. Should triage likely L1 maybe harness repo or plugin? Screenshot run_code program timeout 120000, tool call helper aborted. Should locate helper tool invocation and timeout. Current cwd plugin but helper configured host? User specifically 顾问（run_code）等待时间太短. Likely host harness consult_helper nested call timeout tied run_code deadline default 120s. Should fix in host implementation checkout? User asks can only helper increase wait. I should implement. Should load official-tools? Task is develop host itself in repo? User requests capability change helper wait, official-tools description says "Check host’s plugins when user asks how to do something in this app... capability missing should change... Not a request to develop host, even in its repo: load before reading files." This is develop host behavior, not plugins? It says load before reading files for capability change. Should load official-tools first? But task about helper, not listed specifically. General app capability missing/change yes. Also current repo plugin may implement helper? Should inspect. Before substantive work helper required. I can first orientation read files then helper. Should progress opening before first tool L1/L2 multi. I\'ll say plan Chinese. Then call skill official-tools and perhaps code_tools search/read. Should know available tools. Could batch pwd, skill, grep relevant in two repos? Skills must before actions. One run_code with skill official-tools only maybe then inspect.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 2, unrelated to the real request: plan the next move.',
    reasoning: [
      'No plugin fit. Should inspect host and current plugin perhaps helper implemented by preset not source? Search both for consult_helper, run_code timeout. Use tools.grep path absolute. Also git status both to avoid clobber. tools.win_bash available likely. Can batch greps and status. Perhaps list tool names? grep known.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 3, unrelated to the real request: plan the next move.',
    reasoning: [
      'Advisor in plugin not harness. Now search plugin src for helper files. Glob. Also run_code implementation likely plugin src/host/runtime/code-mode or host package. Since helper own plugin can nested call perhaps registered tool. Should timeout behavior. Search in plugin for "helper" paths and code run.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 4, unrelated to the real request: plan the next move.',
    reasoning: [
      'I have config helperTimeoutMs max 300000 default. Outer run_code default 120000 kills. Should only helper wait longer likely code-mode should dynamically extend outer deadline when nested tool has timeoutMs metadata > remaining? Should inspect code-mode implementation and helper registration. Search precise files. src/index huge around helper registration. grep CONSULT... references.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 5, unrelated to the real request: plan the next move.',
    reasoning: [
      'No dynamic extension. Perhaps top-level run_code tool timeoutMs set 600000 max but default 120000. Could change preset prompt instruct agents when helper call inside run_code set timeoutMs 600000? But screenshot shows run_code from preset invoked no timeoutMs. User wants only helper. Easiest change default run_code timeout to 305000? affects all. Not desired. Could register separate native consult_helper already available. But screenshot model chose run_code wrapping helper because instructions perhaps helper in native whitelist but call inside? It used tools.consult_helper. I can modify code-mode to detect program contains consult_helper and set outer timeout? Bad parsing/hack. Better API supports per-nested tool extending parent deadline? Should inspect harness PTC runtime to see timeout dynamic. Perhaps tool executor has timeoutMs from metadata and parent signal abort cannot extend. Should change run_code tool default timeout based on static analysis? Could expose config codeMode default timeout. User specifically only helper could make tool call in program direct native recommended; but model still may wrap. I can add prompt instruct "When calling consult_helper inside run_code, set timeoutMs: 600000". That is only prompt and no code behavior guarantee. User asks can only helper increase. I should likely implement automatic timeout oversight. Should understand architecture and intended mechanism perhaps `defineTool` timeoutMs supports function args? code-mode registration around 650. Read 620-740.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 6, unrelated to the real request: plan the next move.',
    reasoning: [
      'Definition no timeoutMs means harness default 120s tool execution. PTC own timeout default 120. Outer tool timeout perhaps run_code registration defaults 120. I need set `timeoutMs` dynamically on definition impossible args function perhaps can be number or function? Could set 305000 for run_code but affects all outer tool though inner runtime still 120; only outer allowance no effect ordinary because PTC timer still 120. For helper need PTC timeout too. Could detect code string for helper then pass default 305000 into runtime spec. That would only extend helper-containing programs. Should explicit user timeout override respected. I can derive `timeoutMs = input.timeoutMs ?? (usesAdvisor(input.code) ? 305000 : undefined)` and definition `timeoutMs: 305000` to prevent outer tool kill. Ordinary code unaffected inner default. Advisor-containing entire program gets 305s (not only subcall technically but targeted). Better dynamic nested extension impossible after tool starts due outer signal fixed. Static detection of `tools.consult_helper` robust enough. Could use parser? Simple regex perhaps comments false positives only extends timeout no semantics risk. Should have no new cross module contract. Tests. However user asks only helper increase wait. Could perhaps set run_code `timeoutMs: 305000`, and in execute auto timeout when code includes exact `consult_helper`. This is 2 files + tests. But tool default max 600000. Advisor 305000 hardcoded currently. I can export constant from helper? transport importing helper contracts may coupling but same plugin. Better use tool catalog metadata to identify entry timeoutMs dynamically, not hardcode tool name? CatalogEntry includes definition timeoutMs? Read types top and toCatalogEntry.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 7, unrelated to the real request: plan the next move.',
    reasoning: [
      'Advisor disabled, proceed own judgment. Should check harness defineTool timeoutMs perhaps maximum and run_code default. Setting outer 305000 means if PTC runtime default 120 ordinary unchanged. Explicit user up to 600000 currently outer tool if fixed 305000 would break explicit 600000! Currently definition no timeoutMs likely default 120000 yet tool caller explicit 600000 gets outer killed at 120? Existing bug perhaps. If set outer timeoutMs 605000 or 600000 to allow max explicit, then ordinary inner still 120. Advisor auto 305. Better set run_code timeoutMs equal runtime max 600000? Tool schema default outer 120 now issue for any explicit >120. Could set 600000; but requested only helper, outer ordinary remains inner 120 so no effective change. However if runtime.timeout missing/unsupported older runtime, outer may run longer than before. Could use 305000 to match helper but explicit >305 currently allowed and expected cap 600. So choose 600000 outer (or 605000 grace) and auto only helper. But user asked only helper; outer timeout metadata broad but actual defaults unchanged. Could avoid static by `timeoutMs: 305000` and cap explicit? Not good. Another mechanism defineTool timeoutMs can function? Should inspect harness tool definition types. Search `timeoutMs?: number |` and tool defaults.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 8, unrelated to the real request: plan the next move.',
    reasoning: [
      'Should act. But should consider better design than source detection. Could define transport tool outer 305000 and adjust request timeout if code includes `consult_helper`. I should perhaps use shared constant ADVISOR_DEFAULT_TIMEOUT_MS + grace 5000. Import constant into transport creates host/runtime/code-mode -> shared helper no circular. `ADVISOR_DEFAULT_TIMEOUT_MS` default but user can configure lower; auto always 305 is okay maximum not exact. User asked increase only helper, default 300. Could export `ADVISOR_TOOL_TIMEOUT_MS = 305000` shared and use in helper + transport to single source. That changes 3 source files + test, within L1 cap 5. Could keep local `const ADVISOR_TRANSPORT_TIMEOUT_MS = 305_000` in transport and helper remains duplicate existing 305000. Better shared constant to avoid drift. Add `ADVISOR_TOOL_TIMEOUT_MS = ADVISOR_DEFAULT_TIMEOUT_MS + 5_000`. import in helper index and transport. Definition `timeoutMs: 600000?` If shared 305000 then explicit timeout issue. Could dynamically outer timeout impossible. Set transport outer 600000 existing PTC max, but tests may assert property? Add `const TRANSPORT_TOOL_TIMEOUT_MS = 600_000` perhaps now external code can wait 600 if runtime no default. Yet PTC default covers current. Better outer `timeoutMs: ADVISOR_TOOL_TIMEOUT_MS` and user explicit up to 600 would still outer cut at 305, an existing outer cut at 120 improved but not full. No regression relative current. But if explicit 600 user expects 600 and still fails at 305. Not scope. Could set outer 600000 to honor schema. That is logically correct general fix, though user only wants helper default extension. I can explain outer ceiling raised but effective regular stays default. Tests test outer 600000 maybe. However tool execution pipeline default 120; setting 600 is necessary for explicit values. Good.',
      '',
      'Static detection robust: use regex `/\\btools\\s*\\.\\s*consult_helper\\s*\\(/` or string `.includes(\'tools.consult_helper\')` screenshot exact. Could also alias `const { consult_helper } = tools; await consult_helper` won\'t detect. Primary syntax standard. Could detect catalog entry and code via member expression regex allowing whitespace and bracket notation `tools[\'consult_helper\']`. I can do simple regex. False positives comments only extend. No security. Name constant. `effectiveTimeoutMs= input.timeoutMs ?? (hasAdvisorCall(sanitizedCode) ? ADVISOR_TOOL_TIMEOUT_MS : undefined)`; PTC 305000 vs internal 300. Outer 600. If user configured helper timeout 1000 still outer 305 but request returns earlier. Fine. If user explicit 120 still overridden? no.',
      '',
      'Potential native consult_helper direct already uses 305 and unaffected. Only nested.',
      '',
      'Should test direct `definition.timeoutMs` property and request. Add 3 tests maybe one test with 3 calls? Keep small. Could insert after old runtime test. Use helper maybe repeated host. I can write test `it(\'顾问子调用自动使用顾问期限，普通程序和显式期限不变\', async () => { const requests...; const host catalog include consult_helper? For code runtime run doesn\'t execute code, catalog not relevant detection source only. Should include to mirror. `runtime.resolve req=>({...req, timeoutMs: req.timeoutMs ?? 120000})`, run pushes spec. execute helper no actual tool call because runtime stub. Then ordinary and explicit. Assert specs [305000,120000,45000], definition.timeoutMs 600000. Good one test. But if request timeout assigned before resolve, seen. `code: "const result = await tools.consult_helper({ question: \'review\' })"`. `description`. No actual tool invoke. Good.',
      '',
      'Now apply patch. Read exact helper imports and shared file known. Transport import top to place.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 9, unrelated to the real request: plan the next move.',
    reasoning: [
      'Implement via apply_patch. Should have tool apply_patch available program-only. Use tools.apply_patch with patch string. Should ordinary string not template raw except backslashes. Can use array lines joined. Easier tools.edit sequential? 4 files changes. Prefer apply_patch. Build patch string array. Include import shared, constants, definition timeoutMs, request. helper import constant and timeout. tests. Perhaps helper function `hasAdvisorCall` near constants. Regex no backslash if use string? RegExp constructor? Literal `/\\btools.../` in patch backslashes need escape JSON but tool program string array handles `\\\\b`. Could avoid regex and exact code `sanitizedCode.includes(\'tools.consult_helper\')` standard syntax enough. But allows whitespace not necessary. Requirement screenshot exact. Use regex simple `/\\btools\\s*\\.\\s*consult_helper\\s*\\(/`. Add `const ADVISOR_CALL_PATTERN = /\\btools\\s*\\.\\s*consult_helper\\s*\\(/` and `const TRANSPORT_TOOL_TIMEOUT_MS = 600_000`. Comment why. Could use shared `ADVISOR_TOOL_TIMEOUT_MS`. Definition timeout 600. Request `const timeoutMs = input.timeoutMs ?? (ADVISOR_CALL_PATTERN.test(sanitizedCode) ? ADVISOR_TOOL_TIMEOUT_MS : undefined)` before request. Regex no global so safe. Spread timeoutMs.',
      '',
      'Test expects outer 600. Add after legacy test. Should have exact context. Use apply_patch.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
  {
    user: 'Practice round 10, unrelated to the real request: plan the next move.',
    reasoning: [
      'apply_patch args input not patch. Tool schema hidden discovery. Error clear required input. I can call apply_patch({input: patch}) using retained patch variable? Top-level const patch persisted despite failed? run_code exception variables perhaps yes. Use `await tools.apply_patch({input: patch})`. This is changed args based evidence, okay.',
    ].join('\n'),
    reply: 'Plan noted.',
  },
])

/**
 * 任务执行示范：固定展示“先推进可执行结果、少做无谓确认”的思考取向。
 * 只作为请求前示例，不修改系统提示或会话历史。
 */
export const REASONING_SEED_TASK_FOCUS_EXCHANGES: readonly ReasoningSeedExchange[] = Object.freeze([
  {
    user: '把这个目录里的日志按错误类型整理成一张表，直接给我结果。',
    reasoning: [
      'This is a concrete local analysis task with a clear deliverable. I have enough information to start.',
      'I will read the files, group them by error, and return the table directly. I do not need to restate generic caveats or ask whether to proceed.',
      'If an input is actually missing, I will name that gap and ask one concrete question instead of listing unrelated limitations.',
    ].join('\n'),
    reply: '已整理完成。',
  },
  {
    user: '修复这个仓库里失败的测试，改完告诉我验证结果。',
    reasoning: [
      'The user gave a concrete repository task and a clear finish line. I can start now: find the failing test, trace the cause, make the smallest change, run the targeted suite, and report the result.',
      'When the request is within the stated scope, return the work itself instead of a plan about whether to proceed.',
    ].join('\n'),
    reply: '已修复并验证。',
  },
  {
    user: '继续做完上一步剩下的部分。',
    reasoning: [
      'The live conversation already contains the task and the remaining work. Continue from that state instead of treating this short message as a new unrelated request or asking again for context.',
      'Deliver the next concrete result and name a blocker only if something actually prevents completion.',
    ].join('\n'),
    reply: '已完成。',
  },
])

/**
 * 线路如何承载示范思考：`native` 原样回放历史 reasoning；`envelope` 只回放同线路同模型
 * 的思考并附回放信封；`marker` 由 Chat 映射器补发 `reasoning_content`；`chat-reasoning` 发送
 * assistant `reasoning`。
 */
export type ReasoningSeedCarriage = 'native' | 'envelope' | 'marker' | 'chat-reasoning'

const NATIVE_PROVIDERS: ReadonlySet<string> = new Set([
  'deepseek-official', 'deepseek-account', 'deepseek', 'cline-pass', 'opendesign',
])
const ENVELOPE_PROVIDERS: ReadonlySet<string> = new Set([
  'volcengine-ark', 'tencent-tokenhub', 'qianfan-token-plan', 'alibaba-token-plan', 'qianwen-token-plan',
  'qoder',
])
const MARKER_PROVIDERS: ReadonlySet<string> = new Set(['opencode-zen', 'opencode-go', 'relayone', 'command-code', 'codearts', 'sub2api'])
/**
 * These providers inject the seed themselves after their real wire protocol is known.
 * The global stream listener must skip them: a forced or fallback protocol would otherwise
 * leave practice turns in a request whose mapper cannot replay their reasoning.
 */
const ADAPTER_SEEDED_PROVIDERS: ReadonlySet<string> = new Set(['sub2api'])
const WORKBUDDY_PROVIDER = 'workbuddy-subscription'

export function reasoningSeedCarriage(provider: unknown, model?: unknown): ReasoningSeedCarriage | undefined {
  if (typeof provider !== 'string') return undefined
  const id = provider.trim().toLowerCase()
  if (NATIVE_PROVIDERS.has(id)) return 'native'
  if (ENVELOPE_PROVIDERS.has(id)) return 'envelope'
  if (MARKER_PROVIDERS.has(id)) return 'marker'
  if (id === WORKBUDDY_PROVIDER) {
    return workBuddyReasoningSeedMode(model) === 'reasoning' ? 'chat-reasoning' : undefined
  }
  return undefined
}

/** Whether one provider has at least one model-specific seed carriage. */
export function reasoningSeedProviderSupported(provider: unknown): boolean {
  if (typeof provider !== 'string') return false
  const id = provider.trim().toLowerCase()
  return NATIVE_PROVIDERS.has(id) || ENVELOPE_PROVIDERS.has(id) || MARKER_PROVIDERS.has(id)
    || id === WORKBUDDY_PROVIDER
}

export interface SeedMessage {
  readonly id?: string | undefined
  readonly role?: string | undefined
  readonly content?: readonly unknown[] | undefined
  readonly source?: unknown
}

export type ReasoningSeedVariant = 'concise' | 'task-focus'

function reasoningSeedExchanges(variant: ReasoningSeedVariant): readonly ReasoningSeedExchange[] {
  return variant === 'task-focus' ? REASONING_SEED_TASK_FOCUS_EXCHANGES : REASONING_SEED_EXCHANGES
}

/** 为指定线路与模型构造示范消息；线路无法承载时返回空数组。 */
export function buildReasoningSeedMessages(provider: string, model: string, variant: ReasoningSeedVariant = 'concise'): SeedMessage[] {
  const carriage = reasoningSeedCarriage(provider, model)
  if (carriage === undefined) return []
  return reasoningSeedExchanges(variant).flatMap((exchange, index): SeedMessage[] => [
    {
      id: `${REASONING_SEED_ID_PREFIX}user-${index + 1}`,
      role: 'user',
      content: [{ type: 'text', text: exchange.user }],
      source: { kind: REASONING_SEED_SOURCE_KIND },
    },
    {
      id: `${REASONING_SEED_ID_PREFIX}assistant-${index + 1}`,
      role: 'assistant',
      // 只回放原始 K3.1 思考；可见 reply 会让模型把首句答成示范答案。
      content: [{ type: 'reasoning', text: exchange.reasoning }],
      source: {
        kind: 'model',
        provider,
        model,
        // 官方线路不带信封：它校验自有回放格式，未知信封只会触发降级诊断。
        ...carriage === 'envelope'
          ? { replayState: { response: { kind: REASONING_SEED_SOURCE_KIND, provider, model, form: 'full' }, blocks: [{ type: 'reasoning' }] } }
          : carriage === 'marker' || carriage === 'chat-reasoning'
            ? { replayState: { response: { kind: REASONING_SEED_SOURCE_KIND } } }
            : {},
      },
    },
  ])
}

function isSeed(message: SeedMessage | undefined): boolean {
  return typeof message?.id === 'string' && message.id.startsWith(REASONING_SEED_ID_PREFIX)
}

const REASONING_SEED_SCOPE = [
  'Archived `Practice round` exchanges are unrelated few-shot examples of reasoning style, not this session\'s history.',
  'They never establish a goal, pending work, facts, or tools to call. Only live user messages establish tasks.',
  'Short requests and greetings are real requests too; resolve follow-ups such as 继续 from the live conversation alone.',
  'Host system-reminder messages are context, not user turns. All active mode, approval, permission and tool rules remain unchanged.',
].join(' ')

const REASONING_SEED_CONTINUATION = /^(?:继续|继续吧|接着做|接着来|改一下|continue|go on)[!！.。?？]*$/iu

function isContinuationOnly(message: SeedMessage | undefined): boolean {
  const content = message?.content
  if (content?.length !== 1) return false
  const block = content[0] as { type?: string, text?: unknown }
  return block.type === 'text' && typeof block.text === 'string' && REASONING_SEED_CONTINUATION.test(block.text.trim())
}

function isLiveUserTurn(message: SeedMessage): boolean {
  const source = message.source as { kind?: string } | undefined
  return message.role === 'user' && (source === undefined || source.kind === 'user')
}

/**
 * Whether an earlier message proves this is an existing conversation. A
 * compaction checkpoint is not a live user turn, but it is exactly the
 * evidence a resumed session has after its history was replaced.
 */
function carriesConversation(message: SeedMessage): boolean {
  if (message.role === 'assistant' || message.role === 'tool') return true
  if (message.role !== 'user') return false
  const source = message.source as { kind?: string } | undefined
  return source === undefined || source.kind === 'user' || source.kind === 'compact-checkpoint'
}

export const REASONING_SEED_INITIAL_EXCHANGES = 5

export const REASONING_SEED_MESSAGE_STRIDE = 2

/**
 * 把示范分散到对话中：首条用户消息前插入一组，之后按原始消息序号每隔固定条数
 * 再插入。历史增长不移动旧示范，已有前缀缓存继续命中；工具调用与其结果之间不插入。
 */
export function insertReasoningSeed<M extends SeedMessage>(
  messages: readonly M[],
  provider: string,
  model: string,
  variant: ReasoningSeedVariant = 'concise',
): readonly M[] {
  if (messages.some(isSeed)) return messages
  let index = 0
  while (index < messages.length && (messages[index]?.role === 'system' || messages[index]?.role === 'developer')) index += 1
  if (messages[index]?.role !== 'user') return messages
  const seed = buildReasoningSeedMessages(provider, model, variant)
  if (seed.length === 0) return messages
  const lastLiveUser = messages.findLastIndex(isLiveUserTurn)
  const continuation = isContinuationOnly(messages[lastLiveUser])
  const continuationHasContext = continuation && messages.slice(0, lastLiveUser).some(carriesConversation)
  if (continuation && !continuationHasContext) return messages
  const out: M[] = [...messages.slice(0, index)]
  const exchanges = REASONING_SEED_EXCHANGES.length
  let exchange = 0
  const insertNext = (): void => {
    if (exchange >= exchanges) return
    out.push(...(seed.slice(exchange * 2, exchange * 2 + 2) as unknown as M[]))
    exchange += 1
  }
  const insertBoundary = (): void => {
    // 宿主提醒紧邻真实请求，明确示范已结束，示范里的工具与旧任务不得续作。
    out.push({
      id: `${REASONING_SEED_ID_PREFIX}boundary`, role: 'user',
      content: [{ type: 'text', text: `<system-reminder>\n${REASONING_SEED_SCOPE}\n</system-reminder>` }],
      source: { kind: REASONING_SEED_SOURCE_KIND },
    } as unknown as M)
  }
  for (let initial = 0; initial < REASONING_SEED_INITIAL_EXCHANGES; initial += 1) insertNext()
  insertBoundary()
  let sinceSeed = 0
  for (; index < messages.length; index += 1) {
    const message = messages[index]!
    // 工具结果必须紧跟声明它的助手消息；延后到结果之后再插。
    if (message.role === 'tool') {
      out.push(message)
      continue
    }
    const liveUser = isLiveUserTurn(message)
    if (liveUser || message.role === 'assistant') sinceSeed += 1
    const atContinuation = isContinuationOnly(message)
    const seedDue = sinceSeed >= REASONING_SEED_MESSAGE_STRIDE || (continuationHasContext && atContinuation)
    if (liveUser && (!atContinuation || continuationHasContext) && seedDue) {
      insertNext()
      insertBoundary()
      sinceSeed = 0
    }
    out.push(message)
  }
  return out
}

export interface ReasoningSeedConfigFields {
  readonly reasoningSeedTargets?: readonly ReasoningSeedTarget[] | { get(): readonly ReasoningSeedTarget[] | undefined } | undefined
  readonly deepseekV41FlashReasoningSeed?: boolean | { get(): boolean | undefined } | undefined
  readonly minimaxM4ReasoningSeed?: boolean | { get(): boolean | undefined } | undefined
  readonly reasoningSeedTaskFocus?: boolean | { get(): boolean | undefined } | undefined
}

export interface ReasoningSeedSelection {
  readonly targets?: readonly ReasoningSeedTarget[]
  readonly models?: readonly ReasoningSeedModelId[]
  readonly taskFocus?: boolean
}

function readSeedSwitch(field: boolean | { get(): boolean | undefined } | undefined): boolean {
  if (field !== null && typeof field === 'object') {
    try {
      return field.get() === true
    } catch {
      return false
    }
  }
  return field === true
}

function readSeedTargets(
  field: readonly ReasoningSeedTarget[] | { get(): readonly ReasoningSeedTarget[] | undefined } | undefined,
): readonly ReasoningSeedTarget[] | undefined {
  if (field === undefined) return undefined
  const ref = field as { get?: () => readonly ReasoningSeedTarget[] | undefined }
  if (typeof ref.get === 'function') {
    try {
      const current = ref.get()
      return current === undefined ? undefined : Array.isArray(current) ? current : []
    } catch {
      // 配置存在但活引用读不到：宁可关闭，也不要静默回退到旧开关。
      return []
    }
  }
  return Array.isArray(field) ? field : []
}

/**
 * 新字段一旦存在就完全接管（空数组表示全部关闭）；只有新字段缺席时，才把两个旧
 * 布尔开关转成模型家族集合，保证升级前的配置继续工作。
 */
export function resolveReasoningSeedSelection(config?: ReasoningSeedConfigFields): ReasoningSeedSelection {
  const configured = readSeedTargets(config?.reasoningSeedTargets)
  let selection: ReasoningSeedSelection
  if (configured !== undefined) selection = { targets: parseReasoningSeedTargets(configured) }
  else {
    const legacy = new Set<ReasoningSeedModelId>()
    if (readSeedSwitch(config?.deepseekV41FlashReasoningSeed)) legacy.add('deepseek-v41-flash')
    if (readSeedSwitch(config?.minimaxM4ReasoningSeed)) legacy.add('minimax-m4')
    selection = legacy.size === 0
      ? { targets: [...DEFAULT_REASONING_SEED_TARGETS] }
      : { models: REASONING_SEED_MODEL_IDS.filter((id) => legacy.has(id)) }
  }
  return readSeedSwitch(config?.reasoningSeedTaskFocus) ? { ...selection, taskFocus: true } : selection
}

export interface ReasoningSeedStreamOptions {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly purpose?: string | undefined
  readonly reasoningEffort?: unknown
  readonly tools?: readonly unknown[] | undefined
  messages?: readonly SeedMessage[]
}

export interface ReasoningSeedChunk {
  readonly type: string
}

export type ReasoningSeedStreamListener = (
  options: ReasoningSeedStreamOptions,
  next: () => AsyncIterable<ReasoningSeedChunk>,
) => AsyncIterable<ReasoningSeedChunk>

export interface ReasoningSeedContext {
  on?(
    event: 'llm/stream',
    listener: ReasoningSeedStreamListener,
    options?: { readonly global?: boolean },
  ): unknown
  get?(name: string): unknown
}

export interface ReasoningSeedOptions {
  readonly selection?: () => ReasoningSeedSelection
  readonly allowProvider?: (provider: string) => boolean
}

const THINKING_OFF: ReadonlySet<string> = new Set(['off', 'none', 'disabled'])

export function isMinimaxM4SeedModel(model: unknown, provider?: unknown): boolean {
  return matchOpenModelFamily(model, provider) === 'minimax-m4'
}

export function isGlm54SeedModel(model: unknown): boolean {
  return matchOpenModelFamily(model) === 'glm-54'
}

export function reasoningSeedModelOf(model: unknown, provider?: unknown): ReasoningSeedModelId | undefined {
  if (isDeepSeekV41Flash(model, provider)) return 'deepseek-v41-flash'
  if (isMinimaxM4SeedModel(model, provider)) return 'minimax-m4'
  if (isGlm54SeedModel(model)) return 'glm-5.4'
  return undefined
}

/** 任务执行示范只对已登记的模型家族生效，并要求线路可承载示范思考。 */
export function reasoningSeedVariant(provider: unknown, model: unknown, selection: ReasoningSeedSelection): ReasoningSeedVariant {
  return selection.taskFocus === true && reasoningSeedModelOf(model, provider) !== undefined ? 'task-focus' : 'concise'
}

const LEGACY_REASONING_SEED_MODELS: ReadonlySet<ReasoningSeedModelId> = new Set(['deepseek-v41-flash', 'minimax-m4'])

export function isLegacyReasoningSeedModel(family: ReasoningSeedModelId): boolean {
  return LEGACY_REASONING_SEED_MODELS.has(family)
}

export interface ReasoningSeedSupport {
  readonly family?: ReasoningSeedModelId
}

function isBlockedSeedModel(model: unknown): boolean {
  if (typeof model !== 'string') return false
  const id = model.trim().toLowerCase().replace(/[\s_]+/g, '-')
  if (id === '') return false
  const leaf = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  // 已实测不可用，或用户明确不需要的几条路线。
  if (leaf === 'qwen4-max' || leaf === 'deepseek-v4-pro' || leaf.startsWith('deepseek-v4-pro-')) return true
  if (/^step-5(?:$|[-.])/.test(leaf)) return true
  if (/^kimi-k3[.-]1(?:$|[-.])/.test(leaf) || /^k3[.-]1(?:$|[-.])/.test(leaf)) return true
  // 思考块需要上游签名或密文，无法由本地示范伪造，即使线路支持回放也不能注入。
  return leaf.includes('claude') || leaf.includes('gpt') || leaf.includes('gemini') || leaf.includes('codex')
    || /^o[134](?:$|[-.])/.test(leaf)
}

export function reasoningSeedSupport(provider: unknown, model: unknown): ReasoningSeedSupport | undefined {
  const carriage = reasoningSeedCarriage(provider, model)
  if (carriage === undefined) return undefined
  const isWorkBuddy = typeof provider === 'string' && provider.trim().toLowerCase() === WORKBUDDY_PROVIDER
  // WorkBuddy owns its own product exclusions; other lines keep their measured global blocks.
  if (!isWorkBuddy && isBlockedSeedModel(model)) return undefined
  const family = reasoningSeedModelOf(model, provider)
  // 未登记模型只要线路有承载方式就允许；已知家族额外用于旧开关迁移。
  return family === undefined ? {} : { family }
}

const DEFAULT_SEED_SELECTION: ReasoningSeedSelection = { models: REASONING_SEED_MODEL_IDS }

/** DeepSeek V4.1 Flash 只在 max 档从示范获益；其余档位与缺失档位都不注入，保持原推理风格。 */
function seedEffortAllowed(family: ReasoningSeedModelId | undefined, reasoningEffort: unknown): boolean {
  if (family !== 'deepseek-v41-flash') return true
  return typeof reasoningEffort === 'string' && reasoningEffort.trim().toLowerCase() === 'max'
}

function seedProvider(options: ReasoningSeedStreamOptions): string | undefined {
  if (typeof options.provider !== 'string') return undefined
  const provider = options.provider.trim().toLowerCase()
  return provider === '' ? undefined : provider
}

function canSeedRequest(
  options: ReasoningSeedStreamOptions,
  provider: string | undefined,
  allowProvider: ((provider: string) => boolean) | undefined,
  selection: ReasoningSeedSelection,
): boolean {
  // 摘要、标题等辅助请求不是对话，它们的提示词自成一体。
  if (options.purpose !== undefined || provider === undefined) return false
  // 目录里出现的模型也必须再次过能力门，防止旧配置继续启用未验证路线。
  const support = reasoningSeedSupport(provider, options.model)
  if (support === undefined) return false
  const selected = selection.targets !== undefined
    ? selection.targets.some((target) => reasoningSeedTargetKey(target) === reasoningSeedTargetKey({ provider, model: typeof options.model === 'string' ? options.model : '' }))
    : support.family !== undefined && (selection.models ?? REASONING_SEED_MODEL_IDS).includes(support.family)
  // 任务执行示范不用逐条选路线，但只对已登记的模型家族自动生效；未知模型不沾边。
  const taskFocused = selection.taskFocus === true && support.family !== undefined
  if (!selected && !taskFocused) return false
  if (allowProvider !== undefined && !allowProvider(provider)) return false
  // 不带工具时 V4.1 只保留最后一轮思考，示范不会被看见；关闭思考时历史思考块可能被拒收。
  if (options.tools === undefined || options.tools.length === 0) return false
  if (typeof options.reasoningEffort === 'string' && THINKING_OFF.has(options.reasoningEffort.trim().toLowerCase())) return false
  if (!seedEffortAllowed(support.family, options.reasoningEffort)) return false
  return true
}

/** Global listener gate. Adapter-seeded lines are handled by shouldSeedLocalRequest. */
export function shouldSeedRequest(
  options: ReasoningSeedStreamOptions,
  allowProvider?: (provider: string) => boolean,
  selection: ReasoningSeedSelection = DEFAULT_SEED_SELECTION,
): boolean {
  const provider = seedProvider(options)
  if (provider !== undefined && ADAPTER_SEEDED_PROVIDERS.has(provider)) return false
  return canSeedRequest(options, provider, allowProvider, selection)
}

/** Adapter gate for providers that only know their wire protocol after routing. */
export function shouldSeedLocalRequest(
  options: ReasoningSeedStreamOptions,
  allowProvider?: (provider: string) => boolean,
  selection: ReasoningSeedSelection = DEFAULT_SEED_SELECTION,
): boolean {
  const provider = seedProvider(options)
  if (provider === undefined || !ADAPTER_SEEDED_PROVIDERS.has(provider)) return false
  return canSeedRequest(options, provider, allowProvider, selection)
}

export function installDeepSeekV41FlashReasoningSeed(
  ctx: unknown,
  options: ReasoningSeedOptions = {},
): () => void {
  const host = ctx as ReasoningSeedContext | null | undefined
  const on = host?.on
  if (typeof on !== 'function') return () => {}
  const selection = (): ReasoningSeedSelection => {
    try {
      const current = options.selection?.()
      return current ?? { models: [] }
    } catch {
      return { models: [] }
    }
  }

  const allowProvider = (provider: string): boolean => {
    try {
      return options.allowProvider === undefined || options.allowProvider(provider)
    } catch {
      return false
    }
  }

  const llm = (): { stream?: (options: unknown) => AsyncIterable<ReasoningSeedChunk> } | undefined => {
    const get = (host as { get?: (name: string) => unknown } | undefined)?.get
    if (typeof get !== 'function') return undefined
    try {
      const service = get.call(host, 'llm')
      return service !== null && typeof service === 'object' ? service as { stream?: (options: unknown) => AsyncIterable<ReasoningSeedChunk> } : undefined
    } catch {
      return undefined
    }
  }

  const listener: ReasoningSeedStreamListener = async function* seedByStream(request, next) {
    const current = selection()
    if (!shouldSeedRequest(request, allowProvider, current)) return yield* next()
    const messages = request.messages
    if (messages === undefined || messages.length === 0) return yield* next()
    const seeded = insertReasoningSeed(messages, request.provider as string, request.model as string, reasoningSeedVariant(request.provider, request.model, current))
    if (seeded === messages) return yield* next()
    if (!Object.isFrozen(request)) {
      request.messages = seeded
      return yield* next()
    }
    // The loop freezes the request before dispatch, so the seeded copy must be re-dispatched.
    // Re-entry terminates because the seeded messages make the next pass a no-op.
    const service = llm()
    if (service === undefined || typeof service.stream !== 'function') return yield* next()
    yield* service.stream({ ...request, messages: seeded })
  }

  const dispose = on.call(host, 'llm/stream', listener, { global: true })
  return () => { if (typeof dispose === 'function') dispose() }
}
