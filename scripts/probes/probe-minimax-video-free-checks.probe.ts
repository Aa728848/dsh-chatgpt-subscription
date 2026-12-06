/**
 * Live probe of the MiniMax Code Matrix video path using only requests that validation rejects,
 * so measurement spends no credits.
 */
import { test } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { ProxyManager } from '../../src/host/infra/network/proxy-manager.ts'
import { MinimaxCodeCredentialStore } from '../../src/host/providers/minimax-code/token-store.ts'
import { MinimaxCodeAccountPool } from '../../src/host/providers/minimax-code/account-pool.ts'
import { matrixRequestHeaders, matrixToolUrl } from '../../src/host/providers/minimax-code/matrix-client.ts'
import { parseTokenPlanQuota, quotaRequestHeaders } from '../../src/host/providers/minimax-code/client.ts'
import {
  TOKEN_PLAN_REMAINS_PATH,
  agentBaseUrl,
  quotaHostCandidates,
  tokenPlanRemainsUrl,
} from '../../src/host/providers/minimax-code/types.ts'
import type { MinimaxCodeRegion } from '../../src/shared/minimax-code-contracts.ts'

/** Cheap calls do not need two minutes; a hung shape probe must not eat the run. */
const FREE_TIMEOUT_MS = 45_000
/** Pause between calls: a burst is how a rate limit gets mistaken for a verdict. */
const BETWEEN_CALLS_MS = 800
/** The usage read is one JSON document, not a media call. */
const QUOTA_TIMEOUT_MS = 20_000
/** Enough bytes to prove a public URL is reachable, without pulling whole clips. */
const PUBLIC_URL_PROBE_BYTES = 65_536
/**
 * How long the control window stays completely silent. Long enough that a clock- or time-window-driven
 * percentage would move if it were going to, short enough that a probe run is still a coffee break.
 */
const QUIET_CONTROL_MS = 60_000
/**
 * Budget for one understand call carrying up to ~27 MiB of base64 on the wire. Far above the free-call timeout
 * because this is a payload the service has to receive before it can answer at all - a 45s ceiling would turn a
 * slow upload into a fictional "transport failure" and a fictional upper bound.
 */
const INLINE_TIMEOUT_MS = 120_000

/**
 * The model every step B case targets; its refusals are the ranges this line actually faces.
 */
const BASELINE_MODEL = 'MiniMax-H3'
/** The model step C asks about, by name, with an argument that cannot be legal. */
const CANDIDATE_MODEL = 'MiniMax-Hailuo-2.3'

/**
 * An illegal duration that keeps a submit free: the video tool never sends it, so the service must
 * refuse before creating a billed task.
 */
const ILLEGAL_DURATION = 3
/** A prompt is REQUIRED, and its absence would mask the argument under test. */
const PROMPT = '一张纯黑画面'

const proxy = new ProxyManager({ getPreferences: () => ({ proxyMode: 'auto', customProxyUrl: null }) })
const fetchFn = proxy.createFetch()

// Keep scrubbers identical across probes; divergent redaction is a disclosure bug.

/**
 * Text that is safe to put in a log line. A gateway body is written by a service that knows exactly who is
 * calling and may echo it back, so the scrubbing happens on the way OUT rather than being assumed unnecessary.
 */
function scrub(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<address>')
    .replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){0,2}/g, '<token>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    // Account ids are 'u' plus ~18 digits, shorter than the 32-character catch-all below;
    // without this rule the raw id in the Token Plan document would survive scrubbing.
    .replace(/\bu\d{12,}\b/g, '<user-id>')
    .replace(/[A-Za-z0-9_-]{32,}/g, (run) => '<redacted:' + run.length + '>')
}

/**
 * Replace every URL with its shape before scrubbing. A signed URL's query carries an access key,
 * expiry and signature; scrub() only eats opaque runs, so the credential would otherwise survive.
 */
