import { XIAOMI_MIMO_PROVIDER_NAME, XIAOMI_MIMO_ROUTE_PREFIX } from '../../../shared/xiaomi-mimo-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(XIAOMI_MIMO_ROUTE_PREFIX, XIAOMI_MIMO_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
