/**
 * Context Inspector & Milestone Compaction subpage rendered inside Progress Updates settings.
 * Displays sanitized per-bucket token estimates, prefix cache health, Top-N heavy tool
 * outputs, measured local compaction results, and an optional milestone handoff checklist
 * paired with compact-after-turn.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  COMPACT_AFTER_TURN_PATH,
  type CompactAfterTurnStateDto,
  type CompactAfterTurnUpdateDto,
} from '../../../shared/compact-after-turn.ts'
import {
  COMPACT_HANDOFF_NOTES_MAX_CHARS,
  MAX_CONTEXT_OMITTED_STORED,
  RUNTIME_CONTEXT_BREAKDOWN_PATH,
  type ContextBreakdownBucketKind,
  type ContextBreakdownRequestTraceDto,
  type ContextBreakdownSummaryDiagnosticsDto,
  type ContextBreakdownToolResultLimitsDto,
  type CompactionStatsDto,
  type ContextBreakdownResponseDto,
} from '../../../shared/runtime-meter.ts'

export type ContextBreakdownLoader = (sessionId?: string) => Promise<ContextBreakdownResponseDto>
export type CompactHandoffUpdater = (payload: CompactAfterTurnUpdateDto) => Promise<CompactAfterTurnStateDto>

export interface ContextInspectorProps {
  readonly translate: (key: string) => string
  readonly onBack: () => void
  readonly backIcon: ReactNode
  readonly loadContextBreakdown?: ContextBreakdownLoader
  readonly updateCompactAfterTurn?: CompactHandoffUpdater
}

const BUCKET_COLORS: Readonly<Record<ContextBreakdownBucketKind, string>> = Object.freeze({
  system: '#5b6ee1',
  conversation: '#2f9e6e',
  'tool-results': '#d97724',
  images: '#9b59b6',
})

const BUCKET_LABEL_KEYS: Readonly<Record<ContextBreakdownBucketKind, string>> = Object.freeze({
  system: 'settingsContextBucketSystem',
  conversation: 'settingsContextBucketConversation',
  'tool-results': 'settingsContextBucketTools',
  images: 'settingsContextBucketImages',
})

function tierLabelKey(tier: string | undefined): string {
  if (tier === 'frontier') return 'settingsContextTierFrontier'
  if (tier === 'lightweight') return 'settingsContextTierLightweight'
  if (tier === 'standard') return 'settingsContextTierStandard'
  return 'settingsContextTierUnclassified'
}

function watermarkLabelKey(status: string | undefined): string {
  if (status === 'hard-limit') return 'settingsContextWatermarkHard'
  if (status === 'soft-cache-expiring') return 'settingsContextWatermarkExpiring'
  if (status === 'soft-milestone') return 'settingsContextWatermarkSoft'
  return 'settingsContextWatermarkNormal'
}

function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${tokens >= 100_000 ? Math.round(tokens / 1_000) : (tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/**
 * Older hosts omit the stats; any malformed or inconsistent field hides the whole panel
 * instead of being coerced, so a bad payload can never show a fabricated saving.
 */
function readCompactionStats(stats: CompactionStatsDto | undefined): CompactionStatsDto | undefined {
  if (stats === undefined || stats === null || typeof stats !== 'object') return undefined
  const { count, rollingCount, lastInputTokens, lastSummaryTokens, lastRetainedTokens, lastIntervalMs } = stats
  if (!isCount(count) || count < 1) return undefined
  if (!isCount(rollingCount) || rollingCount > count) return undefined
  if (!isCount(lastInputTokens) || !isCount(lastSummaryTokens) || !isCount(lastRetainedTokens)) return undefined
  if (!(lastInputTokens > lastSummaryTokens && lastSummaryTokens > 0)) return undefined
  if (lastIntervalMs !== undefined && !isCount(lastIntervalMs)) return undefined
  return stats
}

function formatInterval(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

interface ValidSummaryDiagnostics {
  readonly omittedSeqs?: readonly number[]
  readonly omittedCount?: number
  readonly toolResultLimits?: ContextBreakdownToolResultLimitsDto
}

function readToolResultLimits(raw: ContextBreakdownToolResultLimitsDto | undefined): ContextBreakdownToolResultLimitsDto | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined
  const { thresholdChars, headChars, tailChars } = raw
  if (!isCount(thresholdChars) || thresholdChars < 1) return undefined
  if (!isCount(headChars) || !isCount(tailChars)) return undefined
  return { thresholdChars, headChars, tailChars }
}

