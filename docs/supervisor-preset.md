# 探索模式（explore）

探索模式是一个通用的任务 Supervisor：先写清工作契约，再一次派发一个有界 Action，用结果中的真实产物决定继续、换路、等待、问人或验收。它不绑定 APK、路由器或代码仓库等领域；领域差异放在 Worker 的工具和验收方式里。

## 三种角色

- **explore**：负责人工对话、工作契约、工具预检、派发、状态增量判断、换路、预算和最终验收。默认只派一个 Worker，出现两条以上真正不同的路线时才并行，最多三路，收敛后立即停下。
- **worker**：叶子执行者。一次只做一个有界 Action，留下产物和命令证据，不委派、不自验。遇到越界、缺工具或未决产品决策时交回。
- **verifier**：独立验收者。只按 Acceptance 复现证据，不修改产物；通过、失败或不可判定都必须说明依据。

## 工作契约

开始执行前，Supervisor 会明确 Goal、Deliverable、Acceptance、Constraints、Budget 和 State。每个待执行项都有 Action、Basis、ExpectedArtifact、ToolRequirements、StopWhen 和 Alternative。缺少预期产物或停损条件的 Action 不应派发。

每次子任务结束都要回报：新增了哪些产物、哪条假设被支持或证伪、还缺什么依赖、是否重复了同一动作、建议下一步，以及压缩后必须保留什么。只有文字分析不算进展；重复同一动作且没有新产物就是停滞。

## 完成判断

探索档允许快速失败，只要留下产物；交付档必须通过事先声明的验收；高风险或高价值结论才进入独立 Verifier、证据 hash 和复现。没有可领取的工作不等于完成，只有 Acceptance 通过才算完成。

## 兼容与限制

- 仅在运行时支持子预设选择的宿主上，Supervisor 会自动为 `subagent` 选择 `worker`，并允许显式选择 `verifier`；旧版宿主仍可加载三份预设，但需要把角色要求写进任务书。
- 第一版不挂载逆向模式的图、Cell、claim/lease 或 Finding 验收；需要这些流程时继续使用 `reverse`。
- 文本契约无法硬保证动作去重、预算和 waiting 状态，这些由后续薄运行时模块负责。
