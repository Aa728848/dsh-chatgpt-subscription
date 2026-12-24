// 只有可证明的结构才换成预览；小结果、失败集、源码、契约和混合证据一律回退原文。
// 历史 preview 与其 refId 是常量，存储过期、淘汰或释放都不得回写历史。

import {
  CACHE_WARMUP_DEFAULTS,
  parseStructuredResultRows,
  type PreviewBudget,
  type ProjectionResult,
  type ProjectionStrategy,
  type ProjectToolResultInput,
  type StoredResultReference,
  type ToolResultBlock,
} from './contracts.ts'
import { cacheWarmupBudget } from './budget.ts'

const TOOL_SUBAGENT = /(?:^|[-_/])(?:subagent|agent|task|delegate|ralph|teammate)(?:[-_/]|$)/i

const TOOL_SOURCE = /(?:^|[-_/])(?:read|view|cat|open|edit|write|patch|apply_patch|notebook|document|diff)(?:[-_/]|$)/i

const TOOL_RETRIEVAL = /^(?:read|web_fetch|grep|glob)$/

export const CACHE_WARMUP_PTC_TRANSPORT_TOOLS: ReadonlySet<string> = new Set(['run_code', 'code_run'])

export function isPtcTransportName(name: string): boolean {
  return CACHE_WARMUP_PTC_TRANSPORT_TOOLS.has(name)
}

const MULTI_OUTPUT_MIN_CHARS = 20_000

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

const SPILL_NOTICE =
  /\n\n\((?:Omitted \d+ bytes\.|More bytes were omitted\.)(?: Omitted \d+ images\.)? Full formatted result stored at: ([^\r\n]+?)(?:\. Use read with offset\/limit, or grep this path to search within it)?\.\)\s*$/

async function readSpillFile(filePath: string): Promise<string | undefined> {
  try {
    const { stat, readFile } = await import('node:fs/promises')
    const stats = await stat(filePath)
    if (!stats.isFile()) return undefined
    if (stats.size > CACHE_WARMUP_DEFAULTS.maxResultBytes) return undefined
    return await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
}

interface SpillResolution {
  text: string
  spilled: boolean
  recovered: boolean
}

async function resolveSpillText(raw: string): Promise<SpillResolution> {
  const match = SPILL_NOTICE.exec(raw)
  if (match === null) return { text: raw, spilled: false, recovered: false }
  const filePath = match[1]!.trim()
  const full = filePath === '' ? undefined : await readSpillFile(filePath)
  if (full !== undefined) return { text: full, spilled: true, recovered: true }
  return { text: raw.slice(0, match.index), spilled: true, recovered: false }
}

// 剥掉 ANSI/CSI 与回车，否则颜色码会挡住锚点匹配，且重新序列化时转义会膨胀。
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '').replace(/\r/g, '')
}

function lineCost(line: string, jsonEscaped: boolean): number {
  return jsonEscaped ? JSON.stringify(line).length : line.length + 1
}

interface PreviewSection {
  lines: string[]
  optional?: boolean
}

function fitSections(sections: readonly PreviewSection[], maxChars: number, jsonEscaped = false): string | undefined {
  const lines: string[] = []
  let used = 0
  const trailingNewlineAllowance = jsonEscaped ? 2 : 1
  for (const section of sections) {
    if (section.optional === true) continue
    for (const line of section.lines) {
      used += lineCost(line, jsonEscaped)
      lines.push(line)
    }
  }
  if (used > maxChars + trailingNewlineAllowance) return undefined
  for (const section of sections) {
    if (section.optional !== true) continue
    const size = section.lines.reduce((sum, line) => sum + lineCost(line, jsonEscaped), 0)
    if (used + size > maxChars + trailingNewlineAllowance) continue
    for (const line of section.lines) lines.push(line)
    used += size
  }
  return lines.join('\n')
}

interface TestEvidence {
  summary: string[]
  failures: string[]
}

function extractTestEvidence(text: string): TestEvidence | undefined {
  const summary: string[] = []
  const failures: string[] = []
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (
      /^(?:FAIL|FAILED|✗|✕|×)\s+\S/.test(trimmed) ||
      /^not ok \d+ - /.test(trimmed) ||
      /^●\s+\S/.test(trimmed) ||
      /^--- FAIL:\s/.test(trimmed)
    ) {
      failures.push(clip(trimmed, 240))
      continue
    }
    if (
      /^Test Files\s+\d/.test(trimmed) ||
      /^Tests\s+\d/.test(trimmed) ||
      /^Test Suites:\s/.test(trimmed) ||
      /^Snapshots:\s/.test(trimmed) ||
      /^Time:\s/.test(trimmed) ||
      /^={2,}.*\b\d+ (?:failed|passed|error)/.test(trimmed) ||
      /^\d+ (?:failed|passed), \d+ (?:passed|failed)/.test(trimmed)
    ) {
      summary.push(clip(trimmed, 200))
    }
  }
  if (summary.length === 0 && failures.length === 0) return undefined
  // 只有「失败行」而没有汇总行时，还要求正文里出现测试语汇，否则可能只是普通日志。
  if (summary.length === 0 && !/\b(?:test|tests|spec|suite|assert)\b/i.test(text.slice(0, 4000))) return undefined
  return { summary, failures }
}

function buildTestSections(evidence: TestEvidence): PreviewSection[] {
  const sections: PreviewSection[] = [
    { lines: [`failures: ${evidence.failures.length} (complete set)`] },
  ]
  if (evidence.failures.length > 0) sections.push({ lines: evidence.failures.map((line) => `  ${line}`) })
  if (evidence.summary.length > 0) {
    sections.push({ lines: ['summary:', ...evidence.summary.map((line) => `  ${line}`)] })
  }
  return sections
}

const SHELL_ERROR_LINE =
  /(?:error|fatal|panic|traceback|exception|EACCES|EPERM|ENOENT|EEXIST|ELIFECYCLE|ERR!|FAILED|permission denied|cannot |could not |not found)/i

const TS_DIAGNOSTIC_HEADER = /^(?:.+?\(\d+,\d+\):\s+error\s+TS\d+:|.+?:\d+:\d+\s+-\s+error\s+TS\d+:)/

const SHELL_ERROR_MAX_LINES = 25

const SHELL_ERROR_MAX_CHARS = 6_500

function isTsDiagnosticDetailLine(raw: string): boolean {
  if (/^\s{2,}\S/.test(raw)) return true
  if (/^\d+\s+\|/.test(raw.trimStart())) return true
  if (/^~+$/.test(raw.trim())) return true
  return false
}

function looksLikeGlobResult(text: string): boolean {
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  if (lines.length < 10) return false
  let paths = 0
  let pathWithSepOrExt = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.length > 400) return false
    if (GREP_LINE.test(trimmed)) return false
    if (/^===.*===$/.test(trimmed)) return false
    if (/['"[\]{}()]/.test(trimmed)) return false
    if (/\s/.test(trimmed)) continue
    if (/^[-*+]$/.test(trimmed)) continue
    paths += 1
    if (/[\\/]/.test(trimmed) || /\.[A-Za-z0-9]{1,8}$/.test(trimmed)) pathWithSepOrExt += 1
  }
  return paths / lines.length >= 0.9 && pathWithSepOrExt / lines.length >= 0.8
}

function isBareFilePathLine(trimmed: string): boolean {
  const unquoted = trimmed.replace(/^['"]|['"],?$/g, '').trim()
  if (unquoted.length === 0 || unquoted.length > 300 || /\s/.test(unquoted)) return false
  return /[\\/]/.test(unquoted) && /\.[A-Za-z0-9]{1,8}$/.test(unquoted) && !/:(\d+)/.test(unquoted)
}

function isMixedEvidenceOutput(text: string): boolean {
  if (text.includes('[cache-warmup preview]')) return true
  if (
    /^(?:===\s+.+?(?:\s+===)?|---\s+(?!a\/\S).+?(?:\s+---)?)$/m.test(text) ||
    /^###\s+\S/m.test(text) ||
    /^--\s+.+\s+--$/m.test(text)
  ) {
    return true
  }
  const lines = text.split('\n')
  let inspectStringConcat = 0
  let jsonPropertyLines = 0
  for (const raw of lines.slice(0, 200)) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    // 内嵌单行 JSON 对象/数组（如 console.log(JSON.stringify(r)) 与其它日志混打）：
    if (
      trimmed.length > 80 &&
      ((trimmed.startsWith('{"') && (trimmed.endsWith('}') || trimmed.includes('":'))) ||
        (trimmed.startsWith('[{"') && trimmed.includes('":')))
    ) {
      return true
    }
    // 多行 pretty-printed JSON 属性行（如 `"path": "..."`, `"root": "."`）：
    if (/^"[A-Za-z0-9_$-]+"\s*:/.test(trimmed)) {
      jsonPropertyLines += 1
      if (jsonPropertyLines >= 2) return true
    }
    // util.inspect 打印长字符串属性时的 `'...\n' +` 拼接行：
    if (/^['"].*\\n['"]\s*\+$/.test(trimmed)) {
      inspectStringConcat += 1
      if (inspectStringConcat >= 2) return true
    }
  }
  return false
}

function looksLikeShellOutput(text: string): boolean {
  if (isMixedEvidenceOutput(text)) return false
  if (/(?:exit code|exited with code|process exited with code)[:=\s]+-?\d+/i.test(text)) return true
  if (/\[exit code: -?\d+\]/i.test(text)) return true
  if (/^EXIT=-?\d+$/m.test(text)) return true
  if (/^Traceback \(most recent call last\):/m.test(text)) return true
  if (/^(?:[A-Za-z]*Error|Exception): /m.test(text) && /^\s+at\s+\S/m.test(text)) return true
  const lines = text.split('\n')
  let grepLikes = 0
  let errors = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    // npm pack 的文件清单只是元数据；stream-error.d.ts 之类文件名不是构建错误。
    if (/^npm notice\s/.test(trimmed)) continue
    if (/^(?:PASS\b|[✓✔]|ok\s+\d+\b)/.test(trimmed)) continue
    if (/^stdout\s+\|\s+/.test(trimmed)) continue
    if (/^\(node:\d+\)\s+\[\w+\]\s+Warning:/.test(trimmed)) continue
    if (isBareFilePathLine(trimmed)) continue
    if (GREP_LINE.test(trimmed) && !TS_DIAGNOSTIC_HEADER.test(trimmed)) {
      grepLikes += 1
      if (grepLikes >= 2) return false
    }
    if (/^\s*(?:0|no)\s+(?:errors?|failures?|failed)\b/i.test(trimmed)) continue
    if (SHELL_ERROR_LINE.test(line)) errors += 1
  }
  return errors >= 1
}

/** Program transport failures (`code_run` / `run_code`): keep the exception and `Hint:` lines non-optional. */
function buildProgramErrorSections(text: string, budgetMaxChars: number): PreviewSection[] {
  const nonEmpty = text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '')
  const hints: string[] = []
  for (const line of nonEmpty) {
    const trimmed = line.trim()
    if (trimmed.startsWith('Hint:') && hints.length < 3) hints.push(clip(trimmed, 520))
  }
  const finiteBudget = Number.isFinite(budgetMaxChars) ? budgetMaxChars : 8_000
  const headBudget = Math.min(1_600, Math.max(320, finiteBudget - 1_400))
  const head: string[] = []
  let headUsed = 0
  for (const line of nonEmpty) {
    const trimmed = line.trim()
    if (trimmed.startsWith('Hint:') || trimmed.startsWith('File sandbox:') || /^at\s/.test(trimmed)) continue
    const clipped = clip(trimmed, 360)
    if (head.length >= 10 || headUsed + clipped.length + 1 > headBudget) {
      if (head.length > 0) break
      continue
    }
    head.push(clipped)
    headUsed += clipped.length + 1
  }
  const shownHints: string[] = []
  let hintUsed = 0
  const hintBudget = Math.min(1_200, Math.max(320, finiteBudget - headUsed - 600))
  for (const hint of hints) {
    if (hintUsed + hint.length + 1 > hintBudget) continue
    shownHints.push(hint)
    hintUsed += hint.length + 1
  }
  if (shownHints.length === 0 && hints.length > 0) {
    const fitChars = Math.max(120, Math.min(520, finiteBudget - headUsed - 120))
    shownHints.push(clip(hints[0]!, fitChars))
  }
  const contextTail: string[] = []
  for (const line of nonEmpty.slice(-8)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('Hint:') || trimmed.startsWith('File sandbox:')) continue
    contextTail.push(clip(trimmed, 160))
  }
  const sections: PreviewSection[] = []
  if (head.length > 0) sections.push({ lines: head })
  // Non-optional so fitSections never drops it when budget gets tight; clip limit is 520, not head/tail's 160.
  if (shownHints.length > 0) sections.push({ lines: shownHints })
  const sandbox = nonEmpty.find((line) => line.trim().startsWith('File sandbox:'))
  if (sandbox !== undefined) sections.push({ lines: [clip(sandbox.trim(), 200)], optional: true })
  if (contextTail.length > 0) sections.push({ lines: ['tail:', ...contextTail], optional: true })
  if (sections.length === 0) sections.push({ lines: ['program failed (no error text)'] })
  return sections
}

