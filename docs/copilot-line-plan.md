# GitHub Copilot 线路实施记录（copilot）

状态：**Wave 1–2 已落地（host + shared + client + tests），未接线**。注册点由 Lead 收口（见 §6）。

## 1. 上游事实与来源

全部常量来自本机克隆的 yetone/magpie（`C:/Users/A/Documents/ChatGPT/_magpie-ref/internal/provider/`），逐条对应：

| 事实 | 值 | 来源 |
| --- | --- | --- |
| OAuth App client_id | `Iv1.b507a08c87ecfe98` | `copilot_signin.go:40` |
| 设备码 | `POST https://github.com/login/device/code` | `copilot_signin.go:44` |
| 取令牌 | `POST https://github.com/login/oauth/access_token`，`grant_type=urn:ietf:params:oauth:grant-type:device_code` | `copilot_signin.go:45,106-107` |
| scope | `read:user` | `copilot_signin.go:81` |
| 轮询容忍 | 连续 5 次传输失败才判失败 | `copilot_signin.go:29`（`copilotPollMisses = 5`） |
| 授权后补查超时 | 1 分钟 | `copilot_signin.go:32-33`（`copilotFinishWait`） |
| slow_down | interval += 5s，继续轮询 | `copilot_signin.go:126-128` |
| 账号信息 | `GET https://api.github.com/user`，头 `Authorization: token <ghu>` | `copilot_accounts.go:354-376,360` |
| 权益 | `GET https://api.github.com/copilot_internal/user` → `copilot_plan` / `access_type_sku` / `quota_snapshots` | `copilot_accounts.go:385`、`copilot_cli.go:41`、`subscription_usage.go:1543` |
| 无订阅判定 | 权益接口 401/403/404 = 该账号没有 Copilot 订阅 | `copilot_accounts.go:386-388` |
| 会话令牌 | `GET https://api.github.com/copilot_internal/v2/token` → `{ token, expires_at }`（expires_at 单位秒） | `account.go:1388`、`account.go:1424-1425` |
| 续换阈值 | 剩余 < 2 分钟即重换 | `account.go:1768` |
| 推理端点 | `https://api.githubcopilot.com/chat/completions`（另有 `/responses`） | `account.go`、`copilot_auto.go:87` |
| 必要请求头 | `Editor-Version: copilot/1.0.88`、`Copilot-Integration-Id: copilot-developer-cli`、`X-GitHub-Api-Version: 2026-07-01`、`User-Agent: copilot/1.0.88` | `copilot_cli.go:30-35` |
| 套餐标签映射 | free→Free、individual→Pro、individual_pro→Pro+、individual_max→Max、individual_edu→Education、business、enterprise；`free_educational_quota`→Education、`free_limited_copilot`→Free | `copilot_accounts.go:346-350`、`copilot_entitlement.go:12-26` |
| CLI 令牌不换会话令牌 | 兑换返回 403，CLI 直接把 GitHub 令牌当 Bearer 用 | `copilot_cli.go:3-6`、`copilot_lapsed.go:12` |

## 2. 设计决定

- **凭据形态**：账号池（`AccountPoolCore`）+ 每账号 GitHub 令牌。GitHub 令牌不过期，因此**没有 refresh 钩子**；`session-token.ts` 单独缓存短期会话令牌，按 `expires_at - 2min` 重换。
- **403 回落**：兑换被拒（CLI 令牌）时按 magpie 的结论直接把 GitHub 令牌当 Bearer，并把该账号标记为「不换」，避免每次请求白跑一次往返。
- **身份去重键**：`gh:<host>:<login>`，不是令牌；同一账号第二次登录是更新而非新增。
- **模型目录**：无内置兜底表（Copilot 的模型 id 未离线核实，编造 id 比空目录更糟）。冷启动靠**快照**（`persistedCopilotModelRecord` / `parsePersistedCopilotModelEntries` 成对，测试用生产序列化器往返）。白名单只在 live 目录上生效（`convergeCopilotSelection`），`[]` 在任何来源下都表示「全关」。
- **额度**：只从权益接口的 `quota_snapshots` 读；`has_quota` 缺失视为未知而非耗尽；不发布窗口长度就不写长度；无快照就不画卡。
- **思考档位**：只有模型声明支持时才发 `reasoning_effort`（发错会让每次请求 400），未知 id 保守不发。
- **不发送 `max_tokens`**：除非调用方显式给出（magpie 记录订阅端点对显式输出上限有 400）。
- **usage 拆分**：`prompt_tokens` 含缓存份额，减出 `cached_tokens` 后再作为 `inputTokens`，避免计量双算。
- **缓存命中率**：分母为 0 时返回 `null`（界面渲染占位），绝不显示 0%。
- **登录流**：`CopilotLoginManager` 是状态机（`start()` / `step()` / `run()`），sleep 与 clock 可注入，因此「pending → complete」「连续 5 次失败才报错」在没有定时器的情况下可测。
- **三态**：`idle` + 有账号 = 「池中已有 N 个」；`idle` + 空池 = 「尚未登录」；绝不谎报 complete（`CopilotSection` 按此渲染）。
- **浏览器只由卡片打开**：`registerCopilotRoutes` 不调用 `openBrowser`（默认 no-op），卡片自己 `window.open`，避免两次授权页。

