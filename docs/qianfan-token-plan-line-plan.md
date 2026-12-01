# 千帆 Token Plan 线路（`qianfan-token-plan`）实施记录

线路形态：单 Key、无账号池、OpenAI Chat Completions、随包模型目录、无额度卡。
参考实现：`src/host/providers/volcengine-ark/**`（同批新增的火山方舟线路）。

## 1 · 上游常量与来源

| 常量 | 值 | 来源 |
| --- | --- | --- |
| 个人版 Chat 基点 | `https://qianfan.baidubce.com/v2/tokenplan/personal` | magpie `internal/provider/presets.go` 的 `baidu-qianfan` 预设（Regions: `personal`）；百度云文档 Dmrabu8b6 |
| 企业版 Chat 基点 | `https://qianfan.baidubce.com/v2/tokenplan/team` | 同上（Regions: `team`） |
| Anthropic Messages 基点 | `…/anthropic/tokenplan/personal`、`…/anthropic/tokenplan/team` | 同上；本线路未接线（只做 Chat），常量保留备查 |
| 模型清单 | `qianfan-code-latest`、`deepseek-v4.1-flash`、`deepseek-v4-pro`、`deepseek-v4-pro-0813`、`deepseek-v4-flash`、`deepseek-v4-flash-0731`、`deepseek-v3.2`、`glm-5.3`、`glm-5.3-flash`、`glm-5.2`、`glm-5.1`、`glm-5` | 同预设的 `Models:` 字段，逐条转录 |
| 模型清单接口 | 无（预设标了 `NoList`） | 同预设 |
| 套餐额度 | 推理 Key 查不到；只有百度云控制台会话能查 `console.bce.baidu.com/api/qianfan/charge/tokenPlanPersonal/resource`（无会话 302 跳登录） | magpie `internal/provider/qianfan_plan.go` 头部注释 |

## 2 · 设计决定

- **不做额度卡**：上游只把额度给控制台会话，程序拿不到。卡片里明写原因（`quotaUnsupported`），不渲染空进度条，也不显示 0。
- **不做 AK/SK**：与火山方舟不同，千帆的额度接口即便签名也进不去（要的是控制台 cookie 会话），所以本线路的凭据里没有 AccessKey 字段，避免留下一个永远读不到数的入口。
- **只发 `reasoning_effort` 的实测取值**：千帆是 OpenAI 兼容协议，magpie 网关对这类上游也走 `reasoning_effort`；文档没有枚举取值，个人版实测接受 `none` / `low` / `medium` / `high` / `max`，因此只发送这五档，其余一律不发字段、由上游决定。
- **图片按纯文本处理**：套餐文档没有说明哪些模型接受图片；`supportsImages` 全部为 false，含图片的回合保留可见文字占位（模板里同款行为）。
- **窗口与输出是本地保守预算**：上游未公布，卡片允许逐模型覆盖。
- **目录快照 codec 成对**：`serializeQianfanCatalogSnapshot` / `parseQianfanCatalogSnapshot` 同时写读，测试用生产序列化器往返。
- **白名单与兜底表同词汇**：本线路只有随包目录，`listModels` 只按用户勾选过滤同一张表，冷启动不会被过滤成空。

## 3 · 未验证项（left unverified）

1. `reasoning_effort` 五档在个人版 `deepseek-v4.1-flash-1017` 上实测可接受，`max` 的思考深度明显高于 `high`；其余模型是否逐一等价于相同深度、企业版是否一致，仍未在千帆官方文档确认。
2. 各模型的真实上下文窗口与最大输出：全部是本机保守预算。
3. 模型是否支持图片输入：文档未说明，按纯文本处理。
4. 企业版（team）端点是否与个人版同模型表：按预设推断，未逐个实测。
5. Anthropic Messages 端点未接线，未做协议验证。

## 4 · 需要 Lead 收口的注册点

见汇报里的清单：`src/index.ts`、`src/client/index.tsx`、`src/client/hub/providers.tsx`、`src/client/hub/brand-icons.tsx`、`src/client/locales-ru/index.ts`、`src/host/common/model-request-control.ts`、`src/host/common/request-diagnostics.ts`、既有 count 断言。

## 5 · 缓存参数（官方文档）

来源：百度千帆「前缀缓存」<https://cloud.baidu.com/doc/qianfan-api/s/wmwbl44go>（页面更新 2026-11-11）。

- 千帆的前缀缓存是**独立接口**：`POST https://qianfan.baidubce.com/v2/caching`，body 带 model / messages /
  `mode: "common_prefix"` / `ttl`（3600–604800 秒，默认 86400），返回缓存 `id`；`GET /v2/caching/{id}` 查询，含 `expire_at`。
- **本线路不接**：该接口属于 `/v2` 通用 API，而本线路的套餐端点是 `/v2/tokenplan/personal`（企业版 `/v2/tokenplan/team`）。
  套餐网关是否同样提供 `/v2/caching`、创建出的缓存 `id` 如何在对话请求里被引用，两件事都**没有官方依据**，
  也没有真凭据可实测。按「不声称已验证」的原则，本线路**不发送任何缓存字段**，只保留稳定前缀（命中的前提）
  与命中率统计。
- 若日后用套餐 Key 实测确认套餐端点支持该接口，再接：创建缓存 → 记录 id 与 `expire_at` → 过期前重建。

