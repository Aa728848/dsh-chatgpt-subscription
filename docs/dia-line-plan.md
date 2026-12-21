# Dia 线路方案与证据

状态：主机适配器、路由、共享与客户端注册已接入；离线类型检查、模型同步审计和定向测试通过。没有使用真实 Dia 账号、浏览器或网络完成在线验收。

## 现状

- 线路标识为 `dia`，路由前缀 `/dia/api`；提供设置卡、邮箱登录流程、额度卡片、会话额度适配、7 个静态兜底模型和主机生命周期接线。
- 主机只构造一个 `DiaTransport`，同时交给 `DiaAdapter`、`DiaQuotaManager` 和路由；聊天、额度与登录依赖的最后一跳共用真实 Chromium 传输，插件卸载时关闭自有浏览器实例。
- 静态目录只用于兜底，不代表当前账号获准使用全部模型；不存在 live listing 或在线可用性的承诺。

## 端点与协议

| 用途 | 端点 | 说明 |
| --- | --- | --- |
| 聊天 | `https://ai-service.diabrowser.engineering/claude/messages` | Anthropic Messages 私有传输；请求体经 Watchtower 加密，响应 SSE 事件解密后交给共享 Claude 流状态机 |
| 会话密钥 | `https://ai-service.diabrowser.engineering/key-exchange` | P-256 ECDH 协商，会话密钥仅驻留宿主内存；请求携带授权令牌与稳定设备签名 |
| 账号 | `https://account.diabrowser.engineering` | `/signin/method`、`/signin/initialAuth`、`/signin/refreshToken`、`/signin/logout` 等 |
| 额度 | `https://account.diabrowser.engineering/subscription/v2/usage` | POST 账号用量，解析 `trialLimit` 当前会话窗口 |

- 参考协议底层来自 `magpie-dia` 固定提交，保留 `/key-exchange`、加密上下文与 Watchtower AAD 的原样实现；不把静态常量或参考客户端行为当作厂商公开 API 文档。
- 参考客户端默认发送 `thinking: { type: "adaptive", display: "summarized" }` 与 `output_config.effort: "medium"`。这是参考默认，不是已确认的模型档位表或厂商公开默认；模型事实中的推理档位、默认档位、缓存与多模态等未公开字段均保持 `not-disclosed`。
- 7 个兜底 wireId：`claude-opus-5-5`、`claude-opus-5`、`claude-opus-4-8`、`claude-opus-4-6`、`claude-sonnet-5-5`、`claude-sonnet-5`、`claude-haiku-5-5`。上下文与输出预算取 `DIA_MODELS`；相同精确 Claude ID 已有全局能力分档，不重复登记，也不新增 open-models 画像。

## 认证与存储

- 邮箱两步 SSO：先取得跳转地址与 `state`，再提交邮箱回调输入；访问/刷新令牌、邮箱和账号 UUID 只保存于宿主。刷新必须携带设备签名，缺少签名会被上游拒绝。
- 凭据、设备身份和设置分别落盘于 `<DSH_HOME>/storages/dia-credentials.json`、`dia-device.json`、`dia-settings.json`；临时浏览器运行目录为 `<DSH_HOME>/storages/dia-runtime/`。Web DTO 不返回令牌、设备 seed 或签名。
- 每次安装生成一份稳定 Ed25519 设备种子、设备 ID 与遥测 ID；记录损坏时明确报错并拒绝静默换新身份。

## 额度

- 账号额度响应中的 `trialLimit.currentSession`（或候选 `session`）读取 `usageLimitUnits` 与 `usedUnits`；百分比单位与普通单位分开解析，保留重置时间和可选套餐名。
- 缺失、失败、错误响应或无效 `limit` 返回空窗口与错误态，不伪造 0%；完整使用与真实 0 使用量均可区分。额度仅在宿主内存按凭据指纹缓存 60 秒，登出或重新登录清空。
- 会话额度适配把有效 `used / limit` 窗口转为共享的剩余百分比，无有效窗口或错误时返回 `null`；设置卡仍展示原始 used/limit、单位和显示文本。

