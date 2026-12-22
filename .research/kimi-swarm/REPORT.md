# Kimi Code 1.7.2：AgentSwarm（实际“蜂窝”设施）静态逆向报告

> 范围：只读取安装的 `Kimi Code.exe` 元数据及 `resources/app.asar`；没有执行 Kimi、没有修改安装、没有联网。所有 `@数字` 是提取后的 `out/controller-B74PGUbB.cjs` 的 UTF-16 字符偏移（JavaScript `slice` 索引）；关键锚点、行列与原 ASAR 绝对字节偏移保留在本报告中；过程证据已在交付清理时移除。

## 0. 结论

1. 安装物内没有名为 `hive`、`cell`、`comb`、`honeycomb` 的独立多代理机制，也没有这些词作为标识符。真正的实现名是 **swarm / AgentSwarm / swarm mode**。它是一个主代理会话内的**批量子代理工具**，不是独立服务、蜂巢数据库或对等网络。
2. 一个批次由主代理（caller）发起，最多 128 个成员。成员是现有 subagent 基础设施上的普通子代理：新建项走 `subagents.spawn`，恢复项走同一 owned subagent 的 `resume/retry`。新成员的模型/类型在创建时决定；恢复成员保留原类型和模型。
3. 并发不是固定 128 路：默认没有硬并发上限；调度器先立即启动最多 5 个（受可选并发上限约束），之后每 700 ms 再放行一个。`KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY` 可设正整数硬上限。遇到供应商限流后进入单向的保守模式：保持并发名额、单任务指数退避、重排到队首、复用原 agent，并在静默 3 分钟后每次增加 1 个名额。
4. 成员之间没有讨论、投票、消息邮箱或自动语义验收。父代理只能看到最后的一段 XML 汇总；`completed` 的含义仅是子代理的 `completion` Promise 已兑现。部分失败仍是正常工具返回，父模型需自己检查 `<subagent outcome=...>` 并决定是否 `resume_agent_ids`。
5. 少量但有意义的协议细节：`{{item}}` 逐项全量替换并对新项结果去重；恢复项排在新项之前；XML 只转义 `item` 和 `stop_reason` 属性，正文以及 `agent_id/state/outcome` 不转义；`stopReason` 存在不会把批次状态从 `completed` 改成别的值，但会触发 `<resume_hint>`。

## 1. 样本、文件与命名证据

- 安装包版本：`kimi-code-app` 1.7.2，入口 `out/main.cjs`。主程序 249,814,304 bytes；`app.asar` 26,956,642 bytes，SHA-256 `d7f4c28aece75e26ac78eb8492612fe5603084ee305eb22aa8bf404404c46241`。
- ASAR：4545 个条目；研究时解出 4273 个内嵌文件用于离线检索，header JSON 1,179,061 bytes，数据起点 1,179,080 bytes。临时解包不保留在仓库中。
- 全部分析集中在 `out/controller-B74PGUbB.cjs`：6,753,201 bytes（UTF-8）/ 6,745,584 个 JS 字符 / 3972 行，SHA-256 `6c2c0a8a56ee26047edd041614ba1ed3bfc3884854a643362cc84a96c2c44f99`。核心 swarm 模块在同一压缩行 **L1428，@3151765–@3180209，共 28,444 字符**；研究时的原文与带偏移切段属于临时过程证据，已在交付清理时移除，本报告保留定位、偏移与结论。
- 研究时对 `out/*.cjs` 的术语扫描结果：`swarm` 176 次、`agentswarm` 38 次、`agent_swarm` 4 次；`hive/honeycomb/comb/cell` 的 ASCII 整词匹配在 controller 中均为 0（原始子串大多是 `archive`、`combine`、`cancelled`）。中文“蜂窝/蜂巢/蜂群/集群/子代理”在 `out` 中均为 0。`swarm` 只在 controller 中出现；`desktop-dist` 无命中。
- 实际命名：`AgentSwarm`（工具）、`swarm`（工具 domain/配置节/插件名）、`swarm_mode`/`swarm_mode.enter`/`swarm_mode.exit`（持久状态事件）、`swarmMode`（投影布尔值）、`agentSwarmService`/`sessionSwarmService`（agent/session 服务）、`swarmItem`（原始输入项标签）、`swarmIndex`/`swarm_index`（成员序号）、`agent_swarm_result`（返回值根标签）。压缩类 `czt` 只从错误串 `AgentRunBatch.run() can only be called once.` 得知其内部称为 **AgentRunBatch**。
- 相邻但不同：安装物还有 `tower` 多代理模式（`tower.spawn`、missions/workers、工作树）；它明确与 swarm 互斥。没有证据把 tower 或任何其他模块叫作 hive。详见 §3 的互斥。

