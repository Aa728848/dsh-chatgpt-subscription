import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'

interface AdvisorDirectoryStore {
  subscribe(callback: () => void): () => void
  getSnapshot(): ModelDirectoryState
}
import { ADVISOR_STATE_PATH, isSameAdvisorModel, type AdvisorRoute, type AdvisorStateDto } from '../../../shared/advisor-contracts.ts'
import { canMountSkinEffortCard, mountSkinEffortCard, setSkinEffortDisabled, type AdvisorEffortDrive, type AdvisorEffortSource } from './skin-effort-card.ts'
import type { AdvisorLocaleKey } from './locales.ts'
import { ADVISOR_COMPACT_MAX_WIDTH } from './styles.ts'

type ProviderGroup = ModelDirectoryState['groups'][number]
type CatalogModel = ProviderGroup['models'][number]
type ReasoningEffort = NonNullable<CatalogModel['reasoning']>['efforts'][number]
type Translate = (key: AdvisorLocaleKey, params?: Record<string, string>) => string

type AdvisorPatch = { enabled?: boolean; selection?: AdvisorRoute | null; default?: boolean }
type AdvisorUpdate = (patch: AdvisorPatch) => void

function AdvisorReasoningSlider({ selection, directory, pending, locked, update, t }: {
  selection: AdvisorRoute
  directory: AdvisorDirectoryStore
  pending: boolean
  locked: boolean
  update: AdvisorUpdate
  t: Translate
}): React.JSX.Element | null {
  const snapshot = useSyncExternalStore((cb) => directory.subscribe(cb), () => directory.getSnapshot())
  const model = snapshot.groups.find((group) => group.id === selection.provider)?.models.find((item: CatalogModel) => item.id === selection.model)
  const efforts = model?.reasoning?.efforts ?? []
  const trackRef = useRef<HTMLDivElement | null>(null)
  const fillRef = useRef<HTMLDivElement | null>(null)
  const knobRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // The drag writes straight to the DOM: routing every pointermove through React state stutters the travel.
  // Only the settled level goes back through state.
  const dragging = useRef(false)
  const disabled = locked || pending
  const current = Math.max(0, efforts.findIndex((effort: ReasoningEffort) => effort.id === (selection.reasoningEffort ?? model?.reasoning?.defaultEffort ?? efforts[0]!.id)))
  if (efforts.length === 0) return null
  const last = Math.max(1, efforts.length - 1)
  const resting = current / last
  const name = efforts[Math.max(0, Math.min(efforts.length - 1, current))]!.name
  const select = (index: number): void => {
    const next = efforts[Math.max(0, Math.min(efforts.length - 1, index))]!
    if (next.id !== selection.reasoningEffort) update({ selection: { ...selection, reasoningEffort: next.id } })
  }
  /** Paint one ratio onto the knob, fill and apex tint without React. */
  const paint = (ratio: number): void => {
    const clamped = Math.max(0, Math.min(1, ratio))
    const track = trackRef.current
    if (track === null) return
    const width = track.clientWidth
    const travel = width - 16
    if (knobRef.current !== null) knobRef.current.style.transform = `translateX(${clamped * travel}px)`
    if (fillRef.current !== null) fillRef.current.style.width = `${clamped * travel + 8}px`
    if (rootRef.current !== null) {
      const tinted = efforts.length > 1 ? Math.round(clamped * 100) : 100
      rootRef.current.style.setProperty('--dshadv-effort-tint', String(tinted))
      // The apex attribute sits on the node the stylesheet reads, not on a later React render.
      if (clamped >= 0.999) rootRef.current.setAttribute('data-apex', '')
      else rootRef.current.removeAttribute('data-apex')
    }
  }
  const ratioAt = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    const width = (rect?.width ?? 0) - 16
    if (rect === undefined || width <= 0) return resting
    return Math.max(0, Math.min(1, (clientX - rect.left - 8) / width))
  }
  useEffect(() => { if (!dragging.current) paint(resting) })
  return <div ref={rootRef} className="dshadv-effort dshadv-effort-tinted dsh-claude-effort" data-dragging={dragging.current ? '' : undefined}>
    <div className="dshadv-effort-head dsh-claude-effort-head"><span className="dshadv-effort-label dsh-claude-effort-label">{t('reasoning')}</span><span className="dshadv-effort-value dsh-claude-effort-value">{name}</span></div>
    <div
      ref={trackRef}
      className="dshadv-effort-track dsh-claude-effort-track"
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      aria-label={t('reasoning')}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={current}
      aria-valuetext={name}
      onPointerDown={(event) => {
        if (disabled) return
        event.currentTarget.setPointerCapture(event.pointerId)
        dragging.current = true
        rootRef.current?.setAttribute('data-dragging', '')
        paint(ratioAt(event.clientX))
      }}
      onPointerMove={(event) => { if (!disabled && dragging.current) paint(ratioAt(event.clientX)) }}
      onPointerUp={(event) => {
        if (disabled || !dragging.current) return
        dragging.current = false
        rootRef.current?.removeAttribute('data-dragging')
        select(Math.round(ratioAt(event.clientX) * last))
      }}
      onPointerCancel={() => { dragging.current = false; rootRef.current?.removeAttribute('data-dragging'); paint(resting) }}
      onKeyDown={(event) => {
        if (disabled) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') { event.preventDefault(); select(current - 1) }
        else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') { event.preventDefault(); select(current + 1) }
        else if (event.key === 'Home') { event.preventDefault(); select(0) }
        else if (event.key === 'End') { event.preventDefault(); select(last) }
      }}
    >
      <div ref={fillRef} className="dshadv-effort-fill dsh-claude-effort-fill" />
      <div className="dshadv-effort-ticks dsh-claude-effort-ticks">{efforts.map((effort: ReasoningEffort, index: number) => <span key={effort.id} className="dshadv-effort-tick dsh-claude-effort-tick" style={{ left: `${(index / last) * 100}%` }} />)}</div>
      <div ref={knobRef} className="dshadv-effort-knob dsh-claude-effort-knob" />
    </div>
    <div className="dshadv-effort-ends dsh-claude-effort-ends"><span className="dsh-claude-effort-end">{t('faster')}</span><span className="dsh-claude-effort-end">{t('stronger')}</span></div>
  </div>
}
export interface AdvisorApi {
  read(sessionId: string): Promise<AdvisorStateDto>
  write(sessionId: string, patch: AdvisorPatch): Promise<AdvisorStateDto>
}
async function call(url: string, init?: RequestInit): Promise<AdvisorStateDto> {
  const response = await fetch(url, { ...init, credentials: 'same-origin' })
  const envelope = await response.json().catch(() => null) as { ok?: boolean; value?: AdvisorStateDto } | null
  if (!response.ok || envelope?.ok !== true || envelope.value === undefined) throw new Error(`HTTP ${response.status}`)
  return envelope.value
}
export const advisorApi: AdvisorApi = {
  read: (sessionId) => call(`${ADVISOR_STATE_PATH}?session=${encodeURIComponent(sessionId)}`),
  write: (sessionId, patch) => call(ADVISOR_STATE_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, ...patch }),
  }),
}