## 3. 未接线（Wave 3+，Lead 收口）

`src/index.ts`、`src/client/index.tsx`、`src/client/hub/*` 均**未改**。因此当前线路不会出现在 UI、也不会被 DSH 注册：

- 适配器、路由、账号池、目录、映射器都在本目录内可独立导入并已通过类型检查与单测。

## 4. 与原派单的两处偏差（需 Lead 知晓）

1. **未使用 `common/AccountPoolSection.tsx`**：卡片暂用 `.dsha-*` 原语渲染账号列表（`CopilotSection.tsx`）。原因是 `AccountPoolSection` 的 `labels: AccountPoolLabels` 契约需要与 hub 卡片一起接线，本轮不碰 `src/client/hub/*`。接线时应替换掉这段手写 roster，不要并行存在两套。
2. **未加输入框胶囊（`ComposerQuotaBadge`）**：同样依赖 `src/client/index.tsx` 的 slot 注册（超出 Boundary）。

另外：host 侧用户可见文案目前是英文硬编码（`account-pool.ts` 的 `emptyMessage`、`allAuthFailedMessage` 等），因为 `src/host/common/i18n/*` 在 Boundary 之外。接线时应改为 `t()` 键并在 zh/en/ru 三处补齐。

## 5. left-unverified（下一轮必须先读这段）

1. **设备码 scope 的充分性**：magpie 请求 `read:user`；如果 GitHub 对 Copilot 权益接口要求更多 scope，`copilot_internal/user` 会返回 403，本线路会把它误判成「无订阅」。未做真机验证。
2. **设备码换来的令牌能否换会话令牌**：magpie 的 403 回落在 CLI 令牌上观察到；编辑器 App（`Iv1.b507a08c87ecfe98`）走设备码拿到的 `ghu_` 是否总能兑换成功，未验证。403 时本实现回落为直接 Bearer（同样未验证该令牌在 `api.githubcopilot.com` 被接受）。
3. **`/models` 的真实信封**：解析器容忍 `data[]` / `models[]` / 扁平三种形状与 `capabilities.limits` 嵌套，实际返回的字段名未核实；若全部落空，线条目会按保守常量显示（128K / 16K 输出 / 无思考档）。
4. **`X-Initiator` 的取值语义**：按 `user` 发送，agent 侧是否应发 `agent` 未核实。
5. **429 分类**：Copilot 的 429 是账号级还是模型级，未核实；当前按 `RATE_LIMIT` 交还宿主重试，未启用号池冷却写入。
6. **图片支持**：`supports_vision` 字段名未核实，目录里若全部为 false，图片会被映射但界面不标多模态。
7. **套餐标签**：`individual_pro` / `individual_max` 之外是否还有新 plan 值未知；未知值会按首字母大写原样显示。

## 6. 合规风险（必须随功能一起告知用户）

- 本线路按**官方 Copilot CLI 的身份**发送请求头（`Copilot-Integration-Id: copilot-developer-cli`、`Editor-Version: copilot/1.0.88`），请求与官方客户端不可区分。
- GitHub 的 Copilot 条款把订阅使用限定在其官方客户端，第三方包装存在账号受限风险；这与 `antigravity-acp` 的条款风险同级，但**没有**「官方 CLI 自己登录、插件不碰凭据」这层缓冲——令牌是插件自己的设备码换来的。
- 建议在设置卡片与 README 同时给出该提示（卡片已有一行 `riskNote`，收起在「更多说明」里）。

