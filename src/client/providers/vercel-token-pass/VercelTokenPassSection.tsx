import React from 'react'
import {
  VERCEL_TOKEN_PASS_DASHBOARD_URL,
  VERCEL_TOKEN_PASS_DOCS_URL,
  VERCEL_TOKEN_PASS_IMAGE_DETAILS,
  VERCEL_TOKEN_PASS_REASONING_EFFORTS,
  isVercelTokenPassImageDetail,
  isVercelTokenPassReasoningEffort,
  type VercelTokenPassCatalogSource,
  type VercelTokenPassReasoningEffort,
} from '../../../shared/vercel-token-pass-contracts.ts'
import { ApiKeyDetails, ApiKeyLineSection, ApiKeySwitchRow } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_VERCEL_TOKEN_PASS, zh, type VercelTokenPassLocaleKey } from './locales.ts'
import {
  useVercelTokenPassSection,
  vercelTokenPassCacheHitRatio,
  type VercelTokenPassSectionProps,
} from './useVercelTokenPassSection.ts'

const EFFORT_KEYS: Record<VercelTokenPassReasoningEffort, VercelTokenPassLocaleKey> = {
  none: 'effortNone', low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}
const SOURCE_KEYS: Record<VercelTokenPassCatalogSource, VercelTokenPassLocaleKey> = {
  live: 'catalogLive', snapshot: 'catalogSnapshot', bundled: 'catalogBundled',
}

function OfficialLinks({ t }: { t: Record<VercelTokenPassLocaleKey, string> }): React.JSX.Element {
  return (
    <div className="dsha-actions">
      <a href={VERCEL_TOKEN_PASS_DASHBOARD_URL} target="_blank" rel="noreferrer">{t.dashboard}</a>
      {' · '}
      <a href={VERCEL_TOKEN_PASS_DOCS_URL} target="_blank" rel="noreferrer">{t.docsLink}</a>
    </div>
  )
}

export function VercelTokenPassSection(props: VercelTokenPassSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_VERCEL_TOKEN_PASS, zh)
  const view = useVercelTokenPassSection(props)
  const { status, busy } = view
  const catalog = status?.catalog
  const stats = status?.cacheStats
  const tokenValue = (count: number | undefined): string =>
    count === undefined || !Number.isFinite(count) ? t.cacheNoData : count.toLocaleString() + ' ' + t.tokens

  return (
    <ApiKeyLineSection
      provider="vercel-token-pass"
      prefix="dshvercel"
      labels={t}
      view={view}
      afterKeyState={<p className="dsha-notice dshvercel-billing" role="note">{t.billingWarning}</p>}
      accountFooter={
        <>
          <ApiKeyDetails prefix="dshvercel" title={t.moreNotes} lines={[t.connectionTestNote]} />
          <OfficialLinks t={t} />
        </>
      }
      afterAccount={
        <section className="dsha-group dshvercel-catalog">
          <div className="dsha-grouphead">
            <h3>{t.catalogSection}</h3>
            <div className="dsha-actions">
              <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.refreshCatalog()}>
                {busy === 'catalog' ? t.catalogRefreshing : t.catalogRefresh}
              </button>
            </div>
          </div>
          <p className="dsha-muted">{t.catalogDesc}</p>
          <div className="dsha-row">
            <span className="dsha-label">{t.catalogSection}</span>
            <span className="dsha-value">
              {t[SOURCE_KEYS[catalog?.source ?? 'bundled']] + ' · ' + t.catalogCount.replace('{count}', String(catalog?.count ?? status?.models.length ?? 0))}
            </span>
          </div>
          {catalog?.fetchedAt != null && (
            <p className="dsha-muted">{t.catalogFetchedAt.replace('{time}', new Date(catalog.fetchedAt).toLocaleString())}</p>
          )}
          <ApiKeyDetails prefix="dshvercel" title={t.moreNotes} lines={[t.catalogRefreshHint]} />
        </section>
      }
      thinking={{
        options: VERCEL_TOKEN_PASS_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isVercelTokenPassReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      vision={{
        labels: t,
        details: VERCEL_TOKEN_PASS_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isVercelTokenPassImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
      }}
      cacheStats={{
        labels: t,
        hitRatio: vercelTokenPassCacheHitRatio(stats ?? null),
        onReset: view.resetCache,
        beforeHitRatio: (
          <ApiKeySwitchRow
            label={t.cacheMarkers}
            hint={t.cacheMarkersHint}
            checked={status?.cacheEnabled === true}
            disabled={busy !== null || status === null}
            onChange={cacheEnabled => void view.setCacheEnabled(cacheEnabled).catch(() => undefined)}
          />
        ),
        footer: (
          <>
            <div className="dsha-row">
              <span className="dsha-label">{t.cacheReadTokens}</span>
              <span className="dsha-value">{tokenValue(stats?.cacheReadTokens)}</span>
            </div>
            <div className="dsha-row">
              <span className="dsha-label">{t.cacheWriteTokens}</span>
              <span className="dsha-value">{tokenValue(stats?.cacheWriteTokens)}</span>
            </div>
          </>
        ),
      }}
      afterCache={
        // No public inference-key quota API exists, so this card never renders a bar, percentage or balance.
        <section className="dsha-group dshvercel-quota" data-quota-supported="false">
          <div className="dsha-grouphead"><h3>{t.quotaSection}</h3></div>
          <div className="dsha-empty">{t.quotaUnsupported}</div>
          <ApiKeyDetails prefix="dshvercel" title={t.moreNotes} lines={[t.quotaUnsupportedHint]} />
          <div className="dsha-actions">
            <a href={VERCEL_TOKEN_PASS_DASHBOARD_URL} target="_blank" rel="noreferrer">{t.dashboard}</a>
          </div>
        </section>
      }
    />
  )
}
