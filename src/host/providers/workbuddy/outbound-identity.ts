/**
 * Outbound client identities this route can present.
 */

import { createHash } from 'node:crypto'
import type {
  WorkBuddyOutboundProduct,
  WorkBuddyOutboundSetting,
} from '../../../shared/workbuddy-contracts.ts'
import { CLIENT_USER_AGENT } from './types.ts'

export type { WorkBuddyOutboundProduct, WorkBuddyOutboundSetting }

/** Everything the settings card may offer, in display order. */
export const OUTBOUND_PRODUCTS: readonly WorkBuddyOutboundProduct[] = ['cli', 'workbuddy', 'vscode']

/**
 * Shipped default: the desktop identity. Upstream refuses any agent that is not a
 * `WorkBuddy/<version>` one with error 10085, and a bare `CLI/...` agent is exactly such a
 * request. The desktop identity presents a `WorkBuddy/<version>` agent. A stored `cli` choice is
 * moved across once by {@link migrateOutboundSettingDocument}; a later choice is never revisited.
 */
export const DEFAULT_OUTBOUND_SETTING: WorkBuddyOutboundProduct = 'workbuddy'

/** Narrow a stored or patched value into a supported preference. */
export function normalizeOutboundSetting(value: unknown): WorkBuddyOutboundSetting {
  if (value === 'auto') return 'auto'
  return typeof value === 'string' && (OUTBOUND_PRODUCTS as readonly string[]).includes(value)
    ? value as WorkBuddyOutboundProduct
    : DEFAULT_OUTBOUND_SETTING
}

/**
 * Which identity one account uses.
 *
 * `auto` assigns by hashing the account key, so an account keeps the same
 * client for its whole life — the one property that matters for a device
 * fingerprint — while a pool as a whole spreads over the available clients.
 */
export function resolveOutboundProduct(
  setting: WorkBuddyOutboundSetting,
  accountKey: string,
): WorkBuddyOutboundProduct {
  if (setting !== 'auto') return setting
  const digest = createHash('sha256').update(accountKey).digest()
  const pick = (digest[0] ?? 0) % OUTBOUND_PRODUCTS.length
  return OUTBOUND_PRODUCTS[pick]!
}

/**
 * Persona one account must present on every surface. A sign-in created through the plugin carries
 * the product its OAuth handshake already used; credentials without that stamp fall back to the
 * configured preference (or the per-account stable hash under 'auto').
 */
export function accountOutboundProduct(
  credentials: { outboundProduct?: WorkBuddyOutboundProduct },
  setting: WorkBuddyOutboundSetting,
  accountKey: string,
): WorkBuddyOutboundProduct {
  return credentials.outboundProduct ?? resolveOutboundProduct(setting, accountKey)
}

/**
 * Desktop build each region's own client presents. The two regions ship separately; each UA keeps
 * its own applicationName segment (capitalised WorkBuddy on CN, workbuddy-ai on international).
 */
export const DESKTOP_VERSION_CN = '5.13.2'
export const DESKTOP_VERSION_INTL = '5.13.4'
/** The CLI bundled inside each region's desktop build (`@genie/agent-cli`'s version). */
const DESKTOP_CLI_VERSION_CN = '2.185.0'
const DESKTOP_CLI_VERSION_INTL = '2.185.0'
const DESKTOP_APP_NAME_CN = 'WorkBuddy'
const DESKTOP_APP_NAME_INTL = 'workbuddy-ai'
const DESKTOP_UA_CN = `WorkBuddy/${DESKTOP_VERSION_CN} ${DESKTOP_APP_NAME_CN}/${DESKTOP_VERSION_CN} CLI/${DESKTOP_CLI_VERSION_CN}`
const DESKTOP_UA_INTL = `WorkBuddy/${DESKTOP_VERSION_INTL} ${DESKTOP_APP_NAME_INTL}/${DESKTOP_VERSION_INTL} CLI/${DESKTOP_CLI_VERSION_INTL}`
/** Where the 5.9 desktop client says its agent runs (absent from 5.8). */
const DESKTOP_AGENT_RUNTIME = 'local-agent'
/**
 * VSCode extension build numbers.
 *
 * Source: `ardeyouxipianyi/workbuddy2api-hub` @ `1ea7f61e`, `wb_identity.py`
 * (`VSCODE_IDE_VERSION` / `VSCODE_PRODUCT_VERSION`). The IDE half is the host
 * editor's own version, which the extension reads at run time; `1.119.0` is the
 * captured default.
 */
const VSCODE_IDE_VERSION = '1.119.0'
const VSCODE_PRODUCT_VERSION = '4.12.39997873'
const VSCODE_UA = `VSCode/${VSCODE_IDE_VERSION} WorkBuddy/${VSCODE_PRODUCT_VERSION}`