export interface AdvisorInjected {
  sessionId: string
  directory: AdvisorDirectoryStore
  load: () => void
}
export interface AdvisorOptionProps extends AdvisorInjected {
  locked: boolean
  openPane: (pane: { key: string; title: string }) => void
  reportFailure: (message: string) => void
  t: Translate
  api?: AdvisorApi
}

function useAdvisorState(sessionId: string, api: AdvisorApi, reportFailure: (message: string) => void, t: Translate) {
  const [state, setState] = useState<AdvisorStateDto | null>(null)
  const [pending, setPending] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    setState(null)
    void api.read(sessionId).then((value) => { if (mounted.current) setState(value) }).catch(() => undefined)
    return () => { mounted.current = false }
  }, [api, sessionId])
  useEffect(() => {
    const changed = (event: Event) => {
      const next = (event as CustomEvent<AdvisorStateDto>).detail
      if (next?.sessionId === sessionId) setState(next)
    }
    window.addEventListener('dsh-advisor-changed', changed)
    return () => window.removeEventListener('dsh-advisor-changed', changed)
  }, [sessionId])
  const update = useCallback((patch: AdvisorPatch) => {
    setPending(true)
    void api.write(sessionId, patch).then((value) => {
      if (mounted.current) setState(value)
      window.dispatchEvent(new CustomEvent('dsh-advisor-changed', { detail: value }))
    }, (error: unknown) => {
      if (mounted.current) reportFailure(t('failed', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { if (mounted.current) setPending(false) })
  }, [api, reportFailure, sessionId, t])
  return { state, pending, update }
}interface PanelMotion {
  open: boolean
  openPanel: (anchor: HTMLElement, widthOverride?: number) => void
  close: () => void
  cancelClose: () => void
  scheduleClose: () => void
  style?: React.CSSProperties
}

/** Hover opens, a short grace period closes, Escape closes. */
function usePanelMotion(): PanelMotion & { anchor: React.MutableRefObject<HTMLButtonElement | null> } {
  const anchor = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<React.CSSProperties | undefined>(undefined)
  const closeTimer = useRef<number | undefined>(undefined)
  const openPanel = (target: HTMLElement, widthOverride?: number): void => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = undefined
    const rect = target.getBoundingClientRect()
    const width = Math.min(widthOverride ?? 320, window.innerWidth - 16)
    setStyle({
      position: 'fixed',
      width,
      // Right-align to the seat: left-aligning would push the panel past its trigger.
      left: Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
      // Use all the room between seat and viewport top; inner scroll only when the viewport itself is short.
      maxHeight: Math.max(160, rect.top - 24),
    })
    setOpen(true)
  }
  const close = (): void => { window.clearTimeout(closeTimer.current); setOpen(false) }
  const scheduleClose = (): void => { window.clearTimeout(closeTimer.current); closeTimer.current = window.setTimeout(() => setOpen(false), 320) }
  const cancelClose = (): void => { window.clearTimeout(closeTimer.current); closeTimer.current = undefined }
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])
  return { anchor, open, style, openPanel, close, cancelClose, scheduleClose }
}