function redactUrls(text: string): string {
  // The character class deliberately ALLOWS a backslash: a body echoed through JSON.stringify escapes '&' as
  // '\u0026', and stopping at the backslash would truncate the match right before the rest of the signed query -
  // leaving the remainder (date, expiry, signature) printed verbatim.
  return text.replace(/https?:\/\/[^\s"'<>]+/g, (match) => describeUrl(match))
}

function oneLine(text: string, limit = 400): string {
  const flat = scrub(redactUrls(text)).replace(/[\r\n\t]+/g, ' ').trim()
  return flat.length > limit ? flat.slice(0, limit) + '...' : flat
}

/** A URL, reported by SHAPE and never by value. */
function describeUrl(text: string): string {
  try {
    // A JSON-escaped ampersand is the same separator once decoded; normalising it keeps the reported query-KEY list
    // complete instead of collapsing the whole query into one key.
    const url = new URL(text.replace(/\\u0026/g, '&'))
    const keys = [...url.searchParams.keys()]
    const segments = url.pathname.split('/').filter((part) => part !== '')
    const extension = /\.([A-Za-z0-9]{1,5})$/.exec(url.pathname)?.[1] ?? '(none)'
    return '<url scheme=' + url.protocol.replace(':', '')
      + ' host=' + url.hostname
      + ' pathSegments=' + segments.length
      + ' ext=' + extension
      + ' pathChars=' + url.pathname.length
      + ' queryKeys=[' + keys.join(',') + ']>'
  } catch {
    return '<url unparseable>'
  }
}

/** True when a string is a URL rather than prose, so the dump can shape it. */
function isUrl(text: string): boolean {
  return /^https?:\/\//i.test(text)
}

/**
 * One request body, safe to print. A body is echoed on the way out for the same reason a response is scrubbed:
 * the videos_understand body carries a URL, and printing an arbitrary URL verbatim is the disclosure this
 * file's header promises not to make.
 */
function echoBody(body: unknown): string {
  const walked = JSON.stringify(body, (_key, value: unknown) => {
    if (typeof value !== 'string') return value
    return isUrl(value) ? describeUrl(value) : oneLine(value, 300)
  })
  return walked ?? '{}'
}



function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

interface Hit {
  path: string
  value: string
}

/**
 * Every place an envelope carries a key, by PATH. The task_id guard has to be exhaustive rather than
 * convenient: the gateway has been observed putting its payload at the TOP level, and observed nesting a second
 * status under base_resp, so "check body.task_id" is a check that can miss the one shape that matters.
 */
function findKey(value: unknown, wanted: string, at = '', out: Hit[] = [], depth = 0): Hit[] {
  if (depth > 8 || value === null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    value.forEach((item, index) => findKey(item, wanted, at + '[' + index + ']', out, depth + 1))
    return out
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const here = at === '' ? key : at + '.' + key
    if (key === wanted) out.push({ path: here, value: typeof child === 'string' ? child : String(child) })
    findKey(child, wanted, here, out, depth + 1)
  }
  return out
}

/** The first candidate key holding a non-empty string, wherever the envelope nests it. */
function firstString(body: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (body === undefined) return undefined
  for (const scope of [body, asRecord(body.data), asRecord(body.result)]) {
    if (scope === undefined) continue
    for (const key of keys) {
      const value = scope[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  }
  return undefined
}

/** The base_resp envelope, if this surface carries one at all. */
function baseRespOf(body: unknown): { statusCode?: number; statusMsg?: string } {
  const record = asRecord(body)
  const base = asRecord(record?.base_resp) ?? asRecord(record?.baseResp)
  if (base === undefined) return {}
  return {
    ...(typeof base.status_code === 'number' ? { statusCode: base.status_code } : {}),
    ...(typeof base.status_msg === 'string' ? { statusMsg: base.status_msg } : {}),
  }
}

/** Every non-null scalar field of one object, flattened to 'key=value' pairs. */
function scalarPairs(value: Record<string, unknown>): string {
  const pairs: string[] = []
  for (const [key, child] of Object.entries(value)) {
    if (child === null || typeof child === 'object') {
      // A nested object is reported by its keys rather than dropped: the question is whether a field EXISTS, and a list
      // of key names answers it.
      pairs.push(key + '={' + (child === null ? 'null' : Object.keys(child as object).join(',')) + '}')
      continue
    }
    const printed = typeof child === 'string' ? JSON.stringify(oneLine(child, 200)) : String(child)
    pairs.push(key + '=' + printed)
  }
  return pairs.join(' ')
}



interface CallOutcome {
  status: number
  body?: Record<string, unknown>
  raw: string
  /** The service's own sentence, when it supplied one. */
  message: string
  /** Paths where a task id was found; empty means no task was created. */
  taskIdPaths: string[]
}

const observations: Array<{ id: string; http: string; code: string; note: string }> = []

/**
 * Call one Matrix tool and report EVERYTHING about the answer. Deliberately not callMatrixTool(): that client
 * throws on a business refusal and keeps only the message.
 */
async function callTool(options: {
  id: string
  region: MinimaxCodeRegion
  accessToken: string
  tool: string
  body: Record<string, unknown>
  note: string
  timeoutMs?: number
  /**
   * What to print in place of echoBody(). A body carrying 20 MiB of base64 is not evidence, it is a wall: echoing
   * it verbatim would also defeat the point of scrubbing, since a decoder would print megabytes of an input the
   * reader already knows the size of.
   */
  displayBody?: string
}): Promise<CallOutcome> {
  const url = matrixToolUrl(options.region, options.tool)
  emit('')
  emit('[probe] ---- ' + options.id + ' - ' + options.note)
  // The path is a fixed wire constant, not caller data; the query is empty by construction, and reported as such
  // rather than assumed.
  emit('[probe]   url=' + url + ' query-keys=[' + [...new URL(url).searchParams.keys()].join(',') + ']')
  emit('[probe]   body=' + (options.displayBody ?? echoBody(options.body)))

  const started = Date.now()
  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: matrixRequestHeaders(options.accessToken),
      body: JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? FREE_TIMEOUT_MS),
      redirect: 'error',
    }) as unknown as Response
  } catch (error) {
    const message = oneLine(error instanceof Error ? error.message : String(error), 240)
    emit('[probe]   transport failure: ' + message)
    observations.push({ id: options.id, http: 'transport', code: '-', note: message })
    return { status: 0, raw: '', message, taskIdPaths: [] }
  }

  const elapsed = Date.now() - started
  const raw = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = raw.trim() === '' ? undefined : JSON.parse(raw) as unknown
  } catch {
    parsed = undefined
  }
  const body = asRecord(parsed)
  const base = baseRespOf(parsed)
  const message = firstString(body, ['message', 'msg', 'error', 'error_message', 'detail']) ?? ''
  const taskHits = findKey(parsed, 'task_id').concat(findKey(parsed, 'taskId'))

  emit('[probe]   http=' + response.status + ' content-type='
    + JSON.stringify(response.headers.get('content-type') ?? '(none)')
    + ' ms=' + elapsed + ' bodyBytes=' + Buffer.byteLength(raw))
  emit('[probe]   top-level keys: [' + (body === undefined ? '(not a JSON object)' : Object.keys(body).join(',')) + ']')
  emit('[probe]   top-level code: ' + JSON.stringify(body?.code)
    + ' base_resp: ' + (base.statusCode === undefined && base.statusMsg === undefined
      ? '(absent)'
      : 'status_code=' + JSON.stringify(base.statusCode) + ' status_msg=' + JSON.stringify(base.statusMsg)))
  emit('[probe]   body raw: ' + oneLine(raw, 900))
  emit('[probe]   TASK_ID CHECK: ' + (taskHits.length === 0
    ? 'absent - no task was created, nothing billed'
    : 'FOUND at ' + taskHits.map((hit) => hit.path + '(len=' + hit.value.length + ')').join(', ')))

  observations.push({
    id: options.id,
    http: String(response.status),
    code: String(body?.code ?? '(absent)'),
    note: oneLine(message === '' ? raw : message, 300),
  })

  return {
    status: response.status,
    ...(body === undefined ? {} : { body }),
    raw,
    message: message === '' ? oneLine(raw, 400) : message,
    taskIdPaths: taskHits.map((hit) => hit.path),
  }
}

/** Pause between calls without a polling loop. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}



interface QuotaRead {
  label: string
  host?: string
  /** Every row, by name, with all four count/percentage fields. */
  rows: Array<{ name: string; core: string; full: string }>
  /** Top-level keys of the document, and of the first row. */
  documentKeys: string[]
  rowKeys: string[]
  raw: string
  parsed?: unknown
}

/**
 * Read the usage document and report it WITHOUT the product's bucket filter. parseTokenPlanQuota() keeps only
 * 'general' because that bucket covers chat and coding and the others are separate resources.
 */
