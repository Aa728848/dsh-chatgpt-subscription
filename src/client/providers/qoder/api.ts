import { QODER_PROVIDER_NAME, QODER_ROUTE_PREFIX } from '../../../shared/qoder-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

/** Client route table for Qoder; the host mirror must match or calls fail with 404.
 * `/adopt` and `/connection/test` return bare DTOs; all other routes use the shared `{ ok, value }` envelope.
 * `/login/manual` is the only body carrying a secret; it stays in the request literal, never in URLs or logs.
 */
const api = createLineApi(QODER_ROUTE_PREFIX, QODER_PROVIDER_NAME)

export const get = api.get
export const post = api.post

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
