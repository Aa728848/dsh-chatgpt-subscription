import type { ComposioConnectionDto, ComposioSettingsUpdateDto, ComposioStatusDto } from '../../../shared/composio-contracts.ts'
import { useApiKeyLineSection } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface ComposioSectionProps { onModelChange?: () => void }

export function useComposioSection({ onModelChange }: ComposioSectionProps = {}) {
  const base = useApiKeyLineSection<ComposioStatusDto, ComposioSettingsUpdateDto, ComposioConnectionDto>({ api, onModelChange })
  return {
    ...base.view,
    setDefaultEffort: (defaultReasoningEffort: ComposioStatusDto['defaultReasoningEffort']) => base.update({ defaultReasoningEffort }, 'effort'),
  }
}