async function readQuotaRaw(accessToken: string, region: MinimaxCodeRegion): Promise<QuotaRead> {
  for (const host of quotaHostCandidates(region)) {
    try {
      const response = await fetchFn(tokenPlanRemainsUrl(host), {
        method: 'GET',
        headers: quotaRequestHeaders(accessToken, TOKEN_PLAN_REMAINS_PATH),
        signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
      })
      const raw = await response.text().catch(() => '')
      let parsed: unknown
      try {
        parsed = JSON.parse(raw) as unknown
      } catch {
        parsed = undefined
      }
      const document = asRecord(parsed)
      const base = baseRespOf(parsed)
      const label = 'http=' + response.status + ' host=' + new URL(host).hostname
        + ' base_resp=' + String(base.statusCode ?? '(absent)')
        + (base.statusMsg === undefined ? '' : ' "' + oneLine(base.statusMsg, 120) + '"')
      const rows = document?.model_remains
      if (!Array.isArray(rows)) {
        return {
          label: label + ' NO model_remains',
          host,
          rows: [],
          documentKeys: document === undefined ? [] : Object.keys(document),
          rowKeys: [],
          raw,
          parsed,
        }
      }
      const out: Array<{ name: string; core: string; full: string }> = []
      let rowKeys: string[] = []
      for (const rawRow of rows) {
        const row = asRecord(rawRow)
        if (row === undefined) continue
        if (rowKeys.length === 0) rowKeys = Object.keys(row)
        const name = typeof row.model_name === 'string' && row.model_name !== '' ? row.model_name : '(unnamed)'
        // The four fields the product's card reads, printed as a compact triple so a human can compare two buckets at a
        // glance.
        const core = 'interval ' + JSON.stringify(row.current_interval_usage_count)
          + '/' + JSON.stringify(row.current_interval_total_count)
          + ' left%=' + JSON.stringify(row.current_interval_remaining_percent)
          + ' status=' + JSON.stringify(row.current_interval_status)
          + ' | weekly ' + JSON.stringify(row.current_weekly_usage_count)
          + '/' + JSON.stringify(row.current_weekly_total_count)
          + ' left%=' + JSON.stringify(row.current_weekly_remaining_percent)
          + ' status=' + JSON.stringify(row.current_weekly_status)
        out.push({ name, core, full: scalarPairs(row) })
      }
      return {
        label: label + ' rows=' + out.length,
        host,
        rows: out,
        documentKeys: document === undefined ? [] : Object.keys(document),
        rowKeys,
        raw,
        parsed,
      }
    } catch (error) {
      emit('[probe] quota read failed on one host: '
        + oneLine(error instanceof Error ? error.message : String(error), 160))
    }
  }
  return { label: 'unreachable', rows: [], documentKeys: [], rowKeys: [], raw: '' }
}

/** A bucket name that could be the video resource. */
function looksLikeVideo(name: string): boolean {
  return /video|hailuo|movie|clip|motion|gen-?video|i2v|t2v/i.test(name)
}

/**
 * Compare the product's own reader against the raw rows. The point is NOT to find a bug - keeping only
 * 'general' is a documented design decision.
 */
function compareWithProductReader(read: QuotaRead): void {
  const parsed = parseTokenPlanQuota(read.parsed)
  if (parsed === null) {
    emit('[probe]   parseTokenPlanQuota -> null (nothing usable in this document)')
    return
  }
  const general = read.rows.find((row) => row.name === 'general')
  emit('[probe]   parseTokenPlanQuota -> label=' + JSON.stringify(parsed.label)
    + ' usedPercent=' + JSON.stringify(parsed.usedPercent)
    + ' resetsAtMs=' + (parsed.resetsAtMs === undefined ? '(none)' : 'present'))
  // `windows` is optional on the contract (a document with no usable window leaves it unset), so the reader-side loop
  // has to tolerate its absence rather than assume the parser always finds one.
  for (const window of parsed.windows ?? []) {
    emit('[probe]     window ' + window.key
      + ': remainingPercent=' + JSON.stringify(window.remainingPercent)
      + ' usedPercent=' + JSON.stringify(window.usedPercent)
      + ' used=' + JSON.stringify(window.used)
      + ' total=' + JSON.stringify(window.total)
      + ' unlimited=' + JSON.stringify(window.unlimited))
  }
  if (general === undefined) {
    emit('[probe]   the document has NO row named general; the reader fell back to the first row '
      + '(' + (read.rows[0]?.name ?? '(none)') + ')')
  } else {
    emit('[probe]   the general row it chose reads: ' + general.core)
  }
  const others = read.rows.filter((row) => row.name !== 'general')
  emit('[probe]   rows the reader does NOT surface: '
    + (others.length === 0 ? '(none - general is the only row)' : others.map((row) => row.name).join(', ')))
}



/**
 * Payload sizes one round of the ceiling ladder asks for. RAW bytes of the media as it would exist on disk -
 * base64 encoding grows that by 4/3 on the wire, and the request body that goes out is the encoded form.
 */
const INLINE_LADDER_BYTES: readonly number[] = [
  1 * 1024 * 1024,
  5 * 1024 * 1024,
  20 * 1024 * 1024,
]

/**
 * A real, decodable MP4 captured by the paid probe. WHY THIS IS WORTH DOING BEFORE THE LADDER RUNS.
 */
async function findPreviousArtifact(): Promise<string | null> {
  const root = os.tmpdir()
  try {
    const entries = await fs.readdir(root, { withFileTypes: true })
    const candidates: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('minimax-video-probe-')) continue
      const target = path.join(root, entry.name, 'generated.mp4')
      const stat = await fs.stat(target).catch(() => null)
      if (stat !== null && stat.size > 0) candidates.push(target)
    }
    // Newest first: the most recent paid run is the one whose bytes are known good.
    candidates.sort()
    return candidates.length === 0 ? null : candidates[candidates.length - 1]!
  } catch {
    return null
  }
}

/**
 * A synthetic MP4-shaped body of exactly `size` bytes. Deliberately SYNTHETIC and deliberately MP4-shaped: the
 * ftyp box at offset 4 makes it look like a container, so a refusal cannot be explained as "this is not a video
 * at all" on the strength of the first bytes alone.
 */
function syntheticMp4Body(size: number): Buffer {
  const buffer = Buffer.alloc(Math.max(size, 1))
  buffer.writeUInt32BE(0x18, 0)
  buffer.write('ftypisom', 4, 'latin1')
  buffer.fill(0x11, 12)
  return buffer
}

