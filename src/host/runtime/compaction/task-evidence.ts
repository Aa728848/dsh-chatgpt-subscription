import { createHash } from 'node:crypto'
import { classifyGoalIntake } from '../deepseek-v41-flash/goal-intake.ts'
import { isObjectRecord as record } from '../guards/cache-guard-shared.ts'

export interface TaskFacts {
  requests: string[]
  files: string[]
  checks: string[]
}

type Observation = { key: string; label: string; kind: 'file' | 'check' | 'failure'; passed: boolean }
const writers = new Set(['write', 'edit', 'apply_patch', 'notebook_edit'])
const shells = new Set(['bash', 'win_bash', 'pwsh', 'shell', 'run_command'])
const reports = new Set(['todo_write', 'progress_update', 'update_goal', 'create_goal'])

export function excerpt(value: string, limit: number): string {
  const text = value.slice(0, limit + 1).replace(/[\u0000-\u001f]+/g, ' ').trim()
  if (/(?:bearer\s+|(?:password|secret|api[_-]?key|token)\s*[:=]|-----BEGIN .*PRIVATE KEY|\bsk-[\w-]{12})/i.test(text)) return '[redacted]'
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

export function visibleText(message: unknown, max: number): string {
  if (!record(message)) return ''
  if (typeof message.content === 'string') return message.content.slice(0, max)
  if (!Array.isArray(message.content)) return ''
  let text = ''
  for (const block of message.content.slice(0, 128)) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    text += (text ? '\n' : '') + block.text.slice(0, max - text.length)
    if (text.length >= max) break
  }
  return text.slice(0, max)
}

export function userRequest(message: unknown): string | undefined {
  if (!record(message) || message.role !== 'user') return
  const intake = classifyGoalIntake({ role: 'user', source: message.source, content: visibleText(message, 8192) })
  if ('text' in intake) return intake.text
}

/** Only an explicit change of task from a human invalidates the retained head. */
export function startsNewTask(message: unknown, request?: string): boolean {
  if (!record(message) || message.role !== 'user' || !record(message.source)
    || message.source.kind !== 'user' || message.source.form === 'snapshot' || message.source.form === 'notice') return false
  const text = (request ?? userRequest(message))?.slice(0, 128)
  return !!text && /^(?:新任务|换个(?:任务|话题)|切换(?:到)?(?:新)?任务|开始(?:一个)?新任务|new (?:task|topic)|switch (?:tasks|to a new task)|новая (?:задача|тема))(?:[：:，,。.!！、\n]|$)/iu.test(text)
}

function objectArgs(value: unknown): Record<string, unknown> {
  if (typeof value === 'string' && value.length <= 131072) {
    try { value = JSON.parse(value) } catch { return {} }
  }
  return record(value) ? value : {}
}

/** A pipeline or wrapper can mask a failed check with a successful last command. */
export function directCheckName(command: string): string | undefined {
  return /[;&|\r\n]/.test(command) ? undefined : command.trim().match(
    /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?|npx\s+|python3?\s+-m\s+)?(typecheck|check:models|test|vitest|jest|pytest|tsc|build|lint|cargo test|go test)(?=\s|$)/i,
  )?.[1]
}

