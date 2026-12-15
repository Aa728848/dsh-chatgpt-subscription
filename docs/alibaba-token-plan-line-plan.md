# alibaba-token-plan 线路计划与上游依据

一条线路，三个部署：阿里云百炼（中国站）、阿里云 Model Studio（国际站）、Qwen Cloud（新加坡）。
三者卖的是同一族 Token Plan，端点和 Key 各自独立 —— 一个部署上的 sk-sp- Key 在另两个部署会被拒。

## 1. 部署与端点

| 部署 id | 控制台 | Chat（OpenAI 兼容） | Anthropic Messages |
| --- | --- | --- | --- |
| bailian | 百炼 cn-beijing | https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1 | https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic |
| alibaba | Model Studio ap-southeast-1 | https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1 | https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic |
| qwencloud | Qwen Cloud 新加坡 | https://token-plan.maas.qwencloudapi.com/compatible-mode/v1 | https://token-plan.maas.qwencloudapi.com/apps/anthropic |

来源：yetone/magpie internal/provider/presets.go，预设 bailian-token-plan / alibaba-token-plan /
qwencloud-token-plan（该预设注释分别指向 help.aliyun.com 的 Token Plan 概览、alibabacloud.com 的
Token Plan 快速入门、docs.qwencloud.com 的 Token Plan 概览）。路径按原文逐字使用，不额外拼接 /v1。

没有接的：DashScope 按量端点（dashscope.aliyuncs.com）、Qwen AI 平台（platform.qianwenai.com，
本仓库已由 qianwen-token-plan 线路覆盖，是另一个产品），以及同一套餐的生图/视频/语音端点。

## 2. 模型目录

ATP_MODEL_CATALOG 的 16 个 id 中，15 个转录自 magpie presets.go 的 alibabaPlanModels
（三个预设共用同一份列表；注释指向阿里云 Token Plan 文档的模型表），另按官方当前模型表补入 `deepseek-v4.1-flash-1214`。

- 上下文窗口与输出上限套餐未公布，全部是本地保守预算，并可在设置页按模型覆盖。
- 图片输入对 Qwen 各代 Max/Flash 声明（这些模型页写明原生多模态），也对官方模型表标注“视觉理解”的 DeepSeek V4.1 Flash 无日期、1214、1017 条目声明；其余 DeepSeek 旧代与 GLM 等按纯文本处理。
- 目录不做实时过滤：套餐没有可用的 /models 列表，白名单与兜底表因此共用一套 id 词汇，
  冷启动不会被过滤成空（对应技能 5.10 条）。

## 3. 额度（控制面）

推理 Key 在控制台会被判 BailianGateway.Login.NotLogined（magpie internal/provider/alibaba_usage.go
头部注释），所以额度只能带账号的 AccessKey ID + Secret 走两步：

1. POST https://{mint}/modelstudio/cli/generateAccessToken ，ACS3-HMAC-SHA256 签名
   （Action GenerateCLIAccessToken，version 2026-02-10，无 query 无 body）→ cliAccessToken；
2. POST https://{gateway}/cli/api.json?action={action}&product=sfm_bailian&api=<usage api> ，
   Bearer 该 token，表单 params={Api,V,Data}&region → data.DataV2.data.data 里的
   per5HourPercentage / per1WeekPercentage / per1MonthPercentage（0-1 的已用占比）
   与各自的 ResetTime（毫秒）。

部署到控制面的映射（同源 aliSites 表）：

| 部署 | mint | gateway | action | region |
| --- | --- | --- | --- | --- |
| bailian | modelstudio.cn-beijing.aliyuncs.com | bailian-cs.console.aliyun.com | BroadScopeAspnGateway | cn-beijing |
| alibaba | modelstudio.ap-southeast-1.aliyuncs.com | bailian-singapore-cs.alibabacloud.com | IntlBroadScopeAspnGateway | ap-southeast-1 |
| qwencloud | 无 | 无 | 无 | — |

- 没有 AccessKey 对 → 卡片明确写「无法读取」，不显示 0%。
- qwencloud 没有控制面路由 → 卡片写「该部署不提供额度接口」，同样不是 0%。
- console token 在内存里按 (AccessKey, region) 缓存 20 分钟，过期或控制台回 NotLogined 时重取一次。
- RAM 用户需要的权限（同源 aliRAMHint）：AliyunTokenPlanReadOnlyAccess、AliyunBSSReadOnlyAccess，
  以及百炼控制台里对该 RAM 用户的套餐权限。

## 4. 协议映射决定

- 思考：enable_thinking: boolean（DashScope 兼容模式对混合思考模型的开关），不发送 reasoning_effort、
  thinking_budget。没有解析出档位就一个字段都不发，交给上游默认。
- 推理回放：reasoning_content 明文回放，只回放同一 provider + 同一 model 的推理块。
- 图片：image_url + detail，超预算时按最旧优先降级为文字占位。
- 工具：tools + tool_choice auto + parallel_tool_calls true；auto 动态路由模型不发 tool_choice。
- 输出上限用 max_tokens，不发 max_completion_tokens。
- 缓存：默认只做「前缀稳定 + 命中统计」，不发任何缓存字段（隐式缓存由上游自动完成）。显式缓存标记
  是**卡片上的开关**，默认关闭，开启理由与未验证点见第 7 节。