function buildShellSections(text: string): PreviewSection[] | undefined {
  const lines = text.split('\n')
  const errors: string[] = []
  const hintLines: string[] = []
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim()
    if (trimmedLine.startsWith('Hint:') && hintLines.length < 3 && !hintLines.includes(clip(trimmedLine, 520))) {
      hintLines.push(clip(trimmedLine, 520))
    }
  }
  const hintCost = hintLines.reduce((sum, h) => sum + h.length + 1, 0)
  const errorsBudget = Math.max(1_200, SHELL_ERROR_MAX_CHARS - hintCost - 120)
  let errorCount = 0
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (/^npm notice\s/.test(trimmed)) continue
    if (/^\[exit code: -?\d+\]/i.test(trimmed)) continue
    if (/^\s*(?:0|no)\s+(?:errors?|failures?|failed)\b/i.test(trimmed)) continue
    if (/^(?:PASS\b|[✓✔]|ok\s+\d+\b)/.test(trimmed)) continue
    if (/^stdout\s+\|\s+/.test(trimmed)) continue
    if (/^\(node:\d+\)\s+\[\w+\]\s+Warning:/.test(trimmed)) continue
    if (isBareFilePathLine(trimmed)) continue
    if (TS_DIAGNOSTIC_HEADER.test(trimmed)) {
      errorCount += 1
      errors.push(`  ${clip(trimmed, 240)}`)
      let details = 0
      while (index + 1 < lines.length && details < 6) {
        const nextRaw = lines[index + 1]!
        const nextTrimmed = nextRaw.trim()
        if (nextTrimmed === '' || TS_DIAGNOSTIC_HEADER.test(nextTrimmed) || /^\[exit code: -?\d+\]/i.test(nextTrimmed)) {
          break
        }
        if (!isTsDiagnosticDetailLine(nextRaw)) break
        errors.push(`    ${clip(nextTrimmed, 240)}`)
        index += 1
        details += 1
      }
      continue
    }
    if (SHELL_ERROR_LINE.test(trimmed)) {
      errorCount += 1
      // 每行裁到 240 字符：25 行 ≈ 6050 字符，稳态预算是 8000，装得下。
      errors.push(`  ${clip(trimmed, 240)}`)
    }
  }
  // 错误集本身装不进一次预览时，宁可整段原样：半截错误清单比没有更危险。
  if (errorCount > 300 || errors.length > 600) return undefined
  const exitMatch =
    /(?:exit code|exited with code|process exited with code)[:=\s]+(-?\d+)/i.exec(text) ??
    /\[exit code: (-?\d+)\]/i.exec(text)
  const sections: PreviewSection[] = []
  if (exitMatch !== null) sections.push({ lines: [`exit code: ${exitMatch[1]}`] })
  // 必需段落的错误集必须**装得进**稳态预算：整份错误清单塞不下时，
  // 整条结果会退回原样（verbatim-budget），预览等于没有。
  // 这里只列前面若干行，剩下的明确写出来 —— 模型知道去 ref 里读完整清单，
  // 而不是拿到一份看不出被截断过的清单。
  const shownErrors: string[] = []
  let shownChars = 0
  for (const line of errors) {
    if (shownErrors.length >= SHELL_ERROR_MAX_LINES) break
    if (shownChars + line.length + 1 > errorsBudget) break
    shownErrors.push(line)
    shownChars += line.length + 1
  }
  const truncated = shownErrors.length < errors.length
  sections.push({
    lines: [
      truncated
        ? `errors: ${errorCount} (first ${shownErrors.length} shown; full set via ref)`
        : `errors: ${errorCount} (complete set)`,
    ],
  })
  if (shownErrors.length > 0) {
    const body = truncated
      ? [...shownErrors, `  … ${errors.length - shownErrors.length} more error lines (full list via ref)`]
      : shownErrors
    sections.push({ lines: body })
  }
  const nonEmpty = lines.map((line) => line.trimEnd()).filter((line) => line.trim() !== '')
  if (hintLines.length > 0) sections.push({ lines: hintLines })
  const head = nonEmpty.slice(0, 5).map((line) => `  ${clip(line.trim(), 160)}`)
  const tail = nonEmpty.slice(-5).map((line) => `  ${clip(line.trim(), 160)}`)
  if (head.length > 0) sections.push({ lines: ['head:', ...head], optional: true })
  if (tail.length > 0) sections.push({ lines: ['tail:', ...tail], optional: true })
  return sections
}

interface GrepEvidence {
  files: Map<string, { count: number; first: string }>
  total: number
}

const GREP_LINE = /^(.+?):(\d+)(?::(?:\d+:)?|\t|\|\s?|\s{2,})(.*)$/

function extractGrepEvidence(text: string): GrepEvidence | undefined {
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  if (lines.length < 10) return undefined
  const files = new Map<string, { count: number; first: string }>()
  let matched = 0
  for (const line of lines) {
    const match = GREP_LINE.exec(line)
    if (match === null) continue
    const file = match[1]!
    if (!/[\\/.]/.test(file) || file.length > 400) continue
    matched += 1
    const entry = files.get(file)
    if (entry === undefined) files.set(file, { count: 1, first: match[3]! })
    else entry.count += 1
  }
  if (matched < 10 || matched / lines.length < 0.8) return undefined
  return { files, total: matched }
}

function buildGrepSections(evidence: GrepEvidence): PreviewSection[] {
  const ranked = [...evidence.files.entries()].sort((left, right) => right[1].count - left[1].count)
  const shown = ranked.slice(0, 30)
  const sections: PreviewSection[] = [
    { lines: [`matches: ${evidence.total} across ${ranked.length} files`] },
    { lines: ['by file:', ...shown.map(([file, entry]) => `  ${clip(file, 120)}: ${entry.count}`)] },
  ]
  if (ranked.length > shown.length) {
    sections.push({ lines: [`  … ${ranked.length - shown.length} more files (full list via ref)`] })
  }
  sections.push({
    lines: ['first matches:', ...shown.slice(0, 8).map(([file, entry]) => `  ${clip(file, 80)}: ${clip(entry.first, 120)}`)],
    optional: true,
  })
  return sections
}

function buildGlobSections(text: string): PreviewSection[] {
  const paths = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const byExtension = new Map<string, number>()
  for (const entry of paths) {
    const dot = entry.lastIndexOf('.')
    const slash = Math.max(entry.lastIndexOf('/'), entry.lastIndexOf('\\'))
    const extension = dot > slash ? entry.slice(dot).toLowerCase() : '(none)'
    byExtension.set(extension, (byExtension.get(extension) ?? 0) + 1)
  }
  const top = [...byExtension.entries()].sort((left, right) => right[1] - left[1]).slice(0, 6)
  const sample = paths.slice(0, 10).map((entry) => `  ${clip(entry, 140)}`)
  if (paths.length > 10) sample.push(`  … ${paths.length - 10} more`)
  return [
    { lines: [`paths: ${paths.length}`] },
    { lines: ['by extension:', ...top.map(([extension, count]) => `  ${extension}: ${count}`)] },
    { lines: ['sample:', ...sample], optional: true },
  ]
}

function buildStructuredSections(text: string): PreviewSection[] | undefined {
  const parsed = parseStructuredResultRows(text)
  if (parsed === undefined) return undefined
  const sample = parsed.rows.slice(0, 3).map((row) => `  ${clip(JSON.stringify(row), 240)}`)
  return [
    { lines: [`rows: ${parsed.rows.length}`, `fields: ${parsed.fields.join(', ')}`] },
    { lines: ['sample:', ...sample], optional: true },
  ]
}

const LINE_NUMBER_PREFIX = /^\s*\d+(?::(?:\s|$)|-\s{2,}|\t|\|(?:\s|$)|→\s?)/

