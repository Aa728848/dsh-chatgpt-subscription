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
| `serviceAvailable === false` 且 `queueCount` 缺失或为 0 | 整台服务没有容量 | **不轮询模型**（换模型绕不开），按 `retryAfterSeconds` 等待后重试同一模型 |
| `queueCount > 0`（真的在队列里） | 有排队位置，别的模型可能不排队 | 保留既有的已启用模型环序轮询；没有候选才转为等待 |

### 等待的上限与取消

- 单次上限 **45 秒**，一个回合累计上限 **60 秒**，最多等 **2 次**（`QODER_QUEUE_WAIT_CAP_MS` / `QODER_QUEUE_WAIT_TOTAL_CAP_MS` / `QODER_QUEUE_WAITS_MAX`）。
- 只认上游自己给的秒数；没给建议值就不发明等待。
- 与空闲看门狗的关系：看门狗量的是**上游沉默**（`STREAM_IDLE_TIMEOUT_MS` 120 秒），本回合自己等 45 秒仍在其内，因此**不放宽**看门狗；等待期间也**不** pulse activity，否则等于用自己的 sleep 骗过看门狗。取消与看门狗共用同一个 signal，`abort` 即刻抛 `ABORTED`。
- 等满仍无容量时抛 `SERVER`，文案追加「已按上游建议等待 N 秒、重试 N 次」，并且**不再带** `providerRetryAfterMs`——等待已经在本回合做过，让 harness 按同样提示再等一遍只会把用户多锁几十秒。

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
  - `serviceAvailable === false` 且队列里没人 → 整台服务没容量，**不轮换模型**，按建议秒数等同一模型；
  - `queueCount > 0` → 真的排进队列，环序换一个不排队的模型才绕得开。
- 上限：单次 45 秒、累计 **90 秒**、最多 **3 次**。三个数必须同时成立：3 × 30 = 90 正好用满，
  只改其中两个会得到「次数够了但累计早已耗尽」这种自相矛盾的行为（本轮真实踩过一次）。
- 等待与看门狗共用取消信号，期间不 pulse activity（不骗自己的超时）。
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
- **未实测**：上游签到活动的真实字段与领取结果形状（解析保持宽容，失败原样上抛）。

## 仍未做

- 队列历史（qoder2api 有 `/api/queue/log`，我们只做本回合的等待与最后一次位置，不留历史）。
- 显式缓存（本线路仍只做稳定前缀 + 命中率统计，未发任何缓存字段——上游没有公开的缓存参数文档）。
