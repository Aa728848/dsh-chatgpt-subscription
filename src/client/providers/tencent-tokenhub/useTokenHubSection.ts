import type {
  TokenHubCacheStatsDto,
  TokenHubConnectionDto,
  TokenHubDeployment,
  TokenHubImageDetail,
  TokenHubQuotaDto,
  TokenHubReasoningEffort,
  TokenHubSettingsUpdateDto,
  TokenHubStatusDto,
} from '../../../shared/tencent-tokenhub-contracts.ts'
import { apiKeyCacheHitRatio, apiKeyQuotaPeak, useApiKeyLineWithQuota } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface TokenHubSectionProps { onModelChange?: () => void }

export function tokenhubCacheHitRatio(stats: TokenHubCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function tokenhubQuotaPeak(quota: TokenHubQuotaDto | null): number | null {
  return apiKeyQuotaPeak(quota)
}

export function useTokenHubSection({ onModelChange }: TokenHubSectionProps = {}) {
  const { base, quota, quotaLoading, pairId, pairSecret, setPairId, setPairSecret, refreshQuota, savePair } =
    useApiKeyLineWithQuota<TokenHubStatusDto, TokenHubSettingsUpdateDto, TokenHubConnectionDto, TokenHubQuotaDto>({
      api,
      onModelChange,
      route: '/secret-key',
      idField: 'secretId',
      secretField: 'secretKey',
      requireApiKeyMessage: '先保存套餐 API Key，再单独保存 SecretKey。',
      pairRequiredMessage: 'SecretKey ID 与 Secret 必须成对填写。',
    })

  return {
    ...base.view,
    quota,
    quotaLoading,
    secretId: pairId,
    secretKey: pairSecret,
    setSecretId: setPairId,
    setSecretKeySecret: setPairSecret,
    refreshQuota,
    saveSecretKey: savePair,
    setDefaultEffort: (defaultReasoningEffort: TokenHubReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: TokenHubImageDetail) => base.update({ imageDetail }, 'vision'),
    setDeployment: (deployment: TokenHubDeployment) => base.update({ deployment }, 'deployment').then(() => refreshQuota()).catch(() => undefined),
  }
}
