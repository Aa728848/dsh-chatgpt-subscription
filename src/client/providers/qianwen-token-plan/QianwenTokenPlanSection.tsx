import React from 'react'
import {
  QIANWEN_CACHE_TTLS, QIANWEN_IMAGE_DETAILS, QIANWEN_IMAGE_MODELS, QIANWEN_REASONING_EFFORTS, QIANWEN_VIDEO_MODELS,
  isQianwenCacheTtl, isQianwenImageDetail, isQianwenImageModel, isQianwenReasoningEffort, isQianwenVideoModel,
  type QianwenReasoningEffort,
} from '../../../shared/qianwen-token-plan-contracts.ts'
import { ApiKeyCacheTtlCard, ApiKeyLineSection, ApiKeyMaxPixelsControl, ApiKeySwitchRow } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_QIANWEN, zh, type QianwenLocaleKey } from './locales.ts'
import { useQianwenSection, type QianwenSectionProps } from './useQianwenSection.ts'

const EFFORT_KEYS: Record<QianwenReasoningEffort, QianwenLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium',
  high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}

export function QianwenTokenPlanSection(props: QianwenSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_QIANWEN, zh)
  const view = useQianwenSection(props)
  const { status, busy } = view

  return (
    <ApiKeyLineSection
      provider="qianwen-token-plan"
      prefix="dshqw"
      labels={t}
      view={view}
      afterAccount={
        <ApiKeyCacheTtlCard
          prefix="dshqw"
          labels={t}
          busy={busy !== null}
          cacheEnabled={status?.cacheEnabled === true}
          cacheTtl={status?.cacheTtl ?? '5m'}
          ttls={QIANWEN_CACHE_TTLS}
          cacheHintIdleMs={status?.cacheHint?.idleMs}
          dashboardUrl="https://platform.qianwenai.com/home/analytics/token-plan/individual"
          onToggleEnabled={cacheEnabled => void view.update({ cacheEnabled }).catch(() => undefined)}
          onChangeTtl={value => { if (isQianwenCacheTtl(value)) void view.update({ cacheTtl: value }).catch(() => undefined) }}
        />
      }
      thinking={{
        options: QIANWEN_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isQianwenReasoningEffort(value) ? value : null).catch(() => undefined) },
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
        details: QIANWEN_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isQianwenImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
        extra: (
          <>
            <ApiKeyMaxPixelsControl
              prefix="dshqw"
              labels={t}
              busy={busy !== null}
              draft={view.pixelsDraft}
              onDraftChange={view.setPixelsDraft}
              onSave={() => void view.savePixels()}
              onReset={() => { view.setPixelsDraft(''); void view.update({ maxPixels: null }, 'pixels').catch(() => undefined) }}
            />
            <ApiKeySwitchRow
              label={t.imageTools}
              hint={t.imageToolsHint}
              checked={status?.imageTools === true}
              disabled={busy !== null || status?.enabled === false}
              onChange={imageTools => void view.setImageTools(imageTools).catch(() => undefined)}
            />
            <div className="dsha-pref-row">
              <div><strong>{t.imageModel}</strong><p className="dsha-muted">{t.imageModelHint}</p></div>
              <select
                className="dsha-select"
                aria-label={t.imageModel}
                value={status?.imageModel ?? ''}
                disabled={busy !== null}
                onChange={event => {
                  const value = event.currentTarget.value
                  void view.setImageModel(isQianwenImageModel(value) ? value : null).catch(() => undefined)
                }}
              >
                <option value="">{t.imageModelAuto}</option>
                {QIANWEN_IMAGE_MODELS.map(model => <option key={model} value={model}>{model}</option>)}
              </select>
            </div>
            <div className="dsha-pref-row">
              <div><strong>{t.videoModel}</strong><p className="dsha-muted">{t.videoModelHint}</p></div>
              <select
                className="dsha-select"
                aria-label={t.videoModel}
                value={status?.videoModel ?? ''}
                disabled={busy !== null}
                onChange={event => {
                  const value = event.currentTarget.value
                  void view.setVideoModel(isQianwenVideoModel(value) ? value : null).catch(() => undefined)
                }}
              >
                <option value="">{t.videoModelAuto}</option>
                {QIANWEN_VIDEO_MODELS.map(model => <option key={model} value={model}>{model}</option>)}
              </select>
            </div>
          </>
        ),
      }}
    />
  )
}
