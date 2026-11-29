import { COPILOT_PROVIDER_NAME, COPILOT_ROUTE_PREFIX } from '../../../shared/copilot-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(COPILOT_ROUTE_PREFIX, COPILOT_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
