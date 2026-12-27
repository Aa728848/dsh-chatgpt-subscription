# Qoder 线路计划与事实记录

本文件记录 Qoder 线路里**只能靠上游报文确认**的行为取舍。协议细节见 `docs/providers.md` §11。

## 上游排队（RESOURCE_LIMIT / 10605）的等待策略

真机事实（用户报告，HTTP 403，报文是双层 JSON 字符串）：

```json
{"code":"403","message":"{\"code\":\"10605\",\"message\":\"{\\\"isQueued\\\":true,\\\"modelKey\\\":\\\"kmodel_latest\\\",\\\"queueCount\\\":0,\\\"queueType\\\":\\\"p2\\\",\\\"retryAfterSeconds\\\":30,\\\"serviceAvailable\\\":false,\\\"subCode\\\":\\\"RESOURCE_LIMIT\\\",\\\"waitTime\\\":30}\"}"}
```

同一账号在官方 CLI 里当即可用，所以这是**上游容量**问题，不是凭据问题。

### 判据（都由上游字段决定，不由文案猜）

| 上游事实 | 结论 | 行为 |
|---|---|---|
| `serviceAvailable === false` 且 `queueCount` 缺失或为 0 | 多数是品牌身份句触发的准入硬拒绝（伪装成排队）；也可能是账号级托管队列 | 出站前先做身份句中转；仍命中则同模型等待 90 秒（不换号、不换模型），等待期间保活看门狗 |
| `queueCount > 0`（真的在队列里） | 有排队位置，别的模型可能不排队 | 保留既有的已启用模型环序轮询；没有候选才转为等待 |

### 等待的上限与取消

- 单次上限 **45 秒**；服务级排队累计上限 **90 秒**、最多 **3 次**（`QODER_QUEUE_WAIT_CAP_MS` / `QODER_OUTAGE_WAIT_TOTAL_CAP_MS` / `QODER_OUTAGE_WAITS_MAX`）。
- 只认上游自己给的秒数；没给建议值就不发明等待。
- 与空闲看门狗的关系：看门狗量的是**上游沉默**（`STREAM_IDLE_TIMEOUT_MS` 120 秒）。每次排队应答都是上游的真实活动，等待前后各 pulse 一次，保证 90 秒的有限等待不会被误判成静默；取消与看门狗共用同一个 signal，`abort` 即刻抛 `ABORTED`。
- 等满仍无容量时抛 `SERVER`，文案追加「已按上游建议等待 N 秒、重试 N 次」，并且**不再带** `providerRetryAfterMs`——等待已经在本回合做过，让 harness 按同样提示再等一遍只会把用户多锁几十秒。
- `DSH_QODER_QUEUE_MODE=fast` 时不等待，直接把排队错误交给宿主；默认 `wait`。`DSH_QODER_QUEUE_BUDGET_MS` 可把服务级总预算调到 30 秒–10 分钟（默认 90 秒）。`queueCount=0` 但 `isQueued=true` 时，胶囊显示「排队中」而不编造名次。

### 排队租约：requestSetId 与 finish

- **requestSetId 按用户 turn 稳定**：用 `sessionId` + 最后一条非工具结果的 user 消息 id 生成确定性 UUID；同一轮所有工具步进复用，`business.id` 与 `request_set_id` 都填它。`request_id` / `chat_record_id` 仍是每次上游请求唯一的 UUID，避免重试触发 code 103。
- **排队注释与 10605 都会登记 lease**：SSE 里 `: Qoder queued ...` 注释和 10605 失败都会按稳定 requestSetId 查询 `/algo/api/v2/service/ask/queue/status`，并刷新胶囊的排队人数。
- **finish 是 best-effort**：生成成功、取消、中止或最终失败离开请求时，调用 `/algo/api/v2/service/ask/finish?Encode=1`（编码 body，官方形状），失败只等 3 秒后忽略；服务端 TTL 仍会兜底。没有排队的普通请求不会产生额外调用。

## SOTA 专属积分保护（2026-12-07）

### 已核实的上游事实

