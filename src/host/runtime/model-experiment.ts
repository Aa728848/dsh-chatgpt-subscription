import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { modelTrialArm } from '../common/model-trial.ts'
import { isRecord } from '../common/json-utils.ts'
import { directCheckName } from './compaction/task-evidence.ts'
import { asRuntimeEventHost, subscribeRuntimeEvent } from './event-host.ts'
import { repeatedCheckHint } from './open-models/check-recovery.ts'
import { isDeepSeekV41Flash, readScopeRoute } from './deepseek-v41-flash/match.ts'
import { matchOpenModelProfile } from './open-models/profiles.ts'
import { resolveScaffoldingDecision } from './scaffolding-policy.ts'
import type { ScaffoldingMode } from '../../shared/runtime-meter.ts'

/** The benchmark imports this pure matcher from the installed implementation, not the staging launcher. */
export function modelExperimentTarget(provider: string, model: string): string | undefined {
  if (isDeepSeekV41Flash(model, provider)) return 'deepseek-v41-flash'
  return matchOpenModelProfile(model, provider)?.family
}

type Arm = 'baseline' | 'optimized'
interface TrialSettings {
  mode: ScaffoldingMode
  anchor: string
  runaway: boolean
  openCache: boolean
  flashCache: boolean
}

const shellNames = new Set(['bash', 'pwsh', 'win_bash', 'run_command', 'shell'])
const writes = new Set(['write', 'edit', 'multi_edit', 'apply_patch', 'notebook_edit'])

/** Count committed tool outcomes, never wrapper source code. Only bounded, per-run identifiers stay in memory. */
export function createTrialToolMeter(now: () => number = Date.now) {
  const started = now()
  const reads = new Set<string>()
  const failed = new Set<string>()
  const counters = { rootCalls: 0, childCalls: 0, toolErrors: 0, reads: 0, repeatedReads: 0, edits: 0,
    firstEditMs: null as number | null, checks: 0, checkFailures: 0, recoveredChecks: 0 }
  const remember = (keys: Set<string>, key: string) => {
    if (keys.size >= 256 && !keys.has(key)) keys.delete(keys.values().next().value!)
    keys.add(key)
  }
  return {
    totals: () => ({ ...counters }),
    observe(exec: { name: string; parent?: unknown; arguments?: unknown }, result: unknown) {
      if (exec.parent == null) counters.rootCalls++
      else counters.childCalls++
      if (!isRecord(result) || result.isError) { counters.toolErrors++; return }
      if (writes.has(exec.name)) {
        counters.edits++
        counters.firstEditMs ??= Math.max(0, now() - started)
        reads.clear()
        return
      }
      const args = exec.arguments
      if (!isRecord(args)) return
      if (exec.name === 'read') {
        counters.reads++
        const path = args.file_path ?? args.path
        if (typeof path !== 'string' || path.length > 4096) return
        const key = JSON.stringify([path, Number.isSafeInteger(args.offset) ? args.offset : null, Number.isSafeInteger(args.limit) ? args.limit : null])
        if (reads.has(key)) counters.repeatedReads++
        remember(reads, key)
        return
      }
      if (!shellNames.has(exec.name) || typeof args.command !== 'string' || args.command.length > 4096 || !directCheckName(args.command)) return
      const value = result.value
      if (!isRecord(value) || typeof value.exitCode !== 'number' || !Number.isSafeInteger(value.exitCode)
        || value.exitCode < 0 || value.signal || value.timedOut || value.aborted || value.jobId
        || (isRecord(value.sandbox) && (value.sandbox.denied || value.sandbox.runnerFailed))) return
      const dir = value.cwd ?? args.workdir
      if (dir !== undefined && (typeof dir !== 'string' || dir.length > 2048)) return
      counters.checks++
      const key = createHash('sha256').update(JSON.stringify([exec.name, dir, args.command])).digest('hex')
      if (value.exitCode !== 0) {
        counters.checkFailures++
        remember(failed, key)
      } else if (failed.delete(key)) counters.recoveredChecks++
    },
  }
}

/** One SDK process per answer. Override only the two model execution bundles; keep shared safeguards,
 * provider options and the cache policy identical. Never mutate the profile or its volatile fields. */
export function installModelExperiment(ctx: Context, entry: string, settings: TrialSettings): Arm | undefined {
  const arm = modelTrialArm()
  if (!arm) return undefined
  if (settings.mode === 'minimal') throw new Error('Model experiments require adaptive or full scaffolding')
  const build = createHash('sha256').update(readFileSync(new URL(entry))).digest('hex')
  const service = {
    watch(sessionId: string) {
      const meter = createTrialToolMeter()
      const off = subscribeRuntimeEvent(asRuntimeEventHost(ctx), 'tools/result', (exec: { agent?: unknown; name: string }, result: unknown) => {
        if (readScopeRoute(exec.agent).sessionId === sessionId) meter.observe(exec, result)
      })
      return off ? meter.totals : () => null
    },
    snapshot(provider: string, model: string, presetId: string) {
      const family = modelExperimentTarget(provider, model)
      if (!family) throw new Error('No explicit model execution profile for this route')
      const decision = resolveScaffoldingDecision({ mode: settings.mode, meterMode: 'off', provider, model, presetId })
      return {
        protocol: 1, arm, build, family, provider, model, presetId, ...settings,
        advisorEnabled: false,
        execution: arm === 'optimized',
        recoveryEligible: arm === 'optimized' && decision.allowModelCognitiveCrutches && settings.runaway
          && !!repeatedCheckHint(matchOpenModelProfile(model, provider), provider, model),
      }
    },
  }
  ctx.provide('subscriptionModelExperiment', service)
  return arm
}
