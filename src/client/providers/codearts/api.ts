import { CODEARTS_PROVIDER_NAME, CODEARTS_ROUTE_PREFIX } from '../../../shared/codearts-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(CODEARTS_ROUTE_PREFIX, CODEARTS_PROVIDER_NAME)

export const get = api.get
export const post = api.post
export const request = api.request
export function messageOf(cause: unknown): string { return cause instanceof Error ? cause.message : String(cause) }
