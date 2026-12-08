import type { OllamaWebStatus } from '../../../shared/ollama-contracts.ts'
import { createStrictEnvelopeApi } from '../../common/line-api.ts'

const api = createStrictEnvelopeApi('/ollama/api', 'Ollama')

export class OllamaApi {
  status(): Promise<OllamaWebStatus> {
    return api.get<OllamaWebStatus>('/status')
  }

  accountAction(
    action: 'add' | 'set-primary' | 'set-alias' | 'delete' | 'clear-cooldown' | 'strategy',
    body: { accountId?: string; alias?: string; strategy?: string; apiKey?: string } = {},
  ): Promise<OllamaWebStatus> {
    return api.post<OllamaWebStatus>('/accounts', { action, ...body })
  }

  refreshCatalog(): Promise<{ models: unknown[] }> {
    return api.post('/catalog/refresh', {})
  }

  /** `null` is an explicit "do not specify" setting, so it is always serialized. */
  setDefaultReasoningEffort(effort: string | null): Promise<OllamaWebStatus> {
    return api.post<unknown>('/settings', { defaultReasoningEffort: effort })
      .then(() => this.status())
  }

  setEnabledModels(enabledModelIds: string[] | null): Promise<{ enabledModelIds: string[] | null }> {
    return api.post('/models', { enabledModelIds })
  }
}