export interface AdvisorTriggerProps extends AdvisorInjected {
  locked: boolean
  reportFailure: (message: string) => void
  t: Translate
  api?: AdvisorApi
}

/** Tracks the composer row itself: open sidebars can narrow it even on a wide viewport. */
function useCompactComposerSeat(anchor: React.RefObject<HTMLButtonElement | null>, active: boolean): boolean {
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    if (!active) { setCompact(false); return }
    const seat = anchor.current
    if (seat === null) return
    let container: HTMLElement | null = seat.parentElement
    while (container !== null && window.getComputedStyle(container).containerType !== 'inline-size') container = container.parentElement
    const read = (): void => {
      const width = container === null ? window.innerWidth : container.clientWidth
      setCompact(width <= ADVISOR_COMPACT_MAX_WIDTH)
    }
    read()
    if (container === null || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read)
      return () => { window.removeEventListener('resize', read) }
    }
    const observer = new ResizeObserver(read)
    observer.observe(container)
    return () => { observer.disconnect() }
  }, [anchor, active])
  return compact
}

/** Model seat: enable switch plus the advisor model list. Only the compact seat embeds reasoning here. */
export function AdvisorModelTrigger(props: AdvisorTriggerProps): React.JSX.Element | null {
  const { sessionId, locked, reportFailure, t } = props
  const api = props.api ?? advisorApi
  const { anchor, open, style, openPanel, close, cancelClose, scheduleClose } = usePanelMotion()
  const { state, pending, update } = useAdvisorState(sessionId, api, reportFailure, t)
  const compact = useCompactComposerSeat(anchor, state !== null && state.sessionId === sessionId)
  const directory = useSyncExternalStore((cb) => props.directory.subscribe(cb), () => props.directory.getSnapshot())
  useEffect(() => { props.load() }, [props.load])
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const target = event.target as Node | null
      const panel = document.getElementById('dshadv-model-popover')
      const inside = target === null || anchor.current?.contains(target) || (panel !== null && panel.contains(target))
      if (!inside) close()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])
  if (state === null || state.sessionId !== sessionId) return null
  const selected = state.selection
  const selectedModel = selected === null ? undefined : directory.groups.find((group) => group.id === selected.provider)?.models.find((item: CatalogModel) => item.id === selected.model)
  const selectedSameModel = isSameAdvisorModel(directory.current, selected)
  const active = state.enabled && !selectedSameModel
  const embeddedSkin = compact && active && selected !== null && (selectedModel?.reasoning?.efforts.length ?? 0) > 0 && canMountSkinEffortCard()
  // Keep the advisor identity outside the model name so a compact seat can hide only the name.
  const modelLabel = selected === null ? t('enableFirst') : selected.model
  return <>
    <button
      ref={anchor}
      type="button"
      className="dshadv-trigger dshadv-group-start"
      data-enabled={active}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-description={t('privacy')}
      aria-label={`${t('label')} · ${t('model')}`}
      disabled={locked}
      onPointerEnter={(event) => openPanel(event.currentTarget)}
      onMouseEnter={(event) => openPanel(event.currentTarget)}
      onFocus={(event) => openPanel(event.currentTarget)}
      onClick={(event) => openPanel(event.currentTarget)}
      onPointerLeave={scheduleClose}
    >
      <span className="dshadv-trigger-caption">{t('label')}</span>
      {active && <span className="dshadv-trigger-label">{modelLabel}</span>}
    </button>
    {open && createPortal(<div id="dshadv-model-popover" className={embeddedSkin ? 'dshadv-popover dsh-claude-popover-card dsh-claude-effort-popover' : 'dshadv-popover'} data-open={embeddedSkin ? 'true' : undefined} role="dialog" aria-label={t('model')} style={style}
      onPointerEnter={cancelClose} onMouseEnter={cancelClose} onPointerLeave={scheduleClose} onMouseLeave={scheduleClose}>
      <div className="dshadv-popover-head">
        <span className="dshadv-popover-title">{t('label')}</span>
        <button type="button" role="switch" className="dshadv-switch" aria-checked={active} aria-label={t('label')} disabled={pending || selectedSameModel} onClick={() => update({ enabled: !state.enabled })} />
      </div>
      {selectedSameModel && <p className="dshadv-off-hint">{t('sameModelHint')}</p>}
      {(state.enabled || selectedSameModel) && <AdvisorModelPane sessionId={sessionId} directory={props.directory} load={props.load} locked={locked || pending} reportFailure={reportFailure} t={t} api={api} compact={compact} />}
      {!state.enabled && !selectedSameModel && <p className="dshadv-off-hint">{t('enableHint')}</p>}
    </div>, document.body)}
  </>
}

