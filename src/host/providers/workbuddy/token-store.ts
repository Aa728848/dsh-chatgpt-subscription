import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import type {
  WorkBuddyCheckinSettings,
  WorkBuddyFeatureSettings,
  WorkBuddyModelRule,
  WorkBuddyModelProtocol,
  WorkBuddyReasoningEffort,
  WorkBuddyRegion,
} from '../../../shared/workbuddy-contracts.ts'
import {
  DEFAULT_WORKBUDDY_FEATURES,
  WORKBUDDY_REASONING_EFFORTS,
  WORKBUDDY_PROTOCOLS,
  normalizeWorkBuddyFeatures,
} from '../../../shared/workbuddy-contracts.ts'
import {
  mergeAccountProtocolOverrides,
  parseAccountProtocolOverrides,
  parseProtocolMode,
  type AccountProtocolMode,
  type ProtocolMode,
} from '../../../shared/protocol-preference.ts'
import { dshHomeDir } from '../../common/home.ts'
import { createRegisteredPreferenceStore } from '../../common/settings-compat.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { DEFAULT_VISIBLE_MODEL_IDS } from './model-catalog.ts'
import { withResolvedIdentity } from './identity.ts'
import {
  DEFAULT_GUARDRAILS,
  normalizeGuardrails,
  type WorkBuddyGuardrails,
} from './guardrails.ts'
import {
  DEFAULT_OUTBOUND_SETTING,
  LEGACY_OUTBOUND_IDENTITY_VERSION,
  OUTBOUND_IDENTITY_VERSION,
  migrateOutboundSettingDocument,
  normalizeOutboundSetting,
  type WorkBuddyOutboundProduct,
  type WorkBuddyOutboundSetting,
} from './outbound-identity.ts'
import { normalizeWorkBuddyModelRules } from './model-rules.ts'
import {
  AtRestError,
  activeAtRestKey,
  deriveKeyId,
  isSealedValue,
  openSealedField,
  parseKeyText,
  setActiveAtRestKey,
  verifyKeyAgainstKeyBlob,
} from './atrest.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  createPlatformCredentialStore,
  describePlatformCredentialPath,
  serializePathOperation,
} from '../../infra/storage/platform-token-store.ts'
import {
  DEFAULT_DOMAIN,
  backendForDomain,
  isIntlDomain,
  isUncertainRefreshError,
  regionForDomain,
} from './types.ts'

export const WORKBUDDY_PREFERENCES_NAMESPACE = 'dsh-workbuddy'

export type { WorkBuddyReasoningEffort }

/** Runtime membership test for one stored effort value. */
function isReasoningEffort(value: unknown): value is WorkBuddyReasoningEffort {
  return typeof value === 'string' && (WORKBUDDY_REASONING_EFFORTS as readonly string[]).includes(value)
}

/**
 * One WorkBuddy credential, parsed from a CodeBuddy desktop `*.info` file.
 *
 * These files are the IDE's own credential store, not this plugin's: the plugin
 * reads them so a user who is already signed in to the IDE needs no second
 * login. The desktop client remains the sole owner of its rotating tokens: the
 * plugin follows new generations from disk but never refreshes or writes them back.
 */
export interface WorkBuddyCredentials {
  /** Bearer token for the chat and billing APIs. Host-only. */
  accessToken: string
  /** Rotating refresh token. Host-only. */
  refreshToken: string
  /** Unix milliseconds the access token stops being valid. */
  expiresAt: number
  /** Region the account belongs to; decides which backend serves it. */
  region: WorkBuddyRegion
  /** Auth domain recorded in the file, e.g. `copilot.tencent.com`. */
  domain: string
  /** Backend base URL derived from {@link domain}. */
  backend: string
  uid?: string
  nickname?: string
  uin?: string
  accountType?: string
  enterpriseId?: string
  /**
   * Stable public key for selecting an account without exposing a token or tying the preference to a timestamped snapshot filename. The chain is uid → uin → nickname → domain, and the reason it is safe is
   * **ordering**: {@link withResolvedIdentity} settles a credential's uid from its own token before any id is derived, so a real sign-in and the IDE's file for the same account both reach the uid branch and
   * agree. The nickname rung is only reached by a token whose claims cannot be read at all, and keeping it there is what stops two such accounts in one region from collapsing onto the shared deployment key
   * below it. A nickname must therefore never be the *first* rung: that is what split one account into two pool rows, because the browser-login response states the display name while the IDE's file states the
   * uid. Likewise the uid must be settled *before* the id is minted, which is why the heal runs inside the credential parsers and the pool's own account creation.
   */
  sourceFile: string
  /** File modification time when it was read, so a stale cache is detectable. */
  sourceMtimeMs: number
  /** Which store owns the secret; only managed credentials may be deleted. */
  source: 'desktop' | 'managed'
  /** Client persona this sign-in was created with, so refresh and chat keep the same identity. */
  outboundProduct?: WorkBuddyOutboundProduct
  /**
   * Sealed token material, when the file holds `$wbEncrypted` envelopes.
   *
   * The desktop client writes `$wbEncrypted` envelopes, not plaintext tokens, so a
   * credential read from such a file has no usable `accessToken` until the
   * at-rest key opens these. They are kept verbatim here — never logged, never
   * sent anywhere — and resolved by {@link unsealCredentials}.
   */
  sealed?: { accessToken?: unknown; refreshToken?: unknown }
}

