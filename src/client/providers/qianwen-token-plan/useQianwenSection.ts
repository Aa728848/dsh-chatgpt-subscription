import type {
  QianwenCacheStatsDto,
  QianwenConnectionDto,
  QianwenImageDetail,
  QianwenImageModel,
  QianwenReasoningEffort,
  QianwenSettingsUpdateDto,
  QianwenStatusDto,
  QianwenVideoModel,
} from '../../../shared/qianwen-token-plan-contracts.ts'
import { apiKeyCacheHitRatio, useApiKeyLineWithPixels } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface QianwenSectionProps { onModelChange?: () => void }

export function qianwenCacheHitRatio(stats: QianwenCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function useQianwenSection({ onModelChange }: QianwenSectionProps = {}) {
  const { base, pixelsDraft, setPixelsDraft, savePixels } =
    useApiKeyLineWithPixels<QianwenStatusDto, QianwenSettingsUpdateDto, QianwenConnectionDto>(api, onModelChange)
  const { loadStatus: _loadStatus, resetCache: _resetCache, ...publicView } = base.view

  return {
    ...publicView,
    pixelsDraft,
    setPixelsDraft,
    savePixels,
    setDefaultEffort: (defaultReasoningEffort: QianwenReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: QianwenImageDetail) => base.update({ imageDetail }, 'vision'),
    setImageTools: (imageTools: boolean) => base.update({ imageTools }, 'media'),
    setImageModel: (imageModel: QianwenImageModel | null) => base.update({ imageModel }, 'media'),
    setVideoModel: (videoModel: QianwenVideoModel | null) => base.update({ videoModel }, 'media'),
  }
}
