/** One typed reader for the frozen Doubao Work control-plane prefix. */
import { createLineApi } from '../../common/line-api.ts'
import {
  DOUBAO_WORK_BROWSER_COOKIE_ROUTES,
  DOUBAO_WORK_PROVIDER_NAME,
  DOUBAO_WORK_ROUTE_PREFIX,
  type DoubaoWorkBrowserCookieCandidatesDto,
  type DoubaoWorkBrowserCookieImportResultDto,
} from '../../../shared/doubao-work-contracts.ts'

export const doubaoWorkApi = createLineApi(DOUBAO_WORK_ROUTE_PREFIX, DOUBAO_WORK_PROVIDER_NAME)

export function listDoubaoWorkBrowserCookieCandidates(): Promise<DoubaoWorkBrowserCookieCandidatesDto> {
  return doubaoWorkApi.get<DoubaoWorkBrowserCookieCandidatesDto>(`/${DOUBAO_WORK_BROWSER_COOKIE_ROUTES.candidates}`)
}

/** Candidate ids are opaque host selection tokens; callers never construct or parse them. */
export function importDoubaoWorkBrowserCookie(candidateId: string): Promise<DoubaoWorkBrowserCookieImportResultDto> {
  return doubaoWorkApi.post<DoubaoWorkBrowserCookieImportResultDto>(`/${DOUBAO_WORK_BROWSER_COOKIE_ROUTES.import}`, { candidateId })
}
