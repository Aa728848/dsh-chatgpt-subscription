import { t } from '../../common/i18n/index.ts'
import { sharedPrefixGroupKey } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { StreamTimingRecord } from '../../common/stream-timing.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import {
  SingleKeyChatAdapter,
  bindSingleKeyAdapterSpec,
  cacheTtlToMs,
  createSingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import { catalogModelOptions, resolveQianwenModel } from './model-catalog.ts'
import { QianwenCredentialStore, QianwenSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, QIANWEN_CHAT_COMPLETIONS_URL, qianwenHeaders } from './types.ts'
import {
  assertQianwenStreamComplete,
  buildQianwenChatRequest,
  classifyQianwenFailure,
  closeQianwenStream,
  createQianwenStreamState,
  offloadOldestQianwenRequestImages,
  processQianwenStreamLine,
  readQianwenCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { qianwenPromptTokens, recordQianwenCacheUsage } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)

/** 目录的图片/视频布尔值必须完整投影到 DSH 的输入模态，否则视频附件会在准入层被拒。 */
function qianwenInputModalities(entry: { supportsImages: boolean; supportsVideo?: boolean }): Array<'text' | 'image' | 'video'> {
  const modalities: Array<'text' | 'image' | 'video'> = ['text']
  if (entry.supportsImages) modalities.push('image')
  if (entry.supportsVideo) modalities.push('video')
  return modalities
}

export interface QianwenAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
  /** 诊断缝：只在部署显式开启时记录首字三段耗时。 */
  timing?: (record: StreamTimingRecord) => void
}

export class QianwenTokenPlanAdapter extends SingleKeyChatAdapter {
  constructor(
    store: QianwenCredentialStore = new QianwenCredentialStore(),
    settingsStore: QianwenSettingsStore = new QianwenSettingsStore(),
    options: QianwenAdapterOptions = {},
  ) {
    super(bindSingleKeyAdapterSpec({
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      runtime,
      readCredentials: () => store.read(),
      readSettings: () => settingsStore.read(),
      missingCredentialMessage: () => t('qwen.notConfigured'),
      listCatalogOptions: settings => catalogModelOptions(settings),
      resolveCatalogEntry: model => {
        const entry = resolveQianwenModel(model)
        return { ...entry, contextWindow: entry.defaultContextWindow }
      },
      inputModalities: qianwenInputModalities,
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestQianwenRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials }) => {
        const ttl = cacheTtlToMs(settings.cacheTtl)
        return {
          url: QIANWEN_CHAT_COMPLETIONS_URL,
          headers: qianwenHeaders(credentials.apiKey),
          built: buildQianwenChatRequest(requestOptions, images, settings),
          groupKey: settings.cacheEnabled
            ? sharedPrefixGroupKey(PROVIDER_ID, requestOptions, 'token-plan', 'single-key')
            : undefined,
          coordinationTtlMs: settings.cacheEnabled ? ttl : undefined,
          cacheTtlMs: ttl,
        }
      },
      classifyFailure: classifyQianwenFailure,
      createStreamState: (meta, built) => createQianwenStreamState({
        sessionId: meta.sessionId,
        model: meta.model,
        summaryMode: built.summaryMode,
        encryptedReplays: built.encryptedReplays,
        missingEncryptedContent: built.missingEncryptedContent,
      }),
      processStreamLine: processQianwenStreamLine,
      assertStreamComplete: assertQianwenStreamComplete,
      closeStream: closeQianwenStream,
      readCacheUsage: readQianwenCacheUsage,
      recordCacheUsage: recordQianwenCacheUsage,
      promptTokens: qianwenPromptTokens,
    }), options)
  }
}

export function readQianwenCacheHint(
  sessionId: string | undefined,
  settings: { cacheEnabled: boolean; cacheTtl: '5m' | '1h' },
): { idleMs: number; totalTokens: number } | null {
  if (!settings.cacheEnabled) return null
  return runtime.readCacheHint(sessionId, cacheTtlToMs(settings.cacheTtl))
}
export { PROVIDER_ID, PROVIDER_NAME }