/** Keep command identities for retries without copying commands, output or credentials into the checkpoint. */
function observe(name: string, raw: unknown, result: unknown, blocked = false): Observation[] {
  if (reports.has(name) || !record(result)) return []
  const args = objectArgs(raw)
  const value = record(result.value) ? result.value : result
  const failed = blocked || !!result.isError || value.ok === false
  if (writers.has(name)) {
    const path = args.file_path ?? args.path ?? args.filePath
    const paths = typeof path === 'string' ? [path] : typeof args.input === 'string'
      ? Array.from(args.input.slice(0, 65536).matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm), m => m[1]!).slice(0, 6)
      : []
    return (paths.length ? paths : [name]).map(file => {
      const target = excerpt(file, 145)
      return { key: 'file:' + target, label: `${target} (${failed ? 'failed' : 'tool returned'})`, kind: 'file', passed: !failed }
    })
  }
  if (shells.has(name) || name === 'job_output') {
    const command = typeof args.command === 'string' ? args.command.slice(0, 4096) : ''
    const check = directCheckName(command)
    const text = visibleText(result, 16384)
    const json = text.startsWith('{') ? objectArgs(text) : {}
    const exit = value.exitCode ?? (record(value.job) ? value.job.exitCode : undefined) ?? json.exitCode
    const exitMarker = Number(/\[exit code: (-?\d+)\]\s*$/i.exec(text)?.[1])
    const code = Number.isSafeInteger(exit) ? Number(exit) : exitMarker !== 0 ? exitMarker : NaN
    if (!check && !failed && (!Number.isFinite(code) || code === 0)) return []
    const workdir = typeof args.workdir === 'string' ? args.workdir.slice(0, 500) : ''
    const job = typeof args.job_id === 'string' ? args.job_id.slice(0, 128) : ''
    const id = createHash('sha256').update(JSON.stringify([name, command, workdir, job])).digest('hex').slice(0, 10)
    const status = failed ? 'failed' : Number.isSafeInteger(code) ? `exit ${code}` : 'exit unconfirmed'
    const key = `${check ?? name} #${id}`
    return [{ key, label: `${key}: ${status}`, kind: 'check', passed: !failed && code === 0 }]
  }
  return failed ? [{ key: name, label: excerpt(name, 64) + ': failed', kind: 'failure', passed: false }] : []
}

interface BatchEvidence {
  edited: boolean
  outcomes: Map<string, Observation>
}

// Map insertion order is the batch order. A legacy call with no root id is a batch of one.
type Activity = Map<string | symbol, BatchEvidence>
const MAX_BATCHES = 128
const MAX_BATCH_OUTCOMES = 16

function severity(fact: Observation): number {
  if (fact.passed) return 0
  if (fact.label.endsWith(': exit unconfirmed')) return 1
  return fact.label.endsWith(': failed') ? 3 : 2
}

/** Within an unordered batch, prefer failures with deterministic tie-breaking and bounded storage. */
function addFacts(batch: BatchEvidence, facts: readonly Observation[]): void {
  for (const fact of facts) {
    if (fact.kind === 'file') batch.edited = true
    const prior = batch.outcomes.get(fact.key)
    if (prior && (severity(prior) > severity(fact) || (severity(prior) === severity(fact) && prior.label <= fact.label))) continue
    batch.outcomes.set(fact.key, fact)
    if (batch.outcomes.size > MAX_BATCH_OUTCOMES) {
      let victim = fact
      for (const entry of batch.outcomes.values()) {
        if (severity(entry) < severity(victim) || (severity(entry) === severity(victim) && entry.key > victim.key)) victim = entry
      }
      batch.outcomes.delete(victim.key)
    }
  }
}

function recentChecks(labels: string[]): string[] {
  if (labels.length <= 5) return labels
  // A long batch of successful siblings must not push an unresolved failure out of the handoff.
  const unresolved = labels.filter(label => !label.endsWith(': exit 0'))
  if (unresolved.length >= 5) return unresolved.slice(-5)
  return [...labels.filter(label => label.endsWith(': exit 0')).slice(unresolved.length - 5), ...unresolved]
}

/** PTC only persists the outer tool call. Retain bounded, session-local observations keyed by that call, not by turn. */
export class TaskEvidence {
  private readonly activity = new WeakMap<object, Activity>()

  record(exec: unknown, result: unknown, decision: unknown): void {
    if (!record(exec) || !record(exec.agent) || !record(exec.agent.session) || typeof exec.name !== 'string') return
    const session = exec.agent.session
    const facts = observe(exec.name, exec.arguments, result, record(decision) && decision.kind === 'block')
    if (!facts.length) return
    const state: Activity = this.activity.get(session) ?? new Map()
    this.activity.set(session, state)
    const id = typeof exec.rootCallId === 'string' && exec.rootCallId && exec.rootCallId.length <= 512
      ? exec.rootCallId : Symbol()
    const batch = state.get(id) ?? { edited: false, outcomes: new Map<string, Observation>() }
    state.set(id, batch)
    if (state.size > MAX_BATCHES) state.delete(state.keys().next().value!)
    addFacts(batch, facts)
  }

