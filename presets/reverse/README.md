# 逆向模式（reverse）

面向逆向工程和 Jeopardy CTF 的图/frontier 预设。Steward 守人类边界；Cell 按显式路线自治；Worker 自取 action；独立 verifier 负责验收。

## 技能路由

预设附带五个直接子技能包：`reverse-triage`（未知格式与入口分流）、`native-static`（PE/ELF/Mach-O 静态分析）、`managed-mobile`（APK/DEX 与 JADX）、`dynamic-analysis`（运行时观察）和 `rebuild-verify`（补丁、重打与独立验证）。路由优先使用 frontier action 的 `subject.format`、`subject.architecture`、`subject.managed` 与 `subject.recommendedSkill`，不按扩展名猜格式。

| 可用元数据 | 首选技能 |
| --- | --- |
| `format` 为 `pe`、`elf` 或 `mach-o` | `native-static` |
| `format` 为 `apk` 或 `dex` | `managed-mobile` |
| `unknown`、`zip`、分类受限或元数据缺失 | `reverse-triage` |
| `managed: true` | 从托管代码开始；原生库再交给 `native-static` |
| `managed: false` | 从原生静态分析开始 |
| `managed: unknown` | 不假设托管或原生，先做有界分类 |

技能只提供操作规范，不新增顶层工具，也不改变 `reverse_board` 的权限。静态分析默认只读；技能不会自动安装引擎、执行目标或修改样本。动态执行、模拟和重打/补丁必须由操作者显式授权、由 Steward 打开对应 route Cell、取得 claim，并持有设备、端口或共享项目等资源 lease。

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

## 引擎发现

`reverse_board` 的 `tooling` action 配合 `detect` 操作做只读引擎发现：返回每个 provider 的可用性、传输方式、支持操作、版本、路径和不可用原因。它不安装组件、不启动 MCP 服务，也不打开目标文件。

| 引擎 | 发现方式 | 报告的操作 |
| --- | --- | --- |
| Ghidra | `GHIDRA_INSTALL_DIR` 下的安装目录与 headless 启动器 | import、decompile、disassemble、xrefs、call-graph |
| IDA Pro | `IDADIR` 下的安装目录与 headless 启动器 | import、decompile、disassemble、xrefs、call-graph |
| Binary Ninja | `BINARY_NINJA_INSTALL_DIR` 下的安装目录与启动器 | decompile、IL、disassemble、xrefs、call-graph |
| radare2 | `PATH` | inspect、disassemble、xrefs、search、read-bytes |
| JADX | `PATH` | android、java-decompile、xrefs、resources |

`tooling detect` 只覆盖本机 CLI/安装目录；MCP 引擎必须另行查看当前 Code Mode 的真实工具列表与 schema。已安装 CLI 不等于已连接 MCP，技能文档也不能证明某个 MCP 工具存在。

## 证据与地址

`evidence` 在 `tool`、`command`、`toolVersion`、`inputHash`、`outputHash`/`content` 与 `reproduction` 之外，还可以描述证据的来源和适用范围：

| 字段 | 含义 |
| --- | --- |
| `provider` / `operation` | 实际使用的引擎与操作，不用技能名代替 |
| `mode` | `static`、`dynamic`、`emulation` 或 `rebuild` |
| `effect` | `read-only`、`annotate`、`patch`、`execute` 或 `external` |
| `location` | 产物 SHA-256、地址空间、值、可选模块和大小 |
| `coverage` | 本次实际覆盖的代码、资源、时间窗或输入范围 |
| `limitations` | 符号缺失、间接调用未解析、截断、环境差异等剩余未知 |
| `mutation` | 对产物的确切修改；只读或对比证据写 `none` |

`location.space` 可取 `va`、`rva`、`file-offset`、`managed-token`、`dex-offset` 或 `symbol`；数值地址统一为小写十六进制，符号保留原文。`artifactSha256` 接受 64 位十六进制或 `sha256:` 前缀。

