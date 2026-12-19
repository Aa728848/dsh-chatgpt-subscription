/**
 * Passive ACP metadata reads. Authentication state and session options are read-only probes;
 * only servers that cannot answer them pay for a disposable session/new.
 */

import { initializeAcpClient, probeAcpSession, type AcpClient } from './acp-client.ts'
import { asRecord } from '../../common/json-utils.ts'

/** Authentication state reported by ACP v1, with unrecognised values folded into unknown. */
export type AcpAuthState = 'authenticated' | 'not_required' | 'unknown' | 'unauthenticated'

/** Capabilities relevant to a passive metadata read, including explicit snake-case envelopes. */
export interface AcpMetadataCapabilities {
  authStatus: boolean
  sessionOptions: boolean
  imageSupported: boolean | undefined
}

/** One metadata probe result. The initialize shape is forwarded unchanged; accounts are never retained. */
export interface AcpMetadataProbeResult {
  init: Record<string, unknown> | undefined
  session: Record<string, unknown> | undefined
  authState?: AcpAuthState
  imageSupported?: boolean
}

/** Read the optional ACP capabilities from one initialize response. */
export function readAcpMetadataCapabilities(init: Record<string, unknown> | undefined): AcpMetadataCapabilities {
  const root = asRecord(init)
  const agent = asRecord(root?.agentCapabilities) ?? asRecord(root?.agent_capabilities)
  const auth = asRecord(agent?.auth)
  const session = asRecord(agent?.sessionCapabilities) ?? asRecord(agent?.session_capabilities)
  const prompt = asRecord(agent?.promptCapabilities) ?? asRecord(agent?.prompt_capabilities)
  return {
    authStatus: isCapabilityObject(auth?.status),
    sessionOptions: isCapabilityObject(session?.options),
    imageSupported: typeof prompt?.image === 'boolean' ? prompt.image : undefined,
  }
}

export type AcpMetadataMode = 'auth' | 'catalog'

/**
 * Resolve authentication state and catalogue inputs without opening a session when the server
 * advertises the passive methods. A missing or broken advertised method falls back to the
 * existing session/new probe, reusing this probe's initialize result so it is never repeated.
 */
export async function probeAcpMetadata(
  client: AcpClient,
  signal: AbortSignal | undefined,
  mode: AcpMetadataMode,
): Promise<AcpMetadataProbeResult> {
  throwIfAborted(signal)
  const init = await initializeAcpClient(client, signal)
  throwIfAborted(signal)
  const capabilities = readAcpMetadataCapabilities(init)
  const imageSupported = capabilities.imageSupported
  const base = {
    init,
    ...(imageSupported === undefined ? {} : { imageSupported }),
  }

  let authState: AcpAuthState | undefined
  if (capabilities.authStatus) {
    const status = await requestPassive(client, 'auth/status', {}, signal)
    throwIfAborted(signal)
    if (status === undefined) return legacySession(client, signal, base, authState)
    const record = asRecord(status)
    const raw = record?.state
    if (raw === 'unauthenticated') {
      return { ...base, session: undefined, authState: 'unauthenticated' }
    }
    if (raw === 'authenticated' || raw === 'not_required') authState = raw
    else authState = 'unknown'
  }

  const authConfirmed = authState === 'authenticated' || authState === 'not_required'
  if (mode === 'auth' && !authConfirmed) return legacySession(client, signal, base, authState)
  if (mode === 'catalog' || authConfirmed) {
    if (capabilities.sessionOptions) {
      const options = await requestPassive(client, 'session/options', { cwd: process.cwd() }, signal)
      throwIfAborted(signal)
      if (options === undefined) return legacySession(client, signal, base, authState)
      const session = asRecord(options)
      if (session === undefined) return legacySession(client, signal, base, authState)
      return { ...base, session, ...(authState === undefined ? {} : { authState }) }
    }
  }
  if (mode === 'auth' && authConfirmed) {
    return { ...base, session: undefined, ...(authState === undefined ? {} : { authState }) }
  }
  return legacySession(client, signal, base, authState)
}

async function legacySession(
  client: AcpClient,
  signal: AbortSignal | undefined,
  base: { init: Record<string, unknown> | undefined; imageSupported?: boolean },
  authState: AcpAuthState | undefined,
): Promise<AcpMetadataProbeResult> {
  throwIfAborted(signal)
  // A null sentinel tells the shared probe that initialize already ran (and returned undefined).
  const legacy = await probeAcpSession(client, signal, base.init ?? null)
  return {
    ...base,
    init: legacy.init ?? base.init,
    session: legacy.session,
    ...(authState === undefined ? {} : { authState }),
  }
}

/** Undefined means method-not-found; any transport or protocol failure remains a real error. */
async function requestPassive(
  client: AcpClient,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown | undefined> {
  try {
    return await client.request(method, params, signal)
  } catch (error) {
    if (isMethodNotFound(error)) return undefined
    throw error
  }
}

function isMethodNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === -32601
}

function isCapabilityObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  const error = new Error('Antigravity ACP request was cancelled')
  error.name = 'AbortError'
  throw error
}
