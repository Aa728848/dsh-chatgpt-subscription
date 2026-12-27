# 调度模式（dispatch）

基于 **Code Mode** 的调度 Agent：native 工具块只保留最小白名单 `code_run`、`cache_warmup_result`、`dispatch_ledger`、`progress_update`、`structured_output`、`consult_advisor`。其余工具即使由本预设注册，也不进入 native schema，只能在 `code_run` 程序里用 `code_tools_search` 现查现调；Shell 在 POSIX 写成 `await tools.bash(...)`，在 Windows 写成 `await tools.pwsh(...)`。工具注册本身不删除，`code_run` 的嵌套调用仍走完整原生执行管线。

> 内核的 `ptc` 呈现方式只把 `run_code` 交给模型、其余名字一律硬拒，`standard` 又完全没有程序
> 传输；「原生工具 + 程序」这个组合在内核里表达不出来，所以本预设自带一行 `code-mode`
> （`@eddyskywalker/dsh-chatgpt-subscription/codemode`）。代次上不可用原生 executor 时，
> `resolveDispatchPreset` 会自动退回 PTC 呈现（见 `src/host/runtime/presets/agent-preset.ts`）。

> `code-mode.config.nativeToolsOnly: true` 是这一白名单模式的开关，默认关闭以保持其他调用方的旧行为；dispatch 另用 `nativeTools` 显式冻结五个辅助工具（含只读顾问 `consult_advisor`，让模型不必先 `code_tools_search` 就能看到并调用它），避免继承通用默认值里的原生 Shell。白名单外的顶层直呼会被拒绝，但带嵌套标记的程序内调用放行。比如 `ask_user_question` 仍由 `tool-ask-user` 注册，主控只是不再直接调用它，而是在一个 `code_run` 程序中执行 `return await tools.ask_user_question({ questions: [...] })`。全局指令点名 `read` / `glob` / `grep` / `edit` / `write` / `bash` / `pwsh` 时，同样指程序内的 `tools.*`，不是顶层工具。

> **缓存与轻量化前提**：`compactSection: true` 使 Code Mode 只常驻必要调用规则，不含动态遮蔽计数或 namespace 清单。
> 加上既有的 `ptc-sdk-cache-guard`，kimi-code / minimax-code 的前缀缓存不因 MCP 增删而失效。顶部 persona 只保留核心骨架与硬边界，低频治理细则（`roles`、`interview`、`review`、`wayfinding`、`retro`、`plan`）通过 `dispatch_ledger { action: "guide", topic }` 按需拉取，L0/L1 与明确需求默认优先由主代理直接完成，无需仪式化流程；纯单代理极简开发可直接选用 `direct` 预设。

## 运行骨架

```
分诊(Triage) → [长周期不确定：Wayfinding（只规划）] 或 [治理任务：澄清访谈 → Plan Mode → 规划审批] → 执行拓扑 → 派发（可选） → Lead 验收 → 文档/复盘(Docs/Retro)
     │              │                                      │
     │              │                                      └─ R9：只读探索与 decision-complete 计划都在计划模式内写，exit_plan_mode 是唯一审批出口
     │              └─ 仅 L2-Governed 强制；L2-Clear 用简短计划，L1 轻量，L0 跳过
     └─ R0：按语义影响与决策不确定性判定 L0 / L1 / L2-Clear / L2-Governed
```

- **L0 简单/单点** — 不派子代理、不访谈，主代理直接做完。
- **L1 中等** — 最多 2 个关键问题（2 是上限）→ 简短规划 → 主代理执行或派 1 个子代理。
- **L2-Clear 明确复杂工程** — 需求与外部契约已定、可逆：简短完备计划，不做完整访谈或 Plan Mode。
- **L2-Governed 治理任务** — 未决产品/UI/外部契约或重大不可逆风险：访谈 → 规划审批 → 执行拓扑。所有任务最后都由 Lead 统一验收。

## 规则速览

