import { COMPOSIO_PROVIDER_NAME, COMPOSIO_ROUTE_PREFIX } from '../../../shared/composio-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(COMPOSIO_ROUTE_PREFIX, COMPOSIO_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