/** Resting rung's place on the skin accent ramp (0-100), or null for switch-off levels that carry no strength. */
function restingTint(efforts: ReasoningEffort[], id: string | undefined): number | null {
  if (id === undefined || id === 'none' || id === 'off') return null
  const at = efforts.findIndex((effort: ReasoningEffort) => effort.id === id)
  if (at < 0 || efforts.length < 2) return null
  return Math.round((at / (efforts.length - 1)) * 100)
}

/** Shared effort surface: the skin's card when available, otherwise the built-in slider. */
function AdvisorReasoningControl({ selection, directory, pending, locked, update, t }: {
  selection: AdvisorRoute
  directory: AdvisorDirectoryStore
  pending: boolean
  locked: boolean
  update: AdvisorUpdate
  t: Translate
}): React.JSX.Element | null {
  const snapshot = useSyncExternalStore((cb) => directory.subscribe(cb), () => directory.getSnapshot())
  const [skinFailed, setSkinFailed] = useState(false)
  const skin = !skinFailed && canMountSkinEffortCard()
  const cardRef = useRef<HTMLDivElement | null>(null)
  const driveRef = useRef<AdvisorEffortDrive | null>(null)
  const sourceRef = useRef<AdvisorEffortSource | null>(null)
  const pickRef = useRef<(levelId: string | undefined) => void>(() => undefined)
  const tintRef = useRef<number | null>(null)
  /** The caller's own gate: the skin's slider takes no disabled state of its own. */
  const lockedRef = useRef(locked)
  const pendingRef = useRef(pending)
  lockedRef.current = locked
  pendingRef.current = pending
  const model = snapshot.groups.find((group) => group.id === selection.provider)?.models.find((item: CatalogModel) => item.id === selection.model)
  const efforts = model?.reasoning?.efforts ?? []
  const currentId = selection.reasoningEffort ?? model?.reasoning?.defaultEffort ?? efforts[0]?.id
  const currentEffort = efforts.find((effort: ReasoningEffort) => effort.id === currentId) ?? efforts[0]
  const tint = currentEffort === undefined ? null : restingTint(efforts, currentId)
  sourceRef.current = currentEffort === undefined ? null : {
    reasoning: { defaultEffort: model?.reasoning?.defaultEffort, efforts: efforts.map((effort: ReasoningEffort) => ({ id: effort.id, name: effort.name })) },
    effective: currentId,
    label: currentEffort.name,
  }
  pickRef.current = (levelId) => {
    if (lockedRef.current || pendingRef.current) return
    if (levelId === selection.reasoningEffort) return
    update({ selection: { ...selection, reasoningEffort: levelId } })
  }
  tintRef.current = tint
  // Mount once per open surface: remounting restarts the skin card's entrance and top-rung field.
  useEffect(() => {
    if (!skin) return
    const card = cardRef.current
    if (card === null) return
    const stop = mountSkinEffortCard({
      card,
      read: () => sourceRef.current,
      onPick: (levelId) => { pickRef.current(levelId) },
      disabled: locked || pending,
      tint: () => tintRef.current,
      onReady: (drive) => { driveRef.current = drive; drive.update(); drive.wake() },
    })
    if (stop === null) { setSkinFailed(true); return }
    return () => { driveRef.current = null; stop() }
  }, [skin])
  useEffect(() => {
    if (!skin) return
    driveRef.current?.update()
    driveRef.current?.wake()
    const card = cardRef.current
    if (card !== null) setSkinEffortDisabled(card, locked || pending)
  }, [skin, snapshot, selection, locked, pending])
  if (currentEffort === undefined) return null
  return skin
    ? <div ref={cardRef} className="dshadv-skin-effort" />
    : <AdvisorReasoningSlider selection={selection} directory={directory} pending={pending} locked={locked} update={update} t={t} />
}