| 编号 | 内容 |
|---|---|
| R0 | 按复杂度和决策状态分诊（L1/L2 简述分诊理由，L0 免贴标签直接执行）；L0/L1/L2-Clear 不开 Plan Mode。执行阶段采用一次廉价探测、最小完整修改、已知路径且互不依赖的文件同批读取、增量编辑；无任何代码或配置变更时，不重复运行已通过的同一等价检查（仍须完成尚未执行的 typecheck/构建等异构验证）；连续最多 2 个无进展模型步骤后换路或上报 |
| ~~R0.5~~ | **已移除**：harness 0.2.1-rc.2 起旧代 team 运行时整体消失，调度模式不再按代检测，persona 里没有这条探测；与代次无关的任务板记账规则改由 `[Agent Teams Board]` 段承载，编排能力以 harness ≥ 0.2.1-rc.2 为下限 |
| R-G | 仅 L2-Governed 在 R9 前做澄清访谈：设计树 / 前沿 / 轮次，直接使用工具 schema 字段（推荐答案标在首项，不在问题正文里重复拼接标题与选项），事实与先例自己查（本地仓库、`AGENTS.md` 以及联网检索 GitHub 文档/仓库、官方文档、研究论文/技术规范等外部先例，避免闭门造车与重复造轮子）、决策交用户；前沿清空（开放决策全部答完）即收敛进入 R9，无需在提交计划前再多问一轮“确认共识” |
| R1 | 执行拓扑按「耦合度 × 并行收益」三选一：`Lead-Core`（紧耦合跨模块由主代理连续直执）、`Hybrid`（主代理先冻结公共契约再并行外包下游）、`Fan-out`（3+ 正交子任务并行编排）；委派任务优先按可独立验证的端到端行为切片并自带测试，宽重构采用 expand → migrate → contract；L2-Governed 先完成 R-G/R9，L2-Clear 用简短计划直接进入 |
| R2 | 仅在需要委派时检查 `list_subagent_models`（唯一真源，Dispatch 下 `{}` 返回角色路由映射与默认模型回退说明，不列公共池候选，查详情用 `{ provider, model }`）；Dispatch 只派带 Mandate `role` 的角色子代理：角色模型可用时显式传拆开的 `provider` 与 `model`，未设置或不可用时省略 `provider`/`model`/`reasoning_effort` 走设置的默认子智能体模型，绝不回退公共池或改用 `subagent_fork`；角色配置不进入公共池，公共池仅供其他模式；`[State: Unlisted]` 下不在对用户的交付总结中附带内部免责声明 |
| R3 | 子代理对自己的模块拥有规划、执行和收集验证证据的自治权；报告只给最小充分证据，不叙述过程或粘贴整文件 |
| R4 | 子代理使用 DSH 默认子代理角色；选模型的权力只在主代理 |
| R5 | 任务书含目标/边界/约束/验收标准/证据，可选 `Blocked by` 声明依赖；每次 Dispatch 委派的 Mandate `role` 与正文首行 `Role: <role>` 必须一致且必填（无角色普通子代理只给其他模式；只读探索用 `executor`，不占 `reviewer` 审查额度）。只有 Lead 完成 R6 验收且所需审批已满足才释放后继任务，每次验收后重算 frontier。独立任务仍并行派发；同一 brief、同一角色的返修复用子代理，无关新 ticket 或新角色使用 fresh context，fork 仅用于确需继承上下文且路由匹配的场景 |
| R6 | Lead 统一单层验收：读最终 diff、逐项核对并做风险相关验证；默认不派 reviewer，委派或 L2 本身不构成触发条件。只有具名且主代理无法可靠验证的风险才派 1 个 fresh reviewer；涉及外部契约、安全/凭据、不可逆数据或重大影响面的高风险 L2，且独立审查确有收益时才启用 Standards / Spec 双轴。审查针对所有执行与优化修改完成后的不可变 diff，后续修改使其失效。两轴只提供证据，Lead 独占验收权。单向审查最多 2 个不可变目标；双向审查只允许 1 个共享目标、Standards / Spec 各运行一次。额度耗尽后当前用户任务进入审查锁，不能换新审查链再派 reviewer，修复后由 Lead 直接确认；UI Before/After 与缺陷复验仍然强制 |
| R7 | 多步工作（L1/L2；L0 免除）由主代理维护任务清单、决策记录与访谈结论，委派项记运行次数和依赖；三次运行未验收、重复 hand_back/工具误用/集成缺陷触发复盘，机械问题优先转成测试、lint、schema、ledger 或 CI 检查，不继续堆砌提示词 |
| R8 | 兜底需说明原因；**任务级、非会话级**——只覆盖触发它的那一个任务，下一个任务按 R0 重新分诊并恢复派发 |
| R-W | 回合边界纪律：等待靠完成通知而非 sleep/轮询；不主动建目标（清单走 `todo_write`）；需要拍板一律用提问工具 |
| R9 | 计划模式管线：仅 L2-Governed 且 R-G 已收敛（前沿为空）时立刻在一个 `code_run` 中调用 `tools.enter_plan_mode`；进入这一步只完成进入，紧接着在同回合的下一步（next step，不断回合）做只读探索并在计划模式内写出 decision-complete 计划，审批是该轮唯一且最后的顶层 `code_run`，程序中只调用一次 `tools.exit_plan_mode`；打回（Keep planning）= 按反馈修订后再呈交，放弃计划须用户明确表示并带 reason 在程序内调 `tools.leave_plan_mode`（它不是审批出口）；旧代或开关关闭时降级为在一个 `code_run` 中调用 `tools.ask_user_question` 请用户输入 `/plan` |
| R-V | 长周期 Wayfinding 只规划不施工：用现有 tracker 或本地 Markdown 维护 Destination / Notes / Decisions so far / Not yet specified / Out of scope；精确问题才建 decision/research/prototype ticket，模糊工作留在 fog。地图确认不是实施批准，施工前重新 R0，治理任务仍须完整 R-G/R9 |