export interface WorkBuddyModelSettings {
  enabled?: boolean
  enabledModelIds: string[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: WorkBuddyReasoningEffort | null
  /** Stable account key selected by the user; null keeps automatic selection. */
  selectedAccountId: string | null
  /** Desktop accounts hidden from this plugin without deleting CodeBuddy files. */
  hiddenAccountIds: string[]
  /** Daily check-in scheduler preferences. */
  checkin: WorkBuddyCheckinSettings
  /**
   * Which outbound client identity requests present.
   *
   * `auto` assigns one product per account (stable for the account's life);
   * anything else pins it line-wide.
   */
  outboundIdentity: WorkBuddyOutboundSetting
  /**
   * Which `outboundIdentity` semantics this document was written under.
   *
   * Read, never guessed: a document without it predates the desktop default and
   * is migrated once by {@link migrateOutboundSettingDocument}. Writing the
   * marker is what makes that migration idempotent and what stops a later
   * explicit `cli` from being moved again.
   */
  outboundIdentityVersion: number
  /** Line-wide API protocol; `auto` follows the model and account region. */
  protocol: ProtocolMode<WorkBuddyModelProtocol>
  /** Per-account overrides merged by account id; `inherit` follows the line. */
  accountProtocols: Record<string, AccountProtocolMode<WorkBuddyModelProtocol>>
  /** Local quota guardrails; all-off by default. */
  guardrails: WorkBuddyGuardrails
  /** Optional automations and tools; all-off by default. */
  features: WorkBuddyFeatureSettings
  /** Account-scoped static model admission rules. */
  modelRules: WorkBuddyModelRule[]
  /** Prefer accounts with credits expiring today, after every existing hard exclusion. */
  preferExpiringCredits: boolean
}

export interface WorkBuddyPreferenceStore {
  /**
   * Resolve once the store has read whatever it was going to read. The file-backed store warms up
   * asynchronously, so `status()` answers from shipped defaults until that read settles. A caller that
   * acts on a preference at startup — the check-in scheduler signing in on boot — must await this first,
   * or it acts on the default instead of the user's choice. A register-backed store reads synchronously
   * and resolves immediately.
   */
  ready(): Promise<void>
  status(): WorkBuddyModelSettings
  update(patch: {
    enabled?: boolean
    enabledModelIds?: string[]
    /** `null` deletes one override and falls back to the catalog default. */
    contextWindowOverrides?: ContextWindowOverridePatch
    defaultReasoningEffort?: WorkBuddyReasoningEffort | null
    selectedAccountId?: string | null
    hiddenAccountIds?: string[]
    checkin?: Partial<WorkBuddyCheckinSettings>
    outboundIdentity?: WorkBuddyOutboundSetting
    protocol?: ProtocolMode<WorkBuddyModelProtocol>
    accountProtocols?: Readonly<Record<string, AccountProtocolMode<WorkBuddyModelProtocol>>>
    /** Internal cleanup when an account is deleted; never accepted from the settings route. */
    accountProtocolRemovals?: readonly string[]
    guardrails?: Partial<WorkBuddyGuardrails>
    features?: Partial<WorkBuddyFeatureSettings>
    modelRules?: WorkBuddyModelRule[]
    preferExpiringCredits?: boolean
  }): Promise<WorkBuddyModelSettings>
}

const DEFAULT_ENABLED_MODEL_IDS = [...DEFAULT_VISIBLE_MODEL_IDS]

/** Shipped check-in default: on. */
export const DEFAULT_CHECKIN_SETTINGS: WorkBuddyCheckinSettings = { enabled: true }

/**
 * Narrow an unknown stored/patched value into valid check-in settings.
 *
 * Documents written while the window was still configurable may carry
 * startHour/endHour; those keys are inert now and dropped on the next write.
 */
export function normalizeCheckinSettings(value: unknown): WorkBuddyCheckinSettings {
  if (!isRecord(value)) return { ...DEFAULT_CHECKIN_SETTINGS }
  return { enabled: value.enabled !== false }
}

/** Keep only protocols this line implements; legacy or malformed values fall back to automatic routing. */
function normalizeProtocol(value: unknown): ProtocolMode<WorkBuddyModelProtocol> {
  return parseProtocolMode(value, WORKBUDDY_PROTOCOLS) ?? 'auto'
}

/** Keep valid per-account modes; malformed entries are ignored one by one. */
function normalizeAccountProtocols(value: unknown): Record<string, AccountProtocolMode<WorkBuddyModelProtocol>> {
  return parseAccountProtocolOverrides(value, WORKBUDDY_PROTOCOLS)
}

/** Resolve an override through every id the account was addressable under; the current id always wins. */
export function workBuddyAccountProtocolMode(
  overrides: Readonly<Record<string, AccountProtocolMode<WorkBuddyModelProtocol>>>,
  credentials: Pick<WorkBuddyCredentials, 'region' | 'uid' | 'uin' | 'nickname' | 'domain'>,
  accountId?: string,
): AccountProtocolMode<WorkBuddyModelProtocol> | undefined {
  if (accountId !== undefined && Object.prototype.hasOwnProperty.call(overrides, accountId)) return overrides[accountId]
  for (const id of workBuddyAccountIdAliases(credentials)) {
    if (Object.prototype.hasOwnProperty.call(overrides, id)) return overrides[id]
  }
  return undefined
}

/**
 * Bind the model selection to the DSH settings document when the harness still
 * offers one, and to the JSON file beside it otherwise; a harness without the
 * register seam, or a headless test, reads that file back on boot.
 */
export function registerWorkBuddyPreferenceStore(
  settings?: unknown,
  fallbackStore = new FileModelSettingsStore(),
): WorkBuddyPreferenceStore {
  type RawScopeValue = WorkBuddyModelSettings & { enabled: boolean }
  const readStatus = (raw: unknown): WorkBuddyModelSettings => {
    const value = raw as RawScopeValue
    const outbound = migrateOutboundSettingDocument({
      outboundIdentity: value.outboundIdentity,
      outboundIdentityVersion: value.outboundIdentityVersion,
    })
    return {
      enabled: value.enabled !== false,
      enabledModelIds: value.enabledModelIds,
      contextWindowOverrides: value.contextWindowOverrides,
      defaultReasoningEffort: value.defaultReasoningEffort,
      selectedAccountId: value.selectedAccountId,
      hiddenAccountIds: value.hiddenAccountIds,
      checkin: normalizeCheckinSettings(value.checkin),
      outboundIdentity: outbound.outboundIdentity,
      outboundIdentityVersion: outbound.outboundIdentityVersion,
      protocol: normalizeProtocol(value.protocol),
      accountProtocols: normalizeAccountProtocols(value.accountProtocols),
      guardrails: normalizeGuardrails(value.guardrails),
      features: normalizeWorkBuddyFeatures(value.features),
      modelRules: normalizeWorkBuddyModelRules(value.modelRules),
      preferExpiringCredits: value.preferExpiringCredits === true,
    }
  }
  return createRegisteredPreferenceStore({
    settings,
    namespace: WORKBUDDY_PREFERENCES_NAMESPACE,
    fallbackStore,
    initialFallback: () => ({
      enabled: true,
      enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
      contextWindowOverrides: {},
      defaultReasoningEffort: null,
      selectedAccountId: null,
      hiddenAccountIds: [],
      checkin: { ...DEFAULT_CHECKIN_SETTINGS },
      outboundIdentity: DEFAULT_OUTBOUND_SETTING,
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
      protocol: 'auto',
      accountProtocols: {},
      guardrails: { ...DEFAULT_GUARDRAILS },
      features: { ...DEFAULT_WORKBUDDY_FEATURES },
      modelRules: [],
      preferExpiringCredits: false,
    }),
    schema: z.object({
      enabled: z.boolean().default(true),
      enabledModelIds: z.array(z.string()).default([...DEFAULT_ENABLED_MODEL_IDS]),
      contextWindowOverrides: z.dict(z.number()).default({}),
      defaultReasoningEffort: z
        .union([...WORKBUDDY_REASONING_EFFORTS.map((effort) => z.const(effort)), z.const(null)])
        .default(null),
      selectedAccountId: z.union([z.string(), z.const(null)]).default(null),
      hiddenAccountIds: z.array(z.string()).default([]),
      checkin: z.object({ enabled: z.boolean().default(true) }).default({ enabled: true }),
      outboundIdentity: z
        .union([z.const('auto'), z.const('cli'), z.const('workbuddy'), z.const('vscode')])
        .default(DEFAULT_OUTBOUND_SETTING),
      // Missing marker must read as pre-migration so stale documents migrate once.
      outboundIdentityVersion: z.number().default(LEGACY_OUTBOUND_IDENTITY_VERSION),
      // Persisted preferences are normalized on read; tolerant schema lets old invalid values fall back safely.
      protocol: z.any().default('auto'),
      accountProtocols: z.dict(z.any()).default({}),
      guardrails: z.object({
        reserveCredits: z.number().min(0).default(0),
        dailyTokens: z.number().min(0).default(0),
        modelDailyTokens: z.number().min(0).default(0),
        dailyCredits: z.number().min(0).default(0),
        quotaSkipPercent: z.number().min(0).max(100).default(0),
      }).default({ ...DEFAULT_GUARDRAILS }),
      features: z.object({
        streakRewards: z.boolean().default(false),
        makeupCards: z.boolean().default(false),
        growthTaskRewards: z.boolean().default(false),
        catTravel: z.boolean().default(false),
        welcomeGift: z.boolean().default(false),
        activityReport: z.boolean().default(false),
        webActivity: z.boolean().default(false),
        webTools: z.boolean().default(false),
        imageTool: z.boolean().default(false),
        videoTool: z.boolean().default(false),
      }).default({ ...DEFAULT_WORKBUDDY_FEATURES }),
      modelRules: z.array(z.any()).default([]),
      preferExpiringCredits: z.boolean().default(false),
    }),
    onReady: async (scope) => {
      const value = scope.get() as RawScopeValue
      const migrated = migrateOutboundSettingDocument({
        outboundIdentity: value.outboundIdentity,
        outboundIdentityVersion: value.outboundIdentityVersion,
      })
      if (!migrated.migrated) return
      await scope.update({
        ...value,
        outboundIdentity: migrated.outboundIdentity,
        outboundIdentityVersion: migrated.outboundIdentityVersion,
      })
    },
    readStatus,
    merge: (current, patch) => ({
      enabled: patch.enabled !== undefined ? patch.enabled : (current.enabled !== false),
      enabledModelIds: patch.enabledModelIds ?? current.enabledModelIds,
      contextWindowOverrides: patch.contextWindowOverrides
        ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
        : current.contextWindowOverrides,
      defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
        ? patch.defaultReasoningEffort
        : current.defaultReasoningEffort,
      selectedAccountId: patch.selectedAccountId !== undefined
        ? patch.selectedAccountId
        : current.selectedAccountId,
      hiddenAccountIds: patch.hiddenAccountIds ?? current.hiddenAccountIds,
      checkin: patch.checkin !== undefined
        ? normalizeCheckinSettings({ ...current.checkin, ...patch.checkin })
        : current.checkin,
      outboundIdentity: patch.outboundIdentity !== undefined
        ? normalizeOutboundSetting(patch.outboundIdentity)
        : current.outboundIdentity,
      // Stamp current marker on every write so an explicit choice is never re-migrated.
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
      protocol: patch.protocol !== undefined ? normalizeProtocol(patch.protocol) : normalizeProtocol(current.protocol),
      accountProtocols: (() => {
        const merged = mergeAccountProtocolOverrides(
          normalizeAccountProtocols(current.accountProtocols),
          patch.accountProtocols ?? {},
          WORKBUDDY_PROTOCOLS,
        )
        for (const accountId of patch.accountProtocolRemovals ?? []) delete merged[accountId]
        return merged
      })(),
      guardrails: patch.guardrails !== undefined
        ? normalizeGuardrails({ ...current.guardrails, ...patch.guardrails })
        : current.guardrails,
      features: patch.features !== undefined
        ? normalizeWorkBuddyFeatures({ ...current.features, ...patch.features })
        : normalizeWorkBuddyFeatures(current.features),
      modelRules: patch.modelRules ?? current.modelRules,
      preferExpiringCredits: patch.preferExpiringCredits ?? current.preferExpiringCredits,
    }),
  })
}

/**
 * Credential directory the CodeBuddy desktop client writes to.
 *
 * `CODEBUDDY_AUTH_DIR` overrides it, matching the environment variable the
 * official tooling honours, which is also what makes the scan testable without
 * touching a real profile.
 */
export function codeBuddyAuthDir(): string {
  const override = process.env.CODEBUDDY_AUTH_DIR?.trim()
  if (override) return override
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local')
    return path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  }
  const xdg = process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share')
  return path.join(xdg, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
}

/** Plugin settings file, used when no settings service is present. */
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'workbuddy-models.json')
}