function readSummaryDiagnostics(raw: ContextBreakdownSummaryDiagnosticsDto | undefined): ValidSummaryDiagnostics | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined
  const toolResultLimits = readToolResultLimits(raw.toolResultLimits)
  let omittedSeqs: number[] | undefined
  let omittedCount: number | undefined
  if (Array.isArray(raw.omittedSeqs)) {
    const valid = raw.omittedSeqs.filter(value => isCount(value))
    const unique = [...new Set(valid)].sort((left, right) => left - right)
    if (unique.length > 0) {
      omittedSeqs = unique.slice(0, MAX_CONTEXT_OMITTED_STORED)
      omittedCount = isCount(raw.omittedCount) && raw.omittedCount >= unique.length ? raw.omittedCount : unique.length
    }
  }
  if (omittedSeqs === undefined && toolResultLimits === undefined) return undefined
  return {
    ...(omittedSeqs === undefined ? {} : { omittedSeqs, omittedCount }),
    ...(toolResultLimits === undefined ? {} : { toolResultLimits }),
  }
}

function formatSeqRanges(seqs: readonly number[], hasMoreItems = false): string {
  const unique = [...new Set(seqs)].sort((left, right) => left - right)
  if (unique.length === 0) return ''
  const runs: string[] = []
  let start = unique[0]!
  let end = start
  for (let i = 1; i < unique.length; i += 1) {
    const value = unique[i]!
    if (value === end + 1) {
      end = value
      continue
    }
    runs.push(start === end ? String(start) : `${start}–${end}`)
    start = value
    end = value
  }
  runs.push(start === end ? String(start) : `${start}–${end}`)
  const shown = runs.slice(0, 8)
  if ((runs.length > shown.length || hasMoreItems) && shown[shown.length - 1] !== '…') {
    shown.push('…')
  }
  return shown.join(', ')
}

function traceIdText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value.trim().length === 0) return undefined
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return undefined
  }
  return value
}

function readRequestTrace(raw: ContextBreakdownRequestTraceDto | undefined): { requestId?: string; traceId?: string } | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined
  const requestId = traceIdText(raw.requestId)
  const traceId = traceIdText(raw.traceId)
  if (requestId === undefined && traceId === undefined) return undefined
  return {
    ...(requestId === undefined ? {} : { requestId }),
    ...(traceId === undefined ? {} : { traceId }),
  }
}

async function defaultLoadContextBreakdown(sessionId?: string): Promise<ContextBreakdownResponseDto> {
  const query = sessionId !== undefined && sessionId !== ''
    ? `?sessionId=${encodeURIComponent(sessionId)}`
    : ''
  const response = await fetch(`${RUNTIME_CONTEXT_BREAKDOWN_PATH}${query}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  })
  const parsed = await response.json() as { ok?: boolean; value?: ContextBreakdownResponseDto; error?: string }
  if (!response.ok || parsed.ok !== true || parsed.value === undefined) {
    throw new Error(typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`)
  }
  return parsed.value
}

async function defaultUpdateCompactAfterTurn(payload: CompactAfterTurnUpdateDto): Promise<CompactAfterTurnStateDto> {
  const response = await fetch(COMPACT_AFTER_TURN_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
  })
  const parsed = await response.json() as {
    ok?: boolean
    value?: CompactAfterTurnStateDto
    error?: { message?: string } | string
  }
  if (!response.ok || parsed.ok !== true || parsed.value === undefined) {
    const errText = typeof parsed.error === 'string'
      ? parsed.error
      : parsed.error?.message ?? `HTTP ${response.status}`
    throw new Error(errText)
  }
  return parsed.value
}