- `GET {openapi}/api/v2/quota/usage` 的 `dedicatedResourcePackages[]` 同时包含 SOTA 与其它专属包。SOTA 包用 `displayLabels[]` 中 `dimension === 'title'`、`value === 'sota model series'` 标识；描述里出现 Sonus 或包名里宽泛包含 `sota` 都不作为身份依据。
- 2026-12-07 的全球区应答里，同一账号同时有两份有效 SOTA 包，二者 `total/remaining` 均为 10000，但 `expiresAt` 不同；另有一份 `qbot model series`。因此额度卡逐包显示，不把多份包揉成一个到期日。
- 有效包同时给出 `available: true`、`status: QUOTA_DETAIL_STATUS_ACTIVE`、毫秒级 `expiresAt` 与 `remaining`。缺失、未知状态、不可用、过期或余额不为正时，本地一律按「没有」处理。
- 实时目录给出 `key: smodel / display_name: Sonus` 与 `key: cmodel / display_name: Cantus`，两行均为 `enable: true`；目录行没有 SOTA 标记。身份只认公开 id `Sonus` / `Cantus` 与上游 key `smodel` / `cmodel`，不做大小写、前缀或后缀继承。

### 行为取舍

- 设置 `sotaModelsRequireCredits` 默认关闭；文件与 register 两条设置后端共用同一解析规则，旧文档缺字段时保持原行为。
- 开启后，模型列表与设置状态在没有合格账号时隐藏 Sonus / Cantus；实际请求先扫描整个号池，再对最终选中的账号强制重读一次额度。读失败、过期或余额不为正时换下一个合格账号，全部不合格则抛明确的 `QUOTA` 错误，不回落到普通 Credits 账号。
- 后台每 5 分钟强制补检一次，设置页状态轮询则复用额度缓存；只有「至少一个合格账号」这个可用性发生变化时才发 `llm/adapters-updated`。
- SOTA 仍只来自实时目录，不加入随包兜底表；兜底表继续不声称 Sonus / Cantus 可用。

### 风险与未验证

- 本地额度读取与上游实际扣费之间没有原子预占。发送前强制重读把窗口压到一次请求往返，但并发请求仍可能在重读后耗尽该账号；此时上游如何选择扣普通 Credits 无法由本地保证。
- 只实测了 `QUOTA_DETAIL_STATUS_ACTIVE` 与一份 `qbot model series`。其它状态、缺 `expiresAt` 的包以及中国站是否使用同一标题均未实测，因此全部按不可用处理。
- 上游是否对 Sonus 与 Cantus 都始终优先扣 SOTA 专属积分，只由额度文案说明，未通过真实生成请求验证。

## 每日额度的付费确认门（2026-12）

真机报文（HTTP 403）：

```json
{"code":"146","message":"Daily allowance exhausted. Confirm to continue at 0.8 times the normal model price using credits.","confirmationExpiresAt":1796745600000,"modelKey":"mmodel_latest","product":"app","subCode":"MODEL_PAID_CONFIRM_REQUIRED"}
```

- `confirmationExpiresAt` 是确认页的有效期，**不是**额度重置时间；本地不拿它计算冷却或重置。
- 146 与 147（`Dedicated resource package balance is low`）共用 `MODEL_PAID_CONFIRM_REQUIRED`，都归 `QUOTA`，不能落进 403 的 `AUTH` 兜底。
- 官方客户端点「继续」后会给用户消息加 `Cosy-Paid-Confirmed: true` 并重发；本线路在收到 146/147 时对同一账号自动补上这个头重试一次，用账号 Credits 继续。
- 自动确认按账号记账，每个账号每次请求最多一次；带确认头重试后仍被上游拒绝时按 `QUOTA` 冷却，不会无限重试或反复扣费。

## 未验证

- `waitTime` 与 `retryAfterSeconds` 是否总是同时出现、两者冲突时以谁为准（当前只读 `retryAfterSeconds`）。
- 官方 CLI 是否也按该建议等待，无法观察它的流量。
- `queueType` 的取值语义（当前不参与判据）。

## 2026-12 对齐开源实现的修正

对照 `Zhengyuuuui/qoder2api`（基于 `wangtufly/QCCG`）与 `Liki4/qodercli2api` 的记录，修了六处：

### 1. 兜底模型表的失效 key（最要紧）