/** Encrypted account pool for credentials added through this plugin. */
export function managedCredentialsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'workbuddy-accounts.json')
}

/** Platform-encrypted storage for the pasted at-rest key (never plaintext on disk). */
export function atRestKeyPath(): string {
  return path.join(dshHomeDir(), 'storages', 'workbuddy-atrest-key.json')
}

function createAtRestKeyBackend(filePath: string): CredentialStore<{ version: 1; keyHex: string }> {
  return createPlatformCredentialStore({
    filePath,
    service: 'dsh-workbuddy-atrest',
    parse: (value: unknown) => {
      const record = isRecord(value) ? value : {}
      return { version: 1 as const, keyHex: typeof record.keyHex === 'string' ? record.keyHex : '' }
    },
    unsupportedMessage: 'WorkBuddy encrypted key storage requires Windows, macOS, or Linux.',
  })
}

/**
 * Storage for the `$wbEncrypted` protector key. The key is the one secret that unlocks the desktop
 * client's tokens, so it goes through the same platform store the managed pool uses (DPAPI / Keychain
 * / Secret Service) and is installed into the process only after the client's own keyblob accepts it.
 * A pasted value that fails that check never displaces a working key.
 */
export class WorkBuddyAtRestKeyStore {
  private cached: Buffer | null = null

  constructor(
    private readonly filePath = atRestKeyPath(),
    private readonly backend: CredentialStore<{ version: 1; keyHex: string }> = createAtRestKeyBackend(filePath),
  ) {}

  /** Human-readable storage description, mirroring the managed pool's. */
  path(): string {
    return describePlatformCredentialPath(this.filePath, 'dsh-workbuddy-atrest')
  }

  /**
   * Load the stored key into the process.
   *
   * Called once at startup: the credential readers consult the module-level
   * slot, so a key that is only on disk would otherwise leave every sealed
   * account unreadable until something else triggered a load.
   */
  async load(): Promise<Buffer | null> {
    if (this.cached !== null) {
      setActiveAtRestKey(this.cached)
      return this.cached
    }
    const stored = await this.backend.load().catch(() => null)
    const hex = stored?.keyHex ?? ''
    if (!/^[0-9a-f]{64}$/i.test(hex)) {
      setActiveAtRestKey(null)
      return null
    }
    this.cached = Buffer.from(hex, 'hex')
    setActiveAtRestKey(this.cached)
    return this.cached
  }

  /** Validate and persist a pasted secret; returns the key id for display. */
  async adopt(text: string): Promise<string> {
    const key = parseKeyText(text)
    // Best-effort: throws only when a keyblob exists and disagrees, which is
    // exactly the typo case this check exists for.
    await verifyKeyAgainstKeyBlob(key)
    await this.backend.save({ version: 1, keyHex: key.toString('hex') })
    this.cached = key
    setActiveAtRestKey(key)
    return deriveKeyId(key)
  }

