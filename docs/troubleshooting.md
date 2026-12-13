# 故障排查手册

本文档汇总 `@eddyskywalker/dsh-chatgpt-subscription` 在登录鉴权、模型显示、请求报错、上下文压缩、网络代理、调度模式及第三方 shell 工具兼容下的常见问题与定位方法。

---

## 目录

1. [登录、回调端口与本机凭据收编](#1-登录回调端口与本机凭据收编)
2. [模型选择器与路由冲突](#2-模型选择器与路由冲突)
3. [请求失败、限流冷却与流式超时](#3-请求失败限流冷却与流式超时)
4. [上下文超限、压缩失败与多模态体积](#4-上下文超限压缩失败与多模态体积)
5. [网络代理与 `web_fetch` 抓取异常](#5-网络代理与-web_fetch-抓取异常)
6. [子代理授权与调度模式（`dispatch`）](#6-子代理授权与调度模式dispatch)
7. [MOSBRIDGE（`relayone`）](#7-mosbridgerelayone)
8. [Code Mode 与第三方 PTC shell 插件](#8-code-mode-与第三方-ptc-shell-插件)

---

## 1. 登录、回调端口与本机凭据收编

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **Linux 服务器登录成功但报凭据无法安全保存**（`credentials could not be saved securely`） | 默认 `poolStorage: keyring` 依赖桌面 Secret Service（`libsecret` / `secret-tool`），无头服务器通常未安装或未解锁钥匙环 | 在 **设置 → 订阅服务 → ChatGPT → 账号存储位置** 切换为 **DSH 凭据库（`credentials`）**，或在 `cordis.patch.yml` 中配置 `poolStorage: credentials` 后重载插件 |
| **Linux 单 Key 线路保存 API Key 失败**（千问、千帆、火山方舟、LongCat、小米 MiMo、腾讯 TokenHub、阿里云百炼） | 这些线路同样遵循显式 `poolStorage`；默认 `keyring` 不会在 Secret Service 不可用时改写其它后端 | 在 **账号存储位置** 选择 **DSH 凭据库（`credentials`）**，或配置 `poolStorage: credentials` 后重载插件。切换不会迁移、复制或回退读取旧 keyring 凭据；首次切换后需在所选后端重新保存 API Key |
| **ChatGPT 登录报 `1455` 端口被占用** | 旧登录回调或本机其它进程占用了 `localhost:1455` | 点击「取消登录」或结束占用 `1455` 端口的进程后重试；无本地浏览器或端口受限时直接改用卡片上的 **设备码登录** |
| **Command Code 浏览器登录失败** | `127.0.0.1:5959–5968` 端口全部被占用，或跨次点击导致 `state` 不匹配 | 释放端口并重新发起一次登录；无浏览器环境可在 Command Code Studio 创建 API Key 后粘贴登录 |
| **Claude 手动粘贴授权码提示「请把 `#` 后面的部分一起复制」** | 手动模式必须校验完整 `<授权码>#<state>` 以防登录 CSRF，只粘前半段会被拒绝 | 将浏览器授权结果页显示的整段 `<code#state>`（或完整重定向 URL）原样粘贴 |
| **提示「从 Codex CLI / Claude Code 导入的登录已过期」** | 导入的是**只读快照**，插件刻意永不刷新它（跨进程抢刷单次轮换令牌会把你踢出官方 CLI） | 回到终端运行官方 `codex` 或 `claude` 完成重新登录，再回设置页点一次「导入 / 收编」即可原地更新 |
| **Kimi Code 点击「重新登录」时被取消并提示账号不一致** | 浏览器当前登录的 Kimi 账号与你在号池该行点击重登的账号不是同一个 | 切换到对应 Kimi 账号后再点该行的「重新登录」，或直接点顶部的「添加账号」作为新账号入池 |
| **Windows DPAPI 解密失败 / Linux 凭据文件不可用** | Windows 换了系统运行用户；或 Linux 上凭据文件非当前用户所有、权限非 `0600`（父目录非 `0700`） | 确认以同一操作系统用户运行 DSH；Linux 上修正目录 `0700` 与文件 `0600` 权限，或在设置页注销后重新登录 |

---

## 2. 模型选择器与路由冲突

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **设置卡提示「模型路由已被其他 Provider 占用」** | DSH 中已有另一个插件或内置 `llm-pi-ai` 配置注册了同名 Provider ID（如 `command-code`、`cline-pass`） | 从另一个插件/内置模型配置中移除同名 Provider，本插件会在下一次路由变更事件时自动接管，无需重启 DSH |
| **某条线路的模型完全不出现在对话页模型选择器中** | ① 该线路右上角「启用此供应商」总开关处于关闭；② 未登录任何有效账号；③「可用模型」列表未勾选 | 打开对应线路标签页，开启总开关、确认至少一个账号就绪，并在模型列表中勾选所需模型 |
| **上游刚发布的新模型未显示** | 本地使用了持久化的目录快照，或当前套餐/工作区无权访问该模型 | 在对应线路设置页点击 **刷新模型目录（强制刷新）**；若仍不出现，说明上游实时目录未对该账号开放该模型（注：`minimax-code` 因网关未开放 `/v1/models` 使用随包固定目录，需升级插件获取新模型） |
| **Claude 报 `claude_code_version_too_old`** | 上游对新模型（如 Opus 5.5 要求 `>= 2.1.280`）校验客户端申报版本 | 升级本插件至最新版，或临时设置环境变量 `DSH_CLAUDE_CLI_VERSION` 抬高申报版本号（此错误不会将账号标为失效） |
| **Antigravity（ACP）报 `ACP_DISABLED` 或找不到 `agy` 可执行文件** | 订阅总览或线路设置卡中关闭了 `antigravity-acp` 开关（停用后不再探测运行环境或拉起 `agy`，子代理委派亦直接拒绝）；或本机未安装 `agy` 且自动下载缓存受阻 | 如需使用，先在「订阅服务」中开启该线路并完成 `agy acp --login`；若网络受限无法从 `dl.google.com` 自动拉取 ACP 服务端，可显式设置 `DSH_ANTIGRAVITY_ACP_BIN` 或在设置卡填入本机 `agy` 路径 |

---

## 3. 请求失败、限流冷却与流式超时

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **Antigravity（ACP）长生成报 `stream idle timeout`** | 默认两次协议活动之间最多等待 120 秒 | DSH 重试会接回仍在运行的原回合并重放已有输出，不会因此取消 Agent；需要更长生成窗口时，在该线路设置卡调整「流空闲超时」。若旧版本会从头重写，请升级插件 |
| **Antigravity（ACP）看不到 DSH 的 `bash`、`edit`、`subagent` 等大型工具** | 旧实现的逐工具 MCP 目录会挤占 agy 的定制预算，超出后从最大的工具开始静默丢弃 | 升级插件；支持系统提示追加的 agy 会只接收 `dsh_call` 网关并在系统提示中保留完整目录，旧版 agy 继续逐工具声明 |
| **偶发 `502 / 503 / Upstream model provider is temporarily unavailable`** | 上游模型供应商瞬时过载或网关抖动，与账号凭据无关 | 插件已内置有界指数退避自动重试（最多 3 次）；若持续失败可临时切换同线路下的其它模型 |
| **返回 `429` 但有的会自动换号、有的只原地退避重试** | 插件区分**账号级配额耗尽**（进入窗口冷却并自动切到号池下一个账号）与**全局引擎瞬时过载**（如 `engine is currently overloaded`，所有账号共享同一瓶颈，换号只会把号池抽干，因此原地退避重试） | 若所有账号均进入配额冷却，可在设置页或看板卡片查看最早重置倒计时，或补充新账号入池 |
| **Kimi Code 报 `401 does not have access to k3` 或上下文受限** | 属于套餐档位权限限制而非登录失效（例如 `k3` 1M 窗口需 Allegretto 及以上，Moderato 上限 256K） | 换用 `kimi-for-coding` / `k3-256k`，或将该模型的「上下文窗口覆盖」调整为 `256K` |
| **WorkBuddy 提示号池已暂停 30 分钟（`WORKBUDDY_POOL_PAUSED`）** | 上游返回 `11140` 账号受限，且 30 分钟内已有 2 个不同账号触发该风控，号池启动保护性熔断 | 等待 30 分钟自动解除整池暂停；被标记 `11140` 的受限账号需人工核查并重新登录后才会回到轮换 |
| **WorkBuddy 遇到 `11140` 后本次请求直接失败、没有换号** | 这是有意为之：被风控标记的请求换号重放会把风控扩散到其他账号 | 被标记账号需人工核查；重新发送请求时会自动跳过该账号 |
| **WorkBuddy 提示排队（`6020` / `6021`）** | 上游通道繁忙排队，与账号无关 | 插件会按上游给出的等待时间自动重试，不会冷却或换号；持续出现时换用其他模型 |
| **WorkBuddy 某账号整天不再被选中（`402` / `14018`）** | 该账号积分已用完 | 自动冷却到北京时间次日 04:00；可补充积分或加入其他账号 |
| **WorkBuddy 某模型只在部分账号上可用（`11158`）** | 账号类型无权使用该模型 | 插件只对该账号的该模型停用 24 小时并换号，其他模型不受影响；可在账号卡片上手动清除冷却 |
| **Cline Pass 报 `client-supplied "providerOptions" model routing is not supported`** | 旧版客户端钉选字段不被 Cline 接受 | 升级到已移除上游钉选的版本；请求由网关自动路由，卡片只读回实际渠道 |
| **MiniMax Code 额度面板提示需要官方客户端标识头** | 插件默认不伪造 MiniMax 第一方客户端签名头，因此用量接口拒绝读取（完全不影响模型对话） | 可直接在 MiniMax 官方控制台查看用量条；若接受携带第一方标识头的取舍，可设置 `DSH_MINIMAX_CODE_QUOTA_ATTRIBUTION=1` 重启 DSH |
| **长请求无输出后报流空闲超时** | 流式看门狗检测到超过预算仍无传输活动；Kimi 首 chunk 前预算为 360s、首 chunk 后为 120s，Ollama 使用 300s | Kimi 的看门狗 TIMEOUT 不自动重试，以免重发长前缀并重复消耗缓存/额度；其他错误是否重试仍由各线路策略决定，Codex 可用 `codexStreamIdleTimeoutMs` 调整 |

---

## 4. 上下文超限、压缩失败与多模态体积

Kimi 的 `/compact` 即使紧接上一轮，也可能产生新的输入费用。先看缓存卡片的「最近压缩」，再查该会话辅助诊断的账号变化、上游请求标识和首个前缀差异。`stable` 表示所比较的出站内容一致，不保证上游命中；开启空闲续热也不能修复即时未命中。

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **长对话触发自动压缩重试，或手动压缩失败** | 输入或「输入 + 输出预留」触及模型上下文窗口，或 Kimi 请求序列化体积触及本档字节上限（1M 档 24 MiB / 256K 档 2 MiB） | ① 确认当前 Preset 启用了压缩后端；② 可在「设置 → 订阅服务 → ChatGPT → 压缩模型」指定一个大窗口/高速模型专门负责写摘要；③ Kimi 中英高密度长会话可设 `DSH_KIMI_CODE_BYTES_PER_TOKEN=8`（中文取 `12`）让宿主在撞墙前提前压缩 |
| **回答在中途停止并显示 `max-tokens`** | 触发了上游模型单次最大输出上限（注：`codex-chatgpt` 因上游拒收 `max_output_tokens` 参数，输出上限完全由服务端决定） | 让模型继续未完成的部分，或拆分单次生成任务粒度 |
| **历史早期的截图被模型告知已省略** | 单次请求内联图片超过线路预算（Codex 2 MiB、Claude 8 MiB、Command Code 12 MiB、MiniMax 16 MiB、Kimi 粘性 20 MiB 高水位）时，按**最旧优先**替换为可见说明文本以防整轮请求体积超限失败 | 需要模型重新查看某张早期图片时，在当前轮次重新读取或附上该图即可；Codex / Kimi / MiniMax 支持通过对应 `DSH_*_MAX_IMAGE_BYTES` 环境变量调整预算 |
| **Kimi / MiniMax 发送视频被降级为文字说明** | 当前所选模型不支持视频（如 `k3-256k`、`MiniMax-M2.7`）、容器格式不在白名单内，或 Kimi 当前走了无视频块规范的 Anthropic 协议分支 | Kimi 切换至 `k3` / `k3.1-pro` / `kimi-for-coding`（OpenAI 协议）；MiniMax 切换至 `MiniMax-M3` / `MiniMax-M3.1-Flash`，并使用标准 `.mp4` / `.mov` / `.webm` 容器 |

---

## 5. 网络代理与 `web_fetch` 抓取异常

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **`web_fetch` 报错 `WEB_BLOCKED_URL` / `resolves to a non-public IP address`** | 本机开启了 Clash / Mihomo 等 `fake-ip`（`198.18.0.0/15`）代理，但插件处于「直连」或未检出代理，导致 DSH 内置抓取器在本地 DNS 校验阶段拦截了 fake-ip | 打开 **设置 → 订阅服务 → ChatGPT → 网络代理**，选择 **系统代理（自动检测）** 或填入自定义本地代理地址（如 `http://127.0.0.1:7890`），在默认 `fetchProvider: auto` 下插件会自动接管 `web_fetch` 并交由代理解析域名 |
| **本机跑了本地网关（`127.0.0.1`）担心被代理劫持** | 无需担心 | 回环地址（`127.0.0.0/8`、`::1`、`localhost`）与 `NO_PROXY` 列表始终绕过代理直连 |
| **Cline Pass / Ollama / Google OAuth 反复连接握手超时** | 终端环境变量未注入 GUI 进程，且系统代理未开启 | 在设置页配置显式自定义代理，或在 `$DSH_HOME/.env` 中写入 `HTTPS_PROXY=http://127.0.0.1:<端口>` |

---

## 6. 子代理授权与调度模式（`dispatch`）

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **调用 `subagent` 被拒，提示必须成对提供 `provider` 与 `model`** | 会话记录了子代理模型允许列表，本插件的 `subagentModelAuthorization` 守卫禁止省略参数静默继承主模型 | 让 Agent 先调用一次 `list_subagent_models` 获取当前会话已授权的 `{ provider, model }` 清单并显式传参；或在 DSH **Plugins → 子智能体** 设置卡中勾选需要授权的模型 |
| **调用 `subagent_fork` 被拒** | 启用模型选择后，`subagent_fork` 只受「同源分叉」开关控制：开关关闭时一律拒绝（即使主模型在白名单内）；开关开启时也只有主代理能调用（继承主模型），子代理不能再分叉 | 在 **Plugins → 子智能体** 设置卡中开启「允许同源分叉」（全局或针对当前主模型，新会话生效），或改用显式指定白名单内模型的 `subagent` |
| **在 0.2.1-rc.2 之前的 harness 上用 `dispatch` 预设，派出去的子代理联系不上** | 旧代 Agent Teams 运行时会注册 `spawn_teammate` 并用 team 作用域顶替 `send_message` / `list_agents` / `interrupt_agent`；该代已被 harness 移除，调度模式自 0.2.1-rc.2 起不再按代检测（原 `R0.5` 闸门已删除），因此对更早的 harness 不做兼容承诺 | 把 harness 升级到 ≥ 0.2.1-rc.2；或改用不带子代理编排的会话由主代理直接执行 |
| **`dispatch` 会话里子代理调用 `ask_user_question` / `enter_plan_mode` 或执行纯 `sleep` 被拦截** | `dispatchExecutionGuard`（默认开启）在执行期保护编排纪律：主控工具只归主代理，等待子代理应结束本轮靠通知唤醒而非 `sleep` 空转 | 属正常护栏行为；子代理应按拒绝提示将未决问题通过报告带回主代理处理 |

---

## 7. MOSBRIDGE（`relayone`）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 401 / Invalid token | Key 无效、禁用或过期 | 在 MOSBRIDGE 控制台重建 Key，移除后重新保存 |
| `model_not_found` 或目录为空 | Key 分组无权访问该模型 | 点击“刷新目录”，只使用当前列表中的模型；不要手工填公开全站模型 id |
| 保存 Key 后仍显示旧模型 | 正常实现不会跨 Key 复用目录；可能是旧构建未刷新 | 重载插件并刷新页面，再检查目录时间与分组提示 |
| Responses 明确不被支持 | 当前上游分组只提供 Chat | 插件会在流输出前自动回退并缓存；普通工具参数 400 不会触发回退 |
| 图像/视频任务超时 | 上游任务超出本地预算 | 稍后重试或使用其他模型；插件不会重复提交原任务 |
| 媒体工具不存在 | 全局 `mediaTools` 关闭或 MOSBRIDGE 未配置 | 开启媒体工具后重载插件，并检查当前 Key 是否有媒体模型 |

---

## 8. Code Mode 与第三方 PTC shell 插件

`direct` / `dispatch` / `explore` / `reverse` 使用本插件自带的 Code Mode 根工具 `code_run`，不是内核 PTC 的 `run_code`。这是有意设计：自定义根工具同时承载 native 白名单与程序内工具发现，改名会破坏既有会话、工具卡片和缓存前缀。第三方 PTC 插件应按“工具面中出现 `run_code` 或 `code_run`”识别根工具，而不是要求工具面只能有一个 `run_code`。

| 现象 | 原因分析 | 解决方法 |
| --- | --- | --- |
| **Git Bash Shell 已加载，但会话里没有它注入的 `bash`** | `dsh-gitbash-shell` 0.59.0 及更早只接受唯一的 `run_code` 根工具，因此不识别 `code_run` 加 native 白名单的工具面 | 升级到 **0.59.1 或更高版本**；该版本会识别 `code_run` 并读取预设组成，无需修改预设或插件设置 |
| **`win_bash` 已加载，但 `pwsh` 仍被保留，或没有形成 `win_bash` 优先** | `dsh-win-bash` 0.4.26 及更早版本只用 `tools.get('run_code')` 判断是否处于 PTC 根；本插件的自定义根工具名是 `code_run`。该项目的源码已加入 `code_run` 识别，但需等新版本发布并升级后才会在运行环境生效 | 升级到包含该修复的 `dsh-win-bash` 版本；在此之前，在 `code_run` 程序内直接调用 `await tools.win_bash({...})`。本插件不注册隐藏的 `run_code` 别名，以免改变插件撤下 `pwsh` 的行为 |
| **自研 PTC 插件或预设无法识别本插件四个预设** | 只匹配唯一的 `run_code`，或把 native 白名单中的其他工具误判成非 PTC 根 | 用 `getAll(agent)` / `get(name, agent)` 检查工具面中是否存在 `run_code` 或 `code_run`；发现已有 `bash` / `pwsh` / `win_bash` 等原生 Shell 时不要重复注入 |
