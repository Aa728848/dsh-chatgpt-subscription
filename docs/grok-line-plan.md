# Grok 线路设计与证据

## 线路形态

- Provider id：`grok`，路由前缀 `/grok/api`。
- 凭据两种，互斥：
  - **Grok Build 订阅**（SuperGrok / X Premium+）：官方 OAuth 设备码登录，或只读导入本机 `~/.grok/auth.json`。
  - **xAI API Key**：使用公共 `api.x.ai` 计费，与订阅额度独立。
- 协议：按模型目录声明的 wire backend 选择 Responses 或 Chat Completions。Grok 4.6 / 4.5 默认走官方推荐的 **Responses**（工具调用、图片输入、`reasoning.effort`、`prompt_cache_key`），Chat Completions 作为 legacy 兼容回退。
- 目录：实时 `/v1/models` → 本机持久快照 → 随包 Grok Build 默认模型表。
- 额度：订阅模式尽力读取 Grok CLI 代理的 `/v1/billing?format=credits`；只有拿到 `creditUsagePercent` 才显示数字，失败或字段缺失显示“未知”，不把未知写成 0。API Key 模式不适用订阅额度。

## 已核对的官方常量

| 事实 | 值 | 来源 |
|---|---|---|
| OAuth issuer | `https://auth.x.ai` | xai-org/grok-build `xai-grok-login/src/config.rs`, `XAI_OAUTH2_ISSUER` |
| 默认 OAuth client id | `b1a00492-073a-47ea-816f-4c329264a828` | 同上，`GrokComConfig::default` |
| OAuth scopes | `openid profile email offline_access grok-cli:access api:access conversations:read/write workspaces:read/write` | 同上，`default_oauth2_scopes()` |
| 设备码授权 endpoint | `{issuer}/oauth2/device/code`，RFC 8628 轮询 | `xai-grok-login/src/device_code.rs` |
| Token endpoint | discovery 的 `token_endpoint` | `{issuer}/.well-known/openid-configuration`；CLI 使用标准 OIDC discovery |
| 凭据文件 | `~/.grok/auth.json`（`GROK_AUTH_PATH` 可覆盖） | `xai-grok-login/src/storage.rs` |
| 凭据字段 | `key`, `refresh_token`, `expires_at`, `oidc_issuer`, `oidc_client_id`, `email` | `xai-grok-login/src/model.rs`, `GrokAuth` |
| 订阅代理 | `https://cli-chat-proxy.grok.com/v1` | `xai-grok-env/src/lib.rs`, `PROD_CLI_CHAT_PROXY_BASE_URL` |
| 公共 API | `https://api.x.ai/v1` | 同上，`xai_api_base_url` |
| 订阅认证头 | `Authorization: Bearer …` + `X-XAI-Token-Auth: xai-grok-cli` | `xai-grok-login/src/grok_auth_credentials.rs` |
| 客户端版本/模型头 | `x-grok-client-version: 1.0.45`, `x-grok-model-override` | `xai-grok-version/Cargo.toml`，`xai-grok-sampler/src/client.rs`, `GrokRequestHeaders::apply` |
| 缓存亲和 | `x-grok-conv-id` | `xai-grok-sampler/src/client.rs`；公共文档同义 `prompt_cache_key` |
| 缓存命中字段 | `cached_tokens` | <https://docs.x.ai/developers/advanced-api-usage/prompt-caching/usage-and-pricing> |
| 自动前缀缓存与建议 | 每个会话固定一个 cache key，只追加历史 | <https://docs.x.ai/developers/advanced-api-usage/prompt-caching> |
| 订阅额度（非公开） | `GET /v1/billing?format=credits`，`config.creditUsagePercent` / `currentPeriod.end` | steipete/CodexBar `docs/grok.md`（社区逆向记录，非 xAI 公开文档） |
| 官方默认模型 | `grok-4.6`, `grok-4.5`；500k 上下文、reasoning efforts `low/medium/high` | xai-org/grok-build `xai-grok-models/default_models.json` |

## 扩展能力

