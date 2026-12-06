import os from 'node:os'
import path from 'node:path'
import type { CredentialStore } from '../../src/host/infra/storage/token-store.ts'
import {
  FileCredentialStore,
  ManagedCredentialStore,
  type WorkBuddyCredentials,
} from '../../src/host/providers/workbuddy/token-store.ts'

type ManagedPayload = { version: 1; accounts: WorkBuddyCredentials[] }

/**
 * In-memory managed backend: the real Linux backend needs `secret-tool` and an
 * unlocked keyring, which CI lacks, so WorkBuddy behavior is tested without the
 * host keyring.
 */
export function memoryManagedBackend(): CredentialStore<ManagedPayload> {
  let value: ManagedPayload | null = null
  return {
    async load() { return value === null ? null : structuredClone(value) },
    async save(next) { value = structuredClone(next) },
    async clear() { value = null },
  }
}

function memoryManagedStore(): ManagedCredentialStore {
  const filePath = path.join(os.tmpdir(), `wb-managed-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  return new ManagedCredentialStore(filePath, memoryManagedBackend())
}

/**
 * WorkBuddy store with only the encrypted pool replaced; the desktop half still
 * scans the isolated auth directory.
 */
export function createWorkBuddyStore(dir?: string, cacheTtlMs?: number): FileCredentialStore {
  return new FileCredentialStore(dir, cacheTtlMs, memoryManagedStore())
}
