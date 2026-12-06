# DSH 原生通用 Supervisor：评估与任务书

## 总计划

按 docs/archive/supervisor-evaluation.md 完成三阶段 Supervisor；每阶段一个 commit 并经顾问审查，全部完成后统一提交 PR。

所有阶段都在原仓库 D:/sub2api/dsh-chatgpt-subscription 串行执行，不新建 worktree；每阶段只提交一个 commit，顾问审查并复验后进入下一阶段，三阶段全部完成后统一提交一个 PR，不自行合并。

## 基线

- 上游：origin/master，提交 8a47542809e9fbb93025245dd4893cecc1db7a38（v1.16.0）。
- 工作目录：D:/sub2api/dsh-chatgpt-subscription，分支 docs/supervisor-plan；已执行 git pull --ff-only，HEAD 与 origin/master 一致。
- 已按用户授权丢弃原工作区 3 个未提交修改；原功能分支的提交未删除，临时工作树已移除。
- 已实测：npm run typecheck 通过；agent-preset、preset-sync、reverse-store、reverse-tool 定向测试通过；npx vitest run test/runtime 为 1595 passed、2 skipped；npm pack --dry-run 通过。
- 完整 npm test 在宿主 5 分钟上限被终止，不能记为全量测试通过；终止前未出现断言失败。

## 改动评估

### 结论

方向正确，但把三阶段一次性实现过重。首版应是“新 explore Supervisor + Worker/Verifier 子预设 + 明确文本契约”，默认不挂 reverse_board；第二阶段才加无图、基于会话日志投影的薄工具；第三阶段只补已复现的缺口。

### 已有设施与真正缺口

1. dispatch 已有分诊、拓扑、预算意识、完成通知回收、等待/问人和 Lead 验收。新 Supervisor 不应复制另一套调度协议或 dispatch ledger。
2. DSH subagent 已支持完成通知唤醒，并支持 in-process spawn 的 agentPreset/allowedAgentPresets；jobs 也已有完成通知。因此事件循环原型不需要守护进程或定时器。
3. 当前 dispatch 的 subagent 行尚未开放 agent_preset。新增子预设选择要修改 explore 的运行时声明，并处理旧 Harness；不能假设所有支持版本都接受新配置字段。
4. reverse_board 可借鉴 Fact/Artifact/DeadEnd/Question、证据和独立验证，但 init 强制 authorization/roots，运行绑定 Cell/claim，finish 强制 verified Finding。直接作为通用默认存储，会把安全逆向流程带给所有任务。
5. 真正缺少的是稳定的 Action schema、动作指纹、Artifact 导向的状态增量、停滞计数、通用验收适配器和通用 waiting/budget 状态。

### 会修改哪些内容

