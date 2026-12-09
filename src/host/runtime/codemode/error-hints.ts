/**
 * Just-in-time actionable error hints for `code_run` program failures.
 * Keeps edge-case guidance out of the permanent system prompt and surfaces
 * one concise hint only when a program actually hits a known failure pattern.
 */

export interface ProgramErrorHintContext {
  readonly kind?: string
  readonly language?: string
  readonly programFormat?: string
  readonly timeoutMaxMs?: number
}

interface HintRule {
  readonly match: (message: string, ctx: ProgramErrorHintContext) => boolean
  readonly hint: (ctx: ProgramErrorHintContext) => string
}

const MAX_SCAN_CHARS = 2048

const HINT_RULES: readonly HintRule[] = Object.freeze([
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && /Expected unicode escape|Invalid Unicode escape|Bad escaped character|Octal escape/i.test(msg),
    hint: () => 'Use forward slashes for Windows paths (`C:/Users/...`) or wrap paths/regexes in `String.raw` to avoid backslash escape syntax errors.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && (ctx.programFormat === 'repl' || ctx.programFormat === 'scoped-repl' || ctx.programFormat === 'script')
      && /Illegal return statement|return.*outside of function/i.test(msg),
    hint: () => 'The retained REPL does not allow top-level `return`; pass values to `inspect(...)` or leave a final expression.',
  },
  {
    match: (msg) => /undefined.*not.*(?:valid )?JSON|cannot serialize undefined|property value.*undefined|lossless JSON/i.test(msg),
    hint: () => 'Tool arguments and returned values must be valid JSON without `undefined` properties: omit optional keys or use `?? null`.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && /is not a function/i.test(msg)
      && /\.(?:split|splitlines|trim|includes|match|replace|slice|map|filter)\b/i.test(msg),
    hint: () => 'Tool results are named-field objects rather than bare strings (e.g. `read` → `.lines[].text`, `grep` → `.matches`, `bash`/`pwsh` → `.stdout.text`, `web_fetch` → `.body`).',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|require is not defined/i.test(msg),
    hint: () => 'CommonJS `require` and host packages are unavailable inside `code_run`; read workspace files with `tools.read` and run CLIs via `tools.bash`/`tools.pwsh`.',
  },
  {
    match: (msg) => /ENOENT.*(?:git|gh|npm|node|python)|spawn .* ENOENT|process\.env/i.test(msg),
    hint: () => '`process.env` is empty inside `code_run`; execute shell and credentialed CLI commands through `tools.bash`, `tools.pwsh`, or `tools.win_bash`.',
  },
  {
    match: (msg, ctx) => ctx.kind === 'timeout' || /\btimed?\s*out\b/i.test(msg),
    hint: (ctx) => ctx.timeoutMaxMs !== undefined
      ? `For long builds or tests, pass an explicit larger \`timeoutMs\` (up to ${String(ctx.timeoutMaxMs)} ms) in one call instead of short retries or polling loops.`
      : 'For long builds or tests, pass an explicit larger `timeoutMs` in one call instead of short retries or polling loops.',
  },
])

/** Return at most one concise actionable hint suffix, or empty string when none applies. */
export function actionableProgramErrorHint(
  failureText: string,
  context: ProgramErrorHintContext = {},
): string {
  if (typeof failureText !== 'string' || failureText.length === 0) return ''
  // Slice before running regexes to keep matching O(1) even on multi-megabyte stack dumps.
  const head = failureText.length > MAX_SCAN_CHARS ? failureText.slice(0, MAX_SCAN_CHARS) : failureText
  for (const rule of HINT_RULES) {
    if (rule.match(head, context)) {
      return '\nHint: ' + rule.hint(context)
    }
  }
  return ''
}
