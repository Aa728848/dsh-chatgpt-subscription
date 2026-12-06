/** Shared context-window editor: parses, seeds and stores nothing; the hosting card owns drafts and saves. */
import { formatCapacity } from './format.ts'

export interface ContextWindowRow {
  id: string
  name: string
  /** Free-text draft survives renders and is never parsed here. */
  draft: string
  meta?: string
  inputLabel?: string
  resetLabel?: string
  /** Restore stays disabled for a model with no stored override. */
  hasOverride: boolean
  saving: boolean
}

export interface ContextWindowLabels {
  tokens: string
  save: string
  saving: string
  reset: string
  resetAll: string
  empty: string
}

export interface ContextWindowStatus {
  models: readonly { id: string; defaultContextWindow: number }[]
  contextWindowOverrides: Record<string, number>
}

/** Seeds one draft per model, including just-enabled models whose empty input would otherwise fail to save. */
export function contextDraftsFor(status: ContextWindowStatus): Record<string, string> {
  const drafts: Record<string, string> = {}
  for (const model of status.models) {
    drafts[model.id] = formatCapacity(status.contextWindowOverrides[model.id] || model.defaultContextWindow)
  }
  return drafts
}

interface Props {
  rows: ContextWindowRow[]
  labels: ContextWindowLabels
  busy: boolean
  /** Counts hidden overrides too, so batch restore can be live with no visible row offering one. */
  overrideCount: number
  metaClassName?: string
  onDraftChange(id: string, draft: string): void
  onCommit(id: string): void
  onReset(id: string): void
  onResetAll(): void
}

export function ContextWindowEditor({
  rows,
  labels,
  busy,
  overrideCount,
  metaClassName,
  onDraftChange,
  onCommit,
  onReset,
  onResetAll,
}: Props): React.JSX.Element {
  return <div className="dsha-context-settings">
    {rows.length === 0 ? <p className="dsha-muted">{labels.empty}</p> : null}
    {rows.map((row) => (
      <div key={row.id} className="dsha-context-row">
        <span title={row.id}>
          {row.name}
          {row.meta !== undefined ? <span className={metaClassName}>{row.meta}</span> : null}
        </span>
        <div className="dsha-capacity-control">
          <input
            type="text"
            aria-label={row.inputLabel}
            value={row.draft}
            onChange={(event) => onDraftChange(row.id, event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onCommit(row.id)
            }}
          />
          <small>{labels.tokens}</small>
          <button
            type="button"
            className="dsha-context-save"
            disabled={row.saving}
            onClick={() => onCommit(row.id)}
          >
            {row.saving ? labels.saving : labels.save}
          </button>
          <button
            type="button"
            className="dsha-context-save dsha-context-reset"
            aria-label={row.resetLabel ?? `${row.name} ${labels.reset}`}
            disabled={row.saving || !row.hasOverride}
            onClick={() => onReset(row.id)}
          >
            {labels.reset}
          </button>
        </div>
      </div>
    ))}
    <div className="dsha-actions">
      <button type="button" className="dsha-btn" disabled={busy || overrideCount === 0} onClick={onResetAll}>
        {labels.resetAll}
      </button>
    </div>
  </div>
}
