import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { QianwenCredentialStore, QianwenSettingsStore } from './token-store.ts'

export interface QianwenMediaStores {
  store: QianwenCredentialStore
  settingsStore: QianwenSettingsStore
}

/** Media generation spends plan credits, so the line and its credential must be usable at call time. */
export async function qianwenMediaSettings(stores: QianwenMediaStores) {
  const settings = await stores.settingsStore.read()
  if (!settings.enabled) {
    throw new HarnessError('Qwen Token Plan is disabled. Enable the line before using its media tools.', 'QIANWEN_LINE_DISABLED')
  }
  return settings
}

export async function qianwenMediaCredential(stores: QianwenMediaStores): Promise<string> {
  await qianwenMediaSettings(stores)
  const credentials = await stores.store.read()
  if (credentials === null) {
    throw new HarnessError('Configure a Qwen Token Plan API key in the subscription hub first.', 'QIANWEN_NOT_CONFIGURED')
  }
  return credentials.apiKey
}

export function qianwenSafeDetail(value: unknown, apiKey?: string, limit = 1000): string {
  const text = value instanceof Error ? value.message : String(value)
  return (apiKey ? text.replaceAll(apiKey, '[REDACTED]') : text).slice(0, limit)
}

export async function qianwenMediaError(response: Response, operation: string, apiKey?: string): Promise<HarnessError> {
  const detail = qianwenSafeDetail(await response.text().catch(() => ''), apiKey, 600)
  return new HarnessError(
    'Qwen Token Plan ' + operation + ' failed (' + response.status + ')' + (detail ? ': ' + detail : '.'),
    'QIANWEN_MEDIA_HTTP_' + response.status,
  )
}

export function qianwenRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function qianwenText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function qianwenSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new HarnessError('Qwen media operation was cancelled.', 'QIANWEN_MEDIA_ABORTED'))
      return
    }
    const abort = (): void => { clearTimeout(timer); reject(new HarnessError('Qwen media operation was cancelled.', 'QIANWEN_MEDIA_ABORTED')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}
