import React from 'react'
import {
  CLAUDE_API_CACHE_TTLS, CLAUDE_API_DEFAULT_BASE_URL, CLAUDE_API_PROVIDER_ID, CLAUDE_API_REASONING_EFFORTS,
  isClaudeApiCacheTtl, isClaudeApiReasoningEffort,
  type ClaudeApiCacheTtl, type ClaudeApiClientVersionSource, type ClaudeApiReasoningEffort,
} from '../../../shared/claude-api-contracts.ts'
import { ApiKeyPrefSelectRow, ApiKeySwitchRow } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { PooledApiLineSection } from '../../common/PooledApiLineSection.tsx'
import { NS_CLAUDE_API, zh, type ClaudeApiLocaleKey } from './locales.ts'
import { useClaudeApiSection, type ClaudeApiSectionProps } from './useClaudeApiSection.ts'

export type { ClaudeApiSectionProps }

const EFFORT_KEYS: Record<ClaudeApiReasoningEffort, ClaudeApiLocaleKey> = {
  none: 'effortNone', low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}
const CACHE_TTL_KEYS: Record<ClaudeApiCacheTtl, ClaudeApiLocaleKey> = { '5m': 'cacheTtl5m', '1h': 'cacheTtl1h' }
const VERSION_SOURCE_KEYS: Record<ClaudeApiClientVersionSource, ClaudeApiLocaleKey> = {
  env: 'versionSourceEnv', npm: 'versionSourceNpm', cached: 'versionSourceCached', default: 'versionSourceDefault',
}

export function ClaudeApiSection(props: ClaudeApiSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_CLAUDE_API, zh)
  const view = useClaudeApiSection(props)
  const { status, busy } = view
  const optionDisabled = busy !== null || status === null
  const ttlOptions = CLAUDE_API_CACHE_TTLS.map((ttl) => ({ value: ttl, label: t[CACHE_TTL_KEYS[ttl]] }))

  return (
    <PooledApiLineSection
      provider={CLAUDE_API_PROVIDER_ID}
      prefix="dshca"
      defaultBaseUrl={CLAUDE_API_DEFAULT_BASE_URL}
      labels={t}
      view={view}
      afterAccountForm={status !== null ? (
        <div className="dsha-row dshca-version-row">
          <span className="dsha-label">{t.clientVersion}</span>
          <span className="dsha-value dshca-version">
            {status.clientVersion.value + ' · ' + t[VERSION_SOURCE_KEYS[status.clientVersion.source]]
              + (status.clientVersion.pending !== null ? ' · ' + t.versionPending.replace('{version}', status.clientVersion.pending) : '')}
          </span>
        </div>
      ) : undefined}
      effortOptions={CLAUDE_API_REASONING_EFFORTS.map((e) => ({ value: e, label: t[EFFORT_KEYS[e]] }))}
      onChangeEffort={(v) => { void view.setDefaultEffort(isClaudeApiReasoningEffort(v) ? v : null).catch(() => undefined) }}
      optionsBody={
        <>
          <ApiKeyPrefSelectRow label={t.cacheTtl} value={status?.cacheTtl ?? '5m'} disabled={optionDisabled} options={ttlOptions} onChange={(v) => { if (isClaudeApiCacheTtl(v)) void view.setCacheTtl(v).catch(() => undefined) }} />
          <ApiKeyPrefSelectRow label={t.subagentCacheTtl} hint={t.subagentCacheTtlHint} value={status?.subagentCacheTtl ?? '5m'} disabled={optionDisabled} options={ttlOptions} onChange={(v) => { if (isClaudeApiCacheTtl(v)) void view.setSubagentCacheTtl(v).catch(() => undefined) }} />
          <ApiKeySwitchRow label={t.fastMode} checked={status?.fastMode === true} disabled={optionDisabled} onChange={(v) => void view.setFastMode(v).catch(() => undefined)} />
          <ApiKeySwitchRow label={t.serverCompaction} checked={status?.serverCompaction === true} disabled={optionDisabled} onChange={(v) => void view.setServerCompaction(v).catch(() => undefined)} />
          <ApiKeySwitchRow label={t.autoCompactSubagents} hint={t.autoCompactSubagentsHint} checked={status?.autoCompactSubagents !== false} disabled={optionDisabled} onChange={(v) => void view.setAutoCompactSubagents(v).catch(() => undefined)} />
          <ApiKeySwitchRow label={t.autoCompactAfterTasks} hint={t.autoCompactAfterTasksHint} checked={status?.autoCompactAfterTasks === true} disabled={optionDisabled} onChange={(v) => void view.setAutoCompactAfterTasks(v).catch(() => undefined)} />
        </>
      }
      optionNotes={[t.cacheTtlNote, t.fastModeNote, t.serverCompactionNote]}
    />
  )
}
