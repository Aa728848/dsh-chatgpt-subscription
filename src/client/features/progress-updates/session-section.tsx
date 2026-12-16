/** Progress Updates section in the session panel; the title stays visible and the body expands on click. */
import { useSyncExternalStore, useState, type ReactNode } from 'react'
import type { ProgressActivity, ProgressUpdate } from './contracts.ts'
import type { CopySeat, ProgressSnapshotSource } from './updates-panel.tsx'
import { MarkdownLite } from './markdown-lite.tsx'
import { zh, type ProgressUpdatesLocaleKey } from './locales.ts'

export const SESSION_SECTION_ID = 'dsh-progress-updates-session'

type CopyKey = 'progressCount' | 'progressCollapse' | 'progressNoCurrentUpdate' | 'progressLastCompleted'

function titleOf(update: ProgressUpdate, t?: (key: ProgressUpdatesLocaleKey) => string): string {
  if (update.kind === 'advisor') return t === undefined ? zh.advisorFeedback : t('advisorFeedback')
  if (update.title !== undefined && update.title.trim() !== '') return update.title
  return update.message.split('\n').find(line => line.trim() !== '') ?? ''
}

function clockOf(at: number): string {
  if (!Number.isFinite(at)) return ''
  try { return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) } catch { return '' }
}

export function ProgressSessionSection({ source, t }: { source: ProgressSnapshotSource } & CopySeat): ReactNode {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (id: string) => setExpandedIds((cur) => {
    const next = new Set(cur)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const updates = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  const readActivity = (): ProgressActivity | undefined => source.getActivitySnapshot?.()
  const activity = useSyncExternalStore(source.subscribe, readActivity, readActivity)
  if (updates.length === 0) return null
  const latest = updates[updates.length - 1]!
  const turnMissingReport = activity?.latestTurnStartedAt !== undefined && activity.latestTurnHasReport === false
  const tr = (key: CopyKey, params?: Record<string, unknown>): string => {
    const raw = t === undefined ? (zh as Record<string, string>)[key] : t(key)
    return params === undefined ? raw : raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k]))
  }
  return (
    <div data-dsh-part="session-updates" style={{
      display: 'flex', flexDirection: 'column', minWidth: 0, fontSize: 12,
      maxHeight: 'min(340px, 40vh)', overflowY: 'auto', overscrollBehavior: 'contain', paddingRight: 4,
    }}>
      <div data-dsh-part="session-updates-count" style={{
        color: 'var(--dsw-alias-label-tertiary)', fontSize: 10, padding: '0 0 2px 23px',
      }}>
        {tr('progressCount', { n: updates.length })}
      </div>
      {turnMissingReport && <div data-dsh-part="session-updates-current-empty" role="status" style={{ padding: '0 0 4px 14px', color: 'var(--dsw-alias-warning-primary, #e6b86a)', fontSize: 11 }}>{tr('progressNoCurrentUpdate', { time: clockOf(latest.at) })}</div>}
      {activity?.lastCompletedTurnAt !== undefined && <div data-dsh-part="session-updates-last-completed" style={{ padding: '0 0 4px 14px', color: 'var(--dsw-alias-label-tertiary)', fontSize: 10 }}>{tr('progressLastCompleted', { time: clockOf(activity.lastCompletedTurnAt) })}</div>}
      {updates.slice().reverse().map((item) => {
        const open = expandedIds.has(item.id)
        return (
          <div key={item.id} style={{
            borderLeft: '1px solid var(--dsw-alias-border-l2, rgb(0 0 0 / 12%))',
            padding: '4px 0 4px 8px',
          }}>
            <button type="button" data-dsh-part="session-update-header" aria-expanded={open} onClick={() => toggle(item.id)} style={{
              position: 'relative', display: 'flex', gap: 6, alignItems: 'baseline', width: '100%', minWidth: 0,
              border: 0, background: 'transparent', padding: '0 0 0 14px', color: 'inherit',
              font: 'inherit', textAlign: 'left', cursor: 'pointer',
            }}>
              <span aria-hidden="true" style={{
                position: 'absolute', left: 0, top: 1, color: 'var(--dsw-alias-brand-primary)',
                fontSize: 11, lineHeight: 1.4,
              }}>
                {open ? '▾' : '▸'}
              </span>
              <span style={{
                color: 'var(--dsw-alias-brand-primary)', fontWeight: 500, lineHeight: 1.45,
                overflowWrap: 'anywhere', flex: '1 1 auto', minWidth: 0,
              }}>{titleOf(item, t)}</span>
              <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 10, flex: '0 0 auto', whiteSpace: 'nowrap' }}>
                {clockOf(item.at)}
              </span>
            </button>
            {open ? (
              <div
                data-dsh-part="session-update-body"
                onClick={() => { if (!(globalThis.getSelection?.()?.toString() ?? '')) toggle(item.id) }}
                title={tr('progressCollapse')}
                style={{
                  color: 'var(--dsw-alias-label-secondary)', marginTop: 2, paddingLeft: 14,
                  lineHeight: 1.55, overflowWrap: 'anywhere', cursor: 'pointer',
                }}
              >
                <MarkdownLite text={item.message} />
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
