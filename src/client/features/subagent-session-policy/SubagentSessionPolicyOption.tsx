import { useCallback, useEffect, useRef, useState } from 'react'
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

/** Allowed routes folded by provider, in first-seen order, for the picker rules. */
function groupRoutes(routes: readonly { provider: string; model: string }[]) {
  const groups: { provider: string; routes: { provider: string; model: string }[] }[] = []
  for (const route of routes) {
    const group = groups.find(item => item.provider === route.provider)
    if (group === undefined) groups.push({ provider: route.provider, routes: [route] })
    else group.routes.push(route)
  }
  return groups
}

export interface SubagentSessionPolicyOptionProps {
  sessionId: string
  locked: boolean
  reportFailure: (message: string) => void
  t: Translate
  api?: SubagentSessionPolicyApi
}

/**
 * Session-scoped subagent routing, seated beside the composer's advisor seats.
 *
 * It lives in `conversation.input.right` rather than the model menu: that menu is
 * a list of one-line rows, and an editor with a model list inside it either grows
 * the whole menu or hides behind a detail pane no selector skin implements. Here
 * the row is one compact seat and the editor opens in its own card, exactly like
 * the advisor seats next to it.
 */
export function SubagentSessionPolicyOption({ sessionId, locked, reportFailure, t, api = subagentSessionPolicyApi }: SubagentSessionPolicyOptionProps) {
  const [policy, setPolicy] = useState<SubagentSessionPolicyDto | null>(null)
  const [pending, setPending] = useState(false)
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<React.CSSProperties | undefined>(undefined)
  const anchor = useRef<HTMLButtonElement | null>(null)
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

  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const target = event.target as Node | null
      const panel = document.getElementById('dshsmp-popover')
      if (target === null || anchor.current?.contains(target) === true || panel?.contains(target) === true) return
      setOpen(false)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  if (policy === null) return null
  const disabled = locked || pending
  const openCard = (target: HTMLElement): void => {
    const rect = target.getBoundingClientRect()
    const width = Math.min(320, window.innerWidth - 16)
    setStyle({
      position: 'fixed',
      width,
      left: Math.min(Math.max(8, rect.right - width), Math.max(8, window.innerWidth - width - 8)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
      maxHeight: Math.max(200, rect.top - 24),
    })
    setOpen(value => !value)
  }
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
  const toggleRoute = (provider: string, model: string, checked: boolean): void => {
    const allowedModels = checked
      ? [...policy.allowedModels, { provider, model }]
      : policy.allowedModels.filter(route => route.provider !== provider || route.model !== model)
    const defaultModel = checked || policy.defaultModel?.provider !== provider || policy.defaultModel.model !== model
      ? policy.defaultModel : undefined
    update({ ...policy, allowedModels, defaultModel })
  }
  const routes = policy.availableModels ?? policy.allowedModels
  const inherited = policy.defaultModel === undefined
  const full = inherited ? t('inherit') : `${policy.defaultModel!.provider}/${policy.defaultModel!.model}`
  const short = inherited ? t('inherit') : policy.defaultModel!.model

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
      onClick={(event) => { openCard(event.currentTarget) }}
    >
      <span className="dshsmp-trigger-label">{t('subagentSeatLabel')}</span>
      <span className="dshsmp-trigger-value">{short}</span>
    </button>
    {open && createPortal(<div id="dshsmp-popover" role="dialog" aria-label={t('subagentLabel')} style={style} className="dshsmp-popover">
      <div className="dshsmp-popover-head"><span className="dshsmp-popover-title">{t('subagentLabel')}</span></div>
      <div className="dshsmp-body">
        {/* The picker mirrors the native model menu: one rule per provider, then
            its models as rows with a check on the current one. */}
        <div className="dshsmp-field"><span>{t('defaultModel')}</span>
          <div className="dshsmp-picker" role="group" aria-label={t('defaultModel')}>
            <button type="button" role="menuitemradio" aria-checked={inherited} className="dshsmp-choice" disabled={disabled} onClick={() => { update({ ...policy, defaultModel: undefined }) }}>
              <span className="dshsmp-choice-name">{t('inherit')}</span>
              {inherited && <span className="dshsmp-check" aria-hidden="true">✓</span>}
            </button>
            {groupRoutes(policy.allowedModels).map(group => <div className="dshsmp-group" key={group.provider}>
              <div className="dshsmp-group-name">{group.provider}</div>
              {group.routes.map(route => {
                const selected = policy.defaultModel?.provider === route.provider && policy.defaultModel.model === route.model
                return <button key={`${route.provider}\0${route.model}`} type="button" role="menuitemradio" aria-checked={selected} className="dshsmp-choice" disabled={disabled} onClick={() => { update({ ...policy, defaultModel: { provider: route.provider, model: route.model } }) }}>
                  <span className="dshsmp-choice-name">{route.model}</span>
                  {selected && <span className="dshsmp-check" aria-hidden="true">✓</span>}
                </button>
              })}
            </div>)}
          </div>
        </div>
        <div className="dshsmp-field"><span>{t('allowedModels')}</span>
          <div className="dshsmp-routes">
            {routes.map(route => <label className="dshsmp-route" key={`${route.provider}\0${route.model}`}>
              <input type="checkbox" checked={policy.allowedModels.some(allowed => allowed.provider === route.provider && allowed.model === route.model)} disabled={disabled} aria-label={`${route.provider}/${route.model}`} onChange={event => { toggleRoute(route.provider, route.model, event.target.checked) }} />
              <span title={`${route.provider}/${route.model}`}>{route.provider}/{route.model}</span>
            </label>)}
          </div>
        </div>
        <div className="dshsmp-row"><span>{t('enabled')}</span><button type="button" role="switch" className="dshcat-switch" aria-checked={policy.enabled} aria-label={t('enabled')} disabled={disabled} onClick={() => { update({ ...policy, enabled: !policy.enabled }) }} /></div>
        <div className="dshsmp-row"><span>{t('allowParentFork')}</span><button type="button" role="switch" className="dshcat-switch" aria-checked={policy.allowParentFork} aria-label={t('allowParentFork')} disabled={disabled} onClick={() => { update({ ...policy, allowParentFork: !policy.allowParentFork }) }} /></div>
        <p className="dshsmp-hint">{t('globalHint')}</p>
      </div>
    </div>, document.body)}
  </>
}
