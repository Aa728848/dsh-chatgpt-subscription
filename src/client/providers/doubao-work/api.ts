/** One typed reader for the frozen Doubao Work control-plane prefix. */
import { createLineApi } from '../../common/line-api.ts'
import {
  DOUBAO_WORK_PROVIDER_NAME,
  DOUBAO_WORK_ROUTE_PREFIX,
} from '../../../shared/doubao-work-contracts.ts'

export const doubaoWorkApi = createLineApi(DOUBAO_WORK_ROUTE_PREFIX, DOUBAO_WORK_PROVIDER_NAME)
