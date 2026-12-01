import { TENCENT_TOKENHUB_PROVIDER_NAME, TENCENT_TOKENHUB_ROUTE_PREFIX } from '../../../shared/tencent-tokenhub-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(TENCENT_TOKENHUB_ROUTE_PREFIX, TENCENT_TOKENHUB_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)
