# 华为云 CodeArts（码道）线路设计与证据

## 1. 范围

本线路以 `codearts` 为 provider id，提供：浏览器 OAuth2 登录（PKCE + DPoP）、多账号加密池与自动 STS 续期、CodeArts 积分模型目录、OpenAI Chat Completions 兼容聊天、积分额度卡片、模型选择、上下文窗口覆盖和输入框配额徽标。

## 2. 上游事实与来源

| 事实 | 值 | 来源 |
| --- | --- | --- |
| 授权入口 | `https://codearts.huaweicloud.com/portal/authorize` | [dsh-codearts 1.4.18](https://github.com/elegant01/dsh-codearts) `src/oauth.ts`；[CodeArts2API](https://github.com/2951461586/CodeArts2API) README |
| OAuth client id | `codearts-agent` | 同上 |
| token 端点 | `https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens` | 同上 |
| 回调 | `http://127.0.0.1:<随机端口>/oauth/callback` | 同上；参考实现把回调路径写死为 `/oauth/callback` |
| 聊天端点 | `https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions` | dsh-codearts `src/upstream.ts`；CodeArts2API |
| 鉴权 | `x-auth-token` = STS security_token，临时 AK/SK 按华为云 `SDK-HMAC-SHA256` 签名 | dsh-codearts `src/signer.ts`、`src/upstream.ts` |
| 模型发现 | `/v1/model/builtin`（`Agent-Type: PromptCenter`），可辅以 agent-center 与福利网关 | dsh-codearts `src/upstream.ts`；[官方模型/自定义模型文档](https://support.huaweicloud.com/usermanual-codeartsdesktop/desktop_0012.html) |
| 思考档位 | `POST /v1/model/thinking-variants`，返回 `variants[model].strengths` | dsh-codearts 实测记录 |
| 额度 | `/snap-manager/v1/statistics/plugin` 的 `usageTotalPackageCredit` 指标 | dsh-codearts `src/credits.ts` |
| 公共接口边界 | 官方只公开自定义模型的 OpenAI Chat / Anthropic Messages 兼容格式；OAuth 与码道积分网关是桌面端/客户端协议 | [华为云自定义模型文档](https://support.huaweicloud.com/intl/zh-cn/usermanual-codeartsagent/codeartsagent_ug_0053.html) |

这些端点不是公开 API 契约。参考实现与实测记录只证明它们在对应客户端版本工作；上游变更时以数据面返回的错误为准。

## 3. 登录与凭据

1. 宿主生成一次性 PKCE verifier/challenge、DPoP P-256 私钥和本地回环端口，返回授权 URL 给设置卡。
2. 浏览器完成华为云登录，302 回本地 `/oauth/callback?code=...`；设置卡不自行处理 code，宿主在同进程完成交换。
3. token 响应包含 `credentials.security_token`、`credentials.access_key_id`、`credentials.secret_access_key`、`credentials.expiration` 与 `refresh_token`。refresh token 与 DPoP 私钥绑定，二者必须一起持久化。
4. 所有凭据按平台加密存储（Windows DPAPI / macOS Keychain / Linux Secret Service）。状态 DTO 不包含任何 token、AK/SK 或 DPoP 材料。
5. 到期前 5 分钟自动刷新；刷新失败按 408/429/5xx 可重试、其余 4xx 判定需要重新登录，不把一次网络抖动写成凭证失效。

实现位置：`src/host/providers/codearts/{oauth,dpop,signer,token-store,account-pool}.ts`。

## 4. 请求协议

- 请求体是 OpenAI Chat Completions 形状，但只发送网关白名单字段；`max_completion_tokens` 改写为 `max_tokens`，并按模型目录上限裁剪。
- `chat_id` 与 `prompt_cache_key` 由首条用户消息（以及是否带工具）派生为稳定 32 位小写十六进制；同一对话复用，会话增多时不会每个请求新开一个上游会话。
- 签名覆盖 `host`、`x-auth-token`、`x-security-token`、`x-ot-session-id`、`user-session-id`、payload hash 等；`Chat-Id`、`Session-Id` 在签名之后追加，不能被计入 SignedHeaders。
- `x-ot-session-id` 与 `user-session-id` 按账号凭据派生并稳定复用，不再随对话变化；上游按这个头计算每账号 3 个并发会话，若每个对话都新开 ID 会很快触发 `TM.00001041`。该错误归类为可重试的限流错误，并给出可读提示。
- SSE 支持标准 `choices[].delta.content` / `reasoning_content` / `tool_calls`、末尾 usage 帧和旧版累计全文帧。流结束必须有 `[DONE]` 或 finish_reason，否则按传输截断报错。
- assistant 历史可携带 `reasoning_content`：网关按 OpenAI Chat Completions 原样转发消息字段，该线路以 `marker` 方式承载「精简思考示范」。种子示范默认对 `deepseek-v4.1-flash` 开启，但只在 `max` 思考档位注入（high 等其他档位不注入）；其他 CodeArts 模型也可在设置页选中，并回放同一线路、同一模型自己的历史思考。跨线路或跨模型的思考不会混入，示范消息不参与 `chat_id` 推导。CodeArts2API 的请求转发路径不裁剪额外消息字段，但真实上游对历史思考的态度仍需账号实测。

## 5. 目录、额度与降级

- 模型目录优先级：登录账号的实时发现 > 本机快照 > 随包保守参数表。随包表只用于冷启动占位与补齐发现条目缺失的窗口/输出预算，不会把未发现的模型冒充为在线可用。
- 模型能力按目录字段投影；未知模型不继承任何思考档位或图片能力。
- 积分读取失败不阻断聊天。总量未知或为 0 时不画 0% 进度条；`quotaError` 只作为一句状态说明。
- 账号池复用 `AccountPoolCore`：主账号、顺序/轮询/粘性、429 冷却、401/403 需重新登录、删除与重新登录动作都走共享语义。

## 6. 已知边界 / 未实网验证

- 本环境没有华为云 CodeArts 账号，因此没有完成真实 OAuth、真实 STS 交换和真实聊天调用；离线测试覆盖请求结构、token 解析、签名结构、账户池解析、快照 codec、配额未知态和 SSE 映射。
- 授权页参数名（`theme`、`locale`、`uri_scheme`、`ticket_id`、`plugin-name`、`plugin-version`）来自参考实现；华为侧若调整，会表现为授权页无法回跳，而不是本地类型错误。
- `plugin-name` / `plugin-version` 头用于标识官方客户端形态；本线路只用于个人已授权的 CodeArts 会话，不绕过任何账号权益。
- 福利网关 `/api/v1/gateway/config` 在 2026-10 后可能整体下线；发现失败只影响额外免费模型，不影响内置积分模型目录。
- 模型参数上限来自参考实现的保守值；`deepseek-v4.1-flash` 裸别名按 131K 文本模型处理，1M 上下文与图像能力属于带日期的 `-1017`、`-1214` 等快照变体，由实时目录分别声明。若上游返回参数非法，使用者可在模型卡里覆盖上下文窗口，但不能保证上游接受任意值。

## 7. 验收命令

```bash
npx tsc -b --pretty false
npx tsc -p test/tsconfig.json --pretty false
npx vitest run test/providers/codearts
npm run build
```

完整测试基线（改动前）：568 个测试文件 / 8690 个通过，3 个文件 / 10 个测试跳过。

