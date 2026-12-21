import { readFile } from 'node:fs/promises'
import { writeAtomicPrivateFile } from '../../infra/storage/platform-token-store.ts'
import { isRecord } from '../../common/json-utils.ts'
import { storageFilePath } from '../_openai-chat/token-store.ts'

/** Local DSH session projection into a reusable Dashboard Arena conversation. Contains no credentials. */
export interface ComposioConversationState {
  conversationId: string
  model: string
  reasoningEffort: string | null
  /** Hash of the encrypted credential slot content; identifies the Dashboard account without storing the cookie. */
  scope: string
  /** Number of local messages projected by the last successful request. */
  knownInputCount: number
  knownInputHash: string
  toolsFingerprint: string
  /** Whether the full local-tool protocol was already injected into this remote conversation. */
  protocolSent?: boolean
}
interface SavedConversation extends ComposioConversationState { updatedAt: number }
const MAX_CONVERSATIONS = 256
const MAX_AGE_MS = 30 * 24 * 60 * 60_000
const SHA256_HEX = /^[a-f0-9]{64}$/
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,200}$/

export function composioConversationStatePath(): string {
  return storageFilePath('composio-conversations.json')
}

function parseState(value: unknown): SavedConversation | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.conversationId !== 'string' || !CONVERSATION_ID.test(value.conversationId)) return undefined
  if (typeof value.model !== 'string' || value.model === '') return undefined
  if (value.reasoningEffort !== null && typeof value.reasoningEffort !== 'string') return undefined
  if (typeof value.scope !== 'string' || !SHA256_HEX.test(value.scope)) return undefined
  if (typeof value.knownInputCount !== 'number' || !Number.isSafeInteger(value.knownInputCount) || value.knownInputCount < 0) return undefined
  if (typeof value.knownInputHash !== 'string' || !SHA256_HEX.test(value.knownInputHash)) return undefined
  if (typeof value.toolsFingerprint !== 'string' || !SHA256_HEX.test(value.toolsFingerprint)) return undefined
  if (value.protocolSent !== undefined && typeof value.protocolSent !== 'boolean') return undefined
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return undefined
  return { conversationId: value.conversationId, model: value.model, reasoningEffort: value.reasoningEffort, scope: value.scope, knownInputCount: value.knownInputCount, knownInputHash: value.knownInputHash, toolsFingerprint: value.toolsFingerprint, ...(typeof value.protocolSent === 'boolean' ? { protocolSent: value.protocolSent } : {}), updatedAt: value.updatedAt }
}

/** Host-only continuation index. Corrupt or unavailable state falls back to a fresh conversation. */
export class ComposioConversationStore {
  private readonly filePath: string
  private cache: Record<string, SavedConversation> | undefined
  private loading: Promise<Record<string, SavedConversation>> | undefined
  private writes: Promise<void> = Promise.resolve()
  constructor(filePath: string = composioConversationStatePath()) { this.filePath = filePath }
  private async load(): Promise<Record<string, SavedConversation>> {
    if (this.cache !== undefined) return this.cache
    if (this.loading !== undefined) return this.loading
    this.loading = (async () => {
      const entries: Record<string, SavedConversation> = {}
      try {
        const raw = await readFile(this.filePath, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        if (isRecord(parsed) && parsed.version === 1 && isRecord(parsed.conversations)) {
          for (const [sessionId, candidate] of Object.entries(parsed.conversations)) {
            const state = parseState(candidate)
            if (sessionId !== '' && state !== undefined) entries[sessionId] = state
          }
        }
      } catch { /* missing, corrupt or unreadable host state starts fresh */ }
      return entries
    })()
    try {
      this.cache = await this.loading
      return this.cache
    } finally { this.loading = undefined }
  }
  async get(sessionId: string): Promise<ComposioConversationState | undefined> {
    const entries = await this.load()
    const saved = entries[sessionId]
    if (saved === undefined) return undefined
    const { updatedAt: _updatedAt, ...state } = saved
    return state
  }
  async set(sessionId: string, state: ComposioConversationState): Promise<void> {
    const entries = await this.load()
    const now = Date.now()
    entries[sessionId] = { ...state, updatedAt: now }
    const kept = Object.entries(entries).filter(([, item]) => now - item.updatedAt <= MAX_AGE_MS).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_CONVERSATIONS)
    const snapshot: Record<string, SavedConversation> = Object.fromEntries(kept)
    this.cache = snapshot
    await this.persist(snapshot)
  }
  async delete(sessionId: string): Promise<void> {
    const entries = await this.load()
    if (!(sessionId in entries)) return
    delete entries[sessionId]
    const snapshot = { ...entries }
    this.cache = snapshot
    await this.persist(snapshot)
  }
  private persist(entries: Record<string, SavedConversation>): Promise<void> {
    const body = JSON.stringify({ version: 1, conversations: entries }, null, 2) + '\n'
    const write = this.writes.then(() => writeAtomicPrivateFile(this.filePath, body, 0o600))
    this.writes = write.catch(() => undefined)
    return write
  }
}
