import { isRecord } from '../common/json-utils.ts'

function label(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (!isRecord(value)) return undefined
  const { id, name } = value
  return (typeof id === 'string' && id.trim()) || (typeof name === 'string' && name.trim()) || undefined
}

/** The host may select a different preset after creating a blank session. Its frozen header comes last. */
export function activePreset(scope: unknown, fallbackContext?: unknown, fallbackSession?: unknown): string | undefined {
  const agent = isRecord(scope) ? scope : undefined
  const ctx = agent?.ctx ?? fallbackContext
  const session = agent?.session ?? fallbackSession
  if (isRecord(ctx)) {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets
      if (isRecord(service)) {
        const mounted = typeof service.composedPreset === 'function' && label(service.composedPreset(ctx))
        if (mounted) return mounted
        if (session && typeof service.presetForSession === 'function') {
          const projected = label(service.presetForSession(session))
          if (projected) return projected
        }
      }
    } catch { /* Legacy contexts may not expose the registry. */ }
  }
  if (isRecord(session)) {
    const projected = isRecord(session.projectionValues) && label(session.projectionValues.agentPreset)
    if (projected) return projected
    try {
      const events = Array.isArray(session.events) ? session.events
        : typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : undefined
      if (Array.isArray(events)) {
        for (let i = events.length - 1; i >= 0; i--) {
          const event: unknown = events[i]
          if (!isRecord(event) || event.type !== 'agent-preset/selected' || !isRecord(event.data)) continue
          const selected = label(event.data.agentPreset ?? event.data.preset ?? event.data.name)
          if (selected) return selected
        }
      }
    } catch { /* A closed session may no longer provide a snapshot. */ }
  }
  const options = isRecord(agent?.options) ? agent.options : undefined
  const current = isRecord(session) ? session : undefined
  const header = isRecord(current?.header) ? current.header : undefined
  return label(agent?.presetId) ?? label(agent?.agentPreset) ?? label(options?.preset) ?? label(options?.agentPreset)
    ?? label(current?.agentPreset) ?? label(header?.agentPreset) ?? label(header?.preset)
}
