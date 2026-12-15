import { pickLocale, BASE_LINE_EN, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
import type { OpenCodeZenReasoningEffort } from '../../../shared/opencode-zen-contracts.ts'

export const NS_ZEN = 'dsh-opencode-zen' as const

export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['keySection', 'saveKey', 'testConnection', 'connectionOk', 'connectionFailed', 'defaultEffort', 'selectAll', 'clearAll', 'contextSection', 'tokens', 'save', 'reset', 'resetAll', 'cacheHitRatio', 'moreNotes']),
  title: 'OpenCode Zen',
  pageDesc: '免费模型免 Key 可用，付费模型填入 Key 后启用。',
  loading: '正在读取线路状态…',
  keyPlaceholder: '粘贴 OpenCode Zen 的 API Key（可选）',
  savingKey: '保存中…',
  removeKey: '移除 Key',
  removingKey: '移除中…',
  keyConfigured: '已保存 Key：付费模型可用。',
  keyMissing: '未保存 Key：免费模型照常可用，付费模型会提示缺少凭据。',
  freeHint: '免费模型由上游限额，被限流时会明确报错而不是静默失败。',
  storagePath: '凭据存储位置',
  secureNote: 'Key 由系统加密存储（Windows DPAPI / macOS Keychain / Linux Secret Service），不会出现在网页响应里。',
  testingConnection: '测试中…',
  latency: '耗时 {ms} ms',
  routeOwned: '本线路持有该 provider id 的路由。',
  routeConflict: '路由被其它插件占用：{detail}',
  thinkingSection: '思考档位',
  effortHint: '模型目录声明了哪些档位，就只会发送哪些档位；模型不支持时该设置不生效。',
  effortDefault: '跟随模型默认',
  effortMinimal: 'minimal',
  effortLow: 'low',
  effortMedium: 'medium',
  effortHigh: 'high',
  effortMax: 'max',
  modelsSection: '模型清单',
  modelsHint: '目录来自上游实时清单；冷启动先读本地快照，再在后台刷新。',
  selectionHint: '取消勾选会从模型选择器里移除该模型；一个都不勾表示全部关闭。',
  contextHint: '覆盖值只影响本地的上下文预算，不改变上游能力。',
  saving: '保存中…',
  contextEmpty: '还没有启用任何模型，先在上面的模型清单里勾选。',
  cacheSection: '缓存命中',
  cacheDesc: '命中率来自上游返回的缓存读取用量；没有测量结果时显示占位而不是 0%。',
  cacheNoData: '暂无测量',
  cacheReset: '清零',
  refreshModels: '刷新目录',
  refreshingModels: '刷新中…',
  dashboard: '打开 OpenCode Zen',
  keyNote: '免费模型不需要 Key；保存 Key 后付费模型才会被计费并把用量记到该 Key 上。',
  catalogNote: '目录里既有 chat-completions 模型，也有只提供 responses / messages 形状的模型；按目录声明的形状选择协议。',
  freeModelCount: '免费模型 {count} 个',
} as const

export type ZenLocaleKey = keyof typeof zh

export const en: Record<ZenLocaleKey, string> = {
  ...pickLocale(BASE_LINE_EN, ['saveKey', 'removeKey', 'testConnection', 'connectionOk', 'connectionFailed', 'modelsSection', 'selectAll', 'clearAll', 'contextSection', 'tokens', 'save', 'reset', 'resetAll', 'cacheHitRatio']),
  title: 'OpenCode Zen',
  pageDesc: 'Free models need no key; paid models unlock with one.',
  loading: 'Reading line status…',
  keySection: 'API key',
  keyPlaceholder: 'Paste an OpenCode Zen API key (optional)',
  savingKey: 'Saving…',
  removingKey: 'Removing…',
  keyConfigured: 'A key is stored: paid models are available.',
  keyMissing: 'No key stored: the free models keep working, paid ones report a missing credential.',
  freeHint: 'The free tier is rate limited upstream; a refusal is reported, never hidden.',
  storagePath: 'Credential storage',
  secureNote: 'The key is encrypted by the OS (DPAPI / Keychain / Secret Service) and never appears in a web response.',
  testingConnection: 'Testing…',
  latency: 'took {ms} ms',
  routeOwned: 'This line holds the route for its provider id.',
  routeConflict: 'Another plugin holds this route: {detail}',
  thinkingSection: 'Reasoning effort',
  defaultEffort: 'Default effort',
  effortHint: 'Only efforts the catalog declares are ever sent; a model without any ignores this.',
  effortDefault: 'Follow the model',
  effortMinimal: 'minimal',
  effortLow: 'low',
  effortMedium: 'medium',
  effortHigh: 'high',
  effortMax: 'max',
  modelsHint: 'The catalog comes from the live listing; a cold start reads the local snapshot first.',
  selectionHint: 'Clearing a box removes that model from the picker; clearing every box means all off.',
  contextHint: 'An override only changes the local context budget, never the upstream capability.',
  saving: 'Saving…',
  contextEmpty: 'No model is enabled yet; tick one in the list above.',
  cacheSection: 'Cache hits',
  cacheDesc: 'The ratio comes from upstream cache-read usage; with no measurement it shows a placeholder, never 0%.',
  cacheNoData: 'Not measured yet',
  cacheReset: 'Reset',
  refreshModels: 'Refresh catalog',
  refreshingModels: 'Refreshing…',
  dashboard: 'Open OpenCode Zen',
  moreNotes: 'More',
  keyNote: 'Free models need no key; a stored key is what lets the paid models be billed to it.',
  catalogNote: 'The catalog carries chat-completions models and models served only in the responses or messages shape; the protocol follows the shape the catalog declares.',
  freeModelCount: '{count} free models',
}

export const dictionaries = { zh, en }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'dsh-opencode-zen': ZenLocaleKey }
}

export const EFFORT_KEYS: Record<OpenCodeZenReasoningEffort, ZenLocaleKey> = {
  minimal: 'effortMinimal',
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  max: 'effortMax',
}