## 2. 角色与装配

`Mzt`（`static name='swarm'`，@3179968，L1429）是注册插件：`contributeAgentService(BL,tzt)`、`contributeService('session',izt,pzt)`、`contributeTool(gzt,wzt,{name:'AgentSwarm',domain:'swarm'})`。

| 角色/对象 | 压缩符号；位置 | 职责 |
|---|---|---|
| 模式服务 agentSwarmService | `BL`；`tzt` @3152287 | 每个 agent 一份，维护 durable 的 swarm 模式，用户入口的 enter/exit，互斥与单批 guard。 |
| 批次会话服务 sessionSwarmService | `izt`；`pzt` @3167062 | `run({callerAgentId,tasks})` 组装任务、关联取消信号、启动调度器，并维护 `inFlight`/派发状态事件。 |
| 批调度器（AgentRunBatch） | `czt` @3154353 | FIFO 队列、尝试级 AbortController/超时、普通节流、限流模式、重试与结果数组。 |
| 成员监视/任务状态机 | `uzt` @3165339 | 为每个任务维护 `task.started/task.terminated` 的 info；将 aborted 投影为 killed；注册父 agent 事件总线。 |
| AgentSwarm 工具 | `wzt` @3175535 | 校验模式、生成执行描述、调用 `runSwarm`，将批次结果或异常变成文本工具结果。 |
| 父代理 caller | `callerAgentId` | 主代理发起一次工具调用；读取最终 XML。它本身不是成员。 |
| 新成员 spawn | `subagents.planSpawn` @4948246、`spawnAttempt` @3168575 | 类型来自 `subagent_type`（缺省 `coder`），经父代理 allowlist/catalog 与模型解析；普通子代理，带 parent/swarm 标签。 |
| 恢复成员 resume/retry | `resumeAttempt` @3169318 | 校验它是这名 callers 的 owned subagent 且 idle；复用同一 agentId，不换模型/类型。 |

新建路径：`planSpawn` 返回 `{profileName, model, modelSource, thinking}`；spawn 在当前环境中创建普通子代理，写入 labels `{parentAgentId: caller, swarmItem: item}`，并通过 `iD` 记录 `swarmIndex` 等元数据。`iD` 位于 @2270100，父代理事件总线派发 `subagent.spawned`。恢复路径不改写 profile；`getSwarmItem` 只对属于 caller 的子代理返回此前保存的 `swarmItem`，供最终结果仍带原 `item` 属性。

工具的每一批任务都被标为 `runInBackground:false`、`detached:false`，因此工具调用等待整批结果，而不是把 128 个后台任务立即还给父代理。

## 3. 入口、模式与互斥

### 3.1 用户/宿主入口

- 高层 RPC 客户端 `client swarm(e)` @5005690：发 `rpc.swarm({sessionId,input})`。
- `client setSwarmMode(e,t)` @5008442：校验 enabled 为 boolean，发 `rpc.setSwarmMode({sessionId,enabled:true,trigger:t})` 或 `{enabled:false}`。
- 后端 `setSwarmMode(e)` @5219604：取 session 主 agent accessor.get(BL)，enabled 则 `.enter(e.trigger)`，否则 `.exit()`。
- 后端 `swarm(e)` @5219724：**先** `setSwarmMode({enabled:true,trigger:'task'})`，**然后** `this.prompt(e)`。这是 `/swarm <task>` 型“本任务以 swarm 运行”的一步入口；普通手动开关则只是 `setSwarmMode(true, trigger)`。
- 启动环境开关 @4741482：session 创建时读 `bootstrap.getEnv('KIMI_CODE_SWARM')`，布尔解析后 `===true` 就对该 agent 调 `enter('manual')`。同一分支中的 `defaultPlanMode` 是独立的 plan 模式，不是 swarm。
- 工具自身不能作为入口：`wzt.resolveExecution` 在 `!swarmMode.isActive` 时返回 `isError:true` 的拒绝文本（@3175111）；`execution` 开始时再次检查，避免模式在解析与执行之间被关掉。拒绝文本提示用户可用 `/swarm` 或 `/swarm <task>`；静态包中 `/swarm` 字面量只出现在这段工具说明里，真正的控制 RPC 是上面的 `swarm`/`setSwarmMode`。

