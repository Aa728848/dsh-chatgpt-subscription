import { QIANFAN_TOKEN_PLAN_PROVIDER_NAME, QIANFAN_TOKEN_PLAN_ROUTE_PREFIX } from '../../../shared/qianfan-token-plan-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(QIANFAN_TOKEN_PLAN_ROUTE_PREFIX, QIANFAN_TOKEN_PLAN_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