  /** Forget the key, both on disk and in this process. */
  async clear(): Promise<void> {
    this.cached = null
    setActiveAtRestKey(null)
    await this.backend.clear().catch(() => undefined)
  }
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Parse one CodeBuddy `*.info` payload.
 *
 * Only the fields this plugin needs are read; the file also carries the IDE's
 * own account bookkeeping, which is deliberately left untouched. A file without
 * a usable access token is rejected rather than half-accepted, so the scanner
 * can move on to the next candidate.
 */
export function parseCredentialFile(value: unknown, sourceFile: string, sourceMtimeMs = 0): WorkBuddyCredentials {
  if (!isRecord(value)) throw new Error('WorkBuddy credential file is not an object')
  const auth = isRecord(value.auth) ? value.auth : undefined
  if (auth === undefined) throw new Error('WorkBuddy credential file has no auth block')

  // Since 2026-09-24 the desktop client seals its tokens (`$wbEncrypted`), so a
  // usable token may be an envelope rather than a string. Such a file is still
  // a valid credential — it just needs the at-rest key before it can be used,
  // which is why it is accepted here and resolved by `unsealCredentials`.
  const rawAccess = auth.accessToken
  const sealedAccess = isSealedValue(rawAccess) ? rawAccess : undefined
  const plainAccess = sealedAccess === undefined ? readString(auth, 'accessToken') : undefined
  if (sealedAccess === undefined && plainAccess === undefined) {
    throw new Error('WorkBuddy credential file has no access token')
  }
  const accessToken = plainAccess ?? ''
  const rawRefresh = auth.refreshToken
  const sealedRefresh = isSealedValue(rawRefresh) ? rawRefresh : undefined

  const account = isRecord(value.account) ? value.account : {}
  const domain = readString(auth, 'domain') ?? DEFAULT_DOMAIN
  const expiresAtRaw = auth.expiresAt
  const expiresAt = typeof expiresAtRaw === 'number' && Number.isFinite(expiresAtRaw) ? expiresAtRaw : 0

  // The file carries the identity the IDE recorded; a legacy file, or one whose `account` block is
  // partly empty, may key the account by its display name. The token's own `sub` is authoritative,
  // so it is applied once at the choke point every read path (scan, desktop re-read, adoption) uses.
  return withResolvedIdentity({
    accessToken,
    refreshToken: sealedRefresh === undefined ? (readString(auth, 'refreshToken') ?? '') : '',
    ...(sealedAccess === undefined && sealedRefresh === undefined
      ? {}
      : {
          sealed: {
            ...(sealedAccess === undefined ? {} : { accessToken: sealedAccess }),
            ...(sealedRefresh === undefined ? {} : { refreshToken: sealedRefresh }),
          },
        }),
    expiresAt,
    region: regionForDomain(domain),
    domain,
    backend: backendForDomain(domain),
    uid: readString(account, 'uid'),
    nickname: readString(account, 'nickname'),
    uin: readString(account, 'uin'),
    accountType: readString(account, 'type'),
    enterpriseId: readString(account, 'enterpriseId'),
    sourceFile,
    sourceMtimeMs,
    source: 'desktop',
  })
}

/** Whether a credential is at or near expiry; refreshed a minute early. */
export function isExpired(credentials: WorkBuddyCredentials, now = Date.now()): boolean {
  if (!Number.isFinite(credentials.expiresAt) || credentials.expiresAt <= 0) return false
  return now >= credentials.expiresAt - 60_000
}

/** Whether two records describe the same rotation generation. */
function sameCredentialGeneration(left: WorkBuddyCredentials, right: WorkBuddyCredentials): boolean {
  return left.accessToken === right.accessToken && left.refreshToken === right.refreshToken
}

/**
 * Whether an authoritative record has replaced the one a caller started from.
 * An older snapshot can still be readable on disk without being a newer login;
 * only a later or equally recent expiry may displace the caller's generation.
 */
export function isNewerCredential(candidate: WorkBuddyCredentials, current: WorkBuddyCredentials): boolean {
  return !sameCredentialGeneration(candidate, current) && candidate.expiresAt >= current.expiresAt
}

/**
 * A desktop account's refresh token belongs to the WorkBuddy client. Spending it
 * here races that client's own rotation and can make the identity provider revoke
 * the whole token family (12153). Surface the wait instead of treating the login
 * as dead: the next official refresh makes the account usable again.
 */
export function desktopOwnedCredentialError(): LlmError {
  return new LlmError(
    'WorkBuddy desktop owns this sign-in and is the only client allowed to renew it. '
    + 'Open or restart the WorkBuddy desktop client so it can renew the credential, then retry. '
    + 'The sign-in was not marked invalid and was not refreshed by this plugin.',
    'PROVIDER_ERROR',
    { status: 401 },
  )
}

/**
 * Stable public key for selecting an account without exposing a token or tying the preference to a timestamped snapshot filename. The chain is uid → uin → nickname → domain, and the reason it is safe is
 * **ordering**: {@link withResolvedIdentity} settles a credential's uid from its own token before any id is derived, so a real sign-in and the IDE's file for the same account both reach the uid branch and
 * agree. The nickname rung is only reached by a token whose claims cannot be read at all, and keeping it there is what stops two such accounts in one region from collapsing onto the shared deployment key
 * below it. A nickname must therefore never be the *first* rung: that is what split one account into two pool rows, because the browser-login response states the display name while the IDE's file states the
 * uid. Likewise the uid must be settled *before* the id is minted, which is why the heal runs inside the credential parsers and the pool's own account creation.
 */
export function workBuddyAccountId(
  credentials: Pick<WorkBuddyCredentials, 'region' | 'uid' | 'uin' | 'nickname' | 'domain'>,
): string {
  const identity = credentials.uid || credentials.uin || credentials.nickname || credentials.domain
  return `${credentials.region}:${identity}`
}

/**
 * Every key one credential may have been addressable under. A legacy settings document may name a
 * nickname-only account as `region:<nickname>`; callers accept either spelling, and only the
 * current one is written.
 */
export function workBuddyAccountIdAliases(
  credentials: Pick<WorkBuddyCredentials, 'region' | 'uid' | 'uin' | 'nickname' | 'domain'>,
): string[] {
  const current = workBuddyAccountId(credentials)
  // Every key the chain could mint for this credential, enumerated from the
  // identity facts themselves rather than recomputed from one healed record.
  // healing a uid is exactly what changed which rung was used, so an account
  // addressed by its nickname before must still be found under that key.
  const candidates = [
    credentials.uid === undefined ? undefined : credentials.uid,
    credentials.uin === undefined ? undefined : credentials.uin,
    credentials.nickname === undefined ? undefined : credentials.nickname,
    credentials.domain,
  ]
  return [...new Set([current, ...candidates
    .filter((identity): identity is string => identity !== undefined)
    .map((identity) => `${credentials.region}:${identity}`)])]
}

/** Strict parser for credentials owned by the plugin's encrypted pool. */
export function parseManagedCredentials(value: unknown): WorkBuddyCredentials[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.accounts)) {
    throw new Error('WorkBuddy managed credential pool is invalid')
  }
  return value.accounts.map((item) => {
    if (!isRecord(item)) throw new Error('WorkBuddy managed account is invalid')
    const accessToken = readString(item, 'accessToken')
    if (accessToken === undefined) throw new Error('WorkBuddy managed account has no access token')
    const domain = readString(item, 'domain') ?? DEFAULT_DOMAIN
    const expiresAt = typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) ? item.expiresAt : 0
    // Same resolution as the desktop path: a legacy row may hold a display name where the uid
    // belongs, and its own token states the real one.
    return withResolvedIdentity({
      accessToken,
      refreshToken: readString(item, 'refreshToken') ?? '',
      expiresAt,
      region: regionForDomain(domain),
      domain,
      backend: backendForDomain(domain),
      uid: readString(item, 'uid'),
      nickname: readString(item, 'nickname'),
      uin: readString(item, 'uin'),
      accountType: readString(item, 'accountType'),
      enterpriseId: readString(item, 'enterpriseId'),
      sourceFile: '',
      sourceMtimeMs: 0,
      source: 'managed',
      ...(item.outboundProduct === 'workbuddy' || item.outboundProduct === 'cli' || item.outboundProduct === 'vscode'
        ? { outboundProduct: item.outboundProduct }
        : {}),
    })
  })
}

