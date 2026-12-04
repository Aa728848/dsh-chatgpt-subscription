import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { SUBAGENT_SESSION_POLICY_PATH, type SubagentSessionPolicyDto } from '../../../shared/subagent-session-policy.ts'
import type { SubagentSessionPolicyLocaleKey } from './locales.ts'

type Translate = (key: SubagentSessionPolicyLocaleKey, params?: Record<string, string>) => string

export interface SubagentSessionPolicyApi {
  read(sessionId: string): Promise<SubagentSessionPolicyDto | null>
  write(sessionId: string, policy: SubagentSessionPolicyDto): Promise<SubagentSessionPolicyDto>
}

async function call(url: string, init?: RequestInit): Promise<SubagentSessionPolicyDto | null> {
  const response = await fetch(url, { ...init, credentials: 'same-origin' })
  const envelope = await response.json().catch(() => null) as { ok?: boolean; value?: SubagentSessionPolicyDto | null; error?: { message?: string } } | null
  if (!response.ok || envelope?.ok !== true) throw new Error(envelope?.error?.message ?? `HTTP ${response.status}`)
  return envelope.value ?? null
}

export const subagentSessionPolicyApi: SubagentSessionPolicyApi = {
  read: sessionId => call(`${SUBAGENT_SESSION_POLICY_PATH}?session=${encodeURIComponent(sessionId)}`),
  write: (sessionId, policy) => call(SUBAGENT_SESSION_POLICY_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, policy }),
  }).then(value => { if (value === null) throw new Error('Empty policy response'); return value }),
}

/** The model catalog seat the composer hands every model menu: groups of display names. */
interface CatalogModel { readonly id: string; readonly name: string; readonly description?: string }
interface CatalogGroup { readonly id: string; readonly name: string; readonly models: readonly CatalogModel[] }
interface CatalogStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): { readonly status?: string; readonly groups: readonly CatalogGroup[] }
}

/** One frozen snapshot for hosts without a catalog: a fresh object per read
 *  would change identity on every render and re-render forever. */
const EMPTY_CATALOG_SNAPSHOT: { readonly groups: readonly CatalogGroup[] } = { groups: [] }

/** The skin's own fold key, so both pickers remember the same choice. */
const GROUP_EXPANDED_KEY = 'dsh-claude-style:model-group-expanded:'

/** One provider group that folds like the skin's picker, drawn with its classes. */
function FoldableGroup({ id, name, children }: { id: string; name: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(GROUP_EXPANDED_KEY + id) !== 'false' } catch { return true }
  })
  const [contentId] = useState(() => `dshsmp-group-${id}`)
  return <section className="dsh-claude-model-group-section">
    <div className="dsh-claude-model-rule">
      <button type="button" className="dsh-claude-model-group-toggle" aria-expanded={open} aria-controls={contentId}
        onClick={() => {
          const next = !open
          try { localStorage.setItem(GROUP_EXPANDED_KEY + id, String(next)) } catch { /* a fold is not worth failing over */ }
          setOpen(next)
        }}>
        <span className="dsh-claude-model-rule-name">{name}</span>
        <span className="dsh-claude-model-group-caret" aria-hidden="true" />
      </button>
    </div>
    <div className="dsh-claude-model-group-models" id={contentId} hidden={!open}>{children}</div>
  </section>
}

export interface SubagentSessionPolicyOptionProps {
  sessionId: string
  locked: boolean
  reportFailure: (message: string) => void
  t: Translate
  api?: SubagentSessionPolicyApi
  /** Same catalog the advisor seat reads, so both group headings read alike. */
  directory?: CatalogStore
  load?: () => void
}

/**
 * Hover/focus/click opens the card, leaving closes it after a short pause.
 * Identical to the advisor seat's motion so the two seats answer the pointer
 * the same way instead of each inventing its own timing.
 */
function useSeatMotion() {
  const anchor = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<React.CSSProperties | undefined>(undefined)
  const closeTimer = useRef<number | undefined>(undefined)
  const openPanel = (target: HTMLElement): void => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = undefined
    const rect = target.getBoundingClientRect()
    const width = Math.min(320, window.innerWidth - 16)
    setStyle({
      position: 'fixed',
      width,
      left: Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
      maxHeight: Math.max(200, rect.top - 24),
    })
    setOpen(true)
  }
  const close = (): void => { window.clearTimeout(closeTimer.current); setOpen(false) }
  const scheduleClose = (): void => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => { setOpen(false) }, 320)
  }
  const cancelClose = (): void => { window.clearTimeout(closeTimer.current); closeTimer.current = undefined }
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])
  return { anchor, open, style, openPanel, close, cancelClose, scheduleClose }
}

