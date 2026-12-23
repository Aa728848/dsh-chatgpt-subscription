# 逆向预设（reverse）实现说明

> 状态：图协议、显式路线、验收覆盖、实质进展、正式停止、Steward 心跳、本机工具发现、富化证据、敏感权限与证明门禁均已实现；五套逆向技能随预设提供。`team` 已由 `reverse` 替换并从 bundled preset 集合退役。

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

## 3. 格式识别、引擎发现与技能路由

产物分类只读取有界头部字节，扩展名仅作为元数据：ELF、PE、Mach-O、DEX 由魔数与受限结构识别；APK 需要 ZIP 尾部同时出现 Android manifest 与 DEX，否则保持 `zip`；无法识别的容器返回 `unknown`。分类结果连同 `sha256`、`architecture`、`endianness`、`managed` 和 `classificationLimitations` 写入 Artifact 节点。未知格式不是失败，而是需要后续有界分类和显式路线的状态。

| 分类结果 | 首选技能 | 说明 |
| --- | --- | --- |
| `pe` / `elf` / `mach-o` | `native-static` | 原生静态分析；托管 PE 可另开托管路线 |
| `apk` / `dex` | `managed-mobile` | 托管代码；原生库交给 `native-static` |
| `zip` / `unknown` / 分类受限 | `reverse-triage` | 只读入口分流与有界检查 |
| `managed: true` | 托管路线优先 | 不忽略包内原生代码 |
| `managed: false` | 原生路线优先 | 不假设存在托管层 |
| `managed: unknown` | 先分类 | 不用扩展名代替证据 |

预设附带五个直接子技能包：`reverse-triage`、`native-static`、`managed-mobile`、`dynamic-analysis`、`rebuild-verify`。frontier action 的 `subject.format`、`architecture`、`managed` 与 `recommendedSkill` 是路由输入；技能只补充操作规范，不新增顶层工具，也不改变 `reverse_board` 的权限。静态分析默认只读，技能不会自动安装引擎、执行目标或修改样本。动态执行、模拟、重打和补丁必须同时具备操作者显式授权、Steward 打开的 route Cell、有效 claim，以及设备/端口/共享项目等资源 lease。

`reverse_board` 的 `tooling` action 配合 `detect` 操作执行只读引擎发现。报告包含 provider、engine、available、transport、operations、version、path 和 reason，不安装组件、不启动 MCP 服务，也不打开目标文件。

| 引擎 | 发现来源 | 报告操作 |
| --- | --- | --- |
| Ghidra | `GHIDRA_INSTALL_DIR` 的安装目录与 headless 启动器 | headless-import、decompile、disassemble、xrefs、call-graph |
| IDA Pro | `IDADIR` 的安装目录与 headless 启动器 | headless-import、decompile、disassemble、xrefs、call-graph |
| Binary Ninja | `BINARY_NINJA_INSTALL_DIR` 的安装目录与启动器 | decompile、IL、disassemble、xrefs、call-graph |
| radare2 | `PATH` | inspect、disassemble、xrefs、search、read-bytes |
| JADX | `PATH` | android、java-decompile、xrefs、resources |

本机发现与 MCP 是两条独立通道。`tooling detect` 只报告 CLI/安装目录；MCP 工具必须查看当前 Code Mode 的真实工具列表和 schema，不能从技能文本或已安装 CLI 推断连接状态。

## 4. 工具动作

| action | 语义 | 权限 |
|---|---|---|
| init | Goal、结构化 criteria、授权、roots/resources/deny、预算、artifact 内容索引 | Steward |
| frontier | Cell 内可领取动作、路线分数与时间盒；隐藏有效 claim，返回 ready/blocked/empty、available 与 activeClaims | Steward 只读；Cell/Worker/Subworker 绑定后读取 |
| tooling | detect 只读发现本机安装目录与 PATH 上的引擎、传输、操作、版本和不可用原因；不安装、不启动 MCP、不打开目标 | 不绑定 Cell，不需要 claim |
| claim | next/acquire/renew/release；证明动作可用 actionId，renew/release 也可只用持有的 claimToken（或 token 别名）定位；TTL、fencing、路线时间盒、run deadline；Steward 可用 expire 回收已过期 claim，release 重复执行被拒绝 | Cell/Worker/Subworker；expire 仅 Steward |
| record | 节点与边；Fact/Hypothesis/Experiment/Finding 使用受控状态转换；边端点必须同 Cell 且 edge id 不可改 | 持有效 claim |
| evidence | 命令/hash/复现步骤与正文，绑定任意 node 或 edge；独立 Finding 证据必须使用该 Finding 的 verify claim | 持有效 claim |
| cell | open 需要显式 route；close 可由所属 Cell 执行；merge 仅 Steward 且源 Cell 不得有活跃 claim | Steward/Cell |
| lease | scope 内资源的 acquire/renew/release | Cell/Worker/Subworker |
| handoff | request/complete/cancel；完成只释放仍活跃的 claim 一次，cancel 清理不会完成的请求 | Steward 请求/取消，holder 完成 |
| watchdog | 只读返回实质进展、未过期/已过期 claim、未释放的 activeMembers（含精确会话 id、Cell、占用计数）、待处理 handoff、deadline 和 budget；不自动催促、交接或停止，也不追加事件 | Steward |
| finish | propose 需要 verified Finding 覆盖全部必需 criterion；Jeopardy 校验 `attrs.submission`；settle 要求无有效 claim/lease | Worker propose，Steward settle |
| stop | 以 deadline/budget/watchdog/operator 终止；保留部分结果，不等同验收 | Steward |
| report | 图派生的覆盖、路线、预算、指标和风险 | Steward |
| audit | 最近事件，包括 denied | Steward |

