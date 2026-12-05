import type { AccountPoolLabels } from '../../common/account-pool-labels.ts'
import { accountPoolEn, accountPoolZh } from '../../common/account-pool-labels.ts'

export const NS_CODEARTS = 'dsh-codearts'

// The shared account card owns most of this card's copy. Typing these two objects
// as AccountPoolLabels makes a missing shared key a compile error in both languages.
const poolZh = { ...accountPoolZh } satisfies AccountPoolLabels
const poolEn = { ...accountPoolEn } satisfies AccountPoolLabels

export const zh = {
  ...poolZh,
  title: '华为云 CodeArts（码道）',
  pageDesc: '使用华为云账号登录 CodeArts，管理账号池、模型与额度。',
  loading: '加载中...',

  signingIn: '登录中…',
  loginIdle: '尚未开始登录。',
  loginHaveAccounts: '号池里已有 {count} 个账号可用。要再加一个就点上面的「添加账号」。',
  loginPending: '等待浏览器完成登录与授权，然后本卡片会自动继续。',
  loginComplete: '登录完成，账号已加入号池。',
  loginCompletedAt: '完成时间：{time}',
  loginCompleteNoAccount: '这次登录完成了，但号池里已经没有这个账号（可能已被删除）。',
  loginError: '登录失败。',
  loginRetryable: '这是可重试的失败，可以重新发起一次登录。',
  loginNotRetryable: '这次失败不会自己好：请检查网络与账号权限，然后重新发起登录。',
  authorizeUrl: '授权页面',
  openAuthorizeUrl: '打开授权页面',
  loginExpiresAt: '本次授权最长可用到 {time}，过期后需要重新发起。',
  cancelLogin: '取消登录',
  cancelLoginBusy: '取消中…',

  manualCallback: '手工提交回调地址',
  manualCallbackHint: '浏览器回调被拦截时，可粘贴完整回调地址完成登录。',
  manualCallbackPlaceholder: '粘贴完整回调地址',
  manualCallbackSubmit: '提交回调地址',
  manualCallbackSubmitting: '提交中…',
  manualCallbackEmpty: '请先粘贴回调地址。',

  diagnostics: '读取提示',
  quotaErrorLabel: '额度读取失败',
  catalogErrorLabel: '模型目录读取失败',
  quotaRefresh: '刷新额度',
  quotaRefreshing: '刷新中…',

  modelsSection: '模型',
  modelsHint: '勾选后模型会出现在对话页的模型选择器中；能力说明来自服务端目录。',
  modelsUnavailable: '暂无可显示的模型。',
  refreshCatalog: '刷新模型目录',
  refreshingCatalog: '刷新中...',
  selectAll: '全选',
  unselectAll: '全不选',
  modelChecklistCount: '{count}/{total}',
  benefitModel: '限时权益',

  contextWindowSection: '模型上下文窗口',
  contextWindowHint: '默认取目录给出的窗口；可覆盖 DSH 用于压缩和溢出的容量。',
  contextWindowNoneEnabled: '还没有勾选任何模型。在上方勾选后，这里会出现该模型的上下文窗口设置。',
  contextWindowReset: '恢复默认',
  contextWindowResetAll: '全部恢复默认',
  tokens: 'tokens',
  save: '保存',
  saving: '保存中...',
  invalidCapacity: '容量格式无效：{value}',

  connection: '连接',
  testConnection: '测试连接',
  testingConnection: '测试中...',
  connectionOk: '连通正常',
  connectionLatency: '往返 {ms} 毫秒',
  connectionFailed: '连接测试失败：{detail}',
  routeOwned: '本插件正在服务该模型路由。',
  routeConflict: '模型路由已被其他 Provider 占用：{detail}。请在 DSH 设置中移除重复配置后重新加载。',
} as const

export const en: Record<keyof typeof zh, string> = {
  ...poolEn,
  title: 'Huawei Cloud CodeArts',
  pageDesc: 'Sign in with a Huawei Cloud account to manage CodeArts accounts, models and quota.',
  loading: 'Loading...',

  signingIn: 'Signing in…',
  loginIdle: 'No sign-in started yet.',
  loginHaveAccounts: 'The pool already holds {count} account(s), ready to use. Choose “Add Account” above to add another.',
  loginPending: 'Finish sign-in and authorization in the browser; this card then continues on its own.',
  loginComplete: 'Signed in — the account joined the pool.',
  loginCompletedAt: 'Signed in at {time}',
  loginCompleteNoAccount: 'That sign-in completed, but the account is no longer in the pool (it may have been deleted).',
  loginError: 'Sign-in failed.',
  loginRetryable: 'This failure is retryable: start a fresh sign-in.',
  loginNotRetryable: 'This failure will not resolve itself: check the network and account permissions, then start again.',
  authorizeUrl: 'Authorization page',
  openAuthorizeUrl: 'Open the authorization page',
  loginExpiresAt: 'This authorization is valid until {time}; after that a new one must be started.',
  cancelLogin: 'Cancel sign-in',
  cancelLoginBusy: 'Cancelling…',

  manualCallback: 'Submit the callback address by hand',
  manualCallbackHint: 'When the browser callback is blocked, paste the complete callback address here to finish signing in.',
  manualCallbackPlaceholder: 'Paste the complete callback address',
  manualCallbackSubmit: 'Submit callback address',
  manualCallbackSubmitting: 'Submitting…',
  manualCallbackEmpty: 'Paste a callback address first.',

  diagnostics: 'Read status',
  quotaErrorLabel: 'Quota read failed',
  catalogErrorLabel: 'Model catalog read failed',
  quotaRefresh: 'Refresh quota',
  quotaRefreshing: 'Refreshing…',

  modelsSection: 'Models',
  modelsHint: 'Checked models appear in the conversation model picker; capability notes come from the server catalog.',
  modelsUnavailable: 'No model to show yet.',
  refreshCatalog: 'Refresh catalog',
  refreshingCatalog: 'Refreshing...',
  selectAll: 'Select all',
  unselectAll: 'Deselect all',
  modelChecklistCount: '{count}/{total}',
  benefitModel: 'Limited-time benefit',

  contextWindowSection: 'Model context windows',
  contextWindowHint: 'Uses the catalog window by default; override the capacity DSH uses for compaction and overflow.',
  contextWindowNoneEnabled: 'No model is checked yet. Check one above and its context window setting appears here.',
  contextWindowReset: 'Restore default',
  contextWindowResetAll: 'Restore all defaults',
  tokens: 'tokens',
  save: 'Save',
  saving: 'Saving...',
  invalidCapacity: 'Invalid capacity: {value}',

  connection: 'Connection',
  testConnection: 'Test connection',
  testingConnection: 'Testing...',
  connectionOk: 'Connection OK',
  connectionLatency: '{ms} ms round trip',
  connectionFailed: 'Connection test failed: {detail}',
  routeOwned: 'This plugin serves the model route.',
  routeConflict: 'Another provider already owns the model route: {detail}. Remove the duplicate configuration in DSH settings and reload.',
}

export const dictionaries = {
  zh,
  'zh-CN': zh,
  en,
  'en-US': en,
}

export type CodeartsLocaleKey = keyof typeof zh
