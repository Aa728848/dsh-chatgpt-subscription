// Post-hoc audit of children that bypass delegation tools; routes come from durable catalog, descriptor and session facts, never guesses.

export interface ChildRouteFinding {
  readonly childId: string
  readonly parentId?: string
  readonly provider?: string
  readonly childProvider?: string
  readonly childModel?: string
  readonly label?: string
}

export interface RouteViolation {
  readonly finding: ChildRouteFinding
  readonly route: { readonly provider?: string; readonly model?: string }
  readonly sameAsParent: boolean
}

export interface AuditedRoute {
  readonly provider: string
  readonly model: string
}

export interface AuditedSession {
  readonly id?: unknown
  readonly header?: {
    readonly parentSession?: unknown
    readonly origin?: unknown
  }
  readonly events?: readonly { readonly type?: unknown; readonly data?: unknown }[]
  snapshotEvents?(): readonly { readonly type?: unknown; readonly data?: unknown }[]
}

function eventsOf(session: AuditedSession): readonly { readonly type?: unknown; readonly data?: unknown }[] {
  return session.events ?? session.snapshotEvents?.() ?? []
}

export interface AuditedSessions {
  get(id: string): AuditedSession | undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function readChildDescriptor(data: unknown): Omit<ChildRouteFinding, 'childId' | 'parentId'> | undefined {
  const record = asRecord(data)
  if (record === undefined) return undefined
  const provider = asString(record['provider'])
  const childProvider = asString(record['agentProvider'])
  const childModel = asString(record['agentModel'])
  const label = asString(record['label'])
  if (provider === undefined && childProvider === undefined && childModel === undefined) return undefined
  return {
    ...provider === undefined ? {} : { provider },
    ...childProvider === undefined ? {} : { childProvider },
    ...childModel === undefined ? {} : { childModel },
    ...label === undefined ? {} : { label },
  }
}

export function auditedRoutesOf(
  session: AuditedSession,
  fallbackRoutes?: readonly AuditedRoute[],
): AuditedRoute[] | undefined {
  for (const event of eventsOf(session)) {
    if (event.type !== 'subagent/model-selection-policy') continue
    const allowed = asRecord(event.data)?.['allowedModels']
    if (!Array.isArray(allowed)) continue
    const routes: AuditedRoute[] = []
    for (const entry of allowed) {
      const provider = asString(asRecord(entry)?.['provider'])
      const model = asString(asRecord(entry)?.['model'])
      if (provider !== undefined && model !== undefined) routes.push({ provider, model })
    }
    if (routes.length > 0) return routes
  }
  if (fallbackRoutes !== undefined && fallbackRoutes.length > 0) {
    return fallbackRoutes.map(route => ({ provider: route.provider, model: route.model }))
  }
  return undefined
}

function readLatestModelSelection(session: AuditedSession): RouteViolation['route'] {
  const events = eventsOf(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'model/selection') continue
    const record = asRecord(event.data)
    const provider = asString(record?.['provider'])
    const model = asString(record?.['model'])
    if (provider !== undefined || model !== undefined) {
      return {
        ...provider === undefined ? {} : { provider },
        ...model === undefined ? {} : { model },
      }
    }
  }
  return {}
}

export function childRoutesOf(parent: AuditedSession, sessions: AuditedSessions): ChildRouteFinding[] {
  const parentId = asString(parent.id)
  const seen = new Set<string>()
  const findings: ChildRouteFinding[] = []

  const inspect = (child: AuditedSession | undefined, childId: string): void => {
    if (child === undefined || seen.has(childId)) return
    seen.add(childId)
    const descriptor = eventsOf(child)
      .map(event => event.type === 'subagent/descriptor' ? readChildDescriptor(event.data) : undefined)
      .find(entry => entry !== undefined)
    if (descriptor === undefined) return
    let childProvider = descriptor.childProvider
    let childModel = descriptor.childModel
    if (childProvider === undefined && childModel === undefined) {
      // DSH 0.2.3-alpha.3+ stores child route changes in `model/selection` (and
      // completed requests in `requestHeader()`), rather than on `subagent/descriptor`.
      const selected = readLatestModelSelection(child)
      const fallback = selected.provider !== undefined || selected.model !== undefined
        ? selected
        : sessionRouteOf(child)
      childProvider = fallback.provider
      childModel = fallback.model
    }
    const headerParent = asString(child.header?.parentSession)
    findings.push({
      childId,
      ...headerParent === undefined ? {} : { parentId: headerParent },
      ...descriptor,
      ...childProvider === undefined ? {} : { childProvider },
      ...childModel === undefined ? {} : { childModel },
    })
  }

  for (const event of eventsOf(parent)) {
    if (event.type !== 'subagent/catalog') continue
    const childId = asString(asRecord(event.data)?.['childId'])
    if (childId === undefined) continue
    inspect(sessions.get(childId), childId)
  }
  if (parentId !== undefined) {
    // Registry sweep covers children that never wrote a catalog event (one-shot
    // runs) and children whose catalog event predates this fold's window.
    for (const child of listSessions(sessions)) {
      const childId = asString(child.id)
      if (childId === undefined || childId === parentId) continue
      if (asString(child.header?.parentSession) !== parentId) continue
      inspect(child, childId)
    }
  }
  return findings
}