export function ContextInspectorDetail(props: ContextInspectorProps): ReactNode {
  const {
    translate,
    onBack,
    backIcon,
    loadContextBreakdown = defaultLoadContextBreakdown,
    updateCompactAfterTurn = defaultUpdateCompactAfterTurn,
  } = props

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [data, setData] = useState<ContextBreakdownResponseDto | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string>('')
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [handoffDraft, setHandoffDraft] = useState<string>('')
  const [savingCompact, setSavingCompact] = useState(false)
  const [compactMessage, setCompactMessage] = useState<{ kind: 'ok' | 'error'; text: string } | undefined>(undefined)

  const refresh = useCallback(async (targetSessionId?: string): Promise<void> => {
    setStatus('loading')
    setLoadError(undefined)
    try {
      const payload = await loadContextBreakdown(targetSessionId)
      setData(payload)
      const activeId = payload.selectedSessionId ?? payload.sessions[0]?.sessionId ?? ''
      setSelectedId(activeId)
      setHandoffDraft(payload.selected?.summary.handoffNotes ?? '')
      setStatus('ready')
    } catch (error: unknown) {
      setLoadError(error instanceof Error ? error.message : String(error))
      setStatus('error')
    }
  }, [loadContextBreakdown])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const selected = data?.selected
  const summary = selected?.summary
  const compactPhase = summary?.compactPhase ?? 'off'
  const compactionStats = readCompactionStats(selected?.compactionStats)
  const summaryDiagnostics = readSummaryDiagnostics(selected?.summaryDiagnostics)
  const requestTrace = readRequestTrace(selected?.requestTrace)
  // Saving compares only the replaced span with its summary; the retained head was never replaced.
  const compactionSaving = compactionStats !== undefined
    ? Math.round((1 - compactionStats.lastSummaryTokens / compactionStats.lastInputTokens) * 100)
    : undefined

  const toggleCompactArm = async (armed: boolean): Promise<void> => {
    if (summary === undefined) return
    setSavingCompact(true)
    setCompactMessage(undefined)
    try {
      const next = await updateCompactAfterTurn({
        sessionId: summary.sessionId,
        armed,
        handoffNotes: armed ? handoffDraft : '',
      })
      setData((current) => {
        if (current === undefined || current.selected === undefined) return current
        const nextSummary = {
          ...current.selected.summary,
          compactPhase: next.phase,
          handoffNotes: next.handoffNotes,
        }
        return {
          ...current,
          sessions: current.sessions.map((item) => item.sessionId === nextSummary.sessionId ? nextSummary : item),
          selected: { ...current.selected, summary: nextSummary },
        }
      })
      setHandoffDraft(next.handoffNotes ?? '')
      setCompactMessage({
        kind: 'ok',
        text: armed
          ? translate('settingsContextCompactArmedOk')
          : translate('settingsContextCompactCancelledOk'),
      })
    } catch (error: unknown) {
      setCompactMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : translate('settingsSaveFailed'),
      })
    } finally {
      setSavingCompact(false)
    }
  }

  return (
    <div
      className="dsh-progress-overview"
      data-dsh-plugin="progress-updates"
      data-dsh-part="settings-context-inspector-detail"
    >
      <div className="dsh-progress-detail-head">
        <button
          type="button"
          className="dsh-progress-detail-back"
          data-dsh-part="settings-context-inspector-back"
          onClick={onBack}
        >
          <span className="dsh-progress-detail-back-icon" aria-hidden="true">{backIcon}</span>
          {translate('settingsGroupBack')}
        </button>
        <h3 className="dsh-progress-detail-title">{translate('settingsContextGroupName')}</h3>
        <p className="dsh-progress-hint">{translate('settingsContextGroupDetailHint')}</p>
      </div>

      <div className="dsh-progress-context-toolbar">
        <select
          className="dsh-progress-select dsh-progress-context-session-select"
          data-dsh-part="settings-context-session-select"
          aria-label={translate('settingsContextSessionLabel')}
          value={selectedId}
          disabled={status === 'loading' || (data?.sessions.length ?? 0) === 0}
          onChange={(event) => {
            const nextId = event.target.value
            setSelectedId(nextId)
            setCompactMessage(undefined)
            void refresh(nextId)
          }}
        >
          {(data?.sessions.length ?? 0) === 0 ? (
            <option value="">{translate('settingsContextNoSessions')}</option>
          ) : (
            data!.sessions.map((item) => {
              const label = item.title ?? item.sessionId
              const route = item.provider !== undefined
                ? ` · ${item.provider}${item.model ? `/${item.model}` : ''}`
                : ''
              return (
                <option key={item.sessionId} value={item.sessionId}>
                  {`${label}${route} (${formatTokens(item.estimatedContextTokens)})`}
                </option>
              )
            })
          )}
        </select>
        <button
          type="button"
          className="dsh-progress-open"
          data-dsh-part="settings-context-refresh"
          disabled={status === 'loading'}
          onClick={() => { void refresh(selectedId || undefined) }}
        >
          {translate('settingsContextRefresh')}
        </button>
      </div>

      {status === 'loading' && (
        <p className="dsh-progress-seed-status" role="status" data-dsh-part="settings-context-loading">
          {translate('settingsContextLoading')}
        </p>
      )}

      {status === 'error' && (
        <div className="dsh-progress-seed-status dsh-progress-seed-status-danger" role="alert" data-dsh-part="settings-context-error">
          <span>{loadError ?? translate('settingsContextLoadError')}</span>
          <button
            type="button"
            className="dsh-progress-open"
            onClick={() => { void refresh(selectedId || undefined) }}
          >
            {translate('settingsReasoningSeedRetry')}
          </button>
        </div>
      )}

      {status === 'ready' && selected === undefined && (
        <p className="dsh-progress-seed-status" role="status" data-dsh-part="settings-context-empty">
          {translate('settingsContextNoSessions')}
        </p>
      )}

      {status === 'ready' && selected !== undefined && summary !== undefined && (
        <div className="dsh-progress-context-body" data-dsh-part="settings-context-body">
          <section className="dsh-progress-context-panel">
            <div className="dsh-progress-context-metrics">
              <div className="dsh-progress-context-metric">
                <span className="dsh-progress-context-metric-label">{translate('settingsContextEstimatedLabel')}</span>
                <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-total">
                  {summary.compactionCeiling !== undefined && summary.contextWindow !== undefined
                    ? `${formatTokens(summary.estimatedContextTokens)} / ${formatTokens(summary.compactionCeiling)} (${summary.compactionPercent ?? 0}%) · ${translate('settingsContextWindowShort')} ${formatTokens(summary.contextWindow)}`
                    : summary.contextWindow !== undefined
                      ? `${formatTokens(summary.estimatedContextTokens)} / ${formatTokens(summary.contextWindow)} (${summary.contextPercent ?? 0}%)`
                      : formatTokens(summary.estimatedContextTokens)}
                </strong>
              </div>
              <div className="dsh-progress-context-metric">
                <span className="dsh-progress-context-metric-label">{translate('settingsContextCacheLabel')}</span>
                <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-cache">
                  {summary.cacheHitRatio !== undefined
                    ? `${Math.round(summary.cacheHitRatio * 100)}%${summary.driftCause !== undefined && summary.driftCause !== 'stable' && summary.driftCause !== 'first-request' ? ` · ${summary.driftCause}` : ''}`
                    : translate('settingsContextCacheUnknown')}
                </strong>
              </div>
              <div className="dsh-progress-context-metric">
                <span className="dsh-progress-context-metric-label">{translate('settingsContextTierLabel')}</span>
                <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-tier">
                  {translate(tierLabelKey(summary.capabilityTier))}
                </strong>
              </div>
              <div className="dsh-progress-context-metric">
                <span className="dsh-progress-context-metric-label">{translate('settingsContextWatermarkLabel')}</span>
                <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-watermark">
                  {translate(watermarkLabelKey(summary.watermarkStatus))}
                </strong>
              </div>
              {requestTrace?.requestId !== undefined && (
                <div className="dsh-progress-context-metric">
                  <span className="dsh-progress-context-metric-label">{translate('settingsContextRequestIdLabel')}</span>
                  <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-request-id">
                    {requestTrace.requestId}
                  </strong>
                </div>
              )}
              {requestTrace?.traceId !== undefined && (
                <div className="dsh-progress-context-metric">
                  <span className="dsh-progress-context-metric-label">{translate('settingsContextTraceIdLabel')}</span>
                  <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-trace-id">
                    {requestTrace.traceId}
                  </strong>
                </div>
              )}
            </div>

            <div className="dsh-progress-context-bar" role="img" aria-label={translate('settingsContextBreakdownTitle')}>
              {selected.buckets.map((bucket) => (
                bucket.share > 0 ? (
                  <span
                    key={bucket.kind}
                    className="dsh-progress-context-bar-seg"
                    style={{ width: `${Math.max(2, Math.round(bucket.share * 100))}%`, background: BUCKET_COLORS[bucket.kind] }}
                    title={`${translate(BUCKET_LABEL_KEYS[bucket.kind])}: ${formatTokens(bucket.estimatedTokens)}`}
                  />
                ) : null
              ))}
            </div>

            <div className="dsh-progress-context-legend">
              {selected.buckets.map((bucket) => (
                <div key={bucket.kind} className="dsh-progress-context-legend-item" data-bucket={bucket.kind}>
                  <span className="dsh-progress-context-dot" style={{ background: BUCKET_COLORS[bucket.kind] }} aria-hidden="true" />
                  <span>{translate(BUCKET_LABEL_KEYS[bucket.kind])}</span>
                  <span className="dsh-progress-context-legend-val">
                    {`${formatTokens(bucket.estimatedTokens)} (${Math.round(bucket.share * 100)}%)`}
                  </span>
                </div>
              ))}
            </div>
          </section>

          {summaryDiagnostics !== undefined && (
            <section
              className="dsh-progress-context-panel"
              aria-labelledby="dsh-progress-context-summary-title"
              data-dsh-part="settings-context-summary-details"
            >
              <div className="dsh-progress-context-section-title" id="dsh-progress-context-summary-title">
                {translate('settingsContextSummaryDetailsTitle')}
              </div>
              <div className="dsh-progress-context-metrics">
                {summaryDiagnostics.omittedSeqs !== undefined && (
                  <div className="dsh-progress-context-metric">
                    <span className="dsh-progress-context-metric-label">{translate('settingsContextOmittedSeqsLabel')}</span>
                    <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-omitted-seqs">
                      {translate('settingsContextOmittedSeqsValue')
                        .replace('{ranges}', formatSeqRanges(
                          summaryDiagnostics.omittedSeqs,
                          (summaryDiagnostics.omittedCount ?? summaryDiagnostics.omittedSeqs.length) > summaryDiagnostics.omittedSeqs.length,
                        ))
                        .replace('{n}', String(summaryDiagnostics.omittedCount ?? summaryDiagnostics.omittedSeqs.length))}
                    </strong>
                  </div>
                )}
                {summaryDiagnostics.toolResultLimits !== undefined && (
                  <div className="dsh-progress-context-metric">
                    <span className="dsh-progress-context-metric-label">{translate('settingsContextToolResultLimitsLabel')}</span>
                    <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-tool-result-limits">
                      {translate('settingsContextToolResultLimitsValue')
                        .replace('{threshold}', String(summaryDiagnostics.toolResultLimits.thresholdChars))
                        .replace('{head}', String(summaryDiagnostics.toolResultLimits.headChars))
                        .replace('{tail}', String(summaryDiagnostics.toolResultLimits.tailChars))}
                    </strong>
                  </div>
                )}
              </div>
              <p className="dsh-progress-card-note">{translate('settingsContextSummaryDetailsNote')}</p>
            </section>
          )}

          {compactionStats !== undefined && (
            <section
              className="dsh-progress-context-panel"
              aria-labelledby="dsh-progress-context-compaction-title"
              data-dsh-part="settings-context-compaction-stats"
            >
              <div className="dsh-progress-context-section-title" id="dsh-progress-context-compaction-title">
                {translate('settingsContextCompactionStatsTitle')}
              </div>
              <div className="dsh-progress-context-metrics">
                <div className="dsh-progress-context-metric">
                  <span className="dsh-progress-context-metric-label">{translate('settingsContextCompactionCountLabel')}</span>
                  <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-compaction-count">
                    {`${compactionStats.count} · ${translate('settingsContextCompactionRollingValue').replace('{n}', String(compactionStats.rollingCount))}`}
                  </strong>
                </div>
                <div className="dsh-progress-context-metric">
                  <span className="dsh-progress-context-metric-label">{translate('settingsContextCompactionLastLabel')}</span>
                  <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-compaction-last">
                    {`${formatTokens(compactionStats.lastInputTokens)} → ${formatTokens(compactionStats.lastSummaryTokens)}`}
                  </strong>
                </div>
                {compactionSaving !== undefined && (
                  <div className="dsh-progress-context-metric">
                    <span className="dsh-progress-context-metric-label">{translate('settingsContextCompactionSavedLabel')}</span>
                    <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-compaction-saved">
                      {`${compactionSaving}%`}
                    </strong>
                  </div>
                )}
                <div className="dsh-progress-context-metric">
                  <span className="dsh-progress-context-metric-label">{translate('settingsContextCompactionRetainedLabel')}</span>
                  <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-compaction-retained">
                    {compactionStats.lastRetainedTokens > 0
                      ? formatTokens(compactionStats.lastRetainedTokens)
                      : translate('settingsContextCompactionRegular')}
                  </strong>
                </div>
                {compactionStats.lastIntervalMs !== undefined && compactionStats.lastIntervalMs > 0 && (
                  <div className="dsh-progress-context-metric">
                    <span className="dsh-progress-context-metric-label">{translate('settingsContextCompactionIntervalLabel')}</span>
                    <strong className="dsh-progress-context-metric-value" data-dsh-part="settings-context-compaction-interval">
                      {formatInterval(compactionStats.lastIntervalMs)}
                    </strong>
                  </div>
                )}
              </div>
              <p className="dsh-progress-card-note">{translate('settingsContextCompactionStatsNote')}</p>
            </section>
          )}

          <section className="dsh-progress-context-panel">
            <div className="dsh-progress-context-section-title">{translate('settingsContextTopToolsTitle')}</div>
            {selected.topTools.length === 0 ? (
              <p className="dsh-progress-card-note">{translate('settingsContextTopToolsEmpty')}</p>
            ) : (
              <ol className="dsh-progress-context-tools" data-dsh-part="settings-context-top-tools">
                {selected.topTools.map((entry, idx) => (
                  <li key={`${entry.toolName}-${entry.seq ?? idx}`} className="dsh-progress-context-tool-row">
                    <span className="dsh-progress-context-tool-main">
                      <span className="dsh-progress-context-tool-name">{entry.toolName}</span>
                      {entry.target !== undefined && (
                        <span className="dsh-progress-context-tool-target">{entry.target}</span>
                      )}
                    </span>
                    <span className="dsh-progress-context-tool-tokens">{`${formatTokens(entry.estimatedTokens)} tok`}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="dsh-progress-context-panel">
            <div className="dsh-progress-context-section-title">{translate('settingsContextHandoffTitle')}</div>
            <p className="dsh-progress-card-note">{translate('settingsContextHandoffNote')}</p>
            <textarea
              className="dsh-progress-textarea"
              data-dsh-part="settings-context-handoff-input"
              aria-label={translate('settingsContextHandoffTitle')}
              placeholder={translate('settingsContextHandoffPlaceholder')}
              maxLength={COMPACT_HANDOFF_NOTES_MAX_CHARS}
              rows={3}
              value={handoffDraft}
              disabled={savingCompact || compactPhase === 'compacting'}
              onChange={(event) => { setHandoffDraft(event.target.value) }}
            />
            <div className="dsh-progress-context-actions">
              <span className="dsh-progress-card-note" data-dsh-part="settings-context-compact-phase">
                {compactPhase === 'armed'
                  ? translate('settingsContextCompactStatusArmed')
                  : compactPhase === 'compacting'
                    ? translate('settingsContextCompactStatusRunning')
                    : translate('settingsContextCompactStatusOff')}
              </span>
              <div className="dsh-progress-context-action-buttons">
                {compactPhase === 'armed' && (
                  <button
                    type="button"
                    className="dsh-progress-open"
                    data-dsh-part="settings-context-compact-cancel"
                    disabled={savingCompact}
                    onClick={() => { void toggleCompactArm(false) }}
                  >
                    {translate('settingsContextCompactCancel')}
                  </button>
                )}
                <button
                  type="button"
                  className="dsh-progress-open"
                  data-dsh-part="settings-context-compact-arm"
                  disabled={savingCompact || compactPhase === 'compacting'}
                  onClick={() => { void toggleCompactArm(true) }}
                >
                  {compactPhase === 'armed'
                    ? translate('settingsContextCompactUpdate')
                    : translate('settingsContextCompactArm')}
                </button>
              </div>
            </div>
            {compactMessage !== undefined && (
              <p
                className={compactMessage.kind === 'error'
                  ? 'dsh-progress-card-note dsh-progress-note-danger'
                  : 'dsh-progress-card-note'}
                role="status"
                data-dsh-part="settings-context-compact-message"
              >
                {compactMessage.text}
              </p>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
