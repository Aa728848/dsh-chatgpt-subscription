import type { Context } from '@deepseek-ai/cordis'
import {
  COMPOSIO_HELPER_DEFAULT_MODEL,
  COMPOSIO_MIN_CONTEXT_WINDOW,
  COMPOSIO_PROVIDER_ID,
  COMPOSIO_ROUTE_PREFIX,
  type ComposioReasoningEffort,
  type ComposioStatusDto,
} from '../../../shared/composio-contracts.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import { t } from '../../common/i18n/index.ts'
import {
  readRequestJson, readRouteOption, requireSameOrigin, sendJson, sendMethodNotAllowed,
} from '../../common/route-http.ts'
import {
  parseBaseSettingsPatch,
  registerSingleKeyRoutes,
  type SingleKeyRouteOptions,
} from '../_openai-chat/routes.ts'
import { testComposioArenaConnection } from './arena-client.ts'
import { parseComposioCredentialBatch } from './credentials.ts'
import { ComposioAccountPool, composioPoolStatus } from './account-pool.ts'
import { catalogModelOptions, COMPOSIO_MODEL_CATALOG } from './model-catalog.ts'
import {
  ComposioCredentialStore,
  ComposioSettingsStore,
  parseComposioCredentials,
  type ComposioSettingsPatch,
} from './token-store.ts'

const KNOWN_MODEL_IDS = new Set(COMPOSIO_MODEL_CATALOG.map(model => model.id))
export interface ComposioRouteOptions extends SingleKeyRouteOptions {}

export async function getComposioWebStatus(
  store: ComposioCredentialStore,
  settingsStore: ComposioSettingsStore,
  options: ComposioRouteOptions = {},
  pool?: ComposioAccountPool,
): Promise<ComposioStatusDto> {
  const settings = await settingsStore.read()
  const [legacy, poolStatus] = await Promise.all([
    pool === undefined ? store.read().catch(() => null) : Promise.resolve(null),
    composioPoolStatus(pool),
  ])
  const authenticated = pool === undefined ? legacy !== null : poolStatus.accounts.length > 0
  return {
    providerId: COMPOSIO_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated,
    hasCredentials: authenticated,
    storagePath: pool === undefined ? store.path() : pool.path(),
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
    quotaSupported: false,
    experimental: true,
    helperDefaultModel: COMPOSIO_HELPER_DEFAULT_MODEL,
    accounts: poolStatus.accounts,
    ...(poolStatus.activeAccountId === undefined ? {} : { activeAccountId: poolStatus.activeAccountId }),
    rotationStrategy: poolStatus.rotationStrategy,
    poolInstalled: poolStatus.poolInstalled,
  }
}

const REASONING_EFFORTS = new Set<ComposioReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const isComposioReasoningEffort = (value: unknown): value is ComposioReasoningEffort => typeof value === 'string' && REASONING_EFFORTS.has(value as ComposioReasoningEffort)
const ROTATION_STRATEGIES = new Set<AccountRotationStrategy>(['sequential', 'round-robin', 'sticky'])

export function parseComposioSettingsPatch(body: Record<string, unknown>): ComposioSettingsPatch {
  const patch = parseBaseSettingsPatch(body, {
    knownModelIds: () => KNOWN_MODEL_IDS,
    isReasoningEffort: isComposioReasoningEffort,
    invalidReasoningError: 'Composio Arena returned an invalid reasoning effort',
    isImageDetail: (value): value is 'auto' => value === 'auto',
  }) as ComposioSettingsPatch
  for (const value of Object.values(patch.contextWindowOverrides ?? {})) {
    if (value !== null && value < COMPOSIO_MIN_CONTEXT_WINDOW) {
      throw new Error('context window override must leave room for the local output reservation and input margin (minimum ' + COMPOSIO_MIN_CONTEXT_WINDOW + ' tokens)')
    }
  }
  return patch
}

