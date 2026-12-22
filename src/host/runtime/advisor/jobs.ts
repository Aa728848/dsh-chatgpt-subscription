import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { asRecord } from '../../common/json-utils.ts'
import type { AdvisorResult } from '../../../shared/advisor-contracts.ts'
import type { AdvisorQuestion, AdvisorService } from './index.ts'

interface Step {
  provider?: string
  turn: number
  signal: AbortSignal
}

interface Row {
  id: string
  state: string
  fingerprint: string
  result: string | null
  started: number
}

type Actor = { session: { id: string; deriveMessages(): unknown; header?: unknown; requestHeader?(): unknown } }
type JobResult = AdvisorResult & { consultationId?: string }
const expired: AdvisorResult = { status: 'unavailable', advice: '', detail: 'Advisor interrupted. Check the original consultation before retrying.' }
const cancelled: AdvisorResult = { status: 'cancelled', advice: '', detail: 'Advisor consultation cancelled.' }
const deadline = 600_000
const CLEAN_INTERVAL_MS = 5_000
const MAX_STORED_RESULT_CHARS = 4_000_000

function sessionProviderOf(agent: unknown): string | undefined {
  const record = asRecord(agent)
  const session = asRecord(record?.session)
  try {
    const header = typeof session?.requestHeader === 'function'
      ? asRecord((session.requestHeader as () => unknown).call(session))
      : undefined
    const config = asRecord(header?.config)
    if (typeof config?.provider === 'string') return config.provider
  } catch { /* fall through to creation options */ }
  const options = asRecord(record?.options)
  return typeof options?.provider === 'string' ? options.provider : undefined
}

function parseStoredResult(raw: unknown): AdvisorResult | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_STORED_RESULT_CHARS) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    const record = asRecord(parsed)
    if (!record || typeof record.status !== 'string' || typeof record.advice !== 'string') return undefined
    return parsed as AdvisorResult
  } catch {
    return undefined
  }
}

