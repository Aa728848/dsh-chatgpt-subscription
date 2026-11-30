import { GROK_PROVIDER_NAME, GROK_ROUTE_PREFIX } from '../../../shared/grok-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(GROK_ROUTE_PREFIX, GROK_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
