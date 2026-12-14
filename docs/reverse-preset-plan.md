# 逆向预设（reverse）实现说明

> 状态：图协议、显式路线、验收覆盖、实质进展、正式停止和 Steward 心跳均已实现；`team` 已由 `reverse` 替换并从 bundled preset 集合退役。

## 1. 边界与隔离

- `reverse` 使用独立 persona，不继承 dispatch 的 R0–R9、R5/R6 或 plan-mode pipeline。
- `reverse_board` 只由 `presets/reverse/agent.cordis.yml` 的 `reverse-board` row 挂载；`src/index.ts` 不 import 该 entry。
- Steward 负责授权、Goal、结构化验收条件、路线 Cell、人工提示、stop/finish settle 和报告；Cell/Worker 从 frontier 自取动作。
- 心跳只唤醒 depth 0 的 Steward，不直接修改图、不自动改派、不生成结论。

## 2. 数据与恢复

```text
${DSH_HOME}/reverse/<rootSessionId>/
  graph.jsonl          # 全局 hash-chain 事件日志，重建事实源
  cells/<cell>.jsonl   # Cell 分片
  claims.jsonl         # claim acquire/renew/release
  leases.jsonl         # 资源租约
  audit.jsonl          # denied/handoff/stop（旧运行可能含历史 watchdog 事件）
  evidence/<id>.txt    # 可选证据正文，记录实际 SHA-256
  briefs/<cell>.md     # Cell brief 与路线契约
  run.lock             # pid 活锁；防止其他活进程打开同一 run
```

所有变更经进程内 async mutex 串行；重建逐行检查 seq、prev 和 hash。新事件写入 `v:2`，旧 v1 reader 会拒绝降级读取，新 reader 继续接受 v1：旧 Goal 派生一个必需 criterion，旧 Finding 在投影中关联该 criterion（不改写签名事件），旧 `findingId` 证据规范化为 `targetId` + `targetKind=Finding`，旧 claim 重建 routeId、actionType 和 targetId。旧 Jeopardy Goal 派生 `flag` criterion；没有结构化提交值时保留 v1 完成语义，有提交值时仍校验格式。

## 3. 工具动作

| action | 语义 | 权限 |
|---|---|---|
| init | Goal、结构化 criteria、授权、roots/resources/deny、预算、artifact 内容索引 | Steward |
| frontier | Cell 内可领取动作、路线分数与时间盒；隐藏有效 claim，返回 ready/blocked/empty、available 与 activeClaims | Steward 只读；Cell/Worker/Subworker 绑定后读取 |
| claim | next/acquire/renew/release；TTL、fencing、路线时间盒、run deadline；Steward 可用 expire 回收已过期 claim，release 重复执行被拒绝 | Cell/Worker/Subworker；expire 仅 Steward |
| record | 节点与边；Fact/Hypothesis/Experiment/Finding 使用受控状态转换；边端点必须同 Cell 且 edge id 不可改 | 持有效 claim |
| evidence | 命令/hash/复现步骤与正文，绑定任意 node 或 edge；独立 Finding 证据必须使用该 Finding 的 verify claim | 持有效 claim |
| cell | open 需要显式 route；close 可由所属 Cell 执行；merge 仅 Steward 且源 Cell 不得有活跃 claim | Steward/Cell |
| lease | scope 内资源的 acquire/renew/release | Cell/Worker/Subworker |
| handoff | request/complete/cancel；完成只释放仍活跃的 claim 一次，cancel 清理不会完成的请求 | Steward 请求/取消，holder 完成 |
| watchdog | 只读返回实质进展、未过期/已过期 claim、待处理 handoff、deadline 和 budget；不自动催促、交接或停止，也不追加事件 | Steward |
| finish | propose 需要 verified Finding 覆盖全部必需 criterion；Jeopardy 校验 `attrs.submission`；settle 要求无有效 claim/lease | Worker propose，Steward settle |
| stop | 以 deadline/budget/watchdog/operator 终止；保留部分结果，不等同验收 | Steward |
| report | 图派生的覆盖、路线、预算、指标和风险 | Steward |
| audit | 最近事件，包括 denied | Steward |

Cell 首次 frontier 绑定一个 open Cell；Worker/Subworker 继承父级 Cell。Steward 的 frontier 不绑定、不领取，只读查看全部或指定 Cell。关闭的 Cell 不再暴露动作、领取、写入或获取租约。最多三个同时开放的路线 Cell；关闭后可复用名额。`maxAgents` 按开放 Cell 中的活跃成员强制，`maxActions` 在 acquire 强制。

## 4. 证据与状态机

- Fact：proposed/queued → observed 只能由 evidence 写入。
- Hypothesis：proposed/queued → running → supported/refuted/inconclusive；结论需要该 Hypothesis 的证据。
- Experiment：proposed/queued → running → completed/failed；completed 需要证据和 `attrs.outcome`，failed 也需要失败输出证据。
- Finding：proposed/queued → observed → reproduced → verified；verified 需要不同 actor、该 Finding 的 verify claim、独立 evidence 和 reproduction 步骤。
- Finding 必须通过 `attrs.criteriaIds` 关联至少一个 Goal criterion；未知 criterion 被拒绝。producer 始终不可改；criteria 与 Jeopardy `attrs.submission` 在 evidence/observed 后冻结。
- evidence ID 确定性生成；重复提交同一证据返回已有记录，不产生新事件或新进展。