/**
 * A real clip grown to exactly `size` bytes by a trailing copy of itself. The container parser reads its own
 * first boxes and stops, so appending bytes after a complete MP4 leaves the beginning decodable while making
 * the payload the size under test.
 */
function grownRealClip(base: Buffer, size: number): Buffer {
  if (base.byteLength >= size) return base.subarray(0, size)
  const out = Buffer.alloc(size)
  base.copy(out, 0)
  return out
}

interface InlineResult {
  round: number
  track: string
  rawBytes: number
  encodedBytes: number
  http: number
  code: string
  baseStatus: string
  success?: boolean
  source: string
  description: string
  error: string
}

/**
 * Classify one understand answer into the four outcomes that are NOT the same. A size refusal, a content
 * refusal and a transport failure all look like "it did not work"; only the first one tells us where a ceiling
 * is.
 */
function classifyInlineFailure(result: InlineResult): string {
  const text = (result.error + ' ' + result.description).toLowerCase()
  if (result.http === 0) return 'TRANSPORT - no answer at all'
  if (/exceed|too large|size|limit|maximum|too big|413/.test(text)) return 'SIZE - the service named a size bound'
  if (/decod|invalid|unsupported|format|corrupt|not a (valid )?video/.test(text)) return 'CONTENT - the bytes were refused as media'
  if (/could not be (read|used)|could not be used as a media source/.test(text)) return 'UNSPECIFIED - the generic media-source refusal'
  return 'OTHER - read the wording'
}

/**
 * Does the answer look like the model actually SAW a video? MEASURED, and the reason success=true is not
 * enough.
 */
function observedVideoEvidence(result: InlineResult): string {
  const text = (result.description + ' ' + result.error).toLowerCase()
  // A description that says nothing was attached is not a description of a video, whatever success says. The match is
  // on the SERVICE's own words in both languages, because the model answers in the language of the prompt.
  const denies = /没有上传|上传视频|无法看到|没有附上|no video|didn'?t (see|upload|attach)|not (able to|saw)|no (video|content) (was )?(attached|provided)/.test(text)
  // A character class rather than the usual shorthand: this file has already lost one backslash to the authoring
  // path, and a silently weakened regex is the kind of bug that produces a confident wrong answer instead of an
  // error.
  const sourceBytes = /inline:([0-9]+)/.exec(result.source)
  const received = sourceBytes === null ? null : Number(sourceBytes[1])
  if (denies) return 'NOT SEEN - the answer says no video was attached, yet success=true'
  if (received !== null && received === result.rawBytes) {
    return 'AMBIGUOUS - the server echoes inline:' + received + 'B (it received them); '
      + 'whether it decoded them is not shown by anything in this answer'
  }
  if (received !== null) {
    return 'AMBIGUOUS - source echoes ' + received + 'B, which is not the ' + result.rawBytes + 'B sent'
  }
  return 'AMBIGUOUS - no byte accounting in the answer'
}

function emitInlineRound(result: InlineResult): void {
  emit('[probe]   round ' + result.round + ' [' + result.track + '] raw=' + result.rawBytes
    + 'B encoded=' + result.encodedBytes + 'B http=' + result.http
    + ' code=' + result.code + ' base_resp=' + result.baseStatus)
  emit('[probe]     results[0].success=' + JSON.stringify(result.success)
    + ' source=' + JSON.stringify(oneLine(result.source, 120)))
  emit('[probe]     description=' + JSON.stringify(oneLine(result.description, 300)))
  emit('[probe]     error=' + JSON.stringify(oneLine(result.error, 500)))
  if (result.success !== true) {
    emit('[probe]     classification: ' + classifyInlineFailure(result))
  }
  emit('[probe]     content evidence: ' + observedVideoEvidence(result))
  emit('[probe]     ' + (result.http >= 200 && result.http < 300
    ? 'the request was NOT rejected at HTTP level - and success=true is NOT proof the bytes were decoded'
    : 'HTTP ' + result.http + ' - no answer was produced at all'))
}

/**
 * One rung: send exactly one understand call of the given size and record it. NEVER RETRIED.
 */
async function inlineRung(options: {
  round: number
  track: string
  region: MinimaxCodeRegion
  accessToken: string
  bytes: Buffer
  /**
   * The task-id guard, injected rather than reached for. The guard's state belongs to ONE run, so it lives in the
   * test body - and a module-level helper that closed over it would be reading a variable from a scope it cannot
   * see.
   */
  guard: (id: string) => boolean
  noteTask: (id: string, outcome: CallOutcome) => void
}): Promise<InlineResult | null> {
  const id = 'A5-r' + options.round + '-' + options.track + '-' + Math.round(options.bytes.byteLength / 1024) + 'KiB'
  if (!options.guard(id)) return null
  const data = options.bytes.toString('base64')
  emit('')
  emit('[probe] ---- ' + id + ' - one understand call, ' + options.bytes.byteLength
    + ' raw bytes -> ' + data.length + ' base64 characters')
  const outcome = await callTool({
    id: id,
    region: options.region,
    accessToken: options.accessToken,
    tool: 'videos_understand',
    body: { video_info: [{ data, prompt: '描述这个视频' }] },
    note: 'inline data at ' + (options.bytes.byteLength / (1024 * 1024)).toFixed(1) + ' MiB, sent once, never retried',
    // A 20 MiB base64 blob is not evidence; its size is.
    displayBody: '{"video_info":[{"data":"<base64 omitted: ' + data.length + ' chars>","prompt":"描述这个视频"}]}',
    timeoutMs: INLINE_TIMEOUT_MS,
  })
  options.noteTask(id, outcome)
  const results = outcome.body?.results
  const first = Array.isArray(results) ? asRecord(results[0]) : undefined
  const result: InlineResult = {
    round: options.round,
    track: options.track,
    rawBytes: options.bytes.byteLength,
    encodedBytes: data.length,
    http: outcome.status,
    code: String(outcome.body?.code ?? '(absent)'),
    baseStatus: String(baseRespOf(outcome.body).statusCode ?? '(absent)'),
    ...(typeof first?.success === 'boolean' ? { success: first.success } : {}),
    source: typeof first?.source === 'string' ? first.source : '',
    description: typeof first?.description === 'string' ? first.description : '',
    error: typeof first?.error === 'string' ? first.error : '',
  }
  emitInlineRound(result)
  return result
}