上游 2026-11 的清单：`cmodel`(Cantus) 两区下线、`qmodel_preview` 改名 `qmodel_38max`、`qmodel_latest` 现在服务 **Qwen4-Max**、`gm51model` 由 `gmodel_latest`(GLM-5.4) 接替。旧 key 留着会让客户端选中上游不认识的模型，请求走兜底但**不计 quota**，用户只看到「没有用量 / 一直在排队」（qoder2api issue #13 即此）。两区表已按新 key 收窄。

### 2. `COSY_CLIENT_TYPE` 5 → 10

上游按 **(clienttype, cosy-version) 这一对**决定下发哪套模型清单：旧协议只拿得到 13 个模型、看不到新档位；新协议（clienttype=10 配新版 Cosy-Version）才下发完整清单。我们的版本本来就跟随 CLI release，只有 clienttype 这一半停在旧值上。**未实测**：没有凭据验证套餐账号上的实际下发结果，所以只改常量，不据此改任何解析逻辑。

### 3. 排队等待上限 2 → 3

上游拥塞时段一次等待往往不够；总时长仍由 60 秒累计上限封顶。

### 4. 418 归入瞬时重试

418 是上游的瞬时拒绝，与 5xx 同属传输层可重试故障——既不是凭据问题也不是额度问题。归 `SERVER`，避免落进 `AUTH` 让用户被提示重新登录。

### 5. 每日签到（新增能力）

`checkin.ts`：域名按区域走 OpenAPI 主机（全球 `openapi.qoder.sh` / 国内 `openapi.qoder.com.cn`，读 `openapiBaseForRegion`，因此 `QODER_OPENAPI_BASE_URL` 覆盖同样生效），`GET /sash/api/v1/me/campaigns` 与 `POST /sash/api/v1/me/campaigns/{id}/claim`，只带 device token + `cosy-clienttype` 等头，**不需要 COSY 签名**。路由 `/checkin`（GET 列表 / POST 领取，POST 过同源校验）。

**已核实**（2026-12 全球区真机应答）：列表应答是 `{ shouldShowCampaignPopup, uid, showCampaign, claimable, campaignUrl, campaigns[] }`；每条活动用 `campaignId`（不是 `id`）、`claimStatus`（已领取/未领取）、`actionType`（`CLAIM_BENEFIT` / `VIEW_DETAILS`）和 `benefit`。`benefit.kind = 'CREDITS'` 时数额在 `benefit.amount`（本次实测 100 / 1000 / 10000），`benefit.validity` 是有效期；活动标题在 `placements[].content.zh.title` / `content.en.title`，活动对象本身没有 `name`。头里的 `cosy-version` 必须是 OpenAPI 面那一份（`1.0.1`），与推理面跟随 CLI release 的版本是两份独立事实。因此解析只认 `campaigns[]` 这一个键——`placements[].commands[]` 里同样有带 id 的对象，把「带 id 的对象数组」一律当活动会让卡片对着不存在的 id 发领取请求。领取窗口（10:00 → 次日 09:59 UTC+8）由上游判定，本地不预判。

**桌面端 UMID**：全球区按**桌面端 umid 机器身份**下发每日 100 Credits 那一轮。`checkin.ts` 只读官方客户端已生成的 `~/.qoder/umid-cache.json`（`QODER_UMID_CACHE_PATH` 可覆盖），把其中的 `machineCode` / `machineToken` / `machineType` 原样作为 `Cosy-MachineCode` / `Cosy-MachineToken` / `Cosy-MachineType` 发出；缓存缺失或形状不完整时退回本线路的 `cosy-machineid`+`cosy-machineos`，**绝不拿 machine id 冒充 machine token**（与 cosy.ts 同一原则）。实测同一全球账号从 0 个活动变为 5 个，含每日 100 Credits。

### 6. Qwen4

`qmodel_latest` 现在就是 Qwen4-Max，兜底表已如实标注（此前显示为 Qwen3.7-Max，用户看到的模型名与实物错位）。百炼侧 `qwen4-max` 早已在 `qianwen-token-plan` 与 `alibaba-token-plan` 的目录里；`qwen4-max-preview` 已于 2026-11-25 下线但仍自动路由到 `qwen4-max`，目录保留条目。

## 运行时调优（2026-11 一轮）

