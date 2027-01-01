import { optionalString as nonEmptyString } from '../../common/json-utils.ts'
import { LIVE_SHARE_RUN_TOOL_NAME } from './live-share.ts'
// 宿主轮次的说明段只依赖部署级常量，必须逐字节恒定；只有 LiveShare 访客轮次切换到其专属入口与边界说明。

export const DEFAULT_RUN_TOOL_NAME = 'code_run'

export const DEFAULT_RETAINED_IDLE_TIMEOUT_MS = 30 * 60 * 1000

export const DEFAULT_META_TOOLS: readonly string[] = Object.freeze([
  'code_tools_list',
  'code_tools_search',
  'code_tools_describe',
  'code_debug',
])

export const DEFAULT_HIDDEN_PREFIXES: readonly string[] = Object.freeze(['mcp__'])

export const DEFAULT_NATIVE_TOOLS: readonly string[] = Object.freeze([
  'cache_warmup_result',
  'dispatch_ledger',
  'progress_update',
  'structured_output',
  'win_bash',
])

export interface CodemodeOptions {
  readonly nativeScope: boolean
  readonly hiddenPrefixes: readonly string[]
  readonly nativeTools: readonly string[]
  readonly nativeToolsOnly: boolean
  readonly hiddenTools: readonly string[]
  readonly metaTools: readonly string[]
  readonly runToolName: string
  readonly maxParallelSubCalls: number
  readonly maxSubCalls: number
  readonly explicitMaxSubCalls: boolean
  readonly maxSubCallsPerMinute: number
  readonly guard: boolean
  readonly sdkSection: boolean
  readonly compactSection: boolean
  readonly debug: boolean
  readonly retainedIdleTimeoutMs: number
}

export interface CodemodeConfig {
  nativeScope?: boolean
  hiddenPrefixes?: readonly string[]
  nativeTools?: readonly string[]
  nativeToolsOnly?: boolean
  hiddenTools?: readonly string[]
  metaTools?: readonly string[]
  runToolName?: string
  maxParallelSubCalls?: number
  maxSubCalls?: number
  maxSubCallsPerMinute?: number
  guard?: boolean
  sdkSection?: boolean
  compactSection?: boolean
  debug?: boolean
  /** Idle milliseconds before a retained PTC environment is released; 0 disables. */
  retainedIdleTimeoutMs?: number
}

export interface CodemodeRules {
  readonly options: CodemodeOptions
  readonly hidden: ReadonlySet<string>
  readonly native: ReadonlySet<string>
}

export function createRules(config?: CodemodeConfig | null): CodemodeRules {
  const options = normalizeConfig(config)
  return {
    options,
    hidden: new Set([...options.hiddenTools, ...options.metaTools]),
    native: new Set([...options.nativeTools, options.runToolName]),
  }
}

/** The alias shares the plugin executor but takes the one program-entry name LiveShare admits. */
export function liveShareTransportAlias(options: Pick<CodemodeOptions, 'runToolName' | 'metaTools'>): string | undefined {
  return options.runToolName === DEFAULT_RUN_TOOL_NAME && !options.metaTools.includes(LIVE_SHARE_RUN_TOOL_NAME)
    ? LIVE_SHARE_RUN_TOOL_NAME
    : undefined
}

