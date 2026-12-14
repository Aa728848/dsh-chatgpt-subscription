# 逆向模式（reverse）

面向逆向工程和 Jeopardy CTF 的图/frontier 预设。Steward 守人类边界；Cell 按显式路线自治；Worker 自取 action；独立 verifier 负责验收。

`reverse_board` 只由本预设的 `reverse-board` 行挂载；dispatch 和其他预设没有该工具。本预设启用 Code Mode，原生白名单仅保留 `code_run`、`cache_warmup_result`、`reverse_board`、`progress_update`、`structured_output` 与 `consult_advisor`（不暴露 `dispatch_ledger` 或外部 MCP 原生 schema，也刻意不挂载 `present` 以保持纯分析工具面）；其余工具在 `code_run` 内经 `await tools.<name>(...)` 调用。顶部系统提示仅保留核心平面与图不变量，完整节点/边词表、正交路线、验收门禁与交接细则可通过 `reverse_board { action: "guide", topic }` 按需查询，操作被拒时工具自动附带可执行纠偏提示。开启子代理模型选择时，先查 `list_subagent_models({})` 并向 `subagent` 传拆分的 `provider` / `model`（`subagent_fork` 不传路由）。支持子预设锁定的宿主会将子代理固定到 `reverse`。

## 初始化

```json
{
  "action": "init",
  "goal": "Recover the validation algorithm",
  "authorization": "operator-approved local challenge",
  "roots": ["C:/challenges/sample"],
  "resources": ["device:*", "port:4321"],
  "artifacts": [{ "attrs": { "path": "C:/challenges/sample/target.apk" } }],
  "criteria": [
    { "id": "algorithm", "text": "Recover the validation algorithm", "required": true },
    { "id": "reproduction", "text": "Reproduce it independently", "required": true }
  ],
  "budget": { "deadline": "2026-12-07T12:00:00.000Z", "maxActions": 40, "maxAgents": 6, "diversityReserve": 0.2 }
}
```

`reverse_board` 会对登记的元数据路径（解析符号链接/联接点防逃逸）、`deny` 规则和资源租约做宿主校验，但不替代宿主沙箱对直接 `fs` / `shell` 读写的访问控制。Jeopardy 可设置 `engagement: "jeopardy"` 与 `flagFormat`，并自动增加 flag 复现条件（线性时间通配符匹配，无正则回溯）。运行目录与 JSONL / evidence / brief 文件在 POSIX 上以 `0700` / `0600` 仅属主权限创建。

## 显式路线

非根 Cell 必须声明正交路线；相同 `surface/method/toolFamily` 的活跃路线会被拒绝：

```json
{
  "action": "cell",
  "operation": "open",
  "cell": "java-static",
  "route": {
    "surface": "java",
    "method": "static",
    "toolFamily": "jadx",
    "expectedArtifact": "Java call graph",
    "stopWhen": "entry and validation call chain are identified",
    "timeboxSeconds": 600,
    "maxAttempts": 3
  }
}
```

路线按证据产出、支持/证伪/不确定结果和 verified Finding 统计；达到时间盒或最大尝试次数后不再出现在 frontier。

## 工作循环

1. Steward 可只读调用 `frontier`；Cell/Worker 调用后会绑定自己的 Cell，再优先用 `claim` 的 `operation:"next"` 原子领取。`frontier` 隐藏有效 claim，并返回 `ready`/`blocked`/`empty`、`available`、`activeClaims` 与 Goal `criteria`；没有动作时不要轮询或等待 TTL。
2. 用 `record` 写图，用 `evidence` 给任意节点或边写命令、hash、复现步骤和正文。Fact 必须有自己的 evidence 事件才会进入 `observed`，内联 `attrs.evidence` 不算；Hypothesis、Experiment 可以低成本探索；Finding 仍走严格证据门。边的端点必须同 Cell；独立 Finding 证据必须使用该 Finding 的 verify claim。
3. claim 受路线时间盒约束；run deadline 禁止新 claim 和 renew，但已有任务可在自己的时间盒/TTL 内落盘结果。release 可清理过期 claim 且只能执行一次；merge 前源 Cell 必须没有活跃 claim。
4. Finding 写入证据后进入 `observed`，`frontier` 先产出 `reproduce` 动作；记录 `reproduced` 后才产出 `verify` 动作，由另一个 actor 独立复现并记录 `verified`。Finding 必须在 `attrs.criteriaIds` 中关联 Goal 条件；producer 不可改，criteria 与 Jeopardy `attrs.submission` 在证据出现后冻结。
5. 非 Steward 成员结束任务并释放活跃 claim / lease 后，可调用 `reverse_board { "action": "member", "operation": "release" }`（或由 Steward / 同 Cell 传 `targetActor` 释放）归还 `maxAgents` 名额，无需关闭整个 Cell。执行层守卫会禁止 `Subworker`（depth ≥ 3）继续调用 `subagent*`，并禁止所有子平面调用 `ask_user_question`（改为写 `Question` 节点）、`plugin_manager`、`present`、`ralph` 与 `workflow`。
6. `finish propose` 只有覆盖全部必需条件时才接受，Jeopardy 还要求提交值匹配 `flagFormat`；settle 前必须没有活跃 claim 或 lease。截止/预算耗尽后仍可完成已覆盖的验收，未完成时 Steward 使用 `stop` 保留部分证据。
7. 宿主每 60 秒检查一次运行状态，并先等待根 Steward 当前回合结束后再判断和投递；用户中止后暂停到下一回合，会话归档后停止，heartbeat 回合连续失败会退避。仅在存在过期 claim、待处理 handoff、待结算 `finish propose`、新验证通过的 Finding、已 observed/reproduced 且没有活跃 claim 的待复现/待验证 Finding、开放 `Question` 或到期/预算耗尽告警时唤醒；同一状态只提醒一次，普通图事件不会重复触发。`watchdog` 只读返回未过期/已过期 claim 和待处理 handoff；Steward 可用 `claim expire` 回收过期 claim、用 `handoff cancel` 取消不会完成的请求。连续两分钟无实质进展只作为观察结果，不催促、不交接、不中断正在工作的成员。
8. 只打开闲置会话或重启宿主，不会因旧的过期 claim、待验证事项或其他历史提醒自动开启回合。发送真实消息后可继续处理，重新打开后新到期的 claim 仍会提醒。历史记录保留，心跳不会自动清理。

心跳间隔由预设行的 `stewardWakeSeconds` 配置。运行数据位于 `${DSH_HOME}/reverse/<rootSessionId>/`；不要直接编辑事件文件。完整协议见 `docs/reverse-preset-plan.md`。