function stripLineNumberPrefix(line: string): string {
  return line.replace(LINE_NUMBER_PREFIX, '')
}

const READ_NUMBERED_LINE = /^\s*(\d+)(?::(?:\s|$)|\t|\|(?:\s|$)|→\s?)(.*)$/

const OUTLINE_DECLARATION = /^(?:(?:export|default|declare|async|public|private|protected|static|readonly|abstract)\s+)*(?:function|class|interface|type|enum|const|let|var|def)\s+[A-Za-z_$][\w$]*/

function buildFileOutlineSections(text: string): PreviewSection[] | undefined {
  const declarations: string[] = []
  let numberedLines = 0
  let previousLine = 0
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue
    const matched = READ_NUMBERED_LINE.exec(raw)
    // PTC 混合输出、命令行、分节头与多文件拼接都不是单一 read 结果。
    if (matched === null) return undefined
    const lineNumber = Number(matched[1])
    if (!Number.isSafeInteger(lineNumber) || lineNumber <= previousLine) return undefined
    previousLine = lineNumber
    numberedLines += 1
    // 只要顶层声明；函数体里的局部 const/let/var 既不是导航符号，也会撑爆预算。
    if (/^\s/.test(matched[2]!)) continue
    const code = matched[2]!.trim()
    if (!OUTLINE_DECLARATION.test(code)) continue
    declarations.push('  L' + matched[1] + ' ' + clip(code, 180))
    if (declarations.length > 200) return undefined
  }
  if (numberedLines < 5 || declarations.length === 0) return undefined
  return [
    { lines: ['declarations: ' + declarations.length + ' (recognized set; complete)'] },
    { lines: declarations },
  ]
}


function buildJsonReadOutlineSections(text: string): PreviewSection[] | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const lines = record.lines
  if (!Array.isArray(lines) || lines.length < 5) return undefined
  const numbered: string[] = []
  let previousLine = 0
  for (const entry of lines) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const item = entry as Record<string, unknown>
    if (!Number.isSafeInteger(item.number) || typeof item.text !== 'string') return undefined
    const number = item.number as number
    if (number <= previousLine) return undefined
    previousLine = number
    numbered.push(String(number) + ': ' + item.text)
  }
  const reconstructed = numbered.join('\n')
  if (looksLikeContract(reconstructed)) return undefined
  const sections = buildFileOutlineSections(reconstructed)
  if (sections === undefined) return undefined
  if (typeof record.path !== 'string' || record.path.trim() === '') return sections
  return [
    // 路径是可选元数据；绝对路径装不下时省略它，不能因此丢掉完整声明集合。
    { lines: ['path: ' + clip(record.path, 180)], optional: true },
    ...sections,
  ]
}

function decodeOutlineEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([\da-f]+)|amp|lt|gt|quot|apos);/gi, (whole, decimal, hex) => {
    if (decimal !== undefined || hex !== undefined) {
      const point = Number.parseInt(decimal ?? hex, decimal !== undefined ? 10 : 16)
      if (Number.isSafeInteger(point) && point >= 0 && point <= 0x10FFFF) {
        try { return String.fromCodePoint(point) } catch { return whole }
      }
      return whole
    }
    const key = whole.slice(1, -1).toLowerCase()
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[key] ?? whole
  })
}

function cleanOutlineHeading(text: string): string {
  return decodeOutlineEntities(text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function buildWebOutlineSections(text: string): PreviewSection[] | undefined {
  let title = ''
  const headings: Array<{ level: number, text: string }> = []
  if (/<(?:html|head|body|h[1-3])(?:\s|>)/i.test(text)) {
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(text)
    if (titleMatch !== null) title = cleanOutlineHeading(titleMatch[1]!)
    const pattern = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const heading = cleanOutlineHeading(match[2]!)
      if (heading !== '') headings.push({ level: Number(match[1]), text: heading })
      if (headings.length > 100) return undefined
    }
  } else {
    const pattern = /^ {0,3}(#{1,3})\s+(.+?)\s*#*\s*$/gm
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const heading = match[2]!.trim()
      if (heading !== '') headings.push({ level: match[1]!.length, text: clip(heading, 180) })
      if (headings.length > 100) return undefined
    }
  }
  if (title === '' && headings.length === 0) return undefined
  const lines = ['headings: ' + headings.length + ' (complete set)']
  if (title !== '') lines.push('title: ' + clip(title, 180))
  return [
    { lines },
    { lines: headings.map((heading) => '  H' + heading.level + ' ' + clip(heading.text, 180)) },
  ]
}

function planRetrievalOutline(text: string, toolName: string): Extract<ProjectionPlan, { kind: 'preview' }> | undefined {
  if (toolName === 'read') {
    const sections = buildJsonReadOutlineSections(text) ?? buildFileOutlineSections(text)
    return sections === undefined ? undefined : { kind: 'preview', strategy: 'file-outline', sections }
  }
  if (toolName === 'web_fetch') {
    const sections = buildWebOutlineSections(text)
    return sections === undefined ? undefined : { kind: 'preview', strategy: 'web-outline', sections }
  }
  return undefined
}

interface ShellMetadata {
  exitCode?: number
  status?: string
}

function shellMetadataOf(holder: Record<string, unknown>): ShellMetadata | undefined {
  const job = isPlainRecord(holder.job) ? holder.job : undefined
  let exitCode: number | undefined
  if (typeof holder.exitCode === 'number' && Number.isFinite(holder.exitCode)) {
    exitCode = holder.exitCode
  }
  if (exitCode === undefined && typeof job?.exitCode === 'number' && Number.isFinite(job.exitCode)) {
    exitCode = job.exitCode as number
  }
  if (exitCode === undefined && typeof job?.detail === 'string') {
    const matched = /(?:exit code|exited with code|process exited with code)\s*[:=]?\s*(-?\d+)/i.exec(job.detail)
    if (matched !== null) exitCode = Number(matched[1])
  }
  const status = typeof job?.status === 'string' ? job.status : undefined
  if (exitCode === undefined && status === undefined) return undefined
  return {
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(status === undefined ? {} : { status }),
  }
}

function withShellMetadata(sections: PreviewSection[], meta: ShellMetadata | undefined): PreviewSection[] {
  if (meta === undefined) return sections
  const lines: string[] = []
  const hasExit = sections.some((section) => section.lines[0]?.startsWith('exit code:'))
  if (meta.exitCode !== undefined && !hasExit) lines.push(`exit code: ${meta.exitCode}`)
  if (meta.status !== undefined) lines.push(`status: ${meta.status}`)
  if (lines.length === 0) return sections
  return [{ lines }, ...sections]
}

function looksLikeContract(text: string): boolean {
  let declarations = 0
  for (const raw of text.split('\n').slice(0, 800)) {
    const line = stripLineNumberPrefix(raw)
    if (/^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type)\s+[A-Za-z_$][\w$]*/.test(line)) declarations += 1
    if (declarations >= 2) return true
  }
  return false
}

function isEmbeddedDiffInBuildOrTestLog(text: string): boolean {
  const firstNonEmpty = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '')
  if (firstNonEmpty === undefined) return false
  // 以 diff/patch 或 commit 头开头的输出本身就是补丁查看命令（git diff / git show），保持原样。
  if (
    firstNonEmpty.startsWith('diff --git ')
    || firstNonEmpty.startsWith('--- a/')
    || firstNonEmpty.startsWith('+++ b/')
    || firstNonEmpty.startsWith('@@ ')
    || /^(?:commit\s+)?[0-9a-f]{7,40}\b/.test(firstNonEmpty)
  ) {
    return false
  }
  const hasTestSummary = extractTestEvidence(text) !== undefined
  const hasExitCode =
    /\[exit code: -?\d+\]/i.test(text)
    || /(?:exit code|exited with code|process exited with code)[:=\s]+-?\d+/i.test(text)
  const hasNpmScriptHeader = /^>\s+\S+@\S+\s+\S+/m.test(text)
  return hasTestSummary || (hasExitCode && hasNpmScriptHeader)
}

function looksLikeSourceCode(text: string): boolean {
  const hasDiff = /^diff --git\s+/m.test(text) || /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text)
  if (hasDiff && !isEmbeddedDiffInBuildOrTestLog(text)) return true
  let fences = 0
  for (const line of text.split('\n').slice(0, 600)) {
    if (stripLineNumberPrefix(line).trim().startsWith('```')) fences += 1
  }
  if (fences >= 4) return true
  let code = 0
  let numbered = 0
  let nonEmpty = 0
  let inEmbeddedDiffHunk = false
  for (const raw of text.split('\n').slice(0, 600)) {
    if (raw.trim() === '') continue
    if (hasDiff) {
      if (raw.startsWith('diff --git ') || raw.startsWith('--- a/') || raw.startsWith('+++ b/') || raw.startsWith('@@ ')) {
        inEmbeddedDiffHunk = true
        continue
      }
      if (inEmbeddedDiffHunk && (raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' '))) {
        continue
      }
      inEmbeddedDiffHunk = false
    }
    if (LINE_NUMBER_PREFIX.test(raw)) numbered += 1
    const trimmed = stripLineNumberPrefix(raw).trim()
    if (trimmed === '') continue
    nonEmpty += 1
    if (
      /^(?:import|export|from|const|let|var|function|class|interface|type|enum|async|await|return|if|for|while|switch|case|break|continue|try|catch|finally|throw|new|public|private|protected|static|readonly|def|using|namespace|package|#include|#pragma)\b/.test(
        trimmed,
      ) ||
      /^[})\];]/.test(trimmed) ||
      /^(?:\/\/|\/\*|\*)/.test(trimmed) ||
      /^<\/?[A-Za-z][\w.-]*/.test(trimmed)
    ) {
      code += 1
    }
  }
  if (numbered >= 5) return true
  return nonEmpty >= 10 && code / nonEmpty >= 0.45
}

function isJsonDocument(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length < 2) return false
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (first === '"' && last === '"') {
    try {
      return typeof JSON.parse(trimmed) === 'string'
    } catch {
      return false
    }
  }
  if (first !== '{' && first !== '[') return false
  if ((first === '{' && last === '}') || (first === '[' && last === ']')) {
    try {
      const value: unknown = JSON.parse(trimmed)
      return typeof value === 'object' && value !== null
    } catch {
      // 落入下方的截断对象判定。
    }
  }
  // DSH 的 50K 输出上限可能正好截断一个 JSON 对象。此时没有完整可解析文档，
  // 但前几个字段已经足以证明它是 envelope，而不是一份裸 shell/glob 日志。
  if (first === '{') {
    let fields = 0
    for (const line of trimmed.split('\n').slice(0, 24)) {
      if (/^\s*"[^"]+"\s*:/.test(line)) fields += 1
    }
    return fields >= 2
  }
  return false
}

