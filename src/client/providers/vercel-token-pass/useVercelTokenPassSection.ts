import { useCallback } from 'react'
import type {
  VercelTokenPassCacheStatsDto,
  VercelTokenPassCatalogRefreshDto,
  VercelTokenPassConnectionDto,
  VercelTokenPassImageDetail,
  VercelTokenPassReasoningEffort,
  VercelTokenPassSettingsUpdateDto,
  VercelTokenPassStatusDto,
} from '../../../shared/vercel-token-pass-contracts.ts'
import { apiKeyCacheHitRatio, useApiKeyLineSection } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface VercelTokenPassSectionProps { onModelChange?: () => void }

/** Cache writes count toward the denominator but never as hits; an empty denominator is unknown. */
export function vercelTokenPassCacheHitRatio(stats: VercelTokenPassCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function useVercelTokenPassSection({ onModelChange }: VercelTokenPassSectionProps = {}) {
  const base = useApiKeyLineSection<VercelTokenPassStatusDto, VercelTokenPassSettingsUpdateDto, VercelTokenPassConnectionDto>({
    api,
    onModelChange,
  })

  // The public model listing needs no key, so a refresh is offered before one is saved.
  const refreshCatalog = useCallback(async () => {
    await base.runAction('catalog', async () => {
      const result = await api.post<VercelTokenPassCatalogRefreshDto>('/catalog/refresh', {})
      await base.loadStatus(true)
      if (result.changed) onModelChange?.()
    })
  }, [base.loadStatus, base.runAction, onModelChange])

  return {
    ...base.view,
    refreshCatalog,
    setDefaultEffort: (defaultReasoningEffort: VercelTokenPassReasoningEffort | null) => base.update({ defaultReasoningEffort }, 'effort'),
    setImageDetail: (imageDetail: VercelTokenPassImageDetail) => base.update({ imageDetail }, 'vision'),
    setCacheEnabled: (cacheEnabled: boolean) => base.update({ cacheEnabled }, 'cache-markers'),
  }
}