async function testConnection(
  store: ComposioCredentialStore,
  pool: ComposioAccountPool | undefined,
  fetchFn: typeof fetch,
) {
  if (pool === undefined) return testComposioArenaConnection(store, fetchFn)
  try {
    const selected = await pool.getCredentialAccount(fetchFn)
    return await testComposioArenaConnection({ read: async () => ({ apiKey: selected.credentials.apiKey }) }, fetchFn)
  } catch (error) {
    return {
      connected: false, latencyMs: 0, model: null, checkedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function accountIdFromBody(body: Record<string, unknown>): string {
  const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
  if (accountId === '') throw new Error('accountId is required')
  return accountId
}

/** Route table mirrored by src/client/providers/composio/api.ts. */
export function registerComposioRoutes(
  ctx: Context,
  store: ComposioCredentialStore,
  settingsStore: ComposioSettingsStore,
  options: ComposioRouteOptions = {},
  pool?: ComposioAccountPool,
): () => void {
  const getStatus = () => getComposioWebStatus(store, settingsStore, options, pool)
  const routeStore = {
    read: async () => pool === undefined
      ? store.read()
      : (await pool.getCredentialAccount().catch(() => null))?.credentials ?? null,
    write: async (credentials: Parameters<ComposioCredentialStore['write']>[0]) => {
      if (pool === undefined) await store.write(credentials)
      else await pool.addAccount(credentials)
    },
    delete: async () => {
      if (pool === undefined) await store.delete()
      else await pool.clearAccounts()
    },
  }
  return registerSingleKeyRoutes(ctx, {
    prefix: COMPOSIO_ROUTE_PREFIX,
    store: routeStore,
    settingsStore,
    getStatus,
    resetCacheStats: () => {},
    invalidApiKeyError: () => 'Paste the exported Dashboard request headers or the saved session JSON.',
    maxCredentialLength: 128 * 1024,
    buildCredentials: apiKey => parseComposioCredentials({ apiKey, authenticatedAt: Date.now() }),
    parseSettingsPatch: parseComposioSettingsPatch,
    testConnection: () => testConnection(store, pool, options.fetchFn ?? fetch),
    extraRoute: async (subpath, method, request, response) => {
      if (subpath === 'accounts/import') {
        if (method !== 'POST') { sendMethodNotAllowed(response); return true }
        if (!requireSameOrigin(request, response)) return true
        if (pool === undefined) throw new Error('Composio account pool is not installed')
        const body = await readRequestJson(request, 600 * 1024)
        const input = typeof body.input === 'string' ? body.input : typeof body.apiKey === 'string' ? body.apiKey : ''
        if (input.trim() === '') throw new Error('Paste one account or a JSON array of accounts.')
        await pool.addAccounts(parseComposioCredentialBatch(input))
        ctx.emit?.('llm/adapters-updated')
        sendJson(response, 200, { ok: true, value: await getStatus() })
        return true
      }
      if (subpath !== 'accounts') return false
      if (method !== 'POST') { sendMethodNotAllowed(response); return true }
      if (!requireSameOrigin(request, response)) return true
      if (pool === undefined) throw new Error('Composio account pool is not installed')
      const body = await readRequestJson(request)
      const action = typeof body.action === 'string' ? body.action : ''
      if (action === 'strategy') {
        const strategy = body.strategy as AccountRotationStrategy
        if (!ROTATION_STRATEGIES.has(strategy)) throw new Error('invalid rotation strategy')
        await pool.setStrategy(strategy)
      } else {
        const accountId = accountIdFromBody(body)
        if (action === 'set-primary') await pool.setPrimary(accountId)
        else if (action === 'delete') await pool.deleteAccount(accountId)
        else if (action === 'clear-cooldown') await pool.clearCooldown(accountId)
        else if (action === 'relogin') await pool.clearAuthFailed(accountId)
        else throw new Error('unsupported account action')
      }
      ctx.emit?.('llm/adapters-updated')
      sendJson(response, 200, { ok: true, value: await getStatus() })
      return true
    },
  })
}
