import { GLM_CODING_PLAN_PROVIDER_NAME, GLM_CODING_PLAN_ROUTE_PREFIX } from '../../../shared/glm-coding-plan-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

/** The route table is the contract with the host routes; a mismatch becomes a runtime 404, so this is the single client copy.
 * `/adopt` and `/connection/test` return bare DTOs; every other route uses the shared `{ ok, value }` envelope that `createLineApi` unwraps.
 */
const api = createLineApi(GLM_CODING_PLAN_ROUTE_PREFIX, GLM_CODING_PLAN_PROVIDER_NAME)

export const get = api.get
export const post = api.post

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