- **多账号池**：复用 `AccountPoolCore`，保留旧单账号存储作为主账号镜像；新登录/导入/API Key 都进入池，状态 DTO 带账户摘要、主账号和轮换策略。
- **Grok Imagine**：`grok_imagine_image` 支持文生图、最多 5 张参考图编辑、n/宽高比/分辨率/质量；`grok_imagine_video` 支持文生视频、首帧图、时长/宽高比/分辨率，提交后轮询并把结果写入会话工作区。两者都受全局 `mediaTools` 开关控制。
- **浏览器 Cookie**：设置页粘贴 grok.com Cookie 头，安全存储；额度先走 CLI 代理，失败后带 OAuth token 调用 grok.com gRPC-web，仍失败再用 Cookie。Cookie 不参与推理。
- **团队额度**：auth.json 的 `principal_type`/`team_name` 进入账户摘要；gRPC-web 返回 `No personal team` 时保持未知并显示团队额度不可用。

## 实现决策

1. **设备码而不复刻 loopback**：设置页显示官方验证码和链接，宿主不自动再开一个授权页；登录态轮询到完成后立即写入加密存储。
2. **只读导入而不写外部 CLI**：`~/.grok/auth.json` 仅由本插件读取；刷新后的 token 只写自己的 DPAPI/Keychain/Secret Service 存储，绝不回写、删除官方文件。
3. **刷新提前 5 分钟**：与官方 CLI 的提前续期窗口一致；刷新失败但旧 token 未过期时继续使用，已过期才报凭据错误。
4. **缓存保护**：`x-grok-conv-id` 使用 DSH 会话 id；prompt-cache policy 标记 automatic / account 亲和 / 静态前缀 / hint；两个缓存守卫和工具结果裁剪跳过名单都包含 `grok`。
5. **模型选择三态**：`enabledModelIds = null` 表示未设置，`[]` 表示用户显式全关；随包兜底目录不被实时白名单过滤，避免冷启动整组消失。
6. **图片与工具**：声明支持图像的模型收到 `image_url`，其余模型得到文字占位；Responses 走标准 `function_call` / `function_call_output` 项，Chat 走标准 tool delta。
7. **连接测试跟真实协议**：设置卡“测试连接”按当前目录首模型的 `apiBackend` 发请求，不再用 legacy Chat 假装验证 Responses 路径。

## 风险与未验证

- 尚未用真实 SuperGrok / X Premium+ 账号完成生产端到端联调；设备码、刷新、订阅代理的首次实机验证仍需用户账号。
- 订阅代理的 `/v1/models`、Responses 与 Chat Completions 是否存在与公共 API 完全一致的字段，只按官方 CLI 源码和公共协议实现，未做真实响应抓取。
- Responses 尚未使用 `previous_response_id`，加密 reasoning 跨轮续传仍是后续项；当前保留文本 reasoning 统计，不伪造 reasoning 项。
- `/v1/billing?format=credits` 是 CLI 私有契约，不是公开文档 API；CodexBar 同源实现可作为参考，但上游调整字段时必须继续以“未知”降级，不能把缺失百分比当成 0。
- 额度只在用户点“刷新额度”或登录完成时读取；状态轮询不等待网络，避免把 60 秒轮询变成上游负载。
- 订阅 OAuth 的可用性受 xAI 自身账号策略影响；登录成功但推理 403 时，设置页仍可改用 xAI API Key。
- Imagine 图片/视频端点来自 xAI 公开 REST 参考；订阅代理是否按相同 entitlement 转发尚未实机验证，上游 403/402 时工具会明确失败而不是退回 API Key。
- 浏览器 Cookie 目前是手动粘贴 Cookie 头，不自动解密 Chrome/Edge 数据库；Cookie 仅作为额度回退，不参与推理。团队额度在 gRPC 返回 `No personal team` 时保持未知，不借用个人额度。
- 多账号池复用共享 `AccountPoolCore`，旧单账号通过 `legacyAccount`/`mirrorPrimary` 迁移；池文件首次写入后仍保留单账号镜像供旧路径读取，删除账号以池为准。
