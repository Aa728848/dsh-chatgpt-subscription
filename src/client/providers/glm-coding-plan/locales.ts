import { pickLocale, BASE_LINE_EN, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
import { accountPoolEn, accountPoolZh } from '../../common/account-pool-labels.ts'
import type { GlmAdoptResultDto, GlmAllowanceKind, GlmQuotaWindowKey } from '../../../shared/glm-coding-plan-contracts.ts'

/** GLM（ZCode 账号）线路的客户端命名空间。 与其余每条线路一个命名空间：卡片渲染自己的字典，不复用 hub 挂在 `settings.section` 上的那张座位（那张座绑定的是
 * ChatGPT 的键集， 键名重合的会被渲染成 ChatGPT 的措辞，不重合的会把键名本身打印出来）。
 */
export const NS_GLM_CODING_PLAN = 'dsh-glm-coding-plan'

export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['loading', 'region', 'authorizing', 'loginIdle', 'loginHaveAccounts', 'loginComplete', 'loginCompletedAt', 'loginCompleteNoAccount', 'loginError', 'authorizeUrl', 'openAuthorizeUrl', 'pollEvery', 'loginExpiresAt', 'progress', 'cancelLogin', 'cancelLoginBusy', 'connection', 'testConnection', 'testingConnection', 'modelsSection', 'modelsUnavailable', 'refreshCatalog', 'refreshingCatalog', 'dismiss', 'selectAll', 'unselectAll', 'modelChecklistCount', 'contextWindowSection', 'contextWindowNoneEnabled', 'contextWindowReset', 'contextWindowResetAll', 'tokens', 'save', 'saving', 'saved', 'invalidCapacity', 'quotaSection', 'quotaRefresh', 'quotaRefreshing', 'quotaEmpty', 'quotaReadAt']),
  // 账号池卡片与其配额条是共享组件，文案统一由 account-pool-labels 提供。
  // 其中 quotaWindow / quotaExhausted / quotaResets（窗口名兜底 / 已用尽 / 重置）
  // 也来自共享标签：窗口名**不在本文件硬编码**，共享配额条按 windowDurationMins
  // 自行本地化（5 小时 / 1 周 / 1 月），本文件只提供兜底名。
  ...accountPoolZh,
  title: 'GLM（ZCode 账号）',
  pageDesc: 'ZCode 授权接入 GLM Coding Plan，管理账号池、额度与模型。',

  regionCn: '国区（bigmodel.cn）',
  regionIntl: '国际区（z.ai）',
  regionHint: '登录与凭据都按所选区域处理，两区账号不能混用。',


  // idle 是一个状态，不是「你没登录」：host 的 flow 是进程内变量，重启后回到 idle，而号池里
  // 的账号还在。这句与 Step Code 那张卡同名同文，两张卡因此说同一句话。
  loginPending: '等待浏览器完成登录与授权，然后本卡片会自动继续。',
  // 完成时刻是「成功」这件事唯一的时间证据：账号池那几行会被下一次开流刷新，
  // 而卡片要能说出这次成功是什么时候发生的。
  // host 保留终态直到下一次开流，所以这条成功横幅会一直在。账号若在之后被删掉，
  // 继续说「账号已加入号池」就是谎报——因此把这种情况单独说一句。
  loginRetryable: '这是可重试的失败，可以直接重新发起一次登录。',
  loginNotRetryable: '这次失败不会自己好：请检查区域是否选对、网络是否可达，然后重新发起登录。',
  restartLogin: '重新发起登录',

  manualPasteSection: '手工粘贴授权码',
  manualPasteHint: '浏览器回调失败时，可将回调地址或授权码粘贴到此处完成登录。',
  manualPastePlaceholder: '粘贴授权码（code=… 或整段回调地址）',
  manualPasteSubmit: '提交授权码',
  manualPasteSubmitting: '兑换中…',
  manualPasteEmpty: '请先粘贴授权码。',

  adopt: '导入本机 ZCode 登录态',
  adopting: '导入中…',
  adoptAdopted: '已导入本机 ZCode 的登录态（{region}），无需重新登录。',
  adoptNoAttempt: '本机没有可导入的 ZCode 登录态。',
  adoptNoCredentialsFile: '没有找到 ZCode 的凭据文件（默认 ~/.zcode/v2/credentials.json）。装过 ZCode 客户端并登录过一次才会有这个文件。',
  adoptSecretUnavailable: '找到了凭据文件，但本机设置了 ZCODE_CREDENTIAL_SECRET，本插件无法推导解密密钥，因此读不出里面的登录态。',
  adoptDecryptFailed: '凭据解密失败，文件可能已被改动或损坏。',
  adoptTokenExpired: 'ZCode 的登录态已经过期，回 ZCode 客户端重新登录后再导入。',
  adoptExchangeFailed: '兑换 Coding Plan Key 失败：这个账号可能没有 Coding Plan 套餐，或没有建 Key 的权限。',
  adoptNotAZcodeLogin: '凭据文件里没有本线路认识的 ZCode 登录态（该文件也可能属于别的工具）。',
  adoptFallback: '导入只是省一次登录的快捷路径，失败不影响使用——请改用浏览器登录或手工粘贴授权码。',
  adoptedBadge: '导入的登录态',

  testSuccess: '连通正常',
  testSuccessAccount: '连通正常（账号 {account}）',
  testSuccessModel: '连通正常（{model}）',
  testFailed: '连接测试失败',
  testFailedDetail: '连接测试失败：{detail}',
  testLatency: '往返 {ms} 毫秒',
  routeOwned: '本插件正在服务该模型路由。',
  routeConflict: '模型路由已被其他 Provider 占用：{detail}。请在 DSH 设置中移除重复的 Provider 配置后重新加载。',

  modelsHint: '勾选后模型会出现在对话页的模型选择器中；模型列表按账号所在区域过滤。',

  contextWindowHint: '默认取随包目录上限；可覆盖 DSH 用于压缩和溢出的容量。',

  quotaDesc: '数据来自 Coding Plan 的配额接口，页面可见时最多每 60 秒刷新一次。',
  quotaSignedOut: '未登录，先在上方完成登录授权。',
  quotaPlan: '套餐',
  quotaPlanLevel: '档位',
  quotaRenews: '续费时间',
  quotaSources: '数据源',
  quotaRefreshingNote: '正在后台刷新配额，下方是上一次读到的数字。',
  quotaErrorLabel: '配额读取失败',
  // 额度类型：如实区分「付费套餐」与「免费体验额度」。免费额度**不写成套餐名**——
  // 官方文档写明新用户有 5 天、每天 800 万 token 的免费体验额度，把它说成套餐是谎报。
  quotaAllowance: '额度类型',
  quotaAllowancePlan: '付费套餐',
  quotaAllowanceFreeTrial: '免费体验额度',
  quotaAllowanceUnknown: '未判定',
  quotaAllowanceHint: '登录探活认定的额度来源；免费体验为 5 天每天 800 万 token。',
} as const