/** Reasoning seat: the same effort ladder as the main model, for the advisor model. */
export function AdvisorEffortTrigger(props: AdvisorTriggerProps): React.JSX.Element | null {
  const { sessionId, locked, reportFailure, t } = props
  const api = props.api ?? advisorApi
  const { anchor, open, style, openPanel, close, cancelClose, scheduleClose } = usePanelMotion()
  const { state, pending, update } = useAdvisorState(sessionId, api, reportFailure, t)
  const compact = useCompactComposerSeat(anchor, state !== null && state.sessionId === sessionId)
  const skin = canMountSkinEffortCard()
  useEffect(() => { props.load() }, [props.load])
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const target = event.target as Node | null
      const panel = document.getElementById('dshadv-effort-popover')
      const inside = target === null || anchor.current?.contains(target) || (panel !== null && panel.contains(target))
      if (!inside) close()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])
  // The compact menu owns the only effort surface; discard a separate popover when the row shrinks.
  useEffect(() => { if (compact) close() }, [compact])
  const snapshot = useSyncExternalStore((cb) => props.directory.subscribe(cb), () => props.directory.getSnapshot())
  if (state === null || state.sessionId !== sessionId || !state.enabled || state.selection === null || isSameAdvisorModel(snapshot.current, state.selection)) return null
  const selected = state.selection
  const model = snapshot.groups.find((group) => group.id === selected.provider)?.models.find((item: CatalogModel) => item.id === selected.model)
  const efforts = model?.reasoning?.efforts ?? []
  if (efforts.length === 0) return null
  const currentId = selected.reasoningEffort ?? model?.reasoning?.defaultEffort ?? efforts[0]!.id
  const currentEffort = efforts.find((effort: ReasoningEffort) => effort.id === currentId) ?? efforts[0]!
  const tint = restingTint(efforts, currentId)
  const width = skin ? 264 : 232
  return <>
    <button
      ref={anchor}
      type="button"
      className="dshadv-effort-trigger"
      data-tint={tint === null ? undefined : ''}
      style={tint === null ? undefined : ({ '--dshadv-effort-tint': String(tint) } as React.CSSProperties)}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`${t('reasoning')} ${currentEffort.name}`}
      disabled={locked}
      onPointerEnter={(event) => openPanel(event.currentTarget, width)}
      onMouseEnter={(event) => openPanel(event.currentTarget, width)}
      onFocus={(event) => openPanel(event.currentTarget, width)}
      onClick={(event) => openPanel(event.currentTarget, width)}
      onPointerLeave={scheduleClose}
    >{currentEffort.name}</button>
    {open && createPortal(<div id="dshadv-effort-popover" role="dialog" aria-label={t('reasoning')} style={style} data-open={skin ? 'true' : undefined}
      className={skin ? 'dshadv-popover dshadv-effort-popover dsh-claude-popover-card dsh-claude-effort-popover' : 'dshadv-popover dshadv-effort-popover'}
      onPointerEnter={cancelClose} onMouseEnter={cancelClose} onPointerLeave={scheduleClose} onMouseLeave={scheduleClose}>
      <AdvisorReasoningControl selection={selected} directory={props.directory} pending={pending} locked={locked} update={update} t={t} />
    </div>, document.body)}
  </>
}

const GROUP_EXPANDED_KEY = 'dsh-claude-style:model-group-expanded:'

function readGroupExpanded(id: string): boolean {
  try { return localStorage.getItem(GROUP_EXPANDED_KEY + id) !== 'false' } catch { return true }
}

