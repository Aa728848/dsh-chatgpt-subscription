import React from 'react'
import {
  LONGCAT_IMAGE_DETAILS,
  LONGCAT_REASONING_EFFORTS,
  isLongcatImageDetail,
  isLongcatReasoningEffort,
  type LongcatReasoningEffort,
} from '../../../shared/longcat-contracts.ts'
import { ApiKeyDetails, ApiKeyLineSection } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_LONGCAT, zh, type LongcatLocaleKey } from './locales.ts'
import { longcatCacheHitRatio, useLongcatSection, type LongcatSectionProps } from './useLongcatSection.ts'

const EFFORT_KEYS: Record<LongcatReasoningEffort, LongcatLocaleKey> = { none: 'effortNone', high: 'effortHigh' }

export function LongcatSection(props: LongcatSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_LONGCAT, zh)
  const view = useLongcatSection(props)
  const { status, busy } = view
  const models = status?.models ?? []
  const catalog = status?.catalog

  return (
    <ApiKeyLineSection
      provider="longcat"
      prefix="dshlc"
      labels={t}
      view={view}
      afterAccount={
        <section className="dsha-group dshlc-catalog">
          <div className="dsha-grouphead">
            <h3>{t.catalogSection}</h3>
            <div className="dsha-actions">
              <button
                className="dsha-btn"
                disabled={busy !== null || !status?.authenticated}
                onClick={() => void view.refreshCatalog()}
              >
                {busy === 'catalog' ? t.catalogRefreshing : t.catalogRefresh}
              </button>
            </div>
          </div>
          <p className="dsha-muted">{t.catalogDesc}</p>
          <div className="dsha-row">
            <span className="dsha-label">{t.catalogSection}</span>
            <span className="dsha-value">
              {(catalog?.source === 'live' ? t.catalogLive : t.catalogBundled) + ' · ' + t.catalogCount.replace('{count}', String(catalog?.count ?? models.length))}
            </span>
          </div>
          {catalog?.fetchedAt != null && (
            <div className="dsha-row">
              <span className="dsha-label">{t.catalogFetchedAt.replace('{time}', '')}</span>
              <span className="dsha-value">{new Date(catalog.fetchedAt).toLocaleString()}</span>
            </div>
          )}
          <ApiKeyDetails prefix="dshlc" title={t.moreNotes} lines={[t.catalogRefreshHint]} />
          <div className="dsha-actions">
            <a href="https://longcat.chat/platform/api_keys" target="_blank" rel="noreferrer">{t.dashboard}</a>
            {' · '}
            <a href="https://longcat.chat/platform/docs/zh/api-docs" target="_blank" rel="noreferrer">{t.docsLink}</a>
          </div>
        </section>
      }
      thinking={{
        options: LONGCAT_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isLongcatReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      vision={{
        labels: t,
        details: LONGCAT_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isLongcatImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
      }}
      cacheStats={{
        labels: t,
        hitRatio: longcatCacheHitRatio(status?.cacheStats ?? null),
        onReset: view.resetCache,
      }}
      afterCache={
        <section className="dsha-group dshlc-quota">
          <div className="dsha-grouphead"><h3>{t.quotaSection}</h3></div>
          <div className="dsha-empty">{t.quotaUnavailable}</div>
          <ApiKeyDetails prefix="dshlc" title={t.moreNotes} lines={[t.quotaUnavailableHint]} />
        </section>
      }
    />
  )
}