来源：三份同源实现（qoder2api / QCCG / qodercli2api）的记录 + 用户真机报文。**标注为「未实测」的
条目都没有真凭据验证过**，实现上因此都带兜底。

### 一、排队等待：次数与累计记账必须一起改

- 上游报文（真机）：HTTP 403，内层 `code: 10605`、`subCode: RESOURCE_LIMIT`，body 里
  `isQueued: true`、`queueCount: 0`、`serviceAvailable: false`、`retryAfterSeconds: 30`。
- 判据（全部来自上游字段，不由文案猜）：
  - `serviceAvailable === false` 且队列里没人 → **先查身份句守卫，再同模型等待**：`powered by DeepSeek Harness.` 这类品牌身份句会触发 p1 硬拒绝；守卫之后仍命中才按 90 秒预算等待，不换模型；
  - `queueCount > 0` → 真的排进队列，环序换一个不排队的模型才绕得开。
- 上限：单次 45 秒、累计 **90 秒**、最多 **3 次**。三个数必须同时成立：3 × 30 = 90 正好用满，
  只改其中两个会得到「次数够了但累计早已耗尽」这种自相矛盾的行为（本轮真实踩过一次）。
- 等待与看门狗共用取消信号；每次排队应答后 pulse activity（上游确实在应答），取消仍即时生效。
- **实测过**：真机报文与错误链；**未实测**：`waitTime` 与 `retryAfterSeconds` 冲突时以谁为准
  （当前只读后者）、`queueType` 语义、上游 30 秒后是否真的有容量。

### 二、队列位置可见

- `queue-state.ts` 记最近一次 `queueCount > 0` 的位置（1 起），TTL 5 分钟，请求真拿到内容即清。
- `/status` 用 `queue` 字段带出来，输入框胶囊优先显示「排队中 N」，没有位置就什么都不显示
  （**0 不是位置**，不显示占位）。
- **未实测**：上游在排队期间是否会在成功响应的 header 里也报位置（我们只从失败报文里取）。

### 三、418 与内容审核的分界

- 418 归 `SERVER`（瞬时、可重试）：归 AUTH 会让用户被提示重新登录，归 PROVIDER_ERROR 会让重试直接放弃。
- 内容审核类 400 归 `PROVIDER_ERROR`（**不可重试**）：确定性拒绝，重试只会把同一条请求再送一遍。
- 上下文超限的 400 仍走专用码，不被上面两条吞掉。
- 三条都有显式断言（`qoder-mapper.test.ts`），改动分类时会被钉住。

### 四、协议族回落（clienttype 10 → 5）

- 上游按 (clienttype, cosy-version) **这一对**决定下发哪套模型清单；`COSY_CLIENT_TYPE = '10'`。
- **未实测**：10 在套餐账号上的实际下发结果。因此有回落：请求成功但目录为空时，用 5 再探一次，
  有目录就用 5 并**在进程内存里记住**（一个进程最多多打一次请求）；请求本身失败（离线/鉴权）
  不探测，直接交给随包兜底表 —— 网络故障不是「这一族没目录」的证据。
- 「比旧族条数少就回落」**没有采纳**：从外部无法区分「协议族缩水」与「这个账号本来就只有这些模型」，
  按条数回落会让目录较小的账号每轮刷新都多打一次请求。若将来拿到 10 与 5 的实测差异，再加阈值。

### 五、兜底表收窄

按同源实现的 2026-11-19 记录：`cmodel`(Cantus) 两区下线、`qmodel_preview` 改名 `qmodel_38max`、
`qmodel_latest` 现在服务 Qwen4-Max、`gm51model` 由 `gmodel_latest`(GLM-5.4) 接替。
收窄的理由是「失效 key 比少一行更糟」：客户端会选中上游不认识的模型，请求虽走兜底却不计 quota，
用户只看到「一直在排队」。三条断言钉住：下线的不出现、Qwen4-Max 名字与实物一致、删完仍有模型。

### 六、每日签到（默认关闭）

- 主机侧：`checkin.ts`（按区域选 OpenAPI 主机、不签名、只认 `campaigns[]`）+ `/checkin` 路由。
- 客户端：卡片上的「每日签到」区块（开关 + 活动列表 + 领取 + 结果行），三语文案。
- **默认关闭**且关闭时路由在**读账号之前**返回，因此一个上游请求都不发（两条路由测试钉住：
  列表返回 `enabled: false`、领取返回 400，两者都不触达上游）。