## 缓存与防封边界

- 私有传输没有公开提示词缓存契约；`prompt-cache-policy` 关闭缓存假设，`cache-liveness` 不凭 Claude 名称推断 TTL，模型事实的自动/显式缓存均为 `not-disclosed`。
- 仍保守把 `dia` 加入工具结果修剪、PTC SDK 时间线守卫与思考签名保护名单：改写历史工具结果可能破坏可能存在的服务端前缀或 Anthropic 私有的思考上下文，这一保护不等于已确认缓存支持。
- 最后一跳由真实本机 Chrome/Edge 发起；只接受回环 CDP 地址并校验进程归属，关闭自己启动的实例。找不到可用浏览器时拒绝退回裸 Node 发送。
- 上游 403/470 不自动重试（适配器重试策略 `maxRetries: 0`），并清除会话密钥缓存；按账户在内存冷却：403 为 180 秒，470 反滥用为 600 秒、判定封禁为 3600 秒，冷却期间不发送请求。

## 来源与许可

- 本地 `Dia.dll` 静态分析给出私有聊天、密钥交换、账号、额度和 Wire 形状；上游静态记录中的字符串偏移为 **131972048**。本轮未重新分析该二进制，也不把静态字符串等同于已验证的在线行为。
- 协议实现参考 [`magpie-dia` 固定提交 `326302454d200151783b81197190334bd65f01e5`](https://github.com/Zey0829/magpie-dia/tree/326302454d200151783b81197190334bd65f01e5)，MIT License，Copyright (c) 2026 Zey0829 and contributors。`src/host/providers/dia/vendor/` 保留完整 `LICENSE` 与版权头。
- 模型目录与参考默认值来源：[`src/constants.mjs`](https://github.com/Zey0829/magpie-dia/blob/326302454d200151783b81197190334bd65f01e5/src/constants.mjs) 与同提交 `src/client.mjs`。
- `NOTICE.md` 记录更上游的 `dia-bridge`、`dia2api` 等 MIT 来源；只复用任务限定的协议底层，不引入参考实现的插件、CLI 或 UI。
- Vendored Chromium 传输已按仓库清理规则移除对临时 profile 目录的递归删除，只保留具体临时文件的非递归清理，因此异常退出后可能留下 `dia-runtime` 下的临时目录，不能递归删除。

## 未验证在线行为

- 未在线验证邮箱 SSO 开始/回调/刷新、令牌有效期与刷新失败形态。
- 未在线验证 `/key-exchange`、真实聊天加解密、SSE 顺序、工具白名单/桥接与续轮、思考块兼容性。
- 未在线验证真实模型开放集合、上下文/输出预算、推理档位与默认、原生多模态或缓存行为；这些值只有静态兜底和参考证据。
- 未在线验证额度刷新、套餐/试用口径、重置时间或 Tasks 计费映射。
- 未在线验证 Chromium 最后一跳、真实浏览器发现、代理继承、403/470 分类、冷却时长或退出清理；只做了离线模拟与静态检查。

## 离线验证记录

- `npm run typecheck` 通过。
- `npm run check:models` 通过：55 条具体模型事实、237+31 个能力分档、148+19 个开源身份映射到 35 个画像、32 条受控线路同步。
- 定向 Vitest 共 13 个文件、287 项测试通过：Dia 的 crypto/mapper/quota/adapter/routes，模型注册同步与事实，客户端注册、俄语字典、会话额度、时间线守卫、工具结果修剪与延迟批修剪；旧代理迁移断言确认 31 条代理线路（含 Dia、不含 AWS Quick）。
- 完整离线套件通过：702 个文件通过、3 个跳过，10694 项测试通过、15 项跳过。未执行真实网络或 Dia。