function writeGroupExpanded(id: string, open: boolean): void {
  try { localStorage.setItem(GROUP_EXPANDED_KEY + id, String(open)) } catch { /* a fold is not worth failing over */ }
}

/** One provider group, foldable with the skin's own class names for the caret, rule and spacing. */
function CatalogGroupSection({ id, name, children }: { id: string; name: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(() => readGroupExpanded(id))
  const [contentId] = useState(() => `dshadv-group-${id}`)
  return <section className="dsh-claude-model-group-section">
    <div className="dsh-claude-model-rule">
      <button type="button" className="dsh-claude-model-group-toggle" aria-expanded={open} aria-controls={contentId}
        onClick={() => { const next = !open; writeGroupExpanded(id, next); setOpen(next) }}>
        <span className="dsh-claude-model-rule-name">{name}</span>
        <span className="dsh-claude-model-group-caret" aria-hidden="true" />
      </button>
    </div>
    <div className="dsh-claude-model-group-models" id={contentId} hidden={!open}>{children}</div>
  </section>
}

export interface AdvisorPaneProps extends AdvisorInjected {
  locked: boolean
  reportFailure: (message: string) => void
  t: Translate
  api?: AdvisorApi
  /** Only the narrow single-button seat folds reasoning into this pane. */
  compact?: boolean
}

export function AdvisorModelPane(props: AdvisorPaneProps): React.JSX.Element | null {
  const { sessionId, locked, reportFailure, t } = props
  const api = props.api ?? advisorApi
  const { state, pending, update } = useAdvisorState(sessionId, api, reportFailure, t)
  const [query, setQuery] = useState('')
  const directory = useSyncExternalStore((cb) => props.directory.subscribe(cb), () => props.directory.getSnapshot())
  useEffect(() => { props.load() }, [props.load])
  if (state === null || state.sessionId !== sessionId) return null
  const selection = state.selection
  const normalizedQuery = query.trim().toLowerCase()
  const visibleGroups = directory.groups.map((group) => ({ ...group, models: group.models.filter((model: CatalogModel) => normalizedQuery === '' || `${group.name} ${model.name} ${model.id}`.toLowerCase().includes(normalizedQuery)) })).filter((group) => group.models.length > 0)
  const selectedModel = selection === null ? undefined : directory.groups.find((group) => group.id === selection.provider)?.models.find((model: CatalogModel) => model.id === selection.model)
  const hasReasoning = (selectedModel?.reasoning?.efforts.length ?? 0) > 0
  const active = state.enabled && !isSameAdvisorModel(directory.current, selection)
  return <div className="dshadv-pane">
    {props.compact === true && active && selection !== null && hasReasoning && <div className="dshadv-model-effort">
      <AdvisorReasoningControl selection={selection} directory={props.directory} pending={pending} locked={locked} update={update} t={t} />
    </div>}
    <div className="dsh-claude-model-search dshadv-search-wrap">
      <div className="dsh-claude-model-search-field">
        <input className="dsh-claude-model-search-input dshadv-search" type="search" value={query} placeholder={t('search')} aria-label={t('search')} onChange={(event) => setQuery(event.target.value)} />
      </div>
    </div>
    {directory.status === 'loading' && <p>{t('loading')}</p>}
    {visibleGroups.length === 0 && directory.status !== 'loading' && <p>{t('empty')}</p>}
    <div className="dshadv-list dsh-claude-model-sub-body">
      {visibleGroups.map((group: ProviderGroup) => <CatalogGroupSection key={group.id} id={group.id} name={group.name}>
        {group.models.map((model: CatalogModel) => {
          const checked = selection?.provider === group.id && selection?.model === model.id
          // Name-only rows: a subtitle under every entry made the advisor list slower to scan.
          return <button key={model.id} type="button" role="menuitemradio" aria-label={model.name} aria-checked={checked} className="dshadv-choice dsh-claude-popover-item dsh-claude-model-option" disabled={locked || pending} onClick={() => update({ selection: { provider: group.id, model: model.id, reasoningEffort: model.reasoning?.defaultEffort } })}>
            <span className="dshadv-model-copy dsh-claude-model-copy">
              <span className="dsh-claude-model-line"><span className="dsh-claude-model-name">{model.name}</span></span>
            </span>
            {checked && <span className="dsh-claude-popover-check" aria-label={t('enabled')}>✓</span>}
          </button>
        })}
      </CatalogGroupSection>)}
    </div>

  </div>
}
