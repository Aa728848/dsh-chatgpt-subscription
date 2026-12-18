import React from 'react'
import {
  CHATGPT_API_CACHE_TTLS, CHATGPT_API_DEFAULT_BASE_URL, CHATGPT_API_PROVIDER_ID,
  CHATGPT_API_REASONING_EFFORTS, CHATGPT_API_REASONING_SUMMARIES, CHATGPT_API_VERBOSITIES,
  isChatGptApiCacheTtl, isChatGptApiReasoningEffort, isChatGptApiReasoningSummary, isChatGptApiVerbosity,
  type ChatGptApiCacheTtl, type ChatGptApiReasoningEffort, type ChatGptApiReasoningSummary, type ChatGptApiVerbosity,
} from '../../../shared/chatgpt-api-contracts.ts'
import { ApiKeyPrefSelectRow, ApiKeySwitchRow } from '../../common/ApiKeyLineSection.tsx'
import { formatCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { PooledApiLineSection } from '../../common/PooledApiLineSection.tsx'
import { NS_CHATGPT_API, zh, type ChatGptApiLocaleKey } from './locales.ts'
import { useChatGptApiSection, type ChatGptApiSectionProps } from './useChatGptApiSection.ts'

export type { ChatGptApiSectionProps }

const EFFORT_KEYS: Record<ChatGptApiReasoningEffort, ChatGptApiLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax', persistent: 'effortPersistent',
}
const SUMMARY_KEYS: Record<ChatGptApiReasoningSummary, ChatGptApiLocaleKey> = {
  auto: 'summaryAuto', concise: 'summaryConcise', detailed: 'summaryDetailed',
}
const VERBOSITY_KEYS: Record<ChatGptApiVerbosity, ChatGptApiLocaleKey> = {
  low: 'verbosityLow', medium: 'verbosityMedium', high: 'verbosityHigh',
}
const CACHE_TTL_KEYS: Record<ChatGptApiCacheTtl, ChatGptApiLocaleKey> = {
  auto: 'cacheTtlAuto', '30m': 'cacheTtl30m', '12h': 'cacheTtl12h', '24h': 'cacheTtl24h',
}

export function ChatGptApiSection(props: ChatGptApiSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_CHATGPT_API, zh)
  const view = useChatGptApiSection(props)
  const { status, busy } = view
  const cache = status?.cacheStats
  const cacheHitRate = cache !== undefined && cache.measuredRequests > 0 && cache.measuredInputTokens > 0
    ? Math.round((cache.cachedTokens / cache.measuredInputTokens) * 100) + '%'
    : t.cacheNoData
  const optionDisabled = busy !== null || status === null

  return (
    <PooledApiLineSection
      provider={CHATGPT_API_PROVIDER_ID}
      prefix="dshgpt"
      defaultBaseUrl={CHATGPT_API_DEFAULT_BASE_URL}
      labels={t}
      view={view}
      beforeKeyRow={<p className="dsha-muted">{t.keyHint}</p>}
      afterModels={
        <section className="dsha-group dshgpt-cache">
          <div className="dsha-grouphead"><h3>{t.cacheSection}</h3></div>
          <p className="dsha-muted">{t.cacheHint}</p>
          <div className="dsha-row"><span className="dsha-label">{t.cacheHitRate}</span><span className="dsha-value">{cacheHitRate}</span></div>
          <div className="dsha-row"><span className="dsha-label">{t.cacheReadTokens}</span><span className="dsha-value">{cache === undefined ? '—' : formatCapacity(cache.cachedTokens)}</span></div>
          <div className="dsha-row"><span className="dsha-label">{t.cacheWriteTokens}</span><span className="dsha-value">{cache === undefined ? '—' : formatCapacity(cache.cacheWriteTokens)}</span></div>
          <div className="dsha-row"><span className="dsha-label">{t.cacheRequests}</span><span className="dsha-value">{cache === undefined ? '—' : `${cache.requests} · ${cache.measuredRequests} ${t.cacheMeasured}`}</span></div>
        </section>
      }
      effortOptions={CHATGPT_API_REASONING_EFFORTS.map((e) => ({ value: e, label: t[EFFORT_KEYS[e]] }))}
      onChangeEffort={(v) => { void view.setDefaultEffort(isChatGptApiReasoningEffort(v) ? v : null).catch(() => undefined) }}
      reasoningExtra={
        <ApiKeyPrefSelectRow
          label={t.reasoningSummary}
          hint={t.summaryHint}
          value={status?.reasoningSummary ?? ''}
          disabled={busy !== null}
          emptyOptionLabel={t.summaryDefault}
          options={CHATGPT_API_REASONING_SUMMARIES.map((s) => ({ value: s, label: t[SUMMARY_KEYS[s]] }))}
          onChange={(v) => { void view.setSummary(isChatGptApiReasoningSummary(v) ? v : null).catch(() => undefined) }}
        />
      }
      optionsBody={
        <>
          <ApiKeyPrefSelectRow
            label={t.cacheTtl}
            hint={t.cacheTtlHint}
            value={status?.cacheTtl ?? 'auto'}
            disabled={optionDisabled}
            options={CHATGPT_API_CACHE_TTLS.map((ttl) => ({ value: ttl, label: t[CACHE_TTL_KEYS[ttl]] }))}
            onChange={(v) => { if (isChatGptApiCacheTtl(v)) void view.setCacheTtl(v).catch(() => undefined) }}
          />
          <ApiKeyPrefSelectRow
            label={t.verbosity}
            hint={t.verbosityHint}
            value={status?.verbosity ?? ''}
            disabled={optionDisabled}
            emptyOptionLabel={t.verbosityDefault}
            options={CHATGPT_API_VERBOSITIES.map((v) => ({ value: v, label: t[VERBOSITY_KEYS[v]] }))}
            onChange={(v) => { void view.setVerbosity(isChatGptApiVerbosity(v) ? v : null).catch(() => undefined) }}
          />
          <ApiKeySwitchRow label={t.fastMode} hint={t.fastModeHint} checked={status?.fastMode === true} disabled={optionDisabled} onChange={(v) => void view.setFastMode(v).catch(() => undefined)} />
          <ApiKeySwitchRow label={t.serverCompaction} hint={t.serverCompactionHint} checked={status?.serverCompaction === true} disabled={optionDisabled} onChange={(v) => void view.setServerCompaction(v).catch(() => undefined)} />
          <ApiKeySwitchRow label={t.videoRead} hint={t.videoReadHint} checked={status?.videoRead !== false} disabled={optionDisabled} onChange={(v) => void view.setVideoRead(v).catch(() => undefined)} />
        </>
      }
      optionNotes={[t.fastModeNote, t.serverCompactionNote]}
    />
  )
}
