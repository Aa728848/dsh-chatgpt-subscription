import { OPENCODE_ZEN_PROVIDER_NAME, OPENCODE_ZEN_ROUTE_PREFIX } from '../../../shared/opencode-zen-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(OPENCODE_ZEN_ROUTE_PREFIX, OPENCODE_ZEN_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
