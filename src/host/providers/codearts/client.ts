/** Explicit, user-triggered CodeArts connectivity check. */
import type { CodeartsConnectionDto } from '../../../shared/codearts-contracts.ts'
import type { CodeartsAccountPool } from './account-pool.ts'
import { fetchSignedCodearts } from './http.ts'
import { CODEARTS_MODEL_BUILTIN_PATH, CODEARTS_SNAP_HOST } from './types.ts'

export async function testCodeartsConnection(
  pool: CodeartsAccountPool, fetchFn: typeof fetch = fetch,
): Promise<CodeartsConnectionDto> {
  const startedAt = Date.now()
  try {
    const { credentials } = await pool.getQuotaReadTarget(fetchFn)
    const response = await fetchSignedCodearts(credentials, CODEARTS_SNAP_HOST + CODEARTS_MODEL_BUILTIN_PATH, {
      fetchFn, headers: { 'Agent-Type': 'PromptCenter' },
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error('HTTP ' + response.status + ' ' + detail.slice(0, 300))
    }
    return { connected: true, latencyMs: Date.now() - startedAt, model: null, checkedAt: Date.now() }
  } catch (error) {
    return {
      connected: false, latencyMs: Date.now() - startedAt, model: null, checkedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

