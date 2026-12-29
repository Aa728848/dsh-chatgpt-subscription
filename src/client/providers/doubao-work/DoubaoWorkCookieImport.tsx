/** Cookie-only importer. The pasted secret lives in this component until the host answers. */
import React, { useState } from 'react'
import type { zh } from './locales.ts'

export interface DoubaoWorkCookieImportProps {
  labels: typeof zh
  hint?: string
  busy: string | null
  onImport(raw: string): Promise<boolean>
  onCancel(): void
}

export function DoubaoWorkCookieImport({
  labels,
  hint,
  busy,
  onImport,
  onCancel,
}: DoubaoWorkCookieImportProps): React.ReactElement {
  const [value, setValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const pending = busy !== null || submitting

  const submit = async (): Promise<void> => {
    if (pending || value.trim() === '') return
    setSubmitting(true)
    try {
      if (await onImport(value)) setValue('')
    } catch {
      // The shared mutation runner owns the visible error; keep the draft for a retry.
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div data-testid="doubao-work-cookie-import">
      <p className="dsha-muted">{hint ?? labels.cookieHint}</p>
      <div className="dsha-pref-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
        <textarea
          className="dsha-input"
          rows={4}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label={labels.cookieLabel}
          placeholder={labels.cookiePlaceholder}
          style={{ width: '100%', minHeight: 96, resize: 'vertical' }}
          value={value}
          disabled={pending}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        <div className="dsha-actions">
          <button
            type="button"
            className="dsha-btn dsha-btn-primary"
            disabled={pending || value.trim() === ''}
            onClick={() => void submit()}
          >
            {busy === 'import' || submitting ? labels.cookieImporting : labels.cookieSubmit}
          </button>
          <button type="button" className="dsha-btn" disabled={pending} onClick={onCancel}>
            {labels.cancel}
          </button>
        </div>
      </div>
    </div>
  )
}
