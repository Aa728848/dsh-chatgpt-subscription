import React from 'react'
import {
  XIAOMI_MIMO_CACHE_TTLS, XIAOMI_MIMO_IMAGE_DETAILS, XIAOMI_MIMO_REASONING_EFFORTS, XIAOMI_MIMO_REGIONS,
  isXiaomiMimoCacheTtl, isXiaomiMimoImageDetail, isXiaomiMimoReasoningEffort, isXiaomiMimoRegion,
  type XiaomiMimoReasoningEffort,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import { ApiKeyCacheTtlCard, ApiKeyLineSection, ApiKeyMaxPixelsControl, ApiKeyPrefSelectRow, ApiKeySwitchRow } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_XIAOMI_MIMO, zh, type XiaomiMimoLocaleKey } from './locales.ts'
import { useMimoSection, type XiaomiMimoSectionProps } from './useMimoSection.ts'

const EFFORT_KEYS: Record<XiaomiMimoReasoningEffort, XiaomiMimoLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium',
  high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}

export function XiaomiMimoTokenPlanSection(props: XiaomiMimoSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_XIAOMI_MIMO, zh)
  const view = useMimoSection(props)
  const { status, busy } = view

  return (
    <ApiKeyLineSection
      provider="xiaomi-mimo"
      prefix="dshmimo"
      labels={t}
      view={view}
      beforeKeyState={
        <ApiKeyPrefSelectRow
          label={t.region}
          hint={t.regionHint}
          value={status?.region ?? 'cn'}
          disabled={busy !== null}
          options={XIAOMI_MIMO_REGIONS.map(r => ({ value: r, label: r === 'cn' ? '中国站' : r === 'sgp' ? '新加坡站' : '欧洲站' }))}
          onChange={value => { if (isXiaomiMimoRegion(value)) void view.setRegion(value).catch(() => undefined) }}
        />
      }
      afterKeyState={status?.authenticated ? <p className="dsha-muted">{t.quotaUnsupported}</p> : null}
      afterAccount={
        <ApiKeyCacheTtlCard
          prefix="dshmimo"
          labels={t}
          busy={busy !== null}
          cacheEnabled={status?.cacheEnabled === true}
          cacheTtl={status?.cacheTtl ?? '5m'}
          ttls={XIAOMI_MIMO_CACHE_TTLS}
          cacheHintIdleMs={status?.cacheHint?.idleMs}
          dashboardUrl="https://platform.xiaomimimo.com/token-plan"
          onToggleEnabled={cacheEnabled => void view.update({ cacheEnabled }).catch(() => undefined)}
          onChangeTtl={value => { if (isXiaomiMimoCacheTtl(value)) void view.update({ cacheTtl: value }).catch(() => undefined) }}
        />
      }
      thinking={{
        options: XIAOMI_MIMO_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isXiaomiMimoReasoningEffort(value) ? value : null).catch(() => undefined) },
        extra: (
          <ApiKeySwitchRow
            label={t.thinkingSummary}
            hint={t.thinkingSummaryHint}
            checked={status?.thinkingSummary === true}
            disabled={busy !== null}
            onChange={thinkingSummary => void view.update({ thinkingSummary }).catch(() => undefined)}
          />
        ),
      }}
      vision={{
        labels: t,
        details: XIAOMI_MIMO_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isXiaomiMimoImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
        extra: (
          <ApiKeyMaxPixelsControl
            prefix="dshmimo"
            labels={t}
            busy={busy !== null}
            draft={view.pixelsDraft}
            onDraftChange={view.setPixelsDraft}
            onSave={() => void view.savePixels()}
            onReset={() => { view.setPixelsDraft(''); void view.update({ maxPixels: null }, 'pixels').catch(() => undefined) }}
          />
        ),
      }}
    />
  )
}
