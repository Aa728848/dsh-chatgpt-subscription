import React from 'react'
import {
  ATP_DEPLOYMENT_IDS, ATP_IMAGE_DETAILS, ATP_REASONING_EFFORTS,
  isAtpDeploymentId, isAtpImageDetail, isAtpReasoningEffort,
  type AtpDeploymentId, type AtpReasoningEffort,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { ApiKeyLineSection, ApiKeyPrefSelectRow, ApiKeyQuotaCard, ApiKeySwitchRow } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_ATP, zh, type AtpLocaleKey } from './locales.ts'
import { atpCacheHitRatio, useAtpSection, type AtpSectionProps } from './useAtpSection.ts'

const EFFORT_KEYS: Record<AtpReasoningEffort, AtpLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium',
  high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}
const DEPLOYMENT_KEYS: Record<AtpDeploymentId, AtpLocaleKey> = { bailian: 'deploymentBailian', alibaba: 'deploymentAlibaba', qwencloud: 'deploymentQwencloud' }

export function AlibabaTokenPlanSection(props: AtpSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_ATP, zh)
  const view = useAtpSection(props)
  const { status, busy } = view

  return (
    <ApiKeyLineSection
      provider="alibaba-token-plan"
      prefix="dshatp"
      labels={t}
      view={view}
      afterKeyRow={
        <ApiKeyPrefSelectRow
          label={t.deployment}
          hint={t.deploymentHint}
          value={status?.deployment ?? 'bailian'}
          disabled={busy !== null}
          options={ATP_DEPLOYMENT_IDS.map(d => ({ value: d, label: t[DEPLOYMENT_KEYS[d]] }))}
          onChange={value => { if (isAtpDeploymentId(value)) void view.setDeployment(value) }}
        />
      }
      afterAccount={
        <ApiKeyQuotaCard
          prefix="dshatp"
          labels={t}
          busy={busy}
          authenticated={Boolean(status?.authenticated)}
          pairConfigured={status?.accessKeyConfigured}
          quotaReadable={status?.quotaReadable}
          quota={view.quota}
          quotaLoading={view.quotaLoading}
          pairId={view.accessKeyId}
          pairSecret={view.accessKeySecret}
          dashboardUrl="https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal"
          onRefresh={view.refreshQuota}
          onPairIdChange={view.setAccessKeyId}
          onPairSecretChange={view.setAccessKeySecret}
          onSavePair={view.saveAccessKey}
        />
      }
      thinking={{
        options: ATP_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isAtpReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      vision={{
        labels: t,
        details: ATP_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isAtpImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
      }}
      cacheStats={{
        labels: t,
        hitRatio: atpCacheHitRatio(status?.cacheStats ?? null),
        onReset: view.resetCache,
        beforeHitRatio: (
          <ApiKeySwitchRow
            label={t.explicitCache}
            hint={t.explicitCacheHint}
            checked={status?.explicitCache === true}
            disabled={busy !== null}
            onChange={checked => void view.setExplicitCache(checked).catch(() => undefined)}
          />
        ),
      }}
    />
  )
}