/**
 * Candidate ordering for the scanned credential files. A user's auth directory accumulates timestamped
 * snapshots beside the live file, and the live one is not always the newest. Preference order is: the
 * plain `workbuddy-desktop.info` / `codebuddy-desktop.info` files first, then the newest `expiresAt`
 * among the timestamped snapshots.
 */
/** What the last credential scan observed about sealed (`$wbEncrypted`) files. */
export interface SealedCredentialDiagnostics {
  /** Sealed credential files the scan met. */
  sealedFiles: number
  /** Of those, how many the held key opened. */
  opened: number
  /** True when at least one sealed file was skipped because no key is held. */
  missingKey: boolean
  /** Why the last sealed file refused to open, when it did. */
  lastError: string | null
}

let sealedDiagnostics: SealedCredentialDiagnostics = {
  sealedFiles: 0,
  opened: 0,
  missingKey: false,
  lastError: null,
}

/** Snapshot of the last scan's sealed-credential observations. */
export function sealedCredentialDiagnostics(): SealedCredentialDiagnostics {
  return { ...sealedDiagnostics }
}

/** Start a fresh scan window; the settings card reads what the last scan left. */
function resetSealedDiagnostics(): void {
  sealedDiagnostics = { sealedFiles: 0, opened: 0, missingKey: false, lastError: null }
}

/**
 * Resolve a credential's sealed tokens into usable plaintext.
 *
 * Returns `null` when the credential is sealed and this process holds no key
 * that opens it: such a file is not an error the caller can act on per-file, it
 * is a missing key the settings card reports once.
 */
export function unsealCredentials<T extends WorkBuddyCredentials>(credentials: T): T | null {
  if (credentials.sealed === undefined) return credentials
  sealedDiagnostics.sealedFiles += 1
  const key = activeAtRestKey()
  if (key === null) {
    sealedDiagnostics.missingKey = true
    return null
  }
  try {
    const accessToken = openSealedField(key, credentials.sealed.accessToken)
    if (accessToken === '') throw new AtRestError('sealed access token opened to an empty string')
    const refreshToken = credentials.sealed.refreshToken === undefined
      ? credentials.refreshToken
      : openSealedField(key, credentials.sealed.refreshToken)
    sealedDiagnostics.opened += 1
    // The token is only now readable, so the identity heal that the parser could
    // not perform (it had no claims to read) runs here instead.
    return withResolvedIdentity({ ...credentials, accessToken, refreshToken, sealed: undefined })
  } catch (error) {
    sealedDiagnostics.lastError = error instanceof Error ? error.message : String(error)
    return null
  }
}

function isCanonicalFile(name: string): boolean {
  return /^(workbuddy|codebuddy)-desktop(-\w+)?\.info$/i.test(name)
}

/**
 * Scan the CodeBuddy auth directory for usable credentials.
 *
 * Every `*.info` file is considered; unreadable or malformed ones are skipped
 * rather than failing the whole scan, because the directory routinely holds
 * expired snapshots next to the live credential.
 */
export async function scanCredentials(dir = codeBuddyAuthDir()): Promise<WorkBuddyCredentials[]> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`WorkBuddy credential directory could not be read: ${dir}`)
  }

  resetSealedDiagnostics()
  const found: WorkBuddyCredentials[] = []
  for (const name of names) {
    if (!name.endsWith('.info')) continue
    const file = path.join(dir, name)
    try {
      const stats = await fs.stat(file)
      if (!stats.isFile()) continue
      const raw = await fs.readFile(file, 'utf8')
      const unsealed = unsealCredentials(parseCredentialFile(JSON.parse(raw) as unknown, file, stats.mtimeMs))
      if (unsealed !== null) found.push(unsealed)
    } catch {
      // A malformed or concurrently-rewritten snapshot is skipped; the live
      // file is still picked up by its own iteration.
      continue
    }
  }

  return found.sort((a, b) => {
    const aCanonical = isCanonicalFile(path.basename(a.sourceFile)) ? 1 : 0
    const bCanonical = isCanonicalFile(path.basename(b.sourceFile)) ? 1 : 0
    if (aCanonical !== bCanonical) return bCanonical - aCanonical
    return b.expiresAt - a.expiresAt
  })
}

function createManagedCredentialBackend(filePath: string): CredentialStore<{ version: 1; accounts: WorkBuddyCredentials[] }> {
  return createPlatformCredentialStore({
    filePath,
    service: 'dsh-workbuddy-accounts',
    parse: (value: unknown) => ({ version: 1 as const, accounts: parseManagedCredentials(value) }),
    unsupportedMessage: 'WorkBuddy encrypted account storage requires Windows, macOS, or Linux.',
  })
}

const managedOperations = new Map<string, Promise<void>>()
/** Separate in-process gate for refresh transactions; inner store reads still use managedOperations. */
const managedRefreshGates = new Map<string, Promise<void>>()

/** Three times the 20 s token-endpoint timeout so a live holder is never robbed mid-refresh. */
const REFRESH_LOCK_STALE_MS = 60_000
/** Covers one full slow token refresh plus disk commit by the process ahead of us. */
const REFRESH_LOCK_WAIT_MS = 30_000
const REFRESH_LOCK_POLL_MS = 120

/** Hold a possibly-spent refresh token this long after an unconfirmed outcome. */
const REFRESH_UNCERTAIN_HOLD_MS = 5 * 60_000
const MAX_UNCERTAIN_REFRESH_TRACKED = 512

function refreshTokenFingerprint(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex').slice(0, 16)
}

interface WorkBuddyRefreshFlight {
  accessToken: string
  refreshToken: string
  result: Promise<WorkBuddyCredentials>
}

/** Process-wide per-authority refresh flights: separate store instances share the same rotating token. */
const workBuddyRefreshes = new Map<string, WorkBuddyRefreshFlight>()

/** Encrypted credentials added through the WorkBuddy settings page. */
export class ManagedCredentialStore {
  constructor(
    private readonly filePath = managedCredentialsPath(),
    private readonly backend: CredentialStore<{ version: 1; accounts: WorkBuddyCredentials[] }> = createManagedCredentialBackend(filePath),
  ) {}

  path(): string {
    return describePlatformCredentialPath(this.filePath, 'dsh-workbuddy-accounts')
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return serializePathOperation(this.filePath, operation, managedOperations)
  }

  private refreshLockFile(): string {
    return `${this.filePath}.refresh.lock`
  }