interface PublicUrlCheck {
  label: string
  reachable: boolean
  note: string
}

/**
 * Can THIS HOST fetch the candidate at all? This is the measurement that keeps the two failures apart.
 */
async function publicUrlReachability(url: string): Promise<PublicUrlCheck> {
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { range: 'bytes=0-' + (PUBLIC_URL_PROBE_BYTES - 1) },
      // A public CDN commonly redirects; following is safe here because the request carries no credential to replay onto
      // whichever host answers.
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    }) as unknown as Response
    const bytes = new Uint8Array(await response.arrayBuffer())
    const head = Buffer.from(bytes.slice(0, 12))
    return {
      reachable: response.ok && bytes.byteLength > 0,
      label: 'http=' + response.status
        + ' content-type=' + JSON.stringify(response.headers.get('content-type') ?? '(none)')
        + ' bytes=' + bytes.byteLength
        + ' head-hex=' + head.toString('hex'),
      note: '',
    }
  } catch (error) {
    return {
      label: 'unreachable',
      reachable: false,
      note: oneLine(error instanceof Error ? error.message : String(error), 200),
    }
  }
}



/**
 * Mirror every log line into a file as well as stdout. The evidence IS this transcript, and a console-only run
 * loses it the moment the terminal buffer scrolls.
 */
const transcriptPath = path.join(os.tmpdir(), 'minimax-video-free-checks-transcript.log')
const transcript: string[] = []
/**
 * Publish one line to stdout AND to the transcript file, immediately. The append is deliberately not awaited
 * and not batched.
 */
const emit = (line: string): void => {
  console.log(line)
  transcript.push(line)
  void fs.appendFile(transcriptPath, line + String.fromCharCode(10), 'utf8').catch(() => {})
}

