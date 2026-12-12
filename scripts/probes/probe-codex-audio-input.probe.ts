/**
 * Live probe: whether GPT-6.3 Astra on the ChatGPT subscription hears a recording
 * sent the way this line now sends it (Responses Lite, a labelled `input_audio`
 * part). Two tiny requests, each with a synthesized clip of a random number of
 * beeps; the model must count them. A second test reads the live model listing
 * once and prints what it states for the model's input modalities.
 *
 * Reads the stored Codex credential in place, read-only: it never refreshes and
 * stops when the access token expires within 15 minutes, because a refresh
 * rotates the token that a running DSH instance still holds. Prints no
 * credential, header or body.
 *
 * Run:
 *   PROBE_CODEX_AUDIO=1 PROBE_PROXY=http://127.0.0.1:7897 \
 *     npx vitest run --config scripts/vitest.probe.config.ts scripts/probes/probe-codex-audio-input.probe.ts
 */
import { test } from 'vitest'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { createPlatformTokenStore } from '../../src/host/infra/storage/platform-token-store.ts'
import { ResponsesClient } from '../../src/host/providers/codex-chatgpt/responses-client.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../src/host/common/llm-compat.ts'
import { CODEX_MODELS_URL } from '../../src/compat.ts'
import { codexHeaders } from '../../src/host/infra/network/wire-auth.ts'
import { parseListing } from '../../src/host/providers/codex-chatgpt/codex-catalog.ts'

const ENABLED = process.env.PROBE_CODEX_AUDIO === '1'
const MODEL = process.env.PROBE_MODEL ?? 'gpt-6.3-astra'
const SAMPLE_RATE = 16_000

/** Mono 16-bit PCM WAV: `count` 880 Hz beeps of 0.2 s, 0.45 s apart, with lead-in and tail. */
function beepsWav(count: number): Uint8Array {
  const beep = Math.round(0.2 * SAMPLE_RATE)
  const gap = Math.round(0.45 * SAMPLE_RATE)
  const edge = Math.round(0.4 * SAMPLE_RATE)
  const samples = edge * 2 + count * beep + (count - 1) * gap
  const data = new Int16Array(samples)
  let at = edge
  for (let index = 0; index < count; index += 1) {
    for (let sample = 0; sample < beep; sample += 1) {
      const fade = Math.min(1, sample / 160, (beep - sample) / 160)
      data[at + sample] = Math.round(Math.sin(2 * Math.PI * 880 * sample / SAMPLE_RATE) * 12_000 * fade)
    }
    at += beep + gap
  }
  const body = Buffer.from(data.buffer)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + body.byteLength, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(body.byteLength, 40)
  return new Uint8Array(Buffer.concat([header, body]))
}

/** The stored credential, read in place; undefined when absent or about to expire. */
async function readOnlyCredential() {
  const stored = await createPlatformTokenStore().load()
  if (stored === null) {
    console.log('[probe] no stored Codex credential; skipping')
    return undefined
  }
  if (!((stored.expiresAt - Date.now()) / 60_000 > 15)) {
    console.log('[probe] access token expires within 15 minutes; stopping instead of refreshing it')
    return undefined
  }
  return stored
}

function proxiedFetch(): typeof fetch {
  const proxy = process.env.PROBE_PROXY
  if (proxy === undefined || proxy === '') throw new Error('set PROBE_PROXY so the request leaves through the local proxy')
  const dispatcher = new ProxyAgent(proxy)
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    undiciFetch(input as never, { ...(init as object), dispatcher } as never)) as unknown as typeof fetch
}

test.skipIf(!ENABLED)('codex listing: what the live catalog states for the model', async () => {
  const stored = await readOnlyCredential()
  if (stored === undefined) return
  const response = await proxiedFetch()(CODEX_MODELS_URL, {
    method: 'GET',
    headers: { ...codexHeaders(stored as never), accept: 'application/json' },
  })
  const payload = await response.json() as { models?: Array<Record<string, unknown>> }
  const raw = payload.models?.find((model) => model.slug === MODEL || model.id === MODEL)
  console.log('[probe] listing status =', response.status, '| models =', JSON.stringify(payload.models?.map((model) => [model.slug ?? model.id, model.input_modalities])))
  console.log('[probe]', MODEL, 'raw input_modalities =', JSON.stringify(raw?.input_modalities),
    '| parsed =', JSON.stringify(parseListing(payload).find((entry) => entry.id === MODEL)?.inputModalities))
}, 60_000)

test.skipIf(!ENABLED)('codex subscription: GPT-6.3 Astra counts the beeps in an attached recording', async () => {
  const stored = await readOnlyCredential()
  if (stored === undefined) return
  const proxied = proxiedFetch()
  // Record which model each request asked for, so a 404 fallback cannot pass unnoticed.
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await proxied(input, init)
    if (typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { model?: string; input?: unknown }
      console.log('[probe] request model =', body.model, '| input_audio parts =', (JSON.stringify(body.input).match(/"input_audio"/g) ?? []).length, '| status =', response.status)
    }
    return response
  }) as typeof fetch
  // Read-only credential: both the first read and the 401 retry get the stored value.
  const oauth = { credentials: async () => stored }

  for (const count of [3 + Math.floor(Math.random() * 2), 5 + Math.floor(Math.random() * 2)]) {
    const wav = beepsWav(count)
    const files = {
      readImage: async () => { throw new Error('no images in this probe') },
      async *readFileStream() { yield wav },
    }
    const client = new ResponsesClient(oauth as never, files as never, { fetchFn })
    const options = {
      provider: 'codex-chatgpt',
      model: MODEL,
      reasoningEffort: 'low',
      sessionId: 'probe-codex-audio-' + Date.now(),
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'How many separate beeps are in the attached recording? Reply with the number only.' }] },
        {
          role: 'user',
          content: [{ type: 'audio', attachment: { attachmentId: 'probe:beeps', mediaType: 'audio/wav', bytes: wav.byteLength, name: 'beeps.wav', origin: 'dsh-file' } }],
          source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Attached audio beeps.wav for the next request.' },
        },
      ],
    }
    let text = ''
    let usage: unknown
    for await (const chunk of client.stream(options as never)) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'usage') usage = chunk.usage
    }
    console.log('[probe] beeps sent =', count, '| model answered =', JSON.stringify(text.trim()), '| usage =', JSON.stringify(usage))
  }
}, 180_000)
