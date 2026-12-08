import type {
  ArkCacheStatsDto,
  ArkConnectionDto,
  ArkImageDetail,
  ArkPlanId,
  ArkQuotaDto,
  ArkReasoningEffort,
  ArkSettingsUpdateDto,
  ArkStatusDto,
} from '../../../shared/volcengine-ark-contracts.ts'
import { apiKeyCacheHitRatio, apiKeyQuotaPeak, useApiKeyLineWithQuota } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface ArkSectionProps { onModelChange?: () => void }

export function arkCacheHitRatio(stats: ArkCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function arkQuotaPeak(quota: ArkQuotaDto | null): number | null {
  return apiKeyQuotaPeak(quota)
}

export function useArkSection({ onModelChange }: ArkSectionProps = {}) {
  const { base, quota, quotaLoading, pairId, pairSecret, setPairId, setPairSecret, refreshQuota, savePair } =
    useApiKeyLineWithQuota<ArkStatusDto, ArkSettingsUpdateDto, ArkConnectionDto, ArkQuotaDto>({
      api,
      onModelChange,
      route: '/access-key',
      idField: 'accessKeyId',
      secretField: 'secretAccessKey',
      requireApiKeyMessage: '先保存套餐 API Key，再单独保存 AccessKey。',
      pairRequiredMessage: 'AccessKey ID 与 Secret 必须成对填写。',
    })

  return {
    ...base.view,
    quota,
    quotaLoading,
    accessKeyId: pairId,
    accessKeySecret: pairSecret,
    setAccessKeyId: setPairId,
    setAccessKeySecret: setPairSecret,
    refreshQuota,
    saveAccessKey: savePair,
    setDefaultEffort: (defaultReasoningEffort: ArkReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: ArkImageDetail) => base.update({ imageDetail }, 'vision'),
    setPlan: (plan: ArkPlanId) => base.update({ plan }, 'plan').then(() => refreshQuota()).catch(() => undefined),
  }
}
