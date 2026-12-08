import type {
  QianfanCacheStatsDto,
  QianfanConnectionDto,
  QianfanDeploymentId,
  QianfanImageDetail,
  QianfanReasoningEffort,
  QianfanSettingsUpdateDto,
  QianfanStatusDto,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { apiKeyCacheHitRatio, useApiKeyLineSection } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface QianfanSectionProps { onModelChange?: () => void }

export function qianfanCacheHitRatio(stats: QianfanCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function useQianfanSection({ onModelChange }: QianfanSectionProps = {}) {
  const base = useApiKeyLineSection<QianfanStatusDto, QianfanSettingsUpdateDto, QianfanConnectionDto>({
    api,
    onModelChange,
  })

  return {
    ...base.view,
    setDefaultEffort: (defaultReasoningEffort: QianfanReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: QianfanImageDetail) => base.update({ imageDetail }, 'vision'),
    setDeployment: (deployment: QianfanDeploymentId) => base.update({ deployment }, 'deployment'),
  }
}
