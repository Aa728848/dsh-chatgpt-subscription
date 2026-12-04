import type { SubagentSessionPolicyLocaleKey } from '../features/subagent-session-policy/locales.ts'

export const dictionary: Record<SubagentSessionPolicyLocaleKey, string> = {
  subagentLabel: 'Модель субагента',
  subagentSeatLabel: 'Субагент',
  subagentSearch: 'Поиск моделей субагента',
  defaultModel: 'Модель по умолчанию',
  inherit: 'Как у основной модели',
  allowedModels: 'Доступные модели',
  enabled: 'Разрешить явный выбор',
  allowParentFork: 'Разрешить наследование этой сессии',
  subagentErrorFailed: 'Не удалось сохранить модель субагента: {message}',
}