const JSON_ENVELOPE_LOG_KEYS = ['stdout', 'stderr', 'output', 'logs', 'log', 'text'] as const

const JSON_ENVELOPE_MAX_OTHER_CHARS = 800

interface EnvelopeBinding {
  record: Record<string, unknown>
  key: string
  nested?: { key: string; record: Record<string, unknown> }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rebuildEnvelope(binding: EnvelopeBinding, innerPreview: string): string {
  if (binding.nested === undefined) {
    return JSON.stringify({ ...binding.record, [binding.key]: innerPreview })
  }
  return JSON.stringify({
    ...binding.record,
    [binding.nested.key]: { ...binding.nested.record, [binding.key]: innerPreview },
  })
}

function envelopeShellLength(binding: EnvelopeBinding): number {
  if (binding.nested === undefined) {
    return JSON.stringify({ ...binding.record, [binding.key]: '' }).length
  }
  return JSON.stringify({
    ...binding.record,
    [binding.nested.key]: { ...binding.nested.record, [binding.key]: '' },
  }).length
}

function parseJsonCandidate(text: string):
  | { kind: 'string'; decoded: string }
  | { kind: 'object'; record: Record<string, unknown>; wrappedInString: boolean }
  | undefined {
  const trimmed = text.trim()
  if (trimmed.length < 2) return undefined
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (first === '"' && last === '"') {
    try {
      const inner: unknown = JSON.parse(trimmed)
      if (typeof inner !== 'string') return undefined
      const innerTrimmed = inner.trim()
      if (innerTrimmed.startsWith('{') && innerTrimmed.endsWith('}')) {
        try {
          const innerObj: unknown = JSON.parse(innerTrimmed)
          if (innerObj !== null && typeof innerObj === 'object' && !Array.isArray(innerObj)) {
            return { kind: 'object', record: innerObj as Record<string, unknown>, wrappedInString: true }
          }
        } catch {
          // 内部不是 JSON 对象，按普通序列化字符串处理。
        }
      }
      return { kind: 'string', decoded: inner }
    } catch {
      return undefined
    }
  }
  if (first === '{' && last === '}') {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { kind: 'object', record: parsed as Record<string, unknown>, wrappedInString: false }
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractJsonEnvelopeLogField(
  text: string,
  toolName: string,
): {
  envelope?: EnvelopeBinding
  plan: Extract<ProjectionPlan, { kind: 'preview' }>
} | undefined {
  const candidate = parseJsonCandidate(text)
  if (candidate === undefined) return undefined

  if (candidate.kind === 'string') {
    const clean = stripAnsi(candidate.decoded)
    if (isJsonDocument(clean) || isMixedEvidenceOutput(clean)) return undefined
    const plan = planPlainTextProjection(clean, toolName)
    if (plan.kind !== 'preview') return undefined
    return { plan }
  }

  const { record } = candidate
  const candidates: Array<{ binding: EnvelopeBinding; text: string }> = []
  for (const key of JSON_ENVELOPE_LOG_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) {
      candidates.push({ binding: { record, key }, text: value })
    }
  }
  // 1 层嵌套：顶层某个属性本身是对象，里面带一个白名单字段。
  for (const [outerKey, outerValue] of Object.entries(record)) {
    if (!isPlainRecord(outerValue)) continue
    for (const key of JSON_ENVELOPE_LOG_KEYS) {
      const value = outerValue[key]
      if (typeof value === 'string' && value.length > 0) {
        candidates.push({
          binding: { record, key, nested: { key: outerKey, record: outerValue } },
          text: value,
        })
      }
    }
  }
  if (candidates.length === 0) return undefined
  // 取最长的那个白名单字段：要换掉的是**主体**，不是某个附注。
  // 排序稳定，所以长度相同时顶层字段优先于嵌套字段。
  candidates.sort((left, right) => right.text.length - left.text.length)
  const picked = candidates[0]!
  const binding = picked.binding
  const candidateText = picked.text
  const boundKey = binding.key
  const nested = binding.nested
  // 装着被绑定日志字段的那个对象：顶层信封，或 1 层嵌套里的内层对象。
  const holder = nested === undefined ? record : nested.record

  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (nested === undefined ? key === boundKey : key === nested.key) continue
    // 其余字段若包含长段源码或契约，视为混合证据，整体保持原样。
    if (typeof value === 'string' && (value.length > 400 || looksLikeSourceCode(value) || looksLikeContract(value))) {
      return undefined
    }
    rest[key] = value
  }
  let restJson: string
  if (nested === undefined) {
    restJson = JSON.stringify(rest)
  } else {
    const innerRest: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(nested.record)) {
      if (key === boundKey) continue
      if (typeof value === 'string' && (value.length > 400 || looksLikeSourceCode(value) || looksLikeContract(value))) {
        return undefined
      }
      innerRest[key] = value
    }
    restJson = JSON.stringify({ ...rest, [nested.key]: innerRest })
  }
  if (restJson.length > JSON_ENVELOPE_MAX_OTHER_CHARS) return undefined

  const cleanField = stripAnsi(candidateText)
  if (isJsonDocument(cleanField) || isMixedEvidenceOutput(cleanField)) return undefined
  const plan = planPlainTextProjection(cleanField, toolName)
  if (plan.kind !== 'preview') {
    // `job_output` / `win_bash` 把退出码放在**同级**元数据里（`job.detail` 写着
    // "exit code: 1"），正文里没有：正文因此「不像」shell 日志。但信封元数据已经
    // 证明它来自 shell 工具，按 shell 输出处理（退出码从元数据补进来）。
    if (plan.strategy === 'verbatim-unparsed') {
      const meta = shellMetadataOf(holder)
      if (meta !== undefined) {
        const sections = buildShellSections(cleanField)
        if (sections !== undefined) {
          return {
            envelope: binding,
            plan: { kind: 'preview', strategy: 'shell-output', sections: withShellMetadata(sections, meta) },
          }
        }
      }
    }
    // 超长的多节正文（分节头 + 若干节）也能结构化。
    const multiSection = planMultiSectionProjection(cleanField)
    if (multiSection !== undefined) return { envelope: binding, plan: multiSection }
    return undefined
  }
  return { envelope: binding, plan }
}

interface CanonicalGrepMatch {
  path: string
  lineNumber: number
  line: string
}

interface CanonicalReadResult {
  path: string
  offset?: number
  lines: Array<{ number: number; text: string }>
}

function canonicalGlobPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const paths: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined
    paths.push(entry)
  }
  return paths
}

function canonicalGrepMatches(value: unknown): CanonicalGrepMatch[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const matches: CanonicalGrepMatch[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry)) return undefined
    if (typeof entry.path !== 'string') return undefined
    if (!Number.isSafeInteger(entry.lineNumber)) return undefined
    if (typeof entry.line !== 'string') return undefined
    matches.push({ path: entry.path, lineNumber: entry.lineNumber as number, line: entry.line })
  }
  return matches
}

function canonicalReadResult(value: unknown): CanonicalReadResult | undefined {
  if (!isPlainRecord(value)) return undefined
  if (typeof value.path !== 'string' || value.path.trim() === '') return undefined
  if (!Array.isArray(value.lines) || value.lines.length === 0) return undefined
  const lines: Array<{ number: number; text: string }> = []
  for (const entry of value.lines) {
    if (!isPlainRecord(entry)) return undefined
    if (!Number.isSafeInteger(entry.number)) return undefined
    if (typeof entry.text !== 'string') return undefined
    lines.push({ number: entry.number as number, text: entry.text })
  }
  return {
    path: value.path,
    ...(typeof value.offset === 'number' && Number.isFinite(value.offset) ? { offset: value.offset } : {}),
    lines,
  }
}

function findGrepBinding(record: Record<string, unknown>):
  | { binding: EnvelopeBinding; matches: CanonicalGrepMatch[] }
  | undefined {
  const top = canonicalGrepMatches(record.matches)
  if (top !== undefined) return { binding: { record, key: 'matches' }, matches: top }
  for (const [outerKey, outerValue] of Object.entries(record)) {
    if (!isPlainRecord(outerValue)) continue
    const nested = canonicalGrepMatches(outerValue.matches)
    if (nested !== undefined) {
      return {
        binding: { record, key: 'matches', nested: { key: outerKey, record: outerValue } },
        matches: nested,
      }
    }
  }
  return undefined
}

function findGlobBinding(record: Record<string, unknown>):
  | { binding: EnvelopeBinding; paths: string[]; root?: string }
  | undefined {
  const top = canonicalGlobPaths(record.paths)
  if (top !== undefined) {
    return {
      binding: { record, key: 'paths' },
      paths: top,
      ...(typeof record.root === 'string' ? { root: record.root } : {}),
    }
  }
  for (const [outerKey, outerValue] of Object.entries(record)) {
    if (!isPlainRecord(outerValue)) continue
    const nested = canonicalGlobPaths(outerValue.paths)
    if (nested !== undefined) {
      return {
        binding: { record, key: 'paths', nested: { key: outerKey, record: outerValue } },
        paths: nested,
        ...(typeof outerValue.root === 'string' ? { root: outerValue.root } : {}),
      }
    }
  }
  return undefined
}

function buildGrepEnvelopeSections(matches: readonly CanonicalGrepMatch[]): PreviewSection[] {
  const files = new Map<string, { count: number; first: string }>()
  for (const match of matches) {
    const entry = files.get(match.path)
    if (entry === undefined) files.set(match.path, { count: 1, first: match.line })
    else entry.count += 1
  }
  return buildGrepSections({ files, total: matches.length })
}

function buildGlobEnvelopeSections(paths: readonly string[], root: string | undefined): PreviewSection[] {
  const sections = buildGlobSections(paths.join('\n'))
  if (root === undefined) return sections
  return [{ lines: [`root: ${clip(root, 160)}`] }, ...sections]
}