/** The OpenAI SDK build the desktop CLI's chats go out through (L356-357). */
const DESKTOP_OPENAI_SDK_VERSION = '6.25.0'
/** The Node build that SDK runs on inside the desktop's Electron (L357). */
const DESKTOP_NODE_VERSION = 'v22.21.1'
/** SDK OS/arch spellings, transcribed from L358-359. */
const SDK_OS: Readonly<Record<string, string>> = {
  darwin: 'MacOS',
  win32: 'Windows',
  linux: 'Linux',
  freebsd: 'FreeBSD',
  openbsd: 'OpenBSD',
  android: 'Android',
}
const SDK_ARCH: Readonly<Record<string, string>> = {
  x64: 'x64',
  arm64: 'arm64',
  arm: 'arm',
  ia32: 'x32',
  x32: 'x32',
}

/** The CLI identity, reachable when a deployment pins `cli` or assigns it under `auto`. */
const CLI_UA = CLIENT_USER_AGENT
/** Standalone CodeBuddy CLI build and OpenAI SDK build this CLI profile presents together. */
export const CLI_VERSION = '2.192.0'
const CLI_OPENAI_SDK_VERSION = '7.39.0'

/**
 * A stable pseudo-device id for one account. Same derivation as the measured clients (`derive_id`: md5
 * of `salt:uid` reshaped into a UUID), so the value is a well-formed v4-shaped machine id that never
 * changes for an account and never collides between accounts. A per-PROCESS id would be worse than
 * none here: it would present every account in the pool as the same machine.
 */
export function deriveMachineId(uid: string): string {
  const digest = createHash('md5').update(`machine:${uid.trim() === '' ? 'anonymous' : uid}`).digest('hex')
  const shaped = `${digest.slice(0, 12)}4${digest.slice(13, 16)}a${digest.slice(17)}`
  return [shaped.slice(0, 8), shaped.slice(8, 12), shaped.slice(12, 16), shaped.slice(16, 20), shaped.slice(20, 32)].join('-')
}

function hexId(): string {
  return createHash('sha256').update(`${Date.now()}${Math.random()}`).digest('hex').slice(0, 32)
}

