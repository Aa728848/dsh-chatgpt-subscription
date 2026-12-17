---
name: maintain-runtime-and-presets
description: 凡是新增或调整运行时增强能力（A/B 护栏、模型分层脚手架、尾部状态行、防空轮询）、缓存与压缩策略（双水位、临期看门狗、等待续热、热缓存保护、冷窗口瘦身）、内置预设（direct / dispatch / explore / reverse）及其协调工具指南/纠偏提示，或修改「运行增强」设置页 UI 时，必须遵循本 Skill，防止提示词回涨、前缀缓存抖动或边界竞态回退。
---

# 运行时增强、缓存压缩与内置预设维护指南

本 Skill 固化本仓库在运行时护栏、前缀缓存协同、双水位压缩、内置预设瘦身与「运行增强」分级 UI 上确立的长期架构约束。以后引入新特性、跟进新模型或重构流程时，先按本 Skill 校验方向，再落代码。

## 1. 六大长期架构原则

### 原则 1：A/B 双层护栏分离（优先做硬护栏，少写常驻说教）

- **A 类底层硬护栏（默认常开、不按模型削弱）**：执行期越权拦截、死循环/思考坍塌兜底、防空轮询提醒、上下文溢出保护、缓存前缀守卫、工具报错自解释。新增防失控或防呆能力时，**优先做成 A 类硬护栏或客观信号**。
- **B 类认知引导（按模型能力自适应开关）**：周期状态锚、模型定向纪律段、进展催促等提示词类脚手架，必须通过 `src/host/runtime/scaffolding-policy.ts`（`resolveScaffoldingPlan`）接入 `scaffoldingMode`（`adaptive` / `full` / `minimal`）与 `src/host/common/model-capability-tier.ts` 三档门控。
- **红线**：不要把可由代码拦截或工具报错解决的约束写回常驻 `systemPrompt`；不要在 `minimal` 模式下继续注入周期催促或说教段。

### 原则 2：前缀缓存零抖动（顶部冻结 + 零新增顶层工具 + 尾部增量反馈）

- **冻结顶部前缀**：不在会话中途动态增删或改写顶部 `systemPrompt` 段与顶层工具声明表。
- **复用已有工具扩展能力**：优先以已有顶层工具的 `action` 承载新能力（例如 `cache_warmup_result` 复用承载 `action: "checkpoint"`，`dispatch_ledger` / `supervisor` / `reverse_board` 各自复用承载只读 `action: "guide"`），非必要不新增顶层工具。
- **尾部客观反馈**：运行态反馈统一以尾部追加单行/简短客观消息投递（`src/host/runtime/meter/`、`src/host/runtime/guards/polling-loop-guard.ts`），且写入会话的历史消息必须使用宿主消息工厂与本插件 `PLUGIN_MESSAGE_SOURCE_KIND`，同时确保不会被 `isRealUserMessage()` 误当成新的真实用户输入。

### 原则 3：4 套内置预设分工与常驻瘦身红线

仓库内置 4 套职责清晰、互不重叠的预设：

| 预设 | 定位 | 协调工具 | 常驻 `persona` 字符预算红线 |
|---|---|---|---|
| `direct` | 极简直通，无额外编排/账本/计划束缚 | 无 | 极简安全边界 |
| `dispatch` | 多子代理调度编排 | `dispatch_ledger` | `< 9000` |
| `explore` | 契约驱动探索与按需独立复核 | `supervisor` | `< 6000` |
| `reverse` | 图与前沿状态机逆向分析 | `reverse_board` | `< 5500` |

维护铁律：
1. **常驻只留高频硬规则，低频细则一律下沉**：新增流程细则、治理规范、词表或特殊角色约定，写入各自工具的 `guides.ts`（`src/host/runtime/{dispatch-ledger,supervisor,reverse}/guides.ts`），通过只读 `action: "guide"` 按需读取，严禁回流顶部 `persona` 撑破字符红线。
2. **工具报错必须自解释**：协调工具每次拒绝操作或参数校验失败时，必须返回简明的 `Next:` 下一步纠偏建议（见 `dispatch-ledger/tool.ts`、`supervisor/tool.ts` `actionableSupervisorRejection`、`reverse/tool.ts` `actionableReverseErrorHint`），让模型凭借即时反馈自行修正，无需背诵大段说明书。
3. **双份逐字节同步**：每次修改预设，必须同步更新 `presets/<id>/agent.cordis.yml` 与 `src/host/runtime/presets/{agent-preset,supervisor-persona,reverse-persona,direct-persona}.ts`（以及 `preset-sync.ts` 的可选工具包声明）。

### 原则 4：缓存生命周期与双水位压缩协同

四道机制各司其职、互不冲突，修改其中任一环都必须核对四环联动：

1. **源头防撑爆（默认开）**：`cacheWarmupAllProviders` 默认 `true`，在入库前将全线路超大命令/日志输出投影为 `ref://` 预览，不让大垃圾进入前缀。
2. **双水位压缩对齐宿主真实上限**：`src/host/runtime/compaction-gate.ts`（`resolveDshCompactionCeiling`）镜像 DSH `compaction-basic` 的 `floor(min(window * 0.8, window - reservedCompletion - 65536))`，再乘 `compactSoftRatio` 并叠加精确模型档位偏移（`frontier +5%`、`standard 0%`、`lightweight -10%`）。
3. **双轨冷热判定与互斥接力**：
   - `src/host/common/cache-liveness.ts` 结合官方 TTL 与真实命中率判定冷热；未知 TTL 与动态磁盘 LRU 绝不瞎猜固定过期时间。
   - **热缓存保护**：热缓存期禁止中途裁剪（`src/entries/tool-result-pruner.ts`），且 `compactionRouteSkipWarmCache` 跳过异构压缩路由改派，由原模型低价热读压缩。
   - **续热 vs 临期看门狗互斥接力**：所有有效 TTL > 5 分钟的线路在等待子代理/后台任务时走 `src/host/runtime/cache-warmup/` 等待续热；主会话彻底闲置、无挂起子任务且已过软水位时，由 `src/host/runtime/compact-after-turn/index.ts` 的一次性临期看门狗在到期前 1–5 分钟趁热静默压缩一次。用户追问或新回合进入必须立刻取消定时器，且重排次数有严格上限（`MAX_EXPIRY_REARMS = 3`），禁止无限循环。
