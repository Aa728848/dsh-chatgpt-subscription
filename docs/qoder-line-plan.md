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

`checkin.ts`：域名按区域走 OpenAPI 主机（全球 `openapi.qoder.sh` / 国内 `openapi.qoder.com.cn`），`GET /sash/api/v1/me/campaigns` 与 `POST /sash/api/v1/me/campaigns/{id}/claim`，只带 device token + `cosy-clienttype` 等头，**不需要 COSY 签名**。路由 `/checkin`（GET 列表 / POST 领取，POST 过同源校验）。

**未验证**：应答信封形状未实测，解析只认「带 id 的对象数组」，失败一律上抛不猜成功；领取窗口（10:00 → 次日 09:59 UTC+8）由上游判定，本地不预判。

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

- 主机侧：`checkin.ts`（按区域选 OpenAPI 主机、不签名、宽容解析）+ `/checkin` 路由。
- 客户端：卡片上的「每日签到」区块（开关 + 活动列表 + 领取 + 结果行），三语文案。
- **默认关闭**且关闭时路由在**读账号之前**返回，因此一个上游请求都不发（两条路由测试钉住：
  列表返回 `enabled: false`、领取返回 400，两者都不触达上游）。
- **开关必须进设置补丁**：`patchFromBody()` 现在显式接收 `checkinEnabled`；漏掉它会让勾选后保存回来的仍是关闭状态。
- **活动形状**：host 把上游 `name/state` 映射成客户端稳定的 `title/claimed`；列表与领取都使用线路配置的 `fetchFn`，不再绕过代理/诊断栈。
- **测试**：新增「开启 → 列表映射 → 领取」路由测试，并保留默认关闭不触达上游的两条断言。
- **未实测**：上游签到活动的真实字段与领取结果形状（解析保持宽容，失败原样上抛）。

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
2. **输出上限**：目录不报上限，上游参数校验实际只接受 `max_tokens ∈ [1, 32768]`。
   实机把 65536 / 131072 发给 `Step-5` 会返回 400 `Range of max_tokens should be [1, 32768]`；
   现在目录默认值与 DSH 传入值都在发送前钳到 32768。

3. **系统提示去重**：顶层 `system` 服务端忽略，真正生效的是领头 `role:system` 消息；
   两份都发会让 33K 提示的 encoded body 从约 62KB 涨到约 106KB。现在顶层只保留空字段，
   正文只发一份。

**验证**：同一账号、同一模型，`api2` / `api3` 均返回 200；`max_tokens` 传 32768、65536、
131072 三种输入也都返回 200（后两者已钳制）。直接单发 62KB 请求体（真实系统提示 + 5 个工具）
稳定返回 200；走适配器连续切换 15 个模型时反而会累积 `p1` 排队，因此服务级队列现在只等
同模型，不再制造模型风暴。

## 仍未做

- 队列历史（qoder2api 有 `/api/queue/log`，我们只做本回合的等待与最后一次位置，不留历史）。
- 显式缓存（本线路仍只做稳定前缀 + 命中率统计，未发任何缓存字段——上游没有公开的缓存参数文档）。