/** Case-insensitive lookup into a header map whose keys may be wire-lowercase or canonical-case. */
function headerFrom(conversation: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(conversation)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

/** Root request id mirrors the turn's conversation request id whenever one is present. */
function rootRequestHeader(conversation: Readonly<Record<string, string>>): Record<string, string> {
  const requestId = headerFrom(conversation, 'X-Conversation-Request-ID')
  return requestId === undefined ? {} : { 'X-Root-Request-ID': requestId }
}

/** Lowercase `X-Client-Platform` token matching the desktop client's own platform naming. */
function clientPlatformToken(region: 'cn' | 'intl'): string {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  // The CN desktop build presented here is the Windows client; never claim an unconfigured Linux desktop.
  return region === 'cn' ? 'windows' : 'linux'
}

/** `X-Client-*` trio the desktop client sends on its first-party calls. */
function desktopClientHeaders(region: 'cn' | 'intl'): Record<string, string> {
  return {
    'X-Client-Version': region === 'cn' ? DESKTOP_VERSION_CN : DESKTOP_VERSION_INTL,
    'X-Client-Platform': clientPlatformToken(region),
    'X-Client-Product': region === 'cn' ? DESKTOP_APP_NAME_CN : DESKTOP_APP_NAME_INTL,
  }
}

/** OpenAI SDK fingerprint headers shared by desktop sidecar and CLI chat calls. */
function stainlessHeaders(sdkVersion: string): Record<string, string> {
  return {
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': sdkVersion,
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': DESKTOP_NODE_VERSION,
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-OS': SDK_OS[process.platform] ?? `Other:${process.platform}`,
    'X-Stainless-Arch': SDK_ARCH[process.arch] ?? `other:${process.arch}`,
  }
}

/** One conversation request's trace chain, as the desktop client emits it. */
function traceHeaders(): Record<string, string> {
  const trace = hexId()
  const span = hexId().slice(0, 16)
  return {
    'X-Trace-ID': trace,
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1`,
    'X-B3-TraceId': trace,
    'X-B3-SpanId': span,
    'X-B3-Sampled': '1',
  }
}

/** Identity-specific headers and user agent for one request. */
export interface OutboundIdentity {
  product: WorkBuddyOutboundProduct
  userAgent: string
  /** Extra or overriding headers; `conversation` supplies the ids already minted. */
  headers(conversation: Readonly<Record<string, string>>): Record<string, string>
}

/** The desktop client's user agent on one region, for the non-chat calls the desktop app makes. */
export function desktopUserAgent(region: 'cn' | 'intl'): string {
  return region === 'cn' ? DESKTOP_UA_CN : DESKTOP_UA_INTL
}

/** Resolve the identity block for one product on one region. */
export function outboundIdentity(
  product: WorkBuddyOutboundProduct,
  region: 'cn' | 'intl',
  uid: string,
): OutboundIdentity {
  if (product === 'workbuddy') {
    const version = region === 'cn' ? DESKTOP_VERSION_CN : DESKTOP_VERSION_INTL
    return {
      product,
      userAgent: region === 'cn' ? DESKTOP_UA_CN : DESKTOP_UA_INTL,
      headers: (conversation) => ({
        'X-Agent-Intent': 'craft',
        'X-Agent-Purpose': 'conversation',
        'X-Agent-Type': 'main',
        // The 5.9 client's own answer to "where does this agent run"; absent
        // from 5.8, which is why it is a constant here and not a guess.
        'X-Agent-Runtime': DESKTOP_AGENT_RUNTIME,
        'X-IDE-Name': 'WorkBuddy',
        'X-IDE-Type': 'WorkBuddy',
        'X-IDE-Version': version,
        'X-Private-Data': 'true',
        'X-Machine-ID': deriveMachineId(uid),
        ...desktopClientHeaders(region),
        ...stainlessHeaders(DESKTOP_OPENAI_SDK_VERSION),
        ...rootRequestHeader(conversation),
        ...traceHeaders(),
      }),
    }
  }
  if (product === 'vscode') {
    return {
      product,
      userAgent: VSCODE_UA,
      headers: (conversation) => ({
        'X-Agent-Intent': 'craft',
        'X-IDE-Name': 'VSCode',
        'X-IDE-Type': 'VSCode',
        'X-IDE-Version': VSCODE_IDE_VERSION,
        'X-Product-Version': VSCODE_PRODUCT_VERSION,
        'X-Env-ID': 'production',
        'X-Machine-ID': deriveMachineId(uid),
        ...rootRequestHeader(conversation),
      }),
    }
  }
  // Standalone CodeBuddy CLI: its own IDE, agent and SDK headers must travel with its UA so a
  // CLI agent never rides on IDE-only headers like X-IDE-Name: CodeBuddyIDE.
  return {
    product: 'cli',
    userAgent: CLI_UA,
    headers: (conversation) => ({
      'X-Agent-Intent': 'craft',
      'X-Agent-Purpose': 'conversation',
      'X-Agent-Type': 'main',
      'X-Agent-Runtime': 'other',
      'X-Agent-Core': 'agent-cli',
      'X-IDE-Name': 'CLI',
      'X-IDE-Type': 'CLI',
      'X-IDE-Version': CLI_VERSION,
      'X-Private-Data': 'false',
      ...stainlessHeaders(CLI_OPENAI_SDK_VERSION),
      ...rootRequestHeader(conversation),
      ...traceHeaders(),
    }),
  }
}

/**
 * Version of the outbound-identity semantics one settings document carries. 1 (never written as a
 * number) = the era whose shipped default was `cli`. That era wrote `cli` into a document as soon as
 * it normalised an unset preference, so a stored `cli` from it cannot be told apart from "untouched".
 * 2 = the desktop default. A document with no marker is version 1 — that direction is load-bearing.
 */
export const OUTBOUND_IDENTITY_VERSION = 2
/** What an absent marker means. Deliberately not the current version. */
export const LEGACY_OUTBOUND_IDENTITY_VERSION = 1

/** One stored preference, as {@link migrateOutboundSettingDocument} reads it. */
export interface OutboundSettingDocument {
  /** The stored preference, in whatever shape the document holds it. */
  outboundIdentity?: unknown
  /** The marker; absent on a pre-marker document. */
  outboundIdentityVersion?: unknown
}

/** What a caller must use, and whether it must write the document back. */
export interface MigratedOutboundSetting {
  /** The identity this host is to present. */
  outboundIdentity: WorkBuddyOutboundSetting
  /** Marker the document carries after this read. */
  outboundIdentityVersion: number
  /** Whether the caller must persist the document (marker and/or new value). */
  migrated: boolean
}

/**
 * Read one stored outbound preference, migrating the pre-marker default once. The rule, and the reason
 * for each half: no marker and any other value (`auto`/`workbuddy`/`vscode`): a real user setting,
 * kept as-is; only the marker is stamped, so a later upgrade never re-decides it. An unparseable
 * stored value normalises to the shipped default, exactly as an absent one does, and is stamped:
 * garbage is not a preference.
 */
export function migrateOutboundSettingDocument(
  document: OutboundSettingDocument,
): MigratedOutboundSetting {
  const raw = document.outboundIdentityVersion
  const version = typeof raw === 'number' && Number.isFinite(raw)
    ? raw
    : LEGACY_OUTBOUND_IDENTITY_VERSION
  if (version >= OUTBOUND_IDENTITY_VERSION) {
    return {
      outboundIdentity: normalizeOutboundSetting(document.outboundIdentity),
      outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
      migrated: false,
    }
  }
  const stored = normalizeOutboundSetting(document.outboundIdentity)
  // `normalizeOutboundSetting` maps anything unrecognised onto the CURRENT
  // default, so the legacy default has to be named here instead of read from it.
  const outboundIdentity = stored === 'cli' ? DEFAULT_OUTBOUND_SETTING : stored
  return {
    outboundIdentity,
    outboundIdentityVersion: OUTBOUND_IDENTITY_VERSION,
    migrated: true,
  }
}
