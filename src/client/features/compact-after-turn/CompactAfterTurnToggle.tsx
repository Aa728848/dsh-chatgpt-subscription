/** Both model-menu rows share one poll: the host clears one-shot requests and inherited choices can change. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  COMPACT_AFTER_TURN_PATH,
  type CompactAfterTurnErrorCode,
  type CompactAfterTurnStateDto,
} from '../../../shared/compact-after-turn.ts'
import type { CompactAfterTurnLocaleKey } from './locales.ts'

/** How often the open menu re-reads the state. */
export const COMPACT_AFTER_TURN_POLL_MS = 1_500

type Translate = (key: CompactAfterTurnLocaleKey, params?: Record<string, string>) => string

export interface CompactAfterTurnToggleProps {
  sessionId: string
  locked: boolean
  reportFailure: (message: string) => void
  t: Translate
  /** Test seam; production uses {@link compactAfterTurnApi}. */
  api?: CompactAfterTurnApi
}

type ToggleUpdate = boolean | { compactOnModelRequest: boolean }

export interface CompactAfterTurnApi {
  read(sessionId: string, signal?: AbortSignal): Promise<CompactAfterTurnStateDto>
  write(sessionId: string, update: ToggleUpdate): Promise<CompactAfterTurnStateDto>
}

class CompactAfterTurnRequestError extends Error {
  constructor(readonly code: CompactAfterTurnErrorCode | 'unknown', message: string) {
    super(message)
  }
}

async function call(url: string, init?: RequestInit): Promise<CompactAfterTurnStateDto> {
  const response = await fetch(url, { ...init, credentials: 'same-origin' })
  let envelope: { ok?: boolean; value?: CompactAfterTurnStateDto; error?: { code?: CompactAfterTurnErrorCode; message?: string } } | null = null
  try {
    envelope = await response.json()
  } catch {
    // A Host without this route answers with a non-JSON 404.
  }
  if (!response.ok || envelope?.ok !== true || envelope.value === undefined) {
    throw new CompactAfterTurnRequestError(envelope?.error?.code ?? 'unknown', envelope?.error?.message ?? `HTTP ${response.status}`)
  }
  return envelope.value
}

export const compactAfterTurnApi: CompactAfterTurnApi = {
  read: (sessionId, signal) => call(`${COMPACT_AFTER_TURN_PATH}?session=${encodeURIComponent(sessionId)}`, { signal }),
  write: (sessionId, update) => call(COMPACT_AFTER_TURN_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, ...(typeof update === 'boolean' ? { armed: update } : update) }),
  }),
}

export function CompactAfterTurnToggle(props: CompactAfterTurnToggleProps): React.JSX.Element {
  return <SessionToggle key={props.sessionId} {...props} />
}

