// Cross-preset pruning guard; wrap the unbound prototype method and preserve the caller's this so scopes cannot cross.
import {
  DEFAULT_SKIP_PROVIDERS,
  PRUNER_SERVICE_NAME,
  resolveSkipProviders,
  shouldSkipPruningForSession,
} from '../../../entries/tool-result-pruner.ts'
import {
  GUARDED_AGENT_EVENTS,
  extractWaterfallNext,
  findAgentContext,
  isObjectRecord,
  logWarn,
  patchUnboundMethod,
  runCleanups,
  scanServiceStore,
  subscribePrependedEvent,
  visitServiceFrom,
  type GuardListener,
} from './cache-guard-shared.ts'

export interface ToolResultPrunerGuardOptions {
  skipProviders?: readonly string[]
  skipDeepSeekV41Flash?: () => boolean
  skipOpenModels?: () => boolean
}

export interface ToolResultPrunerGuard {
  dispose(): void
  wrapPruner(pruner: unknown): boolean
}

type PruneSessionMethod = (this: unknown, session: unknown) => unknown

const INERT_WARN_AFTER_EVENTS = 3

function readDefaultSkipFlag(hasExplicitProviders: boolean, predicate: (() => boolean) | undefined): boolean {
  if (hasExplicitProviders) return false
  if (predicate === undefined) return true
  try {
    return predicate() !== false
  } catch {
    return false
  }
}

export function installToolResultPrunerGuard(
  ctx: unknown,
  options: ToolResultPrunerGuardOptions = {},
): ToolResultPrunerGuard {
  const host = isObjectRecord(ctx) ? ctx : undefined
  const skipSet = resolveSkipProviders(options.skipProviders ?? DEFAULT_SKIP_PROVIDERS)
  const hasExplicitProviders = options.skipProviders !== undefined
  const alreadyWrapped = new WeakSet<object>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  const restores: Array<() => void> = []
  const disposers: Array<() => void> = []
  let disposed = false
  let wrappedCount = 0
  let eventRounds = 0
  let inertWarned = false

  const warnIfInert = (): void => {
    if (inertWarned || wrappedCount > 0 || eventRounds < INERT_WARN_AFTER_EVENTS) return
    inertWarned = true
    logWarn(
      host,
      '[dsh-chatgpt-subscription] tool result pruner guard has wrapped no pruner after '
        + eventRounds + ' agent events; prefix-cache pruning skip is inert on this deployment',
    )
  }

  const wrapPruner = (pruner: unknown): boolean => {
    if (disposed || !isObjectRecord(pruner)) return false
    if (alreadyWrapped.has(pruner)) return false
    const result = patchUnboundMethod(
      pruner,
      'pruneSession',
      patchedMethods,
      (original) => {
        const prune = original as PruneSessionMethod
        return function (this: unknown, session: unknown): unknown {
          const skipV41Flash = readDefaultSkipFlag(hasExplicitProviders, options.skipDeepSeekV41Flash)
          const skipOpenModels = readDefaultSkipFlag(hasExplicitProviders, options.skipOpenModels)
          if (shouldSkipPruningForSession(session, skipSet, skipV41Flash, skipOpenModels)) {
            return { pruned: [], charsRemoved: 0 }
          }
          return prune.call(this ?? pruner, session)
        }
      },
    )
    if (result.status === 'already-patched') {
      // 同类其他实例共享原型包装，不重复叠层。
      alreadyWrapped.add(pruner)
      return false
    }
    if (result.status !== 'patched') return false
    alreadyWrapped.add(pruner)
    wrappedCount += 1
    restores.push(result.restore)
    return true
  }

  const scanTarget = (target: unknown): number => {
    let count = scanServiceStore(target, PRUNER_SERVICE_NAME, wrapPruner)
    if (visitServiceFrom(target, PRUNER_SERVICE_NAME, wrapPruner)) count += 1
    return count
  }

  const scanAndWrap = (): number => (disposed ? 0 : scanTarget(host))

  const handleAgentEvent: GuardListener = (...args) => {
    const next = extractWaterfallNext(args)
    eventRounds += 1
    try {
      scanAndWrap()
      const agentCtx = findAgentContext(args)
      if (agentCtx !== undefined) scanTarget(agentCtx)
    } catch {
      // 守卫是旁路：失败不影响当前步骤。
    }
    warnIfInert()
    return next === undefined ? undefined : next()
  }

  for (const event of GUARDED_AGENT_EVENTS) {
    const disposer = subscribePrependedEvent(host, event, handleAgentEvent)
    if (disposer !== undefined) disposers.push(disposer)
  }
  scanAndWrap()

  return {
    wrapPruner,
    dispose(): void {
      if (disposed) return
      disposed = true
      runCleanups(disposers)
      runCleanups(restores)
    },
  }
}

export default installToolResultPrunerGuard