## 角色模型与按需优化/审查

- 「子智能体」设置可分别给执行、UI/UX、优化、审查子代理指定角色模型；主代理仍使用会话当前模型。角色配置是 Dispatch 专属路由（可超出公共冷启动池，但仅限对应角色调用），其他预设和普通无角色子代理仍只使用公共池，不会被迫使用角色模型。
- Dispatch 的新开子代理必须写出 Mandate `role`（四选一）与正文首行 `Role: <role>`，未写角色或不带 Mandate 头会被模型授权守卫拒绝（模型授权守卫关闭时按原生行为）。换角色要新开子代理；复用同一 brief、同一角色的已有子代理用 `send_message`。
- 角色模型可用时强制使用该路由；角色模型未设置或不可用时，省略 `provider`/`model`/`reasoning_effort` 使用设置的「子智能体默认模型」（默认模型为「与父 Agent 相同」时按默认继承），不回退公共冷启动池，也不退到其他角色的模型。`subagent_fork` 保留父会话模型，仅在父模型恰好等于该角色有效路由且允许分叉时可用。按需链路是 Executor 或 UIUX → 可选 Optimizer → Reviewer → Lead 验收，不是每个任务都走一遍。优化要有绿色基线和前后测量，审查针对最终不可变 diff；Reviewer 派发必须携带稳定的 `review_chain` 与当前不可变 `review_target`，双向审查再带 `review_axis`。`review_chain` 只用于归组同一审查循环，不能重置当前用户任务的审查额度。
- Reviewer 的只读是角色行为约束，不是独立安全沙箱；Lead 始终拥有最终验收权。完整任务模板通过 `dispatch_ledger { action: "guide", topic: "roles" }` 按需读取。

## 依赖、评审与长周期边界

- **验收释放依赖**：子代理的 `ready`、任务板状态或评审报告都不能解除 `Blocked by`；只有 Lead 验收对应节点后才重算并放行新的 frontier。放行不替代后继任务自己的路由、任务书、验收或用户审批。
- **审查派发克制**：L0/L1、文档与文案、机械或纯测试批次、局部可逆修改，以及主代理能用确定性检查验证的工作都不派 reviewer。派发时必须写明具体未决风险；双轴只用于外部契约、安全/凭据、不可逆数据或重大影响面的高风险 L2。Standards 查仓库规范，Spec 查遗漏、错误实现与范围蔓延；Lead 生成包含未跟踪文件的不可变快照，两位 reviewer 查看同一快照并分开报告；即使双方零发现，也不能互相抵消或代替 Lead 放行。没有规格时明确记录 `no spec available`，不编造需求。单向审查最多 2 轮，双向审查只做 1 轮；额度用完后不再创建新审查链或新 reviewer，由 Lead 修复后直接确认。
- **Wayfinding 不削弱审批**：研究默认只读；会修改交付代码或外部契约的原型按自身影响重新分诊。地图只索引决策与上下文指针，不把未知工作伪装成 decision-complete 的实施计划。
- **复盘不静默扩权**：复盘先给按严重度排序的改进候选；实际修改预设、配置或检查仍按 R0 界定范围，不能在交付末尾顺手扩大任务。

## 进度播报

