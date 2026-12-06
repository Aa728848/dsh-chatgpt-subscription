import { ROUTE_PREFIX } from '../compat.ts'

export const HUB_OVERVIEW_PATH = `${ROUTE_PREFIX}/hub/overview` as const

export interface HubProviderSummaryDto {
  id: string
  providerId: string
  /** Ollama 没有开关（密钥线路始终可服务），卡片不渲染冻结开关。 */
  canToggle: boolean
  enabled: boolean
  accountCount: number
  authenticated: boolean
  /** 模型数仅在本地可确定时给出；仅上游有目录的线路返回 null，不猜。 */
  enabledModelCount: number | null
  totalModelCount: number | null
  accountHint?: string
  modelIds?: readonly string[]
  error?: boolean
}

export interface HubOverviewDto {
  providers: HubProviderSummaryDto[]
}
