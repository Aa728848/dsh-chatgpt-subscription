# 探索模式（explore）

探索模式是一个通用的契约驱动 Supervisor：先冻结工作契约，再一次派发一个有界 Action，用结果中的真实产物决定继续、换路、等待、问人或验收；纯问答或单点说明可直接答复（日常直接编码可使用极简 `direct` 预设），无需强行开启多轮委派。它不绑定 APK、路由器或代码仓库等领域；领域差异放在任务书、Worker 工具和验收方式里。原生 Code Mode 白名单仅保留 `code_run`、`cache_warmup_result`、`supervisor`、`progress_update`、`structured_output` 与 `consult_advisor`（不暴露 `dispatch_ledger`）；其余工具经 `code_run` 内 `await tools.<name>(...)` 调用。顶部系统提示保持精简骨架，契约、Worker、Verifier 与验收的详细清单可通过 `supervisor { action: "guide", topic }` 按需获取，参数或状态不满足时工具直接返回带 `Next:` 纠偏提示的报错。开启子代理模型选择时，先查 `list_subagent_models({})` 并传拆分的 `provider` / `model`（`subagent_fork` 不传路由）。

## 一个预设，三种角色

用户只选择 `explore`。根会话由宿主身份识别为 Supervisor；它派发的每个子代理仍挂载同一个 `explore`，默认在任务书第一行写 `Role: worker`，仅在最终交付前满足复核门禁时才写 `Role: verifier`。

- **Supervisor**：负责人工对话、工作契约、工具预检、派发、证据检视、状态增量判断、换路、预算与最终验收；可直接调用 `supervisor` 的 `report`/`accept` 核验产物与命令，并在顾问启用时调用 `consult_advisor`。默认只派一个 Worker，出现两条以上真正不同的路线时才并行，最多三路，收敛后立即停下。
- **Worker**：叶子执行者。一次只做一个有界 Action，留下产物和命令证据，不委派、不自验。遇到越界、缺工具或未决产品决策时交回。
- **Verifier**：最终交付前的可选独立验收者，**默认不派发**。只在全部执行完成、准备最终交付验收前，且存在具名高风险并无法由确定性验收或只读顾问覆盖时按需派发最多 1 次；只按 Acceptance 复现证据，不修改产物，通过、失败或不可判定都必须说明依据。

角色在一次子会话内固定。执行者不能改成自己的验收者，验收者也不能开始修复；情况变化需要另一种角色时，子代理交回，由 Supervisor 新开子代理。

## 工作契约

开始执行前，Supervisor 会明确 Goal、Deliverable、Acceptance、Constraints、Budget 和 State。每个待执行项都有 Action、Basis、ExpectedArtifact、ToolRequirements、StopWhen 和 Alternative。缺少预期产物或停损条件的 Action 不应派发。

每次子任务结束都要回报：新增了哪些产物、哪条假设被支持或证伪、还缺什么依赖、是否重复了同一动作、建议下一步，以及压缩后必须保留什么。产物路径必须位于会话工作目录内，并尽量附 SHA-256；外部状态变化要给出新的证据。只有文字分析不算进展；重复同一路径、只给旧路径补上首个哈希、重复同一外部证据或没有新产物都是停滞；新路径或变化后的校验哈希才算新产物。最终交付前经门禁放行的只读 Verifier 汇报时可附 `verdict`（`pass` / `fail` / `undecidable`）与 `summary`，无需强写多余报告文件也不会误计停滞。

## 完成判断

探索档（假设验证、只读调研、代码审计、对齐报告、方案评估）允许快速失败，只要留下带具体证据的产物即可继续；交付档必须通过事先声明的 `supervisor` 验收（`command` / `artifact` / `manual`），开启顾问时优先用 `consult_advisor` 做只读方案评审、方向判断或交付前第二意见，无需另开子代理；高保证档仅用于存在具名高风险且确定性验收与顾问无法可靠覆盖的最终交付物。

### 独立复核派发门禁

- **默认不派 Verifier**：不为中间 Action、只读调研、审计、对齐报告、方案评估、文档与文案、机械或纯测试批次、局部可逆修改，以及复核另一个审查/审计/评估结论派发 Verifier，也不得用 `Role: worker` 变相派子代理去二次复核另一份报告。
- **避免重复复核**：子代理完成通知本身或“结论会影响下一步决策”均不构成派发理由——`supervisor report` 已核对工作区文件存在性与 SHA-256 哈希；已由 `consult_advisor` 审阅或可由 `supervisor accept` 确定性验证的结果不再另派 Verifier。
- **仅限最终交付前最多 1 次**：只有全部执行 Action 结束后、紧邻最终交付验收前，针对具名风险（外部契约、安全/凭据、不可逆数据或变更、重大影响面，或契约明确要求的独立复现）且确定性验收与顾问无法可靠覆盖时，才允许派发 1 个独立 Verifier。修复缺陷后默认由命令/产物验收直接复验；只有修复改变了高风险面或解决了阻断级缺陷时才重派一次。
- **用户指令优先**：用户明确表示无需独立复核时直接跳过，用户明确要求时按要求执行。

验收前必须已有 Action 报告真实进展且没有打开动作；新增 Action 会使旧验收失效。人工验收必须由真人发送工具返回的一次性确认命令，模型不能自行确认。没有可领取的工作不等于完成，只有 Acceptance 通过才算完成。

## 兼容与限制

- 支持子预设挂载的宿主会让 `subagent` 固定使用 `explore`，并隐藏 `agent_preset` 参数；不支持时子代理直接继承父会话的 `explore`。两种情况都由任务书角色行选择叶子行为。
- 子代理执行层复用三级子代理身份判定（兼容 `origin`、`subagents.rootOf` 与 `agents.roots`），拒绝 Supervisor、所有再次派发工具、用户提问、`present`、插件管理及代理列表/等待/中断工具；`send_message` 仍可用于向父代理回报。`tool-ralph` 默认禁用，避免绕过 `supervisor` 状态机自主循环。
- 旧的 `worker`、`verifier` 预设已移除；引用这两个 ID 的历史子会话不再恢复。
- 第一版不挂载逆向模式的图、Cell、claim/lease 或 Finding 验收；需要这些流程时继续使用 `reverse`。
- 首条消息即使是长任务书，也不会把根会话变成 Worker；任务书只定义工作，根或子代理身份由宿主会话来源决定。更新提示词后请新建会话验证，旧会话保留创建时的预设修订。
- 薄运行时负责动作去重、累计预算、停滞、产物与外部证据去重、waiting 和验收状态；具体边界见[探索模式运行时](supervisor-runtime.md)。
