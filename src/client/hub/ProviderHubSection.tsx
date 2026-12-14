import { useCallback, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from '../providers/codex-chatgpt/locales.ts'
import { isLocalCompactionProvider } from '../../shared/compaction-route.ts'
import { LineCompactionRoute } from '../features/CompactionRouteCard.tsx'
import { HubOverview, type HubToolbarMeta } from './HubOverview.tsx'
import { hubCardName, hubProviderDescriptor, HUB_PROVIDERS } from './providers.tsx'
import { UpdateCheck } from './UpdateCheck.tsx'
import type { HubProviderId } from './brand-icons.tsx'

type Props = PropsRuntime<'settings.section'> & PropsLocale<typeof NS> & {
  onModelChange?: () => void
}

type HubView = { view: 'overview' } | { view: 'detail'; id: HubProviderId }

const STORAGE_KEY = 'dsh-chatgpt-subscription:hub-view'

/** The last detail page survives a settings remount, so a provider toggle never throws the user back to the overview. Session storage, not local: a new browser session starts at the overview. */
function readStoredView(): HubView {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw === null) return { view: 'overview' }
    const parsed = JSON.parse(raw) as { view?: string; id?: string }
    if (parsed.view !== 'detail' || typeof parsed.id !== 'string') return { view: 'overview' }
    // A provider the registry no longer knows (renamed or removed) falls back to the overview rather than an empty panel.
    return hubProviderDescriptor(parsed.id) === undefined ? { view: 'overview' } : { view: 'detail', id: parsed.id as HubProviderId }
  } catch {
    return { view: 'overview' }
  }
}

function storeView(view: HubView): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(view))
  } catch {
    // Storage can be unavailable (private mode); navigation still works.
  }
}

const BACK_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 4l-4 4 4 4"/></svg>'

/** One settings page for every provider: the overview opens first, and picking a card replaces it with that line's detail page. Only the active view is mounted, so each provider refetches its status on entry. */
export function ProviderHubSection({ t, onModelChange, ...runtime }: Props): React.JSX.Element {
  const [view, setView] = useState<HubView>(readStoredView)
  const [query, setQuery] = useState('')
  const [selecting, setSelecting] = useState(false)
  const [toolbarMeta, setToolbarMeta] = useState<HubToolbarMeta>({ hasMainList: false, canSelect: false })

  const handleToolbarMetaChange = useCallback((next: HubToolbarMeta): void => {
    setToolbarMeta((current) => (
      current.hasMainList === next.hasMainList && current.canSelect === next.canSelect ? current : next
    ))
  }, [])

  const open = useCallback((id: HubProviderId): void => {
    const next: HubView = { view: 'detail', id }
    storeView(next)
    setSelecting(false)
    setView(next)
  }, [])

  const back = useCallback((): void => {
    const next: HubView = { view: 'overview' }
    storeView(next)
    setView(next)
  }, [])

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape' && query) {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
    }
  }

  if (view.view === 'overview') {
    return <section className="dsh-codex-page" aria-labelledby="dsh-hub-title">
      <header className="dsh-hub-head">
        <h2 id="dsh-hub-title" className="dsh-codex-title dsh-hub-head-title">{t('hubTitle')}</h2>
        {toolbarMeta.hasMainList ? (
          <div className="dsh-hub-toolbar dsh-hub-head-tools">
            <input
              type="search"
              className="dsh-hub-search"
              value={query}
              placeholder={t('hubSearchPlaceholder')}
              aria-label={t('hubSearchPlaceholder')}
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={handleSearchKeyDown}
            />
            {toolbarMeta.canSelect && !selecting ? (
              <button type="button" className="dsh-hub-tool-btn" onClick={() => setSelecting(true)}>
                {t('hubSelectMode')}
              </button>
            ) : null}
          </div>
        ) : null}
        <UpdateCheck t={t} />
      </header>
      <HubOverview
        t={t}
        onOpen={open}
        query={query}
        onQueryChange={setQuery}
        selecting={selecting}
        onSelectingChange={setSelecting}
        hideToolbar
        onToolbarMetaChange={handleToolbarMetaChange}
      />
    </section>
  }

  const descriptor = hubProviderDescriptor(view.id) ?? HUB_PROVIDERS[0]
  const source = descriptor.proxyLine ?? descriptor.id
  return <section className="dsh-codex-page" aria-labelledby="dsh-hub-detail-name">
    <nav className="dsh-hub-backbar">
      <button type="button" className="dsh-hub-back" onClick={back} aria-label={t('hubBack')}>
        <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: BACK_SVG }} />
        {t('hubBack')}
      </button>
      <span className="dsh-hub-backbar-name" id="dsh-hub-detail-name">{hubCardName(descriptor, t as (key: string) => string)}</span>
    </nav>
    <div className="dsh-hub-detail">
      {descriptor.renderDetail({ t, onModelChange, runtime })}
      {/* Kimi keeps its original inline placement above the model list. */}
      {source !== 'kimi-code' && isLocalCompactionProvider(source) && <div className="dsha-page">
        <LineCompactionRoute key={source} source={source} />
      </div>}
    </div>
  </section>
}
