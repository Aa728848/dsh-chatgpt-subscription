export const NS_SUBAGENT_SESSION_POLICY = 'dsh-subagent-session-policy'

export const zh = {
  subagentLabel: '子代理模型',
  subagentSeatLabel: '子代理',
  subagentSearch: '搜索子代理模型',
  defaultModel: '默认模型',
  inherit: '跟随主模型',
  allowedModels: '可选模型列表',
  enabled: '允许显式选择',
  allowParentFork: '允许继承当前会话',
  globalHint: '仅影响当前会话；未完成任何回合的新会话会同步更新全局默认值',
  subagentErrorFailed: '保存子代理模型失败：{message}',
}

export type SubagentSessionPolicyLocaleKey = keyof typeof zh

export const en: Record<SubagentSessionPolicyLocaleKey, string> = {
  subagentLabel: 'Subagent model',
  subagentSeatLabel: 'Subagent',
  subagentSearch: 'Search subagent models',
  defaultModel: 'Default model',
  inherit: 'Inherit main model',
  allowedModels: 'Allowed models',
  enabled: 'Allow explicit selection',
  allowParentFork: 'Allow inheriting this session',
  globalHint: 'Only this session is affected. A session with no completed turns also updates the global defaults',
  subagentErrorFailed: 'Could not save the subagent model: {message}',
}

export const dictionaries = { zh, en }
