# LongCat 线路计划（`longcat`）

## 1. 上游事实与来源

| 事实 | 值 | 来源 |
| --- | --- | --- |
| Chat Completions 端点 | `https://api.longcat.chat/openai/v1` | magpie `internal/provider/presets.go` 的 `longcat` 预设；`internal/provider/longcat_test.go` 的 `TestLongCatPreset` 逐字段固定 |
| Responses 端点 | 同 Chat（`/openai/v1`） | 同上 |
| Anthropic Messages 端点 | `https://api.longcat.chat/anthropic` | 同上（本线路暂用 Chat Completions，Anthropic 基址仅作为常量保留） |
| 模型列表 | `GET /openai/v1/models`，`{"object":"list","data":[{"id":…}]}` | `internal/provider/longcat_test.go` 的 `TestLongCatList` |
| Key 页面 | `https://longcat.chat/platform/api_keys` | presets.go 的 `KeysURL` |
| 模型能力 | `LongCat-2.5`：上下文 1,048,576 / 输出 262,144 / 输入 text+image+video / reasoning / tool；`LongCat-2.0`：上下文 1,048,576 / 输出 131,072 / 输入 text / reasoning / tool | models.dev `api.json` 的 `longcat` provider（magpie 自己的目录来源） |
| 额度接口 | **不存在**。magpie 里没有 longcat 的 usage/plan 实现（`grep -rn longcat` 只命中 presets.go、billing.go、import_opencode.go、longcat_test.go、desktop.go） | 同上 |

## 2. 设计决定

- **单 Key、无账号池**：与 `qianwen-token-plan` / `volcengine-ark` 同形；凭据走平台加密存储（Windows DPAPI / macOS Keychain / Linux Secret Service），DTO 里只有布尔与路径。
- **实时目录 + 持久化快照**：`/openai/v1/models` 是唯一权威清单；最近一次成功结果按 `catalogSnapshotName('longcat','api')` 落盘，启动时本地 rehydrate，冷启动不等待网络。写入与读取是同一对函数（`persistedLongcatModelEntries` / `parsePersistedLongcatModelEntries`），测试用生产 writer 的输出往返。
- **白名单与兜底表词汇分离**：勾选列表是实时目录的 id 词汇；冷启动回答来自随包表时**不**按白名单过滤，否则模型选择器会在首次同步前变空。显式 `[]`（全关）在两种来源下都生效。
- **额度卡**：上游没有可读接口，卡片显式写「LongCat 未提供套餐用量接口」，不画 0% 的条，也不把「读不到」写成「失败」。输入框胶囊因此只承载缓存命中率。
- **思考开关**：只有用户显式选择档位时才发送 `thinking: {type: 'enabled'|'disabled'}`；默认不发送任何思考字段，由上游决定。
- **缓存统计**：按 `usage.prompt_tokens_details.cached_tokens` 统计命中率；分母为 0 时渲染占位，不显示 0%。

## 3. left unverified（下一人先看这里）

1. **`thinking` 字段名与取值未经验证。** LongCat 的 API 文档页是前端渲染的，抓下来没有可读的请求体说明；`thinking.type` 取自同类 OpenAI 兼容端点的通行形状。因此实现上默认不发送，只有用户显式选择档位才发送。若上游返回 400，请把该档位下架并在本文件记录日期。
2. **上下文窗口与输出上限**来自 models.dev，不是 LongCat 文档原文；两者都是本机预算，可在设置页按模型覆盖。
3. **缓存语义未知**：assumed TTL 5 分钟只用于本机 warmup 启发式与胶囊提示，从不进入线上请求。
4. **`LongCat-2.5` 声明支持视频输入**，DSH 侧没有视频通道，本线路只处理图片。
5. **Responses 端点未使用**：presets.go 把 Responses 与 Chat 指到同一个基址，但没有文档证明确切的 `/responses` 路径形状，故只用 Chat Completions。

## 4. 需要 Lead 收口的注册点

见汇报正文的文件 → 条目清单。

