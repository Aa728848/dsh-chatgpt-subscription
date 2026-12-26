import { pickLocale, BASE_LINE_EN, BASE_LINE_ZH } from '../../common/base-line-locales.ts'
import { accountPoolEn, accountPoolZh } from '../../common/account-pool-labels.ts'
import type {
  QoderAdoptResultDto,
  QoderQuotaBucketKind,
  QoderRegion,
} from '../../../shared/qoder-contracts.ts'

/** Qoder（订阅）线路的客户端命名空间。 与其余每条线路一个命名空间：卡片渲染自己的字典，不复用 hub 挂在 'settings.section' 上的那张座位（那张座绑定的是
 * ChatGPT 的键集）。
 */
export const NS_QODER = 'dsh-qoder'

export const zh = {
  ...pickLocale(BASE_LINE_ZH, ['loading', 'moreNotes', 'region', 'authorizing', 'loginIdle', 'loginHaveAccounts', 'loginComplete', 'loginCompletedAt', 'loginCompleteNoAccount', 'loginError', 'authorizeUrl', 'openAuthorizeUrl', 'pollEvery', 'loginExpiresAt', 'progress', 'cancelLogin', 'dismiss', 'connection', 'testConnection', 'modelsSection', 'selectAll', 'unselectAll', 'defaultEffort', 'contextWindowReset', 'contextWindowResetAll', 'tokens', 'save', 'quotaReadAt', 'cacheHitRatio']),
  // 模型行的一句话能力（与 OpenDesign 卡同一习惯：数据，不是散文）。
  modelRowEfforts: '档位 {list}',
  modelRowNoEfforts: '无档位',
  modelRowOutput: '输出 {cap}',
  modelRowOutputDefault: '默认输出 {cap}',
  modelRowFree: '免费',
  promotionLive: '错峰折扣已生效！',
  promotionUpcoming: '错峰折扣 {countdown} 后开启！',
  promotionWindow: '错峰时段 22:00–08:00（UTC+8）',
  promotionWindowShort: '22:00–08:00（UTC+8）',
  // 账号池卡片与其配额条是共享组件，文案统一由 account-pool-labels 提供，本文件不重复硬编码。
  ...accountPoolZh,
  title: 'Qoder（订阅）',
  pageDesc: '用 Qoder 订阅接入，管理账号池、额度、缓存与模型。',
  /** 折叠区的标题：标题下只留一句，其余原句收在这里（折叠不是删除）。 */

  regionGlobal: '全球区（qoder.com）',
  regionCn: '中国站（qoder.com.cn）',
  regionHint: '区域由凭据唯一决定，本页只决定「下一次登录」落在哪一区；两区端点互不通用。',
  regionHintExtra: '全球区支持浏览器设备流登录与 PAT；中国站没有设备流，只支持 PAT 粘贴或导入本机 qodercli 登录态。粘贴 PAT 时不用纠结区域：一个区拒了，插件会自动改试另一个区，落盘的是真正认这把 PAT 的那一区。',


  /** idle 不是「你没登录」：host 的流程状态是进程内变量，重启后回到 idle 而号池里的账号还在。 */
  loginPending: '请在浏览器里人工确认授权，然后本卡片会自动继续。设备流登录不开本地回调端口，流程跑在 host 上。',
  loginRetryable: '这是可重试的失败（传输错误或超时），可以直接重新发起一次登录。',
  loginNotRetryable: '这次失败不会自己好（协议不合法或被拒绝），请检查网络与所选区域后重新发起。',
  cancelLoginBusy: '正在取消…',

  adopt: '导入本机 qodercli 登录态',
  adopting: '导入中…',
  adoptAdopted: '已导入本机 qodercli 的登录态（区域：{region}）。',
  adoptNoAttempt: '没有执行导入。',
  adoptFallback: '可以改用浏览器登录（全球区）或粘贴 PAT。',
  adoptNoCredentialsFile: '本机没有找到 qodercli 的登录态文件。',
  adoptInvalidCredentials: 'qodercli 的登录态文件读不出来（空、损坏或解密失败）。',
  adoptUnsupportedShape: '这份登录态的字段组合不认识（上游可能改版）。',
  adoptNotAQoderLogin: '这个文件里没有可用的 Qoder 登录态（没有 access_token）。',
  adoptRegionUnresolved: '登录态解密成功，但两个区域的 userinfo 都不认这把 token（可能已过期）。',

  manualPasteSection: '手动粘贴 PAT',
  manualPasteHint: '在 Qoder 的 Integrations 页面生成 Personal Access Token（pt-...）并粘贴到此处，凭据仅保存在本机加密存储中。',
  manualPastePlaceholder: 'pt-...',
  manualPasteSubmit: '粘贴并登录',
  manualPasteSubmitting: '兑换中…',
  manualPasteEmpty: '请先粘贴一个 PAT。',

  routeOwned: '本插件正在服务该 Provider 路由。',
  routeConflict: '该 Provider 路由被别的适配器占用：{detail}',
  testingConnection: '测试中…',
  testSuccess: '连接成功',
  testLatency: '耗时 {ms} ms',
  testFailedDetail: '连接失败：{detail}',

  modelsHint: '登录后自动同步可用模型；未登录时展示内置目录。',
  modelsHintExtra: '模型窗口、视觉支持与思考档位均以上游目录为准。',
  sotaModelsRequireCredits: 'SOTA 模型仅在有 SOTA 积分时启用',
  sotaModelsRequireCreditsHint: '开启后，Sonus 与 Cantus 只会使用仍有未过期 SOTA 专属积分的账号；没有符合条件的账号时不显示这两个模型，请求也会明确失败。',
  modelsUnavailable: '暂无模型目录。登录后点右上角「刷新目录」。',
  refreshCatalog: '刷新目录',
  refreshingCatalog: '刷新中…',
  modelChecklistCount: '已选 {count} / {total}',
  enabledModelIdsSemantics: '勾选全清 = 全部模型都不可用（不是「不过滤」）；要恢复全部请点「全选」。',

  defaultEffortHint: '会话未指定档位时使用；自动匹配各模型实际支持的档位。',
  defaultEffortHintExtra: '不支持的档位会自动回退到模型允许的最近档位。',
  defaultEffortModel: '跟随各模型默认',
  effortMinimal: 'minimal',
  effortLow: 'low',
  effortMedium: 'medium',
  effortHigh: 'high',
  effortXHigh: 'xhigh',
  effortMax: 'max',

  contextWindowSection: '上下文窗口',
  contextWindowHint: '默认值来自目录（context_config 的最大档）；这里给单个模型设置覆盖值。',
  contextWindowHintExtra: '覆盖值只影响本地规划（何时压缩会话），不改变上游模型的真实窗口。',
  contextWindowNoneEnabled: '没有已勾选的模型。',
  maxTokensSection: '单次输出上限',
  maxTokensHint: '默认值来自 QCS 配置或目录声明；32k 仅是 QCS 未下发时的兜底预算，并非模型硬上限。可按模型覆盖（支持 100k、128k 等写法，上限 1,048,576），实际请求会按上下文窗口钳位。',
  maxTokensInvalid: '输出上限无效（需为 1–1,048,576 的整数容量）：{value}',
  maxTokensResetAllConfirm: '确定把已覆盖的模型单次输出上限全部恢复为默认值吗？',
  saving: '保存中…',
  invalidCapacity: '无效的容量：{value}',

  quotaSection: '额度',
  quotaDesc: '额度来自 Qoder 账号接口；含个人额度、加购 Credits、组织资源包与 SOTA 专属积分。',
  quotaBucketPersonal: '个人额度',
  /** 输入框胶囊上的排队提示（后面跟上游给的位置，如「排队中 3」）。 */
  queuePosition: '排队中',
  checkinTitle: '每日签到',
  checkinHint: '开启后才会查询并领取上游签到奖励；手动查看仍使用当前账号。',
  checkinToggle: '启用签到',
  checkinAutoToggle: '全号池自动领取',
  checkinAutoHint: '开启后会在后台定期为号池里的所有账号领取可用的 Credits 奖励；结果不明的活动不会自动重试。',
  campaignsEmpty: '当前没有可领取的签到活动',
  claim: '领取',
  claiming: '领取中…',
  claimSucceeded: '已提交领取',
  checkinFailed: '签到请求失败，请稍后再试',
  campaignClaimed: '已领取',
  campaignNotClaimable: '现在不能领取',
  campaignReward: '{count} Credits',
  quotaBucketAddOn: '加购 Credits',
  quotaBucketOrg: '组织资源包',
  quotaBucketSota: 'SOTA 专属积分',
  quotaBucketExpiresAt: '到期 {time}',
  quotaBucketNoExpiry: '未提供到期时间',
  quotaRemaining: '剩余',
  quotaUsed: '已用',
  quotaTotal: '总额',
  quotaExpiresAt: '周期截止',
  quotaRegion: '区域',
  quotaRefresh: '刷新额度',
  quotaRefreshing: '刷新中…',
  quotaRefreshingNote: '正在后台刷新额度…',
  quotaEmpty: '还没有读到额度。',
  quotaSignedOut: '登录后这里显示账号的额度。',
  quotaErrorLabel: '额度读取失败',
  quotaNoUnit: '',
  /** 上游明说额度用尽：它是账号层面的事实，三只桶全是 0 时只有它能说清为什么被拒。 */
  quotaExceeded: '额度已用尽',
  quotaExceededHint: '该账号额度已用尽；等周期重置或升级套餐后再试。',
  quotaUpgradeLink: '打开升级页面',

  cacheSection: '缓存用量',
  cacheStatScope: '本进程启动以来的本地 token 统计，仅供参考。',
  cacheDesc: '服务端自动执行前缀缓存；本页按 token 数量展示缓存命中情况。',
  cacheEmpty: '还没有样本。发一条消息后这里会出现统计。',
  cacheHitRatioUnavailable: '—',
  cacheReadTokens: '缓存读入',
  cacheMissedTokens: '未命中输入',
  cacheWriteTokens: '缓存写入',
  cacheRequests: '样本请求数',
  cacheRecentTitle: '最近请求',
  cacheRecentAccount: '账号',
  cacheRecentPrefix: '前缀',

  composerLabel: '剩余额度',
  quotaWindow: '额度窗口',
}