- L0 单点工作与短平快的本地 L1 任务不强制开场或收尾 `progress_update`（L1 按需播报）；L2、含子代理委派或长耗时的复杂多步骤工作保留开场与收尾各一次。
- 关键结论、真实阶段变化、长等待和阻塞按需播报；不重复未变化状态，也不为凑数制造更新。

## 回合边界（R-W）

`R-W` 管三件都落在回合边界上的事：

- **等待靠通知，不靠命令** — 派完子代理后默认结束本轮回复，由完成通知唤醒主代理；
  禁止 `sleep`、轮询循环和任何只为占位存在的长命令。确实被阻塞时才用
  `job_output({ wait: true })` 有界地等一次。
- **不主动建目标** — 除非用户明确要求，否则不调用 `create_goal` / `/goal`，任务清单一律走
  `todo_write`。原因是机制性的：目标激活后 DSH 会自动续跑唤醒主代理，而子代理何时返回不由它
  控制，等待会被从中间劈开，还要为每次续跑重载整段历史。
- **需要拍板就用提问工具** — 凡是「我停在这里是因为缺一个决定」的停点（收到子代理结果要选下一步、
  验收不过要定返工范围、前提被推翻要改计划）都在一个 `code_run` 程序中调用一次 `tools.ask_user_question`，
  而不是用一段文字结尾然后等用户回话。例外是 plan mode 的计划审批（在一个 `code_run` 中只调用一次 `tools.exit_plan_mode`）与任务完成后的收尾。

## 依赖的设置

**DSH 设置 → 子代理 → 允许 Agent 为 Subagent 选择模型** 控制显式选模与冷启动可选池：
冷启动可选池供其他预设的新开普通子代理使用（开启时需至少勾选一个模型或允许同源分叉）。
Dispatch 不消耗该池：角色模型可用时强制走角色路由，未设置或不可用时走上方「子智能体默认模型」
（调用方省略路由字段让宿主应用 `defaultModel`）。即使关闭该开关，Dispatch 的角色子代理身份要求
仍生效，但模型按默认模型或父 Agent 继承解析；`tool-subagent` 的 `modelSelection: true` 保证
`subagent` 暴露路由参数并接受省略路由时的默认模型。

> **`modelSelection` 必须与 `modelDiscovery` 成对写入 preset 行。** harness 0.2.1-rc.1 把旧的
> `modelSelectionSettings` 拆成两个键：`modelSelection` 才暴露 `provider`/`model` 参数，
> `modelDiscovery` 才注册 `list_subagent_models`，两者默认都是 false，且不再互相隐含。
> 漏掉任一个都会让本模式变笨：守卫（默认开）按角色约束路由或默认模型省略回退，而工具不接受路由参数、
> 也没有发现工具可查——两条路一起堵死，模型连清单都拿不到。

被拒绝时，理由会直接说明该角色应传的角色路由、还是应省略路由字段走默认子智能体模型，并提示调用
`list_subagent_models` 查看角色映射与推理强度——该工具由 `modelDiscovery: true` 注册，在 Dispatch 下
只展示角色绑定与默认模型回退说明（不列普通冷启动池候选），其他预设下展示各自允许的公共池清单。为消除上游工具自带英文说明（`"Catalog membership is advisory"`、`"Child LLM selection is optional..."`）与需要两步调用的盲区，本插件在运行时做了双重机制级增强：① 通过 `system-prompt/assemble` 原位补充或重写 `list_subagent_models` 与 `subagent` 的工具描述（覆盖 PTC `tools:sdk` 与 Native 工具定义；Dispatch 写入角色映射与默认模型规则，其他预设重写公共池允许清单说明）；② 通过 `tools/post-execute` 在每次 `list_subagent_models` 返回中附上当前模式可用的路由/角色拆解对与规则说明。R2 与 `plan-mode` 提示词也同步写明 `list_subagent_models` 是模型发现的**唯一真源**，直接采信其输出即可，无需仅为了确认哪些子代理模型可用去翻本地配置或代码（Anti-Pattern 16）。


## 已知边界

**支持的 harness 下限是 0.2.1-rc.2**：这一代把旧代 Agent Teams 运行时整体移除（它自己拥有队友创建与消息通道，
注册 `spawn_teammate` 并用 team 作用域顶替 `send_message` / `list_agents` / `interrupt_agent`，派出去的子代理
对它不可见、也联系不上）。判代问题随之消失，persona 不再有兼容性闸门，也不再为它花一次 `code_run` 枚举工具清单。

