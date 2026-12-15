import React from 'react'
import {
  OPENCODE_ZEN_PROTOCOLS,
  OPENCODE_ZEN_REASONING_EFFORTS,
  isOpenCodeZenReasoningEffort,
  type OpenCodeZenReasoningEffort,
} from '../../../shared/opencode-zen-contracts.ts'
import { ApiKeyDetails, ApiKeyLineSection } from '../../common/ApiKeyLineSection.tsx'
import { LineProtocolSection } from '../../common/LineProtocolSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { EFFORT_KEYS, NS_ZEN, zh, type ZenLocaleKey } from './locales.ts'
import { useZenSection, zenCacheHitRatio, type ZenSectionProps } from './useZenSection.ts'

export function OpenCodeZenSection(props: ZenSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_ZEN, zh)
  const view = useZenSection(props)
  const { status, busy } = view
  const protocolOptions = OPENCODE_ZEN_PROTOCOLS.map(value => ({
    value,
    label: value === 'chat-completions' ? t.protocolChatCompletions : value === 'responses' ? t.protocolResponses : t.protocolMessages,
  }))

  return (
    <ApiKeyLineSection
      provider="opencode-zen"
      prefix="dshzen"
      labels={t}
      view={view}
      hasKey={status?.hasCredentials === true}
      disableTestWithoutKey={false}
      storagePathPosition="afterKeyRow"
      accountFooter={<ApiKeyDetails prefix="dshzen" title={t.moreNotes} lines={[t.keyNote, t.secureNote, t.freeHint]} />}
      protocolSlot={(
        <LineProtocolSection
          heading={t.apiProtocol}
          label={t.lineProtocol}
          hint={t.apiProtocolHint}
          autoLabel={t.protocolAuto}
          value={status?.protocol ?? 'auto'}
          options={protocolOptions}
          disabled={busy !== null}
          onChange={value => { void view.updateProtocol(value) }}
        />
      )}
      sectionOrder="models-first"
      modelsSlot={{
        headerAction: (
          <button className="dsha-btn" disabled={busy !== null} onClick={() => void view.refreshModels()}>
            {busy === 'models' ? t.refreshingModels : t.refreshModels}
          </button>
        ),
        beforeChecklist: (
          <p className="dsha-muted dshzen-free">{t.freeModelCount.replace('{count}', String(status?.freeModelCount ?? 0))}</p>
        ),
        afterHint: <ApiKeyDetails prefix="dshzen" title={t.moreNotes} lines={[t.catalogNote]} />,
      }}
      thinking={{
        options: OPENCODE_ZEN_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort as OpenCodeZenReasoningEffort]] })),
        onChange: value => { void view.setDefaultEffort(isOpenCodeZenReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      cacheStats={{
        labels: t,
        hitRatio: zenCacheHitRatio(status?.cacheStats ?? null),
        onReset: view.resetCache,
        footer: (
          <div className="dsha-actions">
            <a href="https://opencode.ai/docs/zen" target="_blank" rel="noreferrer">{t.dashboard}</a>
          </div>
        ),
      }}
    />
  )
}

export type { ZenLocaleKey }
