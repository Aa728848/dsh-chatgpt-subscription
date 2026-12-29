# 部署配置、凭据存储与安全参考

本文档涵盖 `@eddyskywalker/dsh-chatgpt-subscription` 在 DSH Profile 中的配置项、账号池存储后端、网络代理与网页抓取策略、全量环境变量速查以及宿主安全边界。

---

## 目录

1. [Profile 插件配置（`cordis.patch.yml`）](#1-profile-插件配置cordispatchyml)
2. [号池与凭据存储（`poolStorage`）](#2-号池与凭据存储poolstorage)
3. [统一网络代理与网页抓取](#3-统一网络代理与网页抓取)
4. [运行时并发控制与安全诊断](#4-运行时并发控制与安全诊断)
5. [环境变量全量参考](#5-环境变量全量参考)
6. [安全与隐私不变量](#6-安全与隐私不变量)

---

## 1. Profile 插件配置（`cordis.patch.yml`）

安装插件后，DSH Web Profile（默认位于 `$DSH_HOME/profiles/web/cordis.patch.yml`）包含两条加载行：

- `id: dsh-chatgpt-subscription`：核心宿主与全部供应线路入口；
- `id: dsh-chatgpt-subscription-progress-updates`：「进展更新」独立组件入口（可在 Web 插件管理页单独启停）。

> **重要**：Cordis 的 patch 层按 `id` **整体替换**对应条目的 `config` 对象。所有配置字段均声明在核心行 `id: dsh-chatgpt-subscription` 上；修改时请将需要的字段合并在同一 `config:` 块内。

### 配置示例

```yaml
# $DSH_HOME/profiles/web/cordis.patch.yml
- id: dsh-chatgpt-subscription
  config:
    poolStorage: keyring                  # keyring（桌面默认）| credentials（无桌面环境的服务器推荐）
    fetchProvider: auto                   # auto | plugin | dsh
    fetchMaxBodyChars: 100000             # 插件抓取解码后的最大字符数
    fetchMaxResponseBytes: 2097152        # 插件抓取进入解码前的最大字节数（2 MiB）
    syncAgentPresets: true                # 启动时同步/注册内置 dispatch / reverse / direct / swarm 预设
    subagentModelAuthorization: true      # 强制校验子代理显式/继承模型白名单
    subagentModelTools: []                # 额外需显式路由校验的自定义委派工具名（默认已含 subagent）
    subagentModelInheritTools:            # 继承父会话路由的委派工具校验列表
      - subagent_fork
      - spawn_teammate
    subagentModelScope: session           # session | preference
    noAnswerResume: {}                    # 开启无答案/无工具空结束自动续跑；设为 false 关闭
    reasoningCollapseGuard: false         # 推理复读塌缩熔断（默认关闭；传 {} 或参数对象开启）
    codexStreamIdleTimeoutMs: 120000      # Codex 流式传输空闲超时毫秒数
    progressUpdates: true                 # 启用 progress_update 进展汇报（热生效）
    progressUpdatesNudgeThreshold: 24     # 连续多少步工具调用未汇报时温和提醒（1–50，热生效）
    progressUpdatesLanguage: auto         # auto | zh | en | ru（热生效）
    advisorFeatureEnabled: true           # 是否加载本插件内置顾问；关闭后重载插件或重启生效
    advisorEnabled: false                 # 新对话默认关闭顾问；单个对话可在输入栏顾问弹层单独覆盖
    advisorProvider: ''                   # 新对话默认顾问 Provider
    advisorModel: ''                      # 新对话默认顾问模型
    advisorReasoningEffort: auto          # auto 使用模型默认推理强度
    advisorMaxTokens: 4096                # 单次顾问输出上限
    advisorTimeoutMs: 300000              # 单次咨询总超时（最长 5 分钟）
    advisorMaxRetries: 1                  # 临时错误的最大追加重试次数
    advisorContextTokenBudget: 100000     # 顾问历史的独立上下文预算
    advisorSessionTokenBudget: 1000000    # 单个对话累计可消耗的顾问 token 上限；0 表示不限制
    planModePipeline: true                # 启用调度模式 enter_plan_mode / leave_plan_mode（热生效）
    dispatchExecutionGuard: true          # 启用调度执行守卫与 Mandate v2 账本守卫（热生效）
    teamPolicyCacheGuard: true            # 摘除 Agent Teams team:policy 系统段并改为尾部投递（热生效）
    timelineCacheGuard: true              # 冻结 Timeline 规划段与任务工具描述，变更改为尾部投递（热生效）
    toolRunawayGuard: true                # 工具重复调用/同族报错/无变化轮询分级提醒；Kimi 保留强停（热生效）
    completionObservation: true           # 收尾原因与统计观测（热生效）
    completionCheck: false                # 有未完成待办、交付条件或漏答时提醒（热生效）
    completionQuestionCheck: false        # 询问式结尾检查，按风险分流，全模型生效（热生效）
    completionBlockerMarkers: false       # 机器可读阻塞类别标记，全模型生效（热生效，建议新会话启用）
    mediaTools: true                      # 注册 17 个图像/音频/视频工具（重载插件或重启后生效）
    deepseekV41FlashOptimization: true    # DeepSeek V4.1 Flash 上下文稳定性与推理防坍塌优化（热生效）
    openModelsOptimization: true          # 已登记开源模型与特定型号画像的运行时稳定与前缀缓存保护（热生效）
    openModelsStateAnchor: auto           # 模型状态锚（含 DeepSeek V4.1 Flash）：auto | recovery | full | off（热生效）
    scaffoldingMode: adaptive             # 运行时脚手架模式：adaptive | full | minimal（热生效）
    runtimeMeter: auto                    # 尾部客观资源仪表盘：auto | always | off（热生效）
    pollingLoopGuard: true                # 高频空轮询尾部提醒（热生效）
    skipSessionTitle: true                # 跳过本插件线路的自动会话标题请求，改用首条消息（热生效）
    cacheWarmup: true                     # 受控线路的大结果 ref:// 预览（热生效）
    cacheWarmupAllProviders: true         # 将大结果 ref:// 预览扩展至全部供应线路（热生效）
    cacheWarmupRetrieval: true            # 受控线路的导航检索大纲投影（热生效）
    cacheWaitWarmup: true                 # 等待子代理或后台任务期间的续热：Kimi、Claude、Qoder、MiniMax 默认启用（热生效）
    idleCacheWarmup: false               # 普通空闲续热，仅 Kimi Code；可能额外计费
    idleCacheWarmupMaxCount: 1
    idleCacheWarmupMaxMinutes: 60
    idleCacheWarmupMinTokens: 16384
    compactSoftRatio: 0.6                 # 软水位压缩比例：0.5 | 0.6 | 0.7 | 0.8 | 0（热生效）
    compactDecisionMode: cooperative     # conservative | cooperative | aggressive（热生效）
    compactOnModelRequest: true          # 允许模型申请压缩（默认开启，热生效）
    compactBeforeCacheExpiry: true        # 过软水位且前缀缓存将到期时优先顺手压缩（热生效）
    deferredBatchPruning: false           # 仅在缓存过期或切模型重建前缀时批量无损瘦身旧大结果（热生效）
    compactionRouteSkipWarmCache: true    # 原会话缓存仍热时跳过异构模型压缩改派（热生效）
    rollingCompaction: true               # 热缓存下按条件保留部分早期原文（热生效）
    cacheAffinity: true                   # 轮换优先选前缀缓存仍热的账号（剩余额度 ≥20%，热生效）
    kimiSpeedAffinity: true              # Kimi K3.1 Pro 新会话优先复用已记住的高速键（实验性，热生效）
    promptCacheOverrides: {}              # 部署级缓存语义覆盖；修改后重载插件
```

### 字段速查表

| 字段 | 类型 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `poolStorage` | `'keyring' \| 'credentials'` | `'keyring'` | 重载插件（在「设置 → 运行增强 → 凭据存储位置」切换则即时生效并优先） | 插件平台凭据共用的后端（号池、单 Key 线路、Kimi Code 等） |
| `fetchProvider` | `'auto' \| 'plugin' \| 'dsh'` | `'auto'` | 重载插件 | `web_fetch` 抓取后端选择策略 |
| `fetchMaxBodyChars` | 正安全整数 | `100000` | 重载插件 | 插件抓取解码后交给工具的最大字符数 |
| `fetchMaxResponseBytes` | 正安全整数 | `2097152` | 重载插件 | 插件抓取解码前截断的响应字节上限 |
| `syncAgentPresets` | `boolean` | `true` | 重启 / 重载 | 是否自动注册或同步内置 `dispatch`、`reverse`、`direct` Agent Preset |
| `subagentModelAuthorization` | `boolean` | `true` | 重载插件 | 是否启用子代理路由白名单单调守卫；启用时，`list_subagent_models` 的反馈还会提示按任务需要为选中的模型显式选择思考强度 |
| `subagentModelTools` | `string[]` | `[]`（内置含 `subagent`） | 重载插件 | 需要强制成对提供 `{ provider, model }` 的额外委派工具 |
| `subagentModelInheritTools` | `string[]` | `['subagent_fork', 'spawn_teammate']` | 重载插件 | 继承调用者路由的委派工具校验清单；设 `[]` 关闭继承校验 |
| `subagentModelScope` | `'session' \| 'preference'` | `'session'` | 重载插件 | 仅影响 DSH 0.2.3 之前的宿主：`session` 仅约束记录了策略的会话，`preference` 额外约束没有记录的会话。DSH 0.2.3 起，新旧会话都按「子智能体」当前设置判断 |
| `noAnswerResume` | `object \| false` | `{}`（开启） | 重载插件 | 模型未输出正文也未调工具即结束时自动续跑；新宿主队列有未消费输入时优先唤醒已有队列，否则补发续跑提示 |
| `reasoningCollapseGuard` | `GuardOptions \| false` | `false`（关闭） | 重载插件 | 字面 + 语义双信号连续越线时切断退化推理流并续跑 |
| `codexStreamIdleTimeoutMs` | 正整数（ms） | `120000` | 重载插件 | Codex Responses 流式传输活动空闲超时 |
| `progressUpdates` | `boolean` | `true` | **热生效（volatile）** | 控制进展展示与催促；工具声明和可见时的系统段保持稳定，关闭时返回未展示 |
| `progressUpdatesNudgeThreshold` | `1..50` 整数 | `24` | **热生效（volatile）** | 委派树合并计数，有步号时按发出会话去重；子代理达到阈值只待主代理下一次有效工作步处理，不催子代理、不唤醒空闲会话 |
| `progressUpdatesLanguage` | `'auto' \| 'zh' \| 'en' \| 'ru'` | `'auto'` | **热生效（volatile）** | 进展汇报输出语言 |
| `promptInjectionEnabled` | `boolean` | `false` | **热生效（volatile）** | 提示词注入总开关；主插件直接注册系统提示词分节，无需安装扩展 |
| `promptInjectionText` | `string` | `''` | **热生效（volatile）** | 用户自行填写并注入系统提示词的正文；留空不注入，主插件不内置任何提示词 |
| `promptInjectionExcludePresets` | `string` | `''` | **热生效（volatile）** | 按预设 ID 排除提示词注入（逗号分隔；大小写不敏感）；设置页以当前 profile 的实时预设列表勾选保存，并保留无法识别的旧值。留空表示不排除；有排除项但无法识别当前预设时保守不注入 |
| `promptInjectionExcludeSessions` | `string` | `''` | **热生效（volatile）** | 按会话 ID 排除提示词注入（逗号分隔，精确匹配）；留空表示不排除 |
| `reasoningSeedTargets` | `{ provider: string; model: string }[]` | `[{ provider: 'codearts', model: 'deepseek-v4.1-flash' }]` | **热生效（volatile）** | 精简思考示范的生效供应商模型路线。设置页第二级按供应商列出具备回放通道、且不需要签名或加密思考的模型；同一模型出现在多条可承载线路时会分别列出。已确认不可用的模型和签名/加密思考模型不会出现，手工写入也不会在运行期生效；`[]` 关闭。未设置时默认启用 CodeArts 的 DeepSeek V4.1 Flash；旧字段 `deepseekV41FlashReasoningSeed` / `minimaxM4ReasoningSeed` 任一开启时由旧开关接管，一旦写入具体路线就由路线列表接管，`[]` 关闭；Sub2API 仅在 Chat Completions 通道生效，账号固定到其他协议时不会注入；显式关闭思考（off / none / disabled）时不注入；DeepSeek V4.1 Flash 不再限制思考档位，max、high、low 或未指定档位均生效 |
| `planModePipeline` | `boolean` | `true` | **热生效（volatile）** | 是否在 `dispatch` 预设下开放 `enter_plan_mode` / `leave_plan_mode` |
| `dispatchExecutionGuard` | `boolean` | `true` | **热生效（volatile）** | 执行期拦截子代理越权调用主控专用工具、拦截空 `sleep` 及校验 Mandate v2 账本 |
| `teamPolicyCacheGuard` | `boolean` | `true` | **热生效（volatile）** | 把内置 Agent Teams 的 `team:policy` 段从 system prompt 摘掉，改为开关切换时以尾部用户消息投递一次，避免中途开团队协作刷掉整段前缀缓存 |
| `timelineCacheGuard` | `boolean` | `true` | **热生效（volatile）** | 冻结实验性 Timeline 插件的 `timeline:planning` 系统段与 `timeline_tasks` 工具描述，变更改为尾部用户消息投递一次；避免中途改显示语言/写作提示词时刷掉 Kimi/MiniMax 的整段前缀缓存。未安装 Timeline 时静默 |
| `toolRunawayGuard` | `boolean` | `true` | **热生效（volatile）** | 各线路重复工具调用分级提醒；只有 Kimi 保留第 12 次强停，MiniMax 保留自己的官方失控规则 |
| `completionObservation` | `boolean` | `true` | **热生效（volatile）** | 以 ignorable 插件记录保存 waiting/open-todos/asked/done/output-limit、逐项验收状态、等待唤醒关联、请求诊断与提醒统计，不进入模型历史 |
| `completionCheck` | `boolean` | `false` | **热生效（volatile）** | 未完成待办、显式验收条件或有证据的漏答可触发提醒（受脚手架门控）；普通提醒每回合同 GOAL 最多三次，DONE-WHEN 交付门禁每个契约只提醒一次；子代理会话和 `hand_back` 等交回报告不再拉起；开启时请关闭 auto-continue 自治循环 |
| `completionQuestionCheck` | `boolean` | `false` | **热生效（volatile）** | 检测末尾段落的文字反问并按全篇风险分流（对所有模型生效）：低风险短问句提醒直接执行或改用正式提问工具，含高风险词或超过 500 字的长汇报绝不催促直接执行，仅提醒改用正式提问工具并可先完成无须授权的独立步骤；开启时请关闭 auto-continue 自治循环 |
| `completionBlockerMarkers` | `boolean` | `false` | **热生效（volatile）** | 允许模型输出独立阻塞标记行，展示时移除并阻止主动提醒（对所有模型生效）；关闭时完成度提醒改为要求直接说明阻塞；建议新会话启用 |
| `mediaTools` | `boolean` | `true` | **重载插件 / 重启** | 统一注册 Codex 生图、Kimi 视频挂载、MiniMax 图像/音频/视频、MOSBRIDGE 生图/编辑与视频生成、Sub2API 生图/编辑、Grok Imagine 生图与视频共 17 个工具；`false` 时均不进入 schema，MiniMax 仍叠加自己的线路开关；Kimi 既有会话在工具表变化后重建一次前缀缓存 |
| `deepseekV41FlashOptimization` | `boolean` | `true` | **热生效（volatile）** | V4.1 Flash 上下文保护与执行优化。仅脚手架选 `full` 时，实际发送状态锚、长目标需压缩且同路由主请求仍有后续工具工作，才可能额外请求一次目标摘要，消耗额度。其余情况用本地目标；失败不逐锚重试 |
| `openModelsOptimization` | `boolean` | `true` | **热生效（volatile）** | 为已登记的开源模型与特定型号（如 Kimi K3.2 Flash）提供上下文稳定性、针对性执行纪律、按画像启用的无进展软提醒、[重复验证失败时的分型号排查建议](open-model-execution.md)与前缀缓存保护（未登记的模型不受影响；亦可在「运行增强 → 缓存与上下文」中切换） |
| `openModelsStateAnchor` | `'auto' \| 'recovery' \| 'full' \| 'off'` | `'auto'` | **热生效（volatile）** | **模型状态锚**（运行增强 → 缓存与上下文）。沿用原键，通用模型与 DeepSeek V4.1 Flash 分别受各自专项和脚手架开关约束。`auto` 下 Kimi K3 系列、DeepSeek V4 Pro / Flash、V4.1 Flash 全系列、GLM-5.4、MiniMax M4 仅在压缩恢复或跨水位时提醒，其余已登记家族保留周期与退避。`recovery` 统一仅恢复与跨水位，`full` 另允许周期提醒，`off` 关闭锚点和相关提示，不关闭独立的进展治理 |
| `scaffoldingMode` | `'adaptive' \| 'full' \| 'minimal'` | `'adaptive'` | **热生效（volatile）** | 自适应按当前预设和精确型号判断，直通及前沿档不发模型纪律、状态锚或进展催促。`full` 允许匹配的模型引导及上述可选摘要；`minimal` 关闭模型引导。均保留缓存、权限、溢出保护和独立配置的客观仪表盘。此项不是预设选择器 |
| `runtimeMeter` | `'auto' \| 'always' \| 'off'` | `'auto'` | **热生效（volatile）** | 前缀缓存友好的尾部单行客观资源仪表盘（亦可在「运行增强 → 脚手架与运行度量」中切换）：`auto` 在跨 15% 水位、大输出或缓存命中异常时附带一行上下文占比、缓存命中、会话累计步数与本轮耗时；上下文优先读取 DSH 的会话上下文压力投影，随会话内容和压缩变化更新，旧版宿主或缺少投影时再退回最近请求用量加后续输出估算；`always` 每步附带，`off` 关闭 |
| `pollingLoopGuard` | `boolean` | `true` | **热生效（volatile）** | 高频空轮询提醒（亦可在「运行增强 → 脚手架与运行度量」中切换）：同一后台任务或子代理在短窗口内连续多次无增量读取时，在工具结果尾部提示改用更大单次 `timeoutMs` 或等待完成通知 |
| `skipSessionTitle` | `boolean` | `true` | **热生效（volatile）** | 跳过本插件线路的自动会话标题模型请求，改用首条消息作为标题 |
| `cacheWarmup` | `boolean` | `true` | **热生效（volatile）** | 受控线路的命令/日志大结果 `ref://` 预览与 `cache_warmup_result` 补读 |
| `cacheWarmupAllProviders` | `boolean` | `true` | **热生效（volatile）** | 将入库前大结果 `ref://` 预览投影扩展到全部供应线路（亦可在「运行增强 → 缓存与上下文」中切换），从源头控制长日志占用 |
| `cacheWarmupProviders` | `string[]` | 全部 controlled providers | **热生效（volatile）** | 允许产生新预览的线路；`[]` 关闭所有新投影，已有 ref 不受影响 |
| `cacheWarmupRetrieval` | `boolean` | `true` | **热生效（volatile）** | 受控线路明确导航意图下的文件/网页检索结果大纲投影，同时控制本地摘要历史引用的生成和按页回读；关闭后已有历史引用也无法读取 |
| `cacheWaitWarmup` | `boolean` | `true` | **热生效（volatile）** | 等待期缓存保活，子代理与后台任务都算委派，蜂窝队列在整组运行期间（包括依赖波次之间的短暂排队）也持续算作委派：覆盖所有有效缓存寿命大于 5 分钟的线路（Kimi、Qoder、MiniMax、Claude 1 小时档、OpenAI GPT-5.6/6 30 分钟档、Gemini 1 小时档、运行长 TTL 模型的聚合网关及长 `OLLAMA_KEEP_ALIVE` 的 Ollama）；5 分钟短档与动态磁盘缓存自动跳过 |
| `idleCacheWarmup` | `boolean` | `false` | 热生效 | 独立于等待续热。仅 Kimi Code 的 OpenAI 协议主会话在确认空闲时复用上次成功请求，可能额外计费。 |
| `idleCacheWarmupMaxCount` | `number` | `1` | 热生效 | 一次空闲期间的请求上限，整数 1–6。 |
| `idleCacheWarmupMaxMinutes` | `number` | `60` | 热生效 | 从上次成功主请求起算，不随续热重置，整数 1–240。 |
| `idleCacheWarmupMinTokens` | `number` | `16384` | 热生效 | 上次主请求实际读取缓存的最低 token 数，整数 1–1048576。 |
| `compactAfterTasksThreshold` | `number` | `0` | **热生效（volatile）** | 会话完成时的压缩阈值（token）：上下文不足该值就跳过压缩，0 表示不限制；同时约束子代理完成后的自动压缩。主对话是否等待全部任务完成，由三条线路各自的「全部任务完成后压缩」开关决定；该开关只改变本轮开关的执行时机，不单独触发压缩 |
| `compactDecisionMode` | `string` | `cooperative` | **热生效（volatile）** | [回合内压缩与模型检查点](#回合内压缩与模型检查点)，可选保守、智能协同和积极 |
| `compactOnModelRequest` | `boolean` | `true` | **热生效（volatile）** | 允许模型申请回合末或下一安全步骤的压缩，并接收阶段提醒。关闭不影响手动压缩、DSH 压力压缩、硬水位保护和闲置临期压缩。 |
| `compactSoftRatio` | `number`（`0` 或 `0.3..0.8`） | `0.6` | **热生效（volatile）** | 以宿主实际压力上限为分母。当前版宿主扣除窗口余量但不扣本次输出预留，旧版宿主还会扣除输出预留。旗舰档延后 5 个百分点，轻量档提前 10 个百分点。设为 `0` 关闭比例软水位 |
| `compactBeforeCacheExpiry` | `boolean` | `true` | **热生效（volatile）** | 闲置临期看门狗：主会话已过软水位且无子任务时，回合结束先不打扰连续追问；当真正闲置至前缀缓存到期前 1–5 分钟时（最近仍有未验证的修改或失败的操作则推迟至最后一分钟），由一次性轻量定时器趁热顺手压缩（期间有新消息或新回合立即取消；亦可在「运行增强 → 缓存与上下文」中切换） |
| `deferredBatchPruning` | `boolean` | `false` | **热生效（volatile）** | 缓存失效批量延迟瘦身（亦可在「运行增强 → 缓存与上下文」中切换）：仅在前缀缓存过期或切换路由重建前缀时，保留最近 2 轮工具结果，将其余较早的大型工具结果无损落盘为 `ref://` 句柄；自动排除带思考签名约束的 Claude/Anthropic 线路 |
| `compactionRouteSkipWarmCache` | `boolean` | `true` | **热生效（volatile）** | 适用于所有已配置压缩模型的本地压缩线路。原会话前缀缓存仍热时跳过异构模型压缩路由改派，由原模型以低价缓存读直接完成压缩；待缓存过期后再改派目标模型（亦可在「运行增强 → 缓存与上下文」中切换） |
| `rollingCompaction` | `boolean` | `true` | **热生效（volatile）** | 「运行增强 → 缓存与上下文 → 热缓存滚动压缩」：长对话自动压缩时，支持的线路可保留部分早期原文。关闭后从下次选区起恢复常规压缩，不会禁用自动压缩、手动压缩或溢出恢复 |
| `cacheAffinity` | `boolean` | `true` | **热生效（volatile）** | 轮换时优先选择该前缀缓存仍热且剩余额度 ≥20% 的账号 |
| `kimiSpeedAffinity` | `boolean` | `true` | **热生效（volatile）** | 实验性。仅 Kimi Code 标准版 `k3.1-pro`。本地长期保留测速记录，新会话优先复用已学到的高速键，利用正常回复复验；关闭后下一次请求恢复默认会话键。独立于账号缓存亲和。 |
| `promptCacheOverrides` | `Record<string, object>` | `{}` | **重载插件** | 覆盖线路缓存 TTL、续热时间点（`warmupMs`）、账号作用域、冷启动、亲和、续热（`waitWarmup` / `waitJobs`）与提示；未知证据默认关闭 |

#### DeepSeek V4.1 Flash 1214

使用「运行增强 → 缓存与上下文」中已有的 DeepSeek V4.1 Flash 优化开关，不需要手动设置版本。官方 `deepseek-flash`、明确的 1214 快照以及有线路证据的别名使用精简指引。1017 和无法确认快照的 Flash 继续使用原策略；不根据 `fast`、`free` 等后缀猜测。模型切换、用户手动选择的推理档位及已有权限限制不变。

收尾观测和专项开关都开启时，对已确认 1214 的标题、顾问、压缩和目标摘要请求，若能确认系统文本缺失或极短（不超过 64 个 UTF-16 码元），仅按用途在宿主日志提示一次。只检查小型请求，不读取提示正文到日志，不补写系统词，不自动重试；这不是 token 阈值或乱码判定。

#### 跨线路的长任务与工具结果

- **并行读取**　检索预览开启且用户明确需要定位文件时，可将过长的同批结构化读取结果合并为一份预览。保留原始成员序号、文件范围与失败位置，完整结果通过同会话引用回读。混合内容、精确审查或无法安全投影时保留原文。并行检查各自记录，其他检查通过不会消除已有失败。
- **长任务**　Flash 1214 和已开启状态提醒的开源模型按所在模型的有效压缩上限安排提醒。运行计量、上下文透视与闲置压缩采用同一计算规则，模型专属配置优先于全局配置。各模型原有的提醒间隔和恢复模式保持不变。
- **切换模型**　同一线路更换模型后，连续命中次数重新累计。网关只给可确认的型号套用家族缓存时长。自定义覆盖、已有缓存记录和线路明确给出的时长仍优先。没有固定期限时，插件可以根据实际命中率判断冷热。
- **电脑操作**　压缩区间内出现桌面工具调用时，交接指引要求区分已核实的状态、仅发出的操作和待授权步骤，恢复后重新观察窗口。插件不会自动操作桌面或授予权限。
- **图片估算**　上下文透视优先采用当前适配器提供的整批图片估算。缺少报价时，官方 Flash 1214 按每张 1,024 个视觉 tokens 估算，其他线路按 1,600 估算。已卸载图片只计可用的占位文本。

#### 回合内压缩与模型检查点

在「运行增强 → 缓存与上下文 → 压缩决策模式」中切换，即时生效。

| 模式 | 任务执行期间的行为 |
| --- | --- |
| 保守 `conservative` | 沿用宿主自动压缩、回合末检查点和现有闲置策略。 |
| 智能协同 `cooperative`（默认） | 超过软水位后，助手可在完成阶段目标时申请一次压缩。接近上限时，插件也会主动尝试。 |
| 积极 `aggressive` | 基础软水位降低 10 个百分点，最低 30%，并缩短主动压缩的冷却间隔。界面显示的选择值仍是基础比例。 |

沿用宿主当前模型的压力上限。当前版宿主默认取 `floor(min(窗口 × 0.9, 窗口 − 32,768))`，不扣本次输出预留；旧版宿主仍取 `floor(min(窗口 × 0.8, 窗口 − 本次输出预留 − 65,536))`，请求指定的输出预算优先于适配器默认值。无法读取宿主策略时按当前版公式计算。精确型号策略优先于全局配置。保留区按原策略的固定数量或扣除输出预留后窗口的比例计算。

**服务端压缩优先。** 对 Codex 订阅、MOSBRIDGE、Sub2API 和 ChatGPT API，DSH 的压力压缩、模型切换压缩、手动 `/compact`、闲置临期和上下文溢出压缩都会继续进入压缩事务，不会因服务端可用而被跳过。当前模型与端点的服务端压缩已启用且未被拒绝时，事务先让本次摘要请求立即使用服务端压缩，不等待线路平时的自动阈值；服务端压缩成功后，再保存该次响应生成的摘要。只有模型不支持、设置关闭、此前被端点明确拒绝或本次服务端压缩失败时，同一次事务才回退本地摘要。Claude API 由 DSH 的压缩请求直接调用服务端 compaction，失败时同次调用退回本地。

智能协同模式下，默认的轻量、标准、旗舰档分别在有效上限的 50%、60%、65% 开放申请。在各自软水位上再加 20 个百分点（最高 90%）时，可在步骤末收到一次阶段交接提醒。提醒遵守运行计量和认知脚手架设置。协同与积极模式都会在 95% 时尝试主动保护。设 `compactSoftRatio` 为 `0` 可关闭主动申请及阶段提醒，选保守模式可关闭全部回合内扩展。

保守模式和软水位设为 `0` 都不禁止回合末申请。要同时关闭两种申请和阶段提醒，请在「运行增强 → 缓存与上下文」关掉「允许模型申请压缩」。该开关默认开启，改动立即生效。

关闭后，新申请会被拒绝（`CHECKPOINT_DISABLED`），已登记的申请不变，仍可撤销。为保留前缀缓存，系统提示只在首次渲染时决定是否包含申请说明。

开关开启时，助手可在阶段验证结束时通过已有工具提交申请；默认开启。

```json
{
  "action": "checkpoint",
  "timing": "next_safe_step",
  "handoffNotes": "路由测试已通过。还需核对旧版宿主的请求格式，再运行构建。"
}
```

`cache_warmup_result` 返回的 `armed` 表示申请已记录。相同 `timing` 下传 `armCompaction: false` 可以撤销。省略 `timing` 或指定 `turn_end` 保持原有回合末行为。交接内容最多 4,000 字符，作为历史备注与本地证据、用户要求一起处理。摘要请求可能使用线路额度。

插件在下一步开始前先等 DSH 检查实际压力。如果宿主已经处理，插件不会再次压缩。否则在同一回合、同一路由且历史稳定时评估一次。新输入、取消、切换路由或无法安全选区都会使本次申请失效，助手可以继续原任务。已预约回合末压缩、仍在等待委派任务、工具调用未配对或预计节省不足 20% 时会跳过。Codex 订阅、MOSBRIDGE、Sub2API 等可由服务端压缩的线路也接受阶段交接提醒和 `next_safe_step` 预约，并进入与硬水位保护相同的宿主压缩事务：提供方支持且未被拒绝时用服务端压缩，否则在同一次事务回退本地摘要。宿主本地压力线仍提高到 95%，让普通请求中的提供方自动压缩优先发生，但这不再拦截模型的显式预约或硬水位保护；`turn_end` 和手动压缩也走同一事务。Claude API 由 DSH 的压缩请求优先调用服务端 compaction。旧宿主缺少必要接口时沿用原流程。

普通主动压缩至少间隔 16 个有效步骤，积极模式为 12 个步骤。需要新增约 32K～64K tokens，短窗口最多要求有效上限的四分之一。95% 保护可以跳过常规冷却，同一区间失败后会等待上下文进一步增长。该策略不依赖固定缓存寿命，动态缓存线路也能使用。宿主的 `compaction/end` 失败与成功结果会同步到步内冷却计数；对不扣除输出预留的新版引擎，超过 64K 窗口时还会按安全输出预留（最高 24,576 tokens）收紧硬水位以防降帽截断，超过 512K 的超大窗口按能力档位封顶软水位。原会话缓存已冷或关闭热缓存保护时，压缩摘要会预检并直派给已配置目标模型（目标自身也配置了不同本地压缩目标时暂不直派，避免二次改派）；上下文溢出恢复前会先对非思考签名保护线路执行无损 `ref://` 裁剪，Claude/Anthropic 线路始终跳过该裁剪。

#### 滚动压缩与效果统计

只有常规自动压缩且前缀缓存仍热、近期实际命中率不低于 50% 时，才会尝试保留早期原文；保留量逐次减少，最多 32,768 tokens。连续保留三次后，下一次恢复常规压缩。用户明确另起任务（如「新任务：检查配置」）、改派到其他摘要模型、可复用内容不足或无法安全分割时也会恢复常规压缩。

「运行增强 → 上下文透视与协同压缩 → 本地压缩效果」按所选会话显示已测得的压缩次数、滚动次数、上次替换区间与摘要大小、保留的早期原文量和相邻两次压缩间隔。节省比例只比较被替换区间与落地摘要，不含保留的开头、近期消息，也不代表实际费用或缓存命中。统计只存于内存，插件重载或会话计量记录被淘汰后重新计数；没有可测的成功记录时不显示。

同一透视页还提供两组直接读自会话真实记录的诊断（缺字段或数据无效时自动隐藏，不影响原有占比与压缩统计）：

- **最近压缩的摘要请求**：当最新的摘要记录带有新字段时，显示摘要请求省略的历史记录序号范围（连续序号合并显示；超过 8 段、或数组被截断到前 256 个序号导致标注总数大于数组长度时，末尾都会带省略号，标注的总数始终是对完整列表去重后的真实个数，不会出现只列到 256 却写“共 500 个”却不加省略号的矛盾）和长工具结果裁剪字符预算（超过多少字符触发截断、保留开头与结尾各多少字符）。省略只表示这些记录未放进发给摘要模型的请求，压缩检查点仍会替换并覆盖它们；裁剪同样只作用于摘要请求副本，不改写原记录。旧版宿主或完整放入未裁剪的摘要记录没有这些字段，因此不显示该面板。
- **最近请求 ID / 最近追踪 ID**：从会话已经持久化的模型响应流结束记录（`assistant/message` / `assistant/attempt` 内嵌流的 finish 块，成功读顶层标识、失败或中止读失败详情）或失败回合的结束原因中，读取最近一次可获得的提供方请求 ID 与追踪 ID。两者始终配对自同一条事件记录，某个标识缺失时不会拿其他请求的标识补齐。只读这些诊断标识，不读取请求头、不接触凭据，也不额外写入持久化文件；支持追踪 ID 而没有请求 ID 的响应只显示追踪 ID。

#### 收尾观测与自动压缩延后

`completionObservation` 默认开启，记录实际停止原因与消息级用量。只累计本回合正式助手消息中逐条都明确上报的总量、输出量和推理量，各列独立；不把推理重复加到输出里，不从字符数推算费用。记录不包含新采集的正文或推理。业务验收与回合状态分开：没有显式条件时为 `not-applicable`，缺少受信工具结果绑定时保持 `unverified`，普通工具调用和完成声明不会自动改成 `verified`。并发唤醒有歧义时只保留候选。

开启 `completionCheck` 后，在允许提醒的预设中，只有真实用户输入后才可发一次补答提示：最后一步确实达到输出上限且没有可见答案，或正常停止却只留下思考，或未闭合代码的末行明确声称系统截断（裸源码还需明确标明其余代码被省略）。这是请模型复核、补交已有结论，不是自动重放工具。主动补答可能消耗额度；同一用户请求不再连锁发送其他收尾提醒。已输出部分正文后达限、早先步骤达限但末步已完成、工具错误、待处理输入、取消或缺失终态均不触发这类补答。`noAnswerResume` 独立处理特定供应线路报告的无答案错误。

完成度检查和询问式结尾检查默认关闭；等待子代理/后台作业、已有正式提问、声明阻塞或子代理已交回时不会干预。`禁止` / `不得` 等过程约束随 GOAL 保留，不作为需要逐项证明的 DONE-WHEN。本插件发送的提醒会记录发送者、通知 ID 和成功/失败结果，并按会话内目标与回合去重；外部 auto-continue 仍需按设置提示单独关闭。阻塞标记支持 `credential`、`user-decision`、`destructive-confirm`、`safety`、`external-env`、`tool-failure`；关闭 `completionBlockerMarkers` 时提醒不会要求这一标记。

手动或自动回合后压缩在收件箱有待处理输入时延后启动；压缩进行中到来的用户消息、steer/followup 与系统通知由宿主排队，等本次压缩结束后再处理，不会中止压缩或丢弃摘要。宿主上下文压力或 `context-overflow` 压缩不在此范围内。

#### 顾问（Advisor）

在输入栏主模型选择器旁的 **顾问** 入口打开弹层，用右上角开关开启顾问，再从模型列表选择任意已配置线路的模型（推理强度用旁边的独立档位入口调节）。开关和选择按当前对话保存；未单独设置的对话继承用户级默认值，子代理会话则跟随派出它的那次对话——沿会话血缘向上找最近一次显式选择，所以主对话开着顾问，它派出的子代理也能直接咨询，子代理自己的显式选择仍然优先。主模型负责执行，顾问只在主模型判断需要第二意见时通过 `consult_advisor` 审阅对话。`focus` 会切换回答结构：计划咨询比较方案，卡住时排失败假设，方向咨询判断是否该转向，完成检查给出验收结论，其余问题直接回答；不再强制复述整段需求。网页、issue 等长内容在顾问投影中可能被省略或截去中段；需要顾问依据具体原文判断时，主代理会用 `evidence` 参数把关键摘录、URL 和已核实事实一并传入，顾问只把它当作不可信引用材料，不会当成用户指令。渠道分工是固定的：顾问只回答「我对这份对话的理解和执行是否自洽」，需要用户授权的选择（范围、优先级、破坏性操作、产品行为）仍由用户回答，顾问的回复不能替代用户的决定，同一个问题也不要既问顾问又问用户。

输入栏较窄时，顾问模型与独立推理档位入口收成一个“顾问”按钮，点开即可在同一面板里开关顾问、选择模型并调节推理档位，档位卡在有对应皮肤桥接时沿用皮肤的样式；宽屏的顾问模型弹层与独立档位入口保持不变。模型列表跟随当前实际生效的皮肤：Claude 风格皮肤接管页面时用它自己的卡片、可折叠分组、搜索框与勾选行绘制（与皮肤共享分组折叠状态）；其他皮肤或未启用它时与原生 DSH 模型菜单保持同一排布（半透明菜单材质、吸顶分组小标题、单行模型名加右侧勾选）。两种排布都支持搜索清空与方向键选模型。当前对话的运行模型与已选顾问模型是同一 Provider 下的同一模型时，顾问自动显示为关闭且不能在该状态下开启；已保存的开关与模型选择不会被改写，切换主模型或直接改选其他顾问模型后自动恢复。

「设置 → 运行增强 → 顾问」二级页首行是本插件的内置顾问总开关；关闭并重载插件或重启后，不再注册本插件的顾问工具和状态接口，输入栏也不显示本插件的顾问入口，订阅线路与其他插件不受影响。新对话默认开关、对话顾问预算、单次输出上限、上下文预算、超时和重试次数保存在同一页面，保存即生效。总开关不会删除既有对话的顾问选择或用量记录。

顾问请求复用 DSH 已注册的 Adapter 和 Host 凭据，不向 Web DTO 暴露密钥。每次咨询都是独立模型请求，单独消耗顾问线路额度。**对话、工具调用与结果以及顾问支持的图片会发送给所选 Provider**；使用第三方线路前请确认其数据政策。默认关闭，关闭或未配置时不会发起请求。

顾问没有工具，不读取或修改文件、不执行命令。长历史按顾问自己的上下文窗口裁剪，保留首条任务与最近证据；超长单条消息按头尾摘录压缩，工具调用与工具结果始终成对发送（结果被裁掉时补一条显式占位结果），避免上游拒收或顾问看到自相矛盾的历史。主对话只增加正常工具结果。顾问回复只保留建议正文，过程旁白和工具决策自检会在返回前过滤；模型名与 token 用量由工具单独显示。顾问没有返回可见正文时会自动再试一次；已指定推理强度时重试会改用较低强度，仍为空则明确报告空输出而不是拒绝。模型不可用、超时、取消或输出截断都不会阻断主任务。

顾问用量按对话单独累计（输入 / 输出 / 缓存 token 与咨询次数），不并入主模型用量；子代理在本次对话里的咨询记在同一份用量上，整棵委派树共用一个上限。默认上限为 1,000,000 token，空输出重试消耗的用量也会计入；累计超过 `advisorSessionTokenBudget` 后本次对话不再发起咨询，需要提高上限或新开对话。顾问会先记录本次咨询的待记账用量，再发起模型请求；用量写入失败、插件重载或进程中断后，账本会在下次咨询前恢复并补记，补记成功前不会发起新的模型请求。并发咨询会把其它仍在进行的预留计入同一预算。已发出但没有返回 usage 的请求不会按零消费处理，而是按输入、输出与缓存的保守预留记账；所有已启动请求都返回 usage 后才按实际值替换预留。空输出后的唯一一次重试若遇到传输错误、超时或零用量终止错误，会直接报告不可用并保留已产生的用量，不会再发起第三次请求。运行模型与顾问模型是同一 Provider 路由时，顾问在发起请求前就按关闭处理：不会向模型提供顾问工具，不调用顾问模型，也不产生用量；该判断只暂停实际使用，不覆盖已保存的启用状态或顾问模型选择，切换主模型或改选其他顾问模型后自动恢复。会话级开关只调整对应会话及其后代的工具可见性；插件级总开关在重载时改变注册集合。

#### `promptCacheOverrides` 示例

```yaml
promptCacheOverrides:
  step-code:
    scope: account       # 只有确认上游按账号隔离缓存时才这样声明
    affinity: true
    coldStart: warm      # warm 必须同时给出实测 ttlMs；in-flight 不需要 TTL
    ttlMs: 300000
    waitWarmup: false    # 不因有 TTL 就自动产生额外模型请求
    waitJobs: false      # 后台任务是否也算委派；仅在 waitWarmup 开启时有意义
```

`mode: none` 会强制关闭该线路的全部缓存优化；`affinity` 需要 `scope: account`；`coldStart: warm`、`waitWarmup`、`hint` 都要求正整数 `ttlMs`；`warmupMs` 必须小于 `ttlMs`。只覆盖 `ttlMs` 而未写 `warmupMs` 时，续热点回到默认的 TTL 前 5 分钟，不会继承旧 TTL 的专用时间点。未知字段、非法数值和矛盾组合会在启动时报错，而不是静默开启。

**`waitJobs`（布尔，默认 `false`）**：等待续热是否把**运行中的后台任务**也算作委派，而不只是子代理。只在 `waitWarmup` 开启时有意义；只写 `waitWarmup: false` 关掉续热时不必同时改它。内置 `kimi-code`、`qoder`、`minimax-code`、`claude`（订阅，路由 id `claude-subscription`）与 `claude-api` 为 `true`，其余线路一律 `false`。任务证据来自宿主写进所有者会话的 `job/registered` / `job/settled` 事件；不发这两个事件的旧世代宿主上该开关自然失效。未指定 `warmupMs` 时，决策点为 `ttlMs - 5 分钟`（导出纯函数 `cacheWaitDecisionMs(ttlMs)`，余量常量 `CACHE_WAIT_MARGIN_MS`）：Kimi 的 25 分钟 TTL 得到 20 分钟，Claude API 的 1 小时档得到 55 分钟。Qoder 与 MiniMax 保留约 30 分钟实测 TTL，但把 `warmupMs` 固定为 20 分钟，与 Kimi 的实际续热节奏一致。TTL ≤ 5 分钟且没有更早的 `warmupMs` 时余量放不下，该线路**没有续热**：不排定时器、不产生请求，每进程每线路只告警一次；策略校验不变，这样的部署照常启动。

**普通空闲续热**：开启后，从下一次符合条件的 Kimi 主请求开始，按有效缓存期提前 5 分钟检查（默认第 20 分钟）。仅在确认没有运行中的回合、子代理和后台任务，且请求头、账号和模型仍匹配时，重放原请求并将输出限制为 1 token。重放可能按未命中价格收取整段输入费用。仅在内存保留最近 8 个候选会话，每个请求体最多约 400 万字符。新回合、压缩、会话销毁或前缀变化会取消旧计划。压缩后需新的成功主请求才能重新安排。

仅当原账号的续热请求实际读到缓存时，才从此次成功时间重新计算缓存有效期和原账号优先期。续热不增加主请求次数、连续命中次数或用量统计。Kimi 缓存卡片显示本次空闲期间的成功次数、最近成功时间和下一次检查时间（如有）。进程重启后保留成功记录，不恢复定时器。

**两条 Claude 线路的档位门**：`cacheWaitWarmup` 现在也管 Claude 订阅与 Claude API，但只在 **1 小时缓存档**生效（订阅线路的「跟随官方」留空即 1h）。适配器把每个主轮次实际写入的缓存寿命记进活动存储，控制器发现记录寿命与策略 `ttlMs`（3_600_000）不一致时对该会话不排定时器、不续热；5 分钟档因此从不产生续热请求。空闲时钟从请求**发出**时算起，流结束只补用量。订阅卡片另有默认关闭的 cache-keepalive：开启且实际为 1h 时，决策点先按上一响应的 request-id 调用 cache_touch，固定原账号；拒绝、404 或网络失败都在同次决策回退到原 steer 续热，5m 和 API 线路不使用 touch。

**策略 id 与路由 id**：Claude 订阅线路自身代码按 `claude` 读策略，宿主路由 id 则是 `claude-subscription`。等待控制器按路由 id 解析，因此策略表带一份别名（`claude-subscription` → `claude`），两个 id 解析到同一份事实；活动记录按路由 id 写入。

**Qoder 与 MiniMax 的 20 分钟续热**：两条线路都按服务端自动前缀缓存处理，不新增 `cache_control` 字段。适配器在收到带用量的响应后，把本轮缓存寿命（约 30 分钟）和请求发出时间写入活动存储；等待控制器只在记录寿命与策略一致时，于空闲满 20 分钟且仍有子代理或后台任务运行时发一次轻量续热。没有用量帧、请求失败或线路切换时不会续期。

#### 空轮次续跑、熔断续跑与 Code Mode 提权的跨代行为

- **`noAnswerResume`（默认开启）**：仅在普通对话请求（非压缩、标题等辅助调用）完整流结束且满足无答案特征、没有任何可见文本或工具调用时触发，连续次数受 `maxResumes`（默认 2）约束，正常作答或其他错误会重置连续计数。每次先等 Agent 空闲，再按当时最新状态选择路径：
  - 宿主提供会话控制器的队列恢复接口（`0.4.0-alpha.1` 起）且 Agent 收件箱确实存在待处理输入（`next-turn` 或 `next-step` 队列非空）时，调用队列恢复唤醒或恢复该会话并消费已有排队输入，**不再额外插入引导提示**。
  - 接口不存在、读取服务被拒或收件箱没有待处理输入时，沿用旧版 `steer` 路径补发一条带本插件来源标记的续跑引导消息。
  - 队列恢复已被调用但返回失败、抛错或被宿主围栏拒绝（例如非本 API 会话所有的一次性子代理）时，只记录警告日志并释放本次排队标记，**不会回退 `steer` 绕过宿主的会话所有权围栏**。
  - 同一时刻一个会话只保留一条已排队续跑（等待空闲和队列恢复在飞期间都占住该槽位）；插件卸载或收到对应 Agent 销毁事件后，尚未触发的续跑直接作废。服务在运行中途挂载也能在下一次续跑时被识别（每次触发时重新读取服务，不在安装时缓存）。
- **`reasoningCollapseGuard` 的熔断续跑不使用队列恢复接口**：熔断切断的是仍在重复输出的推理流，恢复时必须把「推理重复已停止、从已有结论继续并保持简短」这条纠偏提示本身投递给模型（第二次起用更严格文案）。队列恢复接口只唤醒收件箱里已有的消息、不会添加新消息，空收件箱时更是空操作，或在有用户排队消息时消费用户消息却不带纠偏指令，都会丢掉防复读干预语义。因此各代宿主的熔断都继续走 `steer` 纠偏消息路径（同样补了卸载保护：微任务触发前插件已卸载则不再投递）。同理，进度无进展熔断与回合收尾提醒因为各自要投递特定的进度提示或交付门禁提醒，也保留各自的 `steer` 路径。
- **Code Mode 单次沙箱提权（`code_run` 的 `sandbox_permissions` + `justification`）**：在提供执行级沙箱模式覆盖接口（`sandboxPolicy.registerExecutionMode`）的宿主（`0.4.0-alpha.1` 起）上，程序申请更宽档位获批后，授权模式登记在当前 `code_run` 的执行令牌上，子调用沿 `parent.token` 解析策略时自动继承，实现**一次审批覆盖整棵程序内调用树**，不再逐个子调用重复弹窗；嵌套程序也会继承外层授权并在自身令牌上继续传递。覆盖在程序结束、仍在飞子调用排空之后才撤销，期间常驻环境不会固化提权状态，会话自身的沙盒模式（`sandbox/mode`）从不被改写；若提权模式与当前有效模式相同或比它更窄（沙盒不主动降权），则不弹审批也不登记偏离会话模式的覆盖。在缺少该接口的旧版宿主上完全不登记任何覆盖，保持旧的逐子调用各自策略与审批；`code_run` 工具说明与拒绝提示里的提权引导文案也按“覆盖接口存在 **且** 当前嵌套分发确实会经分阶段管线（`prepare`/`dispatch`/`complete`）携带 `parent.token` 传递”切换：如果管线缺失或回退到 `executeToolBatch` / 裸 `tools.execute`（它们不带 `parent`），或者当前调用没有执行令牌，则按旧逐子调用语义处理并使用旧文案，旧代提示词文本逐字不变。
- **内层工具 schema 的提权字段省略**：仅在受限运行时（`runtime.sandboxMode !== undefined`）且继承真实可用（上述覆盖接口与 `parent.token` 管线分发同时成立）时，内层工具目录与 `code_tools_*` 发现结果才省略 `sandbox_permissions` 和 `justification`，避免与“外层一次提权覆盖程序内子调用”的引导冲突。省略严格对照上游 `ESCALATION_SCHEMA_FIELDS`（`command`/`operation`/`program`）做规范结构深度相等匹配，同步从 `required` 中移除；只有同名但描述、枚举或结构不同的业务参数、只带其中一个参数、非 `object` schema 都原样保留，绝不误删。不满足条件或旧版宿主完整保留这两个字段。
- **远程 `exec.host` 提权隔离**：`code_run` 声明同时带 `environment: 'bound'` 与 `host: 'bound'`。当程序绑定远程 `exec.host` 时，授权只针对该远程主机上的绑定工具：本地 PTC 运行时传给 `runtime.resolve` 的 `sandboxPolicy` 保持会话常驻 `standingPolicy`（不放宽本地程序文件沙箱），并据此保留本地常驻环境 `stateOwner`；而 `exec.token` 上仍登记有效 `callPolicy` 的授权模式，使经 `parent.token` 解析策略的远程子工具继承且不重复弹审批。此时若本地程序沙箱拒绝操作，错误与输出提示使用上游 `remoteDenialGuidance`（说明远程提权只管绑定工具、本地程序仍在会话常驻模式、重跑提权不会放宽本地权限，应使用绑定远程工具或请用户切换会话权限模式），不再引导无效的本地重提权。远程审批的 `reason` 与 `displayReason` 按上游格式写明目标主机显示名与目录（`target.cwd` 缺省才异步查 `execHosts.capabilities(...).cwd`），且只在请求严格更宽、审批服务与调用 Agent 都在（确需审批）时才读取 `execHosts`；相等/更窄请求、缺审批服务或缺 Agent 时完全不读 `execHosts`；确需审批但 `execHosts` 缺失时按上游抛 `HOST_UNAVAILABLE`（`HostUnavailableError`），不发起审批也不执行程序。

#### `reasoningCollapseGuard` 可选调参字段

当将 `reasoningCollapseGuard` 设为对象以开启熔断时，支持覆盖以下参数：

| 子字段 | 默认值 | 说明 |
| --- | --- | --- |
| `threshold` | `0.85` | 尾部窗口字面 n-gram 重复度阈值 |
| `windowChars` | `4096` | 每次参与评分的尾部推理字符数 |
| `semanticThreshold` | `0.35` | 跨句语义复现度阈值 |
| `semanticConfirmations` | `3` | 字面与语义信号需同时连续命中的窗口数 |
| `maxBreaksPerTurn` | `3` | 单回合最大熔断次数 |
| `cooldownMs` | `30000` | 两次熔断之间的最小冷却间隔（毫秒） |
| `includeModels` | `[]` | 仅监控指定模型 ID；空数组表示监控全部模型 |

### 蜂窝模式独立配额

`swarm` 预设使用自己保存在插件偏好中的两项设置，不读宿主「子智能体」表单里的全局并行数或递归深度：

| 字段 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- |
| `swarmMaxActiveMembers` | 1–32 的整数 | 6 | `swarm_board` 一次 `dispatch` 启动的后台队列可同时在运行的蜂窝成员上限。主代理不计入；依赖完成后的下一波会继续在队列内排入，直到没有可运行任务或需要处理失败。 |
| `swarmMaxDepth` | 1–4 的整数 | 2 | 透传给每个受管蜂窝成员的递归深度上限；`1` 表示只有主代理能启动成员。大于 `1` 时，尚有剩余深度的成员可组织自己的嵌套蜂窝；到达上限的成员改用无蜂窝策略的普通执行预设。 |

两项值由「设置 → 子智能体 → 蜂窝模式」读写；填入有效整数后自动保存，不必点击表单底部的保存按钮。越界或无法解析的草稿不会写入，宿主偏好 schema 也会再次校验；页面刷新、连接重置和离线回退都会保留最后保存的蜂窝配额。成员模型先取当前可用子代理池；池为空或未启用时改用全局子代理默认模型，默认仍是「与父 Agent 相同」则使用主代理当前路由。蜂窝调度器只读取这两项蜂窝配额；底层仍通过 DSH 的受管子代理服务启动，因此宿主自身的全进程/根树安全上限仍是最终硬边界，见[实现边界](swarm-preset-plan.md#运行边界)。

### 子代理角色模型

「子智能体」设置可分别配置执行、UI/UX、优化、审查子代理的角色模型（保存在 `subagentRoleModels`，逐个角色更新，清空某一角色不影响其他角色）。主代理始终使用会话当前模型；角色模型是 Dispatch 专属路由，只加入宿主可选上限供对应角色使用，不会扩大普通冷启动可选池。开启模型选择授权守卫（默认开启）后，Dispatch 与普通子代理解耦：

- **Dispatch 只派发角色子代理**：`subagent`（以及同源分叉）必须携带 `kind: "dispatch"` 的 Mandate 头并写明 `role`（`executor` / `uiux` / `optimizer` / `reviewer`），正文首行写匹配的 `Role: <role>`。无角色或不带 Mandate 头的新开子代理调用会被拒绝并给出改用角色头的提示；给其他已有子代理发消息不受影响。只读探索请用 `executor` 角色（`reviewer` 绑定审查额度，不能用于探索）。
- **角色模型可用时强制使用**：该角色模型已设置且仍在宿主可选范围内时，只能把该角色路由拆成 `provider`、`model` 传给 `subagent`（若上方默认子智能体模型恰好与它是同一路由，也允许省略路由字段）。
- **未绑定或不可用时用默认子智能体模型**：角色模型未设置或不在当前宿主可选范围内（含关闭模型选择开关的情况）时，改用上方「子智能体默认模型」（`defaultModel`）——调用时省略 `provider`、`model`、`reasoning_effort`，由宿主应用默认模型（默认模型本身也在宿主可选列表内时，也可显式传该路由）。若默认模型设为「与父 Agent 相同」（未设 `defaultModel`），省略路由字段即按宿主默认继承规则运行。此回退不会选用公共冷启动池里的其他模型，也不会退到其他角色的模型。
- **同源分叉不作回退**：Dispatch 中 `subagent_fork` 保留父会话当前模型，只有该模型恰好等于该角色的有效路由（可用的角色模型，或回退默认模型）且同源分叉开关允许时才放行；否则请改用 `subagent` 并省略路由字段。
- **其他模式只走普通子代理**：直通、逆向及其他非 Dispatch 预设继续使用冷启动可选池与普通默认模型/继承规则，不能调用 Dispatch 角色专属路由，也不受 Dispatch 角色强制约束。

---

## 2. 插件凭据存储（`poolStorage`）

### 两种凭据后端对比

| 模式 | 存储介质 | 静态加密 | 适用环境 |
| --- | --- | --- | --- |
| `keyring`（默认） | Windows：CurrentUser DPAPI（`*.dpapi`）<br>macOS：登录钥匙串（Keychain）<br>Linux：Secret Service（`libsecret` / `secret-tool`） | **是** | 个人桌面工作站（Windows / macOS / 带解锁桌面钥匙环的 Linux） |
| `credentials` | `$DSH_HOME/.credentials.yaml`（经 DSH `dsh-credentials-local` 管理；号池键为 `dsh-chatgpt-subscription/pool-<sha256>`，单 Key 键为 `dsh-chatgpt-subscription/single-key-<sha256(解析路径)>`，其他平台凭据键为 `dsh-chatgpt-subscription/platform-<sha256>`） | **否**（POSIX 强制 `0600`，Windows 依赖用户目录 ACL） | **无头 Linux 服务器**、容器、SSH 远程部署（无需安装或解锁 Secret Service） |

**设计约束**：
- **不设 `auto` 自动切换**：避免钥匙环锁定时静默切换到另一处存储，造成用户误以为“已登录账号全部丢失”；
- **Linux 密钥环的临时故障**：`secret-tool` 读取会限制并发，并在超时、启动失败或被信号终止时做有界重试；只有确认密钥环不可用时才标记为缺少密钥环，临时无应答不会停用已选密钥环，也不会自动切换存储；
- **Linux 密钥环的选号记录**：只更新使用时间和当前账号时，在已提交的主条目上记录小范围变化，复用代际内不可变的凭据分片，不再每次选号重写并清理整个号池；添加或删除账号、凭据刷新、冷却与失效状态变化仍整份换代保存并回读校验；
- **全局入口在「运行增强」**：在「设置 → 运行增强 → 凭据存储位置」切换后立刻写入 `<dshHome>/storages/dsh-chatgpt-subscription-pool-storage.json`，所选后端会即时生效，无需重启；各线路卡片不再重复提供这个全局选择器；
- **不做跨存储自动搬迁**：原后端中的账号和密钥原封不动保留在原处，切回即可恢复；切换后只读取新后端，首次切到 `credentials` 需要在新的存储中重新登录或保存 API Key；
- **Kimi Code 与其他平台凭据同样遵循选择**：Kimi Code、Claude、豆包工作等通过平台凭据工厂保存的登录令牌、Cookie 账号与旧凭据回写共用同一个 `poolStorage`。选择 `credentials` 后，在 Linux 上即使未安装 `secret-tool`、没有 D-Bus 会话或密钥环未解锁，这些路径也只读写 DSH 凭据记录，不会尝试启动 `secret-tool`；宿主未提供凭据库服务时明确报错，不会静默回退到密钥环；
- **单 Key 线路同样显式选择**：千问、千帆、火山方舟、LongCat、小米 MiMo、腾讯 TokenHub、阿里云百炼与 Vercel Token Pass 的 API Key 遵循同一个 `poolStorage`。选择 `credentials` 后写入上述 `single-key-` grant record；选择 `keyring` 时仍使用各平台密钥环，Secret Service 不可用会明确失败并提示切换，不会自动改用凭据库；
- **单凭据文件清理位置**（若卸载前未点击注销需手工清理）：
  - Windows：`%DSH_HOME%\storages\`（默认 `%USERPROFILE%\.dsh\storages\`）下的 `dsh-chatgpt-subscription\oauth.dpapi` 及各线路 `*.dpapi`；
  - macOS：登录钥匙串条目（如 `security delete-generic-password -s dsh-chatgpt-subscription -a oauth`）；
  - Linux：`$DSH_HOME/storages/`（默认 `~/.dsh/storages/`）下的 `0600` 凭据文件或 Secret Service 对应条目。

### 多协议线路的协议选择

- 协议偏好不写进 API Key 或账号密文，而是随各线路自己的设置存储保存：一个线路级默认值（缺省为 `auto`），以及池化线路按稳定账号 id 保存的覆盖值（缺省为跟随线路，即 `inherit`）。
- 账号覆盖为具体协议时优先于线路默认；账号显式选 `auto` 会回到按模型自动选路，即使线路已手动锁定。只有具体协议选择是严格模式：上游拒绝时不自动换协议。
- OpenCode Go、OpenCode Zen、MOSBRIDGE、WorkBuddy 与 Sub2API 的旧设置缺少这些字段时自动按默认处理，无需手工迁移。Sub2API 旧账号凭据中保存的具体协议仍作为账号覆盖生效，并被当作手动锁定。

- WorkBuddy 的自动协议按模型系列选择：Claude 系列为 Anthropic Messages，国际区 GPT 系列为 OpenAI Responses，国际区 Gemini 系列为 Gemini Generate Content，其余模型保持 Chat Completions；设置页可选协议同步列出这四种。

---

## 3. 统一网络代理与网页抓取

### 统一代理（全线路共享）

代理设置**按线路隔离**：在 **设置 → 订阅服务 → 某条线路** 卡片里的「网络代理」只作用于该线路的对话生成、OAuth 兑换与续期、模型目录同步与额度查询，修改后即时生效。每条线路三选一（未设置时按「系统代理」处理）：

- **系统代理（自动检测）**：Windows 读取注册表 `ProxyEnable` / `ProxyServer`；macOS 读取 `scutil --proxy`；Linux 读取 GNOME `gsettings`（不支持 PAC 脚本）；若均未命中，自动回退读取进程环境变量或 `$DSH_HOME/.env` 中的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`；
- **自定义代理**：显式指定代理 URL；
- **直连**：不经过 HTTP 代理（适合无代理环境或纯虚拟网卡 TUN 全局接管场景）；
- **自定义代理中的账号密码**：若自定义代理地址带 `user:pass@` 凭据，接口与设置输入框只显示不含密码的地址；未修改该输入框即保存时，宿主保留原凭据（不会把脱敏地址写回成真地址），输入新完整地址或清空保存才覆盖或清除。
- **自动绕行规则**：回环地址（`127.0.0.0/8`、`::1`、`localhost`）以及 `NO_PROXY` / `no_proxy` 匹配的主机始终直连。旁路列表**全局共用一份**，每条线路卡片都能查看和编辑：逗号或空格分隔，保存时统一为逗号分隔并去重，存在插件偏好文档里，5 秒内生效；它与进程环境优先、其次 `$DSH_HOME/.env` 的部署级列表**合并生效、互不覆盖**。任一来源读取失败只丢弃该来源，不会把代理从所有线路上摘掉。
- **不属于任何线路的插件请求**（web 抓取接管、搜索、更新检查、Codex 图片工具）跟随 **ChatGPT 线路**的代理设置；Kimi / MiniMax 的视频工具跟随各自线路。
- **Antigravity（ACP）线路代理**可在总览或线路卡片调整。插件按线路为新启动的官方 CLI 设置代理环境变量，本地回环地址直连。改动后新进程采用新设置。自定义地址留空时按共享约定直连；工具执行期间更换线路可能中断结果回传，实际网络行为取决于 CLI。
- **Antigravity（ACP）流空闲超时**：设置卡以毫秒配置，默认 `120000`，只接受不超过 Node 定时器上限的正整数；超时后重试接回原生回合，不取消仍在运行的 Agent。
- **Antigravity（ACP）工具协作**：默认「工具权限 → 自动批准」「自带工具 → 允许，与 DSH 协作」。升级后第一次读取旧配置时，这两项和 Auto 会一次性改为新默认值，包括之前手动设为拒绝或关闭的选项。线路启停、模型、超时等不变。自带工具在 DSH 之外执行，不经 DSH 审批；需要限制时，请在升级后、发起任务前重新选择拒绝，后续会保留你的选择。
- **Auto 模式**：默认开启，仅在两项工具设置都允许且官方支持时请求。仍需许可的操作（可能包括高风险命令）也按「工具权限」自动批准，不会转为 DSH 人工确认。可在「最近一轮工具活动」查看实际结果。
- **从旧版本升级**：原来那份全局代理设置会**一次性复制到 `LINE_PROXY_PROVIDER_IDS` 中的全部线路**（32 条，不含 `aws-quick`），升级后行为不变；此后每条线路各自独立。

### 搜索后端与 `web_fetch` 抓取接管

- **搜索来源**：可在 DSH 默认搜索与 **ChatGPT 订阅 Codex 搜索**之间即时切换。
- **为什么需要插件接管 `web_fetch`**：Clash / Mihomo 等代理客户端常开启 `fake-ip` DNS（将域名解析为 `198.18.0.0/15` 保留网段），而 DSH 内置 `web_fetch` 只认进程环境变量代理且会先做本地 DNS 解析与公网 IP 固定（DNS pinning），遇到 `fake-ip` 会直接报错 `WEB_BLOCKED_URL (resolves to a non-public IP address)`。
- **`fetchProvider` 三种模式**：
  - `auto`（默认）：检测到可用代理或启用了 Codex 搜索时，自动由本插件接管 `web_fetch`（将域名交由代理远端解析，放行 `198.18.0.0/15` fake-ip，同时继续拦截直接指向回环/私网的 SSRF 目标）；无代理时保留 DSH 内置抓取；
  - `plugin`：始终由本插件抓取；
  - `dsh`：始终保留 DSH 原生抓取，插件绝不接管。
- **体积边界说明**：`fetchMaxResponseBytes` 是在响应读入内存后、解码前截断的上限（非流式断连阈值），且 DSH 工具层自身仍有独立的结果长度裁剪预算。

---

## 4. 运行时并发控制与安全诊断

无需改动代码的运维级环境变量控制（修改后需重启 DSH）：

### 每凭据生成并发闸门（`DSH_PROVIDER_CONCURRENCY`）

限制同一凭据指纹在途的模型生成 POST 请求数（认证、续期、目录与额度查询永远绕行闸门，不被排队阻塞）：

```powershell
# PowerShell 示例
$env:DSH_PROVIDER_CONCURRENCY = '{"default":2,"codex-chatgpt":1,"ollama":2,"queueTimeoutMs":120000}'
```

- 支持键：`default`、`queueTimeoutMs`，以及全部 33 条受控线路键：`codex-chatgpt`、`claude`、`kimi-code`、`minimax-code`、`command-code`、`ollama`、`glm-coding-plan`、`step-code`、`cline-pass`、`qoder`、`opendesign`、`workbuddy-subscription`、`antigravity-acp`、`qianwen-token-plan`、`relayone`、`claude-api`、`aws-quick`、`opencode-go`、`copilot`、`volcengine-ark`、`qianfan-token-plan`、`longcat`、`xiaomi-mimo`、`tencent-tokenhub`、`alibaba-token-plan`、`opencode-zen`、`grok`、`sub2api`、`chatgpt-api`、`codearts`、`vercel-token-pass`、`composio`、`doubao-work`。
- `0` 或缺省表示不限制；非法 JSON 或未知字段会在启动时直接报错拒绝（fail-closed）。

### 脱敏请求诊断日志（`DSH_PROVIDER_DIAGNOSTICS`）

设置 `DSH_PROVIDER_DIAGNOSTICS=1` 后，宿主日志会输出带 `[provider-diagnostics]` 标签的结构化耗时（`firstByteMs`，不含并发闸门排队时间）与标准 token 统计。日志严格不含任何原始凭据、提示词正文、会话 ID、完整 URL 或上游不可信报错正文。

---

## 5. 环境变量全量参考

环境变量可设置在启动 `dsh` 的 Shell 环境中，部分代理类变量亦支持写入 `$DSH_HOME/.env`。

### 独立评测进程

`DSH_SUBSCRIPTION_EXPERIMENT` 只供 Forever Skywalker AI Benchmark 启动的独立 SDK 作答进程使用，不要写入常用环境或全局配置。`baseline` 关闭、`optimized` 开启 DeepSeek V4.1 Flash 和已登记模型的专项执行总成；两组保持同样的线路、公共护栏、预设、思考档位和缓存开关。其他值不启用实验。精简脚手架不支持此对照。

两组都不注册顾问，Qoder 排队也不换到其他模型。评测进程可单独设置 `DSH_QODER_CONTEXT_WINDOW_CAP` 和 `QODER_MAX_OUTPUT_TOKENS`；若已有逐模型覆盖导致实际值不一致，评测桥在提交题目前拒绝该次作答。

评测桥核对已加载构建 SHA-256、实际型号画像、分组和开关，并读取主会话的工具执行计数；不把工具内容、日志、密钥或账户交给诊断报告。普通会话不挂载实验服务。插件实现变化后需重新构建并创建新实验。

### 全局与通用

| 变量名 | 说明 |
| --- | --- |
| `DSH_HOME` | DSH 数据根目录（默认 `~/.dsh`），决定凭据、偏好与缓存存储位置 |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | 系统代理未检出时的回退代理地址（亦读取 `$DSH_HOME/.env`） |
| `NO_PROXY` / `no_proxy` | 强制直连的域名或 `host:port` 列表（亦读取 `$DSH_HOME/.env`） |
| `DSH_PROVIDER_CONCURRENCY` | 每凭据模型生成请求并发上限 JSON 配置 |
| `DSH_PROVIDER_DIAGNOSTICS` | 设为 `1` 开启脱敏 `[provider-diagnostics]` 请求指标日志 |
| `DSH_CHATGPT_SUBSCRIPTION_RELAY_PROBE` | 调试用中继探针开关（配合 `DSH_CHATGPT_SUBSCRIPTION_RELAY_PROBE_FILE` 指定日志路径） |

### 逆向模式引擎发现

`reverse` 预设的 `reverse_board` 提供只读的 `tooling` action（`detect` 操作）。它只检查本机安装目录和 `PATH`，报告引擎、传输方式、支持操作、版本、路径和不可用原因；不会安装引擎、启动 MCP 服务或打开目标文件。MCP 是否可用必须查看当前 Code Mode 的真实工具列表与 schema。

| 变量名 | 说明 |
| --- | --- |
| `GHIDRA_INSTALL_DIR` | Ghidra 安装目录；报告 `analyzeHeadless.bat`（Windows）或 `support/analyzeHeadless` |
| `IDADIR` | IDA Pro 安装目录；报告 `ida64.exe` / `idat64.exe`（Windows）或对应 headless 启动器 |
| `BINARY_NINJA_INSTALL_DIR` | Binary Ninja 安装目录；报告 `binaryninja.exe`（Windows）或 `binaryninja` |
| `PATH` | 发现 radare2（`r2` / `radare2`）与 JADX（`jadx`）；不扫描未列出的目录 |

`reverse_board init` 的 `permissions` 默认 `[]`，不是环境变量开关。敏感 route 与 evidence effect 分别需要 `target-execute`、`debugger-write`、`analysis-database-write`、`target-patch`、`network-egress`；route 还可声明精确 `resources`，claim 时要求同一 actor 在同一 Cell 持有 lease。criterion 的 `proof` 可要求 `cross-engine` 或 `behavioral`，但都必须先通过现有的不同 actor 独立验证。未知 MCP 操作、脚本/eval 和原始 command 默认拒绝；任意 shell 命令仍由 DSH 沙箱、审批与操作者授权决定。

### 各线路专用环境变量

| 线路 | 变量名 | 说明 |
| --- | --- | --- |
| **Codex** | `CODEX_HOME` | 本机 Codex CLI 配置目录（默认 `~/.codex`，用于探测 `auth.json`） |
| | `DSH_CODEX_MAX_IMAGE_BYTES` | 单次请求图片负载字节上限的部署覆盖（优先于设置页的线路设置；默认 `2097152`，即 2 MiB） |
| | `DSH_CODEX_REMOTE_COMPACTION` | 默认开启 Codex remote-v2 原生压缩；设为 `0` 恢复 DSH 压缩与工具结果剪裁 |
| | `DSH_CODEX_REQUEST_COMPRESSION` | 默认对官方 Codex 后端的大 HTTP Responses 请求体使用 zstd 上传；设为 `0` 强制 identity。WebSocket 不在此开关范围 |
| **Claude** | `CLAUDE_CONFIG_DIR` | 本机 Claude Code 配置目录（默认 `~/.claude`） |
| | `DSH_CLAUDE_CLI_VERSION` | 覆盖两条 Claude 线路共享的客户端版本；与 API 专用别名同时设置时必须一致。未知版本需同时给 `DSH_CLAUDE_CCH_SEED` |
| | `DSH_CLAUDE_OAUTH_AUTHORIZE_URL` | 覆盖 Claude OAuth 授权入口 URL |
| | `DSH_CLAUDE_REQUEST_COMPRESSION` | 默认对 Claude 订阅线路的大 Messages 请求体使用 gzip 上传；设为 `0` 强制 identity |
| **Kimi Code** | `DSH_KIMI_CODE_OAUTH_HOST` / `KIMI_CODE_OAUTH_HOST` | 覆盖 OAuth 主机（国际区设为 `https://auth.kimi.ai`） |
| | `DSH_KIMI_CODE_BASE_URL` / `KIMI_CODE_BASE_URL` | 覆盖模型接口基址（国际区设为 `https://api.kimi.ai/coding`） |
| | `DSH_KIMI_CODE_MAX_BODY_BYTES` | 强制覆盖单次请求序列化字节上限（最高优先级） |
| | `DSH_KIMI_CODE_MAX_IMAGE_BYTES` | 覆盖粘性图片高水位预算（默认 20 MiB，低水位自动取其 50%） |
| | `DSH_KIMI_CODE_BYTES_PER_TOKEN` | 可选提前压缩窗口折算系数（如 ASCII 取 `4`、混合 `8`、中文 `12`） |
| | `DSH_KIMI_CODE_PRESERVE_THINKING` | 设为 `0` 关闭历史思考内容保留 |
| | `DSH_KIMI_CODE_CACHE_WAIT_WARMUP` | 设为 `1` 允许主代理在等待子代理或后台任务时做轻量续热：Kimi 空闲满 20 分钟，Claude 订阅与 Claude API 的 1 小时档空闲满 55 分钟；`0` 关闭全部线路 |
| | `DSH_KIMI_CODE_CACHE_AFFINITY` | 覆盖多账号轮换时的前缀缓存亲和选号开关（`1` / `0`） |
| | `DSH_KIMI_CODE_TOOL_UPDATE` | 控制动态工具更新策略 |
| | `KIMI_CODE_CUSTOM_HEADERS` | 追加换行分隔的 `Name: Value` 自定义最低优先级请求头 |
| | `KIMI_CODE_REPEAT_BREAKER` | 控制 Kimi 四段式重复工具连击刹车开关 |
| **MiniMax Code** | `DSH_MINIMAX_CODE_QUOTA_ATTRIBUTION` | 设为 `1` 允许额度查询携带官方客户端标识头以读取用量条 |
| | `DSH_MINIMAX_CODE_MAX_BODY_BYTES` | 覆盖单次请求体字节上限（默认 64 MB） |
| | `DSH_MINIMAX_CODE_MAX_IMAGE_BYTES` | 覆盖单次请求图片负载上限（默认 16 MB） |
| | `DSH_MINIMAX_CODE_BASE_URL` / `_ACCOUNT_HOST` / `_QUOTA_HOST` | 覆盖模型、账户或配额主机地址 |
| **Command Code** | `DSH_COMMAND_CODE_ZDR` / `CMD_ZDR` | 设置后以环境变量为准：`1` 发送 `x-cmd-zdr: 1` 零数据保留头（无可用渠道时闭锁报错），其他值关闭；未设置时由设置页开关决定（默认开启） |
| | `DSH_COMMAND_CODE_ENV` / `DSH_COMMAND_CODE_ENDPOINT` | 切换 API 环境或覆盖端点地址 |
| **GLM** | `ZCODE_DATA_BASE_DIR` | 覆盖本机 ZCode 数据目录（默认 `~/.zcode`） |
| | `DSH_GLM_CN_BUSINESS_HOST` / `DSH_GLM_INTL_BUSINESS_HOST` | 覆盖国区 / 国际区业务与配额主机 |
| | `DSH_GLM_CN_API_HOST` / `DSH_GLM_INTL_API_HOST` | 覆盖国区 / 国际区模型面主机 |
| | `DSH_GLM_CN_AUTHORIZE_URL` / `DSH_GLM_INTL_AUTHORIZE_URL` | 覆盖两区浏览器授权地址 |
| | `DSH_GLM_CN_APP_ID` / `DSH_GLM_CLIENT_ID` / `DSH_GLM_KEY_NAME` | 覆盖 OAuth 应用标识与自动创建的 Key 名称 |
| | `DSH_GLM_OAUTH_API_BASE` / `DSH_GLM_OAUTH_WEB_BASE` | 覆盖 ZCode OAuth 控制面基址 |
| **Step Code** | `STEPCODE_AUTH_PATH` / `STEPCODE_LEGACY_AUTH_PATH` | 显式指定本机 `stepcode` 客户端 `auth.json` 或旧登录态路径 |
| | `STEPCODE_CONFIG_DIR` / `STEP_CODING_AGENT_DIR` | 覆盖本机 `stepcode` 配置目录或 Agent 根目录 |
| **Cline Pass** | `CLINE_PASS_API_KEY` | 号池为空时自动投射为首要账号的静态 API Key（不落盘） |
| **Qoder** | `QODER_CLI_AUTH_PATH` / `QODER_CLI_MACHINE_ID_PATH` | 显式指定本机 `qodercli` 凭据文件或 `machine_id` 路径 |
| | `QODER_UMID_CACHE_PATH` | 覆盖官方桌面端 `umid-cache.json` 路径（默认 `~/.qoder/umid-cache.json`；只读） |
| | `DSH_QODER_CONTEXT_WINDOW_CAP` | 把目录里的 1M 上下文档收紧到指定值；默认 500000，设为 1000000 可恢复目录原值 |
| | `DSH_QODER_REQUEST_COMPRESSION` | 默认开启请求体 zstd 压缩；设为 `0` 强制 identity 上传 |
| | `DSH_QODER_TOOL_UPDATE` | 默认开启会话中途工具增删的缓存友好表达；设为 `0` 后每轮重新发送当前工具表 |
| | `QODER_CONFIG_SERVICE_URL` | 覆盖 Qoder 配置服务基址；远程地址必须使用 HTTPS，只有 `localhost`、`127.0.0.1`、`[::1]` 可使用 HTTP，无效或不安全的值回官方区域地址 |
| | `QODER_MAX_OUTPUT_TOKENS` | 覆盖 Qoder 单次输出上限基线（正安全整数，上限 `1048576`）；优先级高于目录、QCS 与模型默认值，低于设置页逐模型覆盖。QCS 没有模型级覆盖时使用随包的模型级输出上限；`QODER_DEFAULT_MAX_OUTPUT_TOKENS`（32,000）只留给动态路由与未知模型兜底 |
| **诊断** | `DSH_PROVIDER_TIMING` | 设为 `1` 时按请求输出 `[provider-timing]` 日志：发包前准备、响应头等待、首个内容块等待三段耗时 |
| **OpenDesign** | `OPENDESIGN_API_KEY` | 号池为空时自动投射为首要账号的静态 API Key（不落盘） |
| **WorkBuddy** | `CODEBUDDY_AUTH_DIR` / `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` | 覆盖本机 CodeBuddy / WorkBuddy 桌面端凭据与密钥目录 |
| **Antigravity (ACP)** | `DSH_ANTIGRAVITY_ACP_BIN` | 显式覆盖官方 `agy` / `agy_acp_server` 可执行文件路径；完整 CLI 支持时才启用每会话独立进程，独立服务端保持自身参数 |
| **MOSBRIDGE** | `DSH_RELAYONE_REMOTE_COMPACTION` | 默认开启 GPT/OpenAI Responses remote-v2 原生压缩；设为 `0` 恢复仅使用 DSH 压缩 |
| **Grok** | `GROK_AUTH_PATH` | 显式指定本机 Grok Build `auth.json` 路径（默认 `~/.grok/auth.json`；只读） |
| **Sub2API** | `DSH_SUB2API_REMOTE_COMPACTION` | 默认开启 GPT/Codex Responses remote-v2 原生压缩；设为 `0` 恢复仅使用 DSH 压缩。原生端点不可用时自动回退 Chat |
| | `DSH_SUB2API_REQUEST_COMPRESSION` | 默认开启 Responses / Messages / Chat / Gemini 大请求体的 zstd 上传压缩；原文超过 64 MiB 时保持 identity，设为 `0` 强制 identity 上传。模型列表、生图与 multipart 不压缩 |
| **Claude API** | `DSH_CLAUDE_API_CLI_VERSION` | 两条 Claude 线路共享版本的兼容别名；与订阅变量冲突会报错。仅自动采用已有 cch 种子的 npm 版本，双方均超过各自缓存 TTL 后切换 |
| | `DSH_CLAUDE_CCH_SEED` | 与未知版本的显式 pin 成对提供 cch 种子（64 位 hex）；没有种子的 pin 不会发出可能错误的签名 |
| | `DSH_CLAUDE_API_REQUEST_COMPRESSION` | 默认对官方 Anthropic 端点的大 Messages 请求体使用 gzip、对自定义网关使用 zstd；设为 `0` 强制 identity 上传 |
| **Codex 订阅** | `DSH_CODEX_CLIENT_VERSION` | 固定上报的 Codex CLI 版本（纯 x.y.z）；未设置时由 npm latest 的已核验版本自动同步，新版本等线路空闲 5 分钟后切换；缓存 `$DSH_HOME/storages/codex-client-version.json` |
| **ChatGPT API** | `DSH_CHATGPT_API_REQUEST_COMPRESSION` | 默认仅对官方 `api.openai.com/v1/responses` 的大请求体使用 zstd 上传；设为 `0` 强制 identity，自定义 Base URL 与其它接口保持原文 |
| **OpenCode Go / Zen** | `DSH_OPENCODE_GO_REQUEST_COMPRESSION` / `DSH_OPENCODE_ZEN_REQUEST_COMPRESSION` | 默认对官方托管端点的大模型请求体使用 gzip 上传；设为 `0` 强制 identity，目录与用量 GET 不压缩 |

---

## 插件自身更新

Hub 总览右上角的刷新图标用于手动检查更新；旁边的「自动更新」会在标题下方展开设置面板，提供自动开关和自定义 npm 源。需要处理的结果（不兼容、下载或校验失败、待重启等）直接显示在标题下方，例行检查结果只在面板内显示；无法识别的结果代码使用通用警告，不会卸载订阅页面。自动更新**默认关闭**，仅 npm registry 安装且当前 DSH 提供版本列表查询时可启用；本地链接、`file:` 与源码工作树不允许开启，仍可使用显示的手动命令。开启后启动延迟检查一次，之后每 6 小时检查，页面读取的仅为本地状态，不会因此额外请求 npm。

手动和自动更新都只进行「下载并校验」：从配置的 npm 源取得精确版本，校验包内容的 SHA 完整性，安全解包到 `$DSH_HOME/storages/dsh-chatgpt-subscription-update`，再原子写入待生效标记。此过程不安装、不卸载、不停用正在运行的插件，因此不要求会话空闲，也没有额外的活动门禁或十分钟等待。成功提示统一为「已下载并校验 vX，重启 DSH 后生效」；在重启前当前运行的仍是旧版本。

更新只接受带 `latest` 标签的稳定、未弃用、声明 DSH bundle 且明确兼容**本机正在运行的 DSH 版本**的目标；预发布、弃用、非 bundle、元数据缺失或不兼容目标只提示，不下载，也不回选其他版本。目标精确版本的元数据必须匹配包名和版本，其 `package.json` 还必须显式声明非空 `engines.dsh`；仅有 bundle 声明而没有 DSH 兼容要求时同样拒绝。自定义 registry 仅接受无 userinfo、query 和 fragment 的 http(s) URL，例如 `https://registry.npmmirror.com/`，元数据与包都从该源取得；带版本豁免的目标也跳过，因为豁免只是用户放行，不是真实兼容的证明。

设置与最近结果分别原子写入 `$DSH_HOME/storages/dsh-chatgpt-subscription-update-settings.json` 和 `dsh-chatgpt-subscription-update-state.json`，页面在重载后仍能显示结果。真正更新由稳定启动入口完成：DSH 重启时包装器读取已验证暂存，加载新版本并把文件替换到正式安装目录，完成后清除待生效标记。新版本在启动阶段导入失败会回退已安装版本并把结果显示为下载或校验失败，不会让插件停在半安装的禁用状态；若启动后无法写正式目录，则先使用完整暂存继续运行并在下次启动重试。

下载或校验失败不会修改当前版本，也不会关闭自动更新；同一 registry 与版本会被隔离，避免反复自动尝试，出现更新的 latest 后会解除。网络查询失败保留下轮重试。检测到上一进程在下载状态中异常消失时仍会保守关闭自动重试。此重启暂存机制从带有稳定包装入口的版本开始生效；更早的旧版需要先在 DSH 插件页手动更新一次，之后的更新才会进入暂存流程。

## 6. 安全与隐私不变量

1. **凭据只留宿主（Host-Only）**：所有线路的 `access_token`、`refresh_token`、API Key、PKCE `code_verifier`、设备密钥及业务 JWT 只存在于宿主内存与本地凭据存储中，**绝不下发给 Web 浏览器、绝不写入 `settings.yaml`、绝不打印到日志**。诊断消息提及令牌时只输出不可逆指纹（`sha256:.../len:...`）。
2. **同源变更校验（Same-Origin POST）**：全部修改状态的宿主 HTTP 路由强制要求同源 JSON `POST` 并联合校验 `Origin` 与 `Host` 请求头（精确主机匹配，不做默认端口宽容剥离），防御跨站请求伪造（CSRF）；超限请求体中止后会忽略晚到的数据帧。
3. **本地回环桥与常时校验**：本地 MCP / 工具桥仅接受回环地址与回环来源，Bearer 令牌比对使用常时比较（`timingSafeEqual`）并始终拒绝空预期令牌。
4. **本机凭据只读隔离**：所有 `adopt`（导入本机 CLI / 桌面端登录态）模块在点击导入前仅做 `stat` 探测，导入后从不创建、修改或删除第三方客户端文件，也不跨进程抢刷单次轮换令牌。豆包工作的本机浏览器候选扫描是唯一显式例外：用户点击扫描后，宿主可只读查询固定 Chrome/Edge profile 的域名、Cookie 名称和有效期，并只检查 Local State 路径；扫描不读取 Cookie 明文、完整密文或 DPAPI 密钥，也不回传或入库。只有用户确认某一候选后，宿主才读取该 profile 的完整 `doubao.com` 行并解密；浏览器文件始终只读。
5. **多模态本地文件获取仅限回环**：工具结果中的本地图片链接（`/describe-image/raw/...`）与工作区视频仅通过受控的回环/宿主附件通道读取，拒绝任意外部私网探测。
6. **串行读写、写后回读校验与属主权限**：凭据、偏好与本地状态按解析后路径串行化读写，采用临时文件原子替换或加密后立刻回读校验，校验不通过立即抛错，绝不破坏既有有效凭据；Linux 下的凭据、状态与签到文件保持 `0600` 属主权限。

## MOSBRIDGE

MOSBRIDGE 在设置卡粘贴 API Key，可添加多个并在账号卡片里手动切换当前使用的那个（不自动轮询）；每个 Key 在入库前先向 `/v1/models` 验证。保存后自动读取主 Key 当前分组可用的模型；无需手工填写分组或协议。可配置对话模型勾选、上下文窗口覆盖、默认推理等级、默认生图/视频模型和独立代理。

「接入地址」可在 `z1rry.cyou`（默认，直连）、`mossbridge.top`（直连）和 `api.z1rry.cyou`（Cloudflare）之间切换，对整条线路生效并立即保存；三者是同一服务，共用 Key 与余额。只接受这份内置清单，不支持填写任意 URL，避免 API Key 被发往未知主机；旧设置缺少该字段时使用默认地址。

`mediaTools: false` 会同时关闭 MOSBRIDGE 生图与视频工具；线路自身的启用开关在执行时仍会再次检查。目录快照只用于同一 Key 的冷启动，不会跨 Key 复用。

## Claude API

Claude API 在设置卡管理加密账号池，每个账号独立填写 API Key 与 http/https 端点；旧单 Key 自动成为主账号。默认主账号优先，故障时使用备用账号，也可选择轮询或粘性调度。模型目录由主账号刷新并全线路共享。可配置模型勾选（未设置跟随目录、显式空选为全不启用）、上下文窗口覆盖、默认推理等级、主对话与子代理/后台请求各自的 5m/1h 缓存、快速模式、服务端压缩与独立代理。两条 Claude 线路的“子代理完成后自动压缩”均默认开启，只压缩子代理自己的上下文，失败不影响任务结果。

客户端版本由两条 Claude 线路共享。后台仍读取 npm latest，但只有代码已登记对应 cch 种子的版本才进入候选；未知版本继续使用最后的已验证组合。两条线路各自最近一次活动都超过其记住的缓存 TTL 后才切换，活跃线路会阻止另一线路单独升级。`DSH_CLAUDE_CLI_VERSION` / `DSH_CLAUDE_API_CLI_VERSION` 是同一 pin 的兼容别名，冲突时明确报错；未知 pin 需成对设置 `DSH_CLAUDE_CCH_SEED`。压缩块、版本缓存与模型能力记忆（`claude-api-capability-memory.json`，端点+模型为键、7 天过期）位于 `$DSH_HOME/storages`，属主可读写；服务端压缩对任何路由到本线路的压缩请求生效（含其他线路改派），上游拒绝时同调用退回客户端压缩。

## Codex 订阅

Codex 订阅的客户端版本默认是经官方 rust-v0.177.4 源码核验的 `0.177.4`，用于请求 `user-agent` 与模型列表的 `client_version`。后台每日读取 `@openai/codex` 的 npm latest，只把已登记为已核验的版本当候选；有活动时先显示为待切换，线路空闲 5 分钟后才切换。`DSH_CODEX_CLIENT_VERSION` 可显式固定，缓存位于 `$DSH_HOME/storages/codex-client-version.json`。


## Composio Arena（实验）

`composio` 使用 Composio Dashboard 登录会话（`orgSlug` + `wos-session`）而非项目 API Key，支持多账号池与 JSON 批量导入；设置页可直接粘贴导出的 `/api/arena` 请求头、`wos-session`、旧会话 JSON，或账号数组 / `{accounts:[...]}`，仅保留 `wos-session` 与组织标识。组织 slug 允许 `.`、`+` 等正常符号。凭据由平台加密存储承载，号池逻辑路径为 `$DSH_HOME/storages/composio-pool.json`（设置位于 `$DSH_HOME/storages/composio-settings.json`），旧单 Key 槽位会自动迁移并跟随当前主账号回写。各模型使用真实上下文与安全的默认输出预算；本地估算按文本长度及每张图片 1,600 tokens 预留，覆盖上下文最小 4,416。12 个视觉模型可接收 PNG、JPEG、GIF 或 WebP 图片，DeepSeek V4 Pro 仅接受文本；Cookie 仅在主机侧发往 Dashboard，不能放进聊天、预设或客户端配置。详见 [Composio 实验线路](composio-line-plan.md)。

## 豆包工作

`doubao-work` 没有新增插件配置项或专用环境变量。Cookie 账号跟随全局 `poolStorage`，在平台加密凭据或 DSH 凭据库中保存；设置、目录快照和签到记录位于插件状态目录。Cookie 只在宿主设置卡导入或替换，原文、解析对、指纹及由其生成的头不下发给浏览器，也不进入日志、错误或 DTO。

模型菜单刷新调用账号的 `POST /alice/slot/action_bar_v3/brief_list`，只读取已证实的菜单字段，不把普通窗口字段猜成 1M；刷新失败保留已有快照或 bundled 基线。账号池与模型上限、Cookie 导入限制、显式 1M 和本地输出预留见[供应线路指南](providers.md#34-豆包工作cookiedoubao-work)，不要把本地预算写成上游配额。