## 5. 未验证（left unverified）

1. ACS3 签名没有官方向量可比。signAcsRequest 的结构（排序后的 signed headers、canonical request 六段、
   ACS3-HMAC-SHA256 前缀、HMAC 链）与 magpie aliACSSign 一致，单测只钉结构性质，不断言与官方逐字节一致。
2. 每个模型的上下文窗口/输出上限：套餐文档未公布，全部是本地保守预算。
3. 图片模态：qwen 家族按各模型页推断，deepseek-v4.1-flash 记为支持、其余 DeepSeek/GLM 记为纯文本；
   套餐文档没有逐模型写明输入模态。
4. enable_thinking 是否对 glm/deepseek 等第三方模型生效：按 DashScope 兼容模式的混合思考契约发送，
   上游若忽略该字段不会报错，但也无法从文档确认。
5. per*ResetTime 的单位按毫秒处理（magpie 注释如此）；若上游改为秒，卡片会显示一个明显过去的时刻，
   不会显示成错误百分比。

## 6. 需要 Lead 收口的注册点

- src/index.ts：store/settings 构造、AlibabaTokenPlanAdapter、claimProviderRoute、
  registerAlibabaTokenPlanRoutes、hub 摘要、dispose、export tail。
- src/host/common/model-request-control.ts：CONTROLLED_PROVIDERS 追加 alibaba-token-plan。
- src/host/common/request-diagnostics.ts：DIAGNOSTIC_PROVIDERS 追加同名。
- src/client/hub/providers.tsx：一个 HUB_PROVIDERS 条目（含 AlibabaTokenPlanSection）。
- src/client/hub/brand-icons.tsx：HubProviderId 与 PROVIDER_BRANDS（百炼官方图标）。
- src/client/index.tsx：import、LocaleNamespaceMap（dsh-alibaba-token-plan）、locale.register、
  installAtpStyles、conversation.input.right 槽位。
- src/client/locales-ru/alibaba-token-plan.ts + index.ts：俄语字典转出。
- 既有 count 断言（TAB_IDS、卡片名数组、槽位顺序、前缀轮询列表）追加一项。

## 7 · 缓存参数（官方文档与开关）

来源：阿里云百炼「上下文缓存」<https://help.aliyun.cn/zh/model-studio/context-cache>（页面更新 2026-11-27）。

- **隐式缓存**：请求之间前缀相同且 ≥1024 token 时自动具备写入/命中条件，**不需要任何请求字段**。
  这就是本线路的默认行为（宿主策略 `mode = automatic`）。
- **显式缓存**：在 messages 的内容块上加 `"cache_control": {"type": "ephemeral"}`，以标记位置为终点
  向前回溯最多 20 个 content 块；**单请求最多 4 个标记**；缓存块最少 1024 token；TTL 5 分钟，命中后重置。
  显式与隐式**互斥**，单请求只能用一种。
- **本线路实现**：`atpExplicitCacheEnabled(settings, override)` 在两个**独立**理由成立时发标记——
  ① 卡片上的「复用固定前缀」开关打开（`settings.explicitCache`，默认 **false**）；② 宿主把本线路的策略
  配成 `explicit`（`promptCacheOverrides['alibaba-token-plan'].mode`）。两者取或，所以配置文件能强制
  开启、也能在开关关着时仍按配置发。标记加在最多 4 条「数组内容」消息的**最后一个 content 块**上，
  自对话末端往回数；字符串内容的消息（system、assistant 文本、tool 结果）在该协议里挂不了标记，
  因此跳过而不改写成块形式。前缀 token 数按「4 字符 ≈ 1 token」保守估算——估少只会少标，不会标出一个
  上游会拒绝的短块。
- **为什么默认关闭**：百炼文档写明显式缓存适用于 OpenAI 兼容协议，但本线路调用的是**套餐端点**
  `token-plan.<region>.maas.aliyuncs.com/compatible-mode/v1`，它是否同样接受内容块里的
  `cache_control` 从未实测。默认关＝不主动引入一个可能被拒的字段；打开＝用户自己选择的收益，
  失败时上游的 400 会原样回到卡片，而不是被静默吞掉。
- **观测**：命中读 `usage.prompt_tokens_details.cached_tokens`；写入读 `prompt_tokens_details.cache_write_tokens`，
  缺省时读 `cache_creation_input_tokens`。写入量单独计入 `cacheWriteTokens`，**既不算命中也不算未命中分母**，
  命中率不会被写入放大。
- **未验证**：① `/compatible-mode/v1` 是否原样接受内容块里的 `cache_control`（文档称 OpenAI 兼容协议支持
  显式缓存，但无真凭据实跑）；② 该部署的 usage 是否真的回 `cache_write_tokens`（双字段兜底即为应对此点）。

