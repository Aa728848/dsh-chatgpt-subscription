import { VOLCENGINE_ARK_PROVIDER_NAME, VOLCENGINE_ARK_ROUTE_PREFIX } from '../../../shared/volcengine-ark-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(VOLCENGINE_ARK_ROUTE_PREFIX, VOLCENGINE_ARK_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