export type QoderLocaleKey = keyof typeof zh

export const en: Record<QoderLocaleKey, string> = {
  ...pickLocale(BASE_LINE_EN, ['loading', 'region', 'authorizing', 'loginError', 'authorizeUrl', 'progress', 'cancelLogin', 'cancelLoginBusy', 'dismiss', 'connection', 'testConnection', 'modelsSection', 'refreshCatalog', 'tokens', 'save', 'invalidCapacity', 'quotaReadAt', 'quotaErrorLabel']),
  modelRowEfforts: 'efforts {list}',
  modelRowNoEfforts: 'no efforts',
  modelRowOutput: 'out {cap}',
  modelRowOutputDefault: 'default out {cap}',
  modelRowFree: 'Free',
  promotionLive: 'Off-peak discount is live now!',
  promotionUpcoming: 'Off-peak discount starts in {countdown}!',
  promotionWindow: 'Off-peak hours: 22:00–08:00 (UTC+8)',
  promotionWindowShort: '22:00–08:00 (UTC+8)',
  ...accountPoolEn,
  title: 'Qoder (Subscription)',
  pageDesc: 'Connect a Qoder subscription and manage accounts, quota, cache, and models.',
  moreNotes: 'More notes',

  regionGlobal: 'Global (qoder.com)',
  regionCn: 'China (qoder.com.cn)',
  regionHint: 'Region is a property of the credential; this picker only decides where the NEXT sign-in lands.',
  regionHintExtra: 'Global supports browser device sign-in and PAT; the China site has no device flow — paste a PAT or import the local qodercli session. When pasting a PAT you need not get the region right: if one region rejects it, the plugin retries the other and stores whichever region actually accepts it.',


  loginIdle: 'No sign-in has been started yet.',
  loginHaveAccounts: 'The pool already holds {count} account(s). Add another with the button above.',
  loginPending: 'Confirm the authorization in your browser; this card continues automatically. The device flow opens no local callback port; the flow runs on the host.',
  loginComplete: 'Sign-in complete; the account joined the pool.',
  loginCompletedAt: 'Completed at {time}',
  loginCompleteNoAccount: 'The sign-in completed, but the account is no longer in the pool (it may have been deleted).',
  loginRetryable: 'This failure is retryable (transport error or timeout); you can simply start the sign-in again.',
  loginNotRetryable: 'This failure will not fix itself (protocol violation or rejection); check the network and the chosen region, then try again.',
  openAuthorizeUrl: 'Open authorization page',
  pollEvery: 'Polling the sign-in result every {seconds} s.',
  loginExpiresAt: 'This authorization stays valid until {time}; start over after it expires.',

  adopt: 'Import local qodercli session',
  adopting: 'Importing…',
  adoptAdopted: 'Imported the local qodercli session (region: {region}).',
  adoptNoAttempt: 'No import was attempted.',
  adoptFallback: 'You can sign in with the browser (Global) or paste a PAT instead.',
  adoptNoCredentialsFile: 'No qodercli credential file found on this machine.',
  adoptInvalidCredentials: 'The qodercli credential file could not be read (empty, corrupted, or decrypt failed).',
  adoptUnsupportedShape: 'The session decrypted but its field set is not recognized (the upstream may have changed).',
  adoptNotAQoderLogin: 'This file holds no usable Qoder session (no access_token).',
  adoptRegionUnresolved: 'The session decrypted, but neither region\'s userinfo accepts the token (it may be expired).',

  manualPasteSection: 'Paste a PAT',
  manualPasteHint: 'Create a Personal Access Token (pt-...) on your Qoder account\'s Integrations page and paste it here. It is exchanged for a short-lived job token; the PAT itself stays in the host\'s encrypted store and is re-exchanged on expiry.',
  manualPastePlaceholder: 'pt-...',
  manualPasteSubmit: 'Paste & sign in',
  manualPasteSubmitting: 'Exchanging…',
  manualPasteEmpty: 'Paste a PAT first.',

  routeOwned: 'This plugin is serving the provider route.',
  routeConflict: 'The provider route is claimed by another adapter: {detail}',
  testingConnection: 'Testing…',
  testSuccess: 'Connected',
  testLatency: '{ms} ms',
  testFailedDetail: 'Connection failed: {detail}',

  modelsHint: 'The catalog is discovered live after sign-in; before that the bundled capability fallback table is shown.',
  modelsHintExtra: 'Capabilities (context window / image input / thinking efforts) come from catalog fields only, never from the model name; the catalog\'s max_input_tokens is a stale floor value upstream and is NOT trusted — the window is the largest context_config option.',
  sotaModelsRequireCredits: 'Enable SOTA models only with SOTA credits',
  sotaModelsRequireCreditsHint: 'When enabled, Sonus and Cantus only use accounts with unexpired SOTA exclusive credits. With no qualifying account, both models are hidden and requests fail explicitly.',
  modelsUnavailable: 'No model catalog yet. Sign in, then use "Refresh catalog" above.',
  refreshingCatalog: 'Refreshing…',
  selectAll: 'All',
  unselectAll: 'None',
  modelChecklistCount: '{count} / {total} selected',
  enabledModelIdsSemantics: 'Clearing every checkbox makes every model unavailable (it is not "no filter"); to bring them all back, use "All".',

  defaultEffort: 'Default thinking effort',
  defaultEffortHint: 'Used when the session does not name one; a model\'s own default wins when it has one.',
  defaultEffortHintExtra: 'Upstream efforts are declared per model (the catalog\'s thinking_config keys); the level chosen here is first snapped onto the ladder the model actually accepts, so a value the model rejects is never sent.',
  defaultEffortModel: 'Model default',
  effortMinimal: 'minimal',
  effortLow: 'low',
  effortMedium: 'medium',
  effortHigh: 'high',
  effortXHigh: 'xhigh',
  effortMax: 'max',

  contextWindowSection: 'Context window',
  contextWindowHint: 'Defaults come from the catalog (the largest context_config option); set a per-model override here.',
  contextWindowHintExtra: 'An override only changes local planning (when to compact the conversation); it does not change the model\'s real window upstream.',
  contextWindowReset: 'Reset',
  contextWindowResetAll: 'Reset all',
  contextWindowNoneEnabled: 'No models are enabled.',
  maxTokensSection: 'Max output tokens',
  maxTokensHint: 'Defaults come from QCS or the catalog; 32k is only the fallback budget when QCS provides no value, not a hard model limit. Override per model here (supports forms like 100k or 128k, up to 1,048,576); requests are still clamped to the effective context window.',
  maxTokensInvalid: 'Invalid output limit (expected a capacity between 1 and 1,048,576): {value}',
  maxTokensResetAllConfirm: 'Restore every overridden model output limit to its default?',
  saving: 'Saving…',

  quotaSection: 'Quota',
  quotaDesc: 'Quota comes from the Qoder account endpoint: personal allowance, credits, org packs, and SOTA exclusive credits.',
  quotaBucketPersonal: 'Personal quota',
  queuePosition: 'Queued',
  checkinTitle: 'Daily check-in',
  checkinHint: 'While enabled, upstream rewards are looked up and claimed; manual browsing still uses the current account.',
  checkinToggle: 'Enable check-in',
  checkinAutoToggle: 'Claim for the whole pool',
  checkinAutoHint: 'While enabled, available Credits rewards are claimed periodically for every account in the pool; an uncertain claim is not retried automatically.',
  campaignsEmpty: 'No check-in campaign available right now',
  claim: 'Claim',
  claiming: 'Claiming…',
  claimSucceeded: 'Claim submitted',
  checkinFailed: 'Check-in request failed, try again later',
  campaignClaimed: 'Claimed',
  campaignNotClaimable: 'Not claimable right now',
  campaignReward: '{count} Credits',
  quotaBucketAddOn: 'Add-on Credits',
  quotaBucketOrg: 'Org package',
  quotaBucketSota: 'SOTA exclusive credits',
  quotaBucketExpiresAt: 'Expires {time}',
  quotaBucketNoExpiry: 'No expiry provided',
  quotaRemaining: 'remaining',
  quotaUsed: 'used',
  quotaTotal: 'total',
  quotaExpiresAt: 'Period ends',
  quotaRegion: 'Region',
  quotaRefresh: 'Refresh quota',
  quotaRefreshing: 'Refreshing…',
  quotaRefreshingNote: 'Refreshing quota in the background…',
  quotaEmpty: 'No quota has been read yet.',
  quotaSignedOut: 'Sign in to see the account\'s quota here.',
  quotaNoUnit: '',
  quotaExceeded: 'Quota exhausted',
  quotaExceededHint: 'This account is out of quota; wait for the reset or upgrade the plan.',
  quotaUpgradeLink: 'Open the upgrade page',

  cacheSection: 'Cache usage',
  cacheStatScope: 'Local statistics (tokens, accumulated since this process started): it answers "how much the cache helped", not the upstream bill.',
  cacheDesc: 'Qoder caches prefixes automatically server-side; hits are read from usage.prompt_tokens_details.cached_tokens (falling back to a top-level cached_tokens). There is no public per-token price for the subscription, so this page shows token counts only, never money.',
  cacheEmpty: 'No samples yet. Send a message and the statistics appear here.',
  cacheHitRatio: 'Cache hit ratio',
  cacheHitRatioUnavailable: '—',
  cacheReadTokens: 'Cache read',
  cacheMissedTokens: 'Uncached input',
  cacheWriteTokens: 'Cache write',
  cacheRequests: 'Sampled requests',
  cacheRecentTitle: 'Recent requests',
  cacheRecentAccount: 'Account',
  cacheRecentPrefix: 'Prefix',

  composerLabel: 'quota left',
  quotaWindow: 'Limit window',
}

