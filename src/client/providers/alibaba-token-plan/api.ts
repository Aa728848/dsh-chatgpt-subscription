import { ALIBABA_TOKEN_PLAN_PROVIDER_NAME, ALIBABA_TOKEN_PLAN_ROUTE_PREFIX } from '../../../shared/alibaba-token-plan-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(ALIBABA_TOKEN_PLAN_ROUTE_PREFIX, ALIBABA_TOKEN_PLAN_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
