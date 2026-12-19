import { VERCEL_TOKEN_PASS_PROVIDER_NAME, VERCEL_TOKEN_PASS_ROUTE_PREFIX } from '../../../shared/vercel-token-pass-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(VERCEL_TOKEN_PASS_ROUTE_PREFIX, VERCEL_TOKEN_PASS_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