Cell 首次 frontier 应在参数中明确传入 open 的 `cell`；省略时默认 root。尚未领取过任何动作的 Cell 成员可改正一次错误的隐式绑定，首次 claim 后转绑会被拒绝。Worker/Subworker 继承父级 Cell。Steward 的 frontier 不绑定、不领取，只读查看全部或指定 Cell。关闭的 Cell 不再暴露动作、领取、写入或获取租约。最多三个同时开放的路线 Cell；关闭后可复用名额。`maxAgents` 按开放 Cell 中未释放的成员强制，`maxActions` 在 acquire 强制；Steward 通过 `watchdog.activeMembers` 取得精确的 `targetActor` 会话 id 回收已完成成员，仍持有效 claim/lease 的成员须由持有者自行释放后再回收。

`init.artifacts` 的路径以 `attrs.path` 为准，并兼容顶层 `path` 便捷别名；两种写法都经过授权根作用域校验，索引后的节点统一保存规范化 `attrs.path`、摘要和格式元数据。

## 5. 证据与状态机

- Fact：proposed/queued → observed 只能由 evidence 写入。
- Hypothesis：proposed/queued → running → supported/refuted/inconclusive；结论需要该 Hypothesis 的证据。
- Experiment：proposed/queued → running → completed/failed；completed 需要证据和 `attrs.outcome`，failed 也需要失败输出证据。
- Finding：proposed/queued → observed → reproduced → verified；verified 需要不同 actor、该 Finding 的 verify claim、独立 evidence 和 reproduction 步骤。
- Finding 必须通过 `attrs.criteriaIds` 关联至少一个 Goal criterion；未知 criterion 被拒绝。producer 始终不可改；criteria 与 Jeopardy `attrs.submission` 在 evidence/observed 后冻结。
- 工具调用的证据元数据必须放在嵌套 `evidence` 对象内（顶层 `operation` 是控制动作）；宿主同时兼容 `limitations` 字符串数组与单字符串，并在记录中统一为数组。证据可附带 `provider`、`operation`、`mode`、`effect`、`location`、`coverage`、`limitations` 与 `mutation`。`mode` 取 static/dynamic/emulation/rebuild；`effect` 取 read-only/annotate/patch/execute/external/debug-write；`mutation` 在只读或对比证据中写 `none`。
- `location` 由 `artifactSha256`、`space`、`value`、可选 `module` 和 `size` 组成。地址空间取 `va`、`rva`、`file-offset`、`managed-token`、`dex-offset` 或 `symbol`；数值统一为小写十六进制，符号保留原文。
- `rawOutputPath` 单独指向授权根内保留的原始日志、反编译或跟踪文件，与内联 `content` 和 `outputHash` 不同：内联正文只放有界摘要。正文与原始文件同时存在时，宿主用正文计算 `outputHash`、用原始文件计算 `rawOutputHash`；只有原始文件时可以省略 `outputHash`，若同时提供则校验原始字节并接受裸十六进制或 `sha256:` 前缀，记录时二者都是原始文件摘要。宿主校验该文件位于授权根内并记录 `rawOutputHash` 与 `rawOutputSizeBytes`；不得用文件路径冒充输出 hash。
- evidence ID 确定性生成；重复提交同一证据返回已有记录，不产生新事件或新进展。

### 权限与证明门禁