export const en: Record<keyof typeof zh, string> = {
  ...pickLocale(BASE_LINE_EN, ['loading', 'region', 'authorizing', 'loginIdle', 'loginComplete', 'loginCompletedAt', 'loginCompleteNoAccount', 'loginError', 'authorizeUrl', 'openAuthorizeUrl', 'loginExpiresAt', 'progress', 'cancelLogin', 'cancelLoginBusy', 'connection', 'testConnection', 'testingConnection', 'testSuccess', 'testSuccessModel', 'routeOwned', 'routeConflict', 'modelsSection', 'modelsUnavailable', 'refreshCatalog', 'refreshingCatalog', 'dismiss', 'selectAll', 'unselectAll', 'modelChecklistCount', 'contextWindowSection', 'contextWindowNoneEnabled', 'contextWindowReset', 'contextWindowResetAll', 'tokens', 'save', 'saving', 'saved', 'invalidCapacity', 'quotaSection', 'quotaRefresh', 'quotaRefreshing', 'quotaPlan', 'quotaReadAt', 'quotaErrorLabel']),
  ...accountPoolEn,
  title: 'GLM (ZCode account)',
  pageDesc: 'Sign in with ZCode for GLM Coding Plan, with account pool, quota, and models.',

  regionCn: 'China (bigmodel.cn)',
  regionIntl: 'International (z.ai)',
  regionHint: 'Sign-in and credentials follow the selected region; the two regions never mix.',


  loginHaveAccounts: 'The pool already holds {count} account(s), ready to use. To add another, choose “Add Account” above.',
  loginPending: 'Finish sign-in and authorization in the browser; this card then continues on its own.',
  // The completion instant is the only time evidence of that success: the pool rows
  // get replaced by the next sign-in, so the card has to be able to say when it happened.
  // The host keeps the terminal state until the next sign-in, so this banner stays.
  // If the account is deleted afterwards, still saying "joined the pool" would be a lie.
  loginRetryable: 'This failure is retryable: start a fresh sign-in.',
  loginNotRetryable: 'This failure will not resolve itself: check that the region is right and the network is reachable, then start again.',
  pollEvery: 'Polling for the result every {seconds}s.',
  restartLogin: 'Start again',

  manualPasteSection: 'Paste the code by hand',
  manualPasteHint: 'When the browser callback is blocked or the page never yields a code, paste the authorization code from the ZCode callback below and the exchange finishes — this fallback is the only way a blocked sign-in can still finish, so it is always here: collapsed while no flow is running, expanded on its own once one starts (pending or failed).',
  manualPastePlaceholder: 'Paste the code (code=… or the whole callback URL)',
  manualPasteSubmit: 'Submit the code',
  manualPasteSubmitting: 'Exchanging…',
  manualPasteEmpty: 'Paste a code first.',

  adopt: 'Import the local ZCode sign-in',
  adopting: 'Importing…',
  adoptAdopted: 'Imported the local ZCode sign-in ({region}); no sign-in needed.',
  adoptNoAttempt: 'There is no local ZCode sign-in to import.',
  adoptNoCredentialsFile: 'No ZCode credentials file found (by default ~/.zcode/v2/credentials.json). It exists once the ZCode client has been installed and signed into.',
  adoptSecretUnavailable: 'The credentials file exists, but this machine sets ZCODE_CREDENTIAL_SECRET, so the decryption key cannot be derived and the sign-in inside it cannot be read.',
  adoptDecryptFailed: 'Decryption failed; the file may have been edited or damaged.',
  adoptTokenExpired: 'The ZCode sign-in has expired — sign in again in the ZCode client and import once more.',
  adoptExchangeFailed: 'Exchanging the Coding Plan key failed: this account may have no Coding Plan, or no permission to create a key.',
  adoptNotAZcodeLogin: 'The credentials file holds no ZCode sign-in this line recognizes (it may belong to another tool).',
  adoptFallback: 'Importing only saves you one sign-in; a failure never blocks the line — use the browser sign-in or the manual code paste instead.',
  adoptedBadge: 'Imported sign-in',

  testSuccessAccount: 'Connection OK (account {account})',
  testFailed: 'Connection test failed',
  testFailedDetail: 'Connection test failed: {detail}',
  testLatency: '{ms} ms round trip',

  modelsHint: 'Only checked models appear in the conversation model picker. The catalog and every capability sentence come from this line\'s bundled directory and are never inferred from a model name (GLM-5.3 and GLM-5.3-Flash differ in image input, GLM-5.2 and GLM-5.3 in thinking levels). The catalog is filtered by the account\'s region; the upstream rejects a model asked of the wrong region.',

  contextWindowHint: 'Uses the bundled catalog limit; override the capacity DSH uses for compaction and overflow.',

  quotaDesc: 'Read from the Coding Plan quota endpoint; refreshes at most once every 60 seconds while visible.',
  quotaSignedOut: 'Not signed in — finish the sign-in above first.',
  quotaEmpty: 'No quota data yet — use “Refresh usage” to retry.',
  quotaPlanLevel: 'Tier',
  quotaRenews: 'Renews',
  quotaSources: 'Sources',
  quotaRefreshingNote: 'Quota is refreshing in the background; the figures below are the last read.',
  // Honesty rule: a free trial is never rendered as a paid plan. Official docs describe
  // the trial as 8M tokens/day for 5 days from first use, granted automatically to new users.
  quotaAllowance: 'Allowance',
  quotaAllowancePlan: 'Paid plan',
  quotaAllowanceFreeTrial: 'Free trial allowance',
  quotaAllowanceUnknown: 'Undetermined',
  quotaAllowanceHint: 'The allowance source found at sign-in; the trial gives 8M tokens daily for 5 days.',
}

