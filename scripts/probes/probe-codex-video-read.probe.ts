/**
 * Live probe: GPT-6.3 Astra on the ChatGPT subscription reads a local video
 * through the plugin's video_read tool. A synthesized 6-second clip shows red,
 * green and blue for two seconds each, with a beep at the start of each colour;
 * the model must name the colours in order and count the beeps. The probe runs
 * the tool loop itself, with an in-memory attachment store.
 *
 * Reads the stored Codex credential in place, read-only: it never refreshes and
 * stops when the access token expires within 15 minutes. Prints no credential,
 * header or body.
 *
 * Run:
 *   PROBE_CODEX_VIDEO=1 PROBE_PROXY=http://127.0.0.1:7897 \
 *     npx vitest run --config scripts/vitest.probe.config.ts scripts/probes/probe-codex-video-read.probe.ts
 */
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { createPlatformTokenStore } from '../../src/host/infra/storage/platform-token-store.ts'
import { ResponsesClient } from '../../src/host/providers/codex-chatgpt/responses-client.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../src/host/common/llm-compat.ts'
import { createVideoReadTool, setVideoReadAvailable } from '../../src/host/common/video-read-tool.ts'

const ENABLED = process.env.PROBE_CODEX_VIDEO === '1'

test.skipIf(!ENABLED)('codex subscription: GPT-6.3 Astra reads a local video through video_read', async () => {
  const stored = await createPlatformTokenStore().load()
  if (stored === null || !((stored.expiresAt - Date.now()) / 60_000 > 15)) {
    console.log('[probe] no stored credential with 15 minutes left; stopping instead of refreshing it')
    return
  }
  const proxy = process.env.PROBE_PROXY
  if (proxy === undefined || proxy === '') throw new Error('set PROBE_PROXY so the request leaves through the local proxy')
  const dispatcher = new ProxyAgent(proxy)
  let requests = 0
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    requests += 1
    return undiciFetch(input as never, { ...(init as object), dispatcher } as never)
  }) as unknown as typeof fetch

  const directory = await mkdtemp(join(tmpdir(), 'probe-video-'))
  try {
    const clip = join(directory, 'colours.mp4')
    const made = spawnSync('ffmpeg', [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=25:d=2',
      '-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=25:d=2',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=25:d=2',
      '-f', 'lavfi', '-i', "sine=frequency=880:duration=6,volume='if(lt(mod(t\\,2)\\,0.3)\\,1\\,0)':eval=frame",
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map', '[v]', '-map', '3:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip,
    ])
    if (made.status !== 0) throw new Error('ffmpeg could not make the clip: ' + made.stderr.toString())
    const clipBytes = (await stat(clip)).size

    // In-memory attachments: the clip is a host file, frames and soundtrack live in maps.
    const images = new Map<string, { ref: Record<string, unknown>; data: Uint8Array }>()
    const files = new Map<string, Uint8Array>()
    const store = {
      imageLimits: { mediaTypes: ['image/jpeg', 'image/png'], maxImageBytes: 8 * 1024 * 1024 },
      async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
        const ref = { attachmentId: 'img-' + (images.size + 1), mediaType: input.mediaType, bytes: input.data.byteLength, width: 320, height: 240 }
        images.set(ref.attachmentId, { ref, data: input.data })
        return ref
      },
      async readImage(ref: { attachmentId: string }) {
        const image = images.get(ref.attachmentId)
        if (image === undefined) throw new Error('unknown image')
        return image
      },
      async saveFile(input: { data: Uint8Array; name?: string }) {
        const id = 'file-' + (files.size + 1)
        files.set(id, input.data)
        return { attachmentId: id, name: input.name ?? id, bytes: input.data.byteLength }
      },
      async *readFileStream(ref: { attachmentId: string }) {
        const data = files.get(ref.attachmentId)
        if (data === undefined) throw new Error('unknown file')
        yield data
      },
      fileHostPath: (ref: { attachmentId: string }) => (ref.attachmentId === 'probe-clip' ? clip : undefined),
    }
    setVideoReadAvailable(true)
    const tool = createVideoReadTool(store as never) as unknown as {
      name: string
      description: string
      parameters: Record<string, unknown>
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown>
      output: { render(args: unknown, value: unknown): unknown[] }
    }
    const client = new ResponsesClient({ credentials: async () => stored } as never, store as never, { fetchFn })
    const messages: Array<Record<string, unknown>> = [
      { role: 'user', content: [{ type: 'text', text: 'The attached video shows solid colours and plays short beeps. Which colours appear, in order, and how many beeps do you hear? Inspect the video before answering, then reply in one line.' }] },
      {
        role: 'user',
        content: [{ type: 'video', attachment: { attachmentId: 'probe-clip', mediaType: 'video/mp4', bytes: clipBytes, name: 'colours.mp4', origin: 'dsh-file' } }],
        source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Attached video colours.mp4 for the next request.' },
      },
    ]
    for (let round = 0; round < 8; round += 1) {
      const options = {
        provider: 'codex-chatgpt',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'low',
        sessionId: 'probe-codex-video',
        tools: [{ name: tool.name, description: tool.description, parameters: tool.parameters }],
        messages,
      }
      let text = ''
      const calls: Array<{ id: string; name: string; arguments: string }> = []
      let replayState: unknown
      for await (const chunk of client.stream(options as never)) {
        const value = chunk as unknown as Record<string, any>
        if (value.type === 'text-delta') text += value.text
        if (value.type === 'block-end' && value.block?.type === 'tool-call') calls.push(value.block)
        if (value.type === 'finish') replayState = value.replayState
      }
      messages.push({
        role: 'assistant',
        content: [...(text !== '' ? [{ type: 'text', text }] : []), ...calls.map(call => ({ type: 'tool-call', ...call }))],
        source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-6.3-astra', replayState },
      })
      if (calls.length === 0) {
        console.log(`[probe] answer after ${requests} requests: ${JSON.stringify(text.trim())}`)
        return
      }
      for (const call of calls) {
        const args = JSON.parse(call.arguments) as Record<string, unknown>
        let content: unknown[]
        try {
          const value = await tool.execute(args, {})
          content = tool.output.render(args, value)
        } catch (error) {
          content = [{ type: 'text', text: error instanceof Error ? error.message : String(error) }]
        }
        const kinds = content.map(block => (block as { type: string }).type)
        console.log(`[probe] round ${round + 1}: ${call.name} ${JSON.stringify(args)} -> ${JSON.stringify(kinds)}`)
        messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: call.id, content }] })
      }
    }
    console.log('[probe] no answer after 8 rounds')
  } finally {
    setVideoReadAvailable(false)
    await rm(directory, { recursive: true, force: true })
  }
}, 300_000)
