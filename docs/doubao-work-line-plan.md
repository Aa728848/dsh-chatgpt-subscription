# 豆包工作线路计划与证据（`doubao-work`）

> 状态：线路已接入，本文是实现、证据与未验证边界的收口记录。整理日 2026-12-29；没有发送真实网络请求，不构成在线验收。
> 主协议是公开网页 HTTP + 原始 Cookie。桌面 CDP 只作协议、Cookie 和页面请求形状的佐证，不进入插件的运行时传输链路。

## 1. 证据来源与口径

| 记号 | 固定检查对象 | 主要用途 |
| --- | --- | --- |
| D | [yyydsz/doubao2api@2c2890a](https://github.com/yyydsz/doubao2api/tree/2c2890a371b400f8a50e8198ab11403cf8606aa5) | 网页聊天请求、查询参数、首轮压平、SSE 会话 id |
| M | [magpie-community/plugins@b177329](https://github.com/magpie-community/plugins/tree/b17732970d21c835ad887221418bc895521c0a79) 的 `packages/doubao-work` | 进程内 HTTP 重放、额度、签到、错误分类 |
| A | [aimod-cc/agent2api@ea45a84f](https://github.com/aimod-cc/agent2api/tree/ea45a84f8f46a11a1811a8cfd66745136d0041ec) | 严格 Cookie 校验、异步续流、SSE 受理边界 |
| S | [miaocell/magpie-doubao-work-auth@c48678a](https://github.com/miaocell/magpie-doubao-work-auth/tree/c48678acb256d1e6f7db332eb5d713a15a0bed87) | Work 菜单、流式块、用量与历史思考行为 |
| O | [使用工作任务模式](https://www.doubao.com/work/docs/zh-cn/articles/047323472965-work-task-mode) | 唯一的官方产品说明；页面更新时间 2026-12-11 |

下表的行号均指上述固定 commit。A 的 `.../wasm/` 是 `desktop-tauri/src-tauri/server/src/server/core/plugin_host/wasm/` 的缩写；其余仓库路径从仓库根写起。

本文严格区分四种口径：

- **官方事实**：O 页面直接写出的内容。
- **公开实现/公开实测**：D、M、A、S 的代码、测试夹具、README、PR 或 issue 中的观察；不是官方稳定 API 承诺，本仓库没有复测。
- **本仓库决定**：为了安全、复用和可维护性做的实现选择，不冒充上游事实。
- **未知**：没有可引用证据；保持关闭、标记未验证，或使用本地保守预算。

本地契约以 `src/shared/doubao-work-contracts.ts` 的 provider、路由、模型事实、签到、设置与状态 DTO 为准；上游路径、请求常量和本地超时在 `src/host/providers/doubao-work/types.ts`；目录、在线观察合并与快照编解码在 `src/host/providers/doubao-work/model-catalog.ts`；Cookie 边界与加密存储在 `src/host/providers/doubao-work/token-store.ts`。内部图片上传协议在 `src/host/providers/doubao-work/image-upload.ts`，聊天附件构造在 `mapper.ts`，真实账号探针在 `scripts/probes/probe-doubao-work-image.ts`。本文不靠易漂移的源码行号维持契约。

## 2. 上游协议证据

### 2.1 入口、查询、请求头与 Cookie

| 事实 | 值或语义 | 来源 | 口径 |
| --- | --- | --- | --- |
| 聊天入口 | `POST https://www.doubao.com/chat/completion`；公开实现据抓包构造请求 | D `internal/config/config.go:176-180`、`internal/doubao/doubao.go:109-453` | 公开实现 |
| 异步续流 | `POST /chat/async/chunk_stream`，请求体含 `task_id`；只有 `FETCH_STREAM.fetch_type=2` 才应打开，值来自 `fetch_key` | A `.../wasm/doubao_turn.rs:24-76`、`doubao_turn/receipt.rs:40-49` | 公开实现 |
| `/alice/*` 控制面 | `quota/summary/`、`action_bar_v3/brief_list`、`campaign/v3/detail/`、`campaign/landing/{get,checkin,report}`；Cookie 认证的 JSON，不是聊天 SSE | M `doubao.mjs:1113-1148,1241-1248,1486-1500`；`types.ts:30-36` | 公开实现 |
| 请求头 | `Content-Type: application/json`、`Accept: */*`、`agw-js-conv`、聊天侧 `last-event-id`/`x-flow-trace`、UA、Referer、`Cookie`，以及存在时的 `X-Tt-Passport-Csrf-Token` | D `internal/server/handler.go:774-796` | 公开实现 |
| 控制面请求头 | `accept: application/json, text/plain, */*`、`content-type`、`agw-js-conv: str`、`referer`、UA、Cookie；A 另带 `Origin`，M 的独立重放明确不带 `Origin`，并复制 UA-CH | M `doubao.mjs:1151-1209`；A `.../wasm/checkin_call/doubao_daily/credentials.rs:163-201` | 公开实现；差异未裁定 |
| 客户端查询 | D 的默认查询包含 `aid/real_aid=582478`、`channel=win`、`client_platform=pc_client`、`device_platform=desktop`、`pc_version/doubao_pc_version=2.30.1`、`runtime_version=3.37.4`、`version_code=20800` 等；完整冻结值见本地 `types.ts:67-88`，上游来源是 D `internal/config/config.go:235-244` | 同上 | 公开实现；版本值会漂移 |
| 每账号查询 | `device_id`、`fp`（优先 Cookie `s_v_web_id`）、`tea_uuid=device_id`、`web_id`、每次请求新的 `web_tab_id` | D `internal/server/handler.go:1319-1356` | 公开实现 |
| 查询的取用顺序 | 优先复制应用页面最近一次完整 `/alice/` 请求的 query，仅删除 `msToken`、`a_bogus`；缺少 `runtime_version` 等会让活动接口返回缩水结果。D 默认 aid、A 样本 `aid=1044603`、M 测试样本 `aid=497858`，说明 aid 随客户端上下文变化 | M `doubao.mjs:429-481`；A `.../wasm/checkin_call/doubao_daily/credentials.rs:163-187`；M `doubao-work.test.mjs:1545-1553` | 公开实现/公开实测 |
| Cookie 形状 | 聊天使用原始完整 Cookie；A 要求 `sessionid` 或 `sessionid_ss` 至少一个，并过滤为 `doubao.com`、`.doubao.com`、路径 `/` 的未过期项；最多 512 项、请求 Cookie 头最多 64 KiB | D `internal/config/config.go:13-22`；A `.../wasm/checkin_call/doubao_daily/credentials.rs:29-45,215-260`；M `doubao.mjs:1086-1111` | 公开实现；上限是参考实现校验，不是官方公布的配额 |
| 会话失效 | HTTP 401/403，或 HTTP 200 但 JSON `code=710012001` | M `doubao.mjs:1106-1111`；A `.../wasm/conversation/http_rejection.rs:67-97` | 公开实现 |
| 签名字段 | D 默认 `a_bogus` 为空；配置固定值或外部 signer 才追加。不能据此断言所有客户端或所有时段都免签 | D `internal/config/config.go:74-78`、`internal/server/handler.go:1358-1371` | 公开实现，无在线确认 |

**Cookie 语义的关键限制：**M 观察到其 25 项 Cookie 罐只留 `sessionid` 仍能调用额度与签到，但该结果只覆盖 `/alice/`，不能外推到 `/chat/completion`（M `doubao.mjs:1086-1111`）。因此导入时保留全部合法 Cookie 对；`passport_csrf_token` 只在存在时作为 CSRF 头，`s_v_web_id` 只作为 `fp`，二者是否为服务端必需项均未知。

### 2.2 请求体与会话

| 事实 | 语义 | 来源 | 口径 |
| --- | --- | --- | --- |
| 单条消息 | `messages` 只放本轮一条消息，文本在一个 `block_type=10000` 的 `text_block.text` 中；system/developer 不是独立上游角色 | D `internal/doubao/doubao.go:137-155,190-200,240-273,805-889` | 公开实现 |
| 会话 id | 从 `SSE_ACK.ack_client_meta.conversation_id` 取服务端会话 id；缺失或中途变化在 A 中被视为协议错误 | D `internal/doubao/doubao.go:7,560-565`；A `doubao_turn/receipt.rs:24-39` | 公开实现 |
| 首轮/换会话 | 只有 `conversation_id` 为空且启用压平时才把历史和 system 注入文本；每次请求仍生成新的本地会话/消息 id。后续只发送当前增量 | D `internal/doubao/doubao.go:190-200,240-262`；A `doubao_turn/receipt.rs:24-39` | 公开实现 |
| 工作模式常量 | `agent_mode=1`、`conversation_mode=2`、`mode_id=3`、`deep_think=10001`；`reasoning_effort` 在 `model_config` 是整数、在 `conversation_init_ext` 和 `aggregate_params` 是字符串；`conversation_init_option` 在 `option` 是对象、在 `ext` 是 JSON 字符串 | D `internal/doubao/doubao.go:276-452`；冻结值 `types.ts:98-102` | 公开实现 |
| 工具 | 没有原生 function calling 契约；公开实现把工具定义与调用约定注入提示词。D 在新建会话时注入工具提示，并提示不要使用豆包自带沙箱/文件工具 | D `internal/doubao/doubao.go:202-238`；S `lib/protocol.mjs:1-12` | 公开实现 |
| 首轮历史预算（参考实现） | D 默认 24,000 runes；逐角色截断为约 tool 2,000 / assistant 3,000 / user 4,000 字符（≤12k 时减半），优先保留最近轮次；502/504 降级重试收紧到 10,000 runes | D `internal/doubao/doubao.go:102-106,801-889` | 公开实现；**不是上游硬限制** |

这解释了为什么线路必须自己保存完整对话，而不能把上游 `conversation_id` 当成唯一历史。上游只接受一条文本消息；新会话、换账号或服务端会话不可用时，需要由本地把 system、历史、工具结果重新投影成一段文本。

### 2.3 流式响应、思考与用量

| 事实 | 语义 | 来源 | 口径 |
| --- | --- | --- | --- |
| 事件和块 | 公开实现覆盖 `FULL_MSG_NOTIFY`、`STREAM_MSG_NOTIFY`、`STREAM_CHUNK`、`CHUNK_DELTA`；文本块 `block_type=10000`，思考块 `block_type=10040` | S `lib/stream.mjs:10-11,134-236`；冻结值 `types.ts:104-117` | 公开实现 |
| 增量合并 | `patch_type` 1 追加、2 替换、3 删除；父块是思考块时，子块也归入思考；不能把全文快照与增量重复累计 | S `lib/stream.mjs:134-236`、`:174-186` | 公开实现 |
| 正常结束 | 完整回答需要 `fetch_type=2` 对应的续流结束，以及 `SSE_REPLY_END.end_type=3`；只有思考、提前结束或空正文都不是成功回答 | A `doubao_turn/receipt.rs:24-50`；S `lib/stream.mjs:134-236` | 公开实现 |
| 错误/拒单 | HTTP 200 也可能是 JSON 拒单；`STREAM_ERROR`、`gateway-error`、错误字段或非零错误码必须失败。A 在 `SSE_ACK` 前允许观察拒单，收到受理信号后不再当可重试请求 | A `.../wasm/conversation/http_rejection.rs:67-97,820-828`；S `lib/stream.mjs:134-236` | 公开实现 |
| 用量 | 公开实现从 `context_window_usage` 取提示侧计数；输出侧按字符估算，无可靠的上游 completion token 字段，也没有 `cached_tokens` | S `lib/stream.mjs:207-218`、`lib/chat.mjs:564-625`、README 的缓存说明 | 公开实测 |
| 历史思考回放 | 请求归一化只保留 role/content/images/tool_calls/tool_call_id，丢弃 `reasoning_content`；后续轮不发送历史思考 | S `lib/protocol.mjs:211-243,246-294` | 公开实现 |
| gzip/zstd | 对公开实现文档和代码的检索没有发现自定义 `gzip`、`zstd`、`Accept-Encoding` 或 `Content-Encoding` 协议实现；没有上游契约证据 | 公开仓库检索；本仓库没有复测 | 证据缺失，不能推断支持 |

流式解析是状态机，不是按行拼接文本：要分别跟踪根流和 `fetch_key` 任务、快照与增量、父块归属、结束标志和错误状态。S 的协议证据来自逆向实现的测试夹具；本仓库没有用真实账号验证过当前线上事件序列。

### 2.4 控制面：模型菜单、额度与签到

| 事实 | 语义 | 来源 | 口径 |
| --- | --- | --- | --- |
| 模型菜单 | `POST /alice/slot/action_bar_v3/brief_list`，请求体含 `bot_id` 和 `language_code: zh`；从 `deep-thinking` 入口的 `active_switch_conf.menu_conf_v2` 读取菜单。`bot_id` 缺失会得到 `710010202` | M `doubao.mjs:1481-1500`；冻结值 `types.ts:38-43` | 公开实现 |
| 额度 | `quota/summary/` 返回多个可贡献额度的 section，不能只读 `window_limit_section`；还可能是 `enterprise_window_limit_section`、`incentive_quota_section` 或后续新键。窗口有 `used_percent`、`usage_exhausted`、可选 `used_amount/total_amount`、开始/结束时间 | M `doubao.mjs:1516-1565` | 公开实现/公开实测 |
| 签到入口 | 每日签到属于 `pc_incentive_task_mvp_v3` 的 `daily_signin`；不同账号也可能只得到成长活动 landing 页，且没有补签。详情、landing 读取、按下签到、报告是不同调用 | M `doubao.mjs:1224-1255,1386-1419`；`types.ts:31-43` | 公开实现/公开实测 |
| 签到结果 | `checked_in`、`idempotent=true`、`continuous_days`、`reward_amount` 可区分已签到/本次领取；`reward_status=4` 表示已签到但奖励失败，不能显示为领取成功 | M `doubao.mjs:1406-1419` | 公开实测 |
| 错误分类 | `710012001` 是登录过期；`710010702` 既可能是缺页面查询，也可能是服务端系统错误，不能一概归因于 Cookie；`710010202` 是 `brief_list` 缺 `bot_id` 的参考错误 | M `doubao.mjs:374-377,1288-1316,1481-1484,1106-1111` | 公开实现/公开实测 |
| 本地时限 | 聊天总时限 300 秒、流空闲 120 秒、控制面 20 秒、单次签到调用 15 秒、报告宽限 2 秒、额度缓存 2 分钟 | 本地冻结常量 `types.ts:119-126`；M `doubao.mjs:1344-1350` 提供签到参考 | 本仓库决定；不是上游限制 |

### 2.5 图片上传（内部实验证据，生产关闭）

- **入口不一致。** 官方网页抓取走 `/samantha/chat/completion`，当前线路仍固定请求 `/chat/completion`。图片上传四步按公开实现与网页抓包构造；把 `10052` 附件块发到当前入口的配对关系没有 live 验证。
- **四步协议。** 同账号调用 Cookie 认证的 `POST /alice/resource/prepare_upload`；随后用返回的短期 STS 凭证，以 SigV4 调用 `ApplyImageUpload`，向返回的 TOS 节点上传原始字节（带 `Content-CRC32`），再以 SigV4 `CommitImageUpload` 提交。只接受 `UriStatus=2000` 且非空的 `Uri`；Cookie 不发往动态上传节点。
- **动态主机的 DNS 固定。** 每个动态上传 origin 在请求前先解析，并要求每个地址都通过严格公网校验；空 DNS、私网/回环、代理 fake-IP、ULA 和混合公网/非公网结果都在连接前拒绝，响应若要求重定向也不会跟随。默认走独立 undici `Agent` 与固定 `lookup`，连接只落到本次已验证地址，不经过会二次解析的全局 `fetch`；TLS SNI 和 `Host` 仍使用原 URL hostname。同一上传内按 origin 缓存解析结果，所以 Apply 与 Commit 复用 ImageX 的第一次解析，后续 DNS 变化不会触发重解析。
- **错误与换号边界。** prepare 与 Apply 的认证失败（401/403 或登录失效码）和 429 分别保留 `AUTH` / `RATE_LIMIT`，并保留可用的 `status` 与等待值；显式 `0` 用独立标记保留，不写入共享错误字段。图片阶段只有这些返回会进入换号，整个请求仍至多换号一次，换号后按新账号重新上传。Apply 传输失败不重试。TOS 与 Commit 的传输异常、非预期响应、缺失结果、顶层业务错误或 `ResponseMetadata.Error` 都统一为不可重试的 `PROVIDER_ERROR`，不会再次 TOS/Commit，也不降级纯文本。上传边界重建错误，只保留安全白名单消息、错误码和必要状态字段，移除 `cause`、上游原话及自定义附加字段，不得带出 Cookie、STS 或签名。
- **`scene_id` 冲突。** 当前固定请求 `tenant_id=5`、`scene_id=4`、`resource_type=2`。公开图片实现多用 `4`，但另有对豆包网页的观察称豆包应发 `5`、发 `4` 会得到 `710010703`。该冲突尚未消歧，不能只凭离线 fixture 认定参数正确。
- **附件块顺序。** 线路在单条消息中先放 `10000` 文本块，再放携带图片 `type=1` 的 `10052` 附件块；离线测试锁定了这个本地形状。公开图片协议的另一种写法把图片作为文本之前的独立消息；何种顺序或分条方式被当前入口接受仍未 live 验证。
- **随机四象限探针门槛。** 专用账号设置 `DOUBAO_WORK_IMAGE_PROBE_COOKIE`、`DOUBAO_WORK_IMAGE_PROBE_DEVICE_ID` 并显式执行 `--live`；默认使用 `doubao-2-1-pro` 与 256×256 PNG，每次从红、绿、蓝、白、黑、黄、橙、紫八色中随机抽取四种不同颜色并随机布局到四个象限。上传必须返回非空附件 URI，聊天必须正常结束，回答还必须只由四个可解析的颜色名构成并与本次布局严格匹配：顺序固定为左上、右上、左下、右下，额外或重复颜色、否定句、解释、未知词、错序和缺失都失败。任一门槛失败即为未通过，不自动重试或换模型/端点。
- **探针观测边界。** 探针调用与生产相同的上传客户端和固定传输，但 `observations` 只包装固定 `fetchFn`，因此直接记录的是 prepare、聊天与实际发生的续流；Apply、TOS、Commit 的成功由上传正常返回且 URI 非空这一门槛间接确认，不会作为独立请求出现在观测列表中。不能把未列出这三步写成对动态节点的逐项 HTTP 观测。

## 3. 实现决定

### 3.1 传输与账号池

- **不把 CDP 当传输层。** 运行时只走原始 HTTP + Cookie；不启动/连接桌面应用，不依赖浏览器自动化。CDP 能证明的是页面请求形状，而不是可以长期使用的接口承诺。
- **没有发现公开的登录、刷新 Token 或签名服务协议。** 所以只支持用户导入、更新 Cookie；过期后要求重新导入，不构造 refresh 循环。Cookie 原文、解析对、指纹和由其生成的头只留在宿主侧，不进入 DTO、日志或错误消息。
- **本机浏览器导入是显式、受控的凭据入口。** 只支持 Windows 的 Chrome 与 Edge，宿主只枚举其固定根目录下的 `Default` 与 `Profile N`，并生成不编码路径的候选 ID；HTTP 扫描只返回候选元数据，确认时只接收该 ID 并重新扫描。候选扫描只读查询域名、Cookie 名称和有效期，并检查 Local State 路径；不读取 Cookie 明文、完整密文或 DPAPI 密钥。确认后才读取完整行。SQLite 始终只读，只筛选 `doubao.com`、`.doubao.com`、`www.doubao.com` 中 `path='/'` 且未过期的 Cookie（`expires_utc=0` 的会话 Cookie 保留），并要求存在非空 `sessionid` 或 `sessionid_ss`。只支持明文及 AES-256-GCM 的 v10/v11；数据库 v24 及以上严格验证并移除 `SHA256(host_key)` 前缀，域名哈希不匹配即拒绝。v20 App-Bound、未知前缀、缺少密钥、解密失败、数据库锁定或不可读都会明确返回不可导入，不绕过浏览器保护，也不尝试降级解密。当前用户通过 DPAPI CurrentUser 解密 Local State：密文只从 stdin 交给固定 `SystemRoot` 下的 PowerShell，明文只从 stdout 返回；响应和错误不含路径、Cookie 值、密钥或底层解密内容。数据库锁定时提示关闭浏览器后重试。账号持久化是确认路由的提交点；其后的号池同步或状态读取失败仍返回 `imported=true`，不得误报导入失败。设置页在确认成功后重载状态并自动请求一次官方账号菜单刷新，失败时保留账号并显示独立错误，不回滚导入。手动粘贴导入仍需再显式刷新。
- **导入与替换分开。** 导入接受裸 Cookie、`Cookie:` 请求头、单个 JSON 账号、数组或 `{accounts:[...]}`；每批最多 100 个账号。Cookie 必须含非空 `sessionid` 或 `sessionid_ss`，并保留全部合法 Cookie 对。重复导入同一 Cookie 只刷新元数据并保留账号 UUID；“替换 Cookie”只更新所选账号的凭据，不换账号 id；新 Cookie 变化时会清除该账号的失效标记与冷却，让它重新参与调度。
- **复用共享 `AccountPoolCore` 和平台/DSH 加密凭据存储。** 冻结的导入上限是每账号 512 个 Cookie 项、64 KiB Cookie 头、512 KiB 导入输入、单批 100 项、最多 200 账号；这些是本线路的本地安全边界，不是已证实的上游配额。
- **账号 id 是不可变 UUID。** 首次导入后 Cookie 轮换只更新凭据，不换账号 id；去重只使用瞬时指纹，不把 Cookie 哈希当账号身份。每个账号保留稳定 `device_id/web_id`，`web_tab_id` 每请求新生成。
- **一次请求只绑定一个账号。** 进入聊天前，图片阶段只有 prepare/Apply 返回的认证失败或明确 429 才允许标记账号并换号；聊天阶段仍只在首个响应流尚未打开时对认证失败或 429 换号。整个请求合计至多换号一次；换号后图片按新账号重新上传，并重新构建请求和压平完整本地历史。响应流一旦打开，或已输出正文、思考、工具调用后，不再透明换号重放，避免重复生成和重复扣额度。实现不跟踪或持久化上游 `conversation_id`，也不以 `SSE_ACK` 作为换号边界。
- **429 等待时间按证据读取。** 聊天与图片 prepare/Apply 都优先解析响应体 `error.failure.providerRetryAfterMs`（毫秒）；该值缺失时回退响应头 `Retry-After`（秒数或 HTTP 日期），两者都缺失时冷却 60 秒；显式 `0` 按共享号池下限冷却 10 秒。替换 Cookie 后，旧凭据的在途租约不能写入新凭据的失效或冷却状态。只有上述安全阶段（图片 prepare/Apply 或聊天首个响应流打开前）的 429 参与换号，续流或已输出后的失败原样报告。
- **认证失败与会话错误分开。** 只有 prepare/Apply 或聊天返回的 401/403/`710012001` 可将账号标为需重新认证；`710010702` 等系统/查询错误不自动撤销账号；`710010202` 是请求构造错误。不得因一次正常拒单清空整个池。
- **账号轮换和冷却复用共享账号池。** 额度刷新、模型菜单读取和签到是账号辅助操作，不占用聊天换号槽位，也不得改变另一个正在进行聊天请求的账号/会话绑定。
- **聊天并发由本线路按 Cookie 作用域管理。** 只有 `POST /chat/completion` 进入本线路的临时作用域门控：同一 Cookie 串行排队，不同 Cookie 并行；控制面请求旁路，不占聊天槽位。临时作用域在进入诊断层和网络前移除，不上送也不入日志。共享 `model-request-control` 只保留通用受控线路登记与闸门，不再识别本线路请求或凭据，也没有线路专属分支。

### 3.2 会话、上下文与压缩

- **本地对话是唯一事实源。** 每次请求都创建新的上游会话，`conversation_id` 保持为空；实现不读取、保存或跨轮复用上游会话 id。账号切换、模型切换、工具目录变化和本地压缩因此不会串到旧远端会话。
- **每轮压平完整本地投影。** system/developer、历史 user/assistant/tool 和本地工具约定按清晰的角色标签合成一个 `text_block`；标签只是本地约定。最近一轮、当前工具结果和错误不得在裁剪中丢失。单个回答内部的 `fetch_type=2` 续流仍属于同一请求，不等于跨轮会话复用。
- **首轮历史不能只靠 token 预算。** 同时执行两道上限：共享压缩预算（按模型有效上下文并扣除本地输出预留），以及公开项目报告的单条文本字符安全线。S 观察到单条 `text_block` 约在 262,144 字符处触顶，本地安全线约为 240,000 字符（不是 token，且本项目未复测）。system、工具提示和历史都计入，不能像参考实现那样把 system 永久豁免在总预算外。
- **输出按本地预留处理。** 所有目录项统一预留 32,768 token；不发送 `max_tokens`，因为上游没有公开的该字段契约。它可以成为本地截断/预留或提示词约定，但不得写入模型事实为“上游最大输出”。
- **压缩只改下一次上游请求投影。** 因为每轮都是新远端会话，不存在远端私存历史与本地压缩历史分叉；压缩不删除本地可恢复的原始对话。
- **参考实现的 24,000/10,000 runes 不照抄。** D 的预算为规避其观察到的 OpenResty 502，且其 system 仍可突破总预算；它是实现启发，不是协议限制。本线路使用共享压缩器，只有统一的字符上限是线路级最后一道保险。
- **普通 5xx/传输失败不换号。** 这类错误可能来自长度或共享网关故障；线路不会用另一个账号掩盖它。响应流打开后的失败按当前轮失败处理。

### 3.3 流式映射与能力边界

- **按事件重建块。** 区分全文快照与增量，严格应用追加/替换/删除，父思考块的子块归入思考；不能把同一片段重复转发给客户端。
- **完成判定。** 只有在根流和所有已打开续流任务都收到 `end_type=3`，且存在非空正文答案或已解析出的工具调用时，才报告正常完成；仅有思考、提前 EOF、空正文、错误事件、网关错误或非零业务码都失败。续流只跟 `fetch_type=2` 的 `fetch_key`，不递归跟随任意任务 id。
- **只在响应打开前换号。** 首个聊天响应返回非 2xx 或非 SSE 的纯 JSON 拒单时，认证失败/429 可进行限定的一次账号轮换；响应流打开后或已向客户端输出任何片段，失败只能原样报出。
- **思考可流式展示，但不可历史回放。** `block_type=10040` 及其子块映射到 `reasoning_content`；请求侧忽略历史 `reasoning_content`，压缩/压平时也不拼接旧思考。即使未来观察到上游接受传回，在取得验证前 `historicalReasoningReplay` 也固定为关闭。
- **用量诚实展示。** 上游 `context_window_usage` 只能当提示侧参考，输出 token 按本地估算并标注；缺失为未知，不显示为 0。没有上游缓存命中计数，不能从估算比例生成“缓存命中率”。
- **gzip/zstd 不启用、不宣传。** 不发送自定义 `Accept-Encoding`，不写自定义解码分支，也不把宿主运行时的透明解压记作线路能力；若将来要声明支持，必须有当前上游的响应头和实际样本。
- **工具是文本桥，不是原生 function calling。** 线路把工具目录和调用约定写入提示词，只解析完整、已声明名称的 JSON 工具调用；工具正文与调用不会因流式分块丢失。`supportsTools` 仍为 false，`toolCalling` 为 `prompt-simulated`，不声明结构化输出，也不假定可关闭思考。
- **图片上传仅内部 opt-in，生产默认不开放。** 生产构造不传 `DoubaoWorkAdapterOptions.enableImageUpload`，目录继续只广告文本；关闭时含图请求仍在本地拒绝。显式打开才广告 `text,image`，且先把内联、附件引用和嵌套工具结果图片解析为 PNG/JPEG/WebP，并校验 20 MiB、16384 单边和预算，再取号；每个租约内逐张上传，上传完成后才用该账号 URI 构建请求，认证/限流换号会重新上传，其他上传失败立即失败，不重试、不降级纯文本。原生输入模态仍是未披露，不能把“文本可用”写成“上游只支持文本”的官方事实。

### 3.4 额度、签到与界面

- **额度如实表示。** `quotaSupported=true` 只表示本线路会尝试读取 HTTP 额度，不保证每次都有；读取失败或尚未读取要显示未知/错误，不能画 0%。合并所有带 `window_limit_groups` 的 section，保留 section 来源和套餐名，窗口缺金额时不要猜金额。
- **额度缓存按账号、受运行时 TTL 约束，并同步显示状态。** 状态只读取当前账号在 2 分钟 TTL 内缓存的额度，过期即视为未知，不再保存会随 Cookie 轮换失效的“上次刷新账号”指针。状态分别暴露刷新中（`quotaRefreshing`）与读取错误（`quotaError`）；手动刷新同一时间只执行一次，失败会显示错误且不会误删仍有效的缓存。账号替换会中止在途读取并更新修订号，旧 Cookie 的结果不能写回缓存。
- **签到是显式状态变更。** 复用共享账号卡和签到 UI；自动签到默认关闭。定时任务只在设置开启后运行，“立即签到”可显式执行一次。
- **签到结果四态。** `claimed`（本次领取）、`done`（已签到/幂等）、`inactive`（账号确实没有被提供该活动）、`failed`。`reward_status=4` 显示“已签到但奖励失败”，不显示领取金额；报告调用失败不能推翻已成功落地的签到。
- **不凭一次不完整查询报 inactive。** 没有页面自带的完整 query 时，活动接口可能返回缩水列表。当前集成使用冻结的默认 query，未提供“页面完整控制查询”标记；因此没有入口时返回 `failed`/未确认，不会把账号误报成 `inactive`。只有完整请求下明确没有入口，才允许 `inactive`。
- **签到超时/结果不明不自动重发。** 下一次只允许重新读取详情来判定是否已经签到；不能因超时立即重试或换账号尝试，不能承诺上游的幂等性。
- **复用 UI，不复制卡片。** 宿主侧复用 `src/host/common/account-pool.ts`、`scoped-catalog-manager.ts`、平台凭据存储和 `src/host/providers/_shared/daily-checkin.ts` 等；客户端复用 `AccountPoolSection.tsx`、`ModelChecklist.tsx`、`ContextWindowEditor.tsx`、`ComposerQuotaBadge.tsx` 与 `useSubscriptionPoolSection.ts`。保留 `enabledModelIds` 的 `null`（全部）与 `[]`（显式全关）三态，以及账号来源只能显示 `cookie`。

## 4. 模型目录与上下文/输出预算

### 4.1 官方事实与目录边界

O 只列出“自动、豆包 2.1 Lite、豆包 2.1 Pro”，说明“自动”按任务匹配模型与推理强度，推理强度为低/中/高三档，并允许企业配置更多模型。O **没有**给出任何模型的上下文长度、最大输出、原生工具调用、输入模态或缓存上限；截至 2026-12-29 直接核对时，`上下文长度`、`上下文窗口`、`256K`、`300K`、`1m` 均未出现在该页。方舟或其他厂商 API 的 1024K 等规格是其他产品的参数，没有证据表明工作菜单标签精确映射到那些 API 型号，不能拿来补成豆包工作的默认值或上限。因此这些字段只能是公开实现的观察、第三方菜单快照、本仓库的保守预算，或未知。

M/S 的菜单与测试样本还表明：菜单随账号类型和配置变化。当前随包的 9 条非自动具体型号基线来自 S 仓库 [models.mjs](https://github.com/miaocell/magpie-doubao-work-auth/blob/c48678acb256d1e6f7db332eb5d713a15a0bed87/lib/models.mjs) 的离线兜底表；该项目说明这些值来自其账号观察，并不是豆包官方清单。`auto` 的 128,000 和没有窗口值的未知行是本仓库的本地保守预算。冻结目录采用“在线菜单 ∪ 基线”的按精确 `wireId` 合并，避免短菜单把基线从设置页抹掉；这不是宣称每个账号都一定有资格使用所有基线，也不能把保留的第三方基线随合并结果改称官方值。

本仓库要求逐行区分四类上下文来源，不能只靠目录级来源推断：

- **官方实时菜单**：当前账号在本次成功刷新中由 `brief_list` 响应给出的值；协议来自公开实现，不是官方公开稳定 API。
- **已保存菜单**：上次成功刷新后持久化的账号菜单值，不代表本次实时结果。
- **第三方菜单快照**：随包冷启动基线和在线合并时保留的第三方公开项目观测，例如上述 S 的离线兜底表；非官方。
- **本地保守预算**：自动路由、未知型号或菜单没有提供窗口值的行使用；128,000 是本地非官方值，也不是上游上限。

**当前实现缺口：**共享契约的 `DoubaoWorkContextEvidence` 仍只有 `menu-snapshot | local-budget`，无法区分实时菜单、保存菜单与第三方基线；目录只有全局 `source: live | snapshot | bundled`，只要有一条实时菜单就把并集整体标成 `live`，并把合并结果整体写回快照。设置页虽然已有四个来源标签，但仍由全局目录来源加两值证据推导：全局为 `live` 时，未出现在本次菜单中而保留下来的第三方 bundled 行也会被显示为“官方菜单”，因此标签还不能替代逐行来源存储。现状不能完成上面的四类口径；在合同、快照和界面逐行保留来源之前，不得把整个目录或保留的基线称为“官方实时值”。

### 4.2 冻结目录

下表前 9 项是 bundled 基线；后 7 项是已知但依赖菜单/账号的可选行，不会仅因写在本表就出现在设置页。`L3` 表示 low/medium/high 默认 high，`STD5` 表示 low/medium/high/xhigh/max 默认 high，`GLM3` 表示 low/high/max 默认 high。

| 目录 ID | `wireId` | 默认上下文 → 最大上下文 | 推理档位 | 建议能力三档 | 冷启动上下文来源 |
| --- | --- | --- | --- | --- | --- |
| `auto` | `9` | 128,000，本地保守值 | 无固定档位；动态路由 | 无，走通用路径 | 本地保守预算 |
| `seed-lite-7b` | `seed-lite-7b` | 256,000 | L3 | lightweight | 第三方菜单快照 |
| `deepseek-v4-1-flash` | `person-deepseek-v4-1-flash-261017` | 256,000 → 1,000,000* | STD5 | standard | 第三方菜单快照 |
| `kimi-k3-1-pro` | `person-kimi-k3-1-pro-261111` | 256,000 → 1,000,000* | STD5 | standard | 第三方菜单快照 |
| `kimi-k3-1-pro-highspeed` | `person-kimi-k3-1-pro-highspeed-261111` | 256,000 → 1,000,000* | STD5 | standard | 第三方菜单快照 |
| `kimi-k3` | `person-kimi-k3-261111` | 256,000 → 1,000,000* | STD5 | standard | 第三方菜单快照 |
| `glm-5-3` | `person-glm-5-3-261111` | 256,000 → 1,000,000* | GLM3 | standard | 第三方菜单快照 |
| `glm-5-3-flash` | `person-glm-5-3-flash-261111` | 256,000 → 1,000,000* | GLM3 | lightweight | 第三方菜单快照 |
| `deepseek-v4-pro-ga` | `person-deepseek-v4-pro-ga-260813` | 256,000 → 1,000,000* | STD5 | standard | 第三方菜单快照 |

| 可选目录 ID | `wireId` | 默认上下文 → 最大上下文 | 推理档位 | 可见条件 | 建议能力三档 | 冷启动上下文来源 |
| --- | --- | --- | --- | --- | --- | --- |
| `doubao-2-1-pro` | `5` | 256,000 | L3（官方确认三档） | 菜单要求升级时跳过（`subscribe_config.need_upgrade`） | standard | 第三方菜单快照（官方只确认名称与定位） |
| `glm-5-4` | `person-glm-5-4` | 256,000 → 1,000,000* | 未知 | live/snapshot 发现 | standard | 第三方菜单快照 |
| `qwen4-max` | `person-qwen4-max` | 256,000 → 1,000,000* | 未知 | live/snapshot 发现 | standard | 第三方菜单快照 |
| `qwen3-8-max` | `person-qwen3-8-max` | 256,000 → 300,000 | 未知 | live/snapshot 发现 | standard | 第三方菜单快照 |
| `mimo-v2-6-flash` | `person-mimo-v2-6-flash` | 256,000 → 1,000,000* | 未知 | live/snapshot 发现 | lightweight | 第三方菜单快照 |
| `mimo-v2-6-pro` | `person-mimo-v2-6-pro` | 256,000 → 300,000 | 未知 | live/snapshot 发现 | standard | 第三方菜单快照 |
| `minimax-m4` | `person-minimax-m4` | 128,000 本地保守值 | 未知 | live/snapshot 发现 | standard | 本地保守预算 |

`*` 这些行在第三方菜单快照中列出 `256k/300k/1m`，但默认键仍是 `256k`；这里的数值来源是公开项目观察，不是豆包工作官方规格。只有有效上下文超过 300,000 时，请求才带 `model_config.memory_profile_key: "1m"`；设置为 256,000 或 300,000 不发送该 profile，也不声明 1M。冻结目录对 1M 行的默认值仍是 256,000。`model_config.memory_profile_key` 与 `model_extra_params.total_window_size` 是不同字段；PR #35 的样本在菜单默认 `256k` 时仍看到 `total_window_size=300000`，因此该数值不能单独证明 1M。PR #35 只对同名 WorkBuddy 路由做过端到端验证，对豆包工作只有菜单声明和参数构造证据。第三方上下文观察见 S 的 [模型菜单](https://github.com/miaocell/magpie-doubao-work-auth/blob/c48678acb256d1e6f7db332eb5d713a15a0bed87/lib/models.mjs#L125-L140)、[1M 表](https://github.com/miaocell/magpie-doubao-work-auth/blob/c48678acb256d1e6f7db332eb5d713a15a0bed87/lib/models.mjs#L101-L119) 与 [PR #35](https://github.com/miaocell/magpie-doubao-work-auth/pull/35)。

在线菜单通过已证实的 `POST /alice/slot/action_bar_v3/brief_list` 控制协议读取，只解析 `data.entry_list` → `deep-thinking` → `active_switch_conf.menu_conf_v2` → office 模式中的显式字段，并只从 `context_length_config` 解析 `256k`、`300k`、`1m` 选项与默认键；普通表单窗口字段不会被猜成 1M。菜单给出的 `model_extra_params` 原样保留并随请求发送，本地预算不会伪造该字段。刷新失败保留已缓存快照或 bundled 目录，不把失败结果写成空目录。成功刷新得到的是该账号当下的官方实时菜单；保存后只能作为已保存菜单展示。合并时未出现在本次菜单中的 bundled 行仍是第三方菜单快照，未知或没有窗口值的行仍是本地预算，不能让一个目录级 `live` 标记覆盖所有行。持久化格式必须逐行保留这层来源，否则重启读取时无法判断某行来自账号菜单还是第三方基线。

持久化快照使用同一版本的 `persistedDoubaoWorkModelRecord` / `parsePersistedDoubaoWorkModelEntries` 生产-读取对；任一形状漂移或重复 wireId 都会使整份快照失效，目录先回退 bundled 基线并等待下一次刷新，不把旧记录猜成当前能力。

所有目录项的输出预算都是本仓库的 32,768；`upstreamMaxOutputTokens` 为 `null`，不得描述成上游硬上限。S 的实现不发送 `max_tokens`，模型元数据把输出写为 `limit.output: 0`（[protocol.mjs](https://github.com/miaocell/magpie-doubao-work-auth/blob/c48678acb256d1e6f7db332eb5d713a15a0bed87/lib/protocol.mjs#L65-L66)）。

### 4.3 模型事实与注册同步（已接入）

- **精确身份优先。** 目录键是 `(doubao-work, wireId)`；不剥离日期、点号、`-highspeed`，不按前缀让新模型继承上下文、档位、图像或 tier。在线菜单未知 id 进入 128,000 上下文、32,768 输出的保守条目；`auto` 是动态路由，不绑固定 tier/推理档位。
- **逐字段写来源。** 每个具体型号在 `src/host/common/model-facts-data.ts` 的 provider-scoped 记录里分开写 context、reasoning、output、tools、modalities、cache、release status；缺失用 `not-disclosed`，不要把本仓库预算写成上游事实。上表的 tier 是本地分级建议，不是厂商事实。
- **能力三档按线路作用域登记。** 15 个具体型号已写入 `doubao-work` 的 provider-scoped 表；`auto`、未知 id 和其他线路不登记、不继承。目录 id 的点号、连字符、日期或 `-highspeed` 后缀都不会被归一化后借用另一行。
- **厂商分组按真实型号家族。** 豆包型号归豆包；已识别 DeepSeek/Kimi/GLM/Qwen/MiMo/MiniMax 行按对应厂商，不要把整条线路粗暴归为豆包。`auto` 和未知型号走通用组，不猜后端。
- **缓存与思考清单保持保守。** `promptCache` 固定 `unverified`，不编造 TTL、warmup、缓存寿命或命中率；共享缓存策略把整条线路登记为禁用，不加入缓存续热、裁剪保护或任何推测性 guard。历史思考回放关闭，因此不把任何 `doubao-work` 型号加入 `reasoning-seed-models`；没有签名证据，也不假定需要思考签名保护。
- **开源身份与运行时画像不因目录名扩大支持面。** 仅 10 个能精确对应既有画像的型号进入 provider-scoped 身份表；`auto`、未知 id、新日期或仅名称相似的型号走通用路径，不新增状态锚、空转守卫或其它运行时战术。
- **图片与工具保持区分。** 静态模型登记不把本线路标为视觉线路，生产构造的图片输入保持关闭；只有内部 opt-in 才会在运行时广告 `text,image`。`supportsTools` 为 false、`toolCalling` 为 `prompt-simulated`；原生 function calling、结构化输出和原生多模态都仍是未知。
- **文档所有权。** README、CHANGELOG、`docs/providers.md`、协议测试矩阵与文档索引已按本实现收口；本文保留变更依据和未验证清单。模型变更仍须运行 `npm run check:models` 及模型注册、事实、开源画像相关离线测试。

## 5. 离线验收与协议测试矩阵（已接入）

下表是本线路应保持的验收断言。豆包专项离线测试位于 `test/providers/doubao-work/`；本机浏览器导入的专项文件是 `local-browser-cookies.test.ts`，只使用临时 SQLite 与假 DPAPI 注入；共享模型注册、事实、能力档位和画像测试仍由仓库门禁负责。测试证明本地协议形状，不证明当前线上行为。其中“逐行区分四类上下文来源”仍是验收目标：现有合同、合并与展示缺口见 §4.1，不得把它记为已通过测试。

文档收口时复跑 `npx vitest run test/providers/doubao-work test/infra/model-registry-sync.test.ts test/infra/model-facts.test.ts test/runtime/open-models-optimizations.test.ts --reporter=dot`，专项与共享模型测试应全部通过；`npm run check:models`：通过（97 条结论事实、242+57 个能力档位、149+39 个开源 ID → 37 个画像、33 条受控线路同步）。

图片专项离线测试为 `test/providers/doubao-work/image-upload.test.ts`、`image-request.test.ts` 与 `image-adapter.test.ts`；探针默认 dry-run 不读取凭据、不发请求，只有显式 `--live` 才走真实账号。本文不记录未执行的 live 结果。

| 范围 | 必须覆盖的离线断言 |
| --- | --- |
| 凭据（手动） | 裸 Cookie/`Cookie:` 头/JSON 导入；保留全部对；`sessionid` 必需；非法和超限错误不回显秘密；轮换保留稳定 UUID；重复只做瞬时去重 |
| 凭据（本机浏览器） | 仅 Windows 的 Chrome/Edge 和固定 `Default`/`Profile N`；扫描只给宿主生成的候选 ID 与必要元数据，确认后重新扫描；只读 SQLite，只取 `doubao.com`/`.doubao.com`/`www.doubao.com`、`path='/'`、未过期或零过期会话 Cookie；只支持明文与 v10/v11 AES-256-GCM；v20 App-Bound 和未知格式拒绝且不触碰解密；缺少会话、Local State/DPAPI 失败、数据库锁定或不可读都不可导入；响应与错误不含路径、Cookie 值、密钥或底层细节；路由只接收候选 ID，不接收路径；扫描不清空手动导入 |
| 账号与会话 | 并发/冷却/轮换走共享池；每轮都新建远端会话；换账号、模型、工具、投影或压缩后不携带旧会话；响应流打开/已输出后绝不换号重放；聊天首个响应打开前最多换号一次，图片阶段只有 prepare/Apply 的认证/限流进入同一次换号，整个请求至多一次 |
| 请求映射 | 单条消息和一个文本块；system/历史/工具结果按标签压平；新会话与续会话二选一；`conversation_init_option` 对象/JSON 字符串、effort 整数/字符串类型正确 |
| 查询/错误 | 默认 query + 每账号 device/fp/web/tea 字段；不把固定版本值当永久事实；401/403/200+`710012001` 与 `710010702`/`710010202` 分开；HTTP 200 拒单可识别 |
| 上下文预算 | 各型号默认/最大/选项；1M 仅在显式 profile 下声明；解析后的历史+system+工具包装同时受 token 预算和字符保险限制；超限压平不丢最近轮；每行区分官方实时菜单、已保存菜单、第三方菜单快照与本地保守预算，刷新合并和落盘后来源不串行；官方未披露上下文，不套用方舟 1024K |
| 输出与目录 | 所有默认/最大输出预算是 32,768 且不写成上游字段；账号菜单与 bundled 按精确 ID 合并且逐行保留来源，未知 id 不继承；`auto` 无固定档位；300k-only 行没有 1M |
| 流式块 | 四类事件、三种 patch、父子思考归属、交错流和续流任务；只有 `end_type=3` 且正文非空算成功；提前结束、空正文、仅思考、错误事件和网关错误均失败 |
| 用量 | 上游提示侧计数与本地输出估算分开；缺失是未知不是 0；不得生成上游缓存命中率 |
| 思考/编码 | 历史思考在压平和工具循环中都不回传，但本轮思考仍可流式显示；工具正文与调用不因流式分块丢失；不存在 gzip/zstd 自定义解码或能力声明，宿主透明解压不写成线路契约 |
| 图片（内部 opt-in） | 生产构造默认关闭且不广告；只接受 PNG/JPEG/WebP，取号前完成引用、格式、尺寸、字节与预算校验；每个动态 origin 拒绝空 DNS/非公网地址，默认固定 lookup 且同上传不重解析；每个租约内完成 prepare→Apply→TOS→Commit，换号重传且不保留旧 URI；只有 prepare/Apply 的认证/限流可换号，TOS/Commit 不确定时统一不可重试，错误无 cause 或凭据；`10052` 块只锁定离线形状，真实入口、`scene_id` 与块顺序留待 live 探针 |
| 额度 | 三种及以上 section 汇合、金额缺失、`used_percent`/`usage_exhausted`、TTL、401 后不继续轮询；缺数据不显示 0 |
| 签到 | 两种活动入口；`claimed/done/inactive/failed`、`reward_status=4`、报告失败不推翻成功；未完整查询不报 inactive；未知结果不自动重试；未开启设置不产生状态变更 |
| 模型同步 | 精确/未知/日期/高速变体跨线路隔离；动态路由无 tier；厂商分组正确；`npm run check:models`、`model-registry-sync`、`model-facts` 等门禁通过 |

## 6. left-unverified（下一人先读这里）

1. **没有当前生产的 live 证据。** 本仓库没有用真实 Cookie 调用聊天、额度、菜单或签到；`a_bogus` 可省略、SSE 事件组合、`brief_list` 菜单、控制面返回形状都可能随部署/时间变化。任何“已验证”只能指离线公开来源。
2. **查询参数会漂移，且没有页面抓取来源。** D/M/A 的 aid、版本和 runtime 值互相不同，缺 `runtime_version` 会被 M 报告为缩水结果；本实现若只带冻结默认 query，活动和菜单结果可能是降级的。不得把未确认的结果显示为“账号没有签到/没有额度”。
3. **首轮字符上限未由本仓库实测。** S 的约 262,144 字符和 240,000 安全线来自公开项目；D 却使用更低的 24,000 rune。两者并不冲突（一个是协议边界，一个是实现保守值），但最佳生产安全线不知道。必须在当前账号上单独做长度探针后才能调整。
4. **模型上下文没有官方公布值。** 官方帮助只点名模型和自动路由，不披露默认或最大上下文；256k/300k/1m 是第三方公开项目的账号菜单观察，`auto` 与未知行是本地的保守预算。300k-only 行的默认/选项、`1m` profile 在豆包工作上的真实效果、模型切换/推理档位切换后能否续会话均未验证。方舟 1024K 等属于其他产品或 API 的规格，不能套用到豆包工作。PR #35 的 1M 端到端只覆盖 WorkBuddy。
5. **输出上限未知。** 没有上游 max output 合同；本地 32,768 不能保证服务端会接受或遵守，也不能从公开项目的字符估算反推出 token 上限。原生 tools、结构化输出和原生图像/视频/音频/PDF 模态同样未披露；图片上传仅是内部 opt-in，尚未 live 验证。
6. **流式实现边界仍有未知。** 事件名和 patch 顺序来自逆向测试夹具；异步续流失败、多任务交错、`SSE_ACK` 与拒单竞态、仅思考结束等需要真实样本验证。gzip/zstd 依赖或响应头行为没有证据，保持不支持声明。
7. **历史思考回放明确未证实。** 只观察到公开项目丢弃 `reasoning_content`；没有证据证明上游接受、拒绝或签名校验历史思考。保持关闭，不能把“能流式读思考”写成“能回放思考”。
8. **签到是状态变更面。** 公开项目称点击 idempotent 是观察，不是官方幂等保证；奖励状态、账号是否有活动、时区/自然日边界、报告失败的含义都未完整验证。默认关闭自动签到，未知结果不重试。
9. **Cookie 与反自动化风险。** 原始 Cookie 长期有效性、完整罐是否会触发风控、验证码、设备绑定、Cookie 轮换和 401/200-code 之外的失效表现未知。不要通过 CDP、签名服务或猜测字段修补这些行为。
10. **提示缓存和用量仍未知。** 未发现显式 cache 字段，也没有可确认的服务端前缀缓存 TTL、read/write 计数或 `cached_tokens`；公开项目按字符估算输出，不能当精确 usage。
11. **模型清单不完整。** `qwen3-8-flash` 与 MiniMax M4 Highspeed 只见到名称，没有可引用的完整上游 `person-...` wireId，未写入目录；在线菜单随账号变化，不能把当前快照当全局固定名单。bundled 9 项只是冷启动基线，7 个可选行只有在线菜单或有效快照点名后才提供。
12. **CDP 只佐证、不是产品依赖。** 若未来页面版本/反自动化让纯 HTTP 失效，应报告为未验证边界并单独设计，不悄悄引入桌面依赖或抓取用户机器状态。
13. **图片上传与聊天附件未 live 验证。** 当前 `/chat/completion` 与官方网页抓取 `/samantha/chat/completion` 不是同一入口；`scene_id=4` 与网页观察的 `5` 冲突；`10000` 后接 `10052` 的顺序也只在离线断言中成立。必须由专用账号显式运行随机四色探针并取得全部门槛结果；严格四象限匹配、附件 URI 与聊天正常结束缺一不可，mock 测试或任一局部门槛通过都不能替代完整 live 记录，也不能据此把图片能力开放为生产默认。
14. **本机浏览器导入尚未在真实 Windows Chrome/Edge 上端到端验证。** 当前只用临时 SQLite 测试数据与假 DPAPI 注入证明候选筛选、确认、拒绝和脱敏形状，没有读取真实浏览器数据库或 Local State。v10/v11 只实现 AES-256-GCM；若该 Chrome/Edge 数据实际是旧 AES-CBC，会明确返回不可导入而不会降级。v20 App-Bound 始终拒绝，不能用关闭保护、注入浏览器或第三方解密工具绕过后声称导入可用。

## 7. 维护与在线验收清单

1. 保持 provider id `doubao-work` 和 route 前缀 `/doubao-work/api`；`status`、`settings`、`accounts`、`accounts/import`、`accounts/browser/candidates`、`accounts/browser/import`、`accounts/action`、`quota/refresh`、`checkin/run`、`catalog/refresh`、`connection/test` 均已挂载，写操作执行同源校验，错误响应不含 Cookie。宿主导入路由只保存账号；设置页在本机候选确认成功后会自动请求一次官方账号菜单刷新，失败不回滚账号，其它导入仍需显式刷新。
2. 共享账号池、冷却、加密凭据、设置、目录快照、线路本地 Cookie 作用域并发门控、诊断、Hub 卡片、共享账号/模型/上下文组件、额度缓存与胶囊、中英俄文案均已接入。
3. 模型事实、15 个具体型号的线路作用域能力档位、精确画像映射、厂商分组与禁用缓存策略均已登记；`auto` 和未知 id 不继承能力。
4. 后续改动必须重跑模型门禁、typecheck、构建和离线测试；涉及流式、预算、Cookie 或签到时还要复核第 5 节对应断言。
5. 真正上线前仍须用当前账号验证聊天、续流、额度、`brief_list` 菜单、签到、Cookie 有效期与风控；图片能力还须用专用账号执行 `node scripts/probes/probe-doubao-work-image.ts --live`，核对非空附件 URI、聊天正常结束与实际发生的续流，并要求最终回答按左上、右上、左下、右下的顺序严格匹配本次随机布局。探针未逐项记录动态节点请求，不能把上传成功写成对 Apply/TOS/Commit 的独立 HTTP 观测。在此之前保留第 6 节全部风险，不把离线测试写成 live 验收。