export const dictionaries = { zh, en }

/** adopt 的失败原因（冻结契约的联合）。 */
export type AdoptReason = NonNullable<QoderAdoptResultDto['reason']>

/** reason → 字典键。一个 reason 一种文案，因此这里是封闭映射而不是兜底串。 */
const ADOPT_REASON_KEYS: Record<AdoptReason, QoderLocaleKey> = {
  'no-credentials-file': 'adoptNoCredentialsFile',
  'invalid-credentials': 'adoptInvalidCredentials',
  'unsupported-shape': 'adoptUnsupportedShape',
  'not-a-qoder-login': 'adoptNotAQoderLogin',
  'region-unresolved': 'adoptRegionUnresolved',
}

export function adoptReasonText(
  reason: AdoptReason,
  dictionary: Record<QoderLocaleKey, string>,
): string {
  return dictionary[ADOPT_REASON_KEYS[reason]]
}

/** 区域 → 字典键。 */
const REGION_KEYS: Record<QoderRegion, QoderLocaleKey> = {
  global: 'regionGlobal',
  cn: 'regionCn',
}

export function regionText(
  region: QoderRegion,
  dictionary: Record<QoderLocaleKey, string>,
): string {
  return dictionary[REGION_KEYS[region]]
}

/** 额度桶 → 字典键。契约是封闭联合，认不出的桶不下发，所以没有兜底串。 */
const QUOTA_BUCKET_KEYS: Record<QoderQuotaBucketKind, QoderLocaleKey> = {
  personal: 'quotaBucketPersonal',
  'add-on': 'quotaBucketAddOn',
  org: 'quotaBucketOrg',
  sota: 'quotaBucketSota',
}

export function quotaBucketText(
  kind: QoderQuotaBucketKind,
  dictionary: Record<QoderLocaleKey, string>,
): string {
  return dictionary[QUOTA_BUCKET_KEYS[kind]]
}
