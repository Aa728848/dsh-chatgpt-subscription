import React from 'react'
import {
  ARK_IMAGE_DETAILS, ARK_PLAN_IDS, ARK_REASONING_EFFORTS,
  isArkImageDetail, isArkPlanId, isArkReasoningEffort,
  type ArkPlanId, type ArkReasoningEffort,
} from '../../../shared/volcengine-ark-contracts.ts'
import { ApiKeyLineSection, ApiKeyPrefSelectRow, ApiKeyQuotaCard } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_ARK, zh, type ArkLocaleKey } from './locales.ts'
import { arkCacheHitRatio, useArkSection, type ArkSectionProps } from './useArkSection.ts'

const EFFORT_KEYS: Record<ArkReasoningEffort, ArkLocaleKey> = { none: 'effortNone', high: 'effortHigh' }
const PLAN_KEYS: Record<ArkPlanId, ArkLocaleKey> = { coding: 'planCoding', agent: 'planAgent' }

export function VolcengineArkSection(props: ArkSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_ARK, zh)
  const view = useArkSection(props)
  const { status, busy } = view

  return (
    <ApiKeyLineSection
      provider="volcengine-ark"
      prefix="dshark"
      labels={t}
      view={view}
      afterKeyRow={
        <ApiKeyPrefSelectRow
          label={t.plan}
          hint={t.planHint}
          value={status?.plan ?? 'coding'}
          disabled={busy !== null}
          options={ARK_PLAN_IDS.map(plan => ({ value: plan, label: t[PLAN_KEYS[plan]] }))}
          onChange={value => { if (isArkPlanId(value)) void view.setPlan(value) }}
        />
      }
      afterAccount={
        <ApiKeyQuotaCard
          prefix="dshark"
          labels={t}
          busy={busy}
          authenticated={Boolean(status?.authenticated)}
          pairConfigured={status?.accessKeyConfigured}
          quota={view.quota}
          quotaLoading={view.quotaLoading}
          pairId={view.accessKeyId}
          pairSecret={view.accessKeySecret}
          dashboardUrl="https://console.volcengine.com/ark"
          onRefresh={view.refreshQuota}
          onPairIdChange={view.setAccessKeyId}
          onPairSecretChange={view.setAccessKeySecret}
          onSavePair={view.saveAccessKey}
        />
      }
      thinking={{
        options: ARK_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isArkReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      vision={{
        labels: t,
        details: ARK_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isArkImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
      }}
      cacheStats={{ labels: t, hitRatio: arkCacheHitRatio(status?.cacheStats ?? null), onReset: view.resetCache }}
    />
  )
}