4. **冷窗口无损批量瘦身**：`src/host/runtime/cache-warmup/deferred-batch-pruner.ts` 仅在缓存已冷/过期或路由切换重建前缀时，保留最近 2 轮工具结果并将其余大型工具结果串行无损落盘为 `ref://`；带历史思考签名校验的线路（`THINKING_SIGNATURE_PROTECTED_PROVIDERS`）必须始终跳过，严禁破坏签名。

### 原则 5：「运行增强」一级+二级分级 UI 与热生效规范

- **默认热生效**：新运行时开关在 `src/index.ts` 中使用 `.volatile()`，切换后即时生效，不强制重载插件（仅修改工具表注册集合的开关可标注需重载）。
- **统一一级+二级结构**：设置页位于 `src/client/features/progress-updates/`（设置导航标题为「运行增强」 / `Agent runtime` / `Усиления агента`，右侧会话面板标题保持「进展更新」）。
  - 一级列表只保留清晰分组行（整行可点击，右侧仅箭头），**不在一级行堆积开关**（分组总开关统一放入对应二级详情页首行，保持「顾问」「团队与媒体」「精简思考示范」「脚手架与运行度量」「缓存与上下文」视觉一致）。一级行名称旁只显示只读状态标签（开/关、`x/y 项开启`、实验性等），描述限一句用户可见效果，细则与限制说明放进二级页。
  - 一级列表顶部固定只读概览（上下文透视），其余按「交互与协作 / 运行与上下文 / 模型与工具」分组；新增分组行时同步补上所属分组、状态标签与搜索用的二级设置名清单（`subKeys`）。
- **文案纪律与三语同步**：设置描述只写用户可见效果，绝不泄露 JSON 键名、内部协议头或实现细节；任何新增或改动开关必须同步更新 `src/client/features/progress-updates/locales.ts`（`zh` / `en`）、`src/client/locales-ru/progress-updates.ts`（`ru`）、`settings-binding.ts` 与 `docs/configuration.md`。

### 原则 6：边界安全、时钟可测与性能守门

- 所有定时器/看门狗/节流逻辑必须通过可注入时钟（`now` / `setTimeout` / `clearTimeout`）实现，测试严禁真实长等待。
- 涉及流式拦截（如 `llm/stream`）的异步前置处理必须在 generator 内部加锁并串行完成后再 `yield* next()`，避免并发写竞争或未迭代导致的锁死。
- 修改预算截断、前缀哈希、缓存冷热、延迟瘦身或解析热路径后，必须用 `node scripts/benchmark.ts --compare` 确认无明显性能回归。

## 2. 按变更场景速查表

| 变更场景 | 必改 / 必核位置 | 必跑定向验证 |
|---|---|---|
| 新增或调整运行时护栏 / 脚手架 / 尾部信号 | `src/index.ts`、`src/host/runtime/scaffolding-policy.ts`、`src/host/runtime/meter/*`、`src/host/runtime/guards/*`、`docs/configuration.md` | `npx vitest run freehand-runtime-enhancements pbt-freehand-runtime --reporter=dot` |
| 调整双水位、TTL、续热、看门狗或冷窗口瘦身 | `src/host/common/cache-liveness.ts`、`src/host/runtime/compaction-gate.ts`、`src/host/runtime/compact-after-turn/index.ts`、`src/host/runtime/cache-warmup/deferred-batch-pruner.ts`、`src/host/runtime/compaction-route/*` | `npx vitest run freehand-runtime-enhancements pbt-freehand-runtime cache-warmup compact-after-turn compaction-route --reporter=dot` |
| 修改任一内置预设或其工具指南/纠偏提示 | `presets/<id>/agent.cordis.yml` + `src/host/runtime/presets/*` + `src/host/runtime/{dispatch-ledger,supervisor,reverse}/{guides,tool}.ts` | `npx vitest run agent-preset dispatch-model-surface-contract dispatch-ledger supervisor-tool reverse-tool --reporter=dot` |
| 修改「运行增强」设置页或新增分组开关 | `src/client/features/progress-updates/{settings-section,settings-binding,context-inspector,locales}.tsx/.ts`、`src/client/locales-ru/progress-updates.ts`、`docs/configuration.md` | `npx vitest run progress-updates russian-locale client-registration --reporter=dot` |

## 3. 全量防退化验收命令

每次完成运行时、缓存或预设改动后，交付前执行：

```powershell
npx tsc -b --force; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run check:models; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm test -- --reporter=dot; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm pack --dry-run
```

## 4. 与其他仓库 Skill 的协作分工

- 新增模型、别名或变更模型能力/缓存 TTL → 遵循 `.dsh/skills/sync-model-registries/SKILL.md`
- 新增订阅线路或扩展区域部署 → 遵循 `.dsh/skills/add-subscription-line/SKILL.md`
- 升级或适配新版 DSH 宿主 → 遵循 `.dsh/skills/dsh-harness-upgrade/SKILL.md`
- 准备版本发布与归档更新日志 → 遵循 `.dsh/skills/release-plugin/SKILL.md`
