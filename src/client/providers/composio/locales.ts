import { accountPoolEn, accountPoolZh } from '../../common/account-pool-labels.ts'
import { accountPoolRu } from '../../locales-ru/account-pool.ts'

export const NS_COMPOSIO = 'dsh-composio'

export const zh = {
  ...accountPoolZh,
  title: 'Composio Arena（实验）',
  pageDesc: 'Dashboard Arena 多模型，支持多账号池与 JSON 批量导入。',
  loading: '加载中…', testingConnection: '测试中…', testConnection: '测试连接', removingKey: '清理中…', removeKey: '停止使用',
  keyConfigured: 'Dashboard 会话已保存（仅主机）。',
  keyMissing: '号池为空；粘贴请求头、会话 JSON 或 JSON 数组添加账号。',
  storagePath: '凭据存储', keySection: 'Dashboard 请求头或会话', keyPlaceholder: '粘贴导出的请求头、wos-session，或 JSON 数组批量导入',
  savingKey: '保存中…', saveKey: '添加账号',
  noAccounts: '号池为空，粘贴下方的请求头、会话 JSON 或 JSON 数组添加账号。',
  deleteAccountConfirm: '删除这个账号及其保存的会话？',
  routeConflict: '线路冲突：{detail}', routeOwned: '由 Dashboard Arena 提供模型。',
  connectionOk: '连接正常', latency: '耗时 {ms} ms', connectionFailed: '连接失败',
  thinkingSection: '推理', defaultEffort: '推理档位',
  effortHint: '默认档位仅应用于支持它的模型。', effortDefault: '默认',
  effortNone: '关闭', effortMinimal: '极低', effortLow: '低', effortMedium: '中', effortHigh: '高', effortXhigh: '很高', effortMax: '最高',
  modelsSection: '模型', modelsHint: 'Dashboard Arena 模型。', selectAll: '全选', clearAll: '全不选',
  selectionHint: '关闭后不显示此模型。', contextSection: '上下文与输出预算',
  contextHint: '使用各模型的真实上下文与默认输出预算；上下文可覆盖，最小 4,416。', tokens: 'tokens',
  save: '保存', saving: '保存中…', reset: '重置', resetAll: '全部重置', contextEmpty: '请先启用模型。',
  limitsSection: '限制', limitsText: '支持图片输入（DeepSeek V4 Pro 仅接受文本）；仅输出文本，不支持原生 DSH 工具调用。',
} as const
export type ComposioLocaleKey = keyof typeof zh

export const en: Record<ComposioLocaleKey, string> = {
  ...accountPoolEn,
  title: 'Composio Arena (experimental)',
  pageDesc: 'Multiple Dashboard Arena models with an account pool and JSON batch import.',
  loading: 'Loading…', testingConnection: 'Testing…', testConnection: 'Test connection', removingKey: 'Clearing…', removeKey: 'Stop using',
  keyConfigured: 'Dashboard session saved (host only).',
  keyMissing: 'The account pool is empty; paste request headers, session JSON, or a JSON array to add accounts.',
  storagePath: 'Credential store', keySection: 'Dashboard request headers or session', keyPlaceholder: 'Paste exported request headers, wos-session, or a JSON array to import',
  savingKey: 'Saving…', saveKey: 'Add account',
  noAccounts: 'The pool is empty. Paste request headers, session JSON, or a JSON array below to add accounts.',
  deleteAccountConfirm: 'Delete this account and its saved session?',
  routeConflict: 'Route conflict: {detail}', routeOwned: 'Models are provided by Dashboard Arena.',
  connectionOk: 'Connected', latency: '{ms} ms', connectionFailed: 'Connection failed',
  thinkingSection: 'Reasoning', defaultEffort: 'Reasoning effort',
  effortHint: 'The default applies only to models that support it.', effortDefault: 'Default',
  effortNone: 'Off', effortMinimal: 'Minimal', effortLow: 'Low', effortMedium: 'Medium', effortHigh: 'High', effortXhigh: 'Extra high', effortMax: 'Max',
  modelsSection: 'Models', modelsHint: 'Dashboard Arena models.', selectAll: 'Select all', clearAll: 'Clear all',
  selectionHint: 'Hide this model when off.', contextSection: 'Context and output budget',
  contextHint: 'Real per-model limits with a safe default output budget; context override minimum 4,416.', tokens: 'tokens',
  save: 'Save', saving: 'Saving…', reset: 'Reset', resetAll: 'Reset all', contextEmpty: 'Enable the model first.',
  limitsSection: 'Limits', limitsText: 'Image input is supported (DeepSeek V4 Pro accepts text only); output is text only, with no native DSH tool calls.',
}

export const ru: Record<ComposioLocaleKey, string> = {
  ...accountPoolRu,
  title: 'Composio Arena (эксперимент)',
  pageDesc: 'Несколько моделей Dashboard Arena с пулом аккаунтов и пакетным импортом JSON.',
  loading: 'Загрузка…', testingConnection: 'Проверка…', testConnection: 'Проверить', removingKey: 'Очистка…', removeKey: 'Отключить',
  keyConfigured: 'Сессия Dashboard сохранена (только хост).',
  keyMissing: 'Пул аккаунтов пуст; вставьте заголовки запроса, JSON сессии или JSON-массив.',
  storagePath: 'Хранилище ключа', keySection: 'Заголовки запроса или сессия Dashboard', keyPlaceholder: 'Вставьте экспортированные заголовки запроса, wos-session или JSON-массив для пакетного импорта',
  savingKey: 'Сохранение…', saveKey: 'Добавить аккаунт',
  noAccounts: 'Пул пуст. Вставьте заголовки запроса, JSON сессии или JSON-массив ниже.',
  deleteAccountConfirm: 'Удалить этот аккаунт и сохранённую сессию?',
  routeConflict: 'Конфликт маршрута: {detail}', routeOwned: 'Модели предоставляет Dashboard Arena.',
  connectionOk: 'Подключено', latency: '{ms} мс', connectionFailed: 'Ошибка подключения',
  thinkingSection: 'Рассуждение', defaultEffort: 'Уровень рассуждения',
  effortHint: 'Значение по умолчанию применяется только к поддерживающим моделям.', effortDefault: 'По умолчанию',
  effortNone: 'Выкл.', effortMinimal: 'Минимальный', effortLow: 'Низкий', effortMedium: 'Средний', effortHigh: 'Высокий', effortXhigh: 'Очень высокий', effortMax: 'Максимальный',
  modelsSection: 'Модели', modelsHint: 'Модели Dashboard Arena.', selectAll: 'Выбрать все', clearAll: 'Снять все',
  selectionHint: 'Скрыть модель, если выключено.', contextSection: 'Контекст и бюджет вывода',
  contextHint: 'Реальные лимиты каждой модели и безопасный бюджет вывода; минимум контекста 4 416.', tokens: 'токенов',
  save: 'Сохранить', saving: 'Сохранение…', reset: 'Сбросить', resetAll: 'Сбросить все', contextEmpty: 'Сначала включите модель.',
  limitsSection: 'Ограничения', limitsText: 'Поддерживается ввод изображений (DeepSeek V4 Pro принимает только текст); вывод только текстовый, без нативных вызовов инструментов DSH.',
}

// Runtime dictionaries intentionally omit ru; the separate Russian pack registers that dictionary once.
export const dictionaries = { zh, en }