- **开关必须进设置补丁**：`patchFromBody()` 显式接收 `checkinEnabled`；register 后端的 schema 与
  `update()` 也必须各自带上它——漏掉任何一条，用户勾上的开关都存不下来，`GET /checkin`
  永远答「未启用」。
- **活动形状**：host 把上游 `campaignId/claimStatus/actionType/benefit` 映射成客户端稳定的 `title/claimed/claimable/rewardCredits`；
  `claimable: false` 只说明「现在不能领」，**不读成「已领取」**（两者在卡片上是两句不同的话）。
  `VIEW_DETAILS` 是展示位，不参与 `claimed` 判定，卡片只显示「现在不能领取」。
  列表与手动领取走 `getQuotaReadTarget`（当前账号），自动领取走 `getCheckinTargets`（全号池）——
  签到是读而不是调度，不能像适配器入口那样把一次 GET 变成一次轮转。
- **全号池自动领取**：后台逐账号读取活动并提交明确可领的 Credits 活动；单个账号的令牌刷新、列表或网络失败只跳过该账号。
  防重键是「账号 + 活动 + 上游窗口」，不是本机日期。
- **时间差**：领取窗口优先采用活动自己的 `endAt`；没有 `endAt` 时按 UTC+8 的 10:00 翻页日回退，
  所以机器时区不是 UTC+8 时，也不会在本地零点重复领取或把新窗口误挡一天。手动领取会先读一次活动取得同一窗口键。
- **失败要说得出原因**：卡片把结论与 host/上游给的原因分开显示，只说「失败了」的话，
  用户分不清是上游没有活动还是端点本身坏了。
- **测试**：「开启 → 列表映射 → 领取」路由测试 + 默认关闭不触达上游的两条断言；解析侧另有
  反向证明（嵌套展示位不当活动、非 `campaigns` 键不当活动、`claimable:false` 不等于已领取）。
- **已实测**：`benefit.amount` + `benefit.kind = CREDITS` 是当前上游的数额口径；旧口径 `credits` 仅作兼容回落，取不到就不编。标题优先读 `placements[].content.zh.title`，再读 `en`，都没有才退回 `campaignId`。

### 七、性能：上下文预算与请求压缩（2026-12）

- **1M 目录值不是默认工作窗口。** Qoder 桌面客户端 0.6.2 的 `qodercli.log` 对
  `mmodel_latest`（MiniMax-M4）记录 `window=200000, window_source=caller`。本插件此前
  按目录的 1M 建会话，历史不修剪（`tool-result-pruner` 为保前缀缓存跳过 qoder），
  上下文越滚越大，真机首字从 3 秒级涨到 45 秒级。现在 1M 档默认收紧到 500K，
  256K 等中档保持原值；`DSH_QODER_CONTEXT_WINDOW_CAP` 可放宽，用户逐模型覆盖仍优先。
- **请求体按 Qoder 客户端的方式 zstd 压缩。** 只压 COSY 编码后的 ASCII body，签名仍
  覆盖未压缩字节；真实上游已接受（一次约 360KB 的重复上下文压到约 1KB，响应头
  1.8 秒、首帧 1ms）。端点明确拒绝压缩时禁用 30 分钟并回 identity，不把编码协商
  失败误报成账号或模型错误。

## 推理回放（2026-11 补）

### 一、为什么需要来源标记

这条线路可以在 Auto / Ultimate / Qwen / DeepSeek / GLM / Kimi 之间随时切换。此前 `qoderAssistantContent()`
**无条件**把历史消息里的每个 `reasoning` 块拼进 `reasoning_content` 回放，于是换过模型之后，上一模型的
思考会被当成当前模型的思考回传：既是错误上下文，也白花 token，个别上游还会直接报错。

现在流结束时在助手消息上写来源标记：

```ts
replayState = {
  response: { provider: 'qoder', model: <上行模型 key>, form: 'plaintext' },
  blocks: state.blocks.map(b => (b.type === 'reasoning' ? {} : null)),
}
```