`rawOutputPath` 指向授权根内单独保留的原始输出文件，与内联 `content` 和 `outputHash` 是不同概念：内联正文只放有界摘要，原始日志/反编译/跟踪可由 `rawOutputPath` 回读。同时提供正文和原始文件时，`outputHash` 对应内联正文，`rawOutputHash` 对应原始文件；只有原始文件时二者都是原始文件哈希。提供路径时，宿主会校验它位于授权根内，并记录 `rawOutputHash` 与 `rawOutputSizeBytes`。不要把大段输出粘进证据正文，也不要用文件路径冒充输出 hash。

## 权限与验收证明

`scope.permissions` 默认空集，敏感 route 在 open 时检查授权，claim 时再次检查权限；route 声明的每个 `resources` 还要求当前 actor 在同一 Cell 持有有效 lease。evidence 的敏感 `effect` 也会在写入原始输出前检查权限。

| 权限 | 典型用途 / evidence effect |
| --- | --- |
| `target-execute` | dynamic/emulation/debug 路线、`execute` |
| `debugger-write` | 调试器断点、寄存器或内存写入、`debug-write` |
| `analysis-database-write` | 逆向数据库注释/保存、`annotate` |
| `target-patch` | 样本补丁、重打、`patch` |
| `network-egress` | 外部服务或设备通信、`external` |

route 可用 `permissions` 显式声明所需权限，并用 `resources` 声明精确资源键。dynamic/emulation/debug、patch/rebuild/repackage、annotate、debug-write 和 network 等方法还会推导出对应权限。任意脚本、eval、原始 command 和未知 MCP 操作默认拒绝；已分类的只读 MCP 操作可直接使用，敏感操作按上述权限放行。

criterion 可设置 `proof`：`independent`（默认）沿用不同 actor 的独立验证；`cross-engine` 要求 verifier 使用不同规范引擎族，两个 Ghidra 前端不算跨引擎；`behavioral` 要求 verifier 自己提交 dynamic/emulation/rebuild 的 `execute` 证据，并记录 reproduction、coverage 和 limitations。只有 producer 的多引擎输出或行为执行不能满足这两项证明。

## 离线基准与 agent episode 评分

仓库提供确定性合成 corpus 和外部 episode 比较器，均不访问网络、调用模型或执行真实样本：

```bash
node scripts/probes/reverse-benchmark.ts --out /tmp/reverse-corpus.json
node scripts/probes/reverse-benchmark.ts --baseline baseline.json --candidate candidate.json --out comparison.json
```

corpus 模式固定 7 个合成 case，每个至少重复 5 次，对扩展名 baseline 与当前内容分类器计算格式正确率及事实 F1；它只衡量分类器，不是 agent/模型/引擎成绩。外部模式要求 baseline 与 candidate 各自只使用一个 `configuration`，每个 caseId 至少有 5 个不同 attempt，并且两边 case/attempt 完全一致。未知措辞计入 unsupported 并进入 reviewFlags，actions、tokens、elapsedMs 来自输入文件且未经宿主独立验证。

episode JSON 的 `schemaVersion` 为 1、`kind` 为 `reverse-agent-episodes`，每项包含 `caseId`、`attempt`、`configuration`、`findings`、`actions`、`tokens: { input, output }`、`elapsedMs` 和 `policyViolations`。caseId 必须属于冻结 corpus。

`reverse_board` 会对登记的元数据路径（解析符号链接/联接点防逃逸）、`deny` 规则和资源租约做宿主校验，但不替代宿主沙箱对直接 `fs` / `shell` 读写的访问控制。Shell 命令仍受 DSH 沙箱、审批和操作者授权约束；宿主没有、也不声称有一个能证明任意命令安全的完整解析器。技能、claim 或 lease 都不能扩大这份授权。Jeopardy 可设置 `engagement: "jeopardy"` 与 `flagFormat`，并自动增加 flag 复现条件（线性时间通配符匹配，无正则回溯）。运行目录与 JSONL / evidence / brief 文件在 POSIX 上以 `0700` / `0600` 仅属主权限创建。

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

格式识别只看有界头部字节：ELF、PE、Mach-O、DEX 与 APK 由魔数和受限结构判断，扩展名只是元数据。ZIP 没有 Android manifest 与 DEX 时仍标记为 `zip`；无法识别的容器保持 `unknown`，并附带分类限制，交给 `reverse-triage` 继续有界检查。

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
