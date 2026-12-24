import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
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
import type { ProgressSettingsForm } from '../progress-updates/settings-binding.ts'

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
  settings?: ProgressSettingsForm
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
}

function useAdvisorUiEnabled(settings?: ProgressSettingsForm): boolean {
  return useSyncExternalStore(
    callback => settings?.subscribe(callback) ?? (() => {}),
    () => settings?.getSnapshot().value?.advisorUiEnabled !== false,
  )
}

interface PanelMotion {
  open: boolean
  openPanel: (anchor: HTMLElement, widthOverride?: number, maxHeightCap?: number) => void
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
  const openPanel = (target: HTMLElement, widthOverride?: number, maxHeightCap?: number): void => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = undefined
    const rect = target.getBoundingClientRect()
    const width = Math.min(widthOverride ?? 272, window.innerWidth - 16)
    setStyle({
      position: 'fixed',
      width,
      // Right-align to the seat: left-aligning would push the panel past its trigger.
      left: Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
      // Native model cards cap their height and scroll the list inside; only a short viewport shrinks them further.
      maxHeight: Math.min(maxHeightCap ?? Number.MAX_SAFE_INTEGER, Math.max(160, rect.top - 24)),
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
  locked?: boolean
  reportFailure?: (message: string) => void
  t: Translate
  api?: AdvisorApi
}

/** The skin stamps body[data-dsh-claude-style] only while it owns the page; html[data-dsh-skin] marks a skin-center handoff to another skin. */
function hasClaudeStyleOwner(): boolean {
  if (typeof document === 'undefined') return false
  return document.body.hasAttribute('data-dsh-claude-style') && !document.documentElement.hasAttribute('data-dsh-skin')
}

/** Live tracks the skin's page ownership so both card chrome and list switch together when skins swap. */
function useClaudeStyleActive(): boolean {
  const [active, setActive] = useState(hasClaudeStyleOwner)
  useEffect(() => {
    const update = (): void => setActive(hasClaudeStyleOwner())
    update()
    if (typeof MutationObserver === 'undefined') return
    const bodyObserver = new MutationObserver(update)
    bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['data-dsh-claude-style'] })
    const htmlObserver = new MutationObserver(update)
    htmlObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-dsh-skin'] })
    return () => { bodyObserver.disconnect(); htmlObserver.disconnect() }
  }, [])
  return active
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
  const { sessionId, locked = false, reportFailure = () => {}, t } = props
  const api = props.api ?? advisorApi
  const uiEnabled = useAdvisorUiEnabled(props.settings)
  const { anchor, open, style, openPanel, close, cancelClose, scheduleClose } = usePanelMotion()
  const { state, pending, update } = useAdvisorState(sessionId, api, reportFailure, t)
  const compact = useCompactComposerSeat(anchor, state !== null && state.sessionId === sessionId)
  const skin = useClaudeStyleActive()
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
  if (!uiEnabled || state === null || state.sessionId !== sessionId) return null
  const selected = state.selection
  const selectedModel = selected === null ? undefined : directory.groups.find((group) => group.id === selected.provider)?.models.find((item: CatalogModel) => item.id === selected.model)
  const selectedSameModel = isSameAdvisorModel(directory.current, selected)
  const active = state.enabled && !selectedSameModel
  const embeddedSkin = compact && active && selected !== null && (selectedModel?.reasoning?.efforts.length ?? 0) > 0 && canMountSkinEffortCard()
  // Keep the advisor identity outside the model name so a compact seat can hide only the name.
  const modelLabel = selected === null ? t('enableFirst') : selected.model
  // Native model-menu width (240-280px family) and PopupSelectView's 320px design cap.
  const openModelPanel = (target: HTMLElement): void => openPanel(target, skin ? 336 : 272, skin ? 520 : 320)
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
      onPointerEnter={(event) => openModelPanel(event.currentTarget)}
      onMouseEnter={(event) => openModelPanel(event.currentTarget)}
      onFocus={(event) => openModelPanel(event.currentTarget)}
      onClick={(event) => openModelPanel(event.currentTarget)}
      onPointerLeave={scheduleClose}
    >
      <span className="dshadv-trigger-caption">{t('label')}</span>
      {active && <span className="dshadv-trigger-label">{modelLabel}</span>}
    </button>
    {open && createPortal(<div id="dshadv-model-popover" className={skin ? embeddedSkin ? 'dshadv-popover dsh-claude-popover-card dsh-claude-model-popover-sub dsh-claude-effort-popover' : 'dshadv-popover dsh-claude-popover-card dsh-claude-model-popover-sub' : embeddedSkin ? 'dshadv-popover dshadv-model-popover dsh-claude-effort-popover' : 'dshadv-popover dshadv-model-popover'} data-open={skin || embeddedSkin ? 'true' : undefined} data-menu-material={skin ? undefined : 'translucent'} role="dialog" aria-label={t('model')} style={style}
      onPointerEnter={cancelClose} onMouseEnter={cancelClose} onPointerLeave={scheduleClose} onMouseLeave={scheduleClose}>
      {!skin && <div className="dshadv-popover-material" aria-hidden="true" />}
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
function restingTint(efforts: readonly ReasoningEffort[], id: string | undefined): number | null {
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
  const { sessionId, locked = false, reportFailure = () => {}, t } = props
  const api = props.api ?? advisorApi
  const uiEnabled = useAdvisorUiEnabled(props.settings)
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
  if (!uiEnabled || state === null || state.sessionId !== sessionId || !state.enabled || state.selection === null || isSameAdvisorModel(snapshot.current, state.selection)) return null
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

/** Native provider order puts the account and official lines first; sort a copy so directory state stays untouched. */
function providerDisplayRank(id: string): number {
  return id === 'deepseek-account' ? 0 : id === 'deepseek-official' ? 1 : 2
}

/** Paints MenuGroup's opaque sticky fill only once a heading reaches the scrollport top. */
function updateStuckHeadings(list: HTMLElement): void {
  const top = list.getBoundingClientRect().top
  for (const group of list.querySelectorAll<HTMLElement>(':scope > .dshadv-menu-group')) {
    const heading = group.querySelector<HTMLElement>(':scope > .dshadv-menu-group-heading')
    if (heading === null) continue
    const rect = group.getBoundingClientRect()
    heading.toggleAttribute('data-stuck', rect.top < top - 1 && rect.bottom > top)
  }
}

const SKIN_GROUP_EXPANDED_KEY = 'dsh-claude-style:model-group-expanded:'

function readSkinGroupExpanded(id: string): boolean {
  try { return localStorage.getItem(SKIN_GROUP_EXPANDED_KEY + id) !== 'false' } catch { return true }
}

function writeSkinGroupExpanded(id: string, open: boolean): void {
  try { localStorage.setItem(SKIN_GROUP_EXPANDED_KEY + id, String(open)) } catch { /* fold persistence is best effort */ }
}

/** Same check artwork as the native Menu primitive. */
function AdvisorCheckIcon(): React.JSX.Element {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" strokeWidth={1} aria-hidden="true"><path vectorEffect="non-scaling-stroke" d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" stroke="currentColor" /></svg>
}

function AdvisorClearIcon(): React.JSX.Element {
  return <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={1.2} strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
}

/** Same group caret artwork the skin's own provider headings draw, rotated by the skin sheet. */
function AdvisorSkinCaretIcon(): React.JSX.Element {
  return <svg viewBox="0 0 8 8" width="8" height="8" focusable="false"><path d="M2 3l2 2 2-2" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" /></svg>
}

/** Same 1.6px stroke check the skin's option rows paint in the accent ink. */
function AdvisorSkinCheckIcon(): React.JSX.Element {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round"><path d="M3 8.5l3.2 3.2L13 5" /></svg>
}

/** Native MenuGroup shape: non-interactive sticky heading and flat rows. */
function NativeGroupSection({ name, children }: { name: string; children: React.ReactNode }) {
  const headingId = useId()
  return <section role="group" aria-labelledby={headingId} data-menu-group="" className="dshadv-menu-group">
    <span aria-hidden="true" data-menu-group-start="" className="dshadv-menu-group-start" />
    <div id={headingId} data-menu-group-heading="" className="dshadv-menu-group-heading">{name}</div>
    {children}
  </section>
}

/** Foldable skin group mounted only while the skin owns the page; shares the skin's fold preference. */
function SkinGroupSection({ id, name, children }: { id: string; name: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(() => readSkinGroupExpanded(id))
  const contentId = useId()
  return <section className="dsh-claude-model-group-section" role="group" aria-label={name}>
    <div className="dsh-claude-model-rule">
      <button type="button" className="dsh-claude-model-group-toggle" aria-expanded={open} aria-controls={contentId}
        onClick={() => { const next = !open; writeSkinGroupExpanded(id, next); setOpen(next) }}>
        <span className="dsh-claude-model-rule-name">{name}</span>
        <span className="dsh-claude-model-group-caret" aria-hidden="true"><AdvisorSkinCaretIcon /></span>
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
  const skin = useClaudeStyleActive()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState<number | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const listId = useId()
  const directory = useSyncExternalStore((cb) => props.directory.subscribe(cb), () => props.directory.getSnapshot())
  useEffect(() => { props.load() }, [props.load])
  const normalizedQuery = query.trim().toLowerCase()
  const visibleGroups = [...directory.groups]
    .sort((left, right) => providerDisplayRank(left.id) - providerDisplayRank(right.id))
    .map((group) => ({ ...group, models: group.models.filter((model: CatalogModel) => normalizedQuery === '' || `${group.name} ${model.name} ${model.id}`.toLowerCase().includes(normalizedQuery)) }))
    .filter((group) => group.models.length > 0)
  const flatModels = visibleGroups.flatMap((group) => group.models.map((model: CatalogModel) => ({ group, model })))
  const activeIndex = highlight !== null && highlight < flatModels.length ? highlight : null
  useEffect(() => {
    if (!skin && listRef.current !== null) updateStuckHeadings(listRef.current)
  }, [skin, visibleGroups.length, flatModels.length])
  useEffect(() => {
    if (activeIndex === null || listRef.current === null) return
    listRef.current.querySelector<HTMLElement>('[data-highlighted]')?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])
  if (state === null || state.sessionId !== sessionId) return null
  const selection = state.selection
  const selectedModel = selection === null ? undefined : directory.groups.find((group) => group.id === selection.provider)?.models.find((model: CatalogModel) => model.id === selection.model)
  const hasReasoning = (selectedModel?.reasoning?.efforts.length ?? 0) > 0
  const active = state.enabled && !isSameAdvisorModel(directory.current, selection)
  const pick = (group: ProviderGroup, model: CatalogModel): void => {
    if (locked || pending) return
    update({ selection: { provider: group.id, model: model.id, reasoningEffort: model.reasoning?.defaultEffort } })
  }
  const activeModel = activeIndex === null ? undefined : flatModels[activeIndex]
  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (flatModels.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next = activeIndex === null ? (step > 0 ? 0 : flatModels.length - 1) : (activeIndex + step + flatModels.length) % flatModels.length
      setHighlight(next)
    } else if (event.key === 'Enter' && activeModel !== undefined) {
      event.preventDefault()
      pick(activeModel.group, activeModel.model)
    }
  }
  const searchProps = {
    ref: searchRef,
    type: 'text',
    role: 'searchbox',
    autoComplete: 'off',
    spellCheck: false,
    value: query,
    'aria-label': t('search'),
    'aria-controls': listId,
    'aria-activedescendant': activeModel === undefined || activeIndex === null ? undefined : `${listId}-${activeIndex}`,
    onKeyDown: onSearchKeyDown,
  }
  let rowIndex = 0
  return <div className={skin ? 'dshadv-pane dshadv-pane-skin' : 'dshadv-pane'}>
    {props.compact === true && active && selection !== null && hasReasoning && <div className="dshadv-model-effort">
      <AdvisorReasoningControl selection={selection} directory={props.directory} pending={pending} locked={locked} update={update} t={t} />
    </div>}
    {skin
      ? <div className="dsh-claude-model-search">
        <div className="dsh-claude-model-search-field" data-dsh-claude-field-filled={query !== '' ? '' : undefined}>
          <input {...searchProps} className="dsh-claude-model-search-input" onChange={(event) => { setQuery(event.target.value); setHighlight(null) }} />
          <div className="dsh-claude-model-search-mirror" aria-hidden="true"><span className="dsh-claude-model-search-travel">{query}</span></div>
          <div className="dsh-claude-model-search-placeholder" aria-hidden="true">{t('search')}</div>
          <div className="dsh-claude-model-search-glow" aria-hidden="true" />
          <button type="button" className="dsh-claude-model-search-clear" aria-label={t('clearSearch')} tabIndex={query === '' ? -1 : 0} onClick={() => { setQuery(''); setHighlight(null); searchRef.current?.focus() }}><AdvisorClearIcon /></button>
        </div>
      </div>
      : <div className="dshadv-search-row">
        <input {...searchProps} className={query === '' ? 'dshadv-search' : 'dshadv-search dshadv-search-clear-input'} placeholder={t('search')} onChange={(event) => { setQuery(event.target.value); setHighlight(null) }} />
        {query !== '' && <button type="button" className="dshadv-search-clear" aria-label={t('clearSearch')} onClick={() => { setQuery(''); setHighlight(null); searchRef.current?.focus() }}><AdvisorClearIcon /></button>}
      </div>}
    {directory.status === 'loading' && <div className={skin ? 'dsh-claude-popover-status' : 'dshadv-status'} role="status">{t('loading')}</div>}
    {visibleGroups.length === 0 && directory.status !== 'loading' && <div className={skin ? 'dsh-claude-popover-status' : 'dshadv-status'} role="status">{t('empty')}</div>}
    {skin
      ? <div id={listId} className="dsh-claude-popover-body dshadv-skin-list" role="menu" aria-label={t('model')} hidden={visibleGroups.length === 0}>
        {visibleGroups.map((group: ProviderGroup) => <SkinGroupSection key={group.id} id={group.id} name={group.id === 'deepseek-account' ? t('accountProvider') : group.name}>
          {group.models.map((model: CatalogModel) => {
            const index = rowIndex++
            const checked = selection?.provider === group.id && selection?.model === model.id
            return <button key={model.id} id={`${listId}-${index}`} type="button" role="menuitemradio" aria-label={model.name} aria-checked={checked} tabIndex={-1} data-active={index === activeIndex ? 'true' : undefined} className="dsh-claude-popover-item dsh-claude-model-option" disabled={locked || pending} onClick={() => pick(group, model)}>
              <span className="dsh-claude-model-copy"><span className="dsh-claude-model-line"><span className="dsh-claude-model-name">{model.name}</span></span></span>
              <span className="dsh-claude-popover-check" hidden={!checked} aria-hidden="true">{checked ? <AdvisorSkinCheckIcon /> : null}</span>
            </button>
          })}
        </SkinGroupSection>)}
      </div>
      : <div ref={listRef} id={listId} className="dshadv-list" role="menu" aria-label={t('model')} hidden={visibleGroups.length === 0} onScroll={(event) => updateStuckHeadings(event.currentTarget)}>
        {visibleGroups.map((group: ProviderGroup) => <NativeGroupSection key={group.id} name={group.id === 'deepseek-account' ? t('accountProvider') : group.name}>
          {group.models.map((model: CatalogModel) => {
            const index = rowIndex++
            const checked = selection?.provider === group.id && selection?.model === model.id
            // Name-only rows with a trailing check match the main model picker's single-line options.
            return <button key={model.id} id={`${listId}-${index}`} type="button" role="menuitemradio" aria-label={model.name} aria-checked={checked} tabIndex={-1} data-highlighted={index === activeIndex ? '' : undefined} className="dshadv-choice" disabled={locked || pending} onMouseMove={() => { if (!locked && !pending && index !== activeIndex) setHighlight(index) }} onClick={() => pick(group, model)}>
              <span className="dshadv-model-copy"><span className="dshadv-model-name">{model.name}</span></span>
              <span className="dshadv-check" aria-hidden="true">{checked ? <AdvisorCheckIcon /> : null}</span>
            </button>
          })}
        </NativeGroupSection>)}
      </div>}
  </div>
}