function extractStructuredToolEnvelope(text: string): {
  binding: EnvelopeBinding
  plan: Extract<ProjectionPlan, { kind: 'preview' }>
  storeContent: string
} | undefined {
  const candidate = parseJsonCandidate(text)
  if (candidate === undefined || candidate.kind !== 'object') return undefined
  const { record } = candidate

  // 复合信封（不止一个成员）不能走这条路：只替一个字段会把别的成员留在预览外面，
  // 而留在外面的成员又会让外壳超预算。复合信封交给复合摘要。
  if (collectCompositeEntries(record).length !== 1) return undefined

  const grep = findGrepBinding(record)
  if (grep !== undefined) {
    // 外壳（信封里其余字段的序列化长度）必须装得下，否则整条结果会退回原样。
    if (envelopeShellLength(grep.binding) > JSON_ENVELOPE_MAX_OTHER_CHARS) return undefined
    return {
      binding: grep.binding,
      plan: { kind: 'preview', strategy: 'grep-results', sections: buildGrepEnvelopeSections(grep.matches) },
      storeContent: JSON.stringify(record, null, 2),
    }
  }
  const glob = findGlobBinding(record)
  if (glob !== undefined) {
    if (envelopeShellLength(glob.binding) > JSON_ENVELOPE_MAX_OTHER_CHARS) return undefined
    return {
      binding: glob.binding,
      plan: {
        kind: 'preview',
        strategy: 'glob-results',
        sections: buildGlobEnvelopeSections(glob.paths, glob.root),
      },
      storeContent: JSON.stringify(record, null, 2),
    }
  }
  return undefined
}

interface CompositeEntryBase {
  key: string
  jsonLength: number
}

interface CompositeReadEntry extends CompositeEntryBase {
  kind: 'read'
  path: string
  lineCount: number
  first: number
  last: number
  firstLines: string[]
}

interface CompositeGrepEntry extends CompositeEntryBase {
  kind: 'grep'
  total: number
  files: Array<{ path: string; count: number }>
}

interface CompositeGlobEntry extends CompositeEntryBase {
  kind: 'glob'
  count: number
  root?: string
  sample: string[]
}

interface CompositeLogEntry extends CompositeEntryBase {
  kind: 'log'
  chars: number
  exitCode?: number
  status?: string
  summary: string[]
}

type CompositeEntry =
  | CompositeReadEntry
  | CompositeGrepEntry
  | CompositeGlobEntry
  | CompositeLogEntry

function logSummaryOf(text: string): string[] {
  const lines = text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '')
  const errorLines = lines.filter((line) => SHELL_ERROR_LINE.test(line)).length
  const summary: string[] = []
  if (errorLines > 0) summary.push(`errors: ${errorLines}`)
  for (const line of lines.slice(-2)) summary.push(clip(line.trim(), 160))
  return summary
}

function classifyCompositeEntry(key: string, value: Record<string, unknown>): CompositeEntry | undefined {
  const jsonLength = JSON.stringify(value)?.length ?? 0

  const matches = canonicalGrepMatches(value.matches)
  if (matches !== undefined) {
    const counts = new Map<string, number>()
    for (const match of matches) counts.set(match.path, (counts.get(match.path) ?? 0) + 1)
    const files = [...counts.entries()]
      .map(([path, count]) => ({ path, count }))
      .sort((left, right) => right.count - left.count)
    return { kind: 'grep', key, jsonLength, total: matches.length, files }
  }

  const paths = canonicalGlobPaths(value.paths)
  if (paths !== undefined) {
    return {
      kind: 'glob',
      key,
      jsonLength,
      count: paths.length,
      ...(typeof value.root === 'string' ? { root: value.root } : {}),
      sample: paths.slice(0, 3),
    }
  }

  const read = canonicalReadResult(value)
  if (read !== undefined) {
    let first = Number.POSITIVE_INFINITY
    let last = Number.NEGATIVE_INFINITY
    for (const line of read.lines) {
      if (line.number < first) first = line.number
      if (line.number > last) last = line.number
    }
    return {
      kind: 'read',
      key,
      jsonLength,
      path: read.path,
      lineCount: read.lines.length,
      first,
      last,
      firstLines: read.lines.slice(0, 2).map((line) => `${line.number}: ${line.text}`),
    }
  }

  for (const logKey of JSON_ENVELOPE_LOG_KEYS) {
    const logText = value[logKey]
    if (typeof logText !== 'string' || logText.length === 0) continue
    // The composite path must preserve the same verbatim invariant as the
    // single-log path. A JSON wrapper does not turn source, a contract or mixed
    // evidence into an ordinary build log that may be replaced by an outline.
    if (looksLikeSourceCode(logText) || looksLikeContract(logText) || isMixedEvidenceOutput(logText)) return undefined
    const meta = shellMetadataOf(value)
    return {
      kind: 'log',
      key,
      jsonLength,
      chars: logText.length,
      ...(meta?.exitCode === undefined ? {} : { exitCode: meta.exitCode }),
      ...(meta?.status === undefined ? {} : { status: meta.status }),
      summary: logSummaryOf(logText),
    }
  }
  return undefined
}

function collectCompositeEntries(record: Record<string, unknown>): CompositeEntry[] {
  const entries: CompositeEntry[] = []
  const push = (key: string, value: Record<string, unknown>): boolean => {
    const entry = classifyCompositeEntry(key, value)
    if (entry === undefined) return false
    entries.push(entry)
    return true
  }
  // 根本身就可能是一个成员（`{ text, job }`、`{ path, lines }`）。
  const root = classifyCompositeEntry('(root)', record)
  if (root !== undefined) entries.push(root)
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (isPlainRecord(item)) push(`${key}[${index}]`, item)
      })
      continue
    }
    if (!isPlainRecord(value)) continue
    if (push(key, value)) continue
    // 1 层嵌套：这个对象本身不是成员，但它的属性里可能是。
    for (const [subKey, subValue] of Object.entries(value)) {
      if (isPlainRecord(subValue)) push(`${key}.${subKey}`, subValue)
    }
  }
  return entries
}

function buildCompositeSections(entries: readonly CompositeEntry[]): PreviewSection[] {
  const allReads = entries.every((entry) => entry.kind === 'read')
  const shown = entries.slice(0, 20)
  const summaries: string[] = []
  const firstLines: string[] = []
  const details: string[] = []
  for (const entry of shown) {
    if (entry.kind === 'read') {
      summaries.push(`  ${clip(entry.key, 60)}: ${clip(entry.path, 120)} lines ${entry.first}-${entry.last} (${entry.lineCount})`)
      continue
    }
    if (entry.kind === 'grep') {
      summaries.push(`  ${clip(entry.key, 60)}: grep matches=${entry.total} across ${entry.files.length} files`)
      for (const file of entry.files.slice(0, 3)) {
        summaries.push(`    ${clip(file.path, 100)}: ${file.count}`)
      }
      continue
    }
    if (entry.kind === 'glob') {
      const root = entry.root === undefined ? '' : ` root=${clip(entry.root, 80)}`
      summaries.push(`  ${clip(entry.key, 60)}: glob paths=${entry.count}${root}`)
      for (const sample of entry.sample) summaries.push(`    ${clip(sample, 140)}`)
      continue
    }
    const state = [
      entry.exitCode === undefined ? '' : `exit code=${entry.exitCode}`,
      entry.status === undefined ? '' : `status=${entry.status}`,
    ].filter((part) => part !== '').join(' ')
    summaries.push(`  ${clip(entry.key, 60)}: log chars=${entry.chars}${state === '' ? '' : ` (${state})`}`)
    for (const line of entry.summary) details.push(`      ${clip(line, 160)}`)
  }
  if (entries.length > shown.length) {
    summaries.push(`  … ${entries.length - shown.length} more entries (full list via ref)`)
  }
  for (const entry of shown.slice(0, 3)) {
    if (entry.kind !== 'read') continue
    firstLines.push(`    ${clip(entry.path, 100)}`)
    for (const line of entry.firstLines) firstLines.push(`      ${clip(line, 160)}`)
  }
  const sections: PreviewSection[] = [
    {
      lines: [
        allReads
          ? `reads: ${entries.length} (complete set)`
          : `results: ${entries.length} (complete set)`,
      ],
    },
    { lines: summaries },
  ]
  const extra = [...firstLines, ...details]
  if (extra.length > 0) {
    sections.push({ lines: [allReads ? 'first lines:' : 'detail:', ...extra], optional: true })
  }
  return sections
}

interface BatchReadRecord {
  path: string
  first: number
  last: number
  lineCount: number
}

function canonicalBatchReadRecords(value: readonly unknown[]): BatchReadRecord[] | undefined {
  const records: BatchReadRecord[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry)) return undefined
    if (typeof entry.path !== 'string' || entry.path.trim() === '') return undefined
    if (!Array.isArray(entry.lines) || entry.lines.length === 0) return undefined
    let first = Number.POSITIVE_INFINITY
    let last = Number.NEGATIVE_INFINITY
    let previous = -1
    for (const line of entry.lines) {
      if (!isPlainRecord(line)) return undefined
      if (!Number.isSafeInteger(line.number)) return undefined
      if (typeof line.text !== 'string') return undefined
      const number = line.number as number
      if (number <= previous) return undefined
      previous = number
      if (number < first) first = number
      if (number > last) last = number
    }
    records.push({ path: entry.path, first, last, lineCount: entry.lines.length })
  }
  return records.length > 0 ? records : undefined
}

const MAX_PARALLEL_READS = 64
const MAX_PARALLEL_CHARS = 4 * 1024 * 1024

/** Only project known read results. Keep every failed index in the preview or keep the original. */
function parallelReadPlan(values: readonly unknown[]): ProjectionPlan | undefined {
  if (values.length < 2 || values.length > MAX_PARALLEL_READS) return
  const lines: string[] = []
  let readCount = 0
  for (const [index, member] of values.entries()) {
    if (!isPlainRecord(member)) return
    if (member.status === 'rejected') {
      if (!('reason' in member) || Object.keys(member).length !== 2) return
      lines.push(`  [${index}] rejected (see ref for reason)`)
      continue
    }
    if (member.status !== 'fulfilled' || Object.keys(member).length !== 2 || !isPlainRecord(member.value)) return
    if (Object.keys(member.value).some(key => !['path', 'lines', 'offset', 'totalLines'].includes(key))) return
    const record = canonicalBatchReadRecords([member.value])?.[0]
    if (!record) return
    readCount++
    lines.push(`  [${index}] ${JSON.stringify(clip(record.path, 140))} lines ${record.first}-${record.last}`)
  }
  if (!readCount) return
  return { kind: 'preview', strategy: 'batch-results', sections: [{
    lines: [`parallel reads: ${readCount} fulfilled, ${values.length - readCount} rejected (zero-based; full results in ref)`, ...lines],
  }] }
}

