import type { CompactAfterTurnLocaleKey } from '../features/compact-after-turn/locales.ts'

export const dictionary: Record<CompactAfterTurnLocaleKey, string> = {
  label: 'Сжать после этого хода',
  infoLabel: 'О сжатии после этого хода',
  modelRequestLabel: 'Разрешить модели запрашивать сжатие',
  modelRequestInfoLabel: 'О запросах модели на сжатие',
  modelRequestGlobal: 'В этом диалоге действует общая настройка.',
  modelRequestAncestor: 'В этом диалоге действует настройка родительского диалога.',
  modelRequestSession: 'У этого диалога своя настройка, не зависящая от общей.',
  modelRequestHint: 'Если выключить, модель не сможет запрашивать сжатие и не будет получать напоминания на границах этапов.',
  modelRequestError: 'Не удалось сохранить настройку сжатия для этого диалога.',
  hint: 'Когда включено, контекст сжимается один раз сразу после окончания этого хода, затем переключатель выключается сам. Ход, остановленный вручную, не считается: переключатель остаётся включённым до конца следующего хода.',
  stateArmed: 'Ожидает',
  stateCompacting: 'Сжатие…',
  unavailable: 'В этой DSH нет доступного механизма сжатия.',
  lastCompacted: 'В прошлый раз: сжато.',
  lastNothing: 'В прошлый раз: сжимать было нечего.',
  lastFailed: 'Последнее сжатие не удалось: {detail}',
  errorBusy: 'Идёт сжатие; переключатель станет доступен после его завершения.',
  errorFailed: 'Не удалось изменить переключатель: {message}',
}