  /**
   * Cross-process critical section around one refresh of this managed store.
   *
   * In-process flights alone cannot stop two DSH processes sharing this file from spending the
   * same single-use refresh token in parallel, which upstream answers by revoking the whole token
   * family. The lock file is exclusive ('wx'), never touches third-party client files, and is only
   * unlinked by the process that owns its token. Failing to acquire it fails closed (no refresh).
   */
  async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    const lockPath = this.refreshLockFile()
    return serializePathOperation(lockPath, async () => {
      await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
      const token = randomUUID()
      const deadline = Date.now() + REFRESH_LOCK_WAIT_MS
      for (;;) {
        try {
          const handle = await fs.open(lockPath, 'wx', 0o600)
          try {
            await handle.writeFile(JSON.stringify({ token, at: Date.now() }), 'utf8')
          } finally {
            await handle.close()
          }
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          const stale = await fs.stat(lockPath).then(
            (stats) => Date.now() - stats.mtimeMs > REFRESH_LOCK_STALE_MS,
            () => false,
          )
          if (stale) {
            await fs.unlink(lockPath).catch(() => undefined)
            continue
          }
          if (Date.now() >= deadline) {
            throw new LlmError(
              'WorkBuddy credential refresh is busy in another process; try again shortly',
              'TRANSPORT',
            )
          }
          await new Promise((resolve) => setTimeout(resolve, REFRESH_LOCK_POLL_MS))
        }
      }
      try {
        return await operation()
      } finally {
        try {
          const raw = await fs.readFile(lockPath, 'utf8')
          const parsed = JSON.parse(raw) as { token?: unknown }
          if (parsed.token === token) await fs.unlink(lockPath)
        } catch {
          // Already released or replaced; never delete a lock we do not own.
        }
      }
    }, managedRefreshGates)
  }

  async list(): Promise<WorkBuddyCredentials[]> {
    return this.serialize(async () => {
      const accounts = (await this.backend.load())?.accounts ?? []
      // Healed on read rather than only by the encrypted backend's own parser,
      // so a row stored before the identity fix is re-keyed whichever backend
      // loaded it, and so the heal is not a side effect of platform choice.
      return accounts.map((credentials) => withResolvedIdentity(credentials))
    })
  }

  async add(credentials: WorkBuddyCredentials): Promise<void> {
    return this.serialize(async () => {
      const current = (await this.backend.load())?.accounts ?? []
      // A login response states the display name but not the uid, so the
      // identity is settled here before the row is keyed: otherwise signing in
      // to an account the plugin already owns would store a second copy under
      // the name-only key instead of replacing the one it has.
      const normalized: WorkBuddyCredentials = withResolvedIdentity({ ...credentials, source: 'managed', sourceFile: '', sourceMtimeMs: 0 })
      const id = workBuddyAccountId(normalized)
      // The stored rows are healed before they are compared, not just the incoming one; an
      // unhealed id would not match and a second copy of the account would remain.
      const accounts = [
        ...current.map((candidate) => withResolvedIdentity(candidate)).filter((candidate) => workBuddyAccountId(candidate) !== id),
        normalized,
      ]
      const payload = { version: 1 as const, accounts }
      await this.backend.save(payload)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, payload)) throw new Error('WorkBuddy encrypted account verification failed')
    })
  }

  async update(credentials: WorkBuddyCredentials): Promise<void> {
    return this.add(credentials)
  }

  /**
   * Persist a refresh only if this row still holds the generation that was refreshed.
   * A login or deletion that landed while the request was in flight is authoritative;
   * it must not be overwritten by the older refresh's late response.
   */
  async updateIfCurrent(expected: WorkBuddyCredentials, refreshed: WorkBuddyCredentials): Promise<WorkBuddyCredentials> {
    return this.serialize(async () => {
      const current = (await this.backend.load())?.accounts ?? []
      const accounts = current.map((candidate) => withResolvedIdentity(candidate))
      const normalized: WorkBuddyCredentials = withResolvedIdentity({ ...refreshed, source: 'managed', sourceFile: '', sourceMtimeMs: 0 })
      const id = workBuddyAccountId(normalized)
      const index = accounts.findIndex((candidate) => workBuddyAccountId(candidate) === id)
      if (index < 0) return normalized
      if (!sameCredentialGeneration(accounts[index]!, expected)) return accounts[index]!
      accounts[index] = normalized
      const payload = { version: 1 as const, accounts }
      await this.backend.save(payload)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, payload)) throw new Error('WorkBuddy encrypted account verification failed')
      return normalized
    })
  }

  async delete(accountId: string): Promise<boolean> {
    return this.serialize(async () => {
      const current = (await this.backend.load())?.accounts ?? []
      const accounts = current
        .map((candidate) => withResolvedIdentity(candidate))
        .filter((candidate) => workBuddyAccountId(candidate) !== accountId)
      if (accounts.length === current.length) return false
      if (accounts.length === 0) await this.backend.clear()
      else await this.backend.save({ version: 1, accounts })
      return true
    })
  }
}

/**
 * Credential store backed by the CodeBuddy desktop client's own auth files.
 *
 * The plugin does not own these files, so there is nothing to encrypt here: the
 * secret is the IDE's, already on disk, and the only write this store performs
 * is an atomic write-back of a refreshed token so the IDE does not lose its
 * session. Tokens are never sent to a browser.
 */
export class FileCredentialStore {
  private cached: WorkBuddyCredentials | null = null
  private scannedAt = 0
  /** Refresh-token fingerprint -> last unconfirmed refresh instant; bounds accidental RT replay. */
  private readonly uncertainRefreshes = new Map<string, number>()

  constructor(
    private readonly dir = codeBuddyAuthDir(),
    /** How long a scan result is reused before the directory is re-read. */
    private readonly cacheTtlMs = 15_000,
    private readonly managed = new ManagedCredentialStore(),
  ) {}

  /** Directory this store scans. */
  directory(): string {
    return this.dir
  }

  /** Human-readable storage description for the settings card. */
  path(): string {
    return this.dir
  }

  managedPath(): string {
    return this.managed.path()
  }

  /** Read the selected credential, or the best visible candidate in automatic mode. */
  async read(options: { force?: boolean; accountId?: string | null; hiddenAccountIds?: readonly string[] } = {}): Promise<WorkBuddyCredentials | null> {
    const requested = options.accountId ?? null
    const hidden = new Set(options.hiddenAccountIds ?? [])
    const cachedMatches = this.cached !== null
      && !hidden.has(workBuddyAccountId(this.cached))
      && (requested === null || workBuddyAccountId(this.cached) === requested)
    const fresh = cachedMatches
      && !options.force
      && Date.now() - this.scannedAt < this.cacheTtlMs
      && await this.isStillCurrent(this.cached!)
    if (fresh) return this.cached

    const candidates = await this.list()
    this.scannedAt = Date.now()
    // A stored selection may predate the identity fix, so a request is matched
    // against every key its account has been addressable under.
    const matches = (candidate: WorkBuddyCredentials): boolean =>
      workBuddyAccountIdAliases(candidate).includes(requested ?? '')
    const isHidden = (candidate: WorkBuddyCredentials): boolean =>
      workBuddyAccountIdAliases(candidate).some((id) => hidden.has(id))
    this.cached = requested === null
      ? (candidates.find((candidate) => !isHidden(candidate)) ?? null)
      : (candidates.find((candidate) => matches(candidate) && !isHidden(candidate)) ?? null)
    return this.cached
  }

  /** Whether a cached credential's source file is unchanged on disk. */
  private async isStillCurrent(credentials: WorkBuddyCredentials): Promise<boolean> {
    // Managed credentials have no source file; their encrypted pool is updated
    // through this store and invalidates the cache after every add/delete.
    if (credentials.source === 'managed') return true
    try {
      const stats = await fs.stat(credentials.sourceFile)
      return stats.mtimeMs === credentials.sourceMtimeMs
    } catch {
      return false
    }
  }

  /**
   * All distinct usable accounts, best credential first.
   *
   * The desktop directory keeps historical snapshots. They are credentials for
   * the same account, not additional account choices, so only the first (best)
   * candidate for each stable account id is exposed.
   */
  async list(): Promise<WorkBuddyCredentials[]> {
    const distinct = new Map<string, WorkBuddyCredentials>()
    // Plugin-managed credentials win when the same account also appears in the
    // desktop directory: only the plugin-owned copy may be deleted.
    for (const candidate of await this.managed.list()) {
      distinct.set(workBuddyAccountId(candidate), candidate)
    }
    for (const candidate of await scanCredentials(this.dir)) {
      const id = workBuddyAccountId(candidate)
      if (!distinct.has(id)) distinct.set(id, candidate)
    }
    return [...distinct.values()]
  }