### 3.2 模式状态机和持久化

- `VL=BN('swarm',()=>null).replayable({schema:a.It()})` @3152057；`contributeState(VL)`。当前状态是 `null` 或进入事件携带的 `trigger`；`isActive = state !== null`。
- `QRt` @3151839：`type='swarm_mode.enter'`, `durable=true`, schema `{agentId, trigger:any}`；reducer 若 `trigger==='tool'` 原样保留旧状态，否则发 `xI({agentId,swarmMode:true})` 并把状态设为 trigger。`ezt` @3151965：`type='swarm_mode.exit'`, durable，发 `swarmMode:false` 并回 null。durable + replayable 使启用来源和状态能按事件恢复，并投影到 session 快照/流中的 `swarmMode`/`swarm_mode`。
- `tzt.enter(e)`：`e==='tool'` 抛 `VALIDATION_FAILED: Only the user can turn on swarm mode.`；已 active 则直接返回；否则调 `modeMutex.current?.beforeSwarmEnter()`、dispatch enter、telemetry `swarm_mode_entered`。唯一被代码特别禁用的是 `'tool'`；正常代码路径由宿主 RPC 以 `task` 或 `manual` 进入。
- `shouldAutoExit` 仅当 trigger 为 `task` 或 `tool`。构造器注册 `SP(t,{onEnded:()=>{if(shouldAutoExit) exit()}})`；`SP` @2652604 监听 agent 的 `turn.ended` 并核对 turnId。因此：`manual` 跨轮次保持直到显式 exit；`task`（一步式 `swarm` RPC）在本轮 turn 结束后自动 exit；`tool` 在当前入口被禁且 reducer 也防它启用。
- `exit()` 只在 active 时 dispatch exit，并记 `swarm_mode_exited`。

### 3.3 工具调用批约束与 tower 互斥

- `tzt` 构造器 @3152643 调 `registerToolBatchStarting`：仅 active 时检查同一 model response 的工具调用数组。合法形状只有 `AgentSwarm` 数量为 0，或数量为 1 且该批工具总数为 1。否则在开始执行前 block `{by:'swarm',reason:'agent_swarm_batch'}`。
   - 多个 AgentSwarm：`AgentSwarm must be called one swarm at a time...`；若还混有其他工具，追加 `also must not be combined with other tools in the same response.`
   - 恰一个 AgentSwarm 但混有其他工具：`AgentSwarm must be the only tool call in a model response.`
- `beforeSwarmEnter()` @4299539：若 tower active，以 `mode-mutex` exit tower。反向 `beforeTowerEnter()` 会 exit swarm；tower active 时另有 veto @4343847：`AgentSwarm is not available while tower mode is active...`。这是两个独立多代理模式，不共享 worker 池。

## 4. 工具输入契约与任务构造

参数 schema `hzt` @3171783，`.strict()`；编译后作为工具 `parameters`。字段如下：

| 字段 | 约束/语义 |
|---|---|
| `description` | 必填、trim 后非空；整批简称，用来拼每个子任务的显示名。 |
| `subagent_type` | 可选、trim 非空；只作用于新 spawn 项，缺省 `coder`；现有恢复项不换类型。 |
| `prompt_template` | 可选、trim 非空；只要有 `items` 就必填且必须含精确占位符 `{{item}}`；若提供但缺占位符，即使没有 items 也会被校验拒绝。 |
| `items` | 可选字符串数组，每项 trim 非空，单项最多 128；每个元素生成一个新子代理。 |
| `resume_agent_ids` | 可选 map：现有 subagent agentId -> 恢复时给的 prompt；两端 trim 非空。对象项顺序迭代，恢复任务全部排在新 spawn 之前。 |
| `model` | 可选模型 alias，只用于新的 item-spawn 子代理；没有 items 而只有 resumes 时设置会报 `Cannot set model when resuming existing agents without items...`；恢复项保持原模型。 |

