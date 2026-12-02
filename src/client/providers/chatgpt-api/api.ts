import { CHATGPT_API_PROVIDER_NAME, CHATGPT_API_ROUTE_PREFIX } from '../../../shared/chatgpt-api-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

/** Client half of the route table; the host keeps the mirror. */
export const CHATGPT_API_CLIENT_ROUTES = {
  status: '/status',
  settings: '/settings',
  accounts: '/accounts',
  test: '/test',
  catalogRefresh: '/catalog/refresh',
} as const

const api = createLineApi(CHATGPT_API_ROUTE_PREFIX, CHATGPT_API_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