现行 Agent Teams 已改为共享子代理语义：它只注册共享任务板
`team_task_create` / `team_task_list` / `team_task_get` / `team_task_update` 和一段自己的 policy，
消息与名册全部复用本模式挂载的 `list_agents` / `send_message` / `wait_agent`（`interrupt_agent` 已按官方 `ptc` 预设通过 `interrupt: false` 默认关闭）
（它自己的 policy 就写着"任务归属人是 `list_agents` 的 agent id、要人动手就 `send_message`"）。
因此调度模式与它**并行运行**：任务板只是可选的共同记账，绝不替代 R1 拓扑、R2 路由、R5 任务书、
R6 验收与 R-W 等待。

开关打开时两套记账的分工是固定的：`dispatch_ledger` 仍是派发权威、R5 任务书仍是任务契约；团队任务板
只用来公开跨代理的依赖（`blocked_by`）与写作用域，一条 brief 对应一条 task，由拿到它的子代理自己
claim/complete。任务 ready 不等于开工，也不许用 `reassign` 把任务挪走以绕开 R6 验收。

**缓存侧的两个注意点**：Code Mode 下 `team_task_*` 属于全局层工具，只存在于 `code_run` 程序清单里（旧代回退 PTC 时则在冻结的 `tools:sdk` 里常驻可见）——无论哪种呈现，在清单里存在都不等于开关已打开，要以在 `code_run` 内调用 `team_task_list` 能否调通为准。反过来，开关本身会让 `team:policy` 段从空串变成整段文本，
system prompt 因此改写一次；这与计划模式当初刻意用"尾部用户消息"规避的是同一类重建，只是这段文本
由 harness 拥有。建议在**首个回合之前**决定 team 开关：开会话时就是目标状态则零成本，中途切换付一次前缀重建。
插件默认开启的 `teamPolicyCacheGuard` 让这唯一一次重建也消失：守卫把 `team:policy` 段从装配里
摘掉并捕获原文，切开关时改用尾部用户消息投递一次，关闭时补一条撤销通知——与计划模式同一套做法。

本进程内 spawn 的子代理**继承父代理的 preset 组成**（同一套工具、同一套提示词段落）。Dispatch 的本地 `subagent` / `subagent_fork` 不自行设置最大深度，每次委派都沿用宿主当前的「最大递归深度」设置：宿主只允许一层时，根会话（depth 0）仍面向用户并拥有最终验收；宿主允许更深后，还有剩余深度的子代理可以成为自己子树的负责人，使用同一套 `dispatch_ledger` 与 R0–R9 规则继续分派、核验和汇总，但 `ask_user_question`、计划模式和目标工具等根专属能力仍只留给根会话，需要人类决定时返回 blocked / hand_back。没有剩余深度时按宿主提示直接执行并回报父代理。子代理的局部验收不会替代父代理对委托任务的验收，最终结果仍由根 Lead 确认。`tool-ralph` 默认禁用，避免绕过 `dispatch_ledger`、R2 路由与 R6 验收自主循环。

**计划模式管线的工具作用域 = preset 行**：`enter_plan_mode` / `leave_plan_mode` 由
`plan-mode-pipeline` 这一行在 `planning` 隔离组内注册（与 `plan-mode` 同一个 realm，排在其后），
所以它们只属于挂载了本 preset 的会话。换用其它 preset 的会话拿不到这两个工具，R9 在那里也无从执行。

**子代理不进入计划模式**：子代理由本会话 spawn，因此继承同一份 preset 组成，`enter_plan_mode` /
`leave_plan_mode` 在它的工具列表里**是可见的**——可见不等于可用。桥接能拦到哪一步取决于 harness 代际：

- **新代（能判定存活根）**——`agents` 服务在场且 `agents.roots()` 可用时，存活子代理的调用会以
  `DELEGATED_CALLER` 被拒（这是该错误码唯一的抛出点）；
- **老代（判不了根）**——`agents` 缺失，或有 `agents` 但 `roots` 不是函数时，桥接只判存活、判不了根
  就**放行**，子代理的调用会真的切换它自己的计划模式。

所以**不要依赖这道拒绝**：子代理无论如何都不得自行进入计划模式、也不得提交计划，必须把未决决定
——包括「要不要进入计划模式」这个请求——带回调度者，由调度者走 R9；persona 的 R9 段末有一条同名条款
钉住这件事。任务书里不要要求子代理「进入计划模式」，它是执行者，只按任务书干活并回报证据。

