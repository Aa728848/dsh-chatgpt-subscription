import { createLineApi } from '../../common/line-api.ts'
import {
  CLINE_PASS_ROUTE_PREFIX,
  type ClinePassAccountAction,
  type ClinePassAuthResult,
  type ClinePassCatalogAddResultDto,
  type ClinePassCatalogSearchItemDto,
  type ClinePassHistoryRowDto,
  type ClinePassLoginFlowDto,
  type ClinePassSettingsUpdateDto,
  type ClinePassTestResultDto,
  type ClinePassUsageDto,
  type ClinePassWebStatus,
} from '../../../shared/cline-pass-contracts.ts'

const api = createLineApi(CLINE_PASS_ROUTE_PREFIX, 'Cline Pass')

/** One gateway-catalog search hit, as the card renders it. */
export type ClinePassCatalogSearchItem = ClinePassCatalogSearchItemDto

/** Whether the host is refreshing the quota behind this answer. Every caller only ever compares it
 * to `true`, so "absent" and "false" read the same — nothing is in flight — and a stale host
 * degrades to plain polling instead of crashing.
 */
export function quotaRefreshingOf(status: ClinePassWebStatus): boolean {
  return status.quotaRefreshing === true
}

export class ClinePassApi {
  /** One status read. `refresh` is the forced path — the same POST /usage the card's own button
   * drives — and the host answers it with `{ usage, status }`; only the status half is returned,
   * because every caller renders a status card rather than the raw quota payload.
   */
  status(refresh = false): Promise<ClinePassWebStatus> {
    if (!refresh) return api.get<ClinePassWebStatus>('/status')
    return api
      .post<{ usage: ClinePassUsageDto; status: ClinePassWebStatus }>('/usage', {})
      .then((outcome) => outcome.status)
  }

  updateSettings(patch: ClinePassSettingsUpdateDto): Promise<ClinePassWebStatus> {
    return api.post('/settings', patch).then(() => this.status())
  }

  accountAction(
    action: ClinePassAccountAction,
    body: { accountId?: string; alias?: string; strategy?: string; apiKey?: string; baseURL?: string } = {},
  ): Promise<ClinePassWebStatus> {
    return api.post<ClinePassWebStatus>('/accounts', { action, ...body })
  }

  testKey(body: { apiKey?: string; accountId?: string; baseURL?: string }): Promise<ClinePassAuthResult> {
    return api.post<ClinePassAuthResult>('/accounts', { action: 'test', ...body })
  }

  /** Start the Cline device-code sign-in. */
  startLogin(): Promise<ClinePassLoginFlowDto> {
    return api.post<ClinePassLoginFlowDto>('/login/start', {})
  }

  loginStatus(id: string): Promise<ClinePassLoginFlowDto> {
    return api.get(`/login/status?id=${encodeURIComponent(id)}`)
  }

  cancelLogin(id: string): Promise<{ cancelled: boolean }> {
    return api.post<{ cancelled: boolean }>('/login/cancel', { id })
  }

  setEnabledModels(enabledModelIds: string[] | null): Promise<ClinePassWebStatus> {
    return api.post<ClinePassWebStatus>('/models', { enabledModelIds })
  }

  setContextWindow(model: string, contextWindow: number | null): Promise<ClinePassWebStatus> {
    return api.post<ClinePassWebStatus>('/models/context-window', { model, contextWindow })
  }

  test(model: string): Promise<{ result: ClinePassTestResultDto; status: ClinePassWebStatus }> {
    return api.post('/models/test', { model })
  }

  setVisibility(model: string, visible: boolean): Promise<ClinePassWebStatus> {
    return api.post<ClinePassWebStatus>('/models/visibility', { model, visible })
  }

  setVisibilityAll(mode: 'all' | 'none' | 'invert'): Promise<ClinePassWebStatus> {
    return api.post<ClinePassWebStatus>('/models/visibility-all', { mode })
  }

  refreshCatalog(): Promise<{ added: string[]; sources: string[]; status: ClinePassWebStatus }> {
    return api.post('/catalog/refresh', {})
  }

  searchCatalog(query: string): Promise<{ results: ClinePassCatalogSearchItem[] }> {
    return api.get('/catalog/search?q=' + encodeURIComponent(query))
  }

  /** Add one search hit. A marketplace id is billed against the Cline Credits balance, so the host
   * refuses it until the caller acknowledges that (`acknowledgeBilling`).
   */
  addCatalogModel(model: string, acknowledgeBilling = false): Promise<ClinePassCatalogAddResultDto> {
    return api.post('/catalog/add', acknowledgeBilling ? { model, acknowledgeBilling: true } : { model })
  }

  readUsage(): Promise<{ usage: ClinePassUsageDto; status: ClinePassWebStatus }> {
    return api.post('/usage', {})
  }

  history(limit = 25, model = ''): Promise<{ total: number; entries: ClinePassHistoryRowDto[] }> {
    const query = new URLSearchParams({ limit: String(limit), ...(model === '' ? {} : { model }) })
    return api.get('/history?' + query.toString())
  }
}