- 阶段一：presets/explore、presets/worker、presets/verifier；agent-preset.ts 及 persona 常量；preset-sync.ts；src/index.ts 的预设安装；对应 runtime 测试与文档。package.json 已有 presets 通配导出，无需新增导出。
- 阶段二：新增 src/entries/supervisor.ts、src/host/runtime/supervisor/*；挂到 explore；补 package.json exports 和 tsdown.config.ts 入口；新增投影、工具、验收和打包测试。
- 阶段三：仅在实测需要时改 supervisor 模块的 followup、预算 guard、job 结算或独立验收权限门；不改 DSH 内核。
- 不需要：27 条 provider、客户端 UI、reverse claim/lease、reverse Finding 协议、全局新图协议、后台调度守护进程。

### 重量判断

- 三预设并非“只写提示词”：本仓库同时维护 YAML 与运行时声明，还要同步旧版发现目录；估计首阶段约 12–16 个文件。
- 第二阶段再增加工具入口、构建导出、投影与适配器，属于中等跨模块改造。
- 若同时抽象 reverse 存储、增加事件守护、全局预算和权限门，会成为大型改造，且与现有 dispatch/reverse 重叠。
- 工具预检只能证明工具已注册及静态要求可满足，不能承诺外部账号、授权或运行时权限一定可用。
- token/费用预算不能靠 persona 硬保证；需要宿主数据时才进入第二/三阶段。

## 需求对齐基线

- 通用主循环只落在 explore；dispatch 与 reverse 保持原职责。
- 领域差异只进入 Worker 工具和验收适配器。
- 默认单 Worker；真实分叉最多同时 3 条路线；收敛即停并行。
- Artifact 才算增量；重复动作须带新证据或新路线；waiting 不算停滞。
- 探索、交付、高保证三档验收；Verifier 默认不启用。
- 第一阶段不挂 reverse_board，不改图协议；高保证场景仍可使用原 reverse 预设。
- 第二阶段从现有会话事件投影状态，不新增会话事件类型，不复制 reverse 图存储。
- 第三阶段没有复现证据就不开发。

---

## 任务书一：纯预设 MVP

~~~text
目标：交付 explore Supervisor 与 Worker/Verifier 三个预设，用统一契约和事件通知跑通轻量闭环，不改图协议。
本文档定义本次任务，服从用户和宿主授权；拿不准的写 BLOCKED.md，跳过受阻项继续其他部分，并随交付提交。
中断或换会话先读 PROGRESS.md 再继续，每完成一项立即更新，不重做。
这活是为了用最小成本验证通用 Supervisor；完成后用户可选择 explore，Worker 默认叶子执行，Verifier 仅按需独立复核。
取舍顺序：兼容与职责清晰 > 契约可验证 > 功能数量。“只允许/不许”是硬规矩；“建议”可替代，但须在 PROGRESS.md 说明理由。

## 我替领导拍的板
- 默认不挂 reverse_board（基于源码耦合评估）｜猜错代价：原型缺持久图，但避免把 Cell/claim/Finding 带给通用任务。
- Worker/Verifier 做成真实子预设；仅对可证明兼容的 in-process spawn 开放 agent_preset（基于当前 DSH 0.2.2-rc.5）｜旧版无法探测时保持可加载并记 BLOCKED.md。
- 工作契约与 Progress Envelope 先用任务书、todo 和会话记录表达｜不新增存储；硬去重留到下一阶段。
- 实机路线质量只能半托：自动测试验结构，领导用修代码、调研、等待外部事件各一例亲验。

## 界限
只允许改 presets/explore/**、presets/worker/**、presets/verifier/**、src/host/runtime/presets/{agent-preset.ts,preset-sync.ts,supervisor-persona.ts}、src/index.ts、test/runtime/{agent-preset.test.ts,preset-sync.test.ts}、docs/supervisor-preset.md、PROGRESS.md、BLOCKED.md。
其余只读；不许改 dispatch/reverse 的 persona、reverse_board、dispatch-ledger、provider、client、package-lock 或验收脚本。发现顺手 bug 写 BLOCKED.md。
不新增依赖、定时器、后台守护、全局工具或新会话事件类型。

## 现状与任务 0
制作基线为 origin/master@8a475428，运行时测试 1595 通过、2 跳过；当前 dispatch 已复用执行设施，reverse 默认强制 scope/Cell/Finding。
先读 AGENTS.md 与 .dsh/skills/dsh-harness-upgrade/SKILL.md，再运行：
npm run typecheck
npx vitest run test/runtime
记录通过/跳过基线。命令失效或结果退步就停；核对后把目标、顺序、最大风险不超过 10 行写入 PROGRESS.md。

## 任务 1：冻结契约
定义 Goal/Deliverable/Acceptance/Constraints/Budget/State，及 Action/Basis/ExpectedArtifact/ToolRequirements/StopWhen/Alternative。
定义 Progress Envelope 与五种出口：继续、换路、问人、等待、完成。只有新增 Artifact 或外部验收状态变化算增量；同指纹无新证据不得直接重试。
默认单 Worker；只有真实分叉才并行且最多 3 路，出现收敛立即停并行；缺工具时问人，不派 Agent 假装研究。

## 任务 2：实现三预设与安装同步
explore 只负责契约、预检、派发、回收、换路和验收；Worker 不挂委派工具，一次只接一个有界 Action；Verifier 不挂委派工具，只接收交付物、验收条件与证据位置，不接收 Worker 的自我通过结论。
YAML 与运行时声明保持一致；按现有 probe 模式安装并同步旧版目录。agent_preset 仅在兼容证据充分时开放，否则保留预设并记录未开放的限制。
测试结构、工具边界、同步和兼容行为，不逐句匹配提示词；判重、状态增量和 waiting 只验提示词覆盖与人工演示，不宣称宿主硬保证。

## 任务 3：验收与文档
运行并贴出：
npm run typecheck
npx vitest run test/runtime
npm pack --dry-run
git diff --check
断言三预设均进入声明/同步与 tarball；explore 不含 reverse-board；Worker/Verifier 无 subagent/workflow 委派行；原 dispatch/reverse 测试无退步、无新增 skip/todo。

## 规矩
禁止删测试、skip/todo、放宽断言、mock 被测注册器、|| true。测试通过数不得低于任务 0 基线。
同一验收连败 3 次换项；结果比基线差就回滚并如实报告。遵守 Conventional Commits，不发布、不装到真实 Profile。
文档只写用户可见行为与限制，不复制内部协议全文。
完成后必须调用 consult_advisor；处理全部阻断缺陷并复验，再提交且只提交一个阶段一 commit，然后进入阶段二。全程在原仓库执行，不新建 worktree。

## 完成条件
1. 三种预设的结构与打包验收全部通过，且通用循环不依赖 reverse_board、claim/lease 或 Finding。
2. 改动只在白名单，git diff --check 通过，原预设测试无退步；实机未验证项明确列出。
每条都在对话贴实际命令输出；有受阻项才提交 BLOCKED.md，无则写“无受阻项”。最多 3 轮执行，满轮即停并报告缺口。
~~~

---

## 任务书二：薄 Supervisor 模块

~~~text
目标：实现仅挂载 explore 的薄 Supervisor 工具，提供契约校验、动作去重、状态增量、预算和三类验收。
本文档定义本次任务，服从用户和宿主授权；拿不准的写 BLOCKED.md，随交付提交。
中断先读 PROGRESS.md，每完成一项立即更新。目的是把提示词无法稳定保证的规则变成可测试行为，而不是再造图系统。
取舍：会话可重放与最小状态 > 验收正确 > 功能数量。“只允许/不许”为硬规矩；建议的替代实现须记录理由。

## 我替领导拍的板
- 前置条件：任务书一已验收、顾问审查通过且阶段一 commit 已完成；否则只读并停止。
- 状态从现有会话事件经 sessionProjections 折成 JSON，带 stateVersion（遵循 DSH 会话日志原则）｜不新建 graph.jsonl 或自定义事件。
- Worker 只回 Progress Envelope，由根 Supervisor 写状态｜避免跨会话共享可写存储。
- 命令、Artifact、人工三类验收先做；独立 Verifier 仍是可选 preset，不在本阶段新增权限门。

## 界限
只允许改 src/entries/supervisor.ts、src/host/runtime/supervisor/**、src/host/runtime/presets/{agent-preset.ts,supervisor-persona.ts}、presets/explore/**、package.json、tsdown.config.ts、test/runtime/supervisor-*.test.ts、test/runtime/agent-preset.test.ts、docs/supervisor-runtime.md、PROGRESS.md、BLOCKED.md。
其余只读；不许改 reverse/**、dispatch-ledger/**、client、provider、package-lock、旧测试判据。禁止新依赖、新会话事件类型、appendPluginRecord、定时器和另一套图存储。

## 现状与任务 0
当前 reverse-store 与 Finding 强耦合，不能拿来当通用薄模块；DSH 要求模型可见状态可由会话日志重建。
先读任务一产物、AGENTS.md、dsh-doc 的 practices/tool-design；再用 cordis_inspect_query 或安装版源码核实 sessionProjections 的 apply/stateOf/stateVersion 及可折叠的现有 tool/result 事件。若无法从现有事件重建契约状态，写 BLOCKED.md 并停止，不得擅自改存储。随后运行：
npm run typecheck
npx vitest run test/runtime
记录基线；若任务一缺失或检查退步，停止。随后在 PROGRESS.md 写不超过 10 行开工回执。

## 任务 1：实现契约与投影
用 schema 校验工作契约和 Action；拒绝缺 ExpectedArtifact、StopWhen 或无效预算的输入。
投影只折现有工具/会话事件，重放同序事件必须得到相同状态；未识别事件返回原引用。状态只含契约、Action、Artifact 引用、开放项、waiting、预算与验收，不含领域名词。

## 任务 2：实现增量与停滞
规范化 Action/Basis/ExpectedArtifact/ToolRequirements 后生成动作指纹。相同指纹且无新 Artifact 必须拒绝；带新证据或 Alternative 才允许。
纯文字分析不推进状态；waiting 不增加停滞；连续无增量达到契约阈值后要求换路；外部缺工具/权限进入 Question/问人；预算耗尽不得继续派发。
工具预检区分“已注册”“静态缺参”“只能运行时判定”，不得虚报权限可用。

## 任务 3：实现验收适配器
命令适配器执行真实命令并保存退出结果；Artifact 适配器检查存在性及声明结构；人工适配器保持 pending，直到用户确认。
高保证输入可请求独立 Verifier，但本阶段不声称宿主已强制独立权限。完成只能由 Acceptance 通过触发，frontier 为空不算完成。

## 任务 4：测试与打包
新增行为测试：重复动作红、带新 Artifact 绿；纯文字无增量；waiting 不停滞；换路与预算耗尽；投影重放一致；真实临时文件/命令验收；人工未确认不完成。
对“重复动作拒绝”做一次反向验证：临时移除判重，确认对应测试变红，还原后全绿，并贴红→绿输出。
最终运行：
npm run typecheck
npx vitest run test/runtime
npm pack --dry-run
git diff --check

## 规矩
禁止 skip/todo、删测试、放宽断言、假 executor 冒充真实命令验收、|| true；运行时测试总数不得低于基线，skip 数不得增加。
同一验收连败 3 次换项；结果变差就回滚。保持 BOM-free，不发布、不改真实 Profile。
完成后必须调用 consult_advisor；处理全部阻断缺陷并复验，再提交且只提交一个阶段二 commit，然后进入阶段三；不新建 worktree。

## 完成条件
1. 五类状态出口由实际行为测试证明，命令/Artifact/人工验收可复现，投影重放一致且完成受 Acceptance 约束。
2. supervisor 仅由 explore 挂载，无图复制和越界改动；全部命令通过、skip 不增、tarball 含新入口。
每条都贴实际输出及判重红→绿证据；无受阻项则明确写“无受阻项”。最多 3 轮执行，满轮即停。
~~~

---

## 任务书三：按实测补硬约束

~~~text
目标：仅针对已复现的唤醒、预算或独立验收缺口补一项硬约束；没有缺口就以零代码报告收尾。
本文档定义本次任务，服从用户与宿主授权；不确定项写 BLOCKED.md。中断先读 PROGRESS.md。
目的是避免预防性过度设计；完成后要么修复一个可复现缺口，要么证明现有设施已够用。
取舍：证据 > 最小修复 > 新能力。“只允许/不许”为硬规矩，建议可替代但须记录。

## 我替领导拍的板
- 前置条件：任务书二已验收、顾问审查通过且阶段二 commit 已完成；否则停止。
- 一轮最多解决一个最高优先级缺口；其他缺口写 BLOCKED.md，不捆绑实现。
- 没有缺口属于合格交付，最多报告 3 条带复现步骤的结论，不凑功能。
- 外部事件等待仍由用户授权的 schedule 或现有通知负责，不新增常驻轮询。

## 界限
只允许改 src/host/runtime/supervisor/**、src/entries/supervisor.ts、presets/explore/**、src/host/runtime/presets/{agent-preset.ts,supervisor-persona.ts}、test/runtime/supervisor-*.test.ts、test/runtime/agent-preset.test.ts、docs/supervisor-runtime.md、PROGRESS.md、BLOCKED.md。
不许改 DSH 内核、reverse 协议、dispatch-ledger、client、provider、依赖与锁文件。禁止定时 watchdog、轮询、全局事件类型和递归清理。

## 现状与任务 0
DSH subagent/jobs 已有完成通知唤醒；因此“图提交主动唤醒、宿主路线预算、job 自动待结算、独立验收权限门”都只是候选，不是必做清单。
先运行 npm run typecheck 和 npx vitest run test/runtime 并记录基线。随后为每个候选做一次最小复现；没有真实失败就转任务 2 的零代码报告。核对后写不超过 10 行开工回执。

## 任务 1：只修一个已复现缺口
从复现中选择影响最高的一项：
- 状态提交后确无唤醒：用现有 agent.followup 补一次性唤醒，禁止循环定时器。
- 模型绕过路线/并发预算：在现有工具 guard 或 supervisor 执行边界拒绝，保留明确拒绝码。
- job 完成未形成待结算项：从现有完成事件折入投影，不复制输出或轮询 job。
- 自验被误当独立验收：在执行边界核对 producer/verifier 身份，不能只看 prompt 声明。
实现前先写能复现失败的测试，再做最小修改；不得为通过测试硬编码结果或削弱断言。

## 任务 2：验收或零代码交付
有修复时运行：
npm run typecheck
npx vitest run test/runtime
npm pack --dry-run
git diff --check
贴出修复前失败、修复后通过的真实输出，并证明 waiting、无活跃执行项和用户 steer 不会触发额外唤醒。
无修复时，最多给 3 条结论，每条附原始输出、复现步骤和“现有设施为何足够”；不得把未测试写成通过。将零代码结论写入 docs/supervisor-runtime.md，纳入阶段三 commit。

## 规矩
禁止 skip/todo、删测试、改阈值、|| true、假装复现、预防性实现其余候选。测试数不得低于基线，skip 不增。
同一验收连败 3 次即换项；修复比基线差就回滚。最多 3 轮执行，不发布、不改真实 Profile。
完成后必须调用 consult_advisor；处理全部阻断缺陷并复验，再提交且只提交一个阶段三 commit。三个阶段全部完成后统一提交一个 PR，写明问题、分阶段改动、实测命令和遗留风险；不自行合并，不新建 worktree。

## 完成条件
1. 要么一个复现缺口有红→绿行为证据且五类状态出口无回归；要么零代码交付最多 3 条可复现结论。
2. 改动只在白名单、无新依赖/守护/图协议，所有已执行检查真实通过；无受阻项则明确说明。
每条都贴实际命令输出；有受阻项才提交 BLOCKED.md。满 3 轮即停并报告未排除风险。
~~~
