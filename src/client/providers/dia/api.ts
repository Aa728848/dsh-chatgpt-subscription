import { DIA_PROVIDER_NAME, DIA_ROUTE_PREFIX } from '../../../shared/dia-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(DIA_ROUTE_PREFIX, DIA_PROVIDER_NAME)
export const get = api.get
export const post = api.post
export const request = api.request
export const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)