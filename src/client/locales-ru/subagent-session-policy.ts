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
  globalHint: 'Изменения действуют только на эту сессию; новая сессия без завершённых ходов также обновит глобальные значения по умолчанию',
  subagentErrorFailed: 'Не удалось сохранить модель субагента: {message}',
}