function allowParallelReads(input: ProjectToolResultInput): boolean {
  return input.parallelReads === true && isPtcTransportName(input.toolName) && input.navigation === true
    && !input.preserveVerbatim && !input.isError
}

interface BatchEditRecord {
  path: string
  beforeChars: number
  afterChars: number
}

function canonicalBatchEditRecords(value: readonly unknown[]): BatchEditRecord[] | undefined {
  const records: BatchEditRecord[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry)) return undefined
    if (typeof entry.path !== 'string' || entry.path.trim() === '') return undefined
    if (typeof entry.before !== 'string' || typeof entry.after !== 'string') return undefined
    if (entry.before === '' && entry.after === '') return undefined
    records.push({ path: entry.path, beforeChars: entry.before.length, afterChars: entry.after.length })
  }
  return records.length > 0 ? records : undefined
}

function buildBatchReadSections(records: readonly BatchReadRecord[], maxChars: number): PreviewSection[] {
  const lines: string[] = []
  let used = 0
  let shown = 0
  for (const record of records) {
    const line = `  ${clip(record.path, 140)} lines ${record.first}-${record.last} (${record.lineCount})`
    if (shown > 0 && used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
    shown += 1
  }
  const sections: PreviewSection[] = [
    { lines: [`reads: ${records.length} (complete set; source kept verbatim in the ref)`] },
    { lines },
  ]
  if (shown < records.length) {
    sections.push({ lines: [`  … ${records.length - shown} more files (full list via ref)`] })
  }
  return sections
}

function buildBatchEditSections(records: readonly BatchEditRecord[], maxChars: number): PreviewSection[] {
  const lines: string[] = []
  let used = 0
  let shown = 0
  for (const record of records) {
    const line = `  ${clip(record.path, 140)} before ${record.beforeChars}ch → after ${record.afterChars}ch`
    if (shown > 0 && used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
    shown += 1
  }
  const sections: PreviewSection[] = [
    { lines: [`edits: ${records.length} (complete set; before/after bodies kept verbatim in the ref)`] },
    { lines },
  ]
  if (shown < records.length) {
    sections.push({ lines: [`  … ${records.length - shown} more files (full list via ref)`] })
  }
  return sections
}

function numberedTextRange(text: string): { first: number; last: number; lines: number } | undefined {
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  let count = 0
  let previous = 0
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue
    const matched = READ_NUMBERED_LINE.exec(raw)
    if (matched === null) return undefined
    const number = Number(matched[1])
    if (!Number.isSafeInteger(number) || number <= previous) return undefined
    previous = number
    if (number < first) first = number
    if (number > last) last = number
    count += 1
  }
  if (count === 0) return undefined
  return { first, last, lines: count }
}

// 批量读取只认行号完整、连续递增的记录；源码只在大纲导航或宿主已截断时换成大纲。
// 批量改写必须带 { path, before, after } 三字段；结果未超预算则原样保留，避免扰动缓存前缀。
function planBatchToolResult(
  text: string,
  toolName: string,
  budgetMaxChars: number,
  navigation: boolean | undefined,
  spilled: boolean,
): Extract<ProjectionPlan, { kind: 'preview' }> | undefined {
  if (!isPtcTransportName(toolName)) return undefined
  if (text.length <= budgetMaxChars) return undefined
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (Array.isArray(value)) {
    const grep = canonicalGrepMatches(value)
    if (grep !== undefined) {
      return { kind: 'preview', strategy: 'grep-results', sections: buildGrepEnvelopeSections(grep) }
    }
    const edits = canonicalBatchEditRecords(value)
    if (edits !== undefined) {
      return {
        kind: 'preview',
        strategy: 'batch-results',
        sections: buildBatchEditSections(edits, Math.max(400, budgetMaxChars - 200)),
      }
    }
    // 读取批次的正文是源码：明确导航，或结果已被截断时才换成大纲。
    if (navigation === true || spilled) {
      const reads = canonicalBatchReadRecords(value)
      if (reads !== undefined) {
        return {
          kind: 'preview',
          strategy: 'batch-results',
          sections: buildBatchReadSections(reads, Math.max(400, budgetMaxChars - 200)),
        }
      }
    }
    return undefined
  }
  if (!isPlainRecord(value)) return undefined
  // 「路径 → 带行号正文」映射：同样是源码，只在明确导航或已截断时换成大纲。
  if (navigation !== true && !spilled) return undefined
  const keys = Object.keys(value)
  if (keys.length < 2) return undefined
  const records: BatchReadRecord[] = []
  for (const key of keys) {
    const body = value[key]
    if (typeof body !== 'string') return undefined
    const range = numberedTextRange(body)
    if (range === undefined) return undefined
    records.push({ path: key, first: range.first, last: range.last, lineCount: range.lines })
  }
  return {
    kind: 'preview',
    strategy: 'batch-results',
    sections: buildBatchReadSections(records, Math.max(400, budgetMaxChars - 200)),
  }
}

function extractCompositeEnvelope(
  text: string,
  budgetMaxChars: number,
  oversized: boolean,
): Extract<ProjectionPlan, { kind: 'preview' }> | undefined {
  const candidate = parseJsonCandidate(text)
  if (candidate === undefined || candidate.kind !== 'object') return undefined
  const { record } = candidate
  const entries = collectCompositeEntries(record)
  if (entries.length === 0) return undefined
  const trigger =
    oversized ||
    entries.length >= 2 ||
    entries.some((entry) => entry.jsonLength > budgetMaxChars)
  if (!trigger) return undefined
  return {
    kind: 'preview',
    strategy: 'file-outline',
    sections: buildCompositeSections(entries),
    storeContent: JSON.stringify(record, null, 2),
  }
}

const OBS_COMPOSITE_HEADER = /^\[OBS \| tool=(?:run_code|code_run) \| target=[^\n]* \| status=[^\n]*\]\r?\n/
const OBS_TOP_LEVEL_MEMBER = /^ {2}([A-Za-z_$][\w$]*):(.*)$/

interface ObsCompositeMember {
  key: string
  shape: string
  chars: number
  head: string
}

function planObsCompositeProjection(
  text: string,
  budgetMaxChars: number,
  spilled: boolean,
  spillRecovered: boolean,
  preserveVerbatim: boolean,
): Extract<ProjectionPlan, { kind: 'preview' }> | undefined {
  if (text.length <= budgetMaxChars) return undefined
  if (preserveVerbatim) return undefined
  if (spilled && !spillRecovered) return undefined
  // 成员清单不是摘要：原文逐字节存入本插件持久 ref，上下文只放索引，因此不要求导航意图。
  const header = OBS_COMPOSITE_HEADER.exec(text)
  // cache-warmup 在瀑布中先于 observation-tagger 看到正文（外层后加 [OBS] 头），或直接 inspect({...})，
  // 所以头部可有可无；无头时必须符合 util.inspect 顶层成员与字面值形态，排除裸代码块或类型标签。
  const lines = (header !== null ? text.slice(header[0].length) : text).split('\n')
  if (lines[0]?.trim() !== '{') return undefined
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '}') {
      end = index
      break
    }
  }
  if (end < 0) return undefined
  const starts: Array<{ key: string; start: number; rest: string }> = []
  for (let index = 1; index < end; index += 1) {
    const matched = OBS_TOP_LEVEL_MEMBER.exec(lines[index]!)
    if (matched === null) continue
    starts.push({ key: matched[1]!, start: index, rest: matched[2] ?? '' })
  }
  // 单成员不是复合结果：正文可能就是模型唯一要的证据，不能换成清单。
  if (starts.length < 2) return undefined
  if (header === null && !starts.some((member) => {
    const rest = member.rest.trim()
    return rest.startsWith("'") || rest.startsWith('"') || rest.startsWith('{') || rest.startsWith('[')
  })) return undefined
  const members: ObsCompositeMember[] = []
  for (let index = 0; index < starts.length; index += 1) {
    const member = starts[index]!
    const stop = starts[index + 1]?.start ?? end
    let chars = 0
    for (let line = member.start; line < stop; line += 1) chars += lines[line]!.length + 1
    const rest = member.rest.trim()
    const shape = rest.startsWith('{') ? 'object' : rest.startsWith('[') ? 'array' : rest.startsWith("'") || rest.startsWith('"') ? 'string' : 'value'
    const head = clip(
      lines.slice(member.start, Math.min(stop, member.start + 3)).map((line) => line.trim()).filter((line) => line !== '').join(' / '),
      180,
    )
    members.push({ key: member.key, shape, chars, head })
  }
  const shown = members.slice(0, 6)
  const summaries = shown.map((member) => `  ${clip(member.key, 50)}: ${member.shape}, ${member.chars} chars — ${member.head}`)
  if (members.length > shown.length) summaries.push(`  … ${members.length - shown.length} more members (full list via ref)`)
  return {
    kind: 'preview',
    strategy: 'composite-manifest',
    sections: [
      { lines: [`obs composite: ${members.length} members (index only; bodies stay verbatim in the ref)`] },
      { lines: summaries },
      { lines: ['read exact member: cache_warmup_result query="  <member>:"; heads are orientation only.'], optional: true },
    ],
    storeContent: text,
  }
}

const MULTI_SECTION_HEADER = /^[A-Z][A-Z0-9]*(?:[ _/()-][A-Z0-9]+)*$/

function isMultiSectionHeader(trimmed: string): boolean {
  if (trimmed.length < 4) return false
  if (!MULTI_SECTION_HEADER.test(trimmed)) return false
  return /[ _/-]/.test(trimmed)
}

function buildMultiSectionSections(text: string): PreviewSection[] | undefined {
  const lines = text.split('\n')
  const headers: Array<{ name: string; start: number }> = []
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (!isMultiSectionHeader(trimmed)) continue
    // 分节头必须紧跟内容：后面是空的说明这只是正文里的一行大字。
    if ((lines[index + 1] ?? '').trim() === '') continue
    headers.push({ name: trimmed, start: index })
  }
  if (headers.length < 2) return undefined
  const summaries: string[] = []
  const firstLines: string[] = []
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index]!
    const end = headers[index + 1]?.start ?? lines.length
    const body = lines
      .slice(header.start + 1, end)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== '')
    let first = Number.POSITIVE_INFINITY
    let last = Number.NEGATIVE_INFINITY
    for (const line of body) {
      const matched = /^\s*(\d+)(?::|\t|\|)/.exec(line)
      if (matched === null) continue
      const number = Number(matched[1])
      if (number < first) first = number
      if (number > last) last = number
    }
    const range = Number.isFinite(first) && Number.isFinite(last) ? ` (${first}-${last})` : ''
    summaries.push(`  ${clip(header.name, 80)}: ${body.length} lines${range}`)
  }
  for (let index = 0; index < Math.min(headers.length, 3); index += 1) {
    const header = headers[index]!
    const end = headers[index + 1]?.start ?? lines.length
    const body = lines
      .slice(header.start + 1, end)
      .map((line) => line.trim())
      .filter((line) => line !== '')
    firstLines.push(`    ${clip(header.name, 80)}`)
    for (const line of body.slice(0, 2)) firstLines.push(`      ${clip(line, 160)}`)
  }
  return [
    { lines: [`sections: ${headers.length} (complete set)`] },
    { lines: summaries },
    { lines: ['first lines:', ...firstLines], optional: true },
  ]
}