/** SQLite arbitrates duplicate submissions and cancellation between profiles sharing a home. */
export function advisorJobs(ctx: Context, service: Pick<AdvisorService, 'consult'>, file: string) {
  const steps = new WeakMap<object, Step>()
  const pending = new WeakMap<object, { id: string; turn: number; reminded: boolean }>()
  const active = new Map<string, AbortController>()
  let db: DatabaseSync | undefined
  let disposed = false
  let lastCleanAt = 0

  const offStep = ctx.on('agent/pre-step', ({ agent, modelSelection, turn, signal }, next) => {
    try {
      // modelSelection only exists on DSH 0.2.3-alpha.3+; a global hook must never throw on older hosts.
      const provider = typeof asRecord(modelSelection)?.provider === 'string'
        ? asRecord(modelSelection)!.provider as string
        : sessionProviderOf(agent)
      if (agent && typeof agent === 'object') {
        steps.set(agent, { provider, turn: typeof turn === 'number' ? turn : 0, signal })
      }
    } catch { /* continue the step waterfall */ }
    return next()
  }, { global: true, prepend: true })
  const offIdle = ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') {
      steps.delete(agent)
      pending.delete(agent)
    }
  }, { global: true })
  const offStop = ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const job = pending.get(agent)
    if (!job || job.turn !== turn || signal.aborted || job.reminded) return
    const steerable = agent as { steer?: (message: unknown) => unknown }
    if (typeof steerable.steer !== 'function') return
    try {
      job.reminded = true
      steerable.steer(createUserMessage({
        source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Pending advisor review' },
        content: [{ type: 'text', text: 'Collect the pending review with consult_advisor and consultationId ' + job.id + '. Do not submit it again.' }],
      }))
    } catch { job.reminded = false }
  }, { global: true })

  function database(): DatabaseSync {
    if (disposed) throw Error('Advisor has stopped.')
    if (db) return db
    mkdirSync(dirname(file), { recursive: true })
    closeSync(openSync(file, 'a', 0o600))
    try { chmodSync(file, 0o600) } catch { /* best effort on non-POSIX filesystems */ }
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const connection = new DatabaseSync(file)
    try {
      connection.exec(`PRAGMA busy_timeout=500;
        CREATE TABLE IF NOT EXISTS acp_advisor_jobs(
          id TEXT PRIMARY KEY, session TEXT NOT NULL, turn INTEGER NOT NULL,
          fingerprint TEXT NOT NULL, started INTEGER NOT NULL, state TEXT NOT NULL,
          result TEXT, collected INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS acp_advisor_session ON acp_advisor_jobs(session,started);
        CREATE UNIQUE INDEX IF NOT EXISTS acp_advisor_running ON acp_advisor_jobs(session)
          WHERE state IN ('running','cancelling');`)
      db = connection
      return connection
    } catch (error) {
      connection.close()
      throw error
    }
  }

  function clean(conn: DatabaseSync, force = false) {
    const now = Date.now()
    if (!force && now - lastCleanAt < CLEAN_INTERVAL_MS) return
    lastCleanAt = now
    conn.prepare("UPDATE acp_advisor_jobs SET state='done',result=? WHERE state!='done' AND started<=?")
      .run(JSON.stringify(expired), now - deadline)
    conn.prepare("DELETE FROM acp_advisor_jobs WHERE state='done' AND started<?").run(now - 86_400_000)
  }

  function find(session: string, id: string): Row {
    const conn = database()
    const row = id === 'latest'
      ? conn.prepare('SELECT * FROM acp_advisor_jobs WHERE session=? ORDER BY started DESC,rowid DESC LIMIT 1').get(session)
      : conn.prepare('SELECT * FROM acp_advisor_jobs WHERE session=? AND id=?').get(session, id)
    if (!row) throw Error('Unknown consultation in this session.')
    return row as unknown as Row
  }

  function finish(id: string, result: AdvisorResult) {
    const fallback = JSON.stringify(expired)
    let encoded: string
    try {
      const text = JSON.stringify(result)
      encoded = text.length <= MAX_STORED_RESULT_CHARS ? text : fallback
    } catch {
      encoded = fallback
    }
    database().prepare(`UPDATE acp_advisor_jobs SET state='done',result=CASE WHEN state='cancelling'
      THEN ? ELSE ? END WHERE id=? AND state!='done'`).run(JSON.stringify(cancelled), encoded, id)
  }

  function cancel(session: string, id: string) {
    database().prepare("UPDATE acp_advisor_jobs SET state='cancelling' WHERE session=? AND id=? AND state='running'").run(session, id)
    active.get(id)?.abort()
  }

  async function run(agent: Actor, step: Step, id: string, args: AdvisorQuestion) {
    const session = agent.session
    const controller = new AbortController()
    active.set(id, controller)
    const stop = () => {
      controller.abort()
      if (!disposed) {
        try { cancel(session.id, id) }
        catch { ctx.logger.warn('Could not persist advisor cancellation.') }
      }
    }
    step.signal.addEventListener('abort', stop, { once: true })
    const monitor = setInterval(() => {
      try {
        const row = find(session.id, id)
        if (row.state !== 'running' || Date.now() - row.started >= deadline) controller.abort()
      } catch { controller.abort() }
    }, 1000)
    monitor.unref()
    try {
      // Freeze the evidence before any polling messages enter the transcript.
      const messages = session.deriveMessages()
      const sessionRecord = session as unknown as { requestHeader?: () => unknown }
      const snapshot = {
        id: session.id, header: session.header, deriveMessages: () => messages,
        ...(typeof sessionRecord.requestHeader === 'function' ? { requestHeader: () => sessionRecord.requestHeader!.call(session) } : {}),
      }
      const result = await service.consult(args, { session: snapshot }, controller.signal)
      if (!disposed) finish(id, step.signal.aborted ? cancelled : result)
    } catch {
      if (!disposed) finish(id, expired)
    } finally {
      clearInterval(monitor)
      step.signal.removeEventListener('abort', stop)
      active.delete(id)
    }
  }

  function response(agent: Actor, row: Row): JobResult {
    const consultationId = row.id
    if (row.state === 'done') {
      const result = parseStoredResult(row.result)
      database().prepare('UPDATE acp_advisor_jobs SET collected=1 WHERE session=? AND id=?').run(agent.session.id, row.id)
      if (pending.get(agent)?.id === row.id) pending.delete(agent)
      if (!result) return { status: 'unavailable', advice: '', consultationId, detail: 'Advisor consultation record was unreadable.' }
      return { ...result, consultationId }
    }
    return { status: 'running', consultationId, advice: '', detail: 'Review pending. Poll the same consultationId. Do not resubmit or treat this as advice.' }
  }

  return {
    async submit(agent: Actor, args: AdvisorQuestion, signal: AbortSignal): Promise<JobResult> {
      signal.throwIfAborted()
      const step = steps.get(agent)
      const provider = step?.provider ?? sessionProviderOf(agent)
      if (provider !== 'antigravity-acp') return service.consult(args, agent, signal)
      const activeStep: Step = step ?? { provider, turn: 0, signal }
      activeStep.signal.throwIfAborted()
      const session = agent.session.id
      const values: unknown[] = [args.question.trim(), args.focus ?? 'other', args.evidence ?? '']
      if (args.imageIds) values.push(args.imageIds)
      const key = createHash('sha256').update(JSON.stringify(values)).digest('hex')
      const conn = database()
      let id: string
      let old: Row | undefined
      conn.exec('BEGIN IMMEDIATE')
      try {
        clean(conn, true)
        // Reuse only unfinished tasks or an uncollected successful result for the same question; never replay cancelled/failed history.
        const runningRow = conn.prepare(`SELECT id, state, fingerprint, result, started FROM acp_advisor_jobs
          WHERE session=? AND state IN ('running','cancelling') ORDER BY started DESC, rowid DESC LIMIT 1`).get(session) as unknown as Row | undefined
        if (runningRow) {
          if (runningRow.fingerprint !== key) throw Error('Another advisor consultation is active. Retrieve its result first.')
          old = runningRow
          id = runningRow.id
        } else {
          const candidate = conn.prepare(`SELECT id, state, fingerprint, result, started FROM acp_advisor_jobs
            WHERE session=? AND state='done' AND collected=0 AND fingerprint=? ORDER BY started DESC, rowid DESC LIMIT 1`).get(session, key) as unknown as Row | undefined
          const prior = candidate ? parseStoredResult(candidate.result) : undefined
          if (candidate && prior && (prior.status === 'ok' || prior.status === 'truncated')) {
            old = candidate
            id = candidate.id
          } else {
            id = randomUUID()
            conn.prepare("INSERT INTO acp_advisor_jobs(id,session,turn,fingerprint,started,state) VALUES(?,?,?,?,?,'running')")
              .run(id, session, activeStep.turn, key, Date.now())
          }
        }
        conn.exec('COMMIT')
      } catch (error) {
        try { conn.exec('ROLLBACK') } catch { /* transaction already rolled back or connection closing */ }
        throw error
      }
      if (!old) void run(agent, activeStep, id, args).catch(() => ctx.logger.warn('Could not persist the advisor receipt. Check usage before retrying.'))
      if (pending.get(agent)?.id !== id) pending.set(agent, { id, turn: activeStep.turn, reminded: false })
      return response(agent, old ?? find(session, id))
    },
    async poll(agent: Actor, ticket: string, seconds: number, abort: boolean, signal: AbortSignal): Promise<JobResult> {
      signal.throwIfAborted()
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 50) throw Error('waitSeconds must be an integer from 0 to 50.')
      clean(database(), false)
      const session = agent.session.id
      const { id } = find(session, ticket)
      if (abort) cancel(session, id)
      const end = Date.now() + seconds * 1000
      for (;;) {
        const row = find(session, id)
        const left = end - Date.now()
        if (row.state === 'done' || left <= 0) return response(agent, row)
        await delay(Math.min(left, 300), undefined, { signal })
      }
    },
    dispose() {
      try { offStep() } catch { /* listener already gone */ }
      try { offStop() } catch { /* listener already gone */ }
      try { offIdle() } catch { /* listener already gone */ }
      for (const controller of active.values()) {
        try { controller.abort() } catch { /* abort all remaining controllers */ }
      }
      for (const id of [...active.keys()]) {
        try { finish(id, expired) } catch { /* keep closing remaining jobs and DB */ }
      }
      active.clear()
      disposed = true
      try { db?.close() } catch { /* ignore close failure */ }
      db = undefined
    },
  }
}