- `scope.permissions` 默认空集，旧 scope 缺少该字段也按空集处理。敏感 route 在 open 时检查 scope，claim 时重新检查；route `resources` 必须是精确资源键，且当前 actor 必须在同一 Cell 持有有效 lease，其他 actor 或其他 Cell 的 lease 不算。
- dynamic/emulation/debug 推导 `target-execute`；annotate 推导 `analysis-database-write`；patch/rebuild/repackage 推导 `target-patch`；debug-write 和 network 分别推导 `debugger-write` 与 `network-egress`。route.permissions 可额外声明权限。evidence 的 execute/debug-write/annotate/patch/external effect 使用同一权限映射。
- criterion.proof 默认 independent。cross-engine 要求 verifier 证据的规范引擎族不同于 producer；`ghidra-mcp` 与 `pyghidra` 同属 Ghidra。behavioral 要求 verifier 自己提供 dynamic/emulation/rebuild 的 execute 证据，并带 reproduction、coverage 和 limitations。producer 的证据再丰富也不能替代 verifier 的证明。
- MCP 执行守卫只放行已分类只读操作；rename、patch、调试写入、网络外发等按 scope 权限控制。脚本、eval、原始 command 和未识别操作 fail closed。宿主打开 store 时会同步 scope 缓存，插件卸载时清空。任意 shell 命令仍由 DSH 沙箱与操作者授权负责，不在该分类器的安全保证内。

## 6. 路线、预算与时间盒

非根 Cell 的 route 包含 `surface`、`method`、`toolFamily`、`expectedArtifact`、`stopWhen`、`timeboxSeconds`、`maxAttempts`。route ID 由前三项规范化后确定性生成；活跃 Cell 不允许重复 route ID，同一 tuple 不允许改用冲突契约，route Cell 内的节点也不能覆盖 Cell 契约。

路线统计按 route ID 聚合 attempts、evidence、supported/refuted/inconclusive、verified 和 elapsedMs。frontier 与 `claim next` 都按 route 保留默认两个 elite 动作；`reproduce`/`verify` 是状态门动作，排序时优先于 Artifact `ingest`/`enumerate`，避免待验收的 Finding 被同路线的大量产物操作挤出 frontier；`maxAttempts` 耗尽的路线不再产生动作。

`diversityReserve` 默认 0.2。接近 `maxActions` 时，只要仍存在未尝试路线，原子 `claim next` 只从这些路线选择；显式 `acquire` 绕过保留会返回 `DIVERSITY_RESERVE`。Run deadline 禁止新 claim、renew、Cell open/merge 和 lease acquire/renew；已有 claim 仍可在自己的路线时间盒/TTL 内写入结果。

## 7. 实质进展与心跳

只有以下事件推进 `progress`：新 evidence、新/变化的 artifact hash、有证据的 Experiment outcome、Hypothesis outcome、Finding reproduced/verified。普通 node/edge 写入和重复 evidence 不算进展。每个 run 保留完整进展指纹集合，旧 hash 不会因历史窗口淘汰而重新计为进展。

`reverse-board` 在 `agent/created` 上为已有 run 的 depth 0 Agent 安装可释放定时器；`init` 成功后也会启动。每次检查先等待 Steward 当前回合结束，再从最新状态判断并投递去重 notice；忙碌期间不会注入或累计待发心跳，回合结束后再判断。存储探测期间若 Agent/插件被释放，会在唤醒前再次检查并退出。非有限配置回退到 60 秒默认值并限制在 1 秒到 10 分钟之间。run settled/stopped 后定时器自行释放。

重新加载时，已有的 verified Finding 和开放 Question 不算新增里程碑。接管时没有未过期 claim 的 run，以已有的过期 claim、handoff、待结算提案、复现/验证动作和预算告警作为去重基线，不因浏览历史而开启回合。真实用户输入会解除这次静默，普通通知不会。接管后才过期的 claim 或新到达的截止时间即使发生在首拍前也会提醒；活跃任务仍可及时交接。Steward 的普通回合正常完成并给出最终答复后，该回合期间出现的待复现/待验证门槛与 verified/Question 里程碑会作为已读基线，不再为了同一批工作自动开启后续回合；只有回复之后新出现的门槛或里程碑才重新唤醒，过期、handoff、待结算与预算告警仍按各自规则提醒。心跳不写入图，过期记录仍由 Steward 查看和回收。

watchdog 使用 `progress.lastSeq/lastAt`，同时返回 `secondsSinceProgress`、`deadlineExceeded`、`budgetExhausted`。它是只读观察：重复调用不会追加 watchdog 事件，也不会累积恢复计数或 `needsHuman` 状态；旧运行里的历史 watchdog 事件仍可读取。活跃 claim 连续两分钟无实质进展（从最近一次进展或该 claim 创建时起算）只把 `stalled` 标记为观察结果；stall 不会请求 handoff、不会催促、不会中断 worker，也不会自动停止 run。只有 claim 过期、待处理 handoff、待结算提案、新验证通过的 Finding、已 observed/reproduced 且无活跃 reproduce/verify claim 的 Finding、开放 Question、到期/预算告警或 holder 明确报告不可恢复失败才需要 Steward 介入；同一状态只唤醒一次，无关图事件推进 seq 不会重复触发；普通 evidence/artifact 写入和“暂时无活可做”都不会唤醒，避免停掉子代理后又被自动拉起。

