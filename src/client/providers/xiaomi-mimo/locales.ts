import { pickLocale, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
export const NS_XIAOMI_MIMO = 'dsh-xiaomi-mimo'
export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['loading', 'moreNotes', 'keySection', 'keyConfigured', 'saveKey', 'savingKey', 'removeKey', 'removingKey', 'storagePath', 'testConnection', 'testingConnection', 'connectionOk', 'connectionFailed', 'latency', 'cacheHitRatio', 'thinkingSection', 'effortMinimal', 'modelsSection', 'selectAll', 'clearAll', 'selectionHint', 'contextEmpty', 'tokens', 'save', 'saving', 'reset', 'resetAll', 'invalidCapacity', 'imageDetail', 'detailLow', 'detailHigh', 'noQuota']),
  title: 'Xiaomi MiMo Token Plan（Xiaomi MiMo）',
  pageDesc: '用套餐专属 Key 调用 MiMo，支持缓存、思考与视觉预算。',
  keyMissing: '尚未配置 API Key。请在Xiaomi MiMo Token Plan 控制台创建套餐专属 Key。',
  keyPlaceholder: '粘贴 Token Plan API Key（sk-sp-…）',
  routeOwned: '本插件正在服务该模型路由。',
  routeConflict: '模型路由被其他 Provider 占用：{detail}',
  cacheSection: '显式缓存',
  cacheDesc: 'MiMo V2.6 自动断点与稳定前缀断点共同复用输入；用量统计见 DSH 自带的使用统计与Xiaomi MiMo用量控制台。',
  cacheEnabled: '启用显式缓存',
  cacheTtl: '缓存 TTL',
  ttl5m: '5 分钟（5m）',
  ttl1h: '1 小时（1h）',
  cacheHint: '缓存可能已过期：距最近请求约 {minutes} 分钟。',
  defaultEffort: '默认推理档位',
  effortDefault: '跟随上游默认（high）',
  effortNone: '关闭（none）',
  effortLow: '低（low）',
  effortMedium: '中（medium）',
  effortHigh: '高（high）',
  effortXhigh: '很高（xhigh）',
  effortMax: '最高（max）',
  effortHint: '所选档位原样发给上游；本线路不自动降档，也不同时发送 thinking_budget。会话中的档位选择优先于此默认值。',
  thinkingSummary: '启用 CoT 摘要与密文回放',
  thinkingSummaryHint: 'MiMo V2.6-Max 显示思考摘要，原样保存并回放 encrypted_content；密文不会进入可见正文或日志。',
  modelsHint: '勾选后模型才会出现在对话模型选择器中；preview 是上游限时模型，正式使用建议选择 qwen4-max。',
  contextSection: '模型上下文窗口',
  contextHint: '覆盖值用于 DSH 压缩与溢出规划；默认 1M，可输入 256K、512K、1M 等容量。',
  visionSection: '视觉预算',
  detailAuto: 'auto（默认上限）',
  maxPixels: 'max_pixels（可选）',
  maxPixelsPlaceholder: '留空使用线路默认',
  maxPixelsSave: '保存视觉预算',
  maxPixelsReset: '恢复默认',
  invalidPixels: 'max_pixels 必须是 65536 至 16777216 的整数。',
  visionHint: '普通截图建议使用 auto/low；OCR 或细小文字可切换 high。显式 max_pixels 优先。',
  region: '套餐区域',
  regionHint: '套餐 Key 只在所属区域的站点有效；选错区域会直接报鉴权失败。',
  quotaUnsupported: '上游不提供可读取的额度接口：本线路不显示剩余额度，请到控制台查看。',
  dashboard: '打开 Xiaomi MiMo Token Plan 控制台',
  composerLabel: 'MiMo 缓存',
  proxy: '代理',
} as const
export type XiaomiMimoLocaleKey = keyof typeof zh
export const en: Record<XiaomiMimoLocaleKey, string> = {
  title: 'Xiaomi MiMo Token Plan', pageDesc: 'Use a plan key for MiMo, with caching, thinking, and visual budgets.', loading: 'Loading...', moreNotes: 'More details',
  keySection: 'API key', keyConfigured: 'A dedicated plan key is configured and stored only in the host credential store.', keyMissing: 'No API key yet. Create a dedicated key in the XiaomiMimo Token Plan console.', keyPlaceholder: 'Paste Token Plan API key (sk-sp-…)', saveKey: 'Save key', savingKey: 'Saving...', removeKey: 'Remove key', removingKey: 'Removing...', storagePath: 'Credential store',
  testConnection: 'Test connection', testingConnection: 'Testing...', connectionOk: 'Connection OK', connectionFailed: 'Connection failed', latency: '{ms} ms round trip', routeOwned: 'This plugin serves the model route.', routeConflict: 'Another provider owns the model route: {detail}',
  cacheSection: 'Explicit cache', cacheDesc: 'MiMo V2.6 automatic and stable-prefix breakpoints reuse input; usage figures live in DSH built-in usage stats and the XiaomiMimo usage console.', cacheEnabled: 'Enable explicit cache', cacheTtl: 'Cache TTL', ttl5m: '5 minutes (5m)', ttl1h: '1 hour (1h)', cacheHitRatio: 'Cache hit ratio', cacheHint: 'The cache may be cold: about {minutes} minutes since the latest request.',
  thinkingSection: 'Thinking', defaultEffort: 'Default reasoning effort', effortDefault: 'Upstream default (high)', effortNone: 'Off (none)', effortMinimal: 'Minimal', effortLow: 'Low', effortMedium: 'Medium', effortHigh: 'High', effortXhigh: 'Very high (xhigh)', effortMax: 'Max', effortHint: 'The selected value is sent verbatim. This line never lowers it automatically and never sends thinking_budget alongside it. A per-conversation selection wins.', thinkingSummary: 'Enable CoT summary and encrypted replay', thinkingSummaryHint: 'MiMo V2.6-Max displays a summary and preserves encrypted_content verbatim for replay; ciphertext never enters visible content or logs.',
  modelsSection: 'Models', modelsHint: 'Only checked models appear in the picker. Preview is time-limited upstream; prefer qwen4-max for stable use.', selectAll: 'Select all', clearAll: 'Clear all', selectionHint: 'An explicitly empty selection disables every model on this line; it differs from the first-run default.',
  contextSection: 'Model context windows', contextHint: 'Overrides guide DSH compaction and overflow planning. The default is 1M; values such as 256K, 512K and 1M are accepted.', contextEmpty: 'No models are checked.', tokens: 'tokens', save: 'Save', saving: 'Saving...', reset: 'Restore default', resetAll: 'Restore all defaults', invalidCapacity: 'Invalid capacity: {value}',
  visionSection: 'Visual budget', imageDetail: 'Image detail', detailLow: 'low (lower cost)', detailAuto: 'auto (default cap)', detailHigh: 'high (more detail)', maxPixels: 'max_pixels (optional)', maxPixelsPlaceholder: 'Blank uses the line default', maxPixelsSave: 'Save visual budget', maxPixelsReset: 'Restore default', invalidPixels: 'max_pixels must be an integer from 65536 through 16777216.', visionHint: 'Use auto/low for ordinary screenshots and high for OCR or small text. Explicit max_pixels wins.',
  dashboard: 'Open the Xiaomi MiMo Token Plan console', region: 'Plan region', regionHint: 'A plan key is valid only on its own region host; another region fails authentication.', quotaUnsupported: 'The upstream publishes no readable quota interface, so this line shows no remaining quota — check the console.', composerLabel: 'MiMo cache', noQuota: 'No quota data', proxy: 'Proxy',
}

export const dictionaries = { zh, en }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'dsh-xiaomi-mimo': XiaomiMimoLocaleKey }
}
