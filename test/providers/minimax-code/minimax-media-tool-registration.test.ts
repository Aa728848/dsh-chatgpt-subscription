/**
 * Which media tools the plugin actually registers. A line must be enabled and, for image
 * generation, its own image switch must also be on. A disabled line costs no tool schema.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type z from '@deepseek-ai/schemastery'
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, Config as PluginConfig, type Config as PluginConfigShape } from '../../../src/index.ts'
import { preferencesPath } from '../../../src/host/common/file-preferences.ts'
import * as platformStore from '../../../src/host/infra/storage/platform-token-store.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import { KIMI_CODE_PREFERENCES_NAMESPACE, modelSettingsPath as kimiModelSettingsPath } from '../../../src/host/providers/kimi-code/token-store.ts'
import { MINIMAX_CODE_PREFERENCES_NAMESPACE, modelSettingsPath as minimaxModelSettingsPath } from '../../../src/host/providers/minimax-code/token-store.ts'
import { GrokSettingsStore, defaultGrokSettings } from '../../../src/host/providers/grok/token-store.ts'
import { RelayOneSettingsStore, defaultRelayOneSettings } from '../../../src/host/providers/relayone/token-store.ts'
import { Sub2ApiSettingsStore, defaultSub2ApiSettings } from '../../../src/host/providers/sub2api/token-store.ts'
import { QianwenSettingsStore, defaultQianwenSettings } from '../../../src/host/providers/qianwen-token-plan/token-store.ts'
import { PREFERENCES_NAMESPACE } from '../../../src/shared/preferences.ts'

type SettingsValue = Record<string, unknown>
interface LineSwitches {
  codex?: boolean
  codexImage?: boolean
  kimi?: boolean
  relayone?: boolean
  relayoneImage?: boolean
  sub2api?: boolean
  sub2apiImage?: boolean
  grok?: boolean
  grokImage?: boolean
  qianwen?: boolean
  qianwenImage?: boolean
}

interface MountOptions {
  /** False exercises the file-backed preference stores used without a settings service. */
  settingsRegistered?: boolean
}

const IMAGE_TOOLS = [
  'codex_image_generate',
  'minimax_generate_image',
  'relayone_generate_image',
  'sub2api_generate_image',
  'grok_imagine_image',
  'qwen_generate_image',
] as const
const MEDIA_TOOLS = [
  'codex_image_generate',
  'kimi_attach_video',
  'minimax_understand_video',
  'minimax_generate_video',
  'minimax_generate_image',
  'minimax_search_images',
  'minimax_reverse_image_search',
  'minimax_list_voices',
  'minimax_generate_speech',
  'minimax_generate_music',
  'minimax_understand_audio',
  'minimax_transcribe_audio',
  'relayone_generate_image',
  'relayone_generate_video',
  'sub2api_generate_image',
  'grok_imagine_image',
  'grok_imagine_video',
  'qwen_generate_image',
  'qwen_generate_video',
] as const
const MINIMAX_MEDIA_TOOLS = MEDIA_TOOLS.filter(name => name.startsWith('minimax_'))

const disposers: Array<() => void> = []

/** Wait for asynchronous line gates and the host registry lookup without a fixed delay. */
async function expectRegistered(tools: readonly string[], names: readonly string[]): Promise<void> {
  for (const name of names) await vi.waitFor(() => expect(tools).toContain(name), { timeout: 5000 })
}

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/**
 * Mount the whole plugin against a fake host. @param minimaxSettings - the persisted document the MiniMax
 * settings scope answers with. @param config - core registration-time settings under test. @param lines -
 * line switches; every switch defaults on so a test can turn off one condition at a time.
 * @returns every tool name the plugin registered after asynchronous line gates settle.
 */
