import React from 'react'
import {
  QIANFAN_DEPLOYMENT_IDS,
  QIANFAN_IMAGE_DETAILS,
  QIANFAN_REASONING_EFFORTS,
  isQianfanDeploymentId,
  isQianfanImageDetail,
  isQianfanReasoningEffort,
  type QianfanDeploymentId,
  type QianfanReasoningEffort,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { ApiKeyLineSection, ApiKeyPrefSelectRow } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_QIANFAN, zh, type QianfanLocaleKey } from './locales.ts'
import { qianfanCacheHitRatio, useQianfanSection, type QianfanSectionProps } from './useQianfanSection.ts'

const EFFORT_KEYS: Record<QianfanReasoningEffort, QianfanLocaleKey> = {
  none: 'effortNone', low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', max: 'effortMax',
}
const DEPLOYMENT_KEYS: Record<QianfanDeploymentId, QianfanLocaleKey> = {
  personal: 'deploymentPersonal', team: 'deploymentTeam',
}

export function QianfanTokenPlanSection(props: QianfanSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_QIANFAN, zh)
  const view = useQianfanSection(props)
  const { status, busy } = view

  return (
    <ApiKeyLineSection
      provider="qianfan-token-plan"
      prefix="dshqfp"
      labels={t}
      view={view}
      afterKeyRow={
        <ApiKeyPrefSelectRow
          label={t.deployment}
          hint={t.deploymentHint}
          value={status?.deployment ?? 'personal'}
          disabled={busy !== null}
          options={QIANFAN_DEPLOYMENT_IDS.map(deployment => ({ value: deployment, label: t[DEPLOYMENT_KEYS[deployment]] }))}
          onChange={value => { if (isQianfanDeploymentId(value)) void view.setDeployment(value) }}
        />
      }
      afterAccount={
        <section className="dsha-group dshqfp-quota-group">
          <div className="dsha-grouphead"><h3>{t.quotaSection}</h3></div>
          <div className="dsha-empty">{t.quotaUnsupported}</div>
          <div className="dsha-actions">
            <a href="https://console.bce.baidu.com/qianfan/resource/token-plan" target="_blank" rel="noreferrer">{t.dashboard}</a>
          </div>
        </section>
      }
      thinking={{
        options: QIANFAN_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isQianfanReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      vision={{
        labels: t,
        details: QIANFAN_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isQianfanImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
      }}
      cacheStats={{
        labels: t,
        hitRatio: qianfanCacheHitRatio(status?.cacheStats ?? null),
        onReset: view.resetCache,
      }}
    />
  )
}