- `blocks` 与消息内容**按索引对齐**：推理块占位 `{}`、其余 `null`，回放侧靠它定位「这一块是不是这条
  消息自己的推理」。
- 存的是**上行模型 key**（`kmodel_latest` 这类），不是用户可见的模型 id：换模型时它一定变，而上游改名时
  它也不匹配——不匹配的代价只是「不回放」，比回放别人的思考安全。
- 没有推理块、或者当时不知道上行模型时**不写标记**（不写空数组）。空数组会让回放侧以为「每块都没标记」，
  与「根本没有标记」该落进不同的计数。

### 二、回放的三道门

| 情况 | 行为 | 计数 |
|---|---|---|
| 同一 provider + 同一模型 + 该块在标记里 | 回放 | —— |
| 来源是别的 provider/模型 | 整条消息不回放 | `skippedForeignReasoning`（按消息计） |
| 没有来源标记（旧版本插件、别的客户端写的） | 整条消息不回放 | `skippedForeignReasoning` |
| 标记在、但该索引没有位置 | 跳过该块 | `skippedUnmarkedReasoning`（按块计） |
| 块存在但没有可见文本（密文/空串形态） | 跳过，不产生空串 | `skippedEmptyReasoning`（按块计） |

三个数字经 adapter 的模块级累计器进 `QoderStatusDto.cacheStats.replay`。跳过是**正确行为**而不是错误，
之所以必须可观测： 「回放正常工作」与「判定过严把同模型的思考也拦掉了」在表现上一模一样，只有这三个
数字能区分。

**缓存保护**：Qoder 的上游前缀缓存是自动的，命中率从 `cached_tokens` 读取。工具结果裁剪器现在把
`qoder` 列入默认跳过名单（与 Kimi / Claude / Step 同组）：改写历史工具结果会让缓存从改写点失效，
而思维回放又依赖这条前缀，所以整场不改历史。账号池默认 `sequential`（固定主账号）能保住缓存；
只有用户显式选 `round-robin` 时才会为分摊额度牺牲缓存亲和。

### 三、密文摘要对 Qoder 不可行（明确的"不做"结论）

有用户问：Qwen Token Plan 能用密文摘要 + CoT 密文，Qoder 行不行？答案是**不行**。

密文是上游生成并绑定的不透明状态，客户端无法伪造；能不能用完全取决于上游会不会通过报文把这段不透明
状态发给我们。Qoder 的报文里没有这类字段——以官方 CLI v1.1.34 的冻结 fixtures 为准，全仓 grep 只命中
凭据存储相关的 `encrypted` 字样，没有任何推理密文字段。它只给明文 `reasoning_content`。

所以这条线路只能做**明文思考回放**。以后若有人照着 `qianwen-token-plan` 的实现来加 `encrypted_content`，
那是在造一个上游不认的字段：**先拿到上游真的下发密文的报文，再改这里**。

### 四、未验证

- 上游是否对同一条消息返回多个推理块（当前按块序对齐，多块也能工作，但没有真机样本确认过形态）。
- 若上游改名某个模型 key，旧对话的回放会因为 model 不匹配而被跳过——这是刻意的保守取舍，不影响新对话。

## 2026-12 上游 403 再排查（1.1.74 最终发送层）

真机失败报文：`Step-5` / `Qwen4-Max` 返回 `10605 / RESOURCE_LIMIT`，`queueCount: 0`、
`queueType: p1`，而同一账号在 Qoder 客户端正常。对照 `Liki4/qodercli2api` 的 1.1.74
分析后修正两处：

1. **机器身份头**：pinned WASM 核心仍产出 `Cosy-MachineToken` / `Cosy-MachineType`，但官方
   1.1.74 的最终发送层在无真实 UMID 时会移除两者（不能用 `machine_id` 冒充 machine token），
   并补 `Cosy-MachineOS`。我们的 `buildQoderCosyHeaders()` 是最终网络头，必须按这一层做。
2. **输出上限（当时实测）**：目录不报上限，`Step-5` 的上游参数校验只接受
   `max_tokens ∈ [1, 32768]`。实机把 65536 / 131072 发给该模型会返回 400
   `Range of max_tokens should be [1, 32768]`。这条证据只描述当时的 `Step-5` 路由，
   不能推广成所有 Qoder 模型的固定上限；现行实现见下一节。