`Tzt(e,getItem)` @3177375 在任何任务启动前校验/展开：
1. 总成员数 = `items.length + Object.keys(resume_agent_ids).length`；若无恢复项则至少 2 个 items，有恢复项则允许 0 items；总数上限 128（schema 单数组上限与总上限都检查）。
2. trim 输入；仅当 items 非空时要求 template；所有提供的 template 必须包含 `{{item}}`。
3. 每个恢复项生成 `{kind:'resume',index,agentId,item:await getItem(agentId),prompt}`；`getSwarmItem` 只返回 caller 拥有的子代理的旧 `swarmItem`，不存在/非本人时只得到 undefined，不做存在性报错；真正 `requireOwnedSubagent` 在启动该成员时执行。
4. 新项用 `template.split('{{item}}').join(item)`（全量替换），按**展开后的 prompt** 查重；重复时抛 `Duplicate subagent prompts from items i and j. AgentSwarm requires distinct subagents.`。查重 map 只记录新项，恢复 prompt 不参加此 map。
5. `index` 从 1 连续编号：先是所有 resumes，再是 items。新项 spec 为 `{kind:'spawn',index,item,prompt}`。

`runSwarm(e,t,n)` @3176345：若 items 非空，先 `planSpawn({callerAgentId,profileName:subagent_type,model})`，得实际 profile `r.profileName`，否则仅恢复时用占位 `'coder'` 给 label 但实际 profile 在 resume 时从已有 agent 读取。每个任务的 timeout 取 `bzt(config)`（默认 **7,200,000 ms = 2 h**）；配置键 `swarm.timeoutMs`，env `KIMI_CODE_SWARM_TIMEOUT_MS` 仅接受 >=1 的整数。每个 task 携带 `parentToolCallId=toolCallId`, `swarmIndex=index`, `runInBackground:false`, `signal` 和原输入 `item`；显示 description 为 `${batchDescription} #${index} (${kind==='resume'?'resume':resolvedProfile})`。

工具执行描述（`resolveExecution`）：`Launching agent swarm: ${description}`；display `{kind:'agent_call',agent_name:'swarm (N subagents)',prompt:description}`；审批规则名 `AgentSwarm`；`accesses=AT.all()`。研究时解码了完整工具说明；临时解码文件已在交付清理时移除。

## 5. 调度、并发、限流、取消和超时

### 5.1 会话包装 `pzt.run`

- `inFlight` 以 `callerAgentId` 为键保存本批 AbortController；`cancel({callerAgentId})` 用特殊的用户取消理由 `FT()` abort。
- 创建父级批次 controller；给每个 task 再建 controller，通过 `RT` 双向转发外部 task.signal 和批次 signal；这些 controller 用于 pending/active 的逐任务取消。
- 构造 `uzt` 成员监视器和一个 `czt` 调度器，传入 `maxConcurrency=lzt()`、batch signal、onStarted/onSettled 和 launcher 回调。`spawnAttempt` 在 spawn 后若发现已取消，会移除刚创建的子代理并抛错。
- `d.then(settle all, failAll)`，`.finally` 移除 signal listener/清 inFlight；返回的 Promise 最终是任务结果数组。

### 5.2 `lzt` 并发配置 @3165091

读取 `process.env.KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY`：未设置/空串返回 undefined；`Number(t)` 必须是正整数否则抛 `VALIDATION_FAILED: ... must be a positive integer, got ...`。undefined 表示本调度器**没有显式并发硬上限**；此时仍受下面的启动节流和全局 128 个任务数约束。

### 5.3 正常模式（FIFO + 启动节流）

`czt` 把每任务状态初始为 `{index,task,retryCount:0,retryReadyAt:0,started:false}`，pending 是 tasks 的顺序副本，results 是同长稀疏数组。`scheduleNormalLaunch` @3155863：
- 连续 `shift()` 启动，条件是已启动总数 `normalLaunchCount < 5`、pending 非空、非限流模式、未达可选 `maxConcurrency`。所以空载时最多先发 5 个；若上限 N<5，则在完成释放后仍可在“总启动数<5”阶段立即补位。
- 第 5 个之后，只要仍有 pending、未限流、未达上限且没有计时器，就设一个 700 ms `setTimeout`：每 700 ms 放行恰好 1 个，然后再 schedule。计时器在限流/结束/清理时清除。
- 每个尝试有独立 AbortController、`{state,controller,cleanup,ready:false,timedOut:false}`，加入 active。`runAttempt` 按 `state.retryAgentId` 选择 `launcher.retry(existingAgentId, opts)`，否则按 task.kind 选择 `resume(task.resumeAgentId,opts)` 或 `spawn(opts)`。
- 成功启动得到 `{agentId,profileName,model,thinkingEffort,completion}`；`state.agentId` 被写回。`onReady` 将尝试标 ready/任务 started，并调整限流统计。

