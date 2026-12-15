# 腾讯 TokenHub（Token Plan）线路计划

## 1. 范围

新增线路 `tencent-tokenhub`：用腾讯云 TokenHub 的套餐专属 Key（`sk-tp-` 形态）调用套餐模型，
可选地补一对账号 SecretId / SecretKey，用来读企业版套餐的用量。
按量付费（`/v1`、`/anthropic`）不接入——它属于没买套餐的账号，也没有窗口可显示。

## 2. 上游事实与来源

| 事实 | 值 | 来源 |
| --- | --- | --- |
| 中国站套餐端点 | Chat/Responses `https://tokenhub.tencentmaas.com/plan/v3`；Anthropic `https://tokenhub.tencentmaas.com/plan/anthropic` | magpie `internal/provider/presets.go` 的 `tencent-cloud` 预设（Region `plan`）；腾讯云文档 product/1823/130060 |
| 全球站套餐端点 | `https://tokenhub-intl.tencentmaas.com/plan/v3` 与 `/plan/anthropic` | 同文件 Region `enterprise-intl`；文档 product/1823/130659 |
| 中国站模型表 | 27 个（tc-code-latest、auto、hy4/hy4-flash/hy3、glm-5.4/5.3/5.3-flash/5.3-flashx/5.2、kimi-k3.1-pro(-highspeed)、kimi-k3、kimi-k2.7-code(-highspeed)、kimi-k2.6、deepseek-v4.1-flash(-1017)、deepseek/deepseek-flash（1214 原厂直供滚动入口）、deepseek-v4-pro(-0813/-202606)、minimax-m3.1-flash/minimax-m3、mimo-v2.6-pro/flash） | presets.go Region `plan` 的 `Models`（转录自 130060，读取 2026-11-25） |
| 全球站模型表 | 23 个，缺 tc-code-latest、hy3、glm-5.4、kimi-k2.6 | presets.go Region `enterprise-intl` 的 `Models`（转录自 130659） |
| 额度接口 | `tokenhub.tencentcloudapi.com`、version `2026-03-22`、service `tokenhub`、`DescribeTokenPlanList` / `DescribeTokenPlan`、TC3-HMAC-SHA256、用账号 SecretId/SecretKey | magpie `internal/provider/tencent_usage.go`（引腾讯云 api/1823/132270） |
| 中国站地域 | `ap-guangzhou`（个人版与企业版同端点） | 同文件 `tcSharedRegion` |
| 全球站地域 | `ap-singapore` | 同文件 `tencentPlanRegion` |

## 3. 设计决策

- **部署是设置项，不是一个套餐枚举**：中国站与全球站端点、地域、模型表都不同，而 Key 本身不携带部署信息，所以让用户在设置页选，`deployment: 'cn' | 'intl'`。
- **推理 Key 与控制面凭据分离**：`apiKey` 只发往推理端点；`secretId` / `secretKey` 只用于签控制面请求，两者都不进任何 DTO（`status` 只回布尔位）。
- **模型目录是随包静态表**：套餐没有公布 listing，因此不做实时拉取，也不拿实时清单过滤（避免冷启动被过滤成空）。每个部署各自可见的模型由 `deployments` 字段决定。
- **窗口与输出上限是本机保守预算**，不是腾讯公布的数字，设置页可逐模型覆盖。
- **图片一律按纯文本**：上游套餐文档没有声明哪些模型接受图片，宁可不猜。
- **思考档位只发一个开关**：`thinking: { type: 'enabled' | 'disabled' }`，只在用户显式选择时发送，默认一个字段都不发（见 left-unverified）。
- **缓存参数照官方文档接**：OpenAI Chat 协议用顶层 `prompt_cache_options`；写入量单独统计，不算命中。见 §3.1。

### 3.1 缓存参数（官方文档）

来源：腾讯云 TokenHub <https://cloud.tencent.com.cn/document/product/1823/132232> 与 <https://cloud.tencent.com.cn/document/product/1823/130078>。