/**
 * Session-scoped subagent routing, seated beside the advisor seats and drawn
 * with the model menu's own vocabulary: the same trigger geometry, the same
 * grouped catalog rows, the same hover and check states.
 */
export function SubagentSessionPolicyOption({ sessionId, locked, reportFailure, t, api = subagentSessionPolicyApi, directory, load }: SubagentSessionPolicyOptionProps) {
  const [policy, setPolicy] = useState<SubagentSessionPolicyDto | null>(null)
  const [pending, setPending] = useState(false)
  const [query, setQuery] = useState('')
  const { anchor, open, style, openPanel, close, cancelClose, scheduleClose } = useSeatMotion()
  const mounted = useRef(true)
  const apiRef = useRef<SubagentSessionPolicyApi>(api)
  apiRef.current = api

  const refresh = useCallback(async () => {
    try {
      const next = await apiRef.current.read(sessionId)
      if (mounted.current) setPolicy(next)
    } catch { /* an unreachable Host keeps the seat hidden instead of showing a broken control */ }
  }, [sessionId])

  useEffect(() => {
    mounted.current = true
    setPolicy(null)
    void refresh()
    return () => { mounted.current = false }
  }, [refresh])

  useEffect(() => { if (load !== undefined) load() }, [load])
  // Same live catalog the advisor pane reads: the seat repaints as it loads.
  const emptyCatalog = useRef<CatalogStore>({ subscribe: () => () => undefined, getSnapshot: () => EMPTY_CATALOG_SNAPSHOT }).current
  const catalog = useSyncExternalStore(
    useCallback((notify: () => void) => (directory ?? emptyCatalog).subscribe(notify), [directory, emptyCatalog]),
    useCallback(() => (directory ?? emptyCatalog).getSnapshot(), [directory, emptyCatalog]),
  )

  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const target = event.target as Node | null
      const panel = document.getElementById('dshsmp-popover')
      if (target === null || anchor.current?.contains(target) === true || panel?.contains(target) === true) return
      close()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open, close])

  if (policy === null) return null
  const disabled = locked || pending
  const update = (next: SubagentSessionPolicyDto): void => {
    if (disabled) return
    setPolicy(next)
    setPending(true)
    void apiRef.current.write(sessionId, next).then(saved => {
      if (mounted.current) setPolicy(saved)
    }, (error: unknown) => {
      reportFailure(t('subagentErrorFailed', { message: error instanceof Error ? error.message : String(error) }))
      void refresh()
    }).finally(() => { if (mounted.current) setPending(false) })
  }
  const inherited = policy.defaultModel === undefined
  const full = inherited ? t('inherit') : `${policy.defaultModel!.provider}/${policy.defaultModel!.model}`
  const short = inherited ? t('inherit') : policy.defaultModel!.model
  const normalizedQuery = query.trim().toLowerCase()
  // Only routes this session already authorizes can become its default: offering
  // the wider catalog would let the picker write a default the Host rejects.
  const authorized = (provider: string, model: string) => policy.allowedModels.some(route => route.provider === provider && route.model === model)

  // Same headings and row order the advisor pane shows: the catalog's own group
  // names when the seat was given the catalog, the provider ids otherwise.
  const groups = catalogGroups(catalog, policy, authorized)
    .map(group => ({
      ...group,
      models: group.models.filter(model => normalizedQuery === ''
        || `${group.name} ${model.name} ${model.id}`.toLowerCase().includes(normalizedQuery)),
    }))
    .filter(group => group.models.length > 0)

  return <>
    <button
      ref={anchor}
      type="button"
      className="dshsmp-trigger dshsmp-group-start"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`${t('subagentLabel')} ${full}`}
      title={full}
      disabled={locked}
      onPointerEnter={(event) => { openPanel(event.currentTarget) }}
      onMouseEnter={(event) => { openPanel(event.currentTarget) }}
      onFocus={(event) => { openPanel(event.currentTarget) }}
      onClick={(event) => { openPanel(event.currentTarget) }}
      onPointerLeave={scheduleClose}
    >
      <span className="dshsmp-trigger-label">{t('subagentSeatLabel')}</span>
      <span className="dshsmp-trigger-value">{short}</span>
    </button>
    {open && createPortal(<div id="dshsmp-popover" className="dshadv-popover" role="dialog" aria-label={t('subagentLabel')} style={style}
      onPointerEnter={cancelClose} onMouseEnter={cancelClose} onPointerLeave={scheduleClose} onMouseLeave={scheduleClose}>
      <div className="dshadv-popover-head"><span className="dshadv-popover-title">{t('subagentLabel')}</span></div>
      <div className="dshadv-pane">
        <div className="dsh-claude-model-search dshadv-search-wrap">
          <div className="dsh-claude-model-search-field">
            <input className="dsh-claude-model-search-input dshadv-search" type="search" value={query} placeholder={t('subagentSearch')} aria-label={t('subagentSearch')} onChange={(event) => { setQuery(event.target.value) }} />
          </div>
        </div>
        <div className="dshadv-list dsh-claude-model-sub-body">
          <button type="button" role="menuitemradio" aria-checked={inherited} className="dshadv-choice dsh-claude-popover-item dsh-claude-model-option" disabled={disabled} onClick={() => { update({ ...policy, defaultModel: undefined }) }}>
            <span className="dsh-claude-model-name dshadv-choice-label">{t('inherit')}</span>
            {inherited && <span className="dsh-claude-popover-check" aria-label={t('enabled')}>✓</span>}
          </button>
          {groups.map(group => <FoldableGroup key={group.id} id={group.id} name={group.name}>
            {group.models.map(model => {
              const selected = policy.defaultModel?.provider === group.id && policy.defaultModel.model === model.id
              const described = typeof model.description === 'string' && model.description.trim() !== ''
              return <button key={model.id} type="button" role="menuitemradio" aria-checked={selected} aria-label={model.name} className={`dshadv-choice dsh-claude-popover-item dsh-claude-model-option${described ? ' dsh-claude-model-described' : ''}`} disabled={disabled} onClick={() => { update({ ...policy, defaultModel: { provider: group.id, model: model.id } }) }}>
                <span className="dshadv-model-copy dsh-claude-model-copy">
                  <span className="dsh-claude-model-line"><span className="dsh-claude-model-name">{model.name}</span></span>
                  {described && <span className="dsh-claude-model-desc">{model.description}</span>}
                </span>
                {selected && <span className="dsh-claude-popover-check" aria-label={t('enabled')}>✓</span>}
              </button>
            })}
          </FoldableGroup>)}
        </div>
      </div>
      <div className="dshsmp-foot">
        <div className="dshsmp-row"><span>{t('enabled')}</span><button type="button" role="switch" className="dshadv-switch" aria-checked={policy.enabled} aria-label={t('enabled')} disabled={disabled} onClick={() => { update({ ...policy, enabled: !policy.enabled }) }} /></div>
        <div className="dshsmp-row"><span>{t('allowParentFork')}</span><button type="button" role="switch" className="dshadv-switch" aria-checked={policy.allowParentFork} aria-label={t('allowParentFork')} disabled={disabled} onClick={() => { update({ ...policy, allowParentFork: !policy.allowParentFork }) }} /></div>
        <p className="dshsmp-hint">{t('globalHint')}</p>
      </div>
    </div>, document.body)}
  </>
}

/** Authorized routes rendered as catalog groups: names when known, ids otherwise. */
function catalogGroups(
  snapshot: { readonly groups: readonly CatalogGroup[] },
  policy: SubagentSessionPolicyDto,
  authorized: (provider: string, model: string) => boolean,
): { id: string; name: string; models: { id: string; name: string; description?: string }[] }[] {
  if (snapshot.groups.length > 0) {
    return snapshot.groups.map(group => ({
      id: group.id,
      name: group.name,
      models: group.models.filter(model => authorized(group.id, model.id)).map(model => ({ id: model.id, name: model.name, description: model.description })),
    }))
  }
  // A Host with no session catalog still lists the authorized ids, ungrouped.
  const groups: { id: string; name: string; models: { id: string; name: string; description?: string }[] }[] = []
  for (const route of policy.allowedModels) {
    const group = groups.find(item => item.id === route.provider)
    if (group === undefined) groups.push({ id: route.provider, name: route.provider, models: [{ id: route.model, name: route.model }] })
    else group.models.push({ id: route.model, name: route.model })
  }
  return groups
}