export function normalizeConfig(config?: CodemodeConfig | null): CodemodeOptions {
  const source = config ?? {}
  const runToolName = nonEmptyString(source.runToolName) ?? DEFAULT_RUN_TOOL_NAME
  const metaTools = stringList(source.metaTools, DEFAULT_META_TOOLS)
  if (metaTools.length === 0) throw new TypeError('codemode: metaTools must list at least one tool name')
  if (metaTools.includes(runToolName)) {
    throw new TypeError('codemode: metaTools must not repeat the transport name')
  }
  return Object.freeze({
    nativeScope: source.nativeScope !== false,
    hiddenPrefixes: Object.freeze(stringList(source.hiddenPrefixes, DEFAULT_HIDDEN_PREFIXES)),
    nativeTools: Object.freeze(stringList(source.nativeTools, DEFAULT_NATIVE_TOOLS)),
    nativeToolsOnly: source.nativeToolsOnly === true,
    hiddenTools: Object.freeze(stringList(source.hiddenTools, [])),
    metaTools: Object.freeze(metaTools),
    runToolName,
    maxParallelSubCalls: positiveInteger(source.maxParallelSubCalls, 10),
    maxSubCalls: positiveInteger(source.maxSubCalls, 512),
    explicitMaxSubCalls: typeof source.maxSubCalls === 'number' && Number.isInteger(source.maxSubCalls) && source.maxSubCalls > 0,
    maxSubCallsPerMinute: positiveInteger(source.maxSubCallsPerMinute, 1024),
    guard: source.guard !== false,
    sdkSection: source.sdkSection !== false,
    compactSection: source.compactSection === true,
    debug: source.debug !== false,
    retainedIdleTimeoutMs: nonNegativeNumber(source.retainedIdleTimeoutMs, DEFAULT_RETAINED_IDLE_TIMEOUT_MS),
  })
}

export interface CodemodeView {
  readonly enabled: boolean
  readonly globalNames: ReadonlySet<string>
  readonly presetNames: ReadonlySet<string>
}

export const DISABLED_VIEW: CodemodeView = Object.freeze({
  enabled: false,
  globalNames: new Set<string>(),
  presetNames: new Set<string>(),
}) as CodemodeView

export function isMaskedName(name: string | undefined, rules: CodemodeRules, view: CodemodeView): boolean {
  if (typeof name !== 'string' || name.length === 0) return false
  if (rules.native.has(name)) return false
  if (rules.hidden.has(name)) return true
  for (const prefix of rules.options.hiddenPrefixes) {
    if (prefix.length > 0 && name.startsWith(prefix)) return true
  }
  if (rules.options.nativeToolsOnly) return true
  if (!rules.options.nativeScope || !view.enabled) return false
  if (view.globalNames.has(name)) return true
  if (view.presetNames.has(name)) return false
  return true
}

export interface HiddenSummary {
  readonly total: number
  readonly namespaces: readonly { readonly namespace: string; readonly kind: 'mcp' | 'plugin'; readonly count: number }[]
}

export function summarizeHidden(names: readonly string[]): HiddenSummary {
  const groups = new Map<string, { namespace: string; kind: 'mcp' | 'plugin'; count: number }>()
  for (const name of names) {
    const mcp = name.startsWith('mcp__') ? name.split('__')[1] : undefined
    const namespace = mcp !== undefined && mcp.length > 0 ? mcp : 'plugin'
    const kind: 'mcp' | 'plugin' = mcp !== undefined && mcp.length > 0 ? 'mcp' : 'plugin'
    const key = kind + ':' + namespace
    const entry = groups.get(key)
    if (entry === undefined) groups.set(key, { namespace, kind, count: 1 })
    else entry.count += 1
  }
  const namespaces = [...groups.values()].sort((left, right) => right.count - left.count
    || left.namespace.localeCompare(right.namespace))
  return { total: names.length, namespaces }
}

export interface SectionInput {
  readonly runToolName: string
  readonly metaTools: readonly string[]
  readonly language?: string
  readonly programFormat?: string
  readonly nativeToolsOnly?: boolean
  readonly nativeTools?: readonly string[]
  readonly compactSection?: boolean
  /**
   * Deployment-level snapshot of registered tool names used to omit absent shells / standard tools from mappings.
   * Callers pass a frozen per-deployment list (not live per-turn MCP state) so normal-turn section text stays byte-constant.
   */
  readonly availableTools?: readonly string[]
  /** This model request belongs to a turn started or steered by a LiveShare viewer. */
  readonly liveShareViewer?: boolean
}