function planMultiSectionProjection(text: string): Extract<ProjectionPlan, { kind: 'preview' }> | undefined {
  const sections = buildMultiSectionSections(text)
  if (sections === undefined) return undefined
  return { kind: 'preview', strategy: 'structured-rows', sections }
}

type ProjectionPlan =
  | {
      kind: 'preview'
      strategy: ProjectionStrategy
      sections: PreviewSection[]
      envelope?: EnvelopeBinding
      storeContent?: string
    }
  | { kind: 'verbatim'; strategy: ProjectionStrategy }

function planToolCatalogProjection(text: string, toolName: string): Extract<ProjectionPlan, { kind: 'preview' }> | undefined {
  if (!isPtcTransportName(toolName)) return undefined
  const candidate = parseJsonCandidate(text)
  if (candidate?.kind !== 'object') return undefined
  const record = candidate.record
  if (Object.keys(record).some(key => key !== 'tools' && key !== 'fallback')) return undefined
  if (!Array.isArray(record.tools) || record.tools.length === 0) return undefined
  const lines: string[] = []
  for (const entry of record.tools) {
    if (!isPlainRecord(entry)) return undefined
    if (typeof entry.name !== 'string' || entry.name.trim() === '') return undefined
    if (typeof entry.namespace !== 'string' || entry.namespace.trim() === '') return undefined
    if (typeof entry.description !== 'string') return undefined
    const name = entry.name.trim()
    const namespace = entry.namespace.trim()
    const description = entry.description.replace(/\s+/g, ' ').trim()
    lines.push(`  ${namespace}/${name}: ${clip(description, 180)}`)
  }
  const header = [`tools: ${record.tools.length} (complete name index; descriptions clipped)`]
  if (typeof record.fallback === 'string' && record.fallback.trim() !== '') {
    header.push('fallback: ' + clip(record.fallback.replace(/\s+/g, ' ').trim(), 240))
  }
  return {
    kind: 'preview',
    strategy: 'tool-catalog',
    sections: [{ lines: header }, { lines }],
  }
}

function isSuccessfulTestEvidence(text: string, evidence: TestEvidence): boolean {
  if (evidence.failures.length > 0 || evidence.summary.length === 0) return false
  if (!evidence.summary.some(line => /\b\d+\s+passed\b/i.test(line))) return false
  if (/(?:^|\s)[1-9]\d*\s+failed\b/i.test(text)) return false
  const exitMatch = /(?:exit code|exited with code|process exited with code)[:=\s]+(-?\d+)/i.exec(text)
    ?? /\[exit code: (-?\d+)\]/i.exec(text)
  if (exitMatch !== null && Number(exitMatch[1]) !== 0) return false
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim()
    if (trimmed === '' || /^npm notice\b/i.test(trimmed)) continue
    // 通过行与“0 failed / 0 errors”汇总是成功证据，不因包含 failed/error 字样误伤。
    if (/^(?:PASS\b|[✓✔]|ok\s+\d+)/i.test(trimmed)) continue
    // Vitest 的 stdout/stderr 标题是测试名称，可能合法包含 error/cannot；Node
    // warning 同样是运行日志而不是失败结论。独立 Error/FAIL/非零退出仍在下方拒绝。
    if (/^(?:stdout|stderr)\s*\|/i.test(trimmed)) continue
    if (/^\(node:\d+\).*Warning:/i.test(trimmed)) continue
    if (/^\s*(?:0|no)\s+(?:errors?|failures?|failed)\b/i.test(trimmed)) continue
    if (/\b\d+\s+passed\b/i.test(trimmed)) continue
    if (SHELL_ERROR_LINE.test(trimmed)) return false
  }
  return true
}

function planPlainTextProjection(rawText: string, toolName: string, isError = false): ProjectionPlan {
  const text = stripAnsi(rawText)
  if (looksLikeContract(text)) return { kind: 'verbatim', strategy: 'verbatim-contract' }
  if (looksLikeSourceCode(text)) return { kind: 'verbatim', strategy: 'verbatim-source-code' }

  const test = extractTestEvidence(text)
  if (test !== undefined && test.failures.length > 0) {
    return { kind: 'preview', strategy: 'test-failure', sections: buildTestSections(test) }
  }
  if (test !== undefined && isSuccessfulTestEvidence(text, test)) {
    return { kind: 'preview', strategy: 'test-success', sections: buildTestSections(test) }
  }

  const grep = extractGrepEvidence(text)
  if (grep !== undefined) return { kind: 'preview', strategy: 'grep-results', sections: buildGrepSections(grep) }

  const structured = buildStructuredSections(text)
  if (structured !== undefined) return { kind: 'preview', strategy: 'structured-rows', sections: structured }

  if (looksLikeGlobResult(text)) return { kind: 'preview', strategy: 'glob-results', sections: buildGlobSections(text) }

  // Non-error program outputs often contain source identifiers like `toolError`; do not count them as shell errors.
  const shellExitMarker = /(?:exit code|exited with code|process exited with code)[:=\s]+-?\d+|\[exit code: -?\d+\]|^EXIT=-?\d+$/im.test(text)
  if (looksLikeShellOutput(text) && (!isPtcTransportName(toolName) || shellExitMarker)) {
    const sections = buildShellSections(text)
    if (sections === undefined) return { kind: 'verbatim', strategy: 'verbatim-unparsed' }
    return { kind: 'preview', strategy: 'shell-output', sections }
  }

  return { kind: 'verbatim', strategy: 'verbatim-unparsed' }
}