### 5.4 限流退避（单向降档）

- `runAttempt` 捕获一种被 `Die(error)` 判定的 rate-limit 错误。若该次尝试还不是最后一个未完成任务，`handleAttemptOutcome` 调 `requeueRateLimited(state,agentId)`；否则不再重试，记 failed（保证批次可终止）。
- requeue：`state.agentId` 保留、`retryAgentId=agentId`、`retryCount++`；调用 `launcher.suspended` 派发 `subagent.suspended` 并把监视 info 的 `stateReason` 设为 `Provider rate limit; subagent requeued for retry.`；任务 `unshift` 回 pending 队首。下一次尝试不是新开子代理，而是对原 agentId 发 `kind:'retry'`。
- 每任务延迟 `retryReadyAt = now + createTimeout(retryCount-1,{minTimeout:3000,maxTimeout:Infinity,factor:2,randomize:false})`：首次 3 s，随后 6 s、12 s…指数增长，无上限、无抖动；到期前该任务不会被选中。
- `rateLimitMode` 首次置 true 后本批内不再回普通模式。容量首次按正常模式下已 ready 的成功数 `startedSuccessCount` 初始化（至少 1），随后立刻减 1、下限 1；已处限流模式时后续每次限流报告最多每 2 s 将容量减 1。
- 限流模式里 `scheduleRateLimitLaunch` 先清理普通计时器，按 `rateLimitCapacity` 限制 active 数。`globalRetryIntervalMs` 初始 3 s；ready 前发生限流时取 `max(old*2, 任务延迟)` 增大全局放行间隔；在限流模式中若某尝试变为 ready，全局间隔重置为 3 s，并把下一次最早放行设为 now+3 s。
- 容量恢复：距 `max(lastRateLimitAt,lastCapacityRecoveryAt??0)` 满 **180,000 ms** 后，每次调度可将 `rateLimitCapacity += 1` 并更新恢复时间；没有新限流事件时每 3 分钟恢复一格。`pending` 为空或尚未发生限流时恢复时刻为 Infinity。
- 从 pending 选择第一个 `retryReadyAt<=now` 的任务；因此退避中的旧成员留在队首但未到期时，可以让后面已就绪的新项先走。到 `nextRateLimitLaunchAt` 且容量允许才放行。

### 5.5 取消、失败与超时

- 正常成功：`runAttempt` await `r.completion`，返回 `{task,agentId,status:'completed',result,usage,stopReason}` 并写回原 index。即使 `stopReason` 有值，status 仍是 completed。
- 单任务 `task.signal` 在 pending 阶段 abort：`watchPendingStop → stopPending` 从 pending 移除；若已有 agentId 通知 `launcher.abandoned(...outcome:'cancelled')`，记 status aborted、state not_started/started、error 为取消者理由（用户取消为 `The user stopped this subagent.`；若 controller 连带 abort 则 message 为批次中断说明）。
- 批次用户取消：`cancel(callerAgentId)` abort 专用用户理由；`finishWithUserCancellation` 把已结束结果保留，对未结束状态分别补 `status:'aborted'`；已启动的 error 为 `The user manually interrupted this subagent batch before this subagent finished.`，未启动的为 `...before this subagent was started.`；pending 或 active-but-not-ready 的已分配 agent 被标 abandoned/cancelled。
- 非用户原因的批次 abort：`fail(reason)` reject 整批；pzt 的 catch 调 `failAll` 把已 announced 成员终结为 failed。普通尝试异常记 status failed，用户型 abort 才记 aborted。
- 每个尝试的 timeout 来自 task.timeout（默认 2 h）：`linkAttemptSignals` 用 `setTimeout` 将 attempt controller abort 为 `Subagent timed out.` 并设 timedOut=true；最终 error 优先显示 `Subagent timed out.`。timeout<=0 不设计时器。
- `finish`、`fail`、cleanup 都清理计时器和 listener；`run()` 二次调用抛 `AgentRunBatch.run() can only be called once.`。

