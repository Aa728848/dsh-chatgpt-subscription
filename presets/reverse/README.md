# 逆向模式（reverse）

面向逆向工程和 Jeopardy CTF 的图/frontier 预设。Steward 守人类边界；Cell 按显式路线自治；Worker 自取 action；独立 verifier 负责验收。

`reverse_board` 只由本预设的 `reverse-board` 行挂载；dispatch 和其他预设没有该工具。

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

路径越界、deny 命中和未声明资源会被宿主拒绝。Jeopardy 可设置 `engagement: "jeopardy"` 与 `flagFormat`，并自动增加 flag 复现条件。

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

1. Steward 可只读调用 `frontier`；Cell/Worker 调用后会绑定自己的 Cell，再优先用 `claim` 的 `operation:"next"` 原子领取。`frontier` 隐藏有效 claim，并返回 `ready`/`blocked`/`empty`、`available` 与 `activeClaims`；没有动作时不要轮询或等待 TTL。
2. 用 `record` 写图，用 `evidence` 给任意节点或边写命令、hash、复现步骤和正文。Fact、Hypothesis、Experiment 可以低成本探索；Finding 仍走严格证据门。边的端点必须同 Cell；独立 Finding 证据必须使用该 Finding 的 verify claim。
3. claim 受路线时间盒约束；run deadline 禁止新 claim 和 renew，但已有任务可在自己的时间盒/TTL 内落盘结果。release 可清理过期 claim 且只能执行一次；merge 前源 Cell 必须没有活跃 claim。
4. Finding 必须由另一个 actor 独立 verify，并在 `attrs.criteriaIds` 中关联 Goal 条件；producer 不可改，criteria 与 Jeopardy `attrs.submission` 在证据出现后冻结。
5. `finish propose` 只有覆盖全部必需条件时才接受，Jeopardy 还要求提交值匹配 `flagFormat`；settle 前必须没有活跃 claim 或 lease。截止/预算耗尽后仍可完成已覆盖的验收，未完成时 Steward 使用 `stop` 保留部分证据。
6. 宿主每 90 秒只唤醒根 Steward；Steward 调用 `watchdog` 和 `frontier` 后决定继续、换路、交接或停止。

心跳间隔由预设行的 `stewardWakeSeconds` 配置。运行数据位于 `${DSH_HOME}/reverse/<rootSessionId>/`；不要直接编辑事件文件。完整协议见 `docs/reverse-preset-plan.md`。