export const dictionaries = {
  zh,
  'zh-CN': zh,
  en,
  'en-US': en,
}

export type GlmCodingPlanLocaleKey = keyof typeof zh

/** 一个配额窗口的键到「窗口长度（分钟）」的映射。 */
export const QUOTA_WINDOW_MINUTES: Record<GlmQuotaWindowKey, number> = {
  'five-hour': 300,
  weekly: 10_080,
  monthly: 43_200,
}

/** Each `adopt` reason gets its own next step; collapsing four distinct failures into “导入失败” would point users at the wrong action.
 * Adopt failure never blocks the browser sign-in fallback.
 */
export type AdoptReason = NonNullable<GlmAdoptResultDto['reason']>

/** reason → 字典键。一个 reason 一种文案，因此这里是封闭映射而不是兜底串。 */
const ADOPT_REASON_KEYS: Record<AdoptReason, GlmCodingPlanLocaleKey> = {
  'no-credentials-file': 'adoptNoCredentialsFile',
  'secret-unavailable': 'adoptSecretUnavailable',
  'decrypt-failed': 'adoptDecryptFailed',
  'token-expired': 'adoptTokenExpired',
  'exchange-failed': 'adoptExchangeFailed',
  'not-a-zcode-login': 'adoptNotAZcodeLogin',
}

export function adoptReasonText(
  reason: AdoptReason,
  dictionary: Record<GlmCodingPlanLocaleKey, string>,
): string {
  return dictionary[ADOPT_REASON_KEYS[reason]]
}

/** 额度类型 → 字典键。三个取值各有各的话，刻意不做兜底串。 */
const ALLOWANCE_KINDS: Record<GlmAllowanceKind, GlmCodingPlanLocaleKey> = {
  plan: 'quotaAllowancePlan',
  'free-trial': 'quotaAllowanceFreeTrial',
  unknown: 'quotaAllowanceUnknown',
}

/** `undefined` (the host omitted the field) and `'unknown'` both render as “未判定”: an unread value must never be shown as a paid plan.
 */
export function allowanceKindText(
  allowance: GlmAllowanceKind | undefined,
  dictionary: Record<GlmCodingPlanLocaleKey, string>,
): string {
  return dictionary[ALLOWANCE_KINDS[allowance ?? 'unknown']]
}