## 6. 消息/事件协议、状态投影与最终验收

### 6.1 两层事件：通用 subagent 与 swarm 任务监视

父代理事件总线上有两套相互配合的记录：

1. **通用子代理事件**（`QC` 事件，`tw` 注册，durable+observable；`aD` @2270841 负责终态派发）：
   - `subagent.spawned` @2269030：`{subagentId,subagentName,parentToolCallId,parentToolCallUuid?,parentAgentId?,callerAgentId?,description?,swarmIndex?,runInBackground,model?,thinkingEffort?,taskId?}`，由 `iD` 在 spawn/resume 新建记录时发。
   - `subagent.started`：`{subagentId}`。
   - `subagent.completed`：`{subagentId,resultSummary,usage?,contextTokens?}`；`resultSummary` 就是子代理 `summary`。
   - `subagent.failed`：`{subagentId,error}`；`subagent.cancelled`：`{subagentId}`。
   - `subagent.suspended` @3166986：observable 但**不 durable**，`{subagentId,reason}`，在 rate-limit 重排时发；被抑制的限流失败不会先发普通 failed。
2. **swarm 任务监视器 `uzt`**：对每个成员保存 `info={taskId,description,kind:'agent',status:'running',detached:false,startedAt,endedAt,agentId,subagentType,parentToolCallId,model,thinkingEffort,swarmIndex,stateReason,resultSummary,stopReason}`。核心动作：
   - `started(task,handle)`：首次真正宣布时写 taskId/agentId/profile/model/thinking/startedAt，dispatcher 发 `QN` **`task.started`**（durable+observable，`{agentId:<父代理>,info}`）；重试不重复 started。
   - `suspended(task,reason)`：只把 info.stateReason 设为限流说明，不终结成员。
   - `settled(result)`：仅对 announced 且未 settled 的成员，写 endedAt、resultSummary、stopReason/error；status 映射 `completed→completed, failed→failed, aborted→killed`，dispatcher 发 `$N` **`task.terminated`**（durable，`{agentId:<父代理>,info}`）。`stopReason` 在 info 层实际存 `e.error`（只有失败结果才有）。
   - `failAll(error)`：整批 reject 时对所有 announced 成员补 failed/killed 终态。

### 6.2 到会话/渲染线的投影

- `oVn(agentId,swarmIndex,taskId)` @5713490 返回 `{agent_id,role,swarm_index,task_id}`：`swarmIndex===undefined` 时为 `role:'child'`（普通 Agent 工具的子代理）；有索引时为 **`role:'member'`**。索引从 1 起，虽然 schema 只约束 nonnegative。
- `d3n` @6178315 处理带 parentToolCallId/subagentId 的事件：找父工具调用项，将上述 ref 放入 `item.agent_refs`，按 agent_id 去重替换。因此会话线的 `tool_call.agent_refs` 是 UI/宿主观察蜂窝成员的角色表；不是成员间消息通道。
- 事件 schema `eAn` @5237009：`{agent_id:min1, role:'child'|'member', swarm_index?:nonnegative int, task_id?:string}`；工具状态消息可有 `agent_refs?:[]`。任务监视 schema @5259569 还带 `child_agent_id,parent_tool_call_id,swarm_index,started_at,ended_at,result_summary,error,state_reason,model...`。
- 模式投影 `swarmMode` 出现在会话快照/状态 @5203236、@5215183，websocket/session schema 用 `swarm_mode` @5245060/@5258231，会话流包括模型/思考/权限/plan/swarm/tower 变更；工具完成消息体里的成员由上述 `agent_refs` 显式列出。
- **成员间协议不存在于该模块**：每个子代理只收到自己展开后的 prompt，没有 `to/from` 路由、共享 mailbox、投票消息或聚合器。父代理只接收最后一个 XML。相邻 tower 才使用 sessionBus inbox；不能把其消息能力混入 AgentSwarm。

### 6.3 最终返回文本（父代理唯一拿到的正式输出）

`Ozt(results)` @3178683 按原始任务 index 顺序（非完成顺序）拼一个字符串：

