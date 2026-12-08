import { pickLocale, BASE_LINE_EN, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
import type { AccountPoolLabels } from '../../common/account-pool-labels.ts'
import { accountPoolEn, accountPoolZh } from '../../common/account-pool-labels.ts'

export const NS_CODEARTS = 'dsh-codearts'

// The shared account card owns most of this card's copy. Typing these two objects
// as AccountPoolLabels makes a missing shared key a compile error in both languages.
const poolZh = { ...accountPoolZh } satisfies AccountPoolLabels
const poolEn = { ...accountPoolEn } satisfies AccountPoolLabels

export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['loading', 'loginIdle', 'loginHaveAccounts', 'loginComplete', 'loginCompletedAt', 'loginCompleteNoAccount', 'loginError', 'authorizeUrl', 'openAuthorizeUrl', 'loginExpiresAt', 'cancelLogin', 'cancelLoginBusy', 'modelsSection', 'modelsUnavailable', 'refreshCatalog', 'refreshingCatalog', 'selectAll', 'unselectAll', 'modelChecklistCount', 'contextWindowSection', 'contextWindowNoneEnabled', 'contextWindowReset', 'contextWindowResetAll', 'tokens', 'save', 'saving', 'invalidCapacity', 'connection', 'testConnection', 'testingConnection']),
  ...poolZh,
  title: '华为云 CodeArts（码道）',
  pageDesc: '使用华为云账号登录 CodeArts，管理账号池、模型与额度。',

  signingIn: '登录中…',
  loginPending: '等待浏览器完成登录与授权，然后本卡片会自动继续。',
  loginRetryable: '这是可重试的失败，可以重新发起一次登录。',
  loginNotRetryable: '这次失败不会自己好：请检查网络与账号权限，然后重新发起登录。',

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

  modelsHint: '勾选后模型会出现在对话页的模型选择器中；能力说明来自服务端目录。',
  benefitModel: '限时权益',

  contextWindowHint: '默认取目录给出的窗口；可覆盖 DSH 用于压缩和溢出的容量。',

  connectionOk: '连通正常',
  connectionLatency: '往返 {ms} 毫秒',
  connectionFailed: '连接测试失败：{detail}',
  routeOwned: '本插件正在服务该模型路由。',
  routeConflict: '模型路由已被其他 Provider 占用：{detail}。请在 DSH 设置中移除重复配置后重新加载。',
} as const

export const en: Record<keyof typeof zh, string> = {
  ...pickLocale(BASE_LINE_EN, ['loading', 'loginIdle', 'loginComplete', 'loginCompletedAt', 'loginCompleteNoAccount', 'loginError', 'authorizeUrl', 'openAuthorizeUrl', 'loginExpiresAt', 'cancelLogin', 'cancelLoginBusy', 'quotaErrorLabel', 'modelsSection', 'modelsUnavailable', 'refreshCatalog', 'refreshingCatalog', 'selectAll', 'unselectAll', 'modelChecklistCount', 'contextWindowSection', 'contextWindowNoneEnabled', 'contextWindowReset', 'contextWindowResetAll', 'tokens', 'save', 'saving', 'invalidCapacity', 'connection', 'testConnection', 'testingConnection', 'connectionOk', 'routeOwned']),
  ...poolEn,
  title: 'Huawei Cloud CodeArts',
  pageDesc: 'Sign in with a Huawei Cloud account to manage CodeArts accounts, models and quota.',

  signingIn: 'Signing in…',
  loginHaveAccounts: 'The pool already holds {count} account(s), ready to use. Choose “Add Account” above to add another.',
  loginPending: 'Finish sign-in and authorization in the browser; this card then continues on its own.',
  loginRetryable: 'This failure is retryable: start a fresh sign-in.',
  loginNotRetryable: 'This failure will not resolve itself: check the network and account permissions, then start again.',

  manualCallback: 'Submit the callback address by hand',
  manualCallbackHint: 'When the browser callback is blocked, paste the complete callback address here to finish signing in.',
  manualCallbackPlaceholder: 'Paste the complete callback address',
  manualCallbackSubmit: 'Submit callback address',
  manualCallbackSubmitting: 'Submitting…',
  manualCallbackEmpty: 'Paste a callback address first.',

  diagnostics: 'Read status',
  catalogErrorLabel: 'Model catalog read failed',
  quotaRefresh: 'Refresh quota',
  quotaRefreshing: 'Refreshing…',

  modelsHint: 'Checked models appear in the conversation model picker; capability notes come from the server catalog.',
  benefitModel: 'Limited-time benefit',

  contextWindowHint: 'Uses the catalog window by default; override the capacity DSH uses for compaction and overflow.',

  connectionLatency: '{ms} ms round trip',
  connectionFailed: 'Connection test failed: {detail}',
  routeConflict: 'Another provider already owns the model route: {detail}. Remove the duplicate configuration in DSH settings and reload.',
}

export const dictionaries = {
  zh,
  'zh-CN': zh,
  en,
  'en-US': en,
}

export type CodeartsLocaleKey = keyof typeof zh