## 5. 路线、预算与时间盒

非根 Cell 的 route 包含 `surface`、`method`、`toolFamily`、`expectedArtifact`、`stopWhen`、`timeboxSeconds`、`maxAttempts`。route ID 由前三项规范化后确定性生成；活跃 Cell 不允许重复 route ID，同一 tuple 不允许改用冲突契约，route Cell 内的节点也不能覆盖 Cell 契约。

路线统计按 route ID 聚合 attempts、evidence、supported/refuted/inconclusive、verified 和 elapsedMs。frontier 与 `claim next` 都按 route 保留默认两个 elite 动作；`reproduce`/`verify` 是状态门动作，排序时优先于 Artifact `ingest`/`enumerate`，避免待验收的 Finding 被同路线的大量产物操作挤出 frontier；`maxAttempts` 耗尽的路线不再产生动作。

`diversityReserve` 默认 0.2。接近 `maxActions` 时，只要仍存在未尝试路线，原子 `claim next` 只从这些路线选择；显式 `acquire` 绕过保留会返回 `DIVERSITY_RESERVE`。Run deadline 禁止新 claim、renew、Cell open/merge 和 lease acquire/renew；已有 claim 仍可在自己的路线时间盒/TTL 内写入结果。

## 6. 实质进展与心跳

只有以下事件推进 `progress`：新 evidence、新/变化的 artifact hash、有证据的 Experiment outcome、Hypothesis outcome、Finding reproduced/verified。普通 node/edge 写入和重复 evidence 不算进展。每个 run 保留完整进展指纹集合，旧 hash 不会因历史窗口淘汰而重新计为进展。

`reverse-board` 在 `agent/created` 上为已有 run 的 depth 0 Agent 安装可释放定时器；`init` 成功后也会启动。每次检查先等待 Steward 当前回合结束，再从最新状态判断并投递去重 notice；忙碌期间不会注入或累计待发心跳，回合结束后再判断。存储探测期间若 Agent/插件被释放，会在唤醒前再次检查并退出。非有限配置回退到 60 秒默认值并限制在 1 秒到 10 分钟之间。run settled/stopped 后定时器自行释放。

重新加载时，已有的 verified Finding 和开放 Question 不算新增里程碑。接管时没有未过期 claim 的 run，以已有的过期 claim、handoff、待结算提案、复现/验证动作和预算告警作为去重基线，不因浏览历史而开启回合。真实用户输入会解除这次静默，普通通知不会。接管后才过期的 claim 或新到达的截止时间即使发生在首拍前也会提醒；活跃任务仍可及时交接。心跳不写入图，过期记录仍由 Steward 查看和回收。

watchdog 使用 `progress.lastSeq/lastAt`，同时返回 `secondsSinceProgress`、`deadlineExceeded`、`budgetExhausted`。它是只读观察：重复调用不会追加 watchdog 事件，也不会累积恢复计数或 `needsHuman` 状态；旧运行里的历史 watchdog 事件仍可读取。活跃 claim 连续两分钟无实质进展（从最近一次进展或该 claim 创建时起算）只把 `stalled` 标记为观察结果；stall 不会请求 handoff、不会催促、不会中断 worker，也不会自动停止 run。只有 claim 过期、待处理 handoff、待结算提案、新验证通过的 Finding、已 observed/reproduced 且无活跃 reproduce/verify claim 的 Finding、开放 Question、到期/预算告警或 holder 明确报告不可恢复失败才需要 Steward 介入；同一状态只唤醒一次，无关图事件推进 seq 不会重复触发；普通 evidence/artifact 写入和“暂时无活可做”都不会唤醒，避免停掉子代理后又被自动拉起。

## 7. 报告与指标

报告增加 criteria coverage、Hypotheses、Experiments、无证据 Facts、route stats、budget use、progress、stop 和指标：独立假设/小时、证据/小时、路线切换、重复动作率、非进展事实率、证据型实验数和 verified Findings。路线耗时与切换从事件日志重放，包含过期 claim 和旧 v1 claim 的重建路线，释放耗时在 claim TTL 处封顶；活跃 lease 也会进入残余风险。

## 8. 明确边界

- 心跳只提醒，不自动改派或自动 stop；stall 只作为观察噪声，不催促、不中断正在工作的成员。最终停止和完成仍由 Steward 明确调用工具。
- 路线评分完全确定性，不在 claim 锁内调用模型。
- 第一版不做 UI，不做跨机器队列。

## 9. 验证覆盖

- reverse-store：并发单赢家、时间盒/截止、stop、验收覆盖、通用证据、状态机、实质进展、路线预算、watchdog/handoff、旧 v1 重建、hash-chain 和报告指标。
- reverse-tool：entry 挂载/卸载、plane 权限、Cell 继承、显式路线、generic evidence、stop、denied 审计和心跳去重/释放。
- reverse-policy：路径/资源边界、确定性 ID、路线契约、UCB、route elite cap 和 maxAttempts。
- agent-preset/preset-sync：YAML 与声明一致、persona 同步、dispatch 无 reverse-board。