**旧代 harness 或开关关闭时降级**：工具列表里没有 `enter_plan_mode`（插件不支持该行的旧代 harness，
或 `planModePipeline` 开关关闭导致该行不注册工具）时，退化路径是在一个 `code_run` 程序中调用一次 `tools.ask_user_question`
请用户手动输入 `/plan`，然后按已配置的 `plan-mode` section 继续；不得把计划直接贴在普通回复里代替审批。

## 缓存成本与两处压缩

Kimi 线路按请求内容前缀命中缓存：**同一会话内 system 段或工具列表一变，整个前缀缓存归零**
（见根 `README.md`）。「进入计划模式」这一步两样都会变——`plan-mode` 的 section 换新，
`exit_plan_mode` 第一次进入程序内工具目录（native 白名单不因它扩员）——所以这一次重建**无法避免**，换任何写法都躲不掉。

能压的只有**重建之后每一步都还要重发的字节**。于是做了两处压缩：

| 位置 | 改前 | 改后 | 性质 |
|---|---|---|---|
| `agent.cordis.yml` 的 `plan-mode` section | 2627 字符（约 660 tokens），每步渲染 | 精炼四段指引（约 2070 字符），**一次性投递** | **末尾追加**，不破坏前缀 |
| `enter_plan_mode` / `leave_plan_mode` 工具描述 | 772 / 424 字符 | ≤ 380 / ≤ 220 字符 | 常驻（随每一步的工具表重发） |
| `enter_plan_mode` 的返回文本 | 约 400 字符 | ≤ 1400 字符 | **末尾追加**，不破坏前缀 |

- **section 不再压成一句话**：本插件 fork 了 harness 的 plan-mode 服务，section **不再渲染进
  `systemPrompt`**，而是作为一条**尾部用户消息**在进入计划模式时投一次（`src/entries/plan-mode.ts`）。
  末尾追加不破坏已发前缀，所以这份完整指引只付一次输入费，之后每一步都还在历史里。
- **为什么仍然保留完整四段**：它同时是**用户手动 `/plan` 那条路径上唯一的护栏**（那条路没有工具返回
  兜底），所以五条规则原样保留——留在计划模式直到经 `exit_plan_mode` 提交计划；「去实现」
  按「去规划」处理；对话里的确认只是一个设计决定，不是批准计划；只读探索（不改文件、不跑会重写
  已跟踪文件的命令）；批准前不实施。
- **section 的长度不再是每步成本**：既然它只在进入时投一次，它的体积就不再是「计划模式期间每一步
  都重发」的常驻字节，因此**不再有 ≤360 之类的每步预算**；它占用的是 preset 行本身的体积，与
  persona 的字符预算无关。契约测试要求 persona 前缀小于 9000 字符，不包含这个 section。
- **详细指引搬进工具返回**：只读探索的完整版（不改文件、不跑会重写工作区文件的命令）、decision-complete
  计划清单、`exit_plan_mode` 是该轮唯一且最后的调用、被打回则按反馈修订后再呈交、批准前不实施
  不派发，都写在 `enter_plan_mode` 的返回里。工具结果是末尾追加，不改变已发前缀，所以这份详细
  指引只付一次，进入之后的每一步都还能看到它。
- **工具描述只留判定条件**：能不能调用（仅调度模式、仅 L2-Governed 且 R-G 已收敛、本步只完成进入、L0/L1/L2-Clear
  或访谈未收敛时不得调用）留在描述里，其余交给 persona 的 R9——persona 反正常驻，搬过去不增加
  新的常驻成本。

## Dispatch Ledger 与 Mandate 协议

调度模式多了一个只读工具 `dispatch_ledger`：它记下每一次委派的运行（工作项 / 运行 / 幂等键），
用来防重、验所有权、留血缘。它**不派发、也不写账本**——账本是会话日志的**只读折叠视图**（首版没有登记 session projection，折叠直接读会话日志）。

preset 的 persona 只保留短引导：首次委派前调用一次 `dispatch_ledger {action:"self"}`，
并按该次结果**尾部**打印的 v2 协议行事。

### 怎么用

1. **协调者首次委派前**调用一次 `dispatch_ledger {action:"self"}`。这次返回的**尾部**就是
   **Mandate v2 协议正文**：字段说明、流程与拒绝码全在里面。