| 事实 | 结论与我们的做法 |
|---|---|
| OpenAI Chat 协议：请求**顶层**传 `prompt_cache_options: {"mode": "implicit", "ttl": "5m" \| "1h"}`，省略则默认 5m | **发送** `{mode: 'implicit', ttl: '5m'}`。本线路没有 TTL 设置项，固定取文档默认值，不发明 `1h` 档 |
| Anthropic Messages 协议：顶层 `cache_control: {"type": "ephemeral", "ttl": "1h"}`；放在 messages 内容块里的同名标记**会被忽略** | **不发**：本线路只实现 Chat 协议。将来若接 Messages，标记必须放顶层 |
| 观测：Chat `usage.prompt_tokens_details.cache_write_tokens` 与 `.cached_tokens`；Messages `usage.cache_creation_input_tokens` 与 `cache_read_input_tokens` | 读取 `cache_write_tokens` 并单独记账：**写入不是命中**，命中率分母仍是「未被缓存服务的输入」 |
| 有模型限制（文档举例 `kimi-k3`、`k3.1-pro` 等），短请求不一定写入缓存 | 命中率的 0 表示「测到了 0」，分母为 0 时渲染占位而不是 `0%` |
| 文档示例端点是 `/v1`，本线路调用 `/plan/v3` | 已实现**降级路径**：400/422 且报文点名该字段时，去掉字段重试一次，并在本进程内不再发送 |

缓存开关不新增设置项：跟随共享 `promptCachePolicyOf('tencent-tokenhub', …)`，`mode: 'none'` 时一个缓存字段都不发。

## 4. 额度卡

| 情形 | 卡片表现 |
| --- | --- |
| 未配 SecretId / SecretKey | 明确写「无法读取企业版套餐用量；个人版没有可用接口」，不显示 0% |
| 配了，账号有企业版 | 一个 `本周期` 窗口：已用 / CycleQuota（缺则 TotalQuota）、重置时间取 `TokenSummary.CycleEndTime` |
| 配了，账号没有企业版 | 中国站明说「个人版没有可用接口」，全球站说「这个地域没有企业版或密钥看不到」 |
| 控制面报错 | 原样带上 `Response.Error.Code/Message`，签名类错误附排查提示 |

## 5. 未验证（left unverified）

1. **TC3 签名没有对真实账号跑过**。实现按腾讯云文档的规范写成纯函数，并用固定输入钉住了结构与稳定性，但账号级验证只能由有企业版的用户完成。
2. **套餐端点是否接受 `thinking` 字段**未实测。若上游 400，会把上游报文原样呈现，不做静默降级。
3. **上下文窗口与输出上限**是本机预算（GLM 1M/131K、DeepSeek 1M/131K、Kimi 256K/32K、MiniMax 200K/32K、MiMo 256K/32K、混元 256K/16K）。
4. **图片输入能力**未声明，全部按纯文本处理。
5. **`auto` / `tc-code-latest` 的实际路由目标**由上游决定，本地只当动态路由处理，窗口按保守预算。
6. 响应里的 `stream_options.include_usage` 是否被套餐端点接受，未实测（沿用 OpenAI 兼容约定）。

## 6. 风险

- 套餐 Key 与「按量付费」Key 不通用，填错只会得到上游报错；卡片文案已注明。
- 额度读取需要账号级密钥，属于比推理 Key 更高的权限；本线路只把它发往 `tokenhub.tencentcloudapi.com`，不写日志、不进 DTO。

## 7. 文件清单

```
src/host/providers/tencent-tokenhub/{types,client,cache-stats,model-catalog,token-store,quota,routes,adapter,mapper}.ts
src/shared/tencent-tokenhub-contracts.ts
src/client/providers/tencent-tokenhub/{api,styles,locales,useTokenHubSection.ts,TokenHubSection.tsx,TokenHubComposerQuota.tsx}
test/providers/tencent-tokenhub/{catalog-codec,mapper,quota,store}.test.ts
```

## 8. 需要 Lead 收口的注册点

见汇报里的清单（`src/index.ts`、`src/client/index.tsx`、`src/client/hub/providers.tsx`、`brand-icons.tsx`、`src/host/common/model-request-control.ts`、`request-diagnostics.ts`、`prompt-cache-policy.ts`、`src/client/features/session-quota/adapters.ts`、`src/client/locales-ru/index.ts`、host i18n 三语、既有 count 断言测试）。