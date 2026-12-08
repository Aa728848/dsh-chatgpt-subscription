import { useCallback } from 'react'
import type {
  LongcatCacheStatsDto,
  LongcatCatalogRefreshDto,
  LongcatConnectionDto,
  LongcatImageDetail,
  LongcatReasoningEffort,
  LongcatSettingsUpdateDto,
  LongcatStatusDto,
} from '../../../shared/longcat-contracts.ts'
import { apiKeyCacheHitRatio, useApiKeyLineSection } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface LongcatSectionProps { onModelChange?: () => void }

export function longcatCacheHitRatio(stats: LongcatCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function useLongcatSection({ onModelChange }: LongcatSectionProps = {}) {
  const base = useApiKeyLineSection<LongcatStatusDto, LongcatSettingsUpdateDto, LongcatConnectionDto>({
    api,
    onModelChange,
  })

  const refreshCatalog = useCallback(async () => {
    await base.runAction('catalog', async () => {
      const result = await api.post<LongcatCatalogRefreshDto>('/catalog/refresh', {})
      await base.loadStatus(true)
      if (result.changed) onModelChange?.()
    })
  }, [base.loadStatus, base.runAction, onModelChange])

  return {
    ...base.view,
    refreshCatalog,
    setDefaultEffort: (defaultReasoningEffort: LongcatReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: LongcatImageDetail) => base.update({ imageDetail }, 'vision'),
  }
}