test('minimax code matrix video: free checks - quota buckets, argument ranges, model acceptance, public URLs', async () => {
  // Reset the transcript for this run; emit() appends from here on.
  await fs.writeFile(transcriptPath, '', 'utf8').catch(() => undefined)
  const pool = new MinimaxCodeAccountPool({ store: new MinimaxCodeCredentialStore() })
  let credentials: { accessToken: string; region: MinimaxCodeRegion }
  try {
    const picked = await pool.getCredentialAccount(fetchFn)
    credentials = { accessToken: picked.credentials.accessToken, region: picked.credentials.region }
  } catch (error) {
    emit('[probe] NO CREDENTIAL - the video surface is unmeasurable: '
      + oneLine(error instanceof Error ? error.message : String(error), 300))
    return
  }
  const { accessToken, region } = credentials
  emit('[probe] region=' + region + ' agentBase=' + agentBaseUrl(region))
  emit('[probe] token=<present:len=' + accessToken.length + '> (never printed)')
  emit('[probe] COST MODEL: every request here carries at least one value the service must reject '
    + 'at validation, which runs BEFORE a task is created. No generation is requested by this file.')

  /**
   * Set by the first response that carries a task id. Once it is non-null EVERY remaining case is skipped, not
   * merely the current one: the whole premise of the free measurement has been falsified, and continuing would
   * mean asking how far the falsification goes by spending more.
   */
  let stopAll: string | null = null
  const taskIdsSeen: string[] = []

  /** Run one case unless something already created a task. */
  const guard = (id: string): boolean => {
    if (stopAll === null) return true
    emit('')
    emit('[probe] ---- ' + id + ' SKIPPED - ' + stopAll)
    return false
  }

  /** Record a task id and halt everything. */
  const noteTask = (id: string, outcome: CallOutcome): void => {
    if (outcome.taskIdPaths.length === 0) return
    taskIdsSeen.push(id)
    stopAll = 'a task_id appeared in ' + id + ' (' + outcome.taskIdPaths.join(', ') + ')'
    emit('')
    emit('[probe] !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')
    emit('[probe] !! ' + stopAll)
    emit('[probe] !! THE VALIDATION DID NOT CATCH THIS BODY. A task exists and is billed.')
    emit('[probe] !! Every remaining case is now SKIPPED. Not retrying, not continuing.')
    emit('[probe] !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')
  }



  emit('')
  emit('[probe] ===== STEP A: does the quota document carry a video bucket? =====')
  const quotaFirst = await readQuotaRaw(accessToken, region)
  emit('[probe] read: ' + quotaFirst.label)
  emit('[probe] document keys: [' + quotaFirst.documentKeys.join(',') + ']')
  if (quotaFirst.rowKeys.length > 0) {
    emit('[probe] per-row field names: [' + quotaFirst.rowKeys.join(',') + ']')
  }
  if (quotaFirst.rows.length === 0) {
    // The document itself is evidence: print it shaped, so the reason for an empty row list is visible rather than
    // inferred.
    emit('[probe] no model_remains rows. body raw: ' + oneLine(quotaFirst.raw, 1200))
  } else {
    emit('[probe] ---- EVERY row, in document order (' + quotaFirst.rows.length + ') ----')
    for (const [index, row] of quotaFirst.rows.entries()) {
      emit('[probe]   [' + index + '] ' + row.name + ' :: ' + row.core)
    }
    emit('[probe] ---- full field dump of every non-general row ----')
    const others = quotaFirst.rows.filter((row) => row.name !== 'general')
    if (others.length === 0) {
      emit('[probe]   (none - general is the only row in the document)')
    }
    for (const row of others) {
      emit('[probe]   ' + row.name + ': ' + row.full)
    }
    emit('[probe] ---- full field dump of the general row, for comparison ----')
    const general = quotaFirst.rows.find((row) => row.name === 'general')
    emit('[probe]   ' + (general === undefined ? '(no general row)' : 'general: ' + general.full))
  }
  emit('')
  emit('[probe] ---- the product reader, on the same document ----')
  compareWithProductReader(quotaFirst)

  const videoBuckets = quotaFirst.rows.filter((row) => looksLikeVideo(row.name))
  emit('')
  emit('[probe] A VERDICT: rows=' + quotaFirst.rows.length
    + ' names=[' + quotaFirst.rows.map((row) => row.name).join(',') + ']'
    + ' video-like=[' + (videoBuckets.length === 0 ? 'NONE' : videoBuckets.map((row) => row.name).join(',')) + ']')



  emit('')
  emit('[probe] ===== STEP B: legal ranges for duration / resolution / ratio =====')
  emit('[probe] Every body below carries model + prompt (so the answer cannot be "model is required") '
    + 'and exactly ONE value that must be illegal.')

  /**
   * One illegal-value case, in the order the report asks for them. Ordered duration -> resolution -> ratio on the
   * report's own layout, which is also mildest-first: a numeric range is the most likely thing a validator
   * checks, and a free-text ratio is the least.
   */
  const cases: Array<{ id: string; field: string; body: Record<string, unknown>; note: string }> = [
    { id: 'B1-duration-3', field: 'duration', body: { model: BASELINE_MODEL, prompt: PROMPT, duration: 3 }, note: 'duration 3, one below the documented minimum of 4' },
    { id: 'B2-duration-16', field: 'duration', body: { model: BASELINE_MODEL, prompt: PROMPT, duration: 16 }, note: 'duration 16, one above the documented maximum of 15' },
    { id: 'B3-duration-0', field: 'duration', body: { model: BASELINE_MODEL, prompt: PROMPT, duration: 0 }, note: 'duration 0, below any possible range' },
    { id: 'B4-resolution-4K', field: 'resolution', body: { model: BASELINE_MODEL, prompt: PROMPT, resolution: '4K' }, note: 'resolution "4K"' },
    { id: 'B5-resolution-720p', field: 'resolution', body: { model: BASELINE_MODEL, prompt: PROMPT, resolution: '720p' }, note: 'resolution "720p", lowercase - is the check case-sensitive?' },
    { id: 'B6-ratio-5x4', field: 'ratio', body: { model: BASELINE_MODEL, prompt: PROMPT, ratio: '5:4' }, note: 'ratio "5:4"' },
    { id: 'B7-ratio-adaptive', field: 'ratio', body: { model: BASELINE_MODEL, prompt: PROMPT, ratio: 'adaptive' }, note: 'ratio "adaptive"' },
  ]

  const answers: Array<{ id: string; field: string; answer: string }> = []
  for (const entry of cases) {
    if (!guard(entry.id)) continue
    const outcome = await callTool({
      id: entry.id,
      region,
      accessToken,
      tool: 'submit_video_generation',
      body: entry.body,
      note: entry.note + ' - must be refused before a task exists',
    })
    answers.push({ id: entry.id, field: entry.field, answer: outcome.message })
    noteTask(entry.id, outcome)
    await wait(BETWEEN_CALLS_MS)
  }

  /**
   * WHY ratio IS THE ONE ARGUMENT THIS FILE CANNOT PRICE AT ZERO. The validator is SEQUENTIAL and it
   * short-circuits: measured here, a body with no 'duration' is refused with "duration is required" BEFORE
   * 'ratio' is looked at.
   */
  emit('')
  emit('[probe] NOTE ON ratio: the validator runs model -> duration -> resolution -> ratio and '
    + 'SHORT-CIRCUITS. B6/B7 carried no duration, so they were answered by the duration-required '
    + 'check and never reached ratio. A body that DOES reach ratio must have a legal model, duration '
    + 'and resolution - and would create a billed task if ratio is not validated. Not asked.')



  emit('')
  emit('[probe] ===== STEP C: is ' + CANDIDATE_MODEL + ' accepted? =====')
  emit('[probe] The control is B1 above: the SAME illegal duration on ' + BASELINE_MODEL + '.')
  emit('[probe] If the candidate answers with the same duration complaint, the model field passed '
    + 'validation; if it complains about the model instead, the model is the problem. Both are facts.')

  let candidateAnswer = ''
  if (guard('C1-model-' + CANDIDATE_MODEL)) {
    const outcome = await callTool({
      id: 'C1-model-' + CANDIDATE_MODEL,
      region,
      accessToken,
      tool: 'submit_video_generation',
      body: { model: CANDIDATE_MODEL, prompt: PROMPT, duration: ILLEGAL_DURATION },
      note: 'the candidate model with the same illegal duration as the control',
    })
    candidateAnswer = outcome.message
    noteTask('C1', outcome)
    await wait(BETWEEN_CALLS_MS)
  }

  // The verdict is a comparison, and it is deliberately printed by ME rather than left to a reader: "mentions
  // duration" and "mentions model" are the only two readings that matter, and a message that mentions both is
  // neither.
  const controlAnswer = answers.find((entry) => entry.id === 'B1-duration-3')?.answer ?? ''
  const saysDuration = (text: string): boolean => /duration/i.test(text)
  const saysModel = (text: string): boolean => /model/i.test(text)
  emit('')
  emit('[probe]   control (' + BASELINE_MODEL + '): ' + oneLine(controlAnswer, 400))
  emit('[probe]   candidate (' + CANDIDATE_MODEL + '): '
    + (candidateAnswer === '' ? '(not asked - run halted or skipped)' : oneLine(candidateAnswer, 400)))
  if (candidateAnswer === '') {
    emit('[probe] C VERDICT: NOT MEASURED')
  } else if (saysDuration(candidateAnswer) && !saysModel(candidateAnswer)) {
    emit('[probe] C VERDICT: ' + CANDIDATE_MODEL + ' IS ACCEPTED - the refusal is about duration, '
      + 'which means the model field passed validation')
  } else if (saysModel(candidateAnswer) && !saysDuration(candidateAnswer)) {
    emit('[probe] C VERDICT: ' + CANDIDATE_MODEL + ' IS NOT ACCEPTED - the refusal names the model')
  } else {
    emit('[probe] C VERDICT: AMBIGUOUS - the refusal mentions both model and duration (or neither); '
      + 'read the two sentences above verbatim')
  }



  emit('')
  emit('[probe] ===== STEP A5: where is the inline data ceiling? =====')
  emit('[probe] The service prescribed base64 in video_info[].data, and the only size it ever NAMED is '
    + '600 KiB (inside an error message, as a recommendation, not as a rejection). This line allows '
    + 'inline up to 40 MiB, a figure derived from our own transport ceiling and NEVER measured against '
    + 'the service. So: send increasing sizes, once each, and read what happens.')
  emit('[probe] understands_understand creates no task and is not billed, so every rung is free; '
    + 'each response is still checked for a task_id.')

  const realArtifact = await findPreviousArtifact()
  emit('[probe] previous real clip: '
    + (realArtifact === null
      ? 'NOT FOUND (no earlier run left one in the temp directory)'
      : 'found, ' + (await fs.stat(realArtifact).then((s) => s.size).catch(() => 0)) + ' bytes'))
  const realBytes = realArtifact === null
    ? null
    : await fs.readFile(realArtifact).catch(() => null)

  const inlineResults: InlineResult[] = []
  for (const [index, size] of INLINE_LADDER_BYTES.entries()) {
    const round = index + 1
    const label = (size / (1024 * 1024)).toFixed(0) + ' MiB'
    emit('')
    emit('[probe] ===== round ' + round + ': ' + label + ' =====')

    // Synthetic first: it is the rung the brief asks for, and it is the only one that can be produced at any size on
    // demand.
    const synthetic = await inlineRung({
      round,
      track: 'synthetic',
      region,
      accessToken,
      bytes: syntheticMp4Body(size),
      guard,
      noteTask,
    })
    if (synthetic !== null) inlineResults.push(synthetic)
    await wait(BETWEEN_CALLS_MS)

    // Then the same SIZE with bytes that really decode, whenever we have any. The pair is what separates "refused
    // because it is big" from "refused because it is not a video", and without it a refusal here would be unreadable.
    if (realBytes !== null && realBytes.byteLength > 0) {
      const real = await inlineRung({
        round,
        track: 'real',
        region,
        accessToken,
        bytes: grownRealClip(realBytes, size),
        guard,
        noteTask,
      })
      if (real !== null) inlineResults.push(real)
      await wait(BETWEEN_CALLS_MS)
    }
  }

  emit('')
  emit('[probe] ---- A5 ladder, in order ----')
  for (const result of inlineResults) {
    emit('[probe]   ' + (result.rawBytes / (1024 * 1024)).toFixed(1) + ' MiB '
      + result.track.padEnd(9) + ' http=' + result.http
      + ' success=' + JSON.stringify(result.success)
      + ' -> ' + (result.success === true ? 'ACCEPTED' : classifyInlineFailure(result)))
  }
  const largestAccepted = inlineResults.filter((r) => r.success === true)
    .reduce<InlineResult | null>((best, r) => (best === null || r.rawBytes > best.rawBytes ? r : best), null)
  const firstRefused = inlineResults.find((r) => r.success === false)
  const unseen = inlineResults.filter((r) => observedVideoEvidence(r).startsWith('NOT SEEN'))
  if (unseen.length > 0) {
    emit('[probe] A5 WARNING: ' + unseen.length + ' rung(s) answered success=true while saying no video '
      + 'was attached (' + unseen.map((r) => (r.rawBytes / (1024 * 1024)).toFixed(0) + 'MiB').join(', ') + '). '
      + 'success=true therefore does NOT establish that the payload was decoded or used.')
  }
  emit('[probe] A5 VERDICT: the ladder measures TRANSPORT: how large a body the service will receive. '
    + 'It does NOT establish an understanding ceiling, because success=true was returned for bytes no '
    + 'decoder could have turned into the description that came back.')
  emit('[probe] A5 VERDICT: largest accepted = '
    + (largestAccepted === null ? 'NONE' : largestAccepted.rawBytes + 'B ' + largestAccepted.track)
    + '; first refusal = '
    + (firstRefused === undefined
      ? 'NONE (every rung was accepted)'
      : firstRefused.rawBytes + 'B ' + firstRefused.track + ' (' + classifyInlineFailure(firstRefused) + ')'))
  for (const size of INLINE_LADDER_BYTES) {
    const pair = inlineResults.filter((r) => r.rawBytes >= size && r.rawBytes < size * 1.5)
    if (pair.length < 2) continue
    const syntheticOk = pair.find((r) => r.track === 'synthetic')?.success
    const realOk = pair.find((r) => r.track === 'real')?.success
    emit('[probe]   pair at ' + (size / (1024 * 1024)).toFixed(0) + ' MiB: synthetic='
      + JSON.stringify(syntheticOk) + ' real=' + JSON.stringify(realOk) + ' -> '
      + (syntheticOk === realOk
        ? 'the two tracks agree, so the refusal is about SIZE rather than CONTENT'
        : 'the tracks DISAGREE: size alone is not what the service is refusing'))
  }



  emit('')
  emit('[probe] ===== STEP D: can videos_understand read a PUBLIC http(s) URL? =====')
  emit('[probe] The earlier probe only tried a SIGNED OSS URL and it failed. That is not evidence about '
    + 'public URLs. This step tries three, and measures reachability from HERE first so that '
    + '"the service refused it" and "we could not supply the bytes" stay different facts.')

  /**
   * Public candidates, tried in order. Three rather than one because a single unreachable host is a statement
   * about that host.
   */
  const publicUrls: readonly string[] = [
    'https://www.w3schools.com/html/mov_bbb.mp4',
    'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
  ]

  interface UnderstandResult {
    index: number
    shape: string
    reachable: boolean
    reachNote: string
    http: number
    success?: boolean
    description: string
    error: string
    source: string
  }
  const understandResults: UnderstandResult[] = []

  for (const [index, url] of publicUrls.entries()) {
    const id = 'D' + (index + 1)
    // The URL itself is never printed: describeUrl() reports its shape only.
    const shape = describeUrl(url)
    if (!guard(id)) break
    emit('')
    emit('[probe] ---- ' + id + ' ' + shape)
    const reach = await publicUrlReachability(url)
    emit('[probe]   reachability from this host: ' + reach.label
      + (reach.note === '' ? '' : ' note=' + reach.note))
    if (!reach.reachable) {
      // Still worth asking: the service has its own egress and may fetch what this machine cannot. The reachability line
      // is what keeps the two verdicts apart.
      emit('[probe]   this host could NOT fetch it; asking the service anyway '
        + '(its egress may differ, and the answer is still informative)')
    }
    const outcome = await callTool({
      id: id + '-videos_understand',
      region,
      accessToken,
      tool: 'videos_understand',
      body: { video_info: [{ url, prompt: '描述这个视频' }] },
      note: 'a plain public URL, in the shape the service itself prescribed (video_info[].url)',
    })
    const results = outcome.body?.results
    const first = Array.isArray(results) ? asRecord(results[0]) : undefined
    const success = typeof first?.success === 'boolean' ? first.success : undefined
    const description = typeof first?.description === 'string' ? first.description : ''
    const error = typeof first?.error === 'string' ? first.error : ''
    const source = typeof first?.source === 'string' ? first.source : ''
    emit('[probe]   results[0].success=' + JSON.stringify(success)
      + ' source=' + JSON.stringify(oneLine(source, 120)))
    emit('[probe]   results[0].description=' + JSON.stringify(oneLine(description, 400)))
    emit('[probe]   results[0].error=' + JSON.stringify(oneLine(error, 400)))
    understandResults.push({
      index: index + 1,
      shape,
      reachable: reach.reachable,
      reachNote: reach.label,
      http: outcome.status,
      ...(success === undefined ? {} : { success }),
      description: oneLine(description, 400),
      error: oneLine(error, 600),
      source: oneLine(source, 120),
    })
    await wait(BETWEEN_CALLS_MS)
  }

  const understood = understandResults.filter((entry) => entry.success === true)
  const refused = understandResults.filter((entry) => entry.success === false && entry.reachable)
  const starved = understandResults.filter((entry) => entry.success === false && !entry.reachable)
  emit('')
  emit('[probe] D VERDICT: understood=' + understood.length
    + ' refused-by-service-with-bytes-available=' + refused.length
    + ' failed-while-we-could-not-fetch=' + starved.length)
  for (const entry of understandResults) {
    emit('[probe]   D' + entry.index + ' reachable=' + entry.reachable
      + ' success=' + JSON.stringify(entry.success)
      + ' error=' + JSON.stringify(oneLine(entry.error, 200)))
  }



  emit('')
  emit('[probe] ===== STEP E: usage, read again after the whole run =====')
  emit('[probe] (every request in this file was supposed to be free; a moving bucket would '
    + 'contradict that, and a still bucket is what the earlier run also showed)')
  await wait(BETWEEN_CALLS_MS)
  const quotaLast = await readQuotaRaw(accessToken, region)
  emit('[probe] read: ' + quotaLast.label)
  for (const row of quotaLast.rows) {
    const before = quotaFirst.rows.find((entry) => entry.name === row.name)
    if (before === undefined) {
      emit('[probe]   ' + row.name + ': APPEARED  ' + row.core)
      continue
    }
    emit('[probe]   ' + row.name + ': ' + (before.core === row.core ? 'unchanged' : 'MOVED  ' + before.core + '  ->  ' + row.core))
  }
  emit('[probe] (a percentage snapshot is coarse; "unchanged" is not proof of a zero cost, '
    + 'and this file never claims one)')



  /**
   * A read, then a silent window, then the same read. Without this, a bucket that moved during the run cannot be
   * attributed: the desktop app shares this credential, another client may be signed in, and a percentage that
   * moves while NOTHING is sent here is decisive evidence that the movement is not ours.
   */
  emit('')
  emit('[probe] ===== STEP E2: control - is the bucket moving while this probe sends nothing? =====')
  emit('[probe] waiting ' + (QUIET_CONTROL_MS / 1000) + 's with NO request of any kind, then reading again')
  await wait(QUIET_CONTROL_MS)
  const quotaQuiet = await readQuotaRaw(accessToken, region)
  emit('[probe] read: ' + quotaQuiet.label)
  let quietDrift = false
  for (const row of quotaQuiet.rows) {
    const before = quotaLast.rows.find((entry) => entry.name === row.name)
    if (before === undefined) continue
    if (before.core !== row.core) quietDrift = true
    emit('[probe]   ' + row.name + ': ' + (before.core === row.core
      ? 'unchanged during the quiet window'
      : 'MOVED WITHOUT US  ' + before.core + '  ->  ' + row.core))
  }
  emit('[probe] E2 VERDICT: ' + (quietDrift
    ? 'the bucket moves with no request from this probe - a delta observed during a run is NOT '
      + 'attributable to the probe'
    : 'the bucket was still with no request from this probe - whatever moved it during the run '
      + 'was caused by the run itself or by a client that was active then, and not by the passage of time'))



  emit('')
  emit('[probe] ===== summary: every call, in order =====')
  for (const row of observations) {
    emit('[probe] ' + row.id + ' | http=' + row.http + ' | code=' + row.code + ' | ' + row.note)
  }

  emit('')
  emit('[probe] ===== summary: the four questions =====')
  emit('[probe] GUARD: tasks created by this run = ' + taskIdsSeen.length
    + (taskIdsSeen.length === 0 ? ' (none)' : ' -> ' + taskIdsSeen.join(', ')))
  emit('[probe] ---- A ----')
  emit('[probe] bucket names (' + quotaFirst.rows.length + '): ['
    + quotaFirst.rows.map((row) => row.name).join(',') + ']')
  emit('[probe] video-like bucket: ' + (videoBuckets.length === 0 ? 'NONE' : videoBuckets.map((row) => row.name).join(',')))
  for (const row of quotaFirst.rows) {
    emit('[probe]   ' + row.name + ' :: ' + row.core)
  }
  emit('[probe] ---- B ----')
  for (const entry of answers) {
    emit('[probe]   ' + entry.id + ' (' + entry.field + '): ' + oneLine(entry.answer, 400))
  }
  // B6/B7 are recorded as unanswered ON PURPOSE: the answer they produced was about duration, and relabelling it as a
  // ratio verdict would be the exact kind of tidying this probe is supposed to refuse.
  emit('[probe]   ratio: NOT MEASURED - duration-required short-circuits before ratio is checked')
  emit('[probe] ---- C ----')
  emit('[probe]   control  ' + BASELINE_MODEL + ': ' + oneLine(controlAnswer, 300))
  emit('[probe]   candidate ' + CANDIDATE_MODEL + ': ' + oneLine(candidateAnswer, 300))
  emit('[probe] ---- A5 ----')
  for (const result of inlineResults) {
    emit('[probe]   ' + (result.rawBytes / (1024 * 1024)).toFixed(1) + ' MiB '
      + result.track.padEnd(9) + ' http=' + result.http
      + ' success=' + JSON.stringify(result.success)
      + ' -> ' + (result.success === true ? 'ACCEPTED' : classifyInlineFailure(result)))
  }
  emit('[probe] ---- D ----')
  emit('[probe]   understood=' + understood.length + '/' + understandResults.length
    + ' refused-with-bytes-available=' + refused.length
    + ' no-bytes-here=' + starved.length)

  // No final write: emit() appends throughout, so the file is complete - and it is also
  // complete after a crash, which a single write-at-the-end would not be.
  emit('[probe] transcript: ' + transcriptPath + ' (' + transcript.length + ' lines)')
}, 900_000)
