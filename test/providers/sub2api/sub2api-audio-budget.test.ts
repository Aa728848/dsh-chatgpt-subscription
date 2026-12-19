import { describe, expect, it } from 'vitest'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import { SUB2API_MAX_REQUEST_AUDIO_BYTES } from '../../../src/host/providers/sub2api/types.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { credentials, jsonResponse, memoryBackend, modelEntry, requestBodyText, settings } from './helpers.ts'

function catalog(entries: Sub2ApiModelEntry[]): Sub2ApiCatalogManager {
  return {
    restore: async () => entries,
    refresh: async () => entries,
    warm: async () => entries,
    snapshot: () => ({ entries, fetchedAt: 1, scope: 'acc_1' }),
    startRefresh: () => undefined,
    startWarm: () => undefined,
    dto: () => ({ state: 'ready', fetchedAt: 1, error: null, count: entries.length }),
  } as unknown as Sub2ApiCatalogManager
}

function store(): Sub2ApiSettingsStore {
  return { read: async () => settings() } as unknown as Sub2ApiSettingsStore
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('Sub2API request audio budget', () => {
  it('keeps the whole request at or below 256 MiB by omitting the oldest audio', async () => {
    expect(SUB2API_MAX_REQUEST_AUDIO_BYTES).toBe(256 * 1024 * 1024)

    const bytes = 37 * 1024 * 1024
    const messages = Array.from({ length: 6 }, (_, index) => ({
      role: 'user',
      content: [{
        type: 'audio',
        attachment: {
          attachmentId: 'aud-' + index,
          mediaType: 'audio/wav',
          bytes,
          name: 'clip-' + index + '.wav',
          origin: 'dsh-file',
        },
      }],
    }))
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_input, init) => {
      sent = init
      return jsonResponse({ error: { message: 'stop after capture' } }, 400)
    }
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([
      modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
    ]), { accountPool: pool, fetchFn })

    await expect(collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-6.3-astra', messages,
    } as never))).rejects.toThrow()

    expect(sent).toBeDefined()
    const wire = requestBodyText(sent!.body)
    expect(wire.match(/audio omitted to keep the request within its size budget/g)).toHaveLength(1)
    expect(wire.match(/\[audio unavailable:/g)).toHaveLength(5)
  })
})
