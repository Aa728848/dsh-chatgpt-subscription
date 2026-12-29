/** Explicit local-browser Cookie import panel. It never selects or imports a candidate on its own. */
import React from 'react'
import type {
  DoubaoWorkBrowserCookieCandidateDto,
  DoubaoWorkBrowserCookieCandidateReason,
} from '../../../shared/doubao-work-contracts.ts'
import type { zh } from './locales.ts'

export interface DoubaoWorkLocalBrowserImportProps {
  labels: typeof zh
  supported: boolean | null
  candidates: readonly DoubaoWorkBrowserCookieCandidateDto[] | null
  scanning: boolean
  importingId: string | null
  busy: boolean
  error: string | null
  onScan(): Promise<void>
  onImport(candidateId: string): Promise<void>
  onCancel(): void
}

const STATUS_KEYS: Record<DoubaoWorkBrowserCookieCandidateReason, keyof typeof zh> = {
  ready: 'browserStatusReady',
  'session-missing': 'browserStatusSessionMissing',
  'app-bound': 'browserStatusAppBound',
  'unknown-encryption': 'browserStatusUnknownEncryption',
  'local-state-unavailable': 'browserStatusLocalStateUnavailable',
  'key-unavailable': 'browserStatusKeyUnavailable',
  'decryption-failed': 'browserStatusDecryptionFailed',
  'invalid-cookie': 'browserStatusInvalidCookie',
  'database-locked': 'browserStatusDatabaseLocked',
  'database-unavailable': 'browserStatusDatabaseUnavailable',
}

/** Show only non-secret profile metadata and the host-localised importability state. */
export function DoubaoWorkLocalBrowserImport({
  labels,
  supported,
  candidates,
  scanning,
  importingId,
  busy,
  error,
  onScan,
  onImport,
  onCancel,
}: DoubaoWorkLocalBrowserImportProps): React.ReactElement {
  const pending = scanning || importingId !== null || busy
  const rows = candidates ?? []
  return (
    <div data-testid="doubao-work-local-browser-import">
      <p className="dsha-muted">{labels.browserImportIntro}</p>
      <div className="dsha-actions">
        <button
          type="button"
          className="dsha-btn"
          disabled={pending}
          onClick={() => void onScan()}
        >
          {scanning ? labels.browserScanning : labels.browserScan}
        </button>
        <button type="button" className="dsha-btn" disabled={importingId !== null} onClick={onCancel}>
          {labels.cancel}
        </button>
      </div>
      {error !== null ? <p className="dsha-notice" role="alert">{error}</p> : null}
      {scanning ? <p className="dsha-muted">{labels.browserScanning}</p> : null}
      {!scanning && supported === false ? (
        <p className="dsha-notice">{labels.browserUnsupported}</p>
      ) : null}
      {!scanning && supported === true && candidates !== null && rows.length === 0 ? (
        <p className="dsha-muted">{labels.browserCandidatesEmpty}</p>
      ) : null}
      {!scanning && candidates !== null && rows.length > 0 ? (
        <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
          {rows.map((candidate) => {
            const count = candidate.cookieCount === null
              ? labels.browserCookieCountUnknown
              : labels.browserCookieCount.replace('{count}', String(candidate.cookieCount))
            return (
              <div
                key={candidate.id}
                className="dsha-pref-row"
                data-testid="doubao-work-browser-candidate"
                data-importable={candidate.importable ? 'true' : 'false'}
                style={{ alignItems: 'flex-start', gap: 12 }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    <strong>{candidate.browser === 'chrome' ? 'Chrome' : 'Edge'}</strong>
                    {' · '}
                    {labels.browserProfile.replace('{profile}', candidate.profile)}
                  </div>
                  <div className="dsha-muted">
                    {count}
                    {' · '}
                    {labels[STATUS_KEYS[candidate.reason]]}
                  </div>
                </div>
                {candidate.importable ? (
                  <button
                    type="button"
                    className="dsha-btn dsha-btn-primary"
                    disabled={pending}
                    onClick={() => void onImport(candidate.id)}
                  >
                    {importingId === candidate.id ? labels.cookieImporting : labels.browserImportConfirm}
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
