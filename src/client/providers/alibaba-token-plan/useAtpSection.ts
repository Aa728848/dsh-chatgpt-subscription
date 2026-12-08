import type {
  AtpCacheStatsDto,
  AtpConnectionDto,
  AtpDeploymentId,
  AtpImageDetail,
  AtpQuotaDto,
  AtpReasoningEffort,
  AtpSettingsUpdateDto,
  AtpStatusDto,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { apiKeyCacheHitRatio, apiKeyQuotaPeak, useApiKeyLineWithQuota } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface AtpSectionProps { onModelChange?: () => void }

export function atpCacheHitRatio(stats: AtpCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function atpQuotaPeak(quota: AtpQuotaDto | null): number | null {
  return apiKeyQuotaPeak(quota)
}

export function useAtpSection({ onModelChange }: AtpSectionProps = {}) {
  const { base, quota, quotaLoading, pairId, pairSecret, setPairId, setPairSecret, refreshQuota, savePair } =
    useApiKeyLineWithQuota<AtpStatusDto, AtpSettingsUpdateDto, AtpConnectionDto, AtpQuotaDto>({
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
    setDefaultEffort: (defaultReasoningEffort: AtpReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: AtpImageDetail) => base.update({ imageDetail }, 'vision'),
    setExplicitCache: (explicitCache: boolean) => base.update({ explicitCache }, 'cache'),
    setDeployment: (deployment: AtpDeploymentId) => base.update({ deployment }, 'deployment').then(() => refreshQuota()).catch(() => undefined),
  }
}
