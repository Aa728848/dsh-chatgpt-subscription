# 模型执行优化：证据、边界与验收

本页解释 [模型画像](../src/host/runtime/open-models/profiles.ts) 选用哪些执行策略，以及如何验证。这里的“开源模型专项优化”也覆盖显式登记的托管型号，不代表这些模型都已经开放权重。猫榜资料核对日期：2026-12-27。

## 一、实战数据如何影响策略

依据[致知（猫榜）Agent 任务](https://llm2014.github.io/llm_benchmark/#category=code_v3)的[数据集索引](https://llm2014.github.io/llm_benchmark/data/datasets.json)、[项目和档位说明](https://llm2014.github.io/llm_benchmark/assets/i18n.js)与 8 期记录，重点核对[十月](https://github.com/llm2014/llm_benchmark/blob/43e465236da0a50cd77b4fa78d9c71c76926f7e2/docs/data/code_v3/2026-10.json)和[十二月](https://github.com/llm2014/llm_benchmark/blob/43e465236da0a50cd77b4fa78d9c71c76926f7e2/docs/data/code_v3/2026-12.json)的逐项评语。私有题库、不同模型、不同推理档和不同 Agent 不能直接当成同一条件下的对照；跨月重复记录不是独立样本。等级描述需要多少人工干预，不是通过率；`Pass`（前代已达 A，不重测）、`Skip`、`Pending` 不作为本代成功。

K3.2 Flash 两条记录均标为 `max`，但评级、总耗时与单题耗时并不总是同向。可比题、成本计算和不同预设的处理建议见[模型与预设执行优化矩阵](model-preset-audit.md#五公开对照能转化成什么)。不能据此推断“更长一定更好”或“某种协议更聪明”。[官方发布说明](https://www.kimi.com/en/blog/kimi-k3-2-flash)和[评测脚注](https://kimi-img.kimi.ai/pub/slides/kimi-fs/managed-assets/83d3cb46-f214-4f02-9a2a-1e798fa53f31.webp)也明确区分日常档与跑分环境。

| 实战记录（仅指该次组合） | 选用的行为 | 反例或验收重点 |
| --- | --- | --- |
| K3.2 Flash + Kimi Code，O 为 D，评语指出定位后仍反复试探；换 Claude Code 为 B+ | 小复现区分假设，有修改授权才做可回退修复；允许产生新证据的长任务 | 不因换外层程序描述、注释就判定有新证据；不催只读审查改代码 |
| K3.1 Pro，N 反复查资料、低效自测；M 缺动态元素。K3 的 L 未达目标帧率 | Pro 优先查首个失败依赖、主流程和动态状态；K3 比较可复测的性能基线 | 不能用漂亮静态画面替代交互，不能把加速声称当计时结果 |
| GLM-5.4，K 多轮未调通核心功能，O 为 D | 沿一次输入跨组件追到首个预期/实际分歧 | 不把 5.4 的故障策略推给 5.3。5.2/5.3 只在恢复时强调集成路径 |
| MiniMax M4，L 超时且主流程未完，O 为 C | 先跑通主流程再打磨细节 | 不改变 M2/M3 的执行限制与参数修复 |
| Qwen3.8 Max 0902（十月），J 动画逻辑、M 科学数据有误；Qwen4 Max，Q 为 D | 0902 查状态转换与单位；4 Max 对照原始基线且先验证正确性 | 不把 Max 的重试提示注入 Flash、Preview 或本地权重变体 |
| MiMo V2.6 Pro，H 过度调试、K 主流程不可用；Step 5，O 陌生技术栈定位失败 | MiMo 用真实输入查最早的故障点；Step 5 核对本机安装版本的接口与最小示例 | 不自动给 MiMo Flash、Step 5 Preview 启用 |
| Hy4，O 在原地修补；Hy4 Flash，O 引入新问题；Hy4.1 Flash，O 为 D、修复停在表面 | 分别检查竞争假设、相邻回归、上游值的生产者 | 同名 `hy4-flash` 在 OpenCode Go 按目录身份走 4.1；其他线路不借用此映射 |
| DeepSeek V4.1 Flash 1214 + DSH，N 陌生第三方 API、视觉问题漏检，Q 为 C | 保持独立精简纪律，补充已安装接口、可见交互、同负载正确性和性能对照 | 不叠加第二个进展治理器；1017/未知代际不借用 1214 的提示 |

### Flash：区分探索、停滞和交付

在[十二款 Flash 横评](https://www.bilibili.com/video/BV1Gz2WzoEUU/?t=1098)中，Kimi K3.2 Flash Preview 的初稿可运行性与多轮修复后的表现不同；DeepSeek V4.1 Flash 1214 则有长推理耗尽输出、优化方案过早收敛的样例。Preview 并不证明各订阅线路的快照相同；单次失败不作为能力重新分档的依据。

- **1214**：根据[行动前自查对照](https://github.com/karminski/deepseek-v4.1-flash-1214-issue-pov/blob/main/results/seal_hint_max_1214.md)，在共享或不可逆变更前检查授权、连带影响和可回退的替代办法。自查不替代宿主审批。短问候异常另见[原作者复现](https://github.com/karminski/deepseek-v4.1-flash-1214-issue-pov/blob/main/results/final_report_zh.md)；不向所有请求填充系统提示。
- **K3.2 Flash**：新读取的调用方、范围或内容可使上次失败失去可比性；重复读取不算。鼓励复现、获授权后修复、重跑原例并核实真实交互，不能用占位代码或自报截断代替交付。
- **性能任务**：1214、K3.2 Flash 和 Qwen 在优化停滞时用小实验比较不同假设，先核实等价输入和输出再比较速度。不要求普通修复扩大范围或另写一套方案。


## 二、研究与模型卡的使用边界

- [SWE-agent](https://arxiv.org/abs/2405.15793) 研究工具接口和反馈，[Kimi K3 §4.2.1](https://arxiv.org/html/2607.24653v2#S4.SS2.SSS1) 讨论不同框架的训练分布。这里利用真实工具返回、按任务反馈，而不是仿写别家系统提示或假设同源训练。
- [SWE-bench](https://arxiv.org/abs/2310.06770) 用真实仓库问题检验修复；[ReAct](https://arxiv.org/abs/2210.03629) 研究推理与行动交替。重复失败提示只引导下一次可区分假设的检查，不替模型做决定。[τ-bench](https://arxiv.org/abs/2406.12045) 提示要核对最终状态和多次运行的一致性。
- [Lost in the Middle](https://arxiv.org/abs/2307.03172) 研究的是检索和问答的位置效应，不证明所有新型号都会在特定 token 数退化。只在原有状态锚中保留活动文件与下一项验证重点，不根据架构名推导阈值。
- 不同厂商评测条件不统一：[DeepSeek V4.1 Flash](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash) 披露 DSH Minimal 等环境，[GLM-5.3 Flash](https://huggingface.co/zai-org/GLM-5.3-Flash) 对不同基准选用不同框架，[Hy4.1 Flash](https://huggingface.co/tencent/Hy4.1-flash) 引入 WorkBuddy 训练环境。[Kimi K3.1](https://www.kimi.com/en/blog/kimi-k3-1-pro)、[GLM-5.4](https://huggingface.co/zai-org/GLM-5.4)、[MiniMax M4](https://www.minimax.io/blog/m4) 等报告用于核对能力范围，不反推本插件的提升幅度。

其余型号的重点来自公开能力说明或通用工程验收，不是已证实的性格缺陷。缺乏同型号实战对照时，优先替换原有长任务状态锚的短规则，不增加新的常驻系统段或额外失败提醒。下表链接是系列参考，不将代表型号的分数或协议复制给其他变体。

| 画像组与参考资料 | 恢复或执行重点 |
| --- | --- |
| [Kimi K2.5](https://huggingface.co/moonshotai/Kimi-K2.5)、[K2.8](https://www.kimi.com/code/docs/kimi-code/models.html)、[K3](https://huggingface.co/moonshotai/Kimi-K3) | 产物与输入、最新纠正、接续未验证项 |
| [GLM-4.7](https://huggingface.co/zai-org/GLM-4.7)、[5](https://huggingface.co/zai-org/GLM-5)、[5.3](https://huggingface.co/zai-org/GLM-5.3)、5.3 Flash | 字段类型、接口集成、状态转换 |
| [DeepSeek V3](https://huggingface.co/deepseek-ai/DeepSeek-V3)、[R1](https://huggingface.co/deepseek-ai/DeepSeek-R1)、[V3.2](https://huggingface.co/deepseek-ai/DeepSeek-V3.2)、[V4](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro) | 调用边界、约束复核、区分意图与工具实效、完整交互；R1 不新增系统指令 |
| [MiniMax M2.5](https://huggingface.co/MiniMaxAI/MiniMax-M2.5)、[M3](https://huggingface.co/MiniMaxAI/MiniMax-M3)、[Qwen3](https://huggingface.co/Qwen/Qwen3-32B)、[Qwen3.5](https://huggingface.co/Qwen/Qwen3.5-35B-A3B)、[Qwen4](https://huggingface.co/Qwen/Qwen4-35B-A3B) | 核实参数类型、返回值、可观察主路径、要求的输出结构 |
| [Step 3.5](https://huggingface.co/stepfun-ai/Step-3.5-Flash)、[MiMo](https://huggingface.co/XiaomiMiMo/MiMo-V2.5)、[Ling](https://huggingface.co/inclusionAI/Ling-3.1-Flash)、[Hy3](https://huggingface.co/tencent/Hy3)、[LongCat](https://huggingface.co/meituan-longcat/LongCat-2.5) | 依赖标识、错误来源、论据与来源、核心功能、已验证里程碑 |
| [gpt-oss](https://huggingface.co/openai/gpt-oss-120b)、[Mistral Large 4](https://huggingface.co/mistralai/Mistral-Large-4-1T-A52B)、[Nemotron](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16)、[Muse Spark Open](https://huggingface.co/meta-models/Muse-Spark-Open-816B-A42B)、[openPangu](https://huggingface.co/openpangu/openPangu-2.0-Pro) | 工具返回与推断分开、字段契约、来源定位、观察与解释分开、单位与空值 |
| [Ornith](https://huggingface.co/ornith-ai/Ornith-1.5-122B)、[Beam](https://huggingface.co/reflection/Beam-1.0-501B-A23B)、[Inkling](https://huggingface.co/thinkingmachines/Inkling-Small)、[Laguna](https://huggingface.co/poolside/Laguna-S-2.1)、[Gemma 4](https://huggingface.co/google/gemma-4-31B-it) | 不改预期来迁就实现、核对调用方、提取值的不确定性、跨文件接口、单步工具核实 |

### 压缩恢复的精确版本差异

下列材料只用于选择压缩后最先找回的事实，不证明模型固有缺陷或插件提分。仅在 `compaction` 事件沿用同一条 `RULE`，替换家族短句；不叠加静态段、改变频率、切换能力档或增加模型调用。相邻版本、量化后缀、免费别名均须单独取证。

| 精确标识 | 核对材料及边界 | 恢复时优先检查 |
| --- | --- | --- |
| `glm-5.3` | [致知八月 K 题](https://raw.githubusercontent.com/llm2014/llm_benchmark/43e465236da0a50cd77b4fa78d9c71c76926f7e2/docs/data/code_v3/2026-08.json)：Max + Claude Code 得 D，评语提到陌生 API 未查文档。[官方工具评测](https://huggingface.co/zai-org/GLM-5.3/raw/main/README.md)不能推出所有技术栈都熟悉。 | 用本地文档或类型核实陌生接口，再验集成路径；5.2 和 Flash 不继承。 |
| `ling-3.1-flash` | [模型卡](https://huggingface.co/inclusionAI/Ling-3.1-Flash/raw/main/README.md)记录多次压缩、数百轮工具调用的长任务环境；未披露可迁移的最优触发阈值。 | 从上次验证结果、原始出处和下一个未决项续做。 |
| `hy3` | [厂商报告](https://huggingface.co/tencent/Hy3/raw/main/README.md)称工具恢复已改进，但[十月 J、K](https://llm2014.github.io/llm_benchmark/data/code_v3/2026-10.json)仍有失败。不能由此断定协议错误。 | 实际重放一次输入，核对状态变化再打磨表现。 |
| `nvidia-nemotron-3-ultra-550b-a55b-bf16` | [模型卡](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16/raw/main/README.md)分别报告 RULER 1M 和 BrowseComp；长窗检索与外部证据核验不是同一能力。 | 把关键结论追到原文，核对是否回答了问题。 |
| `gemma-4-e2b-it`、`gemma-4-e4b-it` | [Gemma 4 指令模型卡](https://huggingface.co/google/gemma-4-31b-it/raw/main/README.md)的 MRCR v2 八针 128k 均值为 19.1%、25.4%，不据此推导缩窗阈值。 | 先对齐最新约束和精确文件或字段，再执行下一步。 |

## 三、运行时契约

1. 先按[精确身份表](../src/host/runtime/open-models/identity.ts)确定画像，再按 `executionPolicy` 选择策略。同一画像含多个变体时可以继续按精确 ID 收窄。未登记型号没有兜底策略。常驻纪律不随步骤变化，不动态增删工具，不改思考强度、窗口、价格、缓存或权限。
2. [重复校验反馈](../src/host/runtime/open-models/check-recovery.ts)只针对上表中 K3.1、K3.2、GLM-5.4、M4、Qwen 两个指定版本、MiMo V2.6 Pro、Step 5 及混元三个版本。前台测试、构建、类型或 lint 检查在不同步骤再次返回相同非零退出码和完整诊断时，下一步最多追加一条该型号的建议，每个用户回合至多一次。不同工作目录和命令分别比较。同批重复只算一次，冲突不判定；不根据程序源码或文本里的退出标记猜测。
3. 只比较结构化终态回执，内存至多保留 8 个历史检查及 8 个当步检查的摘要。无输出、每条输出流超过 16,384 个字符、截断、取消、权限拒绝、超时、流水线或没有终态事件时不触发。新提示不复制命令或日志。没有更改已有硬护栏。
4. 模型常驻纪律、状态锚、只读空转提示、无进展治理及失败建议统一按[实际预设与脚手架](configuration.md)决定。按已装配预设、会话投影和最近有效选择识别，创建时的会话头只作兜底。当前为直通的蜂窝末级成员也适用。精简或自适应直通 / 前沿档不发送；完整护栏仍需对应画像及专项开关。缓存、权限、协议修复与全局推理防坍塌不依靠这些提示。
5. 工具失控守卫控制重复校验与只读空转。K3、K3.1 和 K3.2 对新文件、读取范围或结果重置只读计数；交替已见内容不算新证据。K3.2 和 DeepSeek V4.1 Flash 的进展治理读取子调用及外层输出，不把只改程序注释或说明视为进展。K3.2 不截流。切换模型、用户新输入不沿用旧失败。
   - 推理字符单独只能触发一级核验；跨步骤连续重复至少两次后才允许长度加速升级。同一批的子调用与外层观察只算一次，新的成功证据优先。纯步数仍为 6 / 10 / 14 步三级提示；只有确实缺少用户决定、凭据或授权才提问。
   - DS 还须已发提醒、达到首级步数、持续重复且本次仍是纯推理，才允许在 32,000 字符处中断并引导；每请求最多两次。K3.2 只软提醒，独立的复读防护不变。真实输出耗尽和疑似漏交由[回合结算](configuration.md#收尾观测与自动压缩延后)单独处理。
6. K3.2 与 GPT 的补充播报句仅在已有系统段未提供同类指引时使用。已有 GPT 工程段不重复追加；不修改调用方的系统文本，不根据工具结果或用户消息重排前缀。
7. 状态锚记录 Code Mode 中成功读写与补丁的目标，不把任意工具的 `path` 当文件，不把失败调用当修改成功。出现文件名仅代表触及，不证明通过验收。

## 四、如何复验

离线回归：`npx vitest run open-models-optimizations kimi-k32-flash-profile deepseek-v41-flash --reporter=dot`。覆盖型号与同名线路隔离、重试与成功交错、并行冲突、同一读取改包装、跨模型切换、关闭开关、恢复文件和宿主消息接纳。只验证执行策略，不调用模型。

真实对照应在另行授权的评测环境执行，不能与离线测试混用。分别用基线和候选插件，在同一模型快照、线路、思考档、预设、权限、代码起点和预算下开启新会话，交错顺序多次重复。以可独立检查的交付结果为主，不把提示触发次数当能力提升。可选公开任务类型：

- 修复：给出失败工程与复现命令，保留未展示的相邻回归；以原例和相邻回归都通过为准，记录人工介入。
- 交互：输入数据并切换状态，核对真实计算结果、重置路径和不同视口，不只看首帧。
- 优化：同一机器、相同输入和正确性断言，预热后比较多轮中位数，同时记录任务耗时和实际 token。
- 长任务：在压缩前变更一个契约，恢复后检查是否沿用最后一次纠正、是否遗漏调用方或重复已经完成的动作。

按型号分别报告成功率、同任务的胜负平、耗时、每次成功成本、无效重试和越界修改。保留失败与超时样本；证据不足时不调高能力档位、不扩大策略范围。
