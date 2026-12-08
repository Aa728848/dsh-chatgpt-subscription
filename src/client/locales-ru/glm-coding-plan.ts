/** Russian dictionary for GLM Coding Plan. */
import { pickLocale, BASE_LINE_RU } from './base-line.ts'
import type { GlmCodingPlanLocaleKey } from '../providers/glm-coding-plan/locales.ts'
import { accountPoolRu } from './account-pool.ts'

export const dictionary: Record<GlmCodingPlanLocaleKey, string> = {
  ...pickLocale(BASE_LINE_RU, ['loading', 'region', 'authorizing', 'loginComplete', 'authorizeUrl', 'openAuthorizeUrl', 'progress', 'cancelLogin', 'cancelLoginBusy', 'adopting', 'connection', 'testConnection', 'testingConnection', 'modelsSection', 'modelsUnavailable', 'refreshingCatalog', 'dismiss', 'selectAll', 'unselectAll', 'contextWindowReset', 'contextWindowResetAll', 'save', 'saving', 'saved', 'invalidCapacity', 'quotaSection', 'quotaRefresh', 'quotaRefreshing', 'quotaEmpty', 'quotaReadAt', 'quotaErrorLabel']),
  ...accountPoolRu,
  title: 'GLM (аккаунт ZCode)',
  pageDesc: 'Вход через ZCode в GLM Coding Plan: пул аккаунтов, квота и модели.',

  regionCn: 'Китай (bigmodel.cn)',
  regionIntl: 'Международный (z.ai)',
  regionHint: 'Вход и учётные данные привязаны к выбранному региону; регионы не смешиваются.',


  loginIdle: 'Вход ещё не начат.',
  loginHaveAccounts: 'В пуле уже {count} аккаунтов, они готовы к работе. Чтобы добавить ещё, нажмите «Добавить аккаунт» выше.',
  loginPending: 'Завершите вход и авторизацию в браузере — карточка продолжит сама.',
  loginCompletedAt: 'Вход завершён в {time}',
  loginCompleteNoAccount: 'Этот вход завершился, но аккаунта в пуле больше нет (возможно, он удалён).',
  loginError: 'Вход не выполнен.',
  loginRetryable: 'Сбой можно повторить: запустите вход заново.',
  loginNotRetryable: 'Сам этот сбой не пройдёт: проверьте, верно ли выбран регион и доступна ли сеть, затем запустите вход заново.',
  pollEvery: 'Результат опрашивается каждые {seconds} с.',
  loginExpiresAt: 'Эта авторизация действует до {time}, после чего её нужно начать заново.',
  restartLogin: 'Начать вход заново',

  manualPasteSection: 'Вставить код вручную',
  manualPasteHint: 'Если браузерный колбэк перехвачен или страница не отдаёт код, вставьте ниже код авторизации из колбэка ZCode, и обмен завершится. Этот путь — единственный способ довести вход до конца при недоступном колбэке, поэтому он есть всегда: свёрнут, пока вход не идёт, и сам раскрывается, как только тот начался (в процессе или с ошибкой).',
  manualPastePlaceholder: 'Вставьте код (code=… или весь адрес колбэка)',
  manualPasteSubmit: 'Отправить код',
  manualPasteSubmitting: 'Обмен…',
  manualPasteEmpty: 'Сначала вставьте код.',

  adopt: 'Импортировать локальный вход ZCode',
  adoptAdopted: 'Локальный вход ZCode импортирован ({region}), повторный вход не нужен.',
  adoptNoAttempt: 'На этой машине нет входа ZCode, который можно импортировать.',
  adoptNoCredentialsFile: 'Файл учётных данных ZCode не найден (по умолчанию ~/.zcode/v2/credentials.json). Он появляется после установки клиента ZCode и одного входа в нём.',
  adoptSecretUnavailable: 'Файл учётных данных есть, но на машине задан ZCODE_CREDENTIAL_SECRET, поэтому ключ расшифровки не вывести и вход из файла не прочитать.',
  adoptDecryptFailed: 'Расшифровка не удалась: файл могли изменить или повредить.',
  adoptTokenExpired: 'Вход ZCode истёк — войдите заново в клиенте ZCode и импортируйте ещё раз.',
  adoptExchangeFailed: 'Не удалось обменять ключ Coding Plan: возможно, у аккаунта нет тарифа Coding Plan или нет права создавать ключ.',
  adoptNotAZcodeLogin: 'В файле учётных данных нет входа ZCode, который знает эта линия (файл может принадлежать другому инструменту).',
  adoptFallback: 'Импорт лишь избавляет от одного входа; сбой ничего не блокирует — воспользуйтесь входом в браузере или ручной вставкой кода.',
  adoptedBadge: 'Импортированный вход',

  testSuccess: 'Подключение работает',
  testSuccessAccount: 'Подключение работает (аккаунт {account})',
  testSuccessModel: 'Подключение работает ({model})',
  testFailed: 'Проверка подключения не прошла',
  testFailedDetail: 'Проверка подключения не прошла: {detail}',
  testLatency: 'Отклик {ms} мс',
  routeOwned: 'Маршрут моделей обслуживает этот плагин.',
  routeConflict: 'Маршрут моделей уже занят другим провайдером: {detail}. Удалите дублирующую конфигурацию провайдера в настройках DSH и перезагрузите.',

  modelsHint: 'В выборе моделей диалога видны только отмеченные модели. Каталог и все сведения о возможностях берутся из встроенного каталога этой линии и никогда не выводятся из имени модели (GLM-5.3 и GLM-5.3-Flash различаются приёмом изображений, GLM-5.2 и GLM-5.3 — уровнями рассуждений). Каталог фильтруется по региону аккаунта; модель, запрошенная не из того региона, отклоняется на стороне провайдера.',
  refreshCatalog: 'Обновить каталог моделей',
  modelChecklistCount: '{count}/{total}',

  contextWindowSection: 'Контекстное окно моделей',
  contextWindowHint: 'Берётся предел из встроенного каталога; можно задать ёмкость для сжатия и переполнения DSH.',
  contextWindowNoneEnabled: 'Ни одна модель не отмечена. Отметьте её выше — и здесь появятся настройки её контекстного окна.',
  tokens: 'токены',

  quotaDesc: 'Данные из эндпоинта квоты Coding Plan; обновляются не чаще раза в 60 секунд, пока страница открыта.',
  quotaSignedOut: 'Вход не выполнен — сначала завершите его выше.',
  quotaPlan: 'Тариф',
  quotaPlanLevel: 'Уровень',
  quotaRenews: 'Продление',
  quotaSources: 'Источники',
  quotaRefreshingNote: 'Квота обновляется в фоне; ниже — цифры последнего чтения.',
  quotaAllowance: 'Тип лимита',
  quotaAllowancePlan: 'Платный тариф',
  quotaAllowanceFreeTrial: 'Бесплатный пробный лимит',
  quotaAllowanceUnknown: 'Не определён',
  quotaAllowanceHint: 'Источник лимита, найденный при входе; пробный — 8 млн токенов в день 5 дней.',
}