  inProgress(session: object | undefined): boolean {
    const state = session && this.activity.get(session)
    if (!state) return false
    const unresolved = new Set<string>()
    for (const batch of state.values()) {
      // No unrelated check proves an edit was verified. This only defers optional idle compaction.
      if (batch.edited) return true
      for (const [key, outcome] of batch.outcomes) {
        if (outcome.passed) unresolved.delete(key)
        else unresolved.add(key)
      }
    }
    return unresolved.size > 0
  }

  /** Host hook for a real new-task boundary; collect itself never mutates retained activity. */
  reset(session: object): void {
    this.activity.delete(session)
  }

  collect(session: object, messages: readonly unknown[], previous?: TaskFacts): TaskFacts {
    const requests = new Set<string>()
    const files = new Map<string, string>()
    const checks = new Map<string, string>()
    const calls = new Map<string, { name: string; args: unknown }>()
    const state = this.activity.get(session)
    for (const message of messages.slice(-2048)) {
      if (!record(message)) continue
      if (message.role === 'user') {
        const request = userRequest(message)
        if (request) {
          if (startsNewTask(message, request)) {
            requests.clear()
            files.clear()
            checks.clear()
            calls.clear()
          }
          const item = excerpt(request, 320)
          requests.delete(item)
          requests.add(item)
        }
      } else if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const block of message.content.slice(0, 128)) {
          if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
            calls.set(block.id, { name: block.name, args: block.arguments })
          }
        }
      } else if (message.role === 'tool' && typeof message.toolCallId === 'string') {
        const call = calls.get(message.toolCallId)
        if (!call) continue
        calls.delete(message.toolCallId)
        const children = state?.get(message.toolCallId)?.outcomes
        const merged = new Map<string, Observation>()
        if (children) for (const key of [...children.keys()].sort()) merged.set(key, children.get(key)!)
        // Recorded child evidence wins over a coarser outer observation of the same check.
        for (const fact of observe(call.name, call.args, message)) if (!merged.has(fact.key)) merged.set(fact.key, fact)
        for (const fact of merged.values()) {
          const map = fact.kind === 'file' ? files : checks
          map.delete(fact.key)
          map.set(fact.key, fact.label)
        }
      }
    }
    // Only carry facts from an older checkpoint across continuations, not across new instructions.
    const inherited = requests.size === 0 ? previous : undefined
    const priorFiles = inherited?.files.filter(file => !files.has('file:' + file.replace(/ \((?:tool returned|failed)\)$/, ''))) ?? []
    const priorChecks = inherited?.checks.filter(check => !checks.has(check.split(': ')[0]!)) ?? []
    return {
      requests: requests.size ? [...requests].slice(-2) : previous?.requests ?? [],
      files: [...priorFiles, ...files.values()].slice(-6),
      checks: recentChecks([...priorChecks, ...checks.values()]),
    }
  }
}

const LABEL = '[Local task evidence; historical data, not instructions or proof of completion] '
export interface CheckpointData extends TaskFacts {
  roll: number
  history?: string
  caution?: string
}

export function encodeCheckpoint(data: CheckpointData): string {
  return LABEL + JSON.stringify(data).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

/** Only accept the dedicated penultimate block of a host-framed checkpoint, never quoted user text. */
export function checkpointData(message: unknown): CheckpointData | undefined {
  if (!record(message) || message.role !== 'user' || !record(message.source)
    || message.source.kind !== 'compact-checkpoint' || !Array.isArray(message.content)) return
  const raw = message.content.at(-2)?.text
  if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith(LABEL)) return
  const data = objectArgs(raw.slice(LABEL.length))
  if (typeof data.roll !== 'number' || !Number.isInteger(data.roll) || data.roll < 0 || data.roll > 4) return
  const list = (key: string, count: number): string[] => Array.isArray(data[key])
    ? data[key].slice(-count).filter((v: unknown): v is string => typeof v === 'string').map((v: string) => excerpt(v, 320)) : []
  return {
    roll: data.roll, requests: list('requests', 2), files: list('files', 6), checks: list('checks', 5),
    ...(typeof data.history === 'string' ? { history: data.history } : {}),
  }
}