function listSessions(sessions: AuditedSessions): AuditedSession[] {
  const list = (sessions as { list?(): unknown }).list
  if (typeof list !== 'function') return []
  try {
    const entries = list.call(sessions)
    return Array.isArray(entries) ? entries as AuditedSession[] : []
  } catch {
    return []
  }
}

function sessionRouteOf(session: AuditedSession | undefined): RouteViolation['route'] {
  const header = asRecord((session as { requestHeader?(): unknown } | undefined)?.requestHeader?.())
  const config = asRecord(header?.['config'])
  const provider = asString(config?.['provider'])
  const model = asString(config?.['model'])
  if (provider !== undefined || model !== undefined) {
    return {
      ...provider === undefined ? {} : { provider },
      ...model === undefined ? {} : { model },
    }
  }
  const options = asRecord((session as { options?: unknown } | undefined)?.options)
  return {
    ...asString(options?.['provider']) === undefined ? {} : { provider: asString(options?.['provider']) },
    ...asString(options?.['model']) === undefined ? {} : { model: asString(options?.['model']) },
  }
}

export function effectiveRouteOf(
  finding: ChildRouteFinding,
  sessions: AuditedSessions,
): RouteViolation['route'] & { sameAsParent: boolean } {
  const parentRoute = finding.parentId === undefined ? {} : sessionRouteOf(sessions.get(finding.parentId))
  const declared = finding.childProvider !== undefined || finding.childModel !== undefined
  const route = declared
    ? { provider: finding.childProvider, model: finding.childModel }
    : parentRoute
  return {
    ...route,
    // Equality needs a route on both sides. Two unresolved routes are unknown,
    // not equal, and saying otherwise would put a false claim in the report.
    sameAsParent: route.provider !== undefined && route.model !== undefined
      && parentRoute.provider === route.provider && parentRoute.model === route.model,
  }
}

function routeAllowed(
  allowed: readonly AuditedRoute[],
  route: RouteViolation['route'],
): boolean {
  if (route.provider === undefined || route.model === undefined) return true
  return allowed.some(entry => entry.provider === route.provider && entry.model === route.model)
}

export interface AuditChildRoutesOptions {
  readonly allowParentFork?: boolean
  readonly enforceEmptyAllowlist?: boolean
}

export function auditChildRoutes(
  parent: AuditedSession,
  sessions: AuditedSessions,
  allowed: readonly AuditedRoute[] | undefined,
  options?: AuditChildRoutesOptions,
): RouteViolation[] {
  if (allowed === undefined || (allowed.length === 0 && options?.enforceEmptyAllowlist !== true)) return []
  const violations: RouteViolation[] = []
  for (const finding of childRoutesOf(parent, sessions)) {
    const effective = effectiveRouteOf(finding, sessions)
    const forkDisabled = options?.allowParentFork === false && finding.provider === 'fork'
    if (!forkDisabled && routeAllowed(allowed, effective)) continue
    if (options?.allowParentFork === true && finding.provider === 'fork' && effective.sameAsParent) continue
    violations.push({
      finding,
      route: { provider: effective.provider, model: effective.model },
      sameAsParent: effective.sameAsParent,
    })
  }
  return violations
}

export function violationText(violation: RouteViolation): string {
  const { finding, route, sameAsParent } = violation
  const label = finding.label === undefined ? '' : ` "${finding.label}"`
  const where = route.provider === undefined || route.model === undefined
    ? 'an unresolved route'
    : `${route.provider}/${route.model}`
  // Only the comparison is stated; which layer chose the route is not knowable
  // from the descriptor alone, so the text never asserts it.
  return `subagent ${finding.childId}${label} ran on ${where}`
    + `${sameAsParent ? ' — the same route as its parent' : ' — a route of its own'}`
    + `${finding.provider === undefined ? '' : ` (provider "${finding.provider}")`}`
}
