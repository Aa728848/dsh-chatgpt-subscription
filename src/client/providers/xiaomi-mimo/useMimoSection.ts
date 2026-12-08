import type {
  XiaomiMimoCacheStatsDto,
  XiaomiMimoConnectionDto,
  XiaomiMimoImageDetail,
  XiaomiMimoReasoningEffort,
  XiaomiMimoRegion,
  XiaomiMimoSettingsUpdateDto,
  XiaomiMimoStatusDto,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import { apiKeyCacheHitRatio, useApiKeyLineWithPixels } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface XiaomiMimoSectionProps { onModelChange?: () => void }

export function xiaomiMimoCacheHitRatio(stats: XiaomiMimoCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function useMimoSection({ onModelChange }: XiaomiMimoSectionProps = {}) {
  const { base, pixelsDraft, setPixelsDraft, savePixels } =
    useApiKeyLineWithPixels<XiaomiMimoStatusDto, XiaomiMimoSettingsUpdateDto, XiaomiMimoConnectionDto>(api, onModelChange)
  const { loadStatus: _loadStatus, resetCache: _resetCache, ...publicView } = base.view

  return {
    ...publicView,
    pixelsDraft,
    setPixelsDraft,
    savePixels,
    setDefaultEffort: (defaultReasoningEffort: XiaomiMimoReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: XiaomiMimoImageDetail) => base.update({ imageDetail }, 'vision'),
    setRegion: (region: XiaomiMimoRegion) => base.update({ region }, 'region'),
  }
}