## 7. 需要 Lead 追加的注册点

1. `src/index.ts`：`CopilotAccountPool` / `CopilotSettingsStore` / `CopilotAdapter` 构造；`claimProviderRoute('copilot')`；`registerCopilotRoutes(ctx, …)`；hub summary；dispose；导出尾部。
2. `src/host/common/model-request-control.ts`：`CONTROLLED_PROVIDERS` 追加 `'copilot'`。
3. `src/host/common/request-diagnostics.ts`：`DIAGNOSTIC_PROVIDERS` 追加 `'copilot'`。
4. `src/client/hub/providers.tsx`：`HUB_PROVIDERS` 追加一项（`CopilotSection`）。
5. `src/client/hub/brand-icons.tsx`：`HubProviderId` 并入 `'copilot'` + 官方 mark（GitHub Copilot 图标，抓取并内联 data URI，记录来源/日期/字节/sha256）。
6. `src/client/index.tsx`：import、`LocaleNamespaceMap` 加 `copilot: CopilotLocaleKey`、`locale.register(NS_COPILOT, …)`（zh/en/ru）、样式安装（`copilotStyles`）、`conversation.input.right` 槽位（若做胶囊）。
7. 既有 count 断言：`TAB_IDS`、卡片名数组、slot 顺序、前缀轮询列表各追加一项。
8. `docs/providers.md` 总表 + `README.md` 线路表 + `CHANGELOG.md`（Unreleased）+ `docs/provider-protocol-test-matrix.md` 一行。

## 8. 共享优化栈（第二轮接线，与其它 7 条新线路对齐）

| 组件 | 接在哪 | 说明 |
| --- | --- | --- |
| `common/idle-watchdog.ts` | `stream()` 包住 `requestStream()` | 传输层有字节就 `activity.pulse()`，纯心跳不断流；真静默按 `LLM_STREAM_IDLE_TIMEOUT` 失败，不再无限挂起 |
| `common/prefix-request-coordinator.ts` | `fetchWithPrefixCoordination(...)`，进程级协调器 | 同一静态前缀的并发请求串行，避免两个请求同时冷启动同一前缀 |
| `common/prefix-stability.ts` | `withStaticPrefixOrdering()` + `sharedPrefixGroupKey()` | 静态前缀排序；分组键 = provider + namespace + model + system 哈希 + tools 哈希 + 静态前缀哈希 + 账号 |
| `common/context-budget-fetch.ts` | `copilotGuardedFetch()` 内层 | 上游用「上下文超限」拒绝并给出可用预算时，按缩减后的输出预算重试一次，而不是把 400 抛给用户 |
| `common/session-effort-memory.ts` | `stream()` 首行的 `follow()` | 压缩/评审这类辅助请求跟随主回合的命名档位，避免整段对话按另一档位重读成冷前缀 |
| `common/output-reservation.ts` | `resolveModel()` | 只在窗口容得下时声明 `defaultMaxTokens`，窗口过小则交给宿主压缩策略 |

几处刻意的取舍：

- **不发未证实的缓存字段。** 线上请求里没有 `prompt_cache_key` / `cache_control` 之类；Copilot 的 Chat/Responses 端是否接受未知字段未验证，所以只做前缀稳定 + 命中率统计。
- **不编造 TTL。** 协调器拿到的是 `undefined` 而不是一个猜测的温暖窗口；`prompt-cache-policy` 里这条线路的策略是 `automatic + staticPrefix`，与适配器行为一致。
- **会话令牌换取放在协调器之内**（`copilotGuardedFetch` 的回调里）：一次重新换取令牌不会打乱两个同前缀请求的相对顺序；恢复重试也走同一条鉴权决定。

反向验证：把六处接线同时拿掉后，`test/providers/copilot` 有 6 个用例立刻变红（协调顺序、预算恢复 ×2、effort 跟随、输出预留省略、心跳存活），还原后复绿。

仍未验证：

1. 上游是否真的按「上下文超限」文案给出 `maximum context length is … tokens, however you requested …` 这种可解析结构；不可解析时恢复路径不触发，失败照旧上抛（已有用例钉住这一点）。
2. `reasoning_effort` 在 Copilot 侧的档位语义只按目录声明发送，未按模型逐一实测。
3. 协调器的 `waitMs`（2.5s）是经验值：上游没有公布前缀缓存的构建耗时。