  /**
   * Desktop credentials only, best first.
   *
   * The account pool adopts these so the IDE's own sign-ins take part in
   * scheduling. Unlike {@link list} this never mixes in managed accounts:
   * only the desktop set is re-adopted when the IDE changes its directory.
   */
  async discoverDesktopCredentials(): Promise<WorkBuddyCredentials[]> {
    return scanCredentials(this.dir)
  }

  /**
   * Re-read one desktop credential file.
   *
   * A pooled desktop account must serve the IDE's current token rather than
   * the copy taken when it was adopted, because the IDE rotates that token on
   * its own schedule. Returns null when the file is gone or unreadable.
   */
  async readDesktopFile(filePath: string): Promise<WorkBuddyCredentials | null> {
    try {
      const stats = await fs.stat(filePath)
      if (!stats.isFile()) return null
      const raw = await fs.readFile(filePath, 'utf8')
      return unsealCredentials(parseCredentialFile(JSON.parse(raw) as unknown, filePath, stats.mtimeMs))
    } catch {
      return null
    }
  }

  async addManaged(credentials: WorkBuddyCredentials): Promise<void> {
    await this.managed.add(credentials)
    this.invalidate()
  }

  async deleteManaged(accountId: string): Promise<boolean> {
    const removed = await this.managed.delete(accountId)
    if (removed) this.invalidate()
    return removed
  }

  /** Forget the cached scan; the next read re-reads the directory. */
  invalidate(): void {
    this.cached = null
    this.scannedAt = 0
  }

  /**
   * Return a credential whose access token is valid, refreshing it first when
   * it is at or near expiry.
   *
   * Concurrent callers share one refresh: the refresh token rotates, so two
   * simultaneous refreshes would invalidate each other.
   */
  async ensureFresh(
    credentials: WorkBuddyCredentials,
    refresh: (current: WorkBuddyCredentials) => Promise<WorkBuddyCredentials>,
  ): Promise<WorkBuddyCredentials> {
    if (!isExpired(credentials)) return credentials
    return this.renew(credentials, refresh)
  }

  /** Read the authority this credential belongs to, without consulting the scan cache. */
  private async authoritativeCredential(credentials: WorkBuddyCredentials): Promise<WorkBuddyCredentials | null> {
    if (credentials.source === 'managed') {
      const id = workBuddyAccountId(credentials)
      return (await this.managed.list()).find((candidate) => workBuddyAccountId(candidate) === id) ?? null
    }
    return await this.readDesktopFile(credentials.sourceFile)
  }

  /** The authority's record when it has advanced beyond the caller's generation. */
  async newerCredential(credentials: WorkBuddyCredentials): Promise<WorkBuddyCredentials | null> {
    const latest = await this.authoritativeCredential(credentials).catch(() => null)
    return latest !== null && isNewerCredential(latest, credentials) ? latest : null
  }

  private refreshKey(credentials: WorkBuddyCredentials): string {
    const authority = credentials.source === 'managed'
      ? this.managed.path()
      : path.resolve(credentials.sourceFile || this.dir)
    const normalized = process.platform === 'win32' ? authority.toLowerCase() : authority
    return `${credentials.source}\u0000${normalized}\u0000${workBuddyAccountId(credentials)}`
  }

  /** Keep the cached selection on the pair that was actually persisted. */
  private rememberRefreshed(accountId: string, credentials: WorkBuddyCredentials): void {
    if (this.cached !== null && workBuddyAccountId(this.cached) === accountId) {
      this.cached = credentials
      this.scannedAt = Date.now()
    }
  }

  /**
   * Renew after an upstream 401, even when the local expiry still looks valid.
   *
   * Plugin-owned refresh tokens rotate once per use, so concurrent callers in this
   * process share one flight per generation and commit conditionally. Desktop-owned
   * tokens never enter that flight: only their official client may refresh them.
   */
  async renew(
    credentials: WorkBuddyCredentials,
    refresh: (current: WorkBuddyCredentials) => Promise<WorkBuddyCredentials>,
  ): Promise<WorkBuddyCredentials> {
    const accountId = workBuddyAccountId(credentials)
    const key = this.refreshKey(credentials)
    // A desktop credential is shared with a process that has its own refresh
    // scheduler and no lock we can share. Never spend its rotating token: only
    // adopt a generation the desktop client already committed to disk.
    if (credentials.source === 'desktop') {
      const live = await this.newerCredential(credentials).catch(() => null)
      if (live !== null) {
        this.rememberRefreshed(accountId, live)
        return live
      }
      throw desktopOwnedCredentialError()
    }
    const pending = workBuddyRefreshes.get(key)
    if (pending !== undefined
      && pending.accessToken === credentials.accessToken
      && pending.refreshToken === credentials.refreshToken) {
      const shared = await pending.result
      // The caller may hold another store instance with the pre-rotation entry
      // cached; move that cache to the committed generation as well.
      this.rememberRefreshed(accountId, shared)
      return shared
    }
    const operation = (async () => {
      // A fresh login or another plugin surface may already have rotated the
      // plugin-owned chain; spending this older token would revoke its replacement.
      const before = await this.newerCredential(credentials).catch(() => null)
      if (before !== null) {
        this.rememberRefreshed(accountId, before)
        return before
      }
      return await this.managed.withRefreshLock(async () => {
        // Another process may have committed a newer pair while this one waited on the lock.
        // Adopting it costs no refresh token; sending ours would replay an already-spent token.
        const newer = await this.newerCredential(credentials).catch(() => null)
        if (newer !== null) {
          this.rememberRefreshed(accountId, newer)
          return newer
        }
        const fingerprint = refreshTokenFingerprint(credentials.refreshToken)
        const heldAt = this.uncertainRefreshes.get(fingerprint)
        if (heldAt !== undefined && Date.now() - heldAt < REFRESH_UNCERTAIN_HOLD_MS) {
          throw new LlmError(
            'WorkBuddy previous token refresh outcome is unconfirmed; holding this refresh token in backoff',
            'TRANSPORT',
          )
        }
        if (heldAt !== undefined) this.uncertainRefreshes.delete(fingerprint)
        let refreshed: WorkBuddyCredentials
        try {
          refreshed = await refresh(credentials)
        } catch (error) {
          if (isUncertainRefreshError(error)) {
            this.recordUncertainRefresh(fingerprint)
          }
          // A sign-in can land between the pre-read and this request. Its replacement
          // is still usable even when the older plugin-owned refresh token was refused.
          const live = await this.newerCredential(credentials).catch(() => null)
          if (live !== null) {
            this.rememberRefreshed(accountId, live)
            return live
          }
          throw error
        }
        this.uncertainRefreshes.delete(fingerprint)
        // Only plugin-owned credentials reach this point. A conditional commit keeps
        // a sign-in or deletion that landed during the request authoritative.
        const persisted = await this.managed.updateIfCurrent(credentials, refreshed)
        this.rememberRefreshed(accountId, persisted)
        return persisted
      })
    })()
    const flight = { accessToken: credentials.accessToken, refreshToken: credentials.refreshToken, result: operation }
    workBuddyRefreshes.set(key, flight)
    try {
      return await operation
    } finally {
      if (workBuddyRefreshes.get(key) === flight) workBuddyRefreshes.delete(key)
    }
  }

