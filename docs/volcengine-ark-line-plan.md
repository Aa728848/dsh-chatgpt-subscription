# 线路规划记录：`volcengine-ark`（火山方舟 Ark 套餐）

本文件记录这条线路的每一条上游事实及其来源、已做的取舍，以及**尚未验证**的部分。
下一位接手的人应当先读「未验证清单」。

## 1. 范围

只做**套餐**（Coding Plan / Agent Plan），不做按量付费（`/api/v3`）：两者的 Key 与端点不同，
套餐 Key 打到按量端点会按量计费。参考实现镜像 `qianwen-token-plan` 的结构：单 Key、无账号池、
系统加密存储、同源校验路由、独立模型目录与设置卡。

## 2. 上游事实与来源

| 事实 | 值 | 来源 |
| --- | --- | --- |
| 推理 Key | `Authorization: Bearer <套餐 Key>` | 方舟 OpenAI 兼容约定；`src/host/providers/volcengine-ark/types.ts` |
| Coding Plan OpenAI 端点（Chat 与 Responses 共用） | `https://ark.cn-beijing.volces.com/api/coding/v3` | magpie `internal/provider/presets.go` 的 `volcengine` 预设；官方 [Coding Plan 概览 docs/82379/1925114](https://www.volcengine.com/docs/82379/1925114) |
| Coding Plan Anthropic 端点 | `https://ark.cn-beijing.volces.com/api/coding` | 同上（本线路暂不实现 Anthropic 形态，见 §5） |
| Agent Plan OpenAI 端点 | `https://ark.cn-beijing.volces.com/api/plan/v3` | 同上 [Agent Plan 概览 docs/82379/2366394](https://www.volcengine.com/docs/82379/2366394) |
| Agent Plan Anthropic 端点 | `https://ark.cn-beijing.volces.com/api/plan` | 同上 |
| 版本化路径不再追加 `/v1` | `/api/coding/v3`、`/api/plan/v3` 原样使用 | magpie 预设注释（`presets.go` 的 `volcengine` 段） |
| 套餐模型清单（15 条文本模型） | 见 `ARK_MODEL_CATALOG` | magpie `presets.go` 的 `arkPlanModels`（转自 docs/82379/1925114、2366394、1928261） |
| 各模型是否接受图片 | 见 `ARK_MODEL_CATALOG[].supportsImages` | magpie `presets.go` 的 `arkPlanImages` 及其注释（逐模型引自两份套餐概览） |
| 套餐的 `/models` 不可用 | Coding 返回方舟通用目录（不是套餐模型），Agent 直接 404 | magpie 预设注释；本线路因此**不请求** `/models` |
| 用量控制面 | `POST https://open.volcengineapi.com/?Action=…&Version=2024-01-01` | magpie `internal/provider/volcengine_usage.go` L40-52（常量）与 L92-160（请求） |
| 用量动作 | Coding=`GetCodingPlanUsage`，Agent=`GetAFPUsage`；service=`ark`，region 取自 `ark.<region>.volces.com`（缺省 `cn-beijing`） | `volcengine_usage.go` L63-90 |
| 用量签名 | HMAC-SHA256 canonical request，signed headers `content-type;host;x-content-sha256;x-date`，scope `date/region/ark/request` | `volcengine_usage.go` L198-240 |
| Coding 用量应答 | `Result.QuotaUsage[{Level: session/weekly/monthly, Percent, ResetTimestamp(秒)}]` | `volcengine_usage.go` L300-340 |
| Agent 用量应答 | `Result.Tier` + `AFPFiveHour`/`AFPWeekly`/`AFPMonthly`，每桶 `Percent` 或 `Used`/`Quota`（也接受 `Total`），重置时间在 `ResetTime` 或 `ResetTimestamp`（秒或毫秒） | `volcengine_usage.go` L340-400 |
| 用量凭据 | 账号的 AccessKey ID + Secret，**不是**推理 Key | `volcengine_usage.go` L1-20 注释 |

magpie 仓库：<https://github.com/yetone/magpie>（`presets.go`、`volcengine_usage.go`）。

## 3. 已做的取舍

1. **目录是随包静态表**，不是实时目录：套餐 `/models` 不列套餐模型，Agent 更是 404。
   白名单与目录因此共用同一套 id 词汇，冷启动不存在「过滤后为空」的问题。
   目录快照 codec（`serializeArkCatalogSnapshot` / `parseArkCatalogSnapshot`）成对实现并有往返测试，
   额外记录上游 `/models` 确认过的 id（`acknowledgedIds`），但**不用它改变能力**。
2. **思考只有一个开关**：`thinking: {type: 'enabled' | 'disabled'}`，不发 `reasoning_effort`、不发 `thinking_budget`。
   没有显式档位请求时**一个字段都不发**，由上游默认决定。
3. **缓存参数照官方文档接**：方舟的隐式上下文缓存对支持的模型自动启用，不需要任何字段；请求体只带
   可选的 `prompt_cache_key`（同前缀路由亲和），取值复用已有的不可读前缀分组键。详见 §3.1。
4. **额度和推理分离**：AccessKey 只用于控制面签名请求，永不进入推理请求；没有 AK/SK 时用量卡显示占位说明
   而不是 `0%`。
5. **请求体字段用 `max_tokens`**：方舟 OpenAI 兼容端点接受该字段；`max_completion_tokens` 未在套餐文档中出现。

### 3.1 缓存参数（官方文档）

来源：火山方舟「上下文缓存」文档 <https://console.volcengine.com/ark/region%3Acn-beijing/docs/context-cache>（页面更新于 2026-11-28）。

| 事实 | 结论与我们的做法 |
|---|---|
| 隐式缓存对支持的模型**自动启用**，无需任何请求字段 | 不发任何「启用缓存」的字段；命中与否由上游决定 |
| Chat 与 Responses 支持可选的 **`prompt_cache_key`**（字符串），作用是提升同前缀请求的**路由亲和**；省略仍启用隐式缓存，只是少了这层亲和优化 | **发送**。取值是既有的 `sharedPrefixGroupKey`（provider+模型+系统提示/工具/静态前缀的指纹），不可读，不含提示词、账号或凭据 |
| 同一取值总流量建议 ≤15 请求/分钟；必须用不可读的内部会话 ID，禁止手机号/邮箱/凭据/提示词原文 | 前缀分组键天然满足；单会话串行请求也不触及该上限 |
| 显式缓存**只在 Responses API** 上可用（`caching.type=enabled` + `previous_response_id` 续接，或 Prefix 模式固定前缀），且需先开通缓存定价 | **不发** `caching.type`：本线路只走 Chat Completions。将来若接 Responses，再按「是否需要显式缓存定价」重新评估 |
| 命中观测：Chat `usage.prompt_tokens_details.cached_tokens`；Responses `usage.input_tokens_details.cached_tokens`；Messages `usage.cache_read_input_tokens`。**HTTP 200 或响应 ID 不能当作命中证据** | 命中率只读 usage 里的 cache token；分母为 0 时渲染占位而不是 `0%` |
| 文档描述的是 pay-as-you-go 面，套餐端点（`/api/coding`、`/api/plan`）的接受面未必相同 | 已实现**降级路径**：400/422 且报文点名该字段时，去掉字段重试一次，并在本进程内不再发送；匹配只看字段名，避免把上下文超限误判成缓存问题 |

缓存开关不新增设置项：跟随共享 `promptCachePolicyOf('volcengine-ark', …)` 的策略，`mode: 'none'` 时一个缓存字段都不发。

## 4. 未验证清单（按重要性排序）

1. **上下文窗口与输出上限**：套餐文档不公布。当前值是保守本地预算（Doubao/Kimi 256K·32K，
   GLM 1M/198K·131K，DeepSeek 1M·393K），可在设置页逐模型覆盖。
2. `ark-code-latest`、`glm-5.3` 是否接受图片：上游文档未说明，按纯文本处理。
3. 每个套餐模型是否都接受 `thinking` 字段：只有「开关」这一形态被记录，未逐模型验证。
4. 套餐端点是否回报 `prompt_tokens_details.cached_tokens`：解析是防御性的，缺失即记为 0（不会报错）。
5. `AFPDaily` 桶不展示（方舟控制台同样不展示），需要时再加。
6. 区域固定为 `cn-beijing`；`region` 参数已下传到签名函数，但设置页未开放。
7. 未实现 Responses / Anthropic 形态：本线路只走 Chat Completions。
8. 签名没有上游官方向量可比对，测试只固定了结构（确定性、header 形态、region/action/secret 敏感性）。

## 5. 宿主路由（与 `src/client/providers/volcengine-ark/api.ts` 互为镜像）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/volcengine-ark/api/status` | 状态、模型目录、缓存统计（永不返回密钥） |
| `GET` | `/volcengine-ark/api/quota` | 套餐窗口；无 AK/SK 时返回 `null`（占位，不是 0） |
| `PUT`/`POST` | `/volcengine-ark/api/credentials` | 写套餐 Key，可同时带 AK/SK 对；`DELETE` 清空 |
| `PUT`/`POST` | `/volcengine-ark/api/access-key` | 只改 AK/SK 对（推理 Key 不出主机）；`DELETE` 清空 AK/SK |
| `GET` | `/volcengine-ark/api/settings` | 等同 status |
| `PATCH`/`POST` | `/volcengine-ark/api/settings` | `enabled` / `enabledModelIds` / `contextWindowOverrides` / `defaultReasoningEffort` / `imageDetail` / `plan` |
| `POST` | `/volcengine-ark/api/connection` | 显式连通性测试（状态轮询不会调用） |
| `POST` | `/volcengine-ark/api/cache/reset` | 清空命中率统计 |

## 6. 需要 Lead 追加的注册点（本任务不修改任何共享文件）

| 文件 | 追加内容 |
| --- | --- |
| `src/index.ts` | 导入 `VolcengineArkAdapter` / `ArkCredentialStore` / `ArkSettingsStore` / `registerVolcengineArkRoutes`；构造 store、注册 adapter 与路由（`claimProviderRoute('volcengine-ark')`）、把线路加入 hub summary、加入 dispose 列表与导出尾部 |
| `src/host/common/model-request-control.ts` | `CONTROLLED_PROVIDERS` 追加 `'volcengine-ark'` |
| `src/host/common/request-diagnostics.ts` | `DIAGNOSTIC_PROVIDERS` 追加 `'volcengine-ark'` |
| `src/shared/contracts.ts` | `LINE_PROXY_PROVIDER_IDS` 追加 `'volcengine-ark'`（追加后才能接 `LineProxySection`，本任务的卡片**故意**没有渲染代理区块，否则 tsc 不过） |
| `src/client/hub/providers.tsx` | `HUB_PROVIDERS` 追加一条（id `volcengine-ark`，名称 `火山方舟（Ark 套餐）`） |
| `src/client/hub/brand-icons.tsx` | `HubProviderId` 联合类型 + `PROVIDER_BRANDS` 条目（需要火山方舟官方 mark，fetch 后记录来源/字节数/sha256） |
| `src/client/index.tsx` | 导入 `VolcengineArkSection` / `ArkComposerQuota` / `installArkStyles` / `NS_ARK` / `dictionaries`；`LocaleNamespaceMap` 由本线路 `locales.ts` 自行声明合并；`locale.register(NS_ARK, dictionaries)`；样式安装；`conversation.input.right` 槽位注册 |
| 既有 count 断言测试 | `TAB_IDS`、卡片名数组、槽位顺序、前缀轮询列表各追加一项 |
| `docs/providers.md` / `README.md` / `docs/CHANGELOG.md` | 线路表新增一行与对应说明条目 |

## 7. 验证记录

- `npx tsc -b --pretty false`：`volcengine-ark` 相关错误 0（项目级仍有 `src/host/providers/copilot/**` 的既有错误，属于另一条在做的线路）。
- `npx tsc -p test/tsconfig.json --pretty false`：0 错误。
- `npx vitest run test/providers/volcengine-ark`：4 个文件、34 个用例全绿（mapper 12、store 8、codec 4、quota 10）。
