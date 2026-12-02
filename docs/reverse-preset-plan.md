# 逆向预设（reverse）实现说明

> 状态：核心图协议已实现；`team` 已被 `reverse` 替换并从 bundled preset 集合退役。`dispatch` 不变。

## 1. 边界与隔离

- `reverse` 使用独立 persona，不继承 dispatch 的 R0–R9、R5/R6 或 plan-mode pipeline。
- `reverse_board` 只由 `presets/reverse/agent.cordis.yml` 的 `reverse-board` row 挂载；`src/index.ts` 不 import 该 entry。
- `BUNDLED_PRESET_IDS = [dispatch, reverse]`；`RETIRED_PRESET_IDS = [team]`，同步只清理旧 team 预设目录。
- Steward 负责授权、Goal、Cell 开关、人工提示、finish settle 和报告；Cell/Worker 从 frontier 自取动作。

## 2. 数据与恢复

```text
${DSH_HOME}/reverse/<rootSessionId>/
  graph.jsonl          # 全局 hash-chain 事件日志，重建事实源
  cells/<cell>.jsonl   # Cell 分片
  claims.jsonl         # claim acquire/renew/release
  leases.jsonl         # 资源租约
  audit.jsonl          # denied/handoff/watchdog
  evidence/<id>.txt    # 可选证据正文，记录实际 SHA-256
  briefs/<cell>.md     # Cell brief
  run.lock             # pid 活锁；防止其他活进程打开同一 run
```

所有变更经进程内 async mutex 串行；重建逐行检查 seq、prev 和 hash。路径按 roots/deny fail-closed，资源按 resources 精确键或 prefix* 匹配。

## 3. 工具动作

| action | 语义 | 权限 |
|---|---|---|
| init | Goal、授权、roots/resources/deny、预算、artifact 内容索引 | Steward |
| frontier | Cell 内可领取的确定性动作、UCB 分数与路线岛；隐藏有效 claim，返回 ready/blocked/empty、available 与 activeClaims | Cell/Worker/Subworker |
| claim | next/acquire/renew/release；TTL、fencing、STALE_FENCING；next 在同一锁内选动作并建 claim，冲突或 NO_ACTION 直接停止，不等待到期 | Cell/Worker/Subworker |
| record | Step/Fact/Artifact/Function/Finding 等节点与边 | 持有效 claim |
| evidence | 命令/hash/复现步骤与证据正文，绑定 Finding | 持有效 claim |
| cell | open/close/merge，写 brief；Cell 只能操作自己 | Steward/Cell |
| lease | scope 内资源的 acquire/renew/release | Cell/Worker/Subworker |
| handoff | request/complete；完成释放 claim，action 保持开放 | Steward 请求，holder 完成 |
| watchdog | 无进展轮转或 claim 超过 10 分钟时请求 handoff，返回 claim 年龄；最多两次恢复请求、needsHuman | Steward |
| finish | propose 仅接受 verified Finding；settle 要求无有效 claim；后续事实使 intent 失效 | Worker propose，Steward settle |
| report | 图派生 Markdown 或 JSON | Steward |
| audit | 最近事件，包括 denied | Steward |

Cell 首次 frontier 绑定一个 open Cell；Worker/Subworker 继承父级 Cell。最多三个 Cell；`maxAgents` 在 bindMember 强制，`maxActions` 在 acquire 强制。

并发按可领取 action 而不是 Cell 计数。新 Cell 的 frontier 只有一个 `plan` 兜底动作，不要为它同时派多个 Worker；`frontier` 对模型隐藏有效 claim，因此 blocked/empty 表示当前无活可接，不是 Cell 完成。`claim` 的 `next` 操作在同一把锁内完成选动作和建 claim，两个 Worker 不会拿到同一动作；没有可领动作时返回 `NO_ACTION`，不能等 TTL。`frontierView` 的 `available` 是过滤 claim 后的总数，不受展示 `limit` 截断；`activeClaims` 按该 Cell 的动作 ID 匹配，Cell merge 后仍能正确归属。

## 4. 证据门

Finding 只能从 proposed/queued 开始；evidence 使其 observed；有证据后才能 reproduced。verified 要求 reproduced、不同 actor、以及该 actor 的独立 evidence 和 reproduction 步骤。producer 不能认领自己的 verify action；verifier 记录 verified 后释放 verify claim，否则 settle 会被 CLAIMS_ACTIVE 拒绝。finish 只接受 verified Finding。

## 5. 路由与模板

Frontier 用 goalProximity、evidenceValue、confidence、novelty、cost、risk、duplication 和 UCB exploration 排序，每个 island 默认保留两个 elite 动作。Step/Fact 可通过 actionType 指定下一步；Function/Finding/Artifact ID 确定性生成。

Jeopardy 使用 `engagement:"jeopardy"` 和 `flagFormat`，默认验收要求 flag 格式、原 artifact 复现和独立验证。AWD/KOH 不支持。

## 6. 明确的边界

- watchdog 是宿主执行的检查/恢复逻辑，但由 Steward 按约 90 秒调用；没有隐藏的后台定时器。
- DSH 没有提供可靠的“spawn 前为 verifier 保留最后一席”拦截 seam；该条仍是 persona 编排指导，不冒充宿主硬保证。
- 默认路由完全确定性；未接入 LLM 重排，避免在 claim 锁内引入不可控模型调用。未来若增加，只能在 frontier 读路径超时时回退到 UCB。
- 第一版不做 UI，不做跨机器队列。

## 7. 验证覆盖

- reverse-store：并发单赢家、renew/release/stale fencing、独立 verifier、证据文件、finish 失效、资源 scope、artifact 索引、Cell 隔离、watchdog/handoff、预算、hash-chain 重建、Jeopardy。
- reverse-tool：entry 挂载/卸载、plane 权限、Cell 继承、denied 审计。
- reverse-policy：路径/资源边界、确定性 ID、UCB、island elite cap。
- agent-preset/preset-sync：YAML 与声明一致、dispatch 无 reverse-board、team 退役。
