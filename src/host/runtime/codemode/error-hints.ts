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
  /** Shell tool names actually reachable on `tools` (e.g. ['win_bash']); prevents hints naming absent shells. */
  readonly shellTools?: readonly string[]
}

interface HintRule {
  readonly match: (message: string, ctx: ProgramErrorHintContext) => boolean
  readonly hint: (ctx: ProgramErrorHintContext) => string
}

const MAX_SCAN_CHARS = 2048
const BACKSPACE_CHAR = String.fromCharCode(8)

/** Format shell tool references from live catalog facts; falls back to naming all three with a check caveat. */
function shellToolsRef(ctx: ProgramErrorHintContext): string {
  const live = (ctx.shellTools ?? []).filter((name) => typeof name === 'string' && name.length > 0)
  if (live.length > 0) return live.map((name) => '`tools.' + name + '`').join(' or ')
  return 'the registered shell tool on `tools` (`tools.win_bash`, `tools.bash`, or `tools.pwsh` — check which exists)'
}

/** Short stream-field hint that never claims `.stdout.text` for `win_bash` (which returns plain strings). */
function shellFieldHintPart(ctx: ProgramErrorHintContext): string {
  const live = (ctx.shellTools ?? []).filter((name) => typeof name === 'string' && name.length > 0)
  const fields: string[] = []
  if (live.length === 0 || live.includes('win_bash')) fields.push('`win_bash` → `.stdout` (plain string)')
  const posixShells = live.length === 0 ? ['bash/pwsh'] : live.filter((name) => name !== 'win_bash')
  if (posixShells.length > 0) fields.push('`' + posixShells.join('`/`') + '` → `.stdout.text`')
  return fields.join(', ')
}

const HINT_RULES: readonly HintRule[] = Object.freeze([
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && /Expected unicode escape|Invalid Unicode escape|Bad escaped character|Octal escape/i.test(msg),
    hint: () => 'Use forward slashes for Windows paths (C:/Users/...) or wrap paths/regexes in `String.raw` to avoid backslash escape syntax errors.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && (msg.includes('sourceType: module') || msg.includes('Cannot use import statement outside a module')),
    hint: () => 'Top-level static `import`/`export` is a SyntaxError here: the REPL compiles programs with script grammar, not as ES modules. Use dynamic `await import(...)` with a quoted specifier (for example node:fs) instead; `require` is also unavailable.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && (ctx.programFormat === 'repl' || ctx.programFormat === 'scoped-repl' || ctx.programFormat === 'script')
      && /Illegal return statement|return.*outside of function/i.test(msg),
    hint: () => 'The retained REPL does not allow top-level `return`; pass values to `inspect(...)` or leave a final expression.',
  },
  {
    match: (msg) => /undefined.*not.*(?:valid )?JSON|cannot serialize undefined|property value.*undefined|lossless JSON/i.test(msg),
    hint: () => 'Completion values and tool arguments must be lossless JSON: no `undefined` in object properties OR array items (such as Promise.all of helpers returning undefined). Omit keys or use `?? null`, and end side-effect-only scripts with `inspect(...)` plus a plain string last line.',
  },
  {
    match: (msg) => msg.includes('grep pattern rejected by ripgrep') || msg.includes(BACKSPACE_CHAR),
    hint: () => 'Regex rejected or stray backspace (U+0008): JS string escapes rewrite regex tokens (backslash-b becomes a backspace character, backslash-s becomes the letter s, escaped parentheses turn into grouping). Build patterns with `String.raw` tagged templates or write each backslash twice in strings, and wrap fallible grep calls in try/catch or Promise.allSettled.',
  },
  {
    match: (msg) => msg.includes('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') || msg.includes('strip-only mode'),
    hint: () => 'Importing local .ts files runs in Node strip-only mode: enum, namespace, and constructor parameter properties (private fields in constructor params) are unsupported. Read such source with `tools.read` instead of import(), or import only erasable TypeScript and Node built-ins.',
  },
  {
    match: (msg) => msg.includes('undefined') && (msg.includes('/temp') || msg.includes(String.fromCharCode(92) + 'temp')),
    hint: (ctx) => '`process.env` is empty here, so on Windows `os.tmpdir()` returns a bogus relative `undefined\\temp` path. Write temp files to a known absolute directory and run CLIs via ' + shellToolsRef(ctx) + '.',
  },
  {
    match: (msg) => msg.includes('ENOENT') && /\bENOENT\b/.test(msg),
    hint: (ctx) => 'File or directory missing, or an empty-env path broke: `process.env` is empty inside `code_run` (paths built from `process.env.X` contain undefined, and Windows `os.tmpdir()` can return `undefined\\temp`). Verify paths with `tools.glob` or use absolute paths, and run shell commands via ' + shellToolsRef(ctx) + '.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python' && msg.includes('ReferenceError:') && msg.includes(' is not defined'),
    hint: () => 'A referenced variable is not defined in this call: retained REPL bindings are cleared when the environment restarts, resets, or is idle-released, and a failed program may not have committed new declarations. Redeclare and initialize the variable or helper function in this program.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && msg.includes('is not a function')
      && /\.(?:split|splitlines|trim|includes|match|replace|slice|map|filter)\b/.test(msg),
    hint: (ctx) => 'Tool results are named-field objects rather than bare strings (`read` → `.lines[].text`, `grep` → `.matches`, `web_fetch` → `.body.content`, ' + shellFieldHintPart(ctx) + '). Call string methods on those fields, not on the envelope object.',
  },
  {
    match: (msg, ctx) => ctx.language !== 'python'
      && /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|require is not defined/i.test(msg),
    hint: (ctx) => 'CommonJS `require` and host packages are unavailable inside `code_run`; read workspace files with `tools.read` and run CLIs via ' + shellToolsRef(ctx) + '.',
  },
  {
    match: (msg, ctx) => ctx.kind === 'timeout' || /\btimed?\s*out\b/i.test(msg),
    hint: (ctx) => ctx.timeoutMaxMs !== undefined
      ? 'For long builds or tests, pass an explicit larger `timeoutMs` (up to ' + String(ctx.timeoutMaxMs) + ' ms) in one call instead of short retries or polling loops.'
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