async function mountPlugin(
  minimaxSettings: SettingsValue,
  config: Pick<PluginConfigShape, 'mediaTools'> = {},
  lines: LineSwitches = {},
  options: MountOptions = {},
): Promise<string[]> {
  const registeredTools: string[] = []
  const adapters = new Map<string, LlmAdapter>()
  const services: Record<string, unknown> = {}
  const ctx = {
    effect: (setup: () => () => void) => { disposers.push(setup()) },
    inject: (_deps: string[], setup: (scope: Context) => void): void => setup(ctx as unknown as Context),
    get: (name: string) => services[name],
    on: () => () => undefined,
    settings: options.settingsRegistered === false ? undefined : {
      register(namespace: string, schema: z<SettingsValue>) {
        const value = schema(namespace === PREFERENCES_NAMESPACE
          ? { proxyMode: 'direct', enabled: lines.codex ?? true, imageTools: lines.codexImage ?? true }
          : namespace === KIMI_CODE_PREFERENCES_NAMESPACE
            ? { enabled: lines.kimi ?? true }
            : namespace === MINIMAX_CODE_PREFERENCES_NAMESPACE
              ? minimaxSettings
              : {})
        return {
          get: () => value,
          update: async () => value,
          watch: () => () => undefined,
        }
      },
    },
    llm: {
      registerAdapter(providers: string[], adapter: LlmAdapter) {
        for (const provider of providers) adapters.set(provider, adapter)
        return () => { for (const provider of providers) adapters.delete(provider) }
      },
    },
    webServer: { host: '127.0.0.1', port: 3000, register: () => () => undefined },
    tools: {
      register(tool: { name: string }) {
        registeredTools.push(tool.name)
        return () => undefined
      },
    },
    web: { registerSearchProvider: () => () => undefined, registerFetchProvider: () => () => undefined },
    attachments: {},
    loader: { entries: () => [] },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }
  Object.assign(services, {
    llm: ctx.llm,
    webServer: ctx.webServer,
    tools: ctx.tools,
    attachments: ctx.attachments,
    loader: ctx.loader,
    settings: { installSection: () => undefined },
  })

  const codexStore = new MemoryTokenStore()
  void codexStore.save({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 })
  vi.spyOn(platformStore, 'createPlatformTokenStore').mockReturnValue(codexStore)
  vi.spyOn(RelayOneSettingsStore.prototype, 'read').mockResolvedValue({
    ...defaultRelayOneSettings(),
    enabled: lines.relayone ?? true,
    imageTools: lines.relayoneImage ?? true,
  })
  vi.spyOn(Sub2ApiSettingsStore.prototype, 'read').mockResolvedValue({
    ...defaultSub2ApiSettings(),
    enabled: lines.sub2api ?? true,
    imageTools: lines.sub2apiImage ?? true,
  })
  vi.spyOn(GrokSettingsStore.prototype, 'read').mockResolvedValue({
    ...defaultGrokSettings(),
    enabled: lines.grok ?? true,
    imageTools: lines.grokImage ?? true,
  })
  vi.spyOn(QianwenSettingsStore.prototype, 'read').mockResolvedValue({
    ...defaultQianwenSettings(),
    enabled: lines.qianwen ?? true,
    imageTools: lines.qianwenImage ?? true,
  })

  apply(ctx as unknown as Context, config)
  expect(adapters.size).toBeGreaterThan(0)
  // Let already-settled line gates finish; positive async registrations are awaited by the test.
  await new Promise(resolve => setImmediate(resolve))
  return registeredTools
}

describe('media tools follow the line switches', () => {
  it('registers every media tool when each line and image switch is on', async () => {
    const tools = await mountPlugin({ enabled: true, imageTools: true })
    await expectRegistered(tools, MEDIA_TOOLS)
    expect(tools).not.toContain('progress_update')
    expect(tools).toContain('dispatch_ledger')
  })

  it('registers no image tool when the line is enabled but its image switch is off', async () => {
    const tools = await mountPlugin({ enabled: true, imageTools: false }, {}, {
      codexImage: false,
      relayoneImage: false,
      sub2apiImage: false,
      grokImage: false,
      qianwenImage: false,
    })
    for (const name of IMAGE_TOOLS) expect(tools).not.toContain(name)
    // Non-image media from those same enabled lines remains available.
    await expectRegistered(tools, ['kimi_attach_video', 'minimax_understand_video', 'minimax_generate_video', 'relayone_generate_video', 'grok_imagine_video', 'qwen_generate_video'])
  })

  it('registers no media tool from a disabled line, even when its image switch is on', async () => {
    const tools = await mountPlugin({ enabled: false, imageTools: true }, {}, {
      codex: false,
      kimi: false,
      relayone: false,
      sub2api: false,
      grok: false,
      qianwen: false,
    })
    for (const name of MEDIA_TOOLS) expect(tools).not.toContain(name)
    expect(tools).toContain('dispatch_ledger')
  })

  it('treats MiniMax documents without an explicit image switch as off but keeps its other media', async () => {
    const tools = await mountPlugin({})
    await expectRegistered(tools, MINIMAX_MEDIA_TOOLS.filter(name => name !== 'minimax_generate_image'))
    expect(tools).not.toContain('minimax_generate_image')
  })

  it('registers none of the media tools when the global switch is off', async () => {
    const disabled = await mountPlugin({ enabled: true, imageTools: true }, { mediaTools: { get: () => false } })
    for (const name of MEDIA_TOOLS) expect(disabled).not.toContain(name)
    expect(disabled).toContain('dispatch_ledger')
  })

  it('keeps the global switch authoritative even when every line switch is on', async () => {
    const disabled = await mountPlugin({ enabled: true, imageTools: true }, { mediaTools: { get: () => false } })
    for (const name of MEDIA_TOOLS) expect(disabled).not.toContain(name)
  })

  it('parses mediaTools as a default-on volatile setting that can be saved', () => {
    expect(PluginConfig({}).mediaTools?.get()).toBe(true)
    expect(PluginConfig({ mediaTools: true }).mediaTools?.get()).toBe(true)
    expect(PluginConfig({ mediaTools: false }).mediaTools?.get()).toBe(false)
  })

  it('waits for file-backed line preferences before registering media tools', async () => {
    await fs.mkdir(path.dirname(preferencesPath()), { recursive: true })
    await fs.writeFile(preferencesPath(), JSON.stringify({ enabled: true, imageTools: true }))
    await fs.writeFile(kimiModelSettingsPath(), JSON.stringify({ enabled: false }))
    await fs.writeFile(minimaxModelSettingsPath(), JSON.stringify({ enabled: false, imageTools: true }))

    const tools = await mountPlugin({}, {}, {}, { settingsRegistered: false })
    // Codex also registers through an asynchronous gate; once its tool appears,
    // the file reads that started before it have settled as well.
    for (let attempt = 0; attempt < 50 && !tools.includes('codex_image_generate'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(tools).toContain('codex_image_generate')
    expect(tools).not.toContain('kimi_attach_video')
    for (const name of MINIMAX_MEDIA_TOOLS) expect(tools).not.toContain(name)
  })
})
