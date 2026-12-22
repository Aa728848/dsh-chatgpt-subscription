import { pickLocale, BASE_LINE_EN, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
import { accountPoolEn, accountPoolZh } from '../../common/account-pool-labels.ts'

/** Locale namespace of the Copilot card, registered by the client entry. */
export const NS_COPILOT = 'dsh-copilot'

export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['loading', 'cancelSignIn', 'modelsSection', 'refreshCatalog', 'refreshingCatalog', 'selectAll', 'unselectAll', 'defaultReasoningEffort', 'defaultEffortAuto', 'effortLow', 'effortMedium', 'effortHigh', 'effortMax', 'contextWindowReset', 'contextWindowResetAll', 'save', 'saving', 'tokens', 'refreshingQuota', 'routeOwned', 'moreNotes']),
  ...accountPoolZh,
  title: 'GitHub Copilot（订阅）',
  effortXhigh: '很高（xhigh）',
  pageDesc: '用 GitHub 账号的设备码登录，订阅自带的额度由该账号承担。',
  signIn: '登录 GitHub',
  signInPending: '等待在 GitHub 完成授权',
  signInCode: '在 GitHub 输入这个代码',
  signInOpen: '打开授权页',
  signedOut: '尚未登录任何 GitHub 账号。',
  poolHolds: '账号池中已有 {count} 个账号（本进程未启动新的登录）。',
  otherGroup: '其他',
  modelsHint: '勾选后模型才会出现在对话页的模型选择列表里。目录来自 Copilot 的实时列表，离线时用上次的快照。',
  enhanced: '思考与上下文',
  defaultReasoningEffortHint: '只列出已勾选模型实际支持的档位；留空时用模型默认值。',
  contextWindowHint: '默认取模型目录的上下文长度，可按模型覆盖。',
  contextWindowResetAllConfirm: '确定把所有模型的上下文窗口恢复为默认值吗？',
  contextWindowNoneEnabled: '还没有勾选模型。',
  refreshQuota: '刷新额度',
  authMethod: '认证方式',
  authMethodOauth: 'GitHub 设备码登录',
  planUnknown: '未知套餐',
  routeConflict: '模型路由已被其他 Provider 占用：{detail}。请移除重复配置后重试。',
  riskNote: '风险提示：本线路按官方客户端身份发送请求，可能违反 GitHub 的服务条款。',
  storageNote: 'GitHub 令牌与会话令牌只保存在本机的加密凭据库中，不会出现在 Web 接口里。',
  composerLabel: 'Copilot 剩余额度',
} as const

export type CopilotDict = Record<keyof typeof zh, string>

export const en: CopilotDict = {
  ...pickLocale(BASE_LINE_EN, ['loading', 'modelsSection', 'otherGroup', 'refreshCatalog', 'refreshingCatalog', 'selectAll', 'defaultReasoningEffort', 'defaultEffortAuto', 'effortLow', 'effortMedium', 'effortHigh', 'effortMax', 'save', 'saving', 'tokens', 'refreshQuota', 'refreshingQuota', 'moreNotes']),
  ...accountPoolEn,
  title: 'GitHub Copilot',
  effortXhigh: 'Very high (xhigh)',
  pageDesc: 'Sign in with a GitHub device code; the subscription quota belongs to that account.',
  signIn: 'Sign in to GitHub',
  signInPending: 'Waiting for the GitHub authorization',
  signInCode: 'Enter this code on GitHub',
  signInOpen: 'Open the authorization page',
  cancelSignIn: 'Cancel sign-in',
  signedOut: 'No GitHub account is signed in yet.',
  poolHolds: 'The pool already holds {count} accounts (this process started no new sign-in).',
  modelsHint: 'Only checked models appear in the conversation model picker. The catalog comes from Copilot\'s live listing, with the last snapshot offline.',
  unselectAll: 'Clear all',
  enhanced: 'Reasoning and context',
  defaultReasoningEffortHint: 'Only levels the checked models actually support are offered; leave unset for the model default.',
  contextWindowHint: 'Catalog context lengths are used by default and can be overridden per model.',
  contextWindowReset: 'Reset',
  contextWindowResetAll: 'Reset all',
  contextWindowResetAllConfirm: 'Reset every model context window to its catalog default?',
  contextWindowNoneEnabled: 'No models are checked yet.',
  authMethod: 'Authentication',
  authMethodOauth: 'GitHub device sign-in',
  planUnknown: 'Unknown plan',
  routeOwned: 'This plugin owns the model route',
  routeConflict: 'Another Provider owns this model route: {detail}. Remove the duplicate configuration and retry.',
  riskNote: 'Risk: this line sends requests as the official client and may violate GitHub\'s terms of service.',
  storageNote: 'The GitHub token and the session token stay in this machine\'s encrypted credential store and never appear in a web response.',
  composerLabel: 'Copilot allowance left',
}

export const dictionaries = { zh, 'zh-CN': zh, en, 'en-US': en }
export type CopilotLocaleKey = keyof typeof zh