  private recordUncertainRefresh(fingerprint: string): void {
    const cutoff = Date.now() - REFRESH_UNCERTAIN_HOLD_MS
    for (const [key, at] of this.uncertainRefreshes) {
      if (at < cutoff) this.uncertainRefreshes.delete(key)
    }
    this.uncertainRefreshes.set(fingerprint, Date.now())
    while (this.uncertainRefreshes.size > MAX_UNCERTAIN_REFRESH_TRACKED) {
      const oldest = this.uncertainRefreshes.keys().next()
      if (oldest.done) break
      this.uncertainRefreshes.delete(oldest.value)
    }
  }
}

/** Plain-JSON model settings used when the settings service is unavailable. */
export class FileModelSettingsStore {
  constructor(private readonly filePath = modelSettingsPath()) {}

  path(): string {
    return this.filePath
  }

  async read(): Promise<WorkBuddyModelSettings> {
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(content) as unknown
      if (isRecord(parsed)) {
        const enabledModelIds = Array.isArray(parsed.enabledModelIds)
          ? parsed.enabledModelIds.filter((id): id is string => typeof id === 'string')
          : [...DEFAULT_ENABLED_MODEL_IDS]
        const contextWindowOverrides =
          isRecord(parsed.contextWindowOverrides)
            ? Object.fromEntries(
                Object.entries(parsed.contextWindowOverrides)
                  .filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
              )
            : {}
        const defaultReasoningEffort = isReasoningEffort(parsed.defaultReasoningEffort)
          ? parsed.defaultReasoningEffort
          : null
        const outbound = migrateOutboundSettingDocument({
          outboundIdentity: parsed.outboundIdentity,
          outboundIdentityVersion: parsed.outboundIdentityVersion,
        })
        const settings: WorkBuddyModelSettings = {
          enabled: parsed.enabled !== false,
          enabledModelIds,
          contextWindowOverrides,
          defaultReasoningEffort,
          selectedAccountId: typeof parsed.selectedAccountId === 'string' && parsed.selectedAccountId !== ''
            ? parsed.selectedAccountId
            : null,
          hiddenAccountIds: Array.isArray(parsed.hiddenAccountIds)
            ? parsed.hiddenAccountIds.filter((id): id is string => typeof id === 'string')
            : [],
          checkin: normalizeCheckinSettings(parsed.checkin),
          outboundIdentity: outbound.outboundIdentity,
          outboundIdentityVersion: outbound.outboundIdentityVersion,
          protocol: normalizeProtocol(parsed.protocol),
          accountProtocols: normalizeAccountProtocols(parsed.accountProtocols),
          guardrails: normalizeGuardrails(parsed.guardrails),
          features: normalizeWorkBuddyFeatures(parsed.features),
          modelRules: normalizeWorkBuddyModelRules(parsed.modelRules),
          preferExpiringCredits: parsed.preferExpiringCredits === true,
        }
        // The marker is written back ONCE. Without the write-back a legacy
        // `cli` would be re-migrated on every start, and — worse — a `cli` the
        // user pins afterwards would be flipped by a document that still carried
        // no marker. Best effort: a read-only profile still answers with the
        // value just computed.
        if (outbound.migrated) await this.write(settings).catch(() => undefined)
        return settings
      }
    } catch {
      // A missing or unreadable settings file falls back to the shipped defaults.
    }
    return {
      enabled: true,
      enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
      contextWindowOverrides: {},
      defaultReasoningEffort: null,
      selectedAccountId: null,
      hiddenAccountIds: [],
      checkin: { ...DEFAULT_CHECKIN_SETTINGS },
      outboundIdentity: DEFAULT_OUTBOUND_SETTING,
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
      protocol: 'auto',
      accountProtocols: {},
      guardrails: { ...DEFAULT_GUARDRAILS },
      features: { ...DEFAULT_WORKBUDDY_FEATURES },
      modelRules: [],
      preferExpiringCredits: false,
    }
  }

  async write(settings: WorkBuddyModelSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${Date.now()}`
    await fs.writeFile(tmp, JSON.stringify(settings, null, 2), 'utf8')
    await fs.rename(tmp, this.filePath)
  }

  async updateSettings(patch: {
    enabled?: boolean
    enabledModelIds?: string[]
    /** `null` deletes one override and falls back to the catalog default. */
    contextWindowOverrides?: ContextWindowOverridePatch
    defaultReasoningEffort?: WorkBuddyReasoningEffort | null
    selectedAccountId?: string | null
    hiddenAccountIds?: string[]
    checkin?: Partial<WorkBuddyCheckinSettings>
    outboundIdentity?: WorkBuddyOutboundSetting
    protocol?: ProtocolMode<WorkBuddyModelProtocol>
    accountProtocols?: Readonly<Record<string, AccountProtocolMode<WorkBuddyModelProtocol>>>
    accountProtocolRemovals?: readonly string[]
    guardrails?: Partial<WorkBuddyGuardrails>
    features?: Partial<WorkBuddyFeatureSettings>
    modelRules?: WorkBuddyModelRule[]
    preferExpiringCredits?: boolean
  }): Promise<WorkBuddyModelSettings> {
    const current = await this.read()
    const next: WorkBuddyModelSettings = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.enabledModelIds !== undefined ? { enabledModelIds: patch.enabledModelIds } : {}),
      ...(patch.contextWindowOverrides !== undefined
        ? { contextWindowOverrides: mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides) }
        : {}),
      ...(patch.defaultReasoningEffort !== undefined
        ? { defaultReasoningEffort: patch.defaultReasoningEffort }
        : {}),
      ...(patch.selectedAccountId !== undefined
        ? { selectedAccountId: patch.selectedAccountId }
        : {}),
      ...(patch.hiddenAccountIds !== undefined
        ? { hiddenAccountIds: patch.hiddenAccountIds }
        : {}),
      ...(patch.checkin !== undefined
        ? { checkin: normalizeCheckinSettings({ ...current.checkin, ...patch.checkin }) }
        : {}),
      ...(patch.outboundIdentity !== undefined
        ? { outboundIdentity: normalizeOutboundSetting(patch.outboundIdentity) }
        : {}),
      // Every write stamps the current marker (see the register-backed store).
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
      protocol: patch.protocol !== undefined ? normalizeProtocol(patch.protocol) : normalizeProtocol(current.protocol),
      accountProtocols: (() => {
        const merged = mergeAccountProtocolOverrides(
          normalizeAccountProtocols(current.accountProtocols),
          patch.accountProtocols ?? {},
          WORKBUDDY_PROTOCOLS,
        )
        for (const accountId of patch.accountProtocolRemovals ?? []) delete merged[accountId]
        return merged
      })(),
      ...(patch.guardrails !== undefined
        ? { guardrails: normalizeGuardrails({ ...normalizeGuardrails(current.guardrails), ...patch.guardrails }) }
        : {}),
      ...(patch.features !== undefined
        ? { features: normalizeWorkBuddyFeatures({ ...current.features, ...patch.features }) }
        : {}),
      ...(patch.modelRules !== undefined ? { modelRules: normalizeWorkBuddyModelRules(patch.modelRules) } : {}),
      ...(patch.preferExpiringCredits !== undefined ? { preferExpiringCredits: patch.preferExpiringCredits } : {}),
    }
    await this.write(next)
    return next
  }
}

export { isIntlDomain }
