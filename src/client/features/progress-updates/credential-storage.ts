/** Browser adapter for the plugin-wide credential-storage setting. */

import type { PoolStorageDto, PoolStorageMode } from '../../../shared/contracts.ts'
import { CREDENTIAL_STORAGE_PATH } from '../../../shared/credential-storage.ts'

export type CredentialStorageLoader = () => Promise<PoolStorageDto>
export type CredentialStorageUpdater = (mode: PoolStorageMode) => Promise<PoolStorageDto>

function endpoint(): string {
  // The GUI may live below a path prefix; fetch a relative route just like progress polling.
  return CREDENTIAL_STORAGE_PATH.replace(/^\//, '')
}

async function envelope(response: Response): Promise<PoolStorageDto> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error('The host returned an invalid credential-storage response.')
  }
  if (typeof body !== 'object' || body === null) throw new Error('The host returned an invalid credential-storage response.')
  const envelope = body as { ok?: unknown; value?: unknown; error?: { message?: unknown } }
  if (!response.ok || envelope.ok !== true) {
    throw new Error(typeof envelope.error?.message === 'string' ? envelope.error.message : 'The credential-storage setting could not be saved.')
  }
  const value = envelope.value as Partial<PoolStorageDto> | null | undefined
  if (value === null || value === undefined || (value.mode !== 'keyring' && value.mode !== 'credentials')
    || (value.backend !== 'keyring' && value.backend !== 'credentials' && value.backend !== 'dpapi' && value.backend !== 'keychain')) {
    throw new Error('The host returned an invalid credential-storage response.')
  }
  return value as PoolStorageDto
}

export async function fetchCredentialStorage(fetchImpl: typeof fetch = fetch): Promise<PoolStorageDto> {
  const response = await fetchImpl(endpoint(), { method: 'GET', headers: { accept: 'application/json' } })
  return envelope(response)
}

export async function saveCredentialStorage(mode: PoolStorageMode, fetchImpl: typeof fetch = fetch): Promise<PoolStorageDto> {
  const response = await fetchImpl(endpoint(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ mode }),
  })
  return envelope(response)
}
