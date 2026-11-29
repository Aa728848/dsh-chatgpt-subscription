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