2. **为每个新工作项单独取一次 `self.dispatch_base`**。宿主生成三个新 ID、协议和委派版本、当前 `policy` 与 `prompt_ref`，并把首次运行的 `parent_mandate` 设为 `null`。Code Mode 可直接展开，避免手抄策略；并行任务不要共用一个对象。普通文本结果中的派发骨架使用同一份数据，渲染前会自检。

   ```ts
   const { dispatch_base } = await tools.dispatch_ledger({ action: "self" })
   if (!dispatch_base) throw new Error("当前宿主未提供派遣元数据")
   const header = {
     ...dispatch_base, role: "executor", task: ["task://validate"],
     boundary: ["test/runtime/**"], followup: [],
   }
   const prompt = ["```dsh-mandate-v2", JSON.stringify(header), "```", "Role: executor", "核对测试覆盖范围。"].join("\n")
   ```

3. 只补任务需要的字段。Dispatch 必须指定 `role`，正文首行须与之匹配；审查者还要给出 `review_chain` 和 `review_target`，仅双向审查指定 `review_axis`。普通 ID 仍限 1–64 个 `[A-Za-z0-9._:-]` 字符。审查目标还接受两个等长的完整 Git 提交哈希（各 40 或 64 位十六进制）用 `..` 或 `...` 连接，保留两个端点和分隔符。完整哈希统一按小写计入审查额度。
4. 手填时不要改写 `policy` 或 `prompt_ref`。`policy.version` 为字符串；兼容正安全整数的数字写法（如 `1` 转为 `"1"`），再核对当前策略。过期策略仍报 `MANDATE_POLICY_STALE`，提示词修订不符仍报 `MANDATE_VERSION`。缺少宿主策略或提示词引用时不生成派遣基底，回放也不会用当前配置填补旧记录。
5. 子代理回复时沿用收到的身份、策略和修订号，不能使用新派遣的 `dispatch_base`。`report` 另带 `status`，`steer` 另带 `grant`；仅可空字段（如 `grant`）允许 `null`。

`dispatch_ledger {action:"ledger"}` 查账本条目：按当前会话或整棵委派树，可按工作项 / 运行 /
幂等键 / 状态过滤。

### 缓存约束

- **协议正文不进 persona**：正文有 4KB 上下（上限 4096 字符），而 persona 的预算是 9000 字符。
  正文按需通过**尾部工具结果**返回，不进入每步常驻的前缀。
- **`dispatch_ledger` 不是 preset 行**：它在宿主**根**注册面上由 `tools.register` 一次性注册，
  是全局静态工具。（所以 preset 里**不要**再加一行挂它的工具行。）
- **工具声明面只在加载 / 升级时变一次**：新增这个全局静态工具本身会改变一次工具声明面——这是
  已接受的一次性成本。除此之外声明面**不随账本状态、开关或任务状态变化**：工具在宿主装配时
  一次性注册，不懒注册、不带 `when` 准入，因此会话运行期间工具表恒定，Kimi Code 的内容前缀
  缓存不会**因为账本**而反复重建。
- **工具描述是编译期常量**：不随会话变化、不随开关变化、不懒注册。会话中途多一个或少一个工具会
  破坏模型的工具记忆，也会让前缀缓存漂移。
- **守卫只走 `ctx.tools.guard()`**：账本的执行期守卫（防重、验所有权）不改工具声明面。
- **开关复用** `dispatchExecutionGuard`，不新增设置项。

### 拒绝码

- **派遣前格式错误**：`MANDATE_MALFORMED` 会指出错误路径和修正方式。按 `Next:` 一次修正列出的问题，保留有效的 `brief_id`、`run_id`、`idem` 重试一次。此时没有子代理可等，不占审查额度，也不触发复盘；仍失败就报告具体阻塞，不要反复试填。
- **真正派发后**：原编号组合不可再派。给同一工作项开下一次运行时，保留 `brief_id`，更换 `run_id` 与 `idem`，并把 `parent_mandate` 指到上一次已结算的运行。
- **额度用尽**：更换 `review_chain` 不会重置当前用户任务的审查额度，由主代理直接验收。只有新的真实用户消息才开始下一项用户任务。

## 刻意不配置的项

- `tool-subagent.config.agentOptions` — 硬绑 `provider`/`model` 会架空 R2。
- `tool-subagent.config.persona` — 会给所有子代理强行打同一角色，违反 R4。
