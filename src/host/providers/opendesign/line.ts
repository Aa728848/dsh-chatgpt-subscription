import os from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { claimProviderRoute, type ProviderRouteClaim } from '../../common/provider-route.ts'
import { catalogTotal } from '../../common/catalog-snapshot.ts'
import { isModelServed } from './catalog.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import { OpenDesignAccountPool } from './account-pool.ts'
import { OpenDesignAdapter } from './adapter.ts'
import { OpenDesignLoginManager } from './oauth.ts'
import { getOpenDesignWebStatus, registerOpenDesignRoutes, OPENDESIGN_ROUTES } from './routes.ts'
import { OpenDesignModelSettingsStore, type OpenDesignModelSettings } from './token-store.ts'
import { DEFAULT_MODELS, PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import type { HubSummarySource } from '../../infra/hub/hub-overview.ts'

export interface OpenDesignLineOptions {
  /** Proxy-aware fetch that routes and catalog syncs use. */
  fetchFn: typeof fetch
  /** Controlled/diagnostic fetch that live adapter chat streams use; defaults to fetchFn. */
  modelFetchFn?: typeof fetch
  /** Durable attachment service, for image input. */
  attachments?: Pick<AttachmentStore, 'readImage' | 'readImageRequest'>
}

export interface OpenDesignLine {
  adapter: OpenDesignAdapter
  modelSettings: OpenDesignModelSettingsStore
  accountPool: OpenDesignAccountPool
  login: OpenDesignLoginManager
  claim: ProviderRouteClaim
  disposeRoutes: () => void
  /** Owner overview card source, read from local snapshots only. */
  hubSource: HubSummarySource
  /** Release every registration this line made. */
  dispose(): void
}

/** Every id the line knows: the shipped table plus the synced live catalog. */
export function openDesignKnownModelIds(settings: OpenDesignModelSettings): string[] {
  const ids = new Set<string>(DEFAULT_MODELS)
  for (const model of settings.catalogModels) ids.add(model.id)
  return [...ids]
}

/** The one visibility rule, read by the adapter, status route and hub card. Apply the hidden
 * list, then the tick list (`null` means all, `[]` means none), then the measured plan: ids
 * absent from the last successful scan are hidden unless force-shown. `servedModelIds ===
 * null` means unmeasured, not denied. */
export function openDesignVisibleModelIds(settings: OpenDesignModelSettings): string[] {
  const hidden = new Set(settings.hiddenModels)
  const enabled = settings.enabledModelIds === null ? null : new Set(settings.enabledModelIds)
  const forced = new Set(settings.forceVisibleModels)
  return openDesignKnownModelIds(settings).filter((id) => (
    !hidden.has(id)
    && (enabled === null || enabled.has(id))
    && (isModelServed(id, settings.servedModelIds) || forced.has(id))
  ))
}

/**
 * Build the line.
 * @param ctx - host plugin context (owns `llm` and `webServer`).
 * @param options - the proxy-aware fetch and the attachment reader.
 */
export function createOpenDesignLine(ctx: Context, options: OpenDesignLineOptions): OpenDesignLine {
  const modelSettings = new OpenDesignModelSettingsStore()
  const accountPool = new OpenDesignAccountPool()

  const adapter = new OpenDesignAdapter(modelSettings, {
    fetchFn: options.modelFetchFn ?? options.fetchFn,
    ...(options.attachments === undefined ? {} : { attachments: options.attachments as AttachmentImageReader }),
    accountPool,
  })

  const claim = claimProviderRoute(ctx, {
    providerId: PROVIDER_ID,
    label: PROVIDER_NAME,
    adapter,
  })

  // Device-authorization sign-in. The card drives polling through the route;
  // this object owns the pending authorization and completes the account add.
  const login = new OpenDesignLoginManager({
    fetchFn: options.fetchFn,
    host: () => {
      try {
        return os.hostname() || 'unknown-host'
      } catch {
        return 'unknown-host'
      }
    },
    onLogin: async (credentials) => {
      await accountPool.addAccount(
        credentials,
        credentials.user?.name ?? credentials.user?.email,
      )
    },
    logger: ctx.logger,
  })

  // Registered unconditionally: the card is how a user adds their first key, so
  // gating it on winning the route would leave a contested id unconfigurable.
  const disposeRoutes = registerOpenDesignRoutes(ctx, {
    settings: modelSettings,
    accountPool,
    fetchFn: options.fetchFn,
    login,
    serving: () => claim.serving(),
    conflict: () => claim.conflict(),
  })

  const hubSource: HubSummarySource = {
    id: 'opendesign',
    providerId: PROVIDER_ID,
    canToggle: true,
    read: async () => {
      const settings = await modelSettings.read().catch(() => modelSettings.status())
      const accounts = await accountPool.listAccounts().catch(() => [])
      const known = openDesignKnownModelIds(settings)
      const visible = openDesignVisibleModelIds(settings)
      return {
        enabled: settings.enabled,
        accountCount: accounts.length,
        authenticated: accounts.some((account) => (
          (account.authStatus === undefined || account.authStatus === 'ok')
          && (account.cooldownUntil === undefined || account.cooldownUntil <= Date.now())
        )),
        enabledModelCount: visible.length,
        totalModelCount: catalogTotal(known.length),
      }
    },
  }

  return {
    adapter,
    modelSettings,
    accountPool,
    login,
    claim,
    disposeRoutes,
    hubSource,
    dispose: () => {
      login.dispose()
      disposeRoutes()
      claim.dispose()
    },
  }
}

export { OPENDESIGN_ROUTES }
