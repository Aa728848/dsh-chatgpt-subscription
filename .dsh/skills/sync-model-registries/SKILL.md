---
name: sync-model-registries
description: 凡是新增任何模型支持、新增模型别名/变体、新增订阅线路、或变更已有模型的上下文/输出/模态/推理/缓存能力时，必须按本 Skill 同步更新全仓库所有模型相关清单（模型事实库、能力三档列表、开源模型身份与画像列表、缓存 TTL 与裁剪保护列表、思考示范列表、客户端厂商分组规则及文档），并通过 `npm run check:models` 与离线门禁测试。
---

# 新增或变更模型支持时的全清单同步指南

本仓库中模型的路由事实、A/B 护栏分级、双水位软水位偏移、开源模型运行时画像、前缀缓存 TTL / 续热 / 裁剪保护以及前端厂商分组分别维护在各司其职的注册表中。**只在单个 provider 的 `model-catalog.ts` 里加一行模型 ID 是不完整的**——必须按本 Skill 一次性同步所有受影响的模型清单，并跑通自动化门禁。

## 1. 全量模型相关清单（Single Master Sync Matrix）

每次新增模型（含新别名、新后缀变体）或新增订阅线路时，按表逐项核对：

| 序号 | 清单 / 注册表 | 文件路径 | 何时必须更新 | 漏更后果 |
|---|---|---|---|---|
| 1 | **线路静态/回退目录** | `src/host/providers/<line>/{model-catalog,catalog}.ts` | 每次新增线路或模型 | 冷启动缺模型、上下文/输出/模态/推理档位错误 |
| 2 | **模型事实证据库** | `src/host/common/model-facts-data.ts` | 每次新增具体模型、线路别名或动态路由 | 缺少 per-field 官方来源证据，上下文/默认输出/模态漂移 |
| 3 | **模型能力三档列表** | `src/host/common/model-capability-tier.ts` (`EXACT_MODEL_TIERS` / `PROVIDER_SCOPED_TIERS`) | 每次新增**具体模型或线路别名**（严禁登记 `Auto`/`latest`/stealth） | A/B 自适应护栏与双水位软水位（`+5% / 0% / -10%`）退回盲猜默认值，`npm run check:models` 报错 |
| 4 | **开源/托管模型身份与画像列表** | `src/host/runtime/open-models/identity.ts` (`EXACT_FAMILIES` / `PROVIDER_SCOPED_FAMILIES`) + `src/host/runtime/open-models/profiles.ts` (`OPEN_MODEL_PROFILES`) | 新增开源权重模型或需要家族运行时画像的托管模型（DeepSeek V4.1 Flash 单独归 `src/host/runtime/deepseek-v41-flash/match.ts`） | 缺失架构阵营与状态锚/防空转/ANSI 清洗等运行时画像，`npm run check:models` 报错 |
| 5 | **缓存策略与有效 TTL / 续热表** | `src/host/common/prompt-cache-policy.ts` (`PROMPT_CACHE_POLICIES`) + `src/host/common/cache-liveness.ts` (`openAiOfficialTtlMs` / `gatewayModelBaselineTtlMs` / `resolveEffectiveCacheTtl` / `MULTI_UPSTREAM_GATEWAYS`) | 新增线路、新模型家族具备不同于旧代的官方缓存 TTL（如 30m/1h）、或新聚合网关 | 看门狗、等待续热、热缓存压缩路由保护、延迟瘦身无法识别正确 TTL |
| 6 | **裁剪跳过与思考签名保护表** | `src/entries/tool-result-pruner.ts` (`DEFAULT_SKIP_PROVIDERS`) + `src/host/runtime/cache-warmup/deferred-batch-pruner.ts` (`THINKING_SIGNATURE_PROTECTED_PROVIDERS`) | 新增带服务端前缀缓存的线路，或新增带历史思考签名校验的线路 | 热缓存期间被误裁剪打碎缓存，或历史改写触发签名校验失败，`npm run check:models` 报错 |
| 7 | **思考示范支持列表** | `src/shared/reasoning-seed-models.ts` (`REASONING_SEED_MODEL_IDS` / `workBuddyReasoningSeedMode`) | **仅当**实测验证该模型与线路可稳定承载历史思考示范回放时 | 未实测模型被误开启导致报错，或已验证模型无法在设置页可选 |
| 8 | **客户端厂商分组规则** | `src/client/common/model-vendors.ts` (`PREFIX_VENDORS` / `FAMILY_RULES`) 及线路特化 `src/client/providers/command-code/model-vendors.ts` | 新增尚未登记前缀/家族正则的厂商或品牌 | 新模型在分组选择器里掉进 `Other`，`model-registry-sync.test.ts` 报错 |
| 9 | **文档与测试矩阵** | `docs/providers.md`、`docs/provider-protocol-test-matrix.md`、`docs/<line>-line-plan.md`、`README.md`、`docs/CHANGELOG.md` | 每次新增模型/线路/能力变更 | 用户文档与真实支持面脱节 |

