/** These routes delegate to the shared line reader, so a host failure is reported exactly as its sibling lines report it.
 */
import {
  MINIMAX_CODE_ROUTE_PREFIX,
  type MinimaxCodeResetCardsDto,
  type MinimaxCodeResetResultDto,
} from '../../../shared/minimax-code-contracts.ts'
import { createLineApi } from '../../common/line-api.ts'

const api = createLineApi(MINIMAX_CODE_ROUTE_PREFIX, 'MiniMax Code')

export const request = api.request
export const get = api.get
export const post = api.post

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** The reset-card panel: the cards still held, plus the recent flow.
 * It uses the shared reader, so a host half missing the field answers with the reader's “restart DSH” sentence rather than a parse crash.
 */
export function fetchResetCards(): Promise<MinimaxCodeResetCardsDto> {
  return get<MinimaxCodeResetCardsDto>('/reset-cards')
}

/** Spend one card. The card's idempotency key is a field the service de-duplicates on, so letting
 * the browser supply one would let a client spend a card it never read. The body carries the
 * `cardId` and nothing else — deliberately.
 */
export function useResetCard(cardId: string): Promise<MinimaxCodeResetResultDto> {
  return post<MinimaxCodeResetResultDto>('/reset-cards/use', { cardId })
}