```text
<agent_swarm_result>
<summary>completed: C, failed: F, aborted: A</summary>
[<resume_hint>Call AgentSwarm with resume_agent_ids using the agent_id values in this result to continue unfinished work.</resume_hint>]
<subagent [mode="resume"] [agent_id="…"] [item="…"] [state="not_started|started"] outcome="completed|failed|aborted" [stop_reason="…"]>BODY</subagent>
…
</agent_swarm_result>
```

- 实际属性顺序是：resume 时先 `mode="resume"`，随后 `agent_id`（有值才写）、`item`（定义才写）、`state`（仅失败/中止的批次结果有）、`outcome`、`stop_reason`。成功项 BODY 是 `result.summary`；非 completed 的 BODY 是 `error`，无则 `unknown error`。
- `summary` 只列非零的 completed/failed/aborted 计数。`resume_hint` 的条件是：至少一项 `status!=='completed'` 或存在 `stopReason`，**并且**至少一项有 `agentId`。因此完成但有 stopReason 也会提示可恢复；预启动即失败且无 agentId 的项本身不能凭返回结果恢复。
- XML 转义 `jzt`：仅用于 `item` 和 `stop_reason`，替换 `& < > "`。正文 summary/error **不转义**，`agent_id/state/outcome` 也不转义；如果子代理输出含 `</subagent>` 等文本，会改变纯文本边界，说明这不是严格可解析/防注入的传输格式。
- 批次部分失败时 `runSwarm` 仍正常返回字符串；`wzt.execution` 只在异常被 catch 时返回 `{output:message,isError:true}`。成功外层返回 `{output:<above XML>}`，不会因某个 `<subagent outcome="failed">` 自动把工具调用标为失败。`usage` 在批次完成结果里被携带但 `runSwarm` 只保留 `spec`+结果供 Ozt 用，不直接回给模型。
- 验收语义：**没有独立 verifier、共识、质量打分、重试直到成功或结果合并器**。completed 是 `r.completion` resolve 的事实状态；失败/中止保留各自错误；父模型要阅读输出并自行决定是否接受结果或再次调用 AgentSwarm.resume_agent_ids。工具说明把它定位为“同类任务、不同输入”的并行批处理。

## 7. 证据保留与清理说明

研究过程只在 `.research/kimi-swarm/` 生成临时文件：从安装包解出的完整 ASAR 目录、原始 controller 片段、锚点与术语扫描 JSON、解码字符串、提取/取证脚本和 ASAR 条目清单。交付清理时已移除这些过程产物，共删除 4282 个普通文件和 560 个目录；仓库只保留本报告作为长期结论。

保留在报告中的可核验信息包括：样本版本与包哈希、ASAR 条目统计、controller 文件 SHA-256 与字符/字节长度、41 个代表性锚点的文件和 UTF-16 偏移、swarm 核心模块范围、命名扫描计数以及关键行为结论。删除过程产物不影响上面的结论，但本报告不再附带可直接运行的重新提取脚本或原始片段；需要再次核验时，可从同一版本的原始安装包重新只读提取。

### 关键行/偏移速查

| 主题 | 文件位置 |
|---|---|
| 模式事件/reducer/协调器/批 guard | controller L1428 @3151839–@3154090 |
| AgentRunBatch 调度器（节流/限流/取消） | L1428 @3154353–@3165090 |
| 并发 env、成员监视器、sessionSwarmService | L1428 @3165091–@3171770 |
| schema、timeout、工具说明、工具执行 | L1428 @3171783–@3177360 |
| 校验器、结果 XML、插件注册 | L1428–L1429 @3177375–@3180209 |
| 通用 subagent spawned/started/completed/failed/cancelled/suspended | L1067 @2269000–@2270100；suspended 在 L1428 @3166986；完成映射 `aD` L1067 @2270841 |
| 父 turn ended 监听 `SP` | L1197 @2652604 |
| tower 互斥/veto | L1939 @4299539；L1945 @4343847 |
| env 启动入口 | L2463 @4741482 |
| 客户端/后端 RPC | L2494 @5005690、@5008442；L2505 @5219604、@5219724 |
| 角色 schema 与 agent_refs 投影 | L2505 @5237009；L2890 @5713490；L2934 @6178315 |

研究输出未改写 Kimi 安装目录；当前工作区只保留本报告。