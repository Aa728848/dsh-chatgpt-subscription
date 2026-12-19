import { afterEach, describe, expect, it } from 'vitest'
import { Sub2ApiAdapter } from '../../../src/host/providers/sub2api/adapter.ts'
import { Sub2ApiAccountPool } from '../../../src/host/providers/sub2api/account-pool.ts'
import type { Sub2ApiCatalogManager, Sub2ApiModelEntry } from '../../../src/host/providers/sub2api/model-catalog.ts'
import { SUB2API_MAX_REQUEST_AUDIO_BYTES } from '../../../src/host/providers/sub2api/types.ts'
import type { Sub2ApiSettingsStore } from '../../../src/host/providers/sub2api/token-store.ts'
import { credentials, jsonResponse, memoryBackend, modelEntry, requestBodyText, settings } from './helpers.ts'
import { forgetAudioMetadata, rememberAudioDuration } from '../../../src/host/common/audio-metadata.ts'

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
  afterEach(() => forgetAudioMetadata())

  it('keeps inline audio below the gateway body limit by omitting the oldest recordings', async () => {
    expect(SUB2API_MAX_REQUEST_AUDIO_BYTES).toBe(192 * 1024 * 1024)

    const bytes = 25 * 1024 * 1024
    for (let index = 0; index < 6; index += 1) rememberAudioDuration('aud-' + index, 1)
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

  it('does not let tool-result audio replace a recording that actually fits on the wire', async () => {
    const bytes = 37 * 1024 * 1024
    rememberAudioDuration('real', 1)
    for (let index = 0; index < 5; index += 1) rememberAudioDuration('history-' + index, 1)
    const recording = (id: string) => ({
      type: 'audio',
      attachment: { attachmentId: id, mediaType: 'audio/wav', bytes, name: id + '.wav', origin: 'dsh-file' },
    })
    const messages = [
      { role: 'user', content: [recording('real')] },
      ...Array.from({ length: 5 }, (_, index) => ({
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: 'call_' + index, content: [recording('history-' + index)] }],
      })),
    ]
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_input, init) => {
      sent = init
      return jsonResponse({ error: { message: 'stop after capture' } }, 400)
    }
    const attachments = {
      readImage: async () => { throw new Error('unused') },
      async *readFileStream() { yield new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    }
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([
      modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
    ]), { accountPool: pool, fetchFn, attachments: attachments as never })

    await expect(collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-6.3-astra', messages,
    } as never))).rejects.toThrow()

    const wire = requestBodyText(sent!.body)
    const body = JSON.parse(wire) as { input: Array<{ content?: unknown[] }> }
    expect(body.input[0]!.content).toContainEqual({ type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRg==' })
    expect(wire).not.toContain('audio omitted to keep the request within its size budget')
  })

  it('applies the combined duration budget before the request is sent', async () => {
    for (const id of ['duration-a', 'duration-b', 'duration-c']) rememberAudioDuration(id, 600)
    const messages = ['duration-a', 'duration-b', 'duration-c'].map(id => ({
      role: 'user',
      content: [{ type: 'audio', attachment: { attachmentId: id, mediaType: 'audio/wav', bytes: 4, name: id + '.wav', origin: 'dsh-file' } }],
    }))
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_input, init) => {
      sent = init
      return jsonResponse({ error: { message: 'stop after capture' } }, 400)
    }
    const attachments = {
      readImage: async () => { throw new Error('unused') },
      async *readFileStream() { yield new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    }
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([
      modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
    ]), { accountPool: pool, fetchFn, attachments: attachments as never })

    await expect(collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-6.3-astra', messages,
    } as never))).rejects.toThrow()

    const wire = requestBodyText(sent!.body)
    const body = JSON.parse(wire) as { input: Array<{ content?: unknown[] }> }
    expect(body.input.flatMap(item => item.content ?? []).filter(part => (part as { type?: string }).type === 'input_audio')).toHaveLength(2)
    expect(wire).toContain('combined audio budget')
  })

  it('includes audio_read only when the selected model accepts audio on Responses', async () => {
    async function toolsFor(supportsAudio: boolean): Promise<string[]> {
      const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
      await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
      let sent: RequestInit | undefined
      const fetchFn: typeof fetch = async (_input, init) => {
        sent = init
        return jsonResponse({ error: { message: 'stop after capture' } }, 400)
      }
      const adapter = new Sub2ApiAdapter(pool, store(), catalog([
        modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio }),
      ]), { accountPool: pool, fetchFn })
      await expect(collect(adapter.stream({
        provider: 'sub2api', model: 'gpt-6.3-astra',
        tools: [{ name: 'audio_read', description: 'read audio', parameters: { type: 'object' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK' }] }],
      } as never))).rejects.toThrow()
      return (JSON.parse(requestBodyText(sent!.body)) as { tools?: { name: string }[] }).tools?.map(tool => tool.name) ?? []
    }

    expect(await toolsFor(false)).not.toContain('audio_read')
    expect(await toolsFor(true)).toContain('audio_read')
  })

  it('drops the oldest audio once on an upstream too-long error and retries at most three times', async () => {
    rememberAudioDuration('retry-a', 300)
    rememberAudioDuration('retry-b', 300)
    rememberAudioDuration('retry-c', 300)
    rememberAudioDuration('retry-d', 300)
    const recording = (id: string) => ({
      type: 'audio',
      attachment: { attachmentId: id, mediaType: 'audio/wav', bytes: 4, name: id + '.wav', origin: 'dsh-file' },
    })
    const bodies: string[] = []
    const fetchFn: typeof fetch = async (_input, init) => {
      bodies.push(requestBodyText(init!.body))
      return jsonResponse({ error: { message: 'The audio input is too long.' } }, 400)
    }
    const attachments = {
      readImage: async () => { throw new Error('unused') },
      async *readFileStream() { yield new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    }
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([
      modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
    ]), { accountPool: pool, fetchFn, attachments: attachments as never })

    await expect(collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-6.3-astra',
      messages: ['retry-a', 'retry-b', 'retry-c', 'retry-d'].map(id => ({ role: 'user', content: [recording(id)] })),
    } as never))).rejects.toThrow(/too long/)

    expect(bodies).toHaveLength(4)
    const counts = bodies.map(body => (JSON.parse(body) as { input: Array<{ content?: unknown[] }> }).input
      .flatMap(item => item.content ?? []).filter(part => (part as { type?: string }).type === 'input_audio').length)
    expect(counts).toEqual([4, 3, 2, 1])
    expect(bodies[1]).toContain('combined audio budget')
  })

  it('does not let non-wire tool audio consume the combined duration budget', async () => {
    rememberAudioDuration('actual', 1200)
    rememberAudioDuration('nested-unused', 600)
    const recording = (id: string) => ({
      type: 'audio',
      attachment: { attachmentId: id, mediaType: 'audio/wav', bytes: 4, name: id + '.wav', origin: 'dsh-file' },
    })
    let sent: RequestInit | undefined
    const fetchFn: typeof fetch = async (_input, init) => {
      sent = init
      return jsonResponse({ error: { message: 'stop after capture' } }, 400)
    }
    const attachments = {
      readImage: async () => { throw new Error('unused') },
      async *readFileStream() { yield new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    }
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([
      modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
    ]), { accountPool: pool, fetchFn, attachments: attachments as never })

    await expect(collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-6.3-astra',
      messages: [
        { role: 'user', content: [recording('actual')] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_unused', content: [recording('nested-unused')] }] },
      ],
    } as never))).rejects.toThrow(/stop after capture/)

    const wire = requestBodyText(sent!.body)
    const body = JSON.parse(wire) as { input: Array<{ content?: unknown[] }> }
    expect(body.input.flatMap(item => item.content ?? []).filter(part => (part as { type?: string }).type === 'input_audio')).toHaveLength(1)
    expect(wire).toContain('data:audio/wav;base64,UklGRg==')
    expect(wire).not.toContain('combined audio budget')
  })

  it('does not evict audio for an invalid-input error that is not a length limit', async () => {
    rememberAudioDuration('invalid-a', 300)
    rememberAudioDuration('invalid-b', 300)
    const recording = (id: string) => ({
      type: 'audio',
      attachment: { attachmentId: id, mediaType: 'audio/wav', bytes: 4, name: id + '.wav', origin: 'dsh-file' },
    })
    const bodies: string[] = []
    const fetchFn: typeof fetch = async (_input, init) => {
      bodies.push(requestBodyText(init!.body))
      return jsonResponse({ error: { message: 'Invalid audio input: unsupported codec.' } }, 400)
    }
    const attachments = {
      readImage: async () => { throw new Error('unused') },
      async *readFileStream() { yield new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
    }
    const pool = new Sub2ApiAccountPool({ backend: memoryBackend() })
    await pool.addAccount({ ...credentials(), protocol: 'responses' }, 'Gateway')
    const adapter = new Sub2ApiAdapter(pool, store(), catalog([
      modelEntry({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', protocol: 'responses', supportsAudio: true }),
    ]), { accountPool: pool, fetchFn, attachments: attachments as never })

    await expect(collect(adapter.stream({
      provider: 'sub2api', model: 'gpt-6.3-astra',
      messages: ['invalid-a', 'invalid-b'].map(id => ({ role: 'user', content: [recording(id)] })),
    } as never))).rejects.toThrow(/Invalid audio input/)

    expect(bodies).toHaveLength(1)
    const count = (JSON.parse(bodies[0]!) as { input: Array<{ content?: unknown[] }> }).input
      .flatMap(item => item.content ?? []).filter(part => (part as { type?: string }).type === 'input_audio').length
    expect(count).toBe(2)
  })
})