3. **系统提示去重**：顶层 `system` 服务端忽略，真正生效的是领头 `role:system` 消息；
   两份都发会让 33K 提示的 encoded body 从约 62KB 涨到约 106KB。现在顶层只保留空字段，
   正文只发一份。

**验证**：同一账号、同一模型，`api2` / `api3` 均返回 200；`max_tokens` 传 32768、65536、
131072 三种输入也都返回 200（后两者在当时的实现里已钳制）。直接单发 62KB 请求体（真实系统提示
+ 5 个工具）稳定返回 200；走适配器连续切换 15 个模型时反而会累积 `p1` 排队，因此服务级队列
现在只等同模型，不再制造模型风暴。

## 2026-12 动态输出预算与触顶续写

官方 Qoder 1.1.96 客户端日志里的 `model_max_output_tokens` 默认值为 32000，
`qmodel_latest` 与 `lmodel` 覆盖为 64000。插件按账号读取同一份 QCS 配置并缓存 10 分钟；
为免所有具体模型都落到同一个通用兜底，随包目录按模型记录官方模型卡上限（Qwen 64,000、GLM 128,000、DeepSeek 393,216、Kimi 100,000–262,144、MiniMax 131,072–262,144 等），联网目录缺少 `max_output_tokens` 时沿用该表，动态路由和未知模型仍用 32,000。
解析优先级统一为「逐模型覆盖（`maxTokensOverrides`）→ 环境变量 `QODER_MAX_OUTPUT_TOKENS` → 目录显式 `max_output_tokens` → QCS 模型覆盖 → 随包模型级上限 → QCS 通用默认或 32,000」。
逐模型覆盖与环境变量均要求正安全整数且不超过 `1,048,576`；生效上限在适配器层按当前上下文窗口（含用户 `contextWindowOverrides`）做钳位保护，避免发出超过窗口的 `max_tokens`。
配置服务失败、离线或未下发该键时使用模型级上限或 32,000 兜底（设置页显示「默认输出」和具体上限，表示兜底预算而非模型硬上限），用户可在设置页「单次输出上限」分组按模型覆盖或重置；
DSH 传入的更大 `max_tokens` 只钳到当前模型生效上限，不再全局钳到 32768。

回复以 `max_tokens` 终止且没有工具调用时，插件最多续写两次。续写请求保留首段的
`request_set_id`、business 名称与起始时刻，只追加已生成的可见文本和内部续写指令；中间片段
不向宿主发送 usage / finish，最终只发送一次汇总用量与终止帧。后续片段的块索引接在前一段
之后，带工具调用的触顶片段不续写，续写期间不切换模型或账号。

证据边界：`qmodel_latest=64000` 来自官方客户端日志；`lmodel` 可能已从部分目录下线，因此
不把该日志里的覆盖当成仍可命中的目录。官方目录解析器读取顶层 `max_output_tokens`，插件按同一
字段解析并随快照往返；当前日志样本没有带该字段，因此目录优先分支仍只有离线测试覆盖。
模型级默认值来自各厂商公开模型卡的输出上限，Qoder QCS 的模型级覆盖仍优先于这张表；无法从
Qoder 目录确认的 Kimi K3.2 输出上限只采用已实测的 100,000 以内预算并留作模型默认，不把它
宣称为 Qoder 网关的硬上限。

2026-12-10 的全球区真实账号联调中，QCS 返回 200，但命名空间里没有
`model_max_output_tokens`，所以该账号当时解析到通用 32000 兜底；这说明预算确实随账号配置变化。
现在同一响应会回落到随包模型级上限，QCS 一旦下发模型覆盖仍会改变该模型预算。`Qwen3.8-Flash` 在 `max_tokens=48` 下首段和
第一次续写都返回 `length`，适配器按上限完成三次请求并保持同一 request set，最终只上报一次
汇总用量。`Qwen4-Max` 在相同预算下一次返回 `stop`，没有触发续写。

## 仍未做

- 队列历史（qoder2api 有 `/api/queue/log`，我们只做本回合的等待与最后一次位置，不留历史）。
- 显式缓存（本线路仍只做稳定前缀 + 命中率统计，未发任何缓存字段——上游没有公开的缓存参数文档）。
