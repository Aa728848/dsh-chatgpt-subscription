import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { ComposioConnectionDto, ComposioSettingsUpdateDto, ComposioStatusDto } from '../../../shared/composio-contracts.ts'
import { useApiKeyLineSection } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface ComposioSectionProps { onModelChange?: () => void }

export function useComposioSection({ onModelChange }: ComposioSectionProps = {}) {
  const base = useApiKeyLineSection<ComposioStatusDto, ComposioSettingsUpdateDto, ComposioConnectionDto>({
    api, onModelChange,
    saveKeyMethod: 'POST',
    saveKeyPath: '/accounts/import',
    buildSaveKeyBody: apiKey => ({ input: apiKey }),
  })
  const accountAction = async (action: 'set-primary' | 'delete' | 'clear-cooldown' | 'relogin', accountId: string) => {
    await base.runAction('account:' + action, async () => {
      const next = await api.post<ComposioStatusDto>('/accounts', { action, accountId })
      base.adopt(next)
    })
  }
  const setRotationStrategy = async (strategy: AccountRotationStrategy) => {
    await base.runAction('strategy', async () => {
      const next = await api.post<ComposioStatusDto>('/accounts', { action: 'strategy', strategy })
      base.adopt(next)
    })
  }
  return {
    ...base.view,
    setDefaultEffort: (defaultReasoningEffort: ComposioStatusDto['defaultReasoningEffort']) => base.update({ defaultReasoningEffort }, 'effort'),
    accountAction,
    setRotationStrategy,
  }
}
