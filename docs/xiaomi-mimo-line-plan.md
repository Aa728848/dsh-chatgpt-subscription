# Xiaomi MiMo Token Plan 线路计划（`xiaomi-mimo`）

本文件记录这条线路的每个上游常量来自哪里、做了什么决定，以及**尚未验证**的部分。
未验证项一律没有写进代码：宁可少发一个字段，也不发一个猜出来的字段。

## 1. 上游事实与来源

| 事实 | 值 | 来源 |
| --- | --- | --- |
| 套餐按区域售卖，各自独立主机 | 中国 `token-plan-cn`、新加坡 `token-plan-sgp`、欧洲 `token-plan-ams`，均 `.xiaomimimo.com` | magpie `internal/provider/presets.go` 的 `xiaomi` 预设（Regions: plan-cn/plan-sgp/plan-ams） |
| OpenAI 兼容根路径 | `https://token-plan-<region>.xiaomimimo.com/v1` | 同上 + models.dev provider `xiaomi-token-plan-cn/sgp/ams` 的 `api` 字段 |
| Anthropic Messages 根路径 | `https://token-plan-<region>.xiaomimimo.com/anthropic` | magpie 同上预设的 `Anthropic` 字段 |
| 套餐模型（三个区域一致） | `mimo-v2.6-pro`、`mimo-v2.6-flash` | models.dev 的 `xiaomi-token-plan-cn`、`-sgp`、`-ams` 三份 entries（2026-11-29 读取） |
| 上下文 / 最大输出 | 1,048,576 / 131,072 | models.dev 同 entries 的 `limit` |
| 输入模态 | 文本 + 图像（models.dev 另列 audio/video） | 同上 `modalities` |
| 是否推理模型 | 是 | 同上 `reasoning: true` |
| 是否支持工具调用 | 是 | 同上 `tool_call: true` |
| 按量付费主机 `api.xiaomimimo.com` | **不接入本线路** | 它是另一种计费产品；接进来会让「套餐」语义失真 |

## 2. 设计决定

1. **区域是显式设置，不从 Key 猜。** 套餐 Key 只在所属区域站点有效，猜错区域的后果是鉴权失败；
   与其让用户看到一个莫名其妙的 401，不如让他在卡片上选区域（`region`，默认 `cn`）。
2. **不显示额度数字。** 上游没有可读取的额度接口（magpie 对 xtoken-plan 也没有额度实现，
   它唯一的 Xiaomi 额度代码 `plugin_usage.go` 指向的是被插件接管的 MiMo App 订阅，
   与 Token Plan 不是同一个产品）。因此状态里 `quotaSupported: false`，
   卡片上明确写「上游不提供可读取的额度接口」，绝不渲染 0 或任何编造值。
3. **不发未经验证的思考档位与缓存字段。** 目录里每个模型的 `reasoningEfforts` 都是空数组
   （空数组的语义是「不要发送这个字段」，不是「猜一个」），`supportsExplicitCache` 与
   `supportsCoTSummary` 都是 `false`。mapper 因此不会发出 `reasoning_effort`、
   `enable_thinking`、`preserve_thinking`、`thinking_display`、`prompt_cache_options`。
   缓存保护只保留**客户端侧**的部分：稳定前缀排序、会话级 effort 记忆、cache 统计与命中率。
4. **目录是可被实时覆盖的兜底表，不是白名单。** `listModels` 永远从随包表出发；
   冷启动不会因为没有实时目录而被过滤成空（否则整组 provider 会从模型选择器里消失）。
5. **三态选择从第一天就正确。** `enabledModelIds: null` = 随包默认；`[]` = 用户显式全关；
   版本标记 `selectionVersion` 从 1 开始，为将来的迁移留位，不改写已有选择。

## 3. 未验证 / 已知缺口（下一个人先看这里）

1. **思考档位与思考开关**：MiMo 是否接受 `reasoning_effort` / `thinking` 未经验证，故未实现。
   若要开启，先在真实 Key 上验证参数名与取值域，再把档位写进 `model-catalog.ts`，
   并在 `docs/providers.md` 补协议说明。
2. **显式缓存**：上游是否支持 `cache_control` / `prompt_cache_options` 未验证，故不发。
3. **音频/视频输入**：models.dev 列出 audio/video 输入，但 DSH 侧只处理图像，
   因此 `supportsVideo` 保持 `false`。
4. **图片像素预算**（`XIAOMI_MIMO_MIN/MAX/DEFAULT`）是本线路自己的保守本地策略，
   不是上游公布的限额。
5. **Anthropic 端点**目前只用于记录与未来接入，线路走 OpenAI Chat 路径。
6. **实时目录**：上游 `/v1/models` 存在与否未在真实 Key 上验证；即使存在，
   目前也只用到随包表（`listModels` 不阻塞在网络上）。

## 4. 注册点（由集成负责人接线）

本线路自身目录之外需要追加的条目见交付报告；所有都是「追加一行 id / 一个 import」，
不改动任何既有逻辑。