function SessionToggle({ sessionId, locked, reportFailure, t, api = compactAfterTurnApi }: CompactAfterTurnToggleProps): React.JSX.Element | null {
  const [state, setState] = useState<CompactAfterTurnStateDto | 'hidden' | null>(null)
  const [pending, setPending] = useState(false)
  const mounted = useRef(true)
  const activeRead = useRef<AbortController | null>(null)
  const apiRef = useRef(api)
  apiRef.current = api

  const refresh = useCallback(async () => {
    if (activeRead.current !== null) return
    const request = new AbortController()
    activeRead.current = request
    try {
      const next = await apiRef.current.read(sessionId, request.signal)
      if (!request.signal.aborted) setState(next)
    } catch {
      // Hide an unsupported route, but keep the last confirmed state if a later poll fails.
      if (!request.signal.aborted) setState((current) => current ?? 'hidden')
    } finally {
      if (activeRead.current === request) activeRead.current = null
    }
  }, [sessionId])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, COMPACT_AFTER_TURN_POLL_MS)
    return () => {
      mounted.current = false
      activeRead.current?.abort()
      activeRead.current = null
      window.clearInterval(timer)
    }
  }, [refresh])

  if (state === 'hidden' || (state !== null && state.sessionId !== sessionId)) return null

  const phase = state?.phase ?? 'loading'
  const compacting = phase === 'compacting'
  const checked = phase === 'armed' || compacting
  const disabled = state === null || locked || pending || compacting || (!state.available && !checked)
  const save = (update: ToggleUpdate): void => {
    setPending(true)
    apiRef.current.write(sessionId, update).then((next) => {
      if (!mounted.current) return
      // A poll started before the write completed must not restore the old choice.
      activeRead.current?.abort()
      activeRead.current = null
      setState(next)
    }, (error: unknown) => {
      const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
      if (typeof update !== 'boolean') reportFailure(t('modelRequestError'))
      else reportFailure(code === 'busy'
        ? t('errorBusy')
        : code === 'unavailable'
          ? t('unavailable')
          : t('errorFailed', { message: error instanceof Error ? error.message : String(error) }))
      if (mounted.current) void refresh()
    }).finally(() => {
      if (mounted.current) setPending(false)
    })
  }

  const notes = [t('hint')]
  if (state?.available === false) notes.push(t('unavailable'))
  if (state?.last) {
    notes.push(state.last.kind === 'compacted'
      ? t('lastCompacted')
      : state.last.kind === 'nothing'
        ? t('lastNothing')
        : t('lastFailed', { detail: state.last.detail ?? '' }))
  }
  const explanation = notes.join('\n')
  const stateText = compacting ? t('stateCompacting') : phase === 'armed' ? t('stateArmed') : ''

  const turnRow = <div className="dshcat-row" data-phase={phase}>
    <span className="dshcat-label">
      <span className="dshcat-name">{t('label')}</span>
      <InfoTip label={t('infoLabel')} text={explanation} />
    </span>
    {stateText !== '' && <span className="dshcat-state" aria-live="polite">{stateText}</span>}
    <button
      type="button"
      role="switch"
      className="dshcat-switch"
      aria-checked={checked}
      aria-label={t('label')}
      aria-description={explanation}
      aria-busy={state === null || compacting || undefined}
      disabled={disabled}
      onClick={() => save(!checked)}
    />
  </div>

  const choice = state?.modelRequests
  if (!choice) return turnRow
  const source = choice.source === 'session' ? t('modelRequestSession')
    : choice.source === 'ancestor' ? t('modelRequestAncestor') : t('modelRequestGlobal')
  const hint = `${source}\n${t('modelRequestHint')}`
  return <>
    {turnRow}
    <div className="dshcat-row">
      <span className="dshcat-label">
        <span className="dshcat-name">{t('modelRequestLabel')}</span>
        <InfoTip label={t('modelRequestInfoLabel')} text={hint} />
      </span>
      <button
        type="button"
        role="switch"
        className="dshcat-switch"
        aria-checked={choice.enabled}
        aria-label={t('modelRequestLabel')}
        aria-description={hint}
        disabled={locked || pending}
        onClick={() => save({ compactOnModelRequest: !choice.enabled })}
      />
    </div>
  </>
}

export const INFO_TIP_DELAY_MS = 300

/** The ⓘ explanation bubble follows the host Tooltip: hover delay or keyboard focus, positioned under document.body so menu clipping cannot cut it. */
function InfoTip({ label, text }: { label: string; text: string }): React.JSX.Element {
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const anchor = useRef<HTMLButtonElement | null>(null)
  const bubbleId = useId()
  const show = (): void => {
    const rect = anchor.current?.getBoundingClientRect()
    if (rect !== undefined) setPosition({ left: rect.left + rect.width / 2, top: rect.top - 8 })
  }
  const hide = (): void => {
    window.clearTimeout(timer.current)
    setPosition(null)
  }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return <>
    <button
      ref={anchor}
      type="button"
      className="dshcat-info"
      aria-label={label}
      aria-describedby={position === null ? undefined : bubbleId}
      // The row's switch owns the row's press; the icon only explains.
      onClick={(event) => { event.stopPropagation() }}
      onPointerEnter={() => {
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(show, INFO_TIP_DELAY_MS)
      }}
      onPointerLeave={hide}
      onFocus={show}
      onBlur={hide}
    >
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6.2" />
        <path d="M8 7.2v3.6" />
        <circle cx="8" cy="5.1" r="0.3" fill="currentColor" />
      </svg>
    </button>
    {position !== null && createPortal(
      <div id={bubbleId} role="tooltip" className="dshcat-tip" style={{ left: position.left, top: position.top }}>{text}</div>,
      document.body,
    )}
  </>
}
