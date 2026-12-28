# 架构设计与开发维护指南

本文档面向参与 `@eddyskywalker/dsh-chatgpt-subscription` 二次开发、新增供应线路、跟进 DSH Harness 版本升级及发布维护的贡献者。

---

## 目录

1. [目录结构与包导出边界](#1-目录结构与包导出边界)
2. [同包多组件与 `volatile` 配置接线](#2-同包多组件与-volatile-配置接线)
3. [共享内核与复用层](#3-共享内核与复用层)
4. [Agent 编排、缓存守卫与流可靠性](#4-agent-编排缓存守卫与流可靠性)
5. [客户端扩展与三语国际化（i18n）](#5-客户端扩展与三语国际化i18n)
6. [跨代际 DSH Harness 兼容策略](#6-跨代际-dsh-harness-兼容策略)
7. [开发、验证与发版流程](#7-开发验证与发版流程)

---

## 1. 目录结构与包导出边界

```text
.
├── src/
│   ├── index.ts                     # 核心宿主入口（31 条线路接线、工具注册、全局守卫、Config）
│   ├── compat.ts                    # 跨层常量与插件版本标识（PLUGIN_VERSION）
│   ├── entries/                     # 独立构建的子入口（打包为 lib/<name>.js）
│   │   ├── progress-updates.ts      # ./progress-updates（进展汇报独立组件）
│   │   ├── plan-mode-pipeline.ts    # ./plan-mode-pipeline（enter/leave_plan_mode）
│   │   ├── plan-mode.ts             # ./plan-mode（尾部一次性投递的计划模式服务）
│   │   ├── tool-result-pruner.ts    # ./tool-result-pruner（缓存感知的工具结果修剪器）
│   │   ├── codemode.ts              # ./codemode（Code Mode 原生工具 + code_run 呈现）
│   │   ├── reverse-board.ts         # ./reverse-board（reverse 预设独占的图/前沿工具）
│   │   ├── swarm-board.ts           # ./swarm-board（swarm 预设独占的蜂窝协调工具）
│   │   └── aws-quick-mcp.ts         # 内部构建产物 lib/aws-quick-mcp.js（Quick stdio MCP 桥）
│   ├── host/                        # Node.js 宿主侧实现
│   │   ├── common/                  # 共享内核（号池、HTTP/SSE/JSON、目录快照、模型事实、缓存策略、i18n 等）
│   │   ├── infra/                   # 共享基础设施
│   │   │   ├── storage/             # 跨平台凭据与原子 JSON 存储（DPAPI / Keychain / Secret Service）
│   │   │   ├── network/             # 代理管理、SSRF 地址策略、web_fetch 接管、搜索切换、中继探针
│   │   │   └── hub/                 # 订阅中心摘要、更新下载校验与重启暂存、压缩提示词
│   │   ├── providers/               # 31 条供应线路与共享抽象层
│   │   │   ├── _claude-shared/      # 两条 Claude 线路共享的第一方签名与版本控制
│   │   │   ├── _openai-chat/        # 单 Key OpenAI 兼容线路共享层（adapter/catalog/client/mapper/routes/token-store）
│   │   │   ├── _shared/             # 跨线路共享模块（24 个：区域/CLI/Key 池、OAuth 路由、mapper、签到、媒体辅助等）
│   │   │   └── <line>/              # 31 条独立供应线路（codex-chatgpt、claude、claude-api、chatgpt-api、kimi-code、grok、sub2api、codearts 等）
│   │   └── runtime/                 # 宿主运行时子系统与护栏
│   │       ├── advisor/             # 只读顾问（consult_advisor）与历史投影
│   │       ├── cache-warmup/        # 受控线路大结果 ref:// 投影与分页补读
│   │       ├── codemode/            # Code Mode 工具发现、常驻 REPL 传输、报错自解释与恒定/精简说明段
│   │       ├── compact-after-turn/  # 回合后/全任务后自动压缩协调与里程碑保留清单
│   │       ├── compaction-route/    # 上下文压缩独立模型路由
│   │       ├── deepseek-v41-flash/  # DeepSeek V4.1 Flash 专属稳定性与思考示范隔离模块
│   │       ├── dispatch-ledger/     # 调度模式 Mandate v2 账本、血缘守卫与按需工作流指南
│   │       ├── goal-summary/        # 目标摘要与完成条件契约
│   │       ├── guards/              # 前缀缓存守卫、执行守卫、空轮询守卫、子代理授权守卫及 cache-guard-shared.ts
│   │       ├── meter/               # 尾部客观资源仪表盘（Runtime Meter）与只读上下文构成分析接口
│   │       ├── no-answer-resume/    # 空轮次自动续跑
│   │       ├── open-models/         # 开源模型分代身份（identity.ts）与可选优化画像
│   │       ├── presets/             # dispatch / reverse / direct / swarm 预设注册、同步与残留清理
│   │       ├── progress-updates/    # progress_update 宿主服务与存储
│   │       ├── reasoning-collapse-guard/ # 双信号推理塌缩熔断器
│   │       ├── reverse/             # reverse 预设的图/前沿事件存储、策略与模板
│   │       ├── swarm/               # 蜂窝状态机、独立调度器、受管 worker 适配与只读看板路由
│   │       ├── scaffolding-policy.ts # A/B 双层护栏分级策略（adaptive / full / minimal）
│   │       ├── session-title-guard/ # 自动会话标题跳过守卫
│   │       ├── turn-settlement/     # 收尾观测、验收证据与完成度检查
│   │       ├── widget-board/        # dsh-widget-board 看板数据源与能力
│   │       └── event-host.ts        # 共享事件订阅与尾部系统提示段安装辅助
│   ├── client/                      # Web 浏览器侧实现（React + CSS-in-TS + Slots）
│   │   ├── index.tsx                # 浏览器端总入口（打包为 lib/client.js，38 个强类型 locale 命名空间）
│   │   ├── hub/                     # 订阅服务总览页、品牌图标与一键更新检查
│   │   ├── common/                  # 共享号池/单 Key/OAuth 设置卡、hooks、API 客户端、模型勾选表与基础语言包
│   │   ├── providers/<line>/        # 31 条线路的独立设置页、API 封装与输入框额度胶囊
│   │   ├── features/                # 跨线路界面特性（advisor、codemode、compact-after-turn、dispatch-ledger、mermaid、progress-updates、session-island、session-quota、subagent 等）
│   │   └── locales-ru/              # 俄语语言包（40 个文件，含 base-line.ts 与 index.ts）
│   └── shared/                      # Host 与 Client 共享的无副作用纯类型与 DTO 契约（含 single-key-contracts.ts）
├── config/                          # 拆分后的 TypeScript 配置（tsconfig.host.json / tsconfig.client.json）
├── assets/                          # 包内 SVG 图标（icon.svg、progress-updates.svg）
├── presets/                         # 随包分发的 Agent Preset（dispatch / reverse / direct / swarm）
├── widgets/line-flip/               # 随包分发的「线路额度」双面翻转看板组件
├── locale/progress-updates/         # 进展更新组件元数据多语言包（zh / en / ru）
├── scripts/                         # 维护脚本、CPU 微基准（benchmark.ts）与在线探针（probes/）
├── test/                            # 离线 Vitest 套件（providers / runtime / client / infra / pbt）
├── docs/                            # 核心参考文档、近期单线接入记录与历史归档（archive/）
└── .dsh/skills/                     # 仓库维护技能（add-subscription-line / dsh-harness-upgrade / release-plugin，不随 npm 发布）
```

> `lib/` 为构建输出目录（已被 git 忽略），每次改动应通过 `npm run build` 刷新，严禁手改。

### 包导出（`package.json#exports`）

| 子路径 | 构建产物 / 目标 | 用途 |
| --- | --- | --- |
| `.` | `lib/index.js` | 核心宿主插件入口 |
| `./client` | `lib/client.js` | Web 界面插件包（通过 `window.__ModuleLoader__` 注入） |
| `./package.json` | `package.json` | 包元数据导出 |
| `./presets/*` | `presets/*` | 随包 Agent Preset 静态资源（`dispatch` / `reverse` / `direct` / `swarm`） |
| `./progress-updates` | `lib/progress-updates.js` | `cordis.patch.yml` 第二加载行（可在插件管理页独立开关） |
| `./progress-updates/locale/*.json` | `locale/progress-updates/*.json` | 进展更新组件元数据多语言包 |
| `./progress-updates/icon` | `assets/progress-updates.svg` | 进展更新组件图标 |
| `./plan-mode-pipeline` | `lib/plan-mode-pipeline.js` | 调度模式 `planning` 组挂载的 `enter_plan_mode` / `leave_plan_mode` |
| `./plan-mode` | `lib/plan-mode.js` | 保护前缀缓存的计划模式指引尾部投递版 |
| `./tool-result-pruner` | `lib/tool-result-pruner.js` | 自动跳过前缀缓存计费线路的工具结果修剪器 |
| `./codemode` | `lib/codemode.js` | 调度模式挂载的「原生工具白名单 + `code_run` 程序传输」预设行 |
| `./reverse-board` | `lib/reverse-board.js` | `reverse` 预设独占挂载的 `reverse_board` 工具入口 |
| `./swarm-board` | `lib/swarm-board.js` | `swarm` 预设独占挂载的 `swarm_board` 工具入口 |

> `src/entries/aws-quick-mcp.ts` 会打包为 `lib/aws-quick-mcp.js`（供 AWS Quick stdio MCP 桥内部拉起），不作为公开 `exports` 子路径暴露。

---

## 2. 同包多组件与 `volatile` 配置接线

为什么 `progressUpdates`、`planModePipeline`、`dispatchExecutionGuard`、`cacheWarmup` 等设置字段全部声明在核心入口 `src/index.ts` 的 `Config` 上，而不是各自拆到子入口？

- DSH Profile 的 `cordis.patch.yml` 按条目 `id` **整行覆盖** `config`；若把既有用户已经写进核心行的字段迁移到子行，旧 patch 会将子行配置抹回默认值，造成「面板显示开启、实际未生效」的配置撕裂。
- 这些字段在 Schemastery schema 中标记了 `.volatile()`：宿主设置面板保存时直接更新内存中的活引用（`Volatile<T>`），核心入口通过 `attachProgressSettings` / `attachPlanModePipelineSettings` 将读取闭包移交给子入口，**无需重挂任何插件行，下一步模型调用即刻生效**。
- `mediaTools` 同样留在核心 Config，并标记为 `volatile` 以允许共享设置表单保存；`apply` 只在注册时读取一次，不订阅活引用：它控制 Codex 生图、Kimi 视频挂载、MiniMax 图像/音频/视频、MOSBRIDGE（`relayone`）图像/视频、Sub2API 生图/编辑与 Grok Imagine 图像/视频共 **17 个**媒体工具的注册。工具 schema 是 Kimi 前缀缓存的稳定输入，因此只在插件重载或重启时改变工具表，不使用执行期拒绝或动态 `{ when }` 冒充关闭。默认 `true` 保持旧部署的工具表不变；实际切换后，既有 Kimi 会话会有一次可诊断的 `tools` 前缀重建，随后保持稳定。

---

## 3. 共享内核与复用层

新增或修改供应线路时，应优先复用 `src/host/common/`、`src/host/infra/`、`src/host/providers/{_openai-chat,_shared,_claude-shared}/`、`src/shared/` 与 `src/client/common/` 的共享设施，避免复制粘贴；同时遵循「不强行合并协议敏感的 Anthropic mapper、异构签名/额度代码或会净增行数的紧凑对」原则，并保留测试依赖的适配器 spy 接缝（如 `settings()`、`catalog()`、`primaryAccount()`）：

### Antigravity ACP 的会话边界

主模型与独立子代理共享版本协商、模型配置及终态判定。主模型把同一个原生 prompt 分段交给 DSH 工具循环；独立子代理直接使用官方工具，不继承主模型的桥。连接池只复用已经协商、身份相符的进程，持久化仅记录带归属的会话指针；分叉会话可在满足环境与历史前缀证明时原子接管一条已完结指针，保证一条原生会话同时只归一个 DSH 会话。协议细节见 [供应线路说明](providers.md#15-antigravityacpantigravity-acp)。

当前保留插件的 stdio 适配层：宿主子代理使用的 `@agentclientprotocol/sdk` 1.4.0 稳定类型覆盖恢复、关闭和压缩通知，但未声明 `auth/status`、`session/options` 或标准 `systemPrompt`。不能假设各代宿主均提供这一依赖。迁移 SDK 的前提是这些能力、Google 扩展、工具续接和超时重接都能通过同一组离线协议测试。

### 宿主内核与存储（`src/host/common/` & `src/host/infra/storage/`）

- **统一多账号池（`account-pool.ts` + `pool-storage.ts`）**：提供 `sequential`（顺序耗尽）、`round-robin`（轮询）、`sticky`（粘性固定）三种轮转策略、429 冷却计时、401 失效标记、主账号指定与备注；支持 `keyring` 与 `credentials` 双存储后端。`pool-storage.ts` 暴露设置水合与凭据 record seam 的只读入口，供单 Key 和其他平台凭据存储按显式模式解析；全局入口位于「运行增强 → 凭据存储位置」，由 `/api/dsh-chatgpt-subscription/runtime/credential-storage` 读取和保存并即时失效缓存。选择不可用时明确失败，不替换后端。账号主键必须使用**不可变内部 ID / 记录槽标识**，严禁用会轮换的 `refresh_token` 或其哈希做主键。故障切换路径在令牌刷新后再次校验账号可用性，确保并发删号或鉴权失效时平滑轮转。仅修改 `activeAccountId` 或账号 `lastUsedAt` 时，支持 `saveBookkeeping` 的后端可复用不可变凭据分片提交小范围选号记录；其他变化继续整份保存并回读校验。
- **平台凭据统一选择（`credential-store-selected.ts` + `platform-token-store.ts`）**：DPAPI、Keychain、Secret Service 与 DSH 记录共用同一个操作期解析器；`credentials` 模式不调用原生密钥环，因此 Kimi Code、Claude、WorkBuddy、Ollama 等平台凭据与旧凭据镜像在无 Secret Service 的 Linux 上也能工作，密钥环模式保留原有平台加密路径。
- **跨平台凭据与原子存储（`src/host/infra/storage/platform-token-store.ts`）**：提供 `createPlatformCredentialStore`、`VerifiedCredentialStore`、`VerifiedJsonSettingsStore`、`serializePathOperation`（按解析后路径串行化读写）与 `writeAtomicPrivateFile`（临时文件原子替换 + 写后回读校验）。Windows DPAPI 清除直接走 `fs.unlink`，不再拉起 shell 子进程；Linux 凭据、本地状态与签到文件统一保持 `0600` 属主权限。
- **HTTP 路由、流式 SSE 与 JSON 辅助**：`route-http.ts`（含 `parseCommonSettingsPatch` 与超限请求体中止后的晚到事件忽略守卫）、`sse-reader.ts`（`readStreamLines` 增量流式读行，避免每 chunk `buffer.split('\n')`）、`json-utils.ts`、`cache-stats-tracker.ts`、`scoped-catalog-manager.ts`、`settings-compat.ts`（`createRegisteredPreferenceStore`）与 `same-origin.ts`（`isSameOriginMutation` 精确 `Origin`/`Host` 匹配、`bearerTokenMatches` 拒空令牌 + `timingSafeEqual`、`isLoopbackAuthority` / `isLoopbackOrigin`）。
- **路由归属声明（`provider-route.ts`）**：通过 `claimProviderRoute` 安全调用 `ctx.llm.registerAdapter`，遇到 `DUPLICATE_ADAPTER`（如与其他插件撞 Provider ID）时平滑降级为卡片冲突提示，并在占用解除后自动接管，绝不导致整个插件挂载崩溃。
- **目录快照持久化（`catalog-snapshot.ts`）**：将实时拉取的上游模型清单快照落盘到 `<DSH_HOME>/storages/`，重启后零网络等待即可渲染模型选择器。写入使用独占的随机临时文件且替换失败即回收自己的临时文件；对同一快照名下超过十分钟的遗留孤儿也会限频清扫，不触碰其他存储的临时文件。
- **模型事实证据表（`model-facts.ts` + `model-facts-data.ts`）**：按 `(provider, wireId)` 精确记录上下文、输出、模态、推理、缓存等字段；每个字段独立携带 `confirmed` / `conflicting` / `not-disclosed` / `not-applicable` 与来源。动态路由不绑定固定后端，未披露不等于不支持。
- **分代运行时身份（`src/host/runtime/open-models/identity.ts`）**：只用显式型号和 provider 作用域别名选择运行时画像，不以宽泛前缀继承新点版本能力；DeepSeek V4.1 Flash 仍由专属模块隔离处理。
  - `deepseek-v41-flash/match.ts` 在家族准入后再区分快照，优先使用显式日期、官方模型名、线路事实或 OpenCode Zen 当前目录的精确标识。会话内同一路由的提示段不随目录刷新而改变。
  - `compaction/pressure.ts` 读取当前代理的压缩配置，按线路和型号精确匹配。计量器保留同路由的压力参数，供上下文透视重算。两套状态锚共用 `openModelsStateAnchor` 和触发内核；Flash 1214 与通用画像按压缩压力上限计算水位，1017 和代际未定的 Flash 仍按原窗口。各自保留比例、专属正文与来源标识。
  - `compaction/step-compaction.ts` 在 `agent/pre-step` 中等待原生压力检查。仅在宿主未执行压缩且存在同一请求的模型预算时，才评估一次性检查点与高水位保护。`step-range.ts` 依据当前历史顺序选择保留区，检查工具调用 ID，再将整段事务交给宿主 `compactRegion`。交接内容按会话和异步请求隔离，原有 `compactNow` 继续负责闲置压缩。
  - `compact-after-turn/model-requests.ts` 通过 `FilePreferencesStore` 将对话选择单独保存到 `$DSH_HOME/storages/dsh-chatgpt-subscription-model-requests.json`。启动时异步加载，不阻塞注册；加载完成前按总设置判断，已渲染的系统提示不回写。模型菜单的两个开关共用一次状态查询。
  - `cache-warmup/usage.ts` 在同一会话与线路内只保留当前型号的连续用量记录。切换时重置命中序列，避免用另一型号的读缓存量判断续热和滚动压缩。
  - 批次观察按会话和根调用隔离，同批冲突优先保留失败，后续批次只有同一检查的确认成功才消除对应失败。压缩仅读取选区内的证据；明确切换任务时由真实用户消息事件重置运行态，而不是在摘要生成过程中清理近期证据。
- **双阶段流式空闲看门狗（`idle-watchdog.ts`）**：默认 120 秒阈值，并在**收到响应头时脉冲重置一次**，从而将「慢首包预填充」与「流中途卡死」解耦。Kimi 使用 360 秒首帧预算和 420 秒专用响应头传输兜底，首 chunk 后恢复 120 秒；其看门狗 TIMEOUT 不自动重试，避免重复发送长前缀。是否重试由线路策略决定，不再由看门狗隐式保证。
- **上下文溢出与输出预留（`context-overflow.ts` + `output-reservation.ts`）**：统一识别各网关的 token 超限报错并转为 `CONTEXT_WINDOW_EXCEEDED` 交由宿主压缩恢复；对「输入能放下但输入 + 输出预留超限」的 HTTP 400/422 自动下调单次输出上限重试一次。
- **实际载荷图片预算（`request-images.ts`）**：遵循 `normalize → resolveRequestImages → offloadOldestRequestImages` 顺序，按实际上线 base64 体积计量（大体积 data URL 采用零拷贝索引扫描）并按最旧优先替换为明确文字占位，每条线路保留各自经实测验证的字节上限；嵌套 `tool-result` 遍历受显式深度上限保护。
- **缓存策略与请求协调（`prompt-cache-policy.ts` + `prefix-request-coordinator.ts`）**：线路显式声明 TTL、账号作用域与可用机制；冷启动协调支持 in-flight-only，未知 TTL 不得宣称 warm。亲和、续热与提示都受策略门控；单例协调器惰性读取时钟（`options.now ?? (() => Date.now())`）以便测试使用假时钟。
- **共享运行时护栏（`tool-runaway.ts` + `src/host/runtime/cache-warmup/`）**：规范工具调用键、分级提醒与 `ref://` 结果预览不再绑死 Kimi；Kimi 强停、MiniMax 官方失控信号与各线路协议文案仍由自己的 profile 保留。对已成功恢复全文的 `[OBS]` + `util.inspect` 复合程序结果，只列成员名、类型、字符数与短头，正文通过 ref 精确补读；未恢复的 spill、单成员、明确编辑/审查/审计/核对/验证的结果保持原文。程序传输（`code_run`/`run_code`）的失败结果使用 `program-error` 预览保留异常正文与 `Hint:` 行（`Hint:` 为非可选段落且不套用头尾 160 字截断），非失败的程序文本不再仅凭 `error`/`toolError` 字样归入 shell `errors:` 计数预览（带显式退出码标记的输出除外）。原文落盘默认单条 8 MiB、单会话 64 MiB、全仓库 512 MiB；成功补读和重复引用刷新最近使用时间，闲置 30 天的会话整组过期，超总预算按最近使用时间跨会话淘汰具体文件。失败写入立即删除自己的临时文件，维护时另清扫超过十分钟的遗留写入临时文件。历史 `ref://` 预览保持不变，原文释放、过期或淘汰后按页补读会明确返回不存在。
- **媒体与诊断复用（`hosted-media.ts` + `session-cache-state.ts`）**：上传缓存/调用方感知单飞、粘性图片身份与活动记录使用共享内核；Kimi/MiniMax 的上传协议、TTL 和持久化格式不互相覆盖。

### Provider 与 Runtime 共享层

- **单 Key OpenAI 兼容线路层（`src/host/providers/_openai-chat/`）**：提供 `adapter`、`catalog`、`client`、`mapper`、`routes`、`token-store` 全套积木，配合 `src/shared/single-key-contracts.ts` 复用无副作用 DTO。共享 `token-store` 在每次操作前等待设置水合，并按 `poolStorage` 模式与 revision 解析后端；同一解析路径上的读写保持串行。`credentials` 使用 `dsh-chatgpt-subscription/single-key-<sha256(解析路径)>` record，`keyring` 保持各平台现有位置；模式切换不迁移、不复制、不回退。
- **跨线路共享层（`src/host/providers/_shared/`）**：收录 `openai-chat-compat-mapper`、`gateway-chat-mapper`、`opencode-{catalog,chat-mapper,mappers}`、`regional-{adapter,token-store,account-pool}`、`cli-{token-store,account-pool}`、`key-pool*` / `endpoint-key-pool` / `pooled-key-adapter` / `key-token-store`、`{oauth-pool,device-oauth,pooled-api,key-pool}-routes`、`scoped-remote-compaction`、`daily-checkin`、`{image,video}-tool-helpers`。
- **Claude 共享层（`src/host/providers/_claude-shared/`）**：供 `claude`（订阅）与 `claude-api` 共用第一方版本、cch 种子与请求头构造。
- **运行时共享辅助**：`src/host/runtime/event-host.ts` 统一事件订阅与尾部系统提示段安装；`src/host/runtime/guards/cache-guard-shared.ts` 共享前缀缓存守卫的方法包装与恢复机制。

---

## 4. Agent 编排、缓存守卫与流可靠性

本仓库不仅提供模型接入，还针对长程编码任务与前缀缓存计费模型（尤其是 Kimi Code、MiniMax Code、Claude）构建了完整的运行时护栏与四套随包 Agent Preset：

1. **四套随包预设（`presets/`）**
   - 四套预设的 Code Mode 均使用紧凑说明。调度、逆向和蜂窝另保留截断结果取回、并发失败、写入顺序和产物验收规则；完整通用说明仍供未启用紧凑模式的配置使用。工具白名单、角色权限和旧宿主回退独立于说明长度。
   - **调度模式（`dispatch` + `dispatch_ledger`）**：详见 [presets/dispatch/README.md](../presets/dispatch/README.md)。通过 `R0` 分诊（L0 直做 / L1 轻量 / L2 完整治理）、`R-G` 澄清访谈、`R9` 计划模式管线、`R1` 拓扑选择（`Lead-Core` / `Hybrid` / `Fan-out`）、`R2` 显式子代理模型路由与 `R6` 证据验收组织复杂工程任务；`dispatch_ledger` 除 `self`/`ledger` 外另支持按需只读 `guide`（`interview` / `review` / `wayfinding`）。
     - **呈现方式是 Code Mode**：预设自己注册的工具保持原生可调，预设清单以外的一切（MCP 服务端、profile 级插件工具、按 agent 注册的工具集）不进入模型上下文，只能在 `code_run` 程序里用 `code_tools_list` / `code_tools_search` / `code_tools_describe` 现查现调；模型直呼被遮蔽的名字会在派发前被拒绝并给出发现指引。遮蔽与拒绝发生在 per-scope `ToolExecutor`（`ctx.tools.setExecutor()`，0.2.2+）或可组合根工具注册表（0.2.3-alpha.3+）里，程序内子调用整批委托给内核原生 executor，因此策略、审批与 post-execute 管线一个不少。解析不到 `@deepseek-ai/dsh-tool-executor-native` 的代次自动退回 PTC 呈现。程序执行失败时通过 `codemode/error-hints.ts` 按需附带单行精准纠偏提示：除路径反斜杠、顶层 `return`、信封方法误用、无损 JSON 与超时外，还覆盖静态 `import`（`sourceType: module`）、正则写入 JS 字符串吞反斜杠导致的 grep 报错或 U+0008 退格符、Windows 空 `process.env` 下 `os.tmpdir()` 返回 `undefined\\temp` 伪路径与一般 ENOENT、`ReferenceError`、以及本地 `.ts` 动态导入非擦除语法（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`）；提示内的 Shell 调用与流字段按本次目录真实可用的 Shell（`win_bash` / `bash` / `pwsh`）给出，`web_fetch` 指向 `.body.content`。常驻环境因空闲超时（`retainedIdleTimeoutMs`，默认 30 分钟、0 禁用）或空闲时切换工作区根目录而释放时，传输层在 `awaitIdleRelease` 完成前触发状态丢失通知（发出 `ptc-runtime/state-lost` 事件并置位常驻状态提醒），使下一次 pre-step 与重置一样投递一次 `<system-reminder>` 环境重置提示；显式 `reset` 与 `dispose` 不重复触发该通知。详见 `src/host/runtime/codemode/` 与 `src/entries/codemode.ts`。客户端把同一次程序调用中的同类子调用聚合为「加载技能 ×2」等程序行，折叠时一并收起宿主追加的子调用；详见 `src/client/features/codemode/`。
      - **根工具名是 `code_run`，不是内核 PTC 的 `run_code`**：自定义 Code Mode 需要 native 白名单与程序内调用同时存在，因此普通轮次保留独立名字；第三方 PTC shell 插件应同时识别两者，版本要求与 `win_bash` 变通见[故障排查](troubleshooting.md#8-code-mode-与第三方-ptc-shell-插件)。为兼容官方 LiveShare，根注册表持有一个同执行器的 `run_code` 别名，只在 `share-viewer` 发起或插话的轮次显示；此时隐藏 `code_run` 并在系统段说明访客只能做共享权限内的读取、检索和有界编辑。普通轮次仍只暴露 `code_run`，既有工具卡片、缓存前缀与 Shell 行为不变；访客也不能借别名使用终端、子代理或预设编排工具。
      - **共享准备与工具声明分开**：LiveShare 在访客输入前按名称查找 `read`、`write`、`edit`，为当前会话安装限域替代。根注册表只为已有且可见的程序内文件工具提供部署模板，不将其加入模型工具列表；没有宿主父调用的直接执行仍会被拒绝。宿主认领消息时即按消息来源更新本轮状态，以便在生成工具清单和系统提示前选定入口；同一轮中途插话不会解除访客限制。
     - `dispatch_ledger` 在根工具注册面上静态注册，通过尾部工具返回按需提供 Mandate v2 协议与可复制头部骨架，配合 `ctx.tools.guard()` 防重、验血缘与防越权，**全程零工具声明面变动、零前缀缓存漂移**。
     - 与 Agent Teams 的关系：现行运行时只追加共享任务板 `team_task_*` 并复用 `list_agents` / `send_message` / `wait_agent`，与调度模式并行运行；旧代运行时（注册 `spawn_teammate` 并顶替协调工具）已在 harness 0.2.1-rc.2 整体移除，因此调度模式以该代为下限，persona 不再按代检测（原 `R0.5` 闸门已删除）。开关打开时分工固定：`dispatch_ledger` 仍是派发权威、R5 任务书仍是任务契约，任务板只公开跨代理依赖与写作用域（一条 brief 一条 task，由子代理 claim/complete，ready 不等于开工，不得用 `reassign` 绕开 R6）。
   - **逆向模式（`reverse` + `reverse_board`）**：面向逆向工程与 Jeopardy CTF 的图/前沿探索预设；启用 Code Mode 且原生白名单保留 `reverse_board`（隐藏 `dispatch_ledger` 与外部 MCP 工具）；`reverse_board` 仅由 `presets/reverse/agent.cordis.yml` 挂载（`./reverse-board`），核心入口 `src/index.ts` 不导入。详见 [presets/reverse/README.md](../presets/reverse/README.md) 与 [reverse-preset-plan.md](reverse-preset-plan.md)。
   - **直通模式（`direct`）**：面向前沿旗舰模型的极简轻装预设（约 200 词纯机制 Persona + `compactSection: true` 精简 Code Mode 白名单，仅保留 `code_run`、`cache_warmup_result` 与 `structured_output`），完整保留前缀缓存守卫、客观尾部仪表盘与空轮询治理，并在自适应模式下屏蔽周期状态锚与进展催促等 B 类认知干预。详见 [presets/direct/README.md](../presets/direct/README.md)。
   - **蜂窝模式（`swarm` + `swarm_board`）**：先像调度模式一样澄清目标与验收判据，再由主代理 `open` 计划并 `dispatch`；蜂窝任务按依赖组成波次，只由蜂窝自己的 `swarmMaxActiveMembers`/`swarmMaxDepth` 调度，并通过受管子代理服务优先从子代理池轮转模型，池为空时回退到子代理默认模型。成员只返回证据，各自的负责人必须逐条 `verify` 后才可 `accept`；只有还有剩余嵌套深度的成员会拿到蜂窝预设，到达深度上限的 worker 使用不含蜂窝策略的 `direct` 预设。`swarm_board` 仅由蜂窝预设挂载；客户端注册独立 `swarm-run` 聊天节点，将顶层与 PTC 子调用聚合为位于过程折叠之外的常驻摘要卡，通过回环只读路由刷新实时快照；卡片只展示进度与状态，成员返回正文与验收依据留给会话详情面板和工具记录。Claude 皮肤只覆盖样式令牌。详见 [presets/swarm/README.md](../presets/swarm/README.md) 与 [swarm-preset-plan.md](swarm-preset-plan.md)。

2. **子代理模型授权守卫（`src/host/runtime/guards/subagent-model-authorization.ts` + 客户端增强卡片）**
   - 修补 DSH 默认允许省略 `provider`/`model` 静默继承主模型绕过白名单的缺口：记录了白名单的会话调用 `subagent` 时必须成对显式传入合法 `{ provider, model }`（连 PTC `run_code` 内通过 SDK 发起的调用一并拦截）；`subagent_fork` 只由「同源分叉」开关决定：关闭时一律拒绝，开启时仅主代理可调用并继承主模型路由，子代理不能再分叉；`list_subagent_models` 输出末尾写明当前 Agent 能否使用 `subagent_fork`；`spawn_teammate` 等其余继承类工具校验调用者当前实际路由是否在白名单内。
   - 客户端在插件设置页提供支持「全局默认 + 按主代理模型分别绑定白名单与 `subagent_fork` 自继承开关」的增强子代理设置卡，并在运行时重写误导性英文工具描述、在 `list_subagent_models` 输出末尾直接附加拆解好的 `{ provider, model }` 列表。

3. **前缀缓存零漂移守卫群（`src/host/runtime/guards/`）**
   - `plan-mode-cache-guard.ts`：摘除 `exit_plan_mode` 的动态 `when` 准入（及 0.2.3+ `tools.include(AgentToolRegistry)` 动态暴露）并将计划模式提示词改为进入时作为尾部用户消息一次性投递，避免进出计划模式重刷整个系统前缀与工具表；这条消息被压缩掉后，若仍在计划模式则补投一次。
   - `ptc-sdk-cache-guard.ts`：冻结前缀敏感线路在 PTC 模式下的 `tools:sdk` 声明段。
   - Code Mode 的说明段对普通轮次是**恒定文本**（`src/host/runtime/codemode/rules.ts` 的 `buildCodemodeSectionText`：不含遮蔽计数、不含 namespace 清单；`Common mappings` 与 Shell 说明使用的工具名列表取自插件生命周期内冻结一次的根注册表工具快照，不随实时目录变化），所以挂载或卸载 MCP 服务端不会改写系统提示；请求面只剩「本预设工具 + `code_run`」，`toolsHash` 也不再随 MCP 变动。只有 LiveShare 访客轮次按消息来源切换为 `run_code` 与共享能力说明，下一位宿主轮次恢复原前缀。
   - `tool-result-pruner-guard.ts` & `src/entries/tool-result-pruner.ts`：覆盖插件及 DSH 原生官方前缀缓存线路，默认跳过热态历史工具结果中部修剪；对未跳过线路及冷前缀批量延迟瘦身场景提供基于 `ref://` 句柄的无损降级（替代不可逆头尾硬切）。
   - `src/host/runtime/compaction-route/`：在 `llm/stream` 瀑布层识别 `purpose: 'compaction'` 请求，按本地压缩来源线路独立读取目标，同一个摘要最多改派一次，服务端压缩线路不改派，具备热缓存跳过保护（避免打碎原会话热缓存去冷写）、视频安全回退、图片占位替换与完整摘要缓冲保护。
   - `src/host/runtime/guards/rolling-compaction.ts`：仅在普通自动压力压缩首次选区时，针对自动缓存、固定前缀、有明确 TTL 且最近一次请求命中率至少 50% 的热缓存线路启用。复用同轮 `resolveModelInfo` 和请求头，按有效模型策略计算 `T = floor(min(窗口 × thresholdRatio, 窗口 − 输出预留 − headroomTokens))`；输出预留优先用本次 `maxTokens`，其次模型默认上限，未声明则为 0。
     除宿主保留的近期消息外，早期原文依次最多保留 `T` 的 15%、10%、5%，第四次按宿主完整选区压缩后重新计数。还受 32,768 tokens、原选区一半及实测缓存读取量限制；扣除选区外开销和摘要输出上限后仍需留出 8,192 tokens。仅向同会话、同线路、同模型的摘要请求补回保留区，不拆分工具调用与结果。关闭开关、明确换任务、预算不足、显式策略、异构路由、切模型、手动或闲置压缩、溢出恢复和重试都不缩小宿主选区。
   - `src/host/infra/hub/compaction-prompt.ts`：在末尾标识待替换区域，保持历史前缀不变。摘要聚焦用户最新纠正、有效决定、验证结果和待办，不推演新任务。消息数分档为 800 / 2,000 / 4,000 / 6,000 tokens（分界 12、60、180 条）；有实际选区计量时，按半档预算加区间的 4% 调整，最多为区间的四分之一、6,000 tokens 和已有输出上限三者中的最小值。这是提示词软目标，不降低请求硬上限。
   - `src/host/runtime/meter/collector.ts`：只在宿主成功替换区间、能核对对应检查点时记录大小。原文使用替换区间计量，摘要使用包含交接证据与包装的落地消息计量；检查器只返回数字，未落地的尝试不计入。
   - `src/host/runtime/compaction/`：对本地文本摘要按实际选区提取最近的用户要求、工具结果和可确认的退出状态；嵌套调用只按同会话的根调用 ID 关联。待办和进度不作为完成证据。证据块按预算写进宿主检查点，续接时只合并必要状态。历史回读验证同会话压缩开始、摘要、检查点和成功结束记录，按需从会话日志重建可见文本，不重复存盘。
   - `src/host/common/model-capability-tier.ts` & `src/host/runtime/compaction-gate.ts` & `src/host/runtime/cache-warmup/deferred-batch-pruner.ts`：按精确型号分三档（`frontier` / `standard` / `lightweight`）驱动自适应脚手架与双水位软/硬压缩比例；配合缓存到期前窗口顺手压缩、冷窗口批量延迟无损瘦身（排除 Claude/Anthropic 思考签名线路）与 `cache_warmup_result(action: "checkpoint")` 模型协同检查点。
   - 与内置 Agent Teams 的交叉点：`tools:sdk` 冻结取**未过滤**定义（`when` 门控的工具也在内），故 `team_task_*` 在 Kimi/MiniMax 的 SDK 中常驻可见——可见不等于可调用，判断可调用性要看调用结果；开关切换本身会让 `team:policy` 段从空串变成文本、改写 system prompt 一次，属于计划模式那类重建，但这段文本由 harness 拥有。
   - `team-policy-cache-guard.ts`（默认开启，`teamPolicyCacheGuard`）：把上面那处重建也压平——装配时摘掉 `team:policy` 段并捕获它当时的正文，开关打开后在 `agent/pre-step` 以尾部用户消息投递一次，关闭时补一条撤销通知；投递的是官方当次原文，不落本包副本，harness 改措辞不会过期。
   - `timeline-cache-guard.ts`（默认开启，`timelineCacheGuard`）：实验性 Timeline 插件把 `language`/`uiLanguage` 拼进 `timeline:planning` 系统段、把 `taskPrompt` 挂在 `timeline_tasks` 的描述 getter 上，两者都是 volatile，而 Kimi/MiniMax 没有 `systemPromptUpdate: 'in-history'`，改一次就是整段重建。守卫按会话冻结首次装配到的正文，变更改为尾部用户消息投递一次，并在工具定义层冻结该工具描述（≥0.2.3-alpha.3 保持原 `ToolDefinition` 对象引用不变）；只对名单内线路生效，未安装 Timeline 时只记一条 warn。
   - Kimi 的辅助请求分两类处理：**标题请求**（无前缀，跳过账号亲和与冷启动闸门）与**带前缀的旁路请求**（Timeline 报告、压缩摘要）。后者沿用主会话的系统提示与历史，因此继续参与 `cacheAffinityHint`，但不写入 `prefixSnapshots`/`driftCauses`——否则它缺省的 `tools` 会被记成一次「工具集变更」，并让下一轮主请求再被误判一次。

---

## 5. 客户端扩展与三语国际化（i18n）

客户端入口 `src/client/index.tsx` 挂载以下界面能力：

- **订阅服务总览中心（`settings.section: subscription-hub`）**：聚合全部 **31 条**线路的状态开关、账号池管理、模型勾选、上下文窗口覆盖、思考档位、缓存诊断，以及一键 npm 版本检查与升级（自动识别并保护 `link:` 本地开发目录不被覆盖）。
- **共享客户端组件与 API 层（`src/client/common/`）**：提供 `createLineApi` / `createStrictEnvelopeApi`（`line-api.ts`）、`base-line-locales.ts`（俄语对应 `src/client/locales-ru/base-line.ts`）、`ApiKeyLineSection` / `useApiKeyLineSection` / `ApiKeyComposerQuota`、`OAuthPoolLineSection` / `useOAuthPoolSection`、`PooledApiLineSection` / `usePooledApiSection`、`useSubscriptionPoolSection`、`DeviceOAuthSectionParts`、`KeyPoolLineSection`、`SimplePoolSection`、`AccountPoolSection`、`ModelChecklist`、`ContextWindowEditor`、`LineProxySection` 与 `ComposerQuotaBadge`。
- **输入框额度胶囊（`conversation.input.right`）**：按当前会话选中的模型自动展示对应线路的剩余额度、余额或真实缓存指标；无公开数据时保持隐藏，不伪造百分比。
- **多媒体工具视图与命令**：`codex_image_generate` 生图预览卡，`minimax_generate_video` 视频卡片、右侧栏文档预览器及 `/video` 斜杠命令参数表单。
- **进展更新面板、顾问弹层与 Mermaid 图表观察器**（自动将代码块安全渲染为交互图表）。
- **全栈三语国际化（`zh` / `en` / `ru`）**：
  - 客户端共 **37 个**强类型 `LocaleNamespaceMap` 命名空间（`src/client/locales-ru/` 包含对应词典与 `base-line.ts` / `index.ts`）；
  - 客户端通过 `installHostLocaleMirror` 将当前激活语言同步至宿主 `POST /api/dsh-chatgpt-subscription/i18n/locale`，使宿主侧的 `providerInfo()` 显示名、号池报错、登录引导与限流文案同步支持中文、英文与俄文（`src/host/common/i18n/{en,ru}.ts` 由 TypeScript 编译期强制对齐 `zh.ts` 的全部键集合）。

---

## 6. 跨代际 DSH Harness 兼容策略

**单一代码库同时兼容 `@deepseek-ai/dsh*` 从 `0.2.1-alpha.5` 到 `0.4.0-rc.1` 的全部代际**（整体范围由 `package.json` 的 `engines.dsh` 声明为 `>=0.2.1-alpha.5 <0.4.1-0`，逐包细节见 `peerDependencies`；默认 npm 构建与测试基线已推进至 `0.4.0-rc.1`，对应 `@deepseek-ai/cordis` `4.3.0`、`@deepseek-ai/cordis-plugin-loader` `1.3.0` 与 `@deepseek-ai/schemastery` `3.21.0`，同时保留对 `0.2.1-alpha.5` 起旧代际的运行兼容）。`0.1.x` 代际已不再支持：相关 shim 仍留在代码里但走不到，新功能可以直接按 `0.2.1` 的行/探测面来写。核心兼容边界包括：

1. **消息与工具结果模型（0.1.7 分界）**：`<= 0.1.6` 将工具结果放在 user 消息的 `tool-result` 内容块中；`>= 0.1.7` 改为独立 `role: 'tool'` 消息（且 `toolCallId` 可能位于顶层、`source.callId` 或内部块上）。所有适配器统一经 `llm-compat` 归一化，严禁假设单一形态。
2. **偏好设置持久化（0.1.7 分界）**：`<= 0.1.6` 使用 `settings.register`（经 `createRegisteredPreferenceStore` 复用）；`>= 0.1.7` 改用插件自持 `<dshHome>/storages/*` 原子 JSON 存储并在首次启动时无感迁移旧配置。
3. **Agent Preset 分发（0.1.6 / 0.1.7 分界）**：`>= 0.1.7` 通过 `@deepseek-ai/dsh-agent-preset` 的 `agentPresets.register()` 运行时注册；`<= 0.1.6` 同步至 `<dshHome>/.agent-presets/` 并按运行环境自动探测重写 `@deepseek-ai/dsh-workflow-worker-thread` 与 `@deepseek-ai/dsh-workflow-ptc`。两种包名都不可解析时，运行时声明省略 Workflow 行，旧文件同步则禁用该行，避免官方移除组件后阻断新建会话。
4. **子代理配置拆分（0.2.1-rc.1 分界）**：`modelSelectionSettings` 拆分为 `modelSelection` + `modelDiscovery`，预设与守卫运行时动态探测工具参数定义以保持双向兼容；0.2.2 无 Session allowlist 时官方仍可能把显式选择限为父路由，提示词不得再称其为完全不受限。
5. **客户端远程文件与图片解析**：同时兼容 `uiConversation.imageUrl` / `conversation.resolveImage`，以及 `workspaceFiles.readBytes(id, path, {})` / `workspaceFiles.readAll`。
6. **PTC executor 拆分与 Code Mode 降级（0.2.2 / 0.2.3-alpha.3 分界）**：`resolveDispatchPreset` 按内核安装树能否解析到可选 peer `@deepseek-ai/dsh-tool-registry-native` / `@deepseek-ai/dsh-tool-executor-native` 优先挂载 `./codemode`；解析不到时检测对应 PTC 包，更早代次保留 `@deepseek-ai/dsh-agent-tool-presentation` 的 `{ mode: 'ptc' }` 兼容行。
7. **结构化错误码收窄与 `resolveImageAttachmentAccess` 三参签名（0.2.2-rc.3 分界）**：`src/host/common/llm-compat.ts` 保持原生 `LlmError` 运行时同引用不变，编译期将自定义错误码放宽为 `string`；`src/entries/codemode.ts` 调用 `resolveImageAttachmentAccess(attachments, mapHostPath, ref)` 三参签名并保留单参兼容回退。
8. **会话存储、状态表与执行宿主（0.2.3-alpha.4 / 0.3.0-alpha.1 分界）**：通过 `src/host/runtime/session-records.ts` 桥接 `dsh-session`、`dsh-session-store`/`dsh-session-data` 与新版 `sessionData` 状态注册读取；工具声明同时携带旧代 `environment` 与当前 `host`，`code_run` 为 `'bound'`，协调、规划、看板与纯云端查询工具为 `'independent'`。
9. **请求结束事件与压缩区间入口（0.4.0-alpha.1 预览分界）**：新版源码将 `agent/request-error` 瀑布事件替换为覆盖全部结束原因的 `agent/request-finish`（仅 `reason.kind` 为 `error`/`aborted` 时含 `reason.failure`，provider 位于 `config.provider`）。`src/host/providers/kimi-code/tool-argument-recovery.ts` 同时订阅两事件、共享每步一次恢复预算并使用本地 action 类型（不跨代导入 `RequestErrorAction`/`RequestFinishAction`），非恢复路径一律调用并返回 `next()`，成功 finish 绝不 retry。`GUARDED_AGENT_EVENTS`（`src/host/runtime/guards/cache-guard-shared.ts`）同时保留 `agent/request-error` 并追加 `agent/request-finish`，旁路守卫照常转交 `next()`。`compaction-basic` 新区间漏斗为 `compactRange`（`compactRegion` 委托给它）且解析后 `config` 带布尔 `retainTail`：压缩策略守卫结构探测后只包装一个区间入口（优先 `compactRange`，否则 `compactRegion`），仅在配置含布尔 `retainTail` 时为 Kimi 候选策略补 `retainTail: true`，显式用户策略仍优先且 `dispose` 完整还原。裁剪 fork（`src/entries/tool-result-pruner.ts`）同步 `pruneContent(blocks, limits?)` 单次预算（经 `resolveConfig` 校验），以承接新版 `compaction-basic` 摘要超长时的 `pruneContent(content, limits)` 调用，`pruneSession` 与无损修剪仍用实例默认配置。
10. **执行级沙箱覆盖、队列恢复与摘要/请求诊断（0.4.0-alpha.1 可选增强分界，全部为能力探测桥接）**：
    - **Code Mode 提权覆盖嵌套调用树、内层 schema 省略与远程 `exec.host` 隔离**：`registerExecutionMode` 与 `SandboxPolicyRequest.parent` 在 `dsh-v0.3.0-rc.5` 均不存在（rc5 的 `tool-bash` / `tool-fs` 只按 `{ session }` 解析策略）。继承成立要求两个条件同时满足：宿主 `sandboxPolicy.registerExecutionMode` 存在（`hasScopedSandboxService`），且嵌套分发确实会传 `parent.token`（`hasParentTokenPipeline` / `canPassParentToSubcallsAsync`：有 `rootRegistry`、`ctx.waterfall`、`tools.checkGuards`，且 `@deepseek-ai/dsh-tools/pipeline` 模块可加载且 `ToolExecutionPipeline` 具备 `prepare`/`dispatch`/`complete`——`executeToolBatch` 与裸 `tools.execute` 分支不传 `parent`，视为继承不可用）。`runAuthority` 会 `await canPassParentToSubcallsAsync()` 预加载并缓存 `rootPipelineModule` 后再决定 `supportsExecutionModeScope`，仅在同时收到 `exec.parent.token` 时额外以 `{ session, parent }` 解析 `effectiveSandboxPolicy`；`transport.ts` 的 `scopedModes` 也要求 `exec.token !== undefined`。满足 `scopedModes` 时以 `effectiveSandboxPolicy ?? standingPolicy` 为有效 `callPolicy`（显式 `sandbox_permissions` 以它为基线判宽严），有效模式不同于会话常驻 `standingMode` 时在 `exec.token` 登记一次覆盖并在 `lane.drain()` 后释放；嵌套程序经 `exec.parent.token` 继承并在自身 `exec.token` 传递下一层。内层 schema 省略 `omitSandboxParameters`（`src/host/runtime/codemode/transport.ts` 导出，本地常量镜像 `@deepseek-ai/dsh-sandbox` `ESCALATION_SCHEMA_FIELDS` 三个规范族 + `node:util` `isDeepStrictEqual` 深匹配，避免为规范表新增未声明包依赖，harness 升级时需核对同步）仅在 `runtime.sandboxMode !== undefined` 且覆盖接口与管线继承同时可用时，作用于 `resolveCatalog` 各分支、程序 `catalogScope` 快照（`attempt` 在 `runAuthority` 后重取 `runCatalog`）与 `code_tools_*` 的读取闭包，同名非规范业务参数保留原引用。`code_run` 声明并列 `environment: 'bound'` 与 `host: 'bound'`；当 `exec.host !== undefined`（远程）时，本地 `runtime.resolve` 的 `sandboxPolicy` 取会话常驻 `standingPolicy`、本地是否提权（`stateOwner` 抑制与 `lastRunEscalated`）按本地 `runtimePolicy` 计算，而 `exec.token` 仍登记 `callPolicy` 有效模式供远程子工具继承；`denialGuidanceFor(exec.host, ...)` 在远程拒绝时返回上游 `remoteDenialGuidance`（错误消息、`render` 两分支与 `projectContent` 统一用按运行缓存的 `outputDenialGuidance` / `runInheritance`）。远程审批提示只在更宽且审批服务与 Agent 均在时经 `resolveEscalationHostTarget` 读取 `execHosts`（`target.cwd ?? capabilities(...).cwd`），`reason` 为 `... on <name> in <dir>: ...`、`displayReason` 镜像上游 8 语 `escalationDisplayReason` 远程分支，`execHosts` 缺失抛上游结构 `HOST_UNAVAILABLE` / `HostUnavailableError`。接口缺失或回退无 `parent` 分发时不登记覆盖、不多查 `parent`，`escalationGuidance` 保持旧文案。
    - **空回复队列恢复**：`no-answer-resume` 在触发时经 `ctx.get('sessionController')`（`try/catch` 包裹）探测 `resumeQueue`，只在 `agent.inbox` 确有未消费输入（布尔 `hasPending` 或 `nextTurn`/`nextStep` 非空数组）时调用 `resumeQueue({ sessionId })`，该路径不构造任何引导消息；接口缺失或无待处理输入时沿用 `steer`。`resumeQueue` 抛错或返回 `accepted: false` 时不回退 `steer`（尊重 `sessionController` 的子代理所有权围栏）。`state.pending` 一直到本次恢复动作结束才释放，`fire` 前后都校验 `disposed` 与 `sessions` 中的状态身份，插件卸载或 `agent/disposed` 后不再投递。`reasoning-collapse-guard` 的 `breakOff` 因必须投递 `RESUME_HINT`/`RESUME_HINT_STRICT` 纠偏文本而刻意保留 `steer`。
    - **上下文诊断新增字段**：`ContextBreakdownDetailDto`（`src/shared/runtime-meter.ts`）新增可选 `summaryDiagnostics` 与 `requestTrace`。Host 在 `src/host/runtime/meter/context-breakdown.ts` 从真实会话事件读取：`compaction/summary` 位于 `compaction/end` **之前**，因此从事件尾部向前有界扫描取最新一条（而不是从最后一个 `compaction/end` 的 `startIndex` 向后找），仅在 `omittedSeqs` 非空或 `toolResultLimits` 三项均为合法整数（`thresholdChars >= 1`，`headChars`/`tailChars >= 0`）时输出；`omittedSeqs` 对完整数组去重升序，`omittedCount` 为完整数组的去重后总数（不按数组截断长度少报），存入 DTO 的 `omittedSeqs` 数组截到 `MAX_CONTEXT_OMITTED_STORED`（256）作为预览。`requestId`/`traceId` 取自 `assistant/message` / `assistant/attempt` 内嵌 `data.stream` 中原始 `chunk` 记录的 `finish` 块（成功顶层 `requestId`/`traceId`，失败/中止 `reason.failure` 内同名字段）与 `turn/end` 的 `reason.error`（`LlmFailure`），从尾部向前找到最近一条至少含其中一个标识的事件为止，二者绝不跨事件拼接；标识校验为 1–200 字符且无控制字符。整个过程只读现有会话事件与 finish/failure 字段，不新增持久化、不订阅额外瀑布、不读请求头或凭据；`/context-breakdown` 路由签名与 DTO 均向后兼容。客户端 `context-inspector.tsx` 对返回字段做与 `readCompactionStats` 同级的严格校验（非法字段隐藏对应行/区块），按连续区间格式化序号（`runs.length > 8` 或 `omittedCount > omittedSeqs.length` 即预览被截断时追加 `…`，即使单段 `1–256` 而总数 500 也显示省略号），三语键落在 `progress-updates` 词典。
11. **压缩触发公式与 `workspaceFiles` 显式位置参数（0.4.0-alpha.2 分界，全部为结构探测桥接）**：
    - **新压力触发公式与 `minSummaryTokens` 校验**：`0.4.0-alpha.2` `compaction-basic` 将默认压力阈值改为 `floor(min(W * 0.9, W - 32768))`（不再扣除输出预留），并在未配置独立摘要模型时强制要求 `fittedOutputCap(maxTokens, W, thresholdTokens) >= minSummaryTokens`。`src/host/runtime/compaction/pressure.ts` 通过 `typeof config['minSummaryTokens'] !== 'number'` 探测新旧引擎并向 `compaction-gate.ts` 显式透传 `deductsOutputReservation` 与布尔 `retainTail`；策略不可读时按当前版公式兜底，旧代仅在探测命中时保留输出预留规则（`retainTail: false` 时 `retain = 0`，`retainTail: true` 且按比例保留时仍按 `W - reserved` 计算）；`rolling-compaction.ts` 同步传入该标志。`compaction-policy-guard.ts` 在新引擎下将 MiniMax 默认 `headroomTokens` 抬高到 `max(32768, minSummaryRoomTokens(engineMinSummaryTokens))` 防止 200K 窗口报 `TargetPressureConfigError`，仅在全局 `minSummaryTokens` 超过 Kimi 余量可达输出上限时为 Kimi 候选策略钳位附加 `minSummaryTokens`。
    - **主入口压缩协同接线**：`src/index.ts` 将 `isResponsesRemoteCompactionModel` 接入 `compaction-policy-guard` 高阈值策略，服务端托管线路的步内预约和硬水位保护不再提前让路，而是进入同一宿主压缩事务并按提供方能力优先服务端压缩或回退本地；订阅 `session/event` 中的 `compaction/end` 同步每路由连续失败冷却；以惰性同步状态将 `claude-api` 的 `serverCompaction` 偏好接入新版 `retainTail: true` 签名块保护；接入 `resolveColdSummarizationTarget`（仅在缓存非热或关闭跳过热缓存保护、且目标自身未配置不同本地压缩目标时直派，防二次改派），并在 `llm/stream` 干净结束后经 `CompactionRouteHandle.noteDirectRoute` 同步设置卡状态；接入 `overflowLosslessPrune` 在溢出恢复前执行无损 `ref://` 裁剪并跳过思考签名保护线路；将 `defaultMinSafeOutputTokens`（防降帽截断）与 `defaultMaxSoftTokens`（超大窗口软上限）同步接入 `StepCompaction`、闲置临期计划、任务水位判定与 `context-breakdown.ts`。
    - **显式 `WorkspaceLocation` 与绝对路径**：`0.4.0-alpha.2` 的 `remote.workspaceFiles.readBytes` 与 `list` 要求传入 `{ path, hostId? }` 且 `path` 必须为绝对路径。`src/client/providers/minimax-code/workspace-files-compat.ts` 通过 `ctx.get('sessions')` 解析 `executionWorkingDirectory` / `workingDirectoryHost` / `workingDirectory` / `sessions.list`，按服务实例用 `WeakMap` 缓存 `'location'` / `'path'` 模式，仅在抛错或 `gateway/bad-request` 时回退重试一次（不对 `workspace-file/too-large` 等业务错误重试），兼容旧代字符串路径及 `≤0.1.6` 的 `readAll`。
    - **生命周期、删除清理与命令契约**：`src/host/common/fiber-lifecycle.ts` 在宿主提供 Cordis `ctx.fiber.signal` 与 `ctx.fiber.task()` 时接入自动更新协调器（`update-coordinator.ts` / `update-check.ts`），卸载中止即停止后续定时任务，旧宿主直接回退；`src/index.ts` 监听 `workspace/session-deleted` 按会话清理 `stateAnchorStore`、`goalSummary`、`cache-warmup` 用量计数及落盘 `ref://` 目录（经安全单段 ID 校验）；`package.json` 声明可选 peer `@deepseek-ai/dsh-client-commands`，`commands-contract.ts` 继续保持零值导入。
12. **LLM 类型映射合并与摘要推理档位透传（0.4.0-alpha.3 / 0.4.0-rc.1 分界）**：
    - **模块声明统一至 `@deepseek-ai/dsh-llm/types`**：`0.4.0-alpha.3` 起，`MessageSourceMap`、`ContentBlockMap` 与 `ModelModalityMap` 扩展声明统一归口到 `@deepseek-ai/dsh-llm/types`，避免将宿主端 `ctx.llm` / `ctx.attachments` 声明带入浏览器端编译上下文，也避免混合模块名导致 TypeScript 丢弃其中一组扩展声明。本包全部 16 处扩展声明已统一迁移至 `@deepseek-ai/dsh-llm/types` 并补齐 `import type {} from '@deepseek-ai/dsh-llm/types'`（向后兼容 `0.3.0-rc.5` 基线）。
    - **同路由沿用 `reasoningEffort` 与跨路由剥离**：`0.4.0-rc.1` `compaction-basic` 在摘要目标与最新请求同 `(provider, model)` 且档位受支持时携带 `reasoningEffort` 以匹配热前缀缓存键。`compaction-route` 在热缓存跳过或失败回退原模型时原样保留该字段；在 `withoutOutputCap` 跨 `(provider, model)` 改派时同时剥离 `reasoningEffort`，防止将源模型专属档位透传给异构目标模型。
    - **构建基线与跨端类型隔离**：`devDependencies` 已推进至 `0.4.0-rc.1`（`cordis 4.3.0`、`cordis-plugin-loader 1.3.0`、`schemastery 3.21.0`），并补齐 `@deepseek-ai/dsh-client-commands`；浏览器端 `ImageAttachmentRef` 纯类型引用已迁移至 `@deepseek-ai/dsh-attachment/types`。`claude` 与 `claude-api` 适配器复用共享的 `NullableSessionEffortMemory`，保留显式 `null` 哨兵并消除重复 LRU 记忆实现。
13. **宿主上下文压力投影（运行时计量与状态锚共享）**：`src/host/runtime/context-pressure.ts` 通过 `sessionProjections.getProjections(session, ['contextPressure'])` 读取 DSH 的持久化上下文压力视图，优先使用 `projectedTokens`、其次 `pressureTokens`，并采用该视图的 `contextWindow`。`projectedTokens` 以最近一次 provider 用量为锚点，叠加该请求之后会话 surface 的带符号增减，因此压缩会立即缩小占用，普通消息和工具结果增长也会纳入，且不会重复计入用量报告。运行时计量、默认上下文估算和 V4.1 Flash 状态锚优先使用此结果；旧版宿主没有该投影或读取失败时保留原有报告用量与文本估算回退。
14. **旧静态预设声明自动迁移**：`src/host/runtime/presets/agent-preset.ts` 在运行时注册前探测 DSH `configEditor` 的 `entries()` 与 `remove()`：只选择由 profile patch 插入、行 id 以 `preset-` 开头、包名为 `@deepseek-ai/dsh-agent-preset` 且 `config.id` 属于本插件内置或已退役预设的旧行，通过配置编辑服务受锁删除并等待 Loader 协调，使旧注册在同一个启动过程释放后新版预设仍能注册成功。每个 registry 只执行一次清理；没有该服务、旧行来自不可编辑层或删除失败时保留原有行为并给出警告，不因迁移失败阻断插件加载。

### 插件自身暂存更新接缝

`src/host/infra/hub/update-coordinator.ts` 只通过宿主 `listVersions` / `listVersionExemptions` 做候选发现与兼容性校验，不再调用任何安装、卸载或管理 bundle 启停的宿主方法。候选必须带 `latest` 标签、稳定、未弃用、声明 bundle，精确元数据匹配包名/版本并显式声明非空 `engines.dsh`；版本豁免与无法证明兼容的目标一律跳过。列表中的版本字段可能仍描述磁盘上的旧安装副本，因此比较目标时以当前实际加载的包版本为准。下载和解包不修改运行态，可以在会话活动时进行。

`update-staging.ts` 从配置解析出的 registry 下载精确版本元数据与 tarball，以元数据的 SHA 完整性值（优先 SRI，仅缺少它时用 sha1）校验字节；压缩与解压大小设有上限，tar 只接受普通文件，拒绝链接、重复路径、绝对路径、盘符和 `..`。解包后必须匹配固定包名、版本、`lib/launcher.js` 主入口、`lib/index.js` 和声明的 DSH bundle patch。先在 `$DSH_HOME/storages/dsh-chatgpt-subscription-update` 写完整版本目录与归档，最后原子发布 `pending.json`；旧 `pending.json` 不存在或格式错误时启动包装器只加载已安装版本。

`cordis.patch.yml` 的主行必须使用精确包名，不能用子路径：DSH 的 `dsh-client-modules` 只把精确包名根行识别为客户端来源，子路径会在扫描前被过滤，导致整个浏览器界面不加载。包根导出的稳定入口是 `lib/launcher.js`，进度更新行使用 `./plugin-progress-updates` 包装器；`./plugin` 保留为启动器别名，兼容已安装的 2.11.0 配置，旧 API 导出移到 `./api`（`lib/index.js`）。DSH 重启导入主包装器时，它读取已验证暂存并尝试加载暂存入口；导入失败则回退已安装版本并写 `last-boot.json`。导入成功后将版本文件逐项临时文件替换到已安装目录，最后写 `package.json`、`lib/launcher.js` 并清除指针；复制失败会保留指针供下次启动重试，当前运行仍使用已加载的暂存版本。协调器下次启动若读到 `restart-required` 且实际版本已等于目标，就把结果改为 `updated`；若读到启动回退报告，则记录失败并隔离该目标。

`update-settings.ts` 将用户设置与有界运行状态分文件原子保存；`update-check.ts` 只负责 HTTP 同源/输入校验、DTO 映射和路由注册。手动、启动与六小时周期任务共享 `Symbol.for` 进程队列。状态包含 boot id、操作 id、实际 registry、兼容要求与 quarantine；下载或校验失败不关闭自动更新，也不影响正在运行的版本，同一 registry+版本会被隔离到出现更新的 latest 为止；真实事务中断或结果未知仍按保守路径关闭自动重试。测试必须注入下载器、时钟与临时存储，覆盖完整性拒绝、路径安全、失败隔离、重启接管、回退和 UI 一致状态，不得访问真实 npm 或更新真实 profile。

> 涉及跨代际兼容接缝的修改前，请先阅读仓库内 `.dsh/skills/dsh-harness-upgrade/SKILL.md`；新增供应线路前，请遵循 `.dsh/skills/add-subscription-line/SKILL.md` 的冻结契约与检查清单。

---

## 7. 开发、验证与发版流程

### 常用命令

```powershell
# 1. 类型检查（覆盖 host / client / test / scripts）
npm run typecheck

# 升级 harness 或改动共享类型后，务必使用 --force 绕过增量 tsbuildinfo 缓存做全量重编检查：
npx tsc -b --force
npx tsc -p test/tsconfig.json --noEmit
npx tsc -p scripts/tsconfig.json --noEmit

# 2. 运行全量离线测试套件（Vitest；筛选器按名称子串匹配，紧凑输出可用 --reporter=dot）
npm test

# 3. 构建 TypeScript 声明与 ESM 宿主 / 浏览器 bundle
npm run build

# 4. CPU 微基准（改动解析、预算、哈希、前缀缓存、SSRF 或事件重放热路径前后对比）
node scripts/benchmark.ts --out baseline.json
node scripts/benchmark.ts --compare baseline.json

# 5. 校验 npm 发布包内容清单与体积
npm pack --dry-run
```

### 测试、语法与构建注意事项

- **离线可重复测试**：测试按 `test/{providers,runtime,client,infra,pbt}/` 分组，全部基于本地 mock 与脱敏真实 fixture，绝不依赖真实账号凭据或公网连接；浏览器 DOM 测试在文件顶部声明 `// @vitest-environment jsdom`。
- **属性测试与回归账本（`test/pbt/`）**：修复 bug（`fix:`）或不变量边界问题时，优先使用零依赖的 `test/pbt/fast-pbt.ts`（固定种子、开启 shrinking）补充确定性属性测试或有界状态机测试；使用注入时钟或假时钟，避免真实长 `setTimeout`。更新 `test/pbt/fix-commit-ledger.json` 时如实记录覆盖类别（由 `test/pbt/ledger-integrity.test.ts` 校验一致性）。
- **兼容 Node 原生 type-stripping**：显式声明类字段，不使用 TypeScript 构造函数参数属性（`constructor(private x: T)`），避免模块顶层循环初始化，保证 `scripts/benchmark.ts` 与探针脚本可在 Node 原生 `.ts` 执行下直接运行。
- **并发与超时配置**：`vitest.config.ts` 将 `maxWorkers` 设为 `4`、`testTimeout` 设为 `60s`，因为 Windows DPAPI 加解密用例会真实拉起 `powershell.exe` 子进程（凭据清除已改为直接 `fs.unlink`），盲目调高并发或压低超时会导致跨用例假阳性失败。
- **严禁 UTF-8 BOM**：`test/infra/package-integrity.test.ts` 会扫描 `package.json`、配置、源码、测试与核心文档，确保不含 UTF-8 BOM 字节头，且校验 `devDependencies` 中的 `@deepseek-ai/*` 版本落在 `peerDependencies` 声明范围内。
- **发版前清理陈旧产物**：`tsc -b` 与 `tsdown` 默认增量输出到 `lib/`，已删除源码遗留的 `.d.ts` 可能会残留在 `lib/` 中。正式发布前请遵循 `.dsh/skills/release-plugin/SKILL.md` 执行干净构建核对，严禁对可能含目录联接（junction/symlink）的树执行盲目递归删除。

### MOSBRIDGE（`relayone`）动态目录

`src/host/providers/relayone/catalog-manager.ts` 将本地快照恢复与网络刷新分离。快照名含 Key 的 SHA-256 指纹；`model-catalog.ts` 合并 live 可用性和公开协议/分组元数据，并把媒体模型从对话目录分离。adapter 在 `prepareCall` 绑定同一次目录解析出的模型与协议，避免选择器和请求使用不同目录。


### Composio Arena（`composio`）多模型桥接

`src/host/providers/composio/` 直接继承 `LlmAdapter`。主机通过单密钥存储/设置和通用路由表接线；`arena-client.ts` 用加密保存的 Dashboard 会话调用 `/api/arena`，解析 SSE 文本与 usage，按 DSH 不重叠语义归一化；`mapper.ts` 做确定性文本/图片投影（图片位置标记、按序文件、1.1 倍码点加每图 1,600 tokens 的本地估算与最小 4,416 上下文），`adapter.ts` 解析 DSH 图片附件、只发送新增内容、持久化完整协议是否已注入，对未声明或畸形工具回复在同一会话内有界纠正并合并拒绝轮次用量，且只合成 text/usage/finish 输出块、不广告 `defaultMaxTokens`。`model-catalog.ts` 声明 Dashboard 当前可用的 13 个 Arena 模型、各自推理档位与逐模型图片能力（仅 DeepSeek V4 Pro 为纯文本）；`model-facts-data.ts` 的 unknown 行保留合成 id 但不继承全局 tier。Composio 主包字典仅 zh/en，俄语由独立语言包注册一次；客户端复用共享 API-key 卡片和 Hub 描述表。