export function buildCodemodeSectionText(input: SectionInput): string {
  const python = input.language === 'python'
  const retained = input.programFormat === 'repl' || input.programFormat === 'scoped-repl' || input.programFormat === 'script'
  const listTool = input.metaTools[0] ?? 'code_tools_list'
  const searchTool = input.metaTools[1] ?? 'code_tools_search'
  const describeTool = input.metaTools[2] ?? 'code_tools_describe'
  const shared = input.liveShareViewer === true
  const run = shared && input.runToolName === DEFAULT_RUN_TOOL_NAME ? LIVE_SHARE_RUN_TOOL_NAME : input.runToolName
  const nativeNames = [run, ...(input.nativeTools ?? []).filter((name) => name !== run)]
  const nativeOnly = input.nativeToolsOnly === true
  const availableSet = input.availableTools === undefined ? undefined : new Set(input.availableTools)
  const shellNames = ['bash', 'pwsh', 'win_bash'].filter((name) =>
    availableSet === undefined || availableSet.has(name) || nativeNames.includes(name))
  const shellCliRefs = shellNames.map((name) => '`tools.' + name + '`').join(' / ')
  const shellShapeText = [
    ...(shellNames.includes('bash') && shellNames.includes('pwsh')
      ? ['`bash` / `pwsh` → foreground `{ kind, cwd, exitCode, stdout: { text, truncated }, stderr: { text, truncated } }` (background/promoted variants also exist)']
      : shellNames.filter((n) => n !== 'win_bash').map((n) => '`' + n + '` → foreground `{ kind, cwd, exitCode, stdout: { text, truncated }, stderr: { text, truncated } }`')),
    ...(shellNames.includes('win_bash')
      ? ['`win_bash` → `{ exitCode, stdout, stderr }` with plain-string streams (plus `jobId` for background jobs, `stdoutTruncated` / `stdoutSpillPath` on overflow)']
      : []),
  ].map((part) => ' · ' + part).join('')
  const compactShellShapes = shellNames.map((name) => name === 'win_bash'
    ? '`win_bash` → `.stdout`'
    : '`' + name + '` → `.stdout.text`')
  const sharedGuidance = shared
    ? [
        '',
        '### LiveShare visitor turn',
        '',
        '`' + run + '` is the program entry for this turn' + (run === DEFAULT_RUN_TOOL_NAME ? '' : ' and replaces every `' + input.runToolName + '` reference in the preset instructions')
          + '. LiveShare limits this turn to its shared-session tool surface: reading and searching, ordinary non-file tools, bounded file edits when the share permits writing, and programs. Shell and terminal tools, subagents, workflow and preset orchestration tools, and other plugin tools are unavailable; program-only calls remain subject to those same share checks.',
        '',
        'A restriction denial is a limit of this shared turn, not a preset load failure. Complete permitted work directly and solo; when a request requires an unavailable capability, tell the user which part the host owner must run locally. Do not retry denied tools or try to bypass the share guard.',
      ]
    : []
  const introduction = nativeOnly
    ? 'This session runs in Code Mode with a native whitelist: ' + nativeNames.map((name) => '`' + name + '`').join(', ')
      + '. Every other registered tool—including MCP tools, external plugin tools, and non-whitelist tools owned by this preset—is program-only. Reach them through `tools.<name>(...)` inside ' + run + '.'
    : 'This session runs in Code Mode. The tools in your tool list are called directly, exactly as usual. A second, larger set of tools is deliberately **not** in your context: every MCP tool, and every tool contributed by a plugin outside this preset. Reach them from inside ' + run + '.'

  if (input.compactSection === true) {
    // Keep detailed remedies in runtime errors instead of repeating them on every request.
    const compactLines = [
      '## Code Mode',
      '',
      introduction,
      '',
      '- Every `' + run + '` call must include a non-empty `code` program. Pass an explicit `timeoutMs` for long builds or tests instead of polling.',
      python
        ? '- Async Python program with `await tools.<name>({...})`; filter and aggregate inside the program before printing or returning.'
        : (retained
          ? '- Retained TypeScript REPL (`await tools.<name>({...}`): pass filtered results to `inspect(...)` or leave a final expression; avoid top-level `return`.'
          : '- Async TypeScript body (`await tools.<name>({...}`): filter and aggregate inside the program before returning.'),
      '- Core results are named-field objects (`read` → `.lines[].text`, `glob` → `.paths`, `grep` → `.matches`, `web_fetch` → `.body.content`' + (compactShellShapes.length > 0 ? ', ' + compactShellShapes.join(', ') : '') + '); run independent read-only calls with `Promise.all` and execute CLIs via ' + (shellCliRefs || 'a registered shell tool') + '.',
      '- Discover hidden tools on demand with `tools.' + searchTool + '({ query })`, `tools.' + describeTool + '({ name })`, or `tools.' + listTool + '({})`.',
    ]
    // Coordinators need the evidence and ordering contract, not the full REPL tutorial.
    if (nativeNames.some(name => name === 'dispatch_ledger' || name === 'reverse_board' || name === 'swarm_board')) {
      compactLines.push(
        '- Use `file_path` for file tools. A `truncated: true` or `ref://` preview is incomplete: retrieve only the missing evidence with offsets or `cache_warmup_result` before parsing or deciding.',
        python
          ? '- Await all sub-calls. Handle partial failures explicitly; completed operations are not rolled back.'
          : '- Await all sub-calls. Use `Promise.allSettled` when reads may fail independently; report failures with their source. Completed operations are not rolled back.',
        '- Serialize dependent writes and check their effects before testing. Keep the exit code and first useful diagnostic. A queued job or delegated result is not acceptance; verify the artifact within your role.',
      )
    }
    return [...compactLines, ...sharedGuidance].join('\n')
  }

  // Examples must run as written: `tools.read` returns a `{ path, offset, lines, totalLines }`
  // envelope, not file text. Calling string methods on it throws, so the example reads
  // `lines[].text`.
  const example = python
    ? [
        '```py',
        '# standard tools and hidden tools alike',
        'import asyncio',
        'found = await tools.glob({"pattern": "src/**/*.ts"})',
        'pages = await asyncio.gather(*(tools.read({"file_path": p}) for p in found["paths"]))',
        '[l["text"] for page in pages for l in page["lines"] if "TODO" in l["text"]]',
        '```',
      ]
    : [
        '```js',
        '// standard tools and hidden tools alike',
        'const { paths } = await tools.glob({ pattern: "src/**/*.ts" })',
        'const pages = await Promise.all(paths.map((p) => tools.read({ file_path: p })))',
        retained
          ? 'pages.flatMap((r) => r.lines.filter((l) => l.text.includes("TODO")).map((l) => l.text))'
          : 'return pages.flatMap((r) => r.lines.filter((l) => l.text.includes("TODO")).map((l) => l.text))',
        '```',
      ]
  const commonProgramTools = ['read', 'glob', 'grep', 'edit', 'write', 'read_image', 'ask_user_question', 'subagent', 'bash', 'pwsh', 'win_bash']
    .filter((name) => !nativeNames.includes(name) && (availableSet === undefined || availableSet.has(name)))
  const whitelistGuidance = nativeOnly
    ? [
        'Whenever another instruction names a non-whitelist tool, it means the corresponding `tools.<name>(...)` call inside ' + run + ', never a top-level call.'
          + (commonProgramTools.length > 0
            ? ' Common mappings: ' + commonProgramTools.map((name) => '`' + name + '` → `tools.' + name + '`').join(', ') + '.'
            : ''),
      ]
    : []
  const lines = [
    '## Code Mode',
    '',
    introduction,
    ...sharedGuidance,
    '',
    ...whitelistGuidance,
    ...(whitelistGuidance.length > 0 ? [''] : []),
    '### Calling tools from a program',
    '',
    ...example,
    '',
    python
      ? (retained
        ? '- A retained Python REPL: top-level await and a final expression. Its variables and imported modules survive into your later programs in this session.'
        : '- Async Python program: top-level await works; print or evaluate a final expression to produce output.')
      : (retained
        ? '- A retained TypeScript REPL: top-level declarations, await, and a final expression. Its variables and imported modules survive into your later programs in this session.'
        : '- Erasable TypeScript, run as the body of an async function: top-level await and return work.'),
    !python && retained
      ? '- Only what you pass to inspect(...values) (or a sole final expression when nothing was inspected) reaches the conversation; every intermediate result stays in the program, so filter and aggregate there. Never write a top-level `return` (an early `return` inside `if` is a SyntaxError in the REPL).'
      : '- Only what you inspect(...values), return, or console.log reaches the conversation; every intermediate result stays in the program, so filter and aggregate there instead of returning raw payloads.',
    '- Every `' + run + '` call must include a non-empty `code` program. `description` and `timeoutMs` are metadata only and never a substitute; a metadata-only call is rejected and executes nothing.',
    '- File, search, and shell tool results are named-field objects, never bare strings — read the field, not the envelope (`job_list` and `list_agents` are the only bare arrays):',
    '  `read` → `{ path, offset, lines: [{ number, text }], totalLines }` · `glob` → `{ root, paths }` · `grep` → `{ matches: [{ path, lineNumber, line }] }` · `edit` → `{ path, before, after }` · `write` → `{ path, operation, before, after }`' + shellShapeText + ' · `web_fetch` → `{ url, statusCode, body: { kind: "html" | "text", content: string }, truncated }` · `job_output` → `{ text, job }` · `read_image` → `{ path, image }` · `skill` → `{ name, content }` · `subagent` → `{ kind, name }`.',
    '- When a result is marked `truncated: true`, its text is an incomplete prefix: do not `JSON.parse` it as a complete payload; fetch a narrower URL, page the endpoint, or request a smaller representation.',
    python
      ? '- Read the field: `page["lines"]`, `match["text"]`. Calling `.split()`, `.splitlines()` or `in` on the envelope itself is always wrong.'
      : '- Read the field: `r.lines.map((l) => l.text)`. Calling `.map`, `.filter`, `.split` or `in` on the envelope itself is always wrong.',
    '- Anything not listed above (MCP tools, hidden plugin tools) answers with its **declared output schema**: call `' + describeTool + '({ name })` and read the top-level keys before picking a field. One discovery call is far cheaper than the `TypeError` that loses the whole program.',
    '- Discovery returns whole objects too: `' + listTool + '` answers `{ tools: [{ name, description, namespace }] }`, `' + searchTool + '` answers `{ tools: [{ name, namespace, description, parameters, output? }], fallback? }`, and `' + describeTool + '` answers `{ found, name?, namespace?, description?, parameters?, output? }`.',
    !python && retained
      ? '- Tool argument objects and evaluated values must be lossless JSON: **never leave `undefined` in an object property value** — `{ a: x.opt }` fails the call when `x.opt === undefined`. Omit the key, write `x.opt ?? null`, or inspect it with `inspect(x)`.'
      : '- Tool argument objects and `return` values must be lossless JSON: **never leave `undefined` in an object property value** — `{ a: x.opt }` fails the call when `x.opt === undefined`. Omit the key, write `x.opt ?? null`, or print it with `inspect` / `console.log`.',
    '- Parameter keys: `read`, `edit`, `write`, and `read_image` take `file_path` (not `path`); `glob` and `grep` take `path`' + (shellNames.length > 0 ? '; ' + shellNames.map((name) => '`' + name + '`').join(', ') + ' take `workdir` (not `cwd`)' : '') + '.',
    '- Before `edit`, read the file and copy an `old_string` that occurs exactly once; `old_string` and `new_string` must differ. Use `glob` to confirm an unknown path before `read` or `edit`: a missing path is a tool error, not an empty result.',
    // 程序文本本身的两类陷阱：写错了连求值都进不去，报错还没有行号。措辞只描述事实，不给自动改写。
    ...(python ? [] : [
      '- Paths and regexes: write a Windows path with forward slashes (`C:/Users/...`) or wrap it in `String.raw`; a literal `C:\\Users` inside an ordinary string is read as the escape `\\U` and the program never starts (`Expected unicode escape`). Inside ordinary JS strings regex escapes also collapse silently (backslash-s becomes s, backslash-b becomes backspace) — build grep patterns with String.raw tagged templates or regex literals, or double backslashes.',
      ...(retained
        ? [
            '- Modules in the retained REPL: dynamic import works — `await import(\'node:fs\')` is a built-in and `await import(\'./src/x.ts\')` resolves relative to the session\'s initial working directory (whereas `process.cwd()` and relative file paths follow the current session directory on each call); imported local `.ts` files must contain erasable TypeScript only (no enum, namespace, or constructor parameter properties). Static top-level `import`/`export` is a SyntaxError under script grammar (`sourceType: module`); CommonJS `require` / `module` and host packages like `import(\'vscode\')` are unavailable.',
            '- Retained REPL scope: each call copies prior top-level bindings into a fresh scope (mutating an object persists; reassigning a primitive only updates that call\'s copy). Either use a copied name or redeclare it — never self-reference in `let x = x + 1`, avoid `var` inside blocks, and never declare `__$binding_*` identifiers.',
            '- Retained environment lifetime: variables survive only while the same retained environment stays alive. After idle release (default 30 minutes without calls), sandbox mode change, workspace-root change, reset, or process restart, retained variables are cleared and a <system-reminder> will tell you when a fresh environment is active — recreate variables there instead of assuming they persisted.',
          ]
        : [
            '- A program is not a module: `import(\'./src/x.ts\')` and `import(\'vscode\')` cannot resolve — the program runs in a fresh process with no module graph. Read files with `tools.read`; `await import(\'node:fs\')` works only for Node built-ins.',
          ]),
      '- `process.env` is empty inside the program: on Windows `os.tmpdir()` then returns a bogus relative `undefined\\temp` path, and credentialed CLIs (`gh`, `git`, `npm`) spawned via `node:child_process` miss `TEMP`, `HOME`, `APPDATA`, and auth tokens. Run shell and CLI commands through the registered shell tool on `tools` — ' + (shellCliRefs || '`tools.win_bash` / `tools.bash` / `tools.pwsh` (whichever is registered)') + ' (only registered names exist on `tools`; when unsure check `typeof tools.<name> === "function"`).',
    ]),
    '- Prefer batching multi-step read/search chains inside one ' + run + ' program instead of issuing many sequential single-tool turns.',
    '- Independent read-only calls may overlap under Promise.all; mutating calls run alone, in submission order.',
    '- A failed sub-call rejects (a `glob`/`grep` path that does not exist fails too); under Promise.all one rejection fails the whole program and aborts its unfinished siblings, so try/catch or Promise.allSettled calls that may fail. Completed calls are real side effects and are not rolled back.',
    '',
    '### Discovery API (callable from inside a program)',
    '',
    '- tools.' + listTool + '({ namespace? }) - every callable tool as { name, description, namespace }, hidden ones included.',
    '- tools.' + searchTool + '({ query, limit?, namespace? }) - ranked matches with their full parameter schemas and output schema when the tool declares one; the intended first step. Query with the English keywords the tool is likely named and described with (tool names and descriptions are English); a phrase in another language is only matched literally.',
    '- tools.' + describeTool + '({ name }) - one tool description, its complete parameter schema, and its output schema when declared.',
    '',
    'If a hidden tool name is called directly instead of from a program, the call is refused and the refusal names the discovery call to make.',
  ]
  return lines.join('\n')
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
  if (value === undefined || value === null) return [...fallback]
  if (!Array.isArray(value)) throw new TypeError('codemode: expected an array of tool names')
  const out: string[] = []
  for (const entry of value) {
    const name = nonEmptyString(entry)
    if (name === undefined) throw new TypeError('codemode: tool names must be non-empty strings')
    if (!out.includes(name)) out.push(name)
  }
  return out
}

function positiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return fallback
  return value
}

function nonNegativeNumber(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
  return value
}
