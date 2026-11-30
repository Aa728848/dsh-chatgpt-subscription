# 班组模式（team）

在调度模式之上加一层横向协作：常驻工人共享一块公告板，按名字点名唤醒，验证者只报不修。
**分诊、拓扑选择以外的流程、任务书、验收，全部沿用调度模式**——它不是第二种调度哲学，是同一套
流程的 Team 拓扑变体。

## 什么时候用

- 3 个以上正交子任务，而且它们**在运行中需要交换信息**（A 的产物是 B 的输入，B 还要回头问 A）——
  纯并行、彼此不说话的活仍然用调度模式的 Fan-out，不要开班组。
- 需要一个和作者分离的验证者，而 Lead 自己读不动那么多 diff。

## 与调度模式的三点差异

| | 调度模式 | 班组模式 |
|---|---|---|
| R1 拓扑 | Lead-Core / Hybrid / Fan-out | 多一个 `Team` 分支 |
| 通信 | 只有父子：任务书下行、报告上行 | 板 + 点名：工人之间可以互相叫醒 |
| 验收 | Lead 独占（R6） | 不变；验证者只是**证据生产者**，验收权仍在 Lead |

新增的 R-T 五条规则：板（**两份制品**：任务板管工作与归属，仓库外的 append-only `board.jsonl` 管叙事，按 `#seq` 引用）、点名（`send_message`）、
挂起（`wait_agent` 有界收件箱等待，不是轮询）、规模（按 `list_agents` 槽位池现算，最后一席留验证者）、
归约（每 2–4 名工人一个验证者，只报不修）。

## 前提与边界

- 基线是 **harness 0.2.1-rc.2**：拓扑依赖 `@deepseek-ai/dsh-tool-subagent-control` 提供的
  `send_message` 与 `wait_agent`；另外两行（`agent-team` + `tool-agent-team`）挂上团队域，
  让任务归属、修订号与 `write_scopes` 跨重启存活，并给新会话默认打开 Team 模式。
  解析不到这两行的代次会被 `resolvePreset` 整对丢掉，预设照常可选，只是没有持久任务板。
- 规模不写死：派发前读 `list_agents` 的 `limit` 与 `running`（根会话不计入），常驻工人 ≤
  `limit - running - 1`，最后一个槽位留给验证者；没有剩余槽位就不加人，把活排队。读不到
  `list_agents` 的宿主回落到 4。并发靠切任务，不靠加人头。
- `wait_agent` 是有界阻塞（10s–1h），不是零成本睡眠：空转的工人仍占槽位。
- `board.jsonl` 落在 **DSH home 的 `team/<run>/`**（和 `sessions/`、`logs/` 同级），**交付后保留**，供事后复盘；插件加载时把超过 30 天的板剪掉，所以它是有期限的档案，不是无限堆积。任务板不需要清理，它跟着会话存储走。
- 写板只能用 shell 追加（`>>`），**不许**用 `write`/`edit`：后者是覆盖与唯一匹配语义，多个工人并发会丢行、`#seq` 会重号。
- 复盘读的是这块板：交付不再删除，`#seq` 从此是稳定的引用；要清理只靠 30 天保留期，不要手工删当次运行的板。
- 受限沙箱下临时目录可能不可写；那种情况就把叙事留在任务 description 里，别伪造一块板。

## 维护

persona 只有一份增量，写在 `src/host/runtime/presets/agent-preset.ts` 的 `applyTeamDelta()` 里，
锚点是调度模式 persona 的 `parallel/routing gain`（R1 的 Fan-out 条目）与 `## R2 · Model Routing`。
本目录的 `agent.cordis.yml` 是「调度模式那份 + 同一份增量」的展开结果，改调度模式后要重新展开；
测试会比对 YAML 去缩进后的 persona 与 `TEAM_PRESET` 的 persona 是否逐字相等，漂移会直接失败。

## 团队任务板：宿主提供，预设不挂

试过让本预设挂上 `agent-team` + `tool-agent-team`，宿主直接报：

```
agent-team (@deepseek-ai/dsh-agent-team): service "agentTeams" has been registered at <TeamService>
```

也就是说 **`agentTeams` 这个 provider 属于宿主 base 组合**，预设再挂一份就是重复注册，整份预设会变成"加载失败"、在选择器里不可用。
所以本预设**一行板子都不挂**，挂载形状与调度模式完全一致（这一点有测试钉住）。

要用任务板，就在根会话的模型菜单里打开 **Agent teamwork**。打开后宿主会注入 `team:policy`
段并下发 `team_task_*` 工具；关闭时本预设退化为"只有 `board.jsonl` 一份工作清单"。
T1 写的就是这两态：**有板就镜像过去，没有就只用板文件**。

宿主 `team:policy` 里三句与本预设相关的话：

- 所有成员共享同一个工作目录，`write_scopes` 只是建议、不是锁。
- 流程是 list → get → 用当前 revision claim → 干活 → complete；任务就绪不会自动启动拥有者。
- **"Task changes do not end wait_agent calls, add inbox messages, or start idle agents"**：
  完成任务不叫醒任何人，所以干完的人要自己 `send_message` 点名下一个动作人（T2 记的就是这条）。

面板不用我们写：Web 客户端自带 `dsh-client-ui-agent-team`，在会话面板的 Shared tasks 段落里
按"进行中 → 待办 → 已完成"列出任务板，Team 模式一开就出现。叙事文件不在面板里。

上限：单板 256 个任务、`description` 16384 字符、`subject` 200 字符。