## 2. 不可违背的红线

1. **身份必须 route-scoped 且精确匹配**：以 `(provider, wireId)` 为准；全局精确表只收不会跨线冲突的完整型号名，短别名或网关私有 ID（如 `k3`、`beam:free`、`deepseek-flash`、`qwen3.7plus`）一律写入 `PROVIDER_SCOPED_TIERS` / `PROVIDER_SCOPED_FAMILIES`，绝不泄露到其他线路。
2. **严禁靠去后缀或宽前缀继承**：绝不自动剥离 `:free`、`-free`、`-highspeed`、`-ultraspeed`、日期后缀或点版本号来继承另一条记录。
3. **严禁给动态路由 / stealth / 未知 ID 绑固定能力或画像**：`Auto`、`latest`、`default-model`、`Ultimate`、`Fast`、`Sonus`、`Cantus` 等在 `model-facts-data.ts` 标记为 `dynamic-route` / `stealth` / `unknown`，在能力表和画像表中必须返回 `undefined`，走保守通用路径。
4. **能力三档定档（6 源交叉验证 + 短板一票否决）**：
   - 综合交叉评估 6 类来源：AA Intelligence Index、真实仓库/终端 Agent 榜单（SWE-bench Pro / Terminal-Bench / DeepSWE）、盲测口碑（LMArena）、长上下文压测（MRCR v2 / RULER / NoLiMa）、一线开发者共识、以及本仓库实测运行时画像（`open-models/profiles.ts` / `deepseek-v41-flash/`）。
   - `frontier` 需同时通过强编码/终端 Agent、强长窗保持、一线共识及**本仓库无长期循环/schema 短板**四道门槛；存在实测短板护栏需求的强开源模型（如 Kimi K3.1 Pro、DeepSeek V4.1 Flash、MiniMax M4、GLM-5.4）稳留 `standard`。
   - 中小参数（如 ≤32B 稠密）、Flash/Air/Mini/Nano/Lite/Edge 定位归入 `lightweight`。
5. **架构元数据 ≠ 自动开启运行时战术**：在 `open-models/profiles.ts` 登记新家族时，`camp`（注意力架构）仅作事实元数据；状态锚模式、只读空转守卫、ANSI 清洗、纪律段等战术必须基于实测需求单独 opt-in。

## 3. 标准同步执行流程

1. **核实上游事实**：核对官方文档/模型卡/实测响应，分离记录上下文窗口、最大输出、默认输出、推理档位、原生模态、缓存 TTL 与开源权重状态。
2. **更新线路目录与事实库**：先更新 `src/host/providers/<line>/{model-catalog,catalog}.ts` 与 `src/host/common/model-facts-data.ts`（逐字段带 `source` 和 `asOf`）。
3. **同步能力三档列表**：在 `src/host/common/model-capability-tier.ts` 中登记精确型号或线路作用域别名（确保全小写、无首尾空白）。
4. **同步开源模型身份与画像**：若是开源权重模型或需要家族运行时画像，先更新 `src/host/runtime/open-models/identity.ts`，若引入新家族再在 `src/host/runtime/open-models/profiles.ts` 添加对应画像（无新实测需求时保持保守策略）。
5. **核对缓存、裁剪与思考示范清单**：确认 `prompt-cache-policy.ts`、`cache-liveness.ts`、`tool-result-pruner.ts`、`deferred-batch-pruner.ts`、`reasoning-seed-models.ts` 是否需要同步追加；若新模型默认输出窗口特别大（如 ≥32K/64K），一并确认 `compaction-gate.ts` 扣除最大输出预留后的有效压缩空间是否符合预期。
6. **核对前端厂商分组**：确认 `src/client/common/model-vendors.ts` 能将新模型归入正确厂商而非 `Other`。
7. **补全正/负向测试与文档**：
   - 正向覆盖：精确 ID、线路别名、能力档位、画像匹配、有效 TTL、厂商分组；
   - 负向覆盖：未知点版本、未登记后缀（`:free` / `-fast` / 日期）、跨线路不泄露、动态路由不绑定。

## 4. 必须通过的自动化门禁

本地与 CI（`.github/workflows/ci.yml`）都会强制执行以下校验，任何漏同步都会直接阻断合入：

```powershell
npm run check:models
npx vitest run test/infra/model-registry-sync.test.ts test/infra/model-facts.test.ts test/runtime/open-models-optimizations.test.ts test/runtime/freehand-runtime-enhancements.test.ts --reporter=dot
npm run typecheck
npm run build
npm test -- --reporter=dot
```

## 5. 关联维护 Skill

- 如本次变更同时涉及新增运行时护栏、双水位/看门狗压缩策略、内置预设或「运行增强」设置页 UI，请一并遵循 `.dsh/skills/maintain-runtime-and-presets/SKILL.md`。
