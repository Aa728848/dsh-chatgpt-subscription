# Vercel Token Pass 线路设计与证据

## 范围

- Provider ID：`vercel-token-pass`；单一 Vercel AI Gateway API Key，主机加密存储。
- 仅暴露 Token Pass 官方精选模型，不把 AI Gateway 的其它按量模型混入套餐目录。
- OpenAI Chat Completions、流式文本/思考/工具调用、同模型历史思考回放、图片输入、模型勾选、上下文覆盖、独立代理、缓存读写统计和手动目录刷新。
- 无公开推理 Key 额度接口：设置页链接 Vercel 控制台，不绘制 0% 或虚构余额。

## 官方常量与来源

| 项目 | 采用值 | 来源 |
| --- | --- | --- |
| Chat Completions | `POST https://ai-gateway.vercel.sh/v1/chat/completions`，Bearer Key | https://vercel.com/docs/ai-gateway/token-pass/getting-started |
| 模型目录 | `GET https://ai-gateway.vercel.sh/v1/models`，公开；逐模型元数据含窗口、输出、模态、标签与推理选项 | https://vercel.com/docs/ai-gateway/models-and-providers |
| 思考 | `reasoning: { effort }`；流式 `delta.reasoning`，用量 `completion_tokens_details.reasoning_tokens` | https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/reasoning |
| 缓存 | 顶层 `caching: 'auto'`；隐式缓存不依赖该字段；读取/写入 token 分开统计 | https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching |
| 会话亲和 | `x-session-affinity`；本线路只发送会话 ID 的 SHA-256 截断值，不发送原始会话 ID | https://vercel.com/docs/ai-gateway/models-and-providers/session-affinity |
| 套餐与精选模型 | Token Pass $5/月、Plus $20/月；8 个精选 ID；普通凭据可能回退到 AI Gateway credits | https://vercel.com/docs/ai-gateway/token-pass 与 `/token-pass/models-and-routing` |
| 实际计费提供方 | `provider_metadata.gateway.routing.finalProvider == 'token-pass'`；`resolvedProvider` 不足以证明结算 | 同上 models-and-routing |

官方页面与公开 `/v1/models` 于 2026-12-17 核对。未读取、记录或输出任何真实 API Key。

## 模型回退表

| Wire ID | 上下文 | 输出上限 | 推理 effort | 目录输入模态 |
| --- | ---: | ---: | --- | --- |
| `moonshotai/kimi-k3` | 1,000,000 | 131,072 | low / high / max | text / image / pdf / video |
| `moonshotai/kimi-k3.1-pro` | 1,000,000 | 262,144 | low / high / max | text / image |
| `zai/glm-5.3` | 1,000,000 | 1,000,000 | low / high / max | text |
| `zai/glm-5.3-flash` | 1,000,000 | 131,000 | low / high / max | text / image / video |
| `deepseek/deepseek-v4.1-flash` | 1,048,576 | 32,768 | none / low / high / max | text / image / pdf |
| `deepseek/deepseek-v4.1-flash-1017` | 1,048,576 | 262,144 | none / low / high / max | text / image / pdf |
| `deepseek/deepseek-v4.1-flash-1214` | 1,048,576 | 262,144 | none / low / high / max | text / image / pdf |
| `amazon/ergo-1.0` | 1,048,576 | 131,072 | low / medium / high / xhigh / max | text |

这些值来自 Vercel 路由的实时目录，不从其它供应商同名模型继承。未公布默认输出与默认思考档位，因此缺省不发送思考字段。裸 DeepSeek ID 是滚动别名，官方当前指向 1214；日期 ID 保持独立。当前附件桥只映射文字和图片，不声明视频或 PDF 输入。

## 协议与计费决策

1. 实时目录、磁盘快照与随包表都只接受 8 个精选 ID。手动传入其它模型时，适配器在解析和发网前拒绝，避免普通 Key 意外产生按量费用。
2. 不发送 `providerOptions.only`。官方说明有余额时默认优先 Token Pass；需要绝不回退的用户应在 Vercel 创建 Token Pass-scoped Key。设置卡始终显示普通 Key 的回退扣费警告。
3. 401 是凭据错误；429 是限流/窗口；403 保留为套餐、权限或额度错误，不能误报为 Key 失效。
4. `cacheEnabled` 只控制网关自动缓存标记。隐式缓存仍可能发生，UI 不把开关描述成禁用所有缓存。缓存写入不计入命中。
5. 缓存条目的真实 TTL 未发布。目录中的 5m/1h 只用于会话路由 pin/本地协调启发，不作为上游留存保证；全局缓存策略不登记虚构 TTL。
6. 共享 mapper 只在 provider 与 model 都相同的历史上回放 `reasoning_content`。全局「精简思考示范」仍按用户已选路线与模型家族生效，本线路不改成默认目标。

## UI 与注册

- 复用 `ApiKeyLineSection`、分组 `ModelChecklist`、上下文编辑器、缓存胶囊和统一样式。卡片顺序与 LongCat 等单 Key 线路一致。
- 目录刷新不要求 Key；只有 ID 序列实际改变时才通知模型目录重建。
- 完整 zh/en/ru 字典、Hub 名称、Vercel 官方 favicon 与三语 Host provider 名称均已注册。
- 图标来源：https://vercel.com/favicon.ico；15086 bytes；SHA-256 `6d03f17164357abb5dc49e90a572f94c4f5e6004e659d3efed6a9e947670d81b`。

## 验证与未验证边界

- 离线覆盖目录过滤、生产快照写读、设置迁移、思考档位、缓存开关、流式思考与工具、同/跨模型回放、401/403/429、同源写保护、无 Key 刷新、变更通知、加密存储、会话亲和、非精选计费拒绝和设置卡。
- 公开模型端点与官方文档已在线读取；本次没有真实 Token Pass Key，因此未做生成、实际扣费、5 小时窗口、月度额度、ZDR、缓存命中率或附件在线验收。
- 用户提供的截图包含一次 DeepSeek 1214 精简思考 A/B 结果，但它不是本次实现的在线复测，不能据此承诺普遍提速或节省。
- Vercel 可调整精选模型、倍率与上游。新增精选 ID 需要更新随包白名单和全部模型登记清单；目录服务本身不会自动把未知 ID 加入本线路。