function planProjection(
  text: string,
  toolName: string,
  navigation?: boolean,
  retrievalOnly?: boolean,
  spilled = false,
  budgetMaxChars = Number.POSITIVE_INFINITY,
  spillRecovered = false,
  preserveVerbatim = false,
  isError = false,
): ProjectionPlan {
  if (TOOL_SUBAGENT.test(toolName)) return { kind: 'verbatim', strategy: 'verbatim-subagent-report' }
  if (isPtcTransportName(toolName) && /^Error:\s*program failed\s*\(/m.test(text)) {
    return { kind: 'preview', strategy: 'program-error', sections: buildProgramErrorSections(text, budgetMaxChars) }
  }
  const retrieval = TOOL_RETRIEVAL.test(toolName)
  // 宿主明确给出 false 才按新意图门控回退；核心旧调用不传该字段时保留原策略。
  if (retrieval && navigation === false) return { kind: 'verbatim', strategy: 'verbatim-intent' }
  // 超长或被 spill 截断的输出才够格进新的多节/多读投影。
  const oversized = text.length >= MULTI_OUTPUT_MIN_CHARS || spilled
  if (TOOL_SOURCE.test(toolName) && navigation !== true) {
    if (oversized && !isJsonDocument(text)) {
      const multiSection = planMultiSectionProjection(text)
      if (multiSection !== undefined) return multiSection
    }
    return { kind: 'verbatim', strategy: 'verbatim-source-code' }
  }
  // 超长的多节输出先于契约判定：分节输出里偶尔混着两行 `export interface`，
  // 契约判定会把它整份留下，多节摘要就永远没机会跑。
  if (oversized && !isJsonDocument(text)) {
    const multiSection = planMultiSectionProjection(text)
    if (multiSection !== undefined) return multiSection
  }
  // 工具目录的 description/parameters 可能含有契约字样，但完整 schema 已由 ref 保留；
  // 必须在通用契约回退之前识别其严格根形状，否则目录永远只能原样进入历史。
  if (isJsonDocument(text)) {
    const toolCatalog = planToolCatalogProjection(text, toolName)
    if (toolCatalog !== undefined) return toolCatalog
  }
  // 程序传输的**批量**返回：数组（grep 命中、read 记录、改写记录）与「路径 → 正文」映射。
  // 它们不是「无法解析的大文本」，而是形状已知的批量结果；必须跑在契约判定之前，
  // 否则一份带几行 `export interface` 的批量读取会被 `looksLikeContract` 整份留住。
  // 源码类（读取批次）仍只在明确导航任务里换成大纲，与单文件 read 的既有规则一致。
  if (isPtcTransportName(toolName)) {
    const batch = planBatchToolResult(text, toolName, budgetMaxChars, navigation, spilled)
    if (batch !== undefined) return batch
  }
  // OBS + util.inspect 的复合程序结果是混合证据，不能按普通日志摘要；但给成员
  // 清单 + ref 精确补读，能在不丢原文的前提下避免整份正文进入下一轮。
  if (isPtcTransportName(toolName)) {
    const obsComposite = planObsCompositeProjection(text, budgetMaxChars, spilled, spillRecovered, preserveVerbatim)
    if (obsComposite !== undefined) return obsComposite
  }
  if (looksLikeContract(text)) return { kind: 'verbatim', strategy: 'verbatim-contract' }
  // 程序传输（`run_code` / `code_run`）把 read 包在程序里：只接受严格单一行号文件，
  // 混合输出继续原样/原日志策略。
  if (isPtcTransportName(toolName) && navigation === true) {
    const outline = planRetrievalOutline(text, 'read')
    if (outline !== undefined) return outline
    if (retrievalOnly === true) return { kind: 'verbatim', strategy: 'verbatim-intent' }
  }
  if (retrieval) {
    const outline = planRetrievalOutline(text, toolName)
    if (outline !== undefined) return outline
  }
  // 程序传输（run_code / code_run）常返回 JSON envelope 或 JSON 序列化字符串：若只是轻量状态配一个超长日志字段
  // （stdout/stderr/output/logs/text）或纯日志字符串，只替换日志部分；若含多份源码或被截断，则整份保持原样。
  if (isJsonDocument(text)) {
    // PTC 的 grep/glob 结构化返回：换成一节预览，路径表按行分页存回去。
    // 信封里还坐着别的重成员时这条路会被外壳闸门挡下，交给下面的复合摘要。
    const structuredTool = extractStructuredToolEnvelope(text)
    if (structuredTool !== undefined) {
      return {
        kind: 'preview',
        strategy: structuredTool.plan.strategy,
        sections: structuredTool.plan.sections,
        envelope: structuredTool.binding,
        storeContent: structuredTool.storeContent,
      }
    }
    // 日志字段（stdout/stderr/text/...）：只替换那一个字段，其余元数据保留。
    const extracted = extractJsonEnvelopeLogField(text, toolName)
    if (extracted !== undefined) {
      return {
        kind: 'preview',
        strategy: extracted.plan.strategy,
        sections: extracted.plan.sections,
        ...(extracted.envelope === undefined ? {} : { envelope: extracted.envelope }),
      }
    }
    // 复合 JSON 信封：一份结果里混着 grep/glob/read/log 多个成员，
    // 逐个成员摘要 —— 只挑一个字段换成预览会把别的成员落在预算之外。
    const composite = extractCompositeEnvelope(text, budgetMaxChars, oversized)
    if (composite !== undefined) return composite
    return { kind: 'verbatim', strategy: 'verbatim-unparsed' }
  }
  return planPlainTextProjection(text, toolName, isError)
}

function footerFor(refId: string): string {
  return `[full result: ${refId} · page with query/offset/limit(default 64 lines)/maxBytes(default 16384 bytes)]`
}

type Decision =
  | { preview: string; refId: string; strategy: ProjectionStrategy; inputChars: number }
  | { reason: ProjectionStrategy }

async function decide(args: {
  text: string
  input: ProjectToolResultInput
  budget: PreviewBudget
  at: number
  batchPlan?: ProjectionPlan
}): Promise<Decision> {
  const { input, budget } = args
  // 正文可能已被 DSH 的输出上限截断：先试着读回全文，读不到就剥掉提示尾部。
  const spill = args.batchPlan ? { text: args.text, spilled: false, recovered: false } : await resolveSpillText(args.text)
  const text = spill.text
  if (text.length <= budget.maxChars) return { reason: 'verbatim-small' }

  let batch = args.batchPlan
  if (!batch && allowParallelReads(input) && text.length <= MAX_PARALLEL_CHARS && text.trimStart().startsWith('[')
    && text.slice(0, 512).includes('"status"')) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (Array.isArray(parsed)) batch = parallelReadPlan(parsed)
    } catch { /* Unrecognized output follows the ordinary projection rules. */ }
  }
  const planned = batch ?? planProjection(
    text,
    input.toolName,
    input.navigation,
    input.retrievalOnly,
    spill.spilled,
    budget.maxChars,
    spill.recovered,
    input.preserveVerbatim === true,
    input.isError === true,
  )
  const partialSpillEligible = planned.kind === 'verbatim'
    && spill.spilled
    && !spill.recovered
    && !input.preserveVerbatim
    && isPtcTransportName(input.toolName)
  if (planned.kind === 'verbatim' && !partialSpillEligible) return { reason: planned.strategy }
  // 常规预览没有无损策略可用（原本退回整份原文）且 spill 不可恢复时：
  // 可用原文逐字节存入本插件持久 ref，上下文只放按预算容纳的有界摘录并明确标注部分原文。
  // 已有可用预览（如 test-failure 错误集）不覆盖；显式审查意图（preserveVerbatim）保持原样。
  const plan: ProjectionPlan = planned.kind === 'verbatim'
    ? {
        kind: 'preview',
        strategy: 'partial-spill',
        sections: [
          { lines: [`partial source (upstream truncated, spill unavailable): ref stores the available ${text.length} chars verbatim; excerpt below`] },
          ...text.split('\n').slice(0, 200).map((line) => ({ lines: [clip(line, 200)], optional: true })),
          { optional: true, lines: ['… excerpt only: use cache_warmup_result offset/limit or query on this ref to read more stored text'] },
        ],
        storeContent: text,
      }
    : planned

  // 失败结果只允许「完整失败集」型预览，计数型摘要一律不换。
  if (input.isError === true && plan.strategy !== 'test-failure' && plan.strategy !== 'shell-output' && plan.strategy !== 'program-error') {
    return { reason: 'verbatim-unparsed' }
  }

  const header = `[cache-warmup preview] strategy=${plan.strategy} input=${text.length}ch`
  const footerBudget = footerFor(`ref://${input.sessionId}/${'0'.repeat(64)}`).length
  const jsonEscaped = plan.envelope !== undefined
  // JSON envelope 投影时，除日志字段外的壳以及 header/footer 的转义换行（2 个 \\n 各多 1 字符）精确扣除。
  const envelopeShell = plan.envelope === undefined ? 0 : envelopeShellLength(plan.envelope)
  const bodyBudget = budget.maxChars - header.length - footerBudget - envelopeShell - (jsonEscaped ? 4 : 2)
  if (bodyBudget <= 0) return { reason: 'verbatim-budget' }
  const body = fitSections(plan.sections, bodyBudget, jsonEscaped)
  if (body === undefined) return { reason: 'verbatim-budget' }

  const store = input.store
  if (store === undefined) return { reason: 'store-unavailable' }
  const placeholderFooter = footerFor(`ref://${input.sessionId}/${'0'.repeat(64)}`)
  const placeholderInner = `${header}\n${body}\n${placeholderFooter}`
  const placeholderPreview = plan.envelope === undefined
    ? placeholderInner
    : rebuildEnvelope(plan.envelope, placeholderInner)
  if (placeholderPreview.length > budget.maxChars) return { reason: 'verbatim-budget' }

  let reference: StoredResultReference
  try {
    // 入库的是**完整**的原文：spill 读回来的全文，或信封类的缩进 JSON。
    reference = await store.put({
      sessionId: input.sessionId,
      content: plan.storeContent ?? text,
      toolName: input.toolName,
      at: args.at,
    })
  } catch {
    return { reason: 'store-unavailable' }
  }
  const innerPreview = `${header}\n${body}\n${footerFor(reference.refId)}`
  const preview = plan.envelope === undefined ? innerPreview : rebuildEnvelope(plan.envelope, innerPreview)
  if (preview.length > budget.maxChars) return { reason: 'verbatim-budget' }
  return { preview, refId: reference.refId, strategy: plan.strategy, inputChars: text.length }
}

function textCharsOf(blocks: readonly ToolResultBlock[]): number {
  let total = 0
  for (const block of blocks) if (typeof block.text === 'string') total += block.text.length
  return total
}

export async function projectToolResult(input: ProjectToolResultInput): Promise<ProjectionResult> {
  const at = input.at ?? Date.now()
  const budget = input.budget ?? cacheWarmupBudget(input.sessionId)
  const base = {
    toolName: input.toolName,
    sessionId: input.sessionId,
    provider: input.provider,
    at,
  }

  if (typeof input.content === 'string') {
    const decision = await decide({ text: input.content, input, budget, at })
    if ('reason' in decision) {
      // 没有投影：结果原样交回，什么都没省下。
      return {
        ...base,
        content: input.content,
        changed: false,
        metrics: {
          inputChars: input.content.length,
          outputChars: input.content.length,
          omittedChars: 0,
          strategy: decision.reason,
        },
      }
    }
    return {
      ...base,
      content: decision.preview,
      changed: true,
      refId: decision.refId,
      preview: decision.preview,
      metrics: {
        // inputChars 是**真正被投影**的那段文本：spill 读回全文时它就是全文长度，
        // 这样「省略了多少」才说得清。
        inputChars: decision.inputChars,
        outputChars: decision.preview.length,
        omittedChars: Math.max(0, decision.inputChars - decision.preview.length),
        strategy: decision.strategy,
      },
    }
  }

  const blocks = input.content as readonly ToolResultBlock[]
  const singleTextBlock =
    blocks.length === 1 && blocks[0]?.type === 'text' && typeof blocks[0]?.text === 'string'
  if (!singleTextBlock) {
    const chars = textCharsOf(blocks)
    const hasNonText = blocks.some((block) => block.type !== 'text')
    if (!hasNonText && allowParallelReads(input) && blocks.length <= MAX_PARALLEL_READS
      && chars > budget.maxChars && chars <= MAX_PARALLEL_CHARS
      && blocks.every(block => typeof block.text === 'string' && Object.keys(block).length === 2)) {
      // Multiple inspect() outputs share one budget. Store their original strings with boundaries intact.
      const texts = blocks.map(block => block.text!)
      let batchPlan: ProjectionPlan | undefined
      try {
        const values = texts.map(text => JSON.parse(text) as unknown)
        batchPlan = parallelReadPlan(values.map(value => isPlainRecord(value) && !('status' in value)
          ? { status: 'fulfilled', value } : value))
      } catch { /* Mixed or non-JSON evidence stays verbatim. */ }
      if (batchPlan) {
        const decision = await decide({ text: JSON.stringify(texts), input, budget, at, batchPlan })
        if ('preview' in decision) return {
          ...base, content: [{ type: 'text', text: decision.preview }], changed: true,
          refId: decision.refId, preview: decision.preview,
          metrics: { inputChars: chars, outputChars: decision.preview.length, omittedChars: chars - decision.preview.length, strategy: decision.strategy },
        }
      }
    }
    return {
      ...base,
      content: input.content,
      changed: false,
      metrics: {
        inputChars: chars,
        outputChars: chars,
        omittedChars: 0,
        strategy: hasNonText ? 'verbatim-non-text' : 'verbatim-unparsed',
      },
    }
  }

  const text = blocks[0]!.text as string
  const decision = await decide({ text, input, budget, at })
  if ('reason' in decision) {
    return {
      ...base,
      content: input.content,
      changed: false,
      metrics: { inputChars: text.length, outputChars: text.length, omittedChars: 0, strategy: decision.reason },
    }
  }
  // 只有文本块的正文被替换，块的其他字段原样保留。
  const rebuilt: ToolResultBlock = { ...blocks[0]!, text: decision.preview }
  return {
    ...base,
    content: [rebuilt],
    changed: true,
    refId: decision.refId,
    preview: decision.preview,
    metrics: {
      inputChars: decision.inputChars,
      outputChars: decision.preview.length,
      omittedChars: Math.max(0, decision.inputChars - decision.preview.length),
      strategy: decision.strategy,
    },
  }
}

export function defaultPreviewBudget(): PreviewBudget {
  return cacheWarmupBudget()
}
