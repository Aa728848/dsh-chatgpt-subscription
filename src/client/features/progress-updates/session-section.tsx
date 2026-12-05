/**
 * 会话面板（dsh-client-ui-session-panel）里的「进展更新」分栏。
 * 蓝字标题常显可滚动，黑字正文点标题展开、点正文收起。
 */
import { useSyncExternalStore, useState, type ReactNode } from 'react'
import type { ProgressUpdate } from './contracts.ts'
import type { CopySeat, ProgressSnapshotSource } from './updates-panel.tsx'
import { MarkdownLite } from './markdown-lite.tsx'
import { zh, type ProgressUpdatesLocaleKey } from './locales.ts'

export const SESSION_SECTION_ID = 'dsh-progress-updates-session'

type CopyKey = 'progressCount' | 'progressCollapse'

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
  if (updates.length === 0) return null
  const tr = (key: CopyKey, params?: Record<string, unknown>): string => {
    const raw = t === undefined ? (zh as Record<string, string>)[key] : t(key)
    return params === undefined ? raw : raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k]))
  }
  return (
    <div data-dsh-part="session-updates" style={{
      display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, fontSize: 13,
      maxHeight: 'min(340px, 40vh)', overflowY: 'auto', overscrollBehavior: 'contain', paddingRight: 4,
    }}>
      <div data-dsh-part="session-updates-count" style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 }}>
        {tr('progressCount', { n: updates.length })}
      </div>
      {updates.slice().reverse().map((item) => {
        const open = expandedIds.has(item.id)
        return (
          <div key={item.id} style={{ borderLeft: '2px solid var(--dsw-alias-brand-primary)', paddingLeft: 8 }}>
            <button type="button" data-dsh-part="session-update-header" aria-expanded={open} onClick={() => toggle(item.id)} style={{
              display: 'flex', gap: 6, alignItems: 'baseline', width: '100%', minWidth: 0,
              border: 0, background: 'transparent', padding: '2px 0', color: 'inherit',
              font: 'inherit', textAlign: 'left', cursor: 'pointer',
            }}>
              <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, flex: '0 0 auto' }}>
                {open ? '▾' : '▸'}
              </span>
              <span style={{
                color: 'var(--dsw-alias-brand-primary)', fontWeight: 500,
                overflowWrap: 'anywhere', flex: '1 1 auto', minWidth: 0,
              }}>{titleOf(item, t)}</span>
              <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, flex: '0 0 auto' }}>
                {clockOf(item.at)}
              </span>
            </button>
            {open ? (
              <div
                data-dsh-part="session-update-body"
                onClick={() => { if (!(globalThis.getSelection?.()?.toString() ?? '')) toggle(item.id) }}
                title={tr('progressCollapse')}
                style={{
                  color: 'var(--dsw-alias-label-secondary)', marginTop: 3, lineHeight: 1.5,
                  overflowWrap: 'anywhere', cursor: 'pointer',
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