## 8. 报告与指标

报告增加 criteria coverage、Hypotheses、Experiments、无证据 Facts、route stats、budget use、progress、stop 和指标：独立假设/小时、证据/小时、路线切换、重复动作率、非进展事实率、证据型实验数和 verified Findings。路线耗时与切换从事件日志重放，包含过期 claim 和旧 v1 claim 的重建路线，释放耗时在 claim TTL 处封顶；活跃 lease 也会进入残余风险。

## 9. 明确边界

- 心跳只提醒，不自动改派或自动 stop；stall 只作为观察噪声，不催促、不中断正在工作的成员。最终停止和完成仍由 Steward 明确调用工具。
- 路线评分完全确定性，不在 claim 锁内调用模型。
- 第一版不做 UI，不做跨机器队列。
- Shell 执行仍受 DSH 沙箱、审批和操作者授权约束。`reverse_board` 的 roots/deny/lease 校验不能替代沙箱，宿主也不声称有一个能证明任意命令安全的完整解析器；技能、claim 或 lease 都不会扩大授权。

## 10. 验证覆盖

- reverse-store：并发单赢家、时间盒/截止、stop、验收覆盖、通用证据、状态机、实质进展、路线预算、watchdog/handoff、旧 v1 重建、hash-chain 和报告指标。
- reverse-tool：entry 挂载/卸载、plane 权限、Cell 继承、显式路线、generic evidence、stop、denied 审计和心跳去重/释放。
- reverse-policy：路径/资源边界、确定性 ID、路线契约、UCB、route elite cap 和 maxAttempts。
- agent-preset/preset-sync：YAML 与声明一致、persona 同步、dispatch 无 reverse-board。
- reverse skills：五个 SKILL.md 的 frontmatter 名称唯一且为 kebab-case、描述可路由、无 BOM；技能不声明新顶层工具，不修改 persona。
- reverse-store/policy：默认空权限、敏感 route、同 actor/Cell lease、跨引擎族和 verifier 行为证明。
- reverse-capability-guard：已知只读 MCP 操作、敏感权限映射、脚本/eval/未知操作 fail-closed，以及安装层 scope 缓存。
- reverse-benchmark：冻结 corpus、真实分类器重复评分、F1 边界、非法 episode、配置/次数/覆盖拒绝、确定性 CLI 报告。
- 文档：技能路由、tooling detect、证据字段、权限/证明和 DSH 沙箱边界与当前工具契约一致。
## 11. 离线基准与外部 episode 评分

`scripts/probes/reverse-benchmark-corpus.ts` 冻结 7 个合成 case 及其 SHA-256，覆盖 ELF、原生 PE、PE/CLI、APK、普通 ZIP、伪装 ELF 和未知格式。`reverse-benchmark.ts --out <file>` 对每个 case 至少重复 5 次，比较透明的扩展名 baseline 与真实 `classifyArtifact`，输出格式正确率、事实 F1、repeatAgreement 和不确定性。重复确定、区间为零只说明结果稳定，不代表模型置信度；actions/tool counts 未测量时为 null。

`reverse-benchmark-episodes.ts` 对两份外部 agent episode 文件做离线比较：每侧只能有一个 configuration，每个 caseId 至少 5 个不同 attempt，且两侧 case/attempt 完全匹配。缺少或多余配对返回 COVERAGE_MISMATCH，混合配置返回 MIXED_CONFIGURATION，次数不足返回 INSUFFICIENT_ATTEMPTS。事实只按已知别名匹配，F1 为 `2*matched/(2*matched+unsupported+missing)`；未知措辞计为 unsupported 并进入 reviewFlags。

外部报告明确 `agentEvidence: true` 与 `independentlyVerified: false`：输入被视为外部 agent 证据，但 actions、tokens、elapsedMs 不由宿主复核。corpus 报告则为 `agentEvidence: false`，只证明确定性分类器行为。两种模式都不访问网络、调用模型、加载凭证或执行真实目标。

```bash
node scripts/probes/reverse-benchmark.ts --out /tmp/reverse-corpus.json
node scripts/probes/reverse-benchmark.ts --baseline baseline.json --candidate candidate.json --out comparison.json
```
