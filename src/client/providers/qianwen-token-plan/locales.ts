import { pickLocale, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
export const NS_QIANWEN = 'dsh-qianwen-token-plan'
export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['loading', 'moreNotes', 'keySection', 'keyConfigured', 'saveKey', 'savingKey', 'removeKey', 'removingKey', 'storagePath', 'testConnection', 'testingConnection', 'connectionOk', 'connectionFailed', 'latency', 'cacheHitRatio', 'thinkingSection', 'effortMinimal', 'modelsSection', 'selectAll', 'clearAll', 'selectionHint', 'contextEmpty', 'tokens', 'save', 'saving', 'reset', 'resetAll', 'invalidCapacity', 'imageDetail', 'detailLow', 'detailHigh', 'noQuota']),
  title: 'Qwen Token Plan（千问）',
  pageDesc: '用套餐专属 Key 调用 Qwen，支持缓存、思考与视觉预算。',
  keyMissing: '尚未配置 API Key。请在千问 Token Plan 控制台创建套餐专属 Key。',
  keyPlaceholder: '粘贴 Token Plan API Key（sk-sp-…）',
  routeOwned: '本插件正在服务该模型路由。',
  routeConflict: '模型路由被其他 Provider 占用：{detail}',
  cacheSection: '显式缓存',
  cacheDesc: 'Qwen4 自动断点与稳定前缀断点共同复用输入；用量统计见 DSH 自带的使用统计与千问用量控制台。',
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
  thinkingSummaryHint: 'Qwen4-Max 显示思考摘要，原样保存并回放 encrypted_content；密文不会进入可见正文或日志。',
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
  imageTools: '启用生图工具',
  imageToolsHint: '仅当本线路已启用且此开关开启时才提供千问生图工具；视频工具随线路启用。修改后重载插件生效，默认关闭。',
  dashboard: '打开千问用量控制台',
  composerLabel: 'Qwen 缓存',
  proxy: '代理',
} as const
export type QianwenLocaleKey = keyof typeof zh
export const en: Record<QianwenLocaleKey, string> = {
  title: 'Qwen Token Plan', pageDesc: 'Use a plan key for Qwen, with caching, thinking, and visual budgets.', loading: 'Loading...', moreNotes: 'More details',
  keySection: 'API key', keyConfigured: 'A dedicated plan key is configured and stored only in the host credential store.', keyMissing: 'No API key yet. Create a dedicated key in the Qianwen Token Plan console.', keyPlaceholder: 'Paste Token Plan API key (sk-sp-…)', saveKey: 'Save key', savingKey: 'Saving...', removeKey: 'Remove key', removingKey: 'Removing...', storagePath: 'Credential store',
  testConnection: 'Test connection', testingConnection: 'Testing...', connectionOk: 'Connection OK', connectionFailed: 'Connection failed', latency: '{ms} ms round trip', routeOwned: 'This plugin serves the model route.', routeConflict: 'Another provider owns the model route: {detail}',
  cacheSection: 'Explicit cache', cacheDesc: 'Qwen4 automatic and stable-prefix breakpoints reuse input; usage figures live in DSH built-in usage stats and the Qianwen usage console.', cacheEnabled: 'Enable explicit cache', cacheTtl: 'Cache TTL', ttl5m: '5 minutes (5m)', ttl1h: '1 hour (1h)', cacheHitRatio: 'Cache hit ratio', cacheHint: 'The cache may be cold: about {minutes} minutes since the latest request.',
  thinkingSection: 'Thinking', defaultEffort: 'Default reasoning effort', effortDefault: 'Upstream default (high)', effortNone: 'Off (none)', effortMinimal: 'Minimal', effortLow: 'Low', effortMedium: 'Medium', effortHigh: 'High', effortXhigh: 'Very high (xhigh)', effortMax: 'Max', effortHint: 'The selected value is sent verbatim. This line never lowers it automatically and never sends thinking_budget alongside it. A per-conversation selection wins.', thinkingSummary: 'Enable CoT summary and encrypted replay', thinkingSummaryHint: 'Qwen4-Max displays a summary and preserves encrypted_content verbatim for replay; ciphertext never enters visible content or logs.',
  modelsSection: 'Models', modelsHint: 'Only checked models appear in the picker. Preview is time-limited upstream; prefer qwen4-max for stable use.', selectAll: 'Select all', clearAll: 'Clear all', selectionHint: 'An explicitly empty selection disables every model on this line; it differs from the first-run default.',
  contextSection: 'Model context windows', contextHint: 'Overrides guide DSH compaction and overflow planning. The default is 1M; values such as 256K, 512K and 1M are accepted.', contextEmpty: 'No models are checked.', tokens: 'tokens', save: 'Save', saving: 'Saving...', reset: 'Restore default', resetAll: 'Restore all defaults', invalidCapacity: 'Invalid capacity: {value}',
  visionSection: 'Visual budget', imageDetail: 'Image detail', detailLow: 'low (lower cost)', detailAuto: 'auto (default cap)', detailHigh: 'high (more detail)', maxPixels: 'max_pixels (optional)', maxPixelsPlaceholder: 'Blank uses the line default', maxPixelsSave: 'Save visual budget', maxPixelsReset: 'Restore default', invalidPixels: 'max_pixels must be an integer from 65536 through 16777216.', visionHint: 'Use auto/low for ordinary screenshots and high for OCR or small text. Explicit max_pixels wins.',
  imageTools: 'Enable image generation', imageToolsHint: 'Offer the Qwen image tool only while this line is enabled and this switch is on. The video tool follows the line switch. Reload the plugin after changing it; off by default.',
  dashboard: 'Open Qianwen usage console', composerLabel: 'Qwen cache', noQuota: 'No quota data', proxy: 'Proxy',
}

export const dictionaries = { zh, en }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'dsh-qianwen-token-plan': QianwenLocaleKey }
}
