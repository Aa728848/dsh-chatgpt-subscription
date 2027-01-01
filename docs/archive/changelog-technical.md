# 技术更新记录归档

> 本文件于 2026-12-05 从 `docs/CHANGELOG.md` 归档，保留逐条技术细节、测试计数与内部实现说明，仅供维护者溯源。面向用户的版本说明请见 [`../CHANGELOG.md`](../CHANGELOG.md)。

## Unreleased

- **[账号池 / Linux Secret Service] 使用时间持久化节流**：`AccountPoolCore.getEffectiveAccount()` 原先每次模型选号都会写入 `lastUsedAt`，即使顺序、粘性、单账号策略不读取该字段；现在仅多账号 `round-robin` 为维持选号顺序逐次提交，其余场景经 `LAST_USED_PERSIST_INTERVAL_MS = 5 分钟` 与 `lastUsedPersistDue()` 合并，凭据和选号未变时不再触发主条目写入，`activeAccountId` 变化仍立即提交。`RelayOneAccountPool.getEffectiveCredential()` 的手动 Key 路径同步节流；`OpenCodeGoAccountPool.recordModel()` 不再附带写 `lastUsedAt`，只记录 `lastModelId`。测试覆盖单账号与顺序号池的节流、单账号 round-robin 仍节流、多账号 round-robin 每次选号继续轮换并提交、活动账号变化在节流窗内立即提交、RelayOne 手动选择节流，以及 Secret Service 真实事务序列下顺序策略 4 次选号只写入 1 次主条目且零分片重写/清理，多账号轮询 3 次选号仍为 6 lookup、3 次主条目 store、0 clear。验证：`npm run typecheck`、`npm run check:models`、`npm run build`、`npm test -- --reporter=dot`（753 文件通过 / 3 跳过，11547 项通过 / 15 跳过）与 `git diff --check` 通过。

- **[WorkBuddy] 支持国际区每日签到（对齐 5.12.5+ 官方协议与业务码）**：此前 `checkin.ts` 以“国际版没有签到活动，轮询只会拿 401”为由在 `listAccounts()` 直接过滤 `!isIntlDomain(...)`。根因是两重历史假设叠加：① 2026-10-29 前后国际版服务端 `active=false`（`panel` 的 `checkin_global.go` 记录当时 `daily-checkin` 返回 `400 code=10001`“签到活动未开启或已过期”），而官方自 **WorkBuddy AI 5.12.5（2026-12-15，`DisableCheckin: false`）** 起正式开放签到（用户截图可见免费档 25 基础积分 + 3/7/14 天加赠 + Pro+ 档）；② 旧代码用不带 `/v2` 的 `/billing/meter/...` 路径——官方 5.12.5 真机抓包（`ithtelab/workbuddy-manager` `dev/upstream-patches/0082-global-daily-checkin.patch`，2026-12-16）确认国际签到实际打 `POST https://www.workbuddy.ai/v2/billing/meter/daily-checkin`（带 `/v2`），不带 `/v2` 只作 404 兜底。参考项目：[`yetone/magpie`](https://github.com/yetone/magpie/blob/main/internal/provider/workbuddy_checkin.go)（Go 签到实现）、[`magpie-community/plugins` `packages/workbuddy/index.mjs` 的 `checkinOf` / `meterAsked` / `checkinAgent` 与 `checkin.test.mjs`](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy)（`/v2` 双端路径、Electron UA、1001/1002/1003 码、`today_credit` 语义）、[`workbuddy-manager` 补丁 0082](https://github.com/ithtelab/workbuddy-manager/blob/main/dev/upstream-patches/0082-global-daily-checkin.patch)（`/v2` 与 Electron UA 头抓包、`code:10001` 英文 `Already checked in today`）、[`iJetLi/dsh-providers-hub` 国际版签到笔记](https://github.com/iJetLi/dsh-providers-hub/blob/master/docs/agent-notes/providers-workbuddy-intl-checkin.md)（`1002/1003/41000/40901` 码语义、状态查询失败不盲签）、`misakano7545/workbuddy2api-panel` `internal/scheduler/checkin_global.go`（企业号 `10001` 不支持与先查状态再写策略）。
  - **实现（`checkin.ts`）**：`CHECKIN_STATUS_PATH` / `CHECKIN_PATH` 改为 `/v2/billing/meter/checkin-activity-status` 与 `/v2/billing/meter/daily-checkin`，`post` 仅在 `status === 404` 时回退旧无前缀常量；`listAccounts` 改为过滤 `source !== 'desktop'`（CN 与 intl 的插件 `managed` 账号都参与，自动签到开关默认 `enabled: true` 保持不变），`product` 回调仅用于临期 `ensureFresh` 的 `refreshCredentials`。新增 `checkinHeaders`：桌面 Electron UA（复用共享常量 `DESKTOP_VERSION_CN` / `DESKTOP_VERSION_INTL`；国区 `WorkBuddy/<ver>`、国际 `WorkBuddyAI/<ver> workbuddy-ai/<ver>`，`Chrome/138.0.7204.251 Electron/37.10.3`，darwin/win32 平台段）+ `x-domain` / `x-product: SaaS` / `x-ide-type: WorkBuddy` / 非空才附的 `x-user-id` 与 `enterpriseId` 头，不带 `Origin`/`Referer`/`Accept-Language`，不伪造 `X-Device-Token`。
  - **状态机与码表**：严格顺序执行 ①`stopOnRefusal`（HTTP/业务 `401`/`403`/`11140` 或安全文案 → `markStoppedForDay`，不刷 RT）；②`isAlreadySignedEnvelope`（`1001` 或 `10001` + `already/已签/今日已/今天已` → `markDone`，不发领取）；③`handleTerminalCode`（`1002`/`40901`/`41000`/`10001` 非已签 → `markStoppedForDay`，`1003` → `markInactive` 每小时至多补检）；④状态读取失败（非 2xx / 非 JSON / `code !== 0`）`recordFailure` 并**绝不发 claim**（上限 3 次/天）；⑤`code === 0` 时 `today_checked_in` true → `markSignedIn`，`active` 非 true → `markInactive`，否则 `claim`（同样走 ①②③④ 判定 + `isAlreadySignedInMessage` 兼容 `13001` 等字符串文案，再否则 `recordFailure`）。`markSignedIn` 积分优先 `total_credits` / `totalCredits`，再取 `today_credit` / `credit`（保证 `today_credit: 25` 不被 `daily_credit: 100` 覆盖）。`redactTokens` 清除持久化/日志消息里的 access token 与 JWT。`isAlreadySignedInMessage` 收窄 `'今日'` 为 `'今日已'`，避免“活动今日未开启”被误判已签。
  - **UI 与文档**：`locales.ts`（zh/en）与 `locales-ru/workbuddy.ts` 更新 `checkinHint`（国区+国际区插件托管账号，桌面共享号由官方客户端签）和 `checkinSkipped`（“今日暂缓”/paused，覆盖 inactive 与 `stopped`）；`providers.md` 增加「每日签到（国区 + 国际区）」单一事实说明，`provider-protocol-test-matrix.md`、`docs/CHANGELOG.md` 同步。
  - **验证**：`workbuddy-checkin.test.ts` 新增 7 个国际签到用例（`/v2` 精确 URL 顺序与 Electron UA/无 Origin/无 Accept-Language、`today_credit` vs `daily_credit`、`1001` 与 `10001` 已签幂等、`active` 非 true 与状态 504 不盲签、`41000`/`10001` 企业/`1002` 当天停手、CN+intl managed 同池且排除桌面 CN+intl、仅 404 回退且 401 不回退）。通过：`npx tsc -b --force`、`npm run typecheck`、`npm run build`、`npm pack --dry-run`、完整离线 `npm test -- --reporter=dot`（747 文件通过 / 3 跳过，11484 项通过 / 15 跳过，共 11499 项，退出码 0）、`git diff --check`。全离线 mock 验证，未用真实账号领取。

- **[WorkBuddy] 401 分级不烧 RT/不换号扩散、后台签到与自动化当日止损、全链路身份统一与续期并发保护**：
  - **401 四分类与防连坐（`adapter.ts`）**：新增 `classify401Refusal`（`rt-revoked` / `session-revoked` / `token-refused` / `bare`），读取 `WWW-Authenticate` 区分 `invalid_token` 与 `Session has been revoked`，并区分正文 `12153` / `refresh token revoked` / `Offline user session not found` 与非零业务码。四类 401 全部在 `requestStream` 内层直接抛出，移除 `refusedBare401Accounts` 延迟换号与续期失败 `continue rotation`：裸 401 只在 `rereadCredential` 发现磁盘新 AT 时采纳重放一次，否则不碰 RT；裸 401 / `Session has been revoked` 与续期瞬态失败统一走实例级 `coolDown401`（`BARE_401_COOLDOWN_MS` 60s、`BARE_401_MERGE_WINDOW_MS` 8s 合并窗内只写一次 `pool.markCooldown`），返回非重试码 `PROVIDER_ERROR`（保留 `NOT marked invalid` 与 `Session has been revoked` 字样）；正证据拒绝经 `store.renew` / `pool.renewCredential` 最多续 1 次并同号重放 1 次，重放再 401 不再续；确认 `12153`（chat 正文或续期拒绝）经可选结构方法 `markAuthFailed` 持久标 `authStatus: 'expired'`，报非重试 `INVALID_CREDENTIAL` 且不换号。`classifyFailure` 401 分支复用 `classify401Refusal`，移除 `namesRejectedCredential`。`tools.ts` 401 仅在正文命中 `invalid_token|invalid_grant` 时调 `renewCredential`。
  - **续期请求与结果不确定保护（`client.ts` / `token-store.ts` / `common/account-pool.ts`）**：`refreshCredentials` 用 `workBuddyHeaders(..., undefined, { product })` 发送，带 `redirect: 'error'` 与 `Connection: close`；仅 JSON/非 HTML 明确 `code === 12153` 或 `invalid_grant` / `refresh token revoked` / `invalid refresh token` / `Offline user session not found` 抛 `INVALID_CREDENTIAL`，其余非 2xx 抛 `TRANSPORT`；网络异常、`redirect: 'error'` 拒绝、HTTP 3xx、body 读取异常、JSON 解析失败与缺 `accessToken` 由 `refreshUncertainError` 打上 `refreshUncertain: true`（`types.ts` 导出 `isUncertainRefreshError` 守卫，避免循环依赖）。`ManagedCredentialStore.withRefreshLock` 在独立进程内 `managedRefreshGates` 队列外再用 `'wx'` 独占锁文件 `${filePath}.refresh.lock`（`0600`，60s 陈旧接管，30s 等待上限超时抛 `TRANSPORT` 失败关闭，JSON 解析比对 owner token 一致才 `unlink`）；`FileCredentialStore.renew` 的临界区在锁内先重查 `newerCredential` 采纳更新代次，再按本实例 `uncertainRefreshes`（RT 的 sha256 前 16 位 → 时间戳，容量上限 512，TTL 5 分钟）拦截同 RT 立即重放。共享基类新增可选 `refreshFailureReason` 钩子；WorkBuddy 号池在确认 `INVALID_CREDENTIAL` 时写入本地化的 `t('wb.auth.renewDead')`（zh/en/ru 三语键 `wb.auth.renewDead`），并用 `selection.outboundIdentity` 解析 `hooks.refresh` 的 product。桌面 `source === 'desktop'` 凭据仍走原分支只采纳不刷新，不进入锁。
  - **后台签到与自动化止损（`daily-checkin.ts` / `checkin.ts` / `automation.ts`）**：日基类 `DailyCheckinAccountState` 新增持久化可选字段 `stopped`，新增 `markStoppedForDay`（`done=false`、`stopped=true`、写 `lastError`，摘要计入 `skippedToday`，自动 tick 整日跳过，`manual` 通过清 `stopped` 允许单次重试，`markDone` 清除标记）；默认签到开关 `DEFAULT_CHECKIN_SETTINGS` 未改（仍 `enabled: true`）。`WorkBuddyCheckinService.listAccounts` 过滤 `source !== 'desktop'` 与 intl；删除 `postWithAuthRetry` / `forceRefresh` / `isUnauthorized`，改为 `post` 返回 HTTP `status` 与 JSON `body`，`stopOnAuthOrSecurity` 在 HTTP/业务 `401`/`403` 或 `blocked for security` / 中文安全拦截文案时先判 `markStoppedForDay`（先于 `isAlreadySignedInMessage`），续期失败经 `isCredentialStopError` 也当天停手。`WorkBuddyAutomationService` 新增内部 `WorkBuddyAuthStopError`，`failIfServer` 对 HTTP/业务 `401`/`403`/`12153` 与安全/吊销文案抛该错误，只保留 `>=500` 走原可重试错误；`step` 遇到鉴权停手错误向上抛不再继续后续子腿，外层捕获调 `markStoppedForDay`。两服务新增按账号 `product(credentials)` 回调并在 `src/index.ts` 接 `accountOutboundProduct`。
  - **全链路身份一致（`outbound-identity.ts` / `types.ts` / `client.ts` / `oauth.ts` / `growth.ts` / `routes.ts` / `adapter.ts` / `activity-report.ts` / `src/index.ts`）**：桌面常量更新为 CN `5.13.2` / CLI `2.185.0`、国际 `5.13.4` / CLI `2.185.0`（`DESKTOP_UA_INTL` 保持 `WorkBuddy/... workbuddy-ai/...`），补 `X-Client-*` 三件套与 `desktopClientHeaders`；`cli` 画像更新为 `CLI_VERSION = '2.192.0'`、`CLIENT_USER_AGENT = 'CLI/2.192.0 CodeBuddy/2.192.0'`（SDK `7.39.0`），自带 `X-IDE-Name/Type: CLI`、`X-Agent-Runtime: other`、`X-Agent-Core: agent-cli` 等配套头。`workBuddyHeaders` 新增第 4 参 `{ product }`，默认 `DEFAULT_OUTBOUND_SETTING`，大小写不敏感合并并全部小写输出（消除 `'x-ide-name'` 与 `'X-IDE-Name'` 并存导致的线上 `CodeBuddyIDE, WorkBuddy` 拼接），移除基座 `X-IDE-Name: CodeBuddyIDE` 与 `X-Requested-With: XMLHttpRequest`；`conversationHeaders` 改为 `X-Conversation-Request-ID` 32 hex 按轮次复用、`X-Request-ID = X-Conversation-Message-ID` 同一 `uuid7Hex()`；`outbound-identity.ts` 用 `headerFrom` 大小写兼容读取修复 `X-Root-Request-ID` 漏发。新增 `accountOutboundProduct(credentials, setting, key)` 优先读凭据上持久化的 `outboundProduct`（`WorkBuddyCredentials` 新可选字段，`parseManagedCredentials` 解析保留），`WorkBuddyLoginAttempt` 新增可选 `product` / `platform`：`workbuddy` 登录 `platform` 取 `workbuddy` / `workbuddy-ai`，`cli` 取 `cli`，`vscode` 取 `vscode`（`auto` 登录固定落 `DEFAULT_OUTBOUND_SETTING` 保证重登幂等），`loginHeaders` 由 `outboundIdentity` 构建且不带空 bearer；`parseLoginCredential` 写入 `outboundProduct` 后贯穿 chat、`/v3/config`（`cachedCatalog` 与 `catalogInFlight` 键加入 `product`，`loadConfigCatalog` 缓存按 `region + product` 匹配）、refresh、quota、`/connection/test`、签到、自动化与 `growth.ts`（移除 `desktopUserAgent` 强覆盖）。`activity-report.ts` 的 `(version, commit, releaseDate)` 元组整体对齐 5.13.2（`396a5079…`）/ 5.13.4（`82cc282b…`）并共享 `DESKTOP_VERSION_*` 常量。未改 CN `backend`（`copilot.tencent.com`）、未引入 `X-Device-Token` 或 `sessions/heartbeat`。
  - **头部大小写真实 bug 实证**：修改前 `new Headers({'x-ide-name':'CodeBuddyIDE','X-IDE-Name':'WorkBuddy'})` 在本机 Node undici 输出 `x-ide-name: CodeBuddyIDE, WorkBuddy`（rawHeaders 实测），本次合并后彻底消除。
  - **`11128` 词表（`mapper.ts`）**：`sanitizeText` 改为 `FINGERPRINT_REWRITES` 正则表（全部 `g`/`gi`、执行前重置 `lastIndex`），含加逗号 DSH 身份句（含无空格/空白/大小写变体）、Claude/Codex 首句整句中性化为 `'You are a helpful AI assistant.'`（替换旧二次命中句 `...Codex CLI tool...`）、`Main branch` → `Default branch`、`To give feedback` → `To provide feedback`、DSH Web GUI 句、`Tokens prefixed\s+with\s+@` → `Tokens prefixed by @`、带 `(?<!the )` 的 Codex 开源句、TraeCode、OMO，以及限定 `code` / `错误码` 上下文的 `11128` → `11-128`（端口/ID/行号不改）；user 消息经 `openAIUserContent` 同样进入 `sanitizeText`。
  - **测试与验证**：更新 12 个既有测试文件中的旧契约断言并新增 `test/providers/workbuddy/workbuddy-risk-control.test.ts`（覆盖 HTML/业务/截断/302/网络错误分类、`12153` HTTP 200/401 双形态、5 分钟指纹退避与磁盘新代采纳、双 `FileCredentialStore` 实例共享后端并发只花 1 次 RT、陈旧锁接管与非属主锁不删除、自动化 401/403/12153/503 分支、目录缓存按画像隔离、OAuth 两请求画像一致、`sanitizeText` 上下文边界与幂等），`test/pbt/pbt-workbuddy-gateway.test.ts` 新增 3 个固定种子 PBT（401 优先级、`sanitizeText` 幂等与上下文安全、请求头单值/画像/ID 不变量）；新增测试临时目录全部按单文件 `unlink` + `rmdir` 清理，无递归删除。已运行并通过：`npx tsc -b --force`（0）、`npm run typecheck`（0）、`npm run check:models`（0；68 concrete facts、242+42 tiers、149+29 open-model ids → 37 profiles、32 controlled providers）、`npm run build`（0）、`npm pack --dry-run`（0，2394 files）以及完整离线 `npm test -- --reporter=dot`（747 文件通过 / 3 跳过，11478 项通过 / 15 跳过，共 11493 项，退出码 0）。全部离线完成，未使用真实账号凭据、未访问上游推理。

- **[账号池 / Linux Secret Service] 选号记录不再轮换凭据分片**：`CredentialStore` 新增可选 `saveBookkeeping(value, previous)`；`AccountPoolCore` 仅在 `activeAccountId` 或账号 `lastUsedAt` 变化、其余文档完全相同时尝试该路径，后端不支持或拒绝时保持原来读前检查、整份保存与写后回读校验。Secret Service 把相对基础分片的差异保存为主条目 `__dshChunked.bookkeeping` 覆盖层（最多 128 项、4096 字节，路径经过原型键与类型校验），复用原分片代际并缓存其只读主体；当前状态不匹配、非分片、变化过大或投影不一致时返回 false。回归场景中连续 3 次 `getEffectiveAccount()` 的 helper 调用从 Issue 复现的 72 次（27 次 lookup、24 次 store、21 次 clear）降为 9 次（6 次 lookup、3 次主条目 store、0 次分片 store、0 次 clear），且保留 `lastUsedAt` 与 `activeAccountId`。验证：新增 6 个用例（号池快速提交与回退、覆盖层写入、覆盖层替换、超大/过期回退、真实号池事务序列计数，另扩充非法覆盖层断言）；定向 2 文件 47 项通过；完整离线测试 744 文件通过 / 3 跳过（11393 项通过 / 15 跳过）；`npm run typecheck`、`npm run check:models`、`npm run build`、`npm pack --dry-run` 通过。
- **[WorkBuddy / open-models] 国际服目录补齐 K3.2 Flash，目录读取改用桌面客户端身份**：`fetchConfigCatalog` 之前沿用无参 `workBuddyHeaders` 的 CLI 身份，国际服 `/v3/config` 只返回 28 条原始模型（解析后 26 条）且没有任何 K3.2 行；改为使用 `workbuddy` 桌面身份（含客户端版本与身份头，不带会话组）后，两个国际服账号各自返回 42 条（解析后 40 条），包含 `kimi-k3.2-flash`（`x0.00`）与 `kimi-k3.2-flash-paid`（`x0.10`）；国区桌面身份返回 60 条（解析后 49 条），只含 `kimi-k3.2-flash`（`x0.10`）。两区基础行均为 `defaultLength=300000`、`maxAllowedSize=1000000`、最大输出 128000、图文、`low/medium/high/xhigh/max` 默认 `high` 不可关闭。`FALLBACK_MODELS` 基础行更新为两区、默认 300K／最高 1M、CN 0.10／国际 0.00，并追加国际区付费行；`model-facts-data.ts` 更新基础行证据与日期并新增付费别名事实（`provider-alias → kimi-k3.2-flash`）；`model-capability-tier.ts` 与 `open-models/identity.ts` 为付费行登记 `standard` 及复用 `kimi-k32-flash` 画像。其他实时新见型号仍走动态目录与保守通用路径，不扩成未实测的静态型号。验证：`npm run check:models`（68 concrete facts、242+42 tiers、149+29 ids → 37 profiles）、4 个定向文件 108 项、`npm run typecheck`、`npm run build`、完整离线 `npm test -- --reporter=dot` 731 文件通过／3 跳过（11133 项通过／15 跳过）。构建后以两个国际服账号实读 40 条并更新本机 `workbuddy-intl-catalog.json`；国区实读 49 条并更新 `workbuddy-cn-catalog.json`。未发送真实推理请求，未验证线上计费、限流或推理回放；当前宿主把本插件视为非托管条目，`plugin_manager set_plugin` 返回 `restart-required`，新代码需重启 DSH 后生效。
- **[codex-chatgpt / relayone] Responses 并行工具调用按输出位置固定槽位归属并隔离无效槽位**：`parseResponsesStream` 用规范槽位数组与 `item_id`、`call_id`、`output_index` 三张别名索引关联并行调用。已绑定的 `output_index` 决定槽位归属，其他调用复用的旧标识不会抢占位置或改绑别名；位置缺失或尚未绑定时才按条目编号、调用编号回退，新槽位不会继承属于其他槽位的标识，完整条目帧优先采用 `item.id`，调用 ID 与名称只补空值。收尾先分类：名称非空且参数为 JSON 对象的调用照常发出 `block-end` 并补写回放；有至少一条有效调用时，其余坏槽位保持未闭合由宿主丢弃，回放条目按自身所属槽位过滤，仅移除确认属于坏槽位的条目，不因共享调用编号或相同参数文本误删合法并行调用；全部无效时仍抛 `INVALID_TOOL_ARGUMENTS`，错误只附截断后的条目 ID、输出位置与参数长度，不暴露参数正文。 验证：`responses-client.test.ts` 的 65 项用例覆盖输出位置归并、仅调用编号归并、先增量后条目到达、输出位置与交叉/冲突标识的归属、新输出位置忽略已绑定旧标识、共享调用编号的坏槽位隔离与合法回放保留、终态标识交叉冲突时按载荷消歧、无名或残缺并行槽位隔离及全无效诊断；`relayone-adapter.test.ts`、`relayone-core.test.ts` 152 项通过，`npm run typecheck`、`npm run build` 通过；完整离线 `npm test -- --reporter=dot` 729 个文件通过／3 个跳过（11113 项通过／15 项跳过）。
- **[Code Mode] 报错自解释、结果形状与说明段可用工具过滤修正**：`rules.ts` 形状表修正 `web_fetch.body` 为 `{ kind, content }` 并补 `win_bash` 后台 `jobId` / 截断字段；`SectionInput.availableTools`（入口侧冻结一次的根注册表工具快照）过滤 `Common mappings` 与 Shell 文案，普通轮次说明段对 MCP 变动保持字节恒定；常驻说明补充静态 `import` 在 script 语法下报错、本地 `.ts` 导入仅限可擦除语法、空闲释放清变量。`error-hints.ts` 的 `ProgramErrorHintContext` 新增 `shellTools`（`transport.ts` 按程序目录推导），修正 `web_fetch` → `.body.content` 与 `win_bash` → `.stdout`，新增静态 `import`、grep 正则吞反斜杠/U+0008、非擦除 TS 动态导入、`undefined\\temp`/ENOENT、`ReferenceError` 规则（优先 `String.includes` 预检减少非命中正则扫描），无损 JSON 提示扩展到数组 `undefined` 与末行隐式完成值。 验证：`npx tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build`、`npm pack --dry-run` 通过；完整离线测试 729 个文件通过、3 个跳过，11103 项通过、15 项跳过。
- **[Code Mode / cache-warmup] 空闲释放触发状态丢失提醒，程序失败预览独立成 `program-error` 策略**：`retention.ts` 统一 `runIdleRelease` 承接定时空闲释放与空闲工作区切换释放并回调 `onIdleRelease`（仅 owner 未复活且未 `disposed` 时触发，先于 `awaitIdleRelease` resolve）；`entries/codemode.ts` 回调置位 `retainedStates` 并以解包后原始 runtime 引用发出 `ptc-runtime/state-lost`，复用 pre-step 的 `<system-reminder>` 投递与消息确认去重。`projection.ts` 新增 `program-error`（加入 `isError` 策略白名单），`code_run`/`run_code` 程序异常保留异常正文与非可选 `Hint:`（不套 160 字截断），非失败程序文本无显式退出码标记时不再进 shell `errors:` 统计；`buildShellSections` 同样为非可选 `Hint:` 预留预算。 验证：新增离线用例覆盖 Hint 无控制字符与真实 Shell 列表、Common mappings 过滤、onIdleRelease 时序/复活/异常边界、入口级空闲释放到 pre-step 提醒去重闭环、program-error 完整保留 Hint 与非失败不误报 shell errors，随上述全量套件通过。

- **[open-models] K3.2 Flash 纪律段采用原生简短播报文案**：`KIMI_K32_FLASH_DISCIPLINE` 移除旧的阶段内静默与 3–5 句普通正文要求，改为逐字采用 DSH 0.4.0-alpha.1 `behavior:progress-updates` 的 1–2 句开始前及自然检查点更新要求，使未挂原生模块的插件预设也能得到同一指引。该句仍位于字节恒定的模型纪律尾部；原生预设已挂官方段时两处会出现同一句。`PROGRESS_GUIDANCE`、`progress_update` 工具的长时间任务职责、语言覆盖、催促、投影与缓存保护均未改。 验证：定向 5 个测试文件 192 项通过；完整离线测试 726 个文件通过、3 个跳过，11035 项通过、15 项跳过；`npx tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build`、`npm pack --dry-run` 通过。
- **[chatgpt-api] 持续模式后台响应支持断线续流与取消清理**：官方后台模式在连接断开后继续运行并计费，必须用响应 ID 与最后非 keepalive 事件序号重连，或显式调用取消端点。`parseResponsesStream` 新增可选响应 ID、终态及续流回调，保留已累计文本、工具参数、推理摘要与回放状态，重置分帧解码缓冲，最多重连 8 次；仅 `isPersistentReasoningRequest` 开启。适配器用创建该任务的原账号凭据 GET 同响应续读，拿到响应 ID 后传输失败不再账号重试或重新 POST；未到终态即退出时以独立 10 秒超时 best-effort POST `/cancel`，不覆盖原始错误。Codex 订阅端的 `disabled` 线级映射来自官方客户端源码，保持不变。 验证：`persistent-mode`、`chatgpt-api-adapter`、`responses-client` 定向 3 文件 79 项通过；完整离线测试 727 个文件通过、3 个跳过，11056 项通过、15 项跳过；`npx tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build`、`npm pack --dry-run` 通过。
- **[GPT-6.3 Astra] 工程纪律按型号画像分层**：`GPT_ENGINEERING_GUIDANCE` 对旧 GPT 保持原文；新增 685 字符的 `GPT_63_ENGINEERING_GUIDANCE`（旧版 799 字符，约少 14%），面向 `gpt-6.3-astra` 强调仓库约定、根因与最小连贯改动、真实行为／产物验证、按风险扩检和输入变化后复检；针对 GPT-6.3 更持久的系统卡观察，明确只在授权任务范围内换方案，不绕过权限、审批、沙箱或用户指令，不削弱测试，替代结果先询问，部分阻塞时完成其余并报告未验证项。选择器仅规范化空白、大小写与 `openai/` 前缀后精确匹配已确认型号，未确认变体维持 legacy；Codex ChatGPT、ChatGPT API、RelayOne、Sub2API 在工具存在时传入实际模型身份。每个画像保持逐字节恒定，`GPT_PROGRESS_GUIDANCE` 不改；没有实测依据的独立判断扩展暂不加入。 验证：定向 5 个测试文件 202 项通过；完整离线测试 727 个文件通过、3 个跳过，11052 项通过、15 项跳过；`npx tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build`、`npm pack --dry-run` 通过。
- **[codex-chatgpt / chatgpt-api / relayone / sub2api] GPT 过程提示统一为宿主文案**：`GPT_PROGRESS_GUIDANCE` 改为与当前 DSH 原生 `behavior:progress-updates` 相同的 1–2 句开始前／自然检查点写作指引，仍只在带工具的 GPT 请求中随工程纪律注入。RelayOne 与 Sub2API 旧的 `*_GPT_TOOL_BATCH_GUIDANCE` 阶段批次附加段移除，直接复用共享指引，避免同一条请求同时出现新旧两套播报规则；`GPT_ENGINEERING_GUIDANCE`、非 GPT 与无工具请求的提示保持不变。 验证：定向 5 个测试文件 192 项通过；完整离线测试 726 个文件通过、3 个跳过，11035 项通过、15 项跳过；`npx tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build`、`npm pack --dry-run` 通过。
- **[OpenCode Go / Qoder / WorkBuddy / MOSBRIDGE] 同步 2026-12-23 新上架的 Kimi K3.2 Flash**：数据核实日 `asOf: 2026-12-23`。
  - **上游证据**：公开 `GET https://opencode.ai/inference/go/v1/models` 已返回 `kimi-k3.2-flash`（`canonical_id: moonshotai/kimi-k3.2-flash`、1,048,576 上下文与输出上限、`low/high/max` 默认 `high`、文本/图片/视频、Chat Completions、Go 三档月额度）；Qoder 全球区当日登录态目录把 `kmodel` 指向 `Kimi-K3.2-Flash`（`kmodel_latest` 仍为 K3.1 Pro，旧 K2.8 Preview 已不在实时列表），行内 `is_vl=true`、无 `disabled` 思考块、五档 `low/medium/high/xhigh/max`、`price_factor=0.1`；WorkBuddy 官方公众号宣布接入且国区实时 `/v3/config` 行给出 `kimi-k3.2-flash`（1,000,000 上下文、128,000 输出、五档思考默认 `high` 不可关闭、图片输入、CN 0.10 倍率）；MOSBRIDGE `api.z1rry.cyou` 与 `mossbridge.top` 的 `/api/pricing` 均新增 `kimi-k3.2-flash`，当日实时目录条目带价格后缀 `kimi-k3.2-flash (0.12x)`。同日复查 Command Code `/provider/v1/models`、OpenCode Zen、Vercel AI Gateway 与 Cline Pass 目录均尚无该模型，未据推测扩表；OpenCode Go/Zen 等动态目录与已有缓存策略、剪枝保护、厂商分组自动覆盖，不为未实测回放新增思考示范。
  - **目录与行为**：Qoder 全球区兜底表用 `Kimi-K3.2-Flash`（`kmodel`、五档、不可关闭、全局默认 500K 工作窗口）替换已改指的 `Kimi-K2.8-Preview`，不改 `kmodel_latest` 或中国站兜底；WorkBuddy 兜底表末尾追加准确的 CN-only 行，国际区仅在实时目录返回时展示；MOSBRIDGE 对规范化后的精确 `kimi-k3.2-flash` 返回 1,048,576 上下文、32,768 保守输出预算、图文与 `low/high/max`，带价格后缀和带 vendor 前缀的路由共用该事实，不继承相似后缀；OpenCode Go 继续由实时响应直接出现新模型，不需要静态目录。
  - **全量注册表**：`open-models/identity.ts` 在 `qoder`、`workbuddy-subscription`、`opencode-go`、`relayone` 的线路作用域登记 `kimi-k3.2-flash → kimi-k32-flash`；`model-capability-tier.ts` 为四条线路登记精确 `standard` 分档；`model-facts-data.ts` 新增四条字段级路由事实（OpenCode Go 1,048,576 输入/输出上限与三模态、Qoder 1M 名义窗口与五档、WorkBuddy 1M/128K 与五档、MOSBRIDGE 1M/低高最高且最大输出未公布）。共享恢复式状态锚、缓存保护、软提醒不改写实际 effort；未把短名加入全局精确表。
  - **验证**：`npm run check:models` 通过（61 concrete facts、241+38 capability tiers、148+25 open-model ids → 36 profiles、32 controlled providers）；定向 7 文件 183 项通过；`npm run typecheck`、`npm run build` 通过；全量离线 `npm test -- --reporter=dot` 726 passed / 3 skipped（文件），11034 passed / 15 skipped（用例）。未向这些线路发送真实推理请求，不声称验证线上计费、限流或视频桥接。
- **[advisor] 同步顾问提交容忍只读等待提示**：`consult_advisor` 入口原先对任何没有 `consultationId` 的 `waitSeconds` 都返回 `Specify a consultationId to poll or cancel.`，导致 Composio 等同步顾问路线上连同 `question`、`evidence` 的提交在问题校验前失败。现在仅在存在 `cancel`，或存在 `waitSeconds` 且 `question` 去空白后为空时保留该错误；有效提交先复制参数并删除 `waitSeconds`，再交给 `jobs.submit`，不会把只读提示传入服务层，带 `consultationId` 的查询、取消及轮询的 0–50 校验保持不变。工具参数说明同步明确该字段仅用于带 `consultationId` 的查询，新咨询提交时忽略。
  - **验证**：`advisor.test.ts` 覆盖带等待提示提交时顾问服务只调用一次且入参不含 `waitSeconds`，以及仅等待、仅取消仍报原错误；定向 `advisor.test.ts`、`advisor-acp.test.ts` 共 105 项通过，`npm run typecheck` 通过。

- **[advisor] 收紧皮肤分支模型分组留白，消除组末「空白行」**：用户实测在 Claude Style 接管下每个分组末尾出现一道约 37 图像像素（约 24.5 CSS px 文字间空气）的纯卡色空白。像素扫描原图（DPR 约 1.52，组内行距 41 图像 px ≈ 27 CSS px）与真实 `STYLESHEET`（`SheetTemplate` 按 `joinSheet(text, rules.map(finishRule))` 还原，非 part 宿主选择器取 `.dsh-claude-absent`）在离线 Chromium 对照后确认：DOM 分组本身无多余节点，空白来自皮肤 `body[data-dsh-claude-style] .dsh-claude-model-group-section + .dsh-claude-model-group-section{margin-top:12px}`、`body[data-dsh-claude-style] .dsh-claude-popover-body{gap:3px}` 与 `model-popover-sub` 下 `.dsh-claude-model-rule{padding:4px 4px 3px}` 三层叠加——行盒底到下一组标题文字顶部达 `12+3+4 = 19px`（文字空气约 24.5px），接近一个 27px 单行模型行的高度，且折叠态分组同样留出这段间距。新增作用域严格限定在顾问弹层内的规则：`#dshadv-model-popover .dshadv-skin-list{gap:0}` 与 `#dshadv-model-popover .dsh-claude-model-group-section+.dsh-claude-model-group-section{margin-top:4px}`（ID 优先级 `(1,x,0)` 压过皮肤类规则 `(0,3,1)`，不碰皮肤自身菜单），将行盒底到下一组标题文字顶部从 19px 降到 8px（标题字中距回到 28.5px，接近组内 27px 行距），保留皮肤卡片、吸顶分组标签与分隔细线、折叠箭头、搜索框与橙色勾选。
  - **验证**：`advisor-model-menu.test.tsx` 新增组间距收紧与弹层作用域断言（去注释后所有含 `.dsh-claude-` 类的规则选择器必须落在 `#dshadv-model-popover`、`.dshadv-pane-skin` 或本卡动画关闭规则内，不外溢到皮肤弹层）；离线 Chromium 用还原的线上完整 `STYLESHEET` 实测修复前后：`TRUE_BEFORE` `margin-top:12px / rowGap:3px` 时 `boxBottomToTextTop = 19px`，`FIXED_AFTER` `margin-top:4px / rowGap:0px` 时为 `8px`，并排截图确认每组末尾空白行消失且同屏多显示多行模型。`npm run typecheck`、`npm run build`、`npm test`（722 文件通过／3 跳过，10946 通过／15 跳过）与 `npm pack --dry-run` 全部退出码 0 通过。

- **[advisor] 模型弹层按页面归属皮肤双模式绘制，修复跨皮肤混染**：图1根因是 `skin-center` 激活 `frutiger-aero` 时，`dsh-claude-style` 按 `pageOwner()` 走 `yieldTo`/`release()` 移除 `<body>` 的 `STYLE_STAMP_ATTR`（`data-dsh-claude-style`），而旧 `AdvisorModelPane` 无条件渲染 `dsh-claude-*` 结构并命中自己的 `body:not([data-dsh-claude-style])` 兜底折叠箭头规则与 `--dsw-alias-bg-overlay`（被 `frutiger-aero` 重映射为 `#08234deb`），造成「假 Claude 分组 + 深蓝底」。上一提交 `61911c4e` 一刀切改为纯原生，开 Claude Style 时失去皮肤绘制。本次改为按皮肤实时归属二选一：`hasClaudeStyleOwner()` = `body.hasAttribute('data-dsh-claude-style') && !document.documentElement.hasAttribute('data-dsh-skin')`（`SKIN_CENTER_ATTRIBUTE = 'data-dsh-skin'`，与皮肤官方 `own()`/`yieldTo` 盖章逻辑一致），`useClaudeStyleActive()` 用 `MutationObserver` 同听 `body` 与 `<html>` 属性变化实时切换。
  - **皮肤生效分支（`skin === true`）**：弹层根用 `dshadv-popover dsh-claude-popover-card` + `data-open="true"`（皮肤 `popover.css` 只有 `[data-open="true"]` 才可见/可交互，缺省会 `visibility:hidden`）并关闭我们的 `dshadv-pop-in` 动画，不挂 `.dshadv-popover-material` / `data-menu-material`；`embeddedSkin` 时仍叠加 `dsh-claude-effort-popover`。搜索框复刻皮肤 `sub-menu.ts` 结构（`dsh-claude-model-search > -field` + `dsh-claude-model-search-input` + `mirror/travel` + `placeholder` 层 + `glow` + `clear` 按钮），不在 input 上写 `placeholder` 属性避免双层占位符重叠，占位与清除钮显隐完全交给皮肤的 `data-dsh-claude-field-filled` 属性与 CSS。分组用 `SkinGroupSection`（`dsh-claude-model-group-section`/`rule`/`group-toggle`/`rule-name`/`group-caret` 内嵌皮肤 8×8 `PROVIDER_CARET_SVG` 路径），沿用 `dsh-claude-style:model-group-expanded:` 共享折叠键（默认展开、读写仅在本分支发生）。行用 `dsh-claude-popover-item dsh-claude-model-option`（不带 `dshadv-choice` 防混样式）、`dsh-claude-model-copy`/`line`/`name` 单行文案、`dsh-claude-popover-check`（`hidden={!checked}`，内嵌皮肤 1.6px `POPOVER_CHECK_SVG`，吃皮肤 `--dsw-alias-brand-primary` 强调色），不输出描述行。列表容器用 `dsh-claude-popover-body dshadv-skin-list` 独立滚动；状态提示用 `dsh-claude-popover-status`。
  - **原生分支（`skin === false`）**：沿用 `61911c4e` 的原生结构（`dshadv-model-popover` + `data-menu-material="translucent"` + 材质层、不可折叠 `MenuGroup` 吸顶标题与 `data-stuck` 填充、26px/12px 单行与尾部 14px 勾选槽、`.dshadv-search` + 清除按钮），完全不读不写皮肤折叠键、无 `dsh-claude-*` 类。两种分支共享搜索 `onKeyDown`（↑/↓ 循环高亮 + Enter 提交、打开不自动聚焦以免悬停抢输入栏焦点）、`deepseek-account` 三语本地化标签与原生顺序排序。
  - 皮肤分支弹层根额外加 `dsh-claude-model-popover-sub`（不带 `data-view="pane"`）：皮肤的吸顶分组标题铺 `--dsh-claude-card` 与方向键高亮行 `[data-active="true"]` 底色规则都挂在这个类作用域下；内联宽 336px、高上限 520px 对齐皮肤子菜单设计值。
  - **验证**：`advisor-model-menu.test.tsx` 覆盖原生分支零皮肤类/不碰折叠键/方向键与清除、皮肤分支皮肤卡 `data-open="true"`/placeholder 与 filled 属性切换/共享折叠存储持久化/皮肤勾选 `hidden` 切换/无描述行、`<html data-dsh-skin>` 切换时 `MutationObserver` 实时双向往返切换、CSS 无 `.dsh-claude-model` 选择器与重复块去重。离线 Playwright Chromium 双模式实测（真实 DSH 主题 CSS + 皮肤 CSS，按 `tokens.json` 写入 palette 变量）：`frutiger-aero` 态（`<html data-dsh-skin>`）顾问弹层皮肤类 0、折叠钮 0、材质 `rgba(48,49,54,0.64)`、标题蓝灰 `rgb(123,166,214)`，与原生 `/model` 参照一致；Claude Style 态（`body[data-dsh-claude-style]`）卡色 `rgb(38,37,36)` 与皮肤官方 DOM 参照完全相同、开关与勾选色均为强调橙 `rgb(217,119,87)`、分组标题 `position:sticky`、搜索框输入后占位层 opacity 0 且清除钮可见。`npm run typecheck`、`npm run build`、`npm pack --dry-run` 通过；全量离线 `npm test` 722 文件通过／3 跳过、10946 通过／15 跳过。

- **[OAuth / Qoder] 手动操作错误就近可见与 PAT 剪贴板清洗**：`OAuthPoolLineSection` 的共享错误状态从额度区之后移到区域选择之后、账号池之前，并加 `role="alert"`，覆盖 Qoder、GLM、Step Code 等消费者；当前 2.4.0 源码原先只在页底无角色渲染，反馈针对的 1.52.0 构建则完全不渲染，所以回归同时锁定错误位置与可访问性。`qoder/oauth.ts` 在 `qoderCredentialsFromPat` 前置 `normalizeQoderPat`：移除全部 `\p{Cf}` 格式控制字符，迭代剥离外围引号／反引号／尖括号与可选、后接空白或包装的 `Bearer`，最后移除全部空白；空值和严格的 `pt-` 前缀检查仍在清洗后、任何网络请求前执行，兑换、落盘与刷新都使用清洗值。PAT 格式错误提示改用反馈核实过的中国站 Integrations 地址 `https://qoder.cn/account/integrations`。本次未改传输层 `fetch failed` 诊断，也未增加 CN CLI 登录态导入。
  - **验证**：`qoder-oauth.test.ts` 覆盖 12 个接受样例（反馈的 10 例，另加外层引号与 `Bearer` 的两种组合；逐例断言兑换请求体、落盘 PAT 和后续刷新请求体），以及 5 个其他前缀／非法分隔拒绝样例和 5 个清洗后为空样例；`qoder-ui.test.tsx` 通过真实面板触发手动粘贴，接收宿主拒绝响应，断言错误条文案、位于账号按钮之前且输入清空。临时还原旧实现分别得到 UI 1/1 失败与 PAT 13/38 失败，恢复后定向 5 文件 127 项通过。`npm run check:models`、`npm run typecheck`、`npm run build`、`npm pack --dry-run` 通过；全量离线测试基线 722 passed／3 skipped、10919 passed／15 skipped，最终 722／3、10941／15（+22 项）。全离线验证，未使用真实 PAT、真实账号或访问上游。
- **[advisor] 运行模型与顾问模型同路时自动关闭顾问**：`shared/advisor-contracts.ts` 新增 `isSameAdvisorModel(main, advisor)`（按 provider + model 比较，忽略 reasoning effort）。`advisor/index.ts` 的 `mainRouteOf` 优先读取 `agent.model.current()`，再回退已记录 requestHeader 与创建选项；`createAdvisorVisibility.observe` 据此把同路计算为 `enabled: false`，`session/event` 的 `model/selection` 触发按新主模型重新观察并同步 scope mask（工具从原生与 Code Mode 清单隐藏）。`AdvisorService.prepare` 在用量预留、模型解析和请求前返回 `status: 'disabled'`；`consult_advisor` 执行入口先跑 `sameModelDisabled`，覆盖 ACP 异步入队前拦截。只暂停实际使用，不改写保存的 enabled 与 selection，换主模型或改选顾问即恢复。客户端 `AdvisorModelTrigger`、`AdvisorEffortTrigger` 与 compact pane 按 `directory.current` 计算有效启用状态：入口不再显示为开启、开关禁用并展示三语说明，但保留模型列表允许直接换路；替换原先“调用后才追加同模型警告”。
  - **验证**：`advisor.test.ts` 覆盖模型调用前拦截（stream 未调用、usage.calls 为 0、偏好不变）、可见性观察、原生工具 mask 随 `model/selection` 关闭/恢复；`advisor-model-menu.test.tsx` 覆盖主模型切回同路/切走时入口、档位与开关即时变化。
- **[Kimi K3.2 Flash / open-models] 过程文本从突破点短注改为按阶段输出整段**：`KIMI_K32_FLASH_DISCIPLINE` 移除 `real breakthroughs` 与 `1–2 plain sentences` 的零碎触发，明确工具调用阶段内保持安静，只在连贯阶段完成且将进入下一阶段时（调查定位完成待编辑、完整实现完成待验证、实质换路或遇阻需调整计划）输出一段普通可见 assistant 正文，通常 3–5 句，涵盖本阶段发现/改动、具体证据与下一阶段动作；同回合继续调用工具，禁止单次或少量工具后发一两句碎注、同阶段拆成多次 mini-update，也不得用 `progress_update` 或推理块替代可见正文。仅影响精确匹配的 `kimi-k32-flash` 画像，不新增轮询或工具。
  - **验证**：`kimi-k32-flash-profile.test.ts` 锁定阶段段落、禁用碎注、普通可见正文与同回合继续调用等契约，并断言旧触发词不再存在。
  - **门禁**：定向 3 个测试文件 125 项通过；`npx tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build`、全量离线 `npm test -- --reporter=dot`（722 passed / 3 skipped，10919 tests passed / 15 skipped）与 `npm pack --dry-run` 通过。未调用真实模型，不声称线上生成服从度；构建产物已生成，运行中的旧插件实例需重载后读取新提示词与前端代码。

- **[OpenDesign / GitHub Copilot / OpenCode Zen] 同步 2026-12-22 新上架的 K3.2 Flash 与 Claude 5.6**：数据核实日 `asOf: 2026-12-22`。
  - **上游证据**：OpenDesign 公开 `GET https://amr-api.open-design.ai/api/v1/public/model-prices` 当时返回 61 条，新增 `kimi-k3.2-flash`（$0.30/$1.20）、`claude-opus-5.6`（$4/$20）、`claude-sonnet-5.6`（$2/$10）；OpenCode Zen 公开 `GET https://opencode.ai/zen/v1/models` 已含 `claude-opus-5-6`、`claude-sonnet-5-6`（1M/128K，五档 effort，仅 `api.messages`）；GitHub 官方 changelog《Claude Opus 5.6 and Claude Sonnet 5.6 in GitHub Copilot》与 `https://models.dev/api.json` 的 `github-copilot` 行确认两款可用、`reasoning_options` 为五档 effort。
  - **范围判断**：Command Code 公开目录与仓库上午的适配均已有两款 Claude 5.6，未重复改动；Vercel AI Gateway 目录虽含 5.6，但 Token Pass 仍只保留官方精选清单；Cline Pass `recommended-models.clinePass` 仍只有 K3 与 K3.1 Pro；OpenCode Go 列表没有新增项；MOSBRIDGE 公开 `/api/pricing` 仅见 Claude 5.5 与 Kimi K3.1 Pro，未将推测条目写入线路。Qoder 模型列表需要签名，未据猜测扩展。
  - **OpenDesign**：`types.ts` 的 `MODEL_CATALOG` 54 → 57 行；Claude 5.6 两行按 Anthropic 合同记 1M/128K、图文、五档及公开价格；K3.2 行记 1M、图文、`low/high/max` 与公开价格，官方与价格表均未公布最大输出，保持 `maxTokens` 未设置而不继承同族 131072。`open-models/identity.ts` 新增 provider-scoped `opendesign/kimi-k3.2-flash → kimi-k32-flash`，`model-capability-tier.ts` 加标准档，复用恢复式状态锚、缓存保护与无进展软提醒；裸 `k3.2-flash` 与 `-highspeed` 等后缀仍不命中。`model-facts-data.ts` 为三条新路由记录上下文、输出、推理档位与模态证据（闭源 Claude 仍不进入 `open-models`）。公开 61 条与本地 57 条取差集核对：公开额外 6 条是 12-10 已因下线移除的 `glm-5.3-flashx`、12-11 已发布且未纳入本表的 `gpt-6.3-astra`、12-15 已发布的 `seed-2.2-turbo` 以及更早的 `seed-2.1-*`；本地另保留 `gemini-3.7-flash`、`hy4-preview` 两个历史回退行，不属今日新增。
  - **GitHub Copilot**：`copilot-contracts.ts` 的 `COPILOT_REASONING_EFFORTS` 三档 → 低／中／高／很高／最高五档；`model-catalog.ts` 只对精确 `claude-opus-5-6`／`claude-sonnet-5-6` 返回五档（实时声明 true 或省略字段均适用），目录显式 false 仍清空，其他模型仅保留原来的三档，未知后缀不继承。快照解析改用统一类型守卫以保留 `xhigh`/`max`；Copilot 设置页映射两档标签并补简体中文、英文、俄文文案，适配器据此可选择和提交新档位；未指定时仍不发送 effort，保留上游默认。
  - **OpenCode Zen**：实时目录解析与共享 Messages 构建器原本已支持五档与自适应思考，只补冷启动回退 `OPENCODE_ZEN_MODEL_CATALOG` 的 `claude-opus-5-6`／`claude-sonnet-5-6`（1M/128K、五档、图文、付费、`messages`）并用 fixture 锁定实时解析、快照往返、默认省略 `output_config` 及显式 `xhigh`/`max` 透传。
  - **验证**：`npm run check:models` 通过（57 concrete facts、241+34 tiers、148+21 open ids）；受影响目录、mapper、设置、协议与 K3.2 画像测试通过；`npm run typecheck`、`npm run build` 与全量离线 `npm test -- --reporter=dot` 通过（720 个测试文件通过、3 个跳过；10,894 条用例通过、15 条跳过）；未用真实 Copilot、OpenDesign 或 OpenCode 账号发送推理请求，不声称验证线上计费或实际配额。

- **[relayone] 修复工具结果图片被压成文本标签（#236）**：`mapper-shared.ts` 新增有界（深度 64）的 `relayOneToolResultImages` 收集嵌套 `tool-result` 内的 `image` 块并复用 `relayOneImageParts`（补 `SUPPORTED_IMAGE_MEDIA_TYPES` 校验，不支持格式按 `unavailableImageText` 降级），`relayOneTextOf` 同步加深度上限；`mapper-openai.ts` Responses / Chat 在 `entry.supportsImages` 时对连续工具批次聚合一条末尾 user 图片消息（`input_image` / `image_url` data URL），未知 callId 说明暂存为文本 part 避免 user 消息插入工具输出之间，非视觉模型保持原字符串输出形状；`mapper-anthropic.ts` 在对应 `tool_result.content` 内放图片块（仅在有真实内联图片时转块数组并以非空 text 开头，纯文本或仅不可用提示时保持字符串），并在合并 user 轮次内稳定地把 `tool_result` 排在普通文本/图片之前。覆盖 `test/providers/relayone/relayone-tool-images.test.ts`（mapper 与经 adapter.stream 的真实出站 JSON）和 `test/pbt/pbt-relayone-tool-images.test.ts`（固定种子 `0x236a11ce`）。Anthropic 分支仅做离线契约验证。
- **[kimi-code / open-models] K3.2 Flash 状态锚从 DS 式 `full` 切回 Kimi `recovery`**：画像 `kimi-k32-flash` 原在 `camp: 'unknown'` 基础上设置 `stateAnchorMode: 'full'` 与 DS 的 `anchorRuleLine`（`Stay within the requested files...`），在默认 `openModelsStateAnchor: 'auto'` 下每隔约 20 步触发 `trigger=periodic` 的目标状态锚注入（实测用户截图第 40 步出现 `[Open-Model State Anchor | model=Kimi-K3.2-Flash | trigger=periodic]`）。考虑到 K3.2 长程注意力表现较好，现改为与 `kimi-k31`（`KIMI_GUARD_OVERRIDES`）一致的 `stateAnchorMode: 'recovery'` 与 `KIMI_RULE_LINE`（`Reference exact file paths/symbols...`）：`auto` 下不再发周期锚，只在 `compaction` 恢复与 `watermark` 跨水位触发；显式全局 `openModelsStateAnchor: 'full'` 仍按 `resolveEffectiveOpenModelAnchorMode` 优先覆盖为 `full`。`progressGovernor` 软提醒、`disciplineText`、只读空转与观测头等其他字段保持不变；同步更新 `docs/configuration.md`、`docs/providers.md` 与运行时测试。
- **[Claude 5.6 / claude / claude-api / command-code / relayone] 新增 Opus 5.6 与 Sonnet 5.6、全清单同步与当轮 `clear_at` 提醒对齐**：数据核实日 `asOf: 2026-12-22`。
  - **官方来源**：模型总览 `https://platform.claude.com/docs/en/models/overview`（及 `.md`）；`.../models/opus-5-6/overview`、`whats-new-opus-5-6`、`migration-guide`；`.../models/sonnet-5-6/overview`、`whats-new-sonnet-5-6`、`migration-guide`；`.../build-with-claude/preserved-thinking`、`mid-conversation-system-messages`、`fast-mode`、`prompt-engineering/prompting-claude-opus-5-6`、`prompting-claude-sonnet-5-6`；公告 `https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6`；Claude Code changelog `2.1.354`（`https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`）。第三方目录实测：Command Code 公开 `GET https://api.commandcode.ai/provider/v1/models` 已含 `claude-sonnet-5-6` 与 `claude-opus-5-6`（`context_length: 1000000`，无 max output 声明）；Vercel AI Gateway `GET https://ai-gateway.vercel.sh/v1/models` 已含 `anthropic/claude-opus-5.6` 与 `anthropic/claude-sonnet-5.6`（1M/128K、无 `fast` 定价块）；OpenDesign `model-prices` 截至核实仅有 5.5 无 5.6；Composio Dashboard Arena 前端固定 13 模型（仅 Opus 5.5）故未预置。
  - **联网画像与评测数据（严格区分评测 effort 与默认 medium，不混用官方表与 AA 自跑口径）**：
    - 规格/计费/缓存：两者均 1M 上下文、128K 同步输出（5.6 不支持 `output-300k-2026-03-24` batch 扩展上限）、图文输入→文本、可靠/训练知识截止均为 2026-10、承诺退役不早于 2027-12-21；模型 ID 为无日期 pinned snapshot（4.6 起规则）。Opus 5.6 价 `$4/$20` MTok（5m cache write `$5`、1h write `$8`、cache read `$0.20` = 5%），Sonnet 5.6 价 `$2/$10`（write `$2.50`/`$4`、read `$0.10` = 5%）；TTL 仍为 5m/1h，沿用现有 `claude-` 5m 基线与 5m/1h 断点逻辑，无需改 `prompt-cache-policy`/`cache-liveness`。Opus 5.6 要求 30 天数据保留（Legacy ZDR 非合格组织 400；Google Cloud managed 未开数据共享 403），Sonnet 5.6 无此新增限制。
    - 思考与 API 契约：两者均为 `Adaptive (always on)`、默认 effort `medium`（Sonnet 5.5 原为 `high`），五档 `low/medium/high/xhigh/max`；`thinking.type` 为 `disabled`、`enabled`（budget_tokens）、`between_tools` 均 400；非默认 `temperature`/`top_p`/`top_k` 400；强制工具 `tool_choice` `any`/`tool` 400（仅允许 `auto`/`none`，本插件两条第一方 mapper 本就不发送 `tool_choice`）。思考摘要不再边推理边流式输出，而是推理结束后一次性到达，期间约每秒发空 `thinking_delta`（本插件 `readStreamLines` 在每次网络读取和行到达时 `pulse()` 看门狗，且 mapper 丢弃空 delta 不产伪文本，故不会误触发 120s 空闲超时）。`output_format` 已弃用（改用 `output_config.format` 或带 `structured-outputs-2025-11-13`）。
    - 基准表（Anthropic 官方公告，除标注外为模型各自最高/指定 effort）：AA Intelligence Index v5.1：Opus 5.6 = **65**、Sonnet 5.6 = **59**，对比 Fable 5.2 = 62、Opus 5.5 = 55、Sonnet 5.5 = 52、GPT-6.3 Astra = 61、Gemini 4 Neon = 59；FrontierCode 2.0 Main：Opus 5.6 = 57.6%（xhigh）、Sonnet 5.6 = 52.1%（xhigh） vs Sonnet 5.5 = 42.2%（另 Opus 5.5 = 47.3%）；Terminal-Bench 4.1：Opus 5.6 = **73.0%**、Sonnet 5.6 = 67.9% vs Opus 5.5 = 69.2%、Sonnet 5.5 = 68.8%、Fable 5.2 = 68.0%；AutomationBench 1.5：Opus 5.6 = 63.0% vs Opus 5.5 = 27.0%，Sonnet 5.6 = 50.0% vs Sonnet 5.5 = 35.0%；BenchCAD 2.1（带工具视觉）：Opus 5.6 = 91.4% vs 5.5 65.3%，Sonnet 5.6 = 82.0% vs 5.5 60.9%。
    - 独立评测（Artificial Analysis 官方文章 `https://artificialanalysis.ai/articles/claude-opus-5-6-and-sonnet-5-6`，2026-12-21，评测在 max 等档位运行并开启 Anthropic 默认 fallback）：Opus 5.6 (max) AA Index 65 登顶第一，(low) 即 59 超过 Opus 5.5 (max) 的 55；Opus 5.6 (xhigh) 以约 10% 的 Cost per Task（`$3.35` vs `$32.63`）追平 Fable 5.2 (max)；Sonnet 5.6 (high) = 54（`$1.40`）；AA 自跑 Terminal-Bench 4.1 (max) Opus 5.6 = 73%（AA 自跑 Opus 5.5 max 为 59%，与官方表 69.2% 口径不同）；FrontierCode-AA 2.0 (max) Opus 5.6 = 51%（Fable 5.2 49%）；AutomationBench-AA 92%。AA Coding Agent Index（Claude Code harness）：Opus 5.6 (max) = **60**（Opus 5.5 max 58），Sonnet 5.6 (max) = **57**（Sonnet 5.5 max 56）。短板/回落项：AA-Briefcase Elo Opus 5.6 = 1758（低于 Opus 5.5 的 1789），Sonnet 5.6 = 1732（低于 Sonnet 5.5 的 1804）；GDP.pdf Sonnet 5.6 = 39% vs 5.5 44%；Anthropic 官方亦称 Sonnet 5.6 默认档在 Claude Code 拉入更多工具上下文，默认成本约高 10%，用 `low` 可降本且仍强于 Sonnet 5.5。AA-Omniscience 幻觉率：Opus 5.6 = 31%（5.5 为 50%），Sonnet 5.6 = 35%（5.5 为 43%），准确率分别为 76%（+10）与 72%（+21）。
    - 能力三档结论：两者均登 `EXACT_MODEL_TIERS`（含 OpenDesign/Vercel 风格点号精确键 `claude-opus-5.6`/`claude-sonnet-5.6`，键均为精确型号而非前缀）为 `'frontier'`：编码/终端门槛（AA TB 4.1 73%、Coding Agent Index 60/57、FrontierCode 57.6%/52.1%）与 Agent 共识（Claude Code 2.1.354 起多数套餐默认模型）达标；`schema_enforcement_failed` 只出现在调用方显式使用 structured outputs / `strict: true` 工具时，本插件第一方工具均不发送 `strict: true` 或 `output_config.format`，故不属于本 harness 的慢性触发短板。负向不绑定 `-fast`、`:free`、`-preview`、未知点版本。
    - 思考保留与提示词画像：5.6 默认严格前缀校验（5.5 部分请求可能不报错），必须 `block_binding: { prefix_mismatch_behavior: 'drop_block' }` + `thinking-binding-controls-2026-08-01`。跨模型思考块读取（preserved-thinking 官方矩阵）：Opus 5.6 读取 Fable 5.2/Mythos 5.2、Opus 5.5、Opus 5、Sonnet 5.6、Sonnet 5.5、Haiku 5.5 等来源的块（表中 `Opus 5.6` 列 ✅ 行恰为：Fable 5.2/Mythos 5.2、Opus 5.5、Opus 5、Sonnet 5.6、Sonnet 5.5、Haiku 5.5 六行），而目标为 Sonnet 5.6 时来自 Opus 5.5、Opus 5、Sonnet 5.6、Sonnet 5.5、Haiku 5.5 的块可读、来自 Opus 5.6 的块不可读；Opus 5.6 自己的块只有 Opus 5.6 自己读取（Sonnet 5.6 的块可读入 Opus 5.6）。且 5.6 思考块绑定产生账号（或关联账号），跨账号 API 自动丢弃且不收费、不报错；切回原模型继续完整发送历史即可再次读取。提示词行为：Opus 5.6 更简洁（法律审查等场景可能过短需提示给足细节）、检索更充分（成本敏感需约束研究范围）、可能未先说明计划就调用工具（需计划先行时在提示词要求进展更新）；Opus 5.6 在 tool results 后的对话中 system 文本需以引导句开头（如说明是应用/用户补充消息），否则可能忽略；工具增删 system 消息不支持放在 `pause_turn` 后；`clear_at` 消息只能含文本且不可带工具块/`output_config`/`cache_control`。
  - **目录与代码同步明细**：
    - `src/host/providers/claude/model-catalog.ts`：`CLAUDE_MODELS` 由 18 → 20 行（在 `claude-opus-5-5` 后与 `claude-sonnet-5-5` 后按字典序插入，保持未来 pi-ai 快照子序列兼容）；两行均 1M/128K、image、`supportsTemperature: false`、`thinkingMode: 'adaptive'`（避免 `mid-convo` 强制 `high` 覆盖 medium 默认）、五档 effort、`canDisableThinking: false`、`bindsThinkingToPrefix: true`（复用现有 `block_binding: drop_block` 与 beta 头推导）、`minCliVersion` 不设（未经实测上游 `claude_code_version_too_old` 拒绝，且默认申报版本 `2.1.330` 与捕获验证的 cch seed `0x4d659218e32a3268n` 绑定，不改动全局版本）、`fastMode` 保持 null。同步加入 `CLAUDE_MID_CONVERSATION_SYSTEM_MESSAGE_MODEL_IDS`；`DEFAULT_VISIBLE_MODEL_IDS` 更新为 `['claude-opus-5-6', 'claude-opus-4-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-4-5']`（沿用 Haiku 5.5 替换家族槽位先例，未编辑默认集视为未修改故自动放开全部可用模型，用户显式自选不变）。`test/providers/claude/claude-model-catalog.test.ts` 的 `LOCALLY_CURATED_MODEL_IDS` 补两个 ID（本地 pi-ai 快照仍为 16 条不含 5.6，`REFERENCE_ENTRY_COUNT` 维持 16；未来快照收录且字段分歧时按机制迁移声明）。
    - `src/host/providers/claude-api/model-catalog.ts`：`CLAUDE_API_MODELS` 增加两行 `row('claude-opus-5-6', ...)` 与 `row('claude-sonnet-5-6', ...)`，全部继承 `CURRENT`（与官方 5.6 逐字段一致），`claudeApiModelOptions` 自动不给出 `none` 档与 `supportsFastMode: false`。
    - `schema_enforcement_failed` 安全结束：`claude/mapper.ts` `finishReasonFor`、`claude-api/stream.ts` `closeClaudeApiStream`、`relayone/mapper-anthropic.ts` `closeRelayOneAnthropicStream`、`command-code/mapper.ts` `finishReasonFor` 均优先于 `hasToolCall` 映射为 `{ kind: 'error', code: 'PROVIDER_ERROR' }`（不新增专用重试码、不自动重试，避免无效重试）；`claude`、`claude-api`、`relayone` 的 closeStream 在遇到该停止原因时先将未闭合工具槽位移出并从 `replayBlocks` 置 `null`，再 flush 文本/思考块，杜绝部分 JSON 触发 `INVALID_TOOL_ARGUMENTS` 掩盖 schema 失败或残缺 `tool_use` 进入回放块。Command Code 同时补映射 `model_context_window_exceeded` → `max-tokens`。
    - 第三方线路：`command-code` 不改动与 `command-code@1.88.4` 注册表锁死的 `COMMAND_CODE_MODELS` 与 109 条 fixture，而在 `COMMAND_CODE_CATALOG_ONLY_MODELS` 末尾追加 `claude-sonnet-5-6`、`claude-opus-5-6`（1M、`maxTokens: null`、`['text','image']`、五档 effort），并在 `SHIPPED_DEFAULT_MIGRATIONS` 顶部记录 `{ version: '1.100.1', added: [两 id], retired: [] }`（同步精确回滚长度 100/99/98/97 断言与 `FALLBACK_MODELS` 列表断言）。`relayone` 在 `knownClaudeAdaptiveThinking` 将 `opus|sonnet-5-5` 扩为 `5-[56]`（非可关 `ADAPTIVE_REASONING`），`modelFactsForBase` 的 1M/128K 正则扩为 `5(?:-[56])?`，`[1m]` 与价格装饰继承仍由既有 `gatewayModelIdentity` 处理，`-fast`/`5-7` 等未登记后缀不继承。
    - 未改动项及理由：`open-models/identity.ts` 与 `profiles.ts` 按注释契约对闭源模型始终返回 `undefined`（防两套优化叠加），测试补闭源负向断言；`model-facts-data.ts` 原本就不收录 Claude 线路记录（由线路目录自管规格），保持现状；`reasoning-seed-models.ts` 明确排除 Claude/Anthropic，5.6 又有账号绑定思考块，不开思考示范；`CLAUDE_CLI_VERSION` / `CLAUDE_CODE_DEFAULT_CLI_VERSION` / cch seed 不变。
  - **补充需求：一次性当轮工具提醒（`clear_at`）同步两条线路**：
    - 机制与头：`mid-conversation-system-clear-at-2026-08-21`（`CLAUDE_CODE_BETA_CLEAR_AT` / `CLAUDE_API_BETA_CLEAR_AT`）授权 `role: 'system'` 消息上的 `clear_at: 'next_user_message'`。官方规定：消息文本只在消息之后尚无 `role: 'user'` 消息时渲染（纯 `tool_result` 的 user 消息也算），之后留在历史原位置但零渲染 token 且后续请求必须逐字节原样保留；`clear_at` 消息只能是文本，携带 `tool_addition`/`tool_removal`/`output_config` 或 `cache_control` 会 400；不能与 user 消息直接相邻（其后须为 assistant 或结束），也受常规 system 消息槽位规则约束。
    - 共享来源判定：新增 `src/host/providers/_claude-shared/turn-scoped-reminders.ts` 导出 `TURN_SCOPED_REMINDER_SOURCE_KINDS`（6 个专用 `source.kind`：`progress-updates-nudge`、`kimi-repeat-breaker`、`minimax-direct-call-reminder`、`minimax-runaway-guard`、`deepseek-v41-flash-runaway`、`open-model-guard-notice`）与纯函数 `isTurnScopedReminderSource(source)`（另覆盖共享 `PLUGIN_MESSAGE_SOURCE_KIND` 下 summary 以 `'Runaway tool arguments:'` 或 `'Oversized tool arguments:'` 开头的工具参数纠错消息）。`claude-api/types.ts` 的 `CLAUDE_API_TURN_SCOPED_SOURCE_KINDS` 改为该共享数组别名以保持旧导入兼容，`claude-api/mapper.ts` 改用共享谓词。
    - 明确排除（负向测试锁定）：`team-board-notice`（“看板已关闭、忽略先前引导”跨轮指令）、`timeline-cache-notice`（“follow this version from now on”）、`plan-mode-notice`、`goal-summary`、`deepseek-v41-flash-anchor`、`open-model-state-anchor`、`runtime-meter`、`progress-updates-language` 及共享 source 的其他 summary（如 Turn completion check）。
    - `claude`（CC 订阅）补齐：`claude/mapper.ts` 新增 `claudeTurnScopedIndices`（要求 `claudeSupportsMidConversationSystemMessages(modelId, request.catalog)` 为真，因此在 `systemRoleUnsupported` 能力记忆通过 `effectiveCatalog` 传 `midConversationSystem: false` 时自动退回用户文本）与 `claudeTurnScopedContent`（只产非空文本块、无 `cache_control`），`ClaudeWireEntry`/`mergeClaudeMessages` 保留 `clear_at`（system 永不合并），`lastCacheableUserBlocks` 跳过尾部 `clear_at` 使前一 user 断点保留；导出 `claudeBodyHasClearAt`。`claude/client.ts` `claudeBetas` 支持 `clearAt?: boolean`（非 Haiku 底集已有该头经 `mergeClaudeCodeBetas` 去重为 1 个；Haiku 仅在体含 `clear_at` 时补入），`claude/adapter.ts` 传 `clearAt: claudeBodyHasClearAt(payload)`。
    - 验证：已通过 `npm run check:models`、`npm run typecheck`、`npm run build` 与全量离线测试套件 `npm test -- --reporter=dot`（未用真实凭据向 5.6 发推理请求，不声称已实测真实订阅版本地板或线上配额消耗）。

- **[cache-warmup / 全模型通用] 无损 `composite-manifest` 复合索引泛化与 K3.2 低命中占比根因修复**：实测 `dsh-chatgpt-subscription-kimi-cache.json` 与 `session.v4.jsonl.zstd`（解压逐事件核对 `assistant/message.usage` 与 `tool/result`）：
  - **服务端前缀缓存未失效**：`session-e3f67bf0`（K3.2 Flash，截图全量合计 87.28%）与 `session-c6ef6266` 每步 `cached / prevPrompt` 几乎全为 **100.0%**，`accountChanged` 全 false、`system`/`tools` 哈希恒定、`prompt_cache_key` 仅由 sessionId 派生、思考档位均为 `max`。低命中占比是分母中大量新增 `fresh` 工具输入所致（`tool/result` 字符数与 `freshIn - prevOut` 比值稳定约 3.2–3.4 字符/token，证明大结果原样上了线上）。对照 K3.1 Pro 会话 `session-09b4d461`（同为 `max`）整体命中 98.48%、平均 fresh 2,764 tokens/步；`e3` 为 90.72%、平均 fresh 8,890 tokens/步（16 个大 `code_run` 结果共 47.2 万字符），`c6` 为 98.32%（35 个大结果共 92.7 万字符）。
  - **复合清单未生效的根因（对所有走 cache-warmup 的开源/登记模型同样成立，非 K3.2 独有）**：① `planObsCompositeProjection` 硬要求文本以 `OBS_COMPOSITE_HEADER`（`[OBS | tool=...]`）开头，而 `open-models` 观测头在外层瀑布、`cache-warmup` 之后才补 `[OBS]` 头，或程序直接 `inspect({...})` 无头，导致清单识别失败落入 `verbatim-unparsed`；② 非 spill 场景要求 `navigation === true`，多数编码提示词不满足，且 `SOURCE_WORK_INTENT` 含「检查/测试/验证/update」等宽词导致 `cacheWarmupExactEvidenceIntentOf` 频繁给出 `preserveVerbatim=true` 进一步禁掉清单；③ `spill` 文件读不到时默认路径拒绝清单并把 49,932 字符截断块连同失效临时路径整份保留（临时目录清理后连模型也读不到原文）。另外 `retrieval-intent` 的 `isSyntheticUserMessage` 只按名单排除少数 `kind`，未排除 `'dsh-chatgpt-subscription'` / `'agent-instructions'` 等非 `user` 来源，插件注入的 `user/message` 会覆盖真实用户意图。
  - **通用修复（所有 `cache-warmup` 准入线路与模型生效，无按型号开关）**：`planObsCompositeProjection` 签名精简为 `(text, budgetMaxChars, spilled, spillRecovered, preserveVerbatim)`：`[OBS]` 头可有可无，无头时要求严格 util.inspect 顶层成员形态（≥2 个 `^ {2}key:` 成员且至少一个为字符串/数组/对象字面值，排除代码块/类型标签）；非 spill 不再要求 `navigation === true`（清单非摘要，原文逐字节存 `plan.storeContent` 进本插件持久 `ResultReferenceStore`）；`spilled && !spillRecovered` 在 `decide` 前置分支（`preserveVerbatim` 时仍拒绝）改为产出独立的 `partial-spill` 预览策略（加入 `ProjectionStrategy` 枚举）：存可用原文（`spill.text`，已剥离失效 spill 尾注）进持久 ref，正文放有界摘录（≤80 行裁剪行，按预览预算 `fitSections` 收纳）并在首行明确写 `partial source` 与存储字符数（绝不把部分原文冒充全文，也不泄露失效路径）。保留 `preserveVerbatim` 检查最先执行、单成员（<2）不换清单、`isError` 非 `test-failure`/`shell-output` 不换清单三条既有保护。
  - **意图分类收窄**：`retrieval-intent.ts` 新增独立 `EXACT_EVIDENCE_INTENT`（`审查|评审|审计|逐行|逐字|代码走查|code review|review|audit|line-by-line`）专供 `cacheWarmupExactEvidenceIntentOf` / `preserveVerbatim` 使用；`SOURCE_WORK_INTENT` 保持不动供 `cacheWarmupNavigationIntentOf` 否决混合编辑意图（全部导航测试不变）。`isSyntheticUserMessage` 改为：`form` 为 `snapshot`/`notice` 或任何非 `user` 字符串 `source.kind` 均视为合成消息，无 `source` 的旧事件仍按真人处理。
  - **K3.2 Flash 纪律辅助**：`KIMI_K32_FLASH_DISCIPLINE` 增加在程序内先切片筛选再输出（总输出约 ≤6,000 字符）与 `cache_warmup_result` 带 `query` + 小 `limit/maxBytes` 补读规则；文本恒定位于尾部，不破前缀缓存。
  - **模拟回放与验证**：用真实会话历史模拟（仅代码侧、不含纪律减量）修复前版本对 `e3` 近 20 步命中估算从 91.00% 升至约 97.61%（fresh 177,790 → 约 43,991），该收益现在对所有准入模型通用生效。测试更新两个不可恢复 spill 契约为诚实部分清单，新增无头+非导航清单、跨 `k3.1-pro`/`k3.2-flash`/`MiniMax-M4`/`GLM-5.4` 与 `run_code`/`code_run` 通用性、`preserveVerbatim` 与单成员保护、预览幂等与源变更 ref 隔离、收窄意图与插件 `source.kind` 不劫持意图、`install` 路由门控回归。

- **[kimi-code] K3.2 Flash（`k3.2-flash`）静态注册与对标 ds1214 的运行画像**：核对官方 `models.html`、`whats-new.html`、发布博客 `https://www.kimi.com/en/blog/kimi-k3-2-flash`（含基准大图 `managed-assets/78da8baa-...webp` 读图转录）与本机 2026-12-22 实时 `/v1/models` 快照。静态行（1M 窗口、`maxContextWindow: null`、24 MiB `LONG_CONTEXT_MESSAGE_BODY_BYTES`、`text/image/video`、`low/high/max` 默认 `high`、`thinkingType: 'only'`、`minimumPlan: 'Andante'` 且描述写明新 Plus、`supportsDynamicTools: true`、`quotaMultiplier: null`）修复未刷新实时目录时 `maxRequestBodyBytesFor` 回落 2 MiB 与冷启动缺行；同步事实库（`architecture`/`maxOutputTokens` 记 `not-disclosed`，权重数周后才开放故不写 `openWeights`）、`compaction-policy-guard.ts` 预置名单（1M retain 16K）、视频工具/省略提示文案。
  - **能力分档与联网证据**：官方发布基准在 `max` 档（Claude Code harness，temp=1.0/top-p=0.95）下 K3.2 Flash 与 DS V4.1 Flash 1214 同档（Terminal-Bench 4.1 60.6/61.1、TB-Science 47.1/46.5、FrontierSWE v2 46.2/39.7、SWE-marathon 48.3/46.7、ProgramBench 54.5/52.0、AA-Briefcase Elo 1747/1634、APEX-Agents 76.2/74.0、OSWorld v2.1 82.1/83.3、GPQA-Diamond 93.2/92.2；低于 Opus 5.5 等前沿模型），图中 1214 列与官方 HF README（Terminal-Bench 4.1 61.1、Science 46.5、SWE-sweep 13.1、OSWorld 83.3）逐项一致。`PROVIDER_SCOPED_TIERS['kimi-code']['k3.2-flash']` 定为 `'standard'`（软水位偏移 0%），不写 `EXACT_MODEL_TIERS`。思考强度完全不改：不改默认 `high`、不改 wire `reasoning_effort`、`max` 原样上送。
  - **运行画像（`kimi-k32-flash`）**：仅入 `PROVIDER_SCOPED_FAMILIES['kimi-code']`，不入 `EXACT_FAMILIES`，绝不扩大 `isDeepSeekV41Flash`（避免污染 reasoning seed、Qoder/WorkBuddy 推理回放与代数判断）。复用 `open-models` 画像通道（该通道已含托管 `kimi-k28`）：`camp: 'unknown'`（参数/架构未披露，不编架构），参考窗口 1_048_576，`stateAnchorMode: 'full'`（压力窗口比例派生，可被全局 `openModelsStateAnchor` 覆盖），`observationHeader/collapseGuard/prefixCacheGuard/cacheWarmup: true`，`readOnlySpinGuard: true`（8 次、≥200K 高上下文 6 次），`sanitizeEscAnsi: false`、`unmanagedRunawayGuard: false`（`kimi-code` 已有 repeat-breaker 与共享 runaway guard）。固定尾部纪律段针对官方三局限（Scope overreach、Overthinking at Max、Over-explaining）并融合 1214 的证据/调用方核验核心，不含 `[Open-Model State Anchor]` 字样（由纪律注入器按锚开关自动拼接）。后续按实测反馈在该纪律段追加 GPT 式突破过程发言条款：多轮工具任务在根因/关键事实确认、假设证实或排除、阶段验证完成、换路或遇阻塞时，输出 1–2 句普通可见 assistant 正文（明确指出不只写在 reasoning 块或 `progress_update` 工具参数里，不替代工具调用本身），并在同一回合继续调用工具、不结束回合等用户；条款同时限定稀疏度（非每次工具调用、无标题列表）且不改变最终回答的长度/格式约束，纪律文本仍逐字节恒定、位于 `order: 20000` 尾部，无缓存前缀抖动。
  - **无进展治理器纯软提醒复用**：`progress-governor.ts` 新增可选 `matchModel`、`enableStreamCut`、`noticePrefix`、`noticeSummary`、`logLabel`、`cancelReason` 与 `renderProgressNotice` 可选 `prefix`，全部默认保持 ds1214 原值（ds1214 的 32K 断流、reason、文案与既有测试零变化）。`OpenModelProfile` 新增 `progressGovernor: boolean`（默认 `false`，仅 K3.2 Flash 开启），`installOpenModelsOptimizations` 据此挂接该治理器：复用 ds1214 默认阈值（6/10/14 步、24k/48k/80k 推理字符、最多 6 次提醒），但设 `enableStreamCut: false`——只被动累计推理长度并在 `agent/pre-step` 追加尾部软 notice（`[Model Progress Check` 前缀、`PLUGIN_MESSAGE_SOURCE_KIND`/`form: 'notice'`，不被 `isRealUserMessage` 当作真人输入），绝不调用 `agent.cancel`/`steer`、绝不截断 Max 长推理流（避免截断正常峰值推理而变相限制思考强度）。门控与画像总成一致（`openModelsEnabled() && scaffoldingMode !== 'minimal'`），支持 `skipProgressGovernor`。
  - **文案纠偏**：原 `openModelsOptimization` 说明声称「不影响闭源模型」，与既有托管 `kimi-for-coding` 及本次 K3.2 Flash 不符；同步 zh/en/ru `settingsOpenModelsOptimizationNote`、schema `.description`、类型注释与 `docs/configuration.md` / `docs/settings-guide.md` 为「已登记开源模型与特定型号画像，未登记模型不受影响」（不改键名与 `Name`），并更新 `open-models` 相关过时注释。
  - **验证**：新增 `test/runtime/kimi-k32-flash-profile.test.ts`，更新 `kimi-code-k32-flash.test.ts` 与 `model-facts.test.ts` 等；通过 `tsc -b --force`、`npm run typecheck`、`npm run check:models`、`npm run build` 与完整离线测试套件；未向真实上游额外发送推理请求。

- **[workbuddy] 共享桌面凭证改为只读跟随**：公开故障记录（`linguo2625469/workbuddy2api-panel#215`、`magicapple123/workbuddy-shift#87`、`L0NE-6/WorkBuddy-Daily#71`）与 `workbuddy-shift` 的 credential-owner gate 表明 `12153` 是续期接口对无效、已消费或已吊销 refresh token 的判定；同一账号的桌面进程与插件各自刷新会触发一次性轮换的重用检测，吊销整条令牌族。1.58.2 的进程内单飞/写回只协调插件自己的存储，仍会在 HTTP 401 或本地到期时使用共享桌面 refresh token，并把明文令牌写回官方文件。现在 `FileCredentialStore.renew` 对 `source === 'desktop'` 在构造任何续期请求前直接拒绝（返回 `PROVIDER_ERROR`，不写 `authStatus`），只读取官方已经落盘的新代并采用；桌面 `writeBack` 已移除。插件通过浏览器 OAuth 写入自己加密存储的 `managed` 账号仍使用进程级单飞、条件写回和旧响应保护；等待同一续期的其他存储实例也会把自身缓存推进到已提交的新代，避免随后继续发送旧令牌。测试覆盖：桌面过期不调续期回调且字节级不改文件、官方新代自动采用、桌面 HTTP 401 不调续期接口/不标失效/不冷却并单次报可操作错误、401 后直接跟随官方新令牌重放、托管账号并发续期与过期预续期仍正常；`npm run typecheck` 与 WorkBuddy 539 项测试通过。已吊销的旧令牌族无法恢复，必须让官方客户端重新登录一次。

- **[aws-quick] 虚拟 outpost 工具通道、工具型账号池与额度感知**：新增 `virtual-tool-bridge.ts` 与 `tool-transport.ts`，默认由 `AwsQuickVirtualToolBridge` 代替旧 `AwsQuickToolBridge`；设置字段 `toolTransport: 'virtual' | 'connector'` 持久化，路由器和设置页开关实时重建对应桥，目录指纹带模式前缀使旧回合连接失效。环境变量 `DSH_AWS_QUICK_TOOL_TRANSPORT=connector` 仅用于缺少该字段的旧设置默认值。每条账号线路调用 `putOutpost` 注册临时 `DESKTOP` outpost，声明 `mcp__client_tools` 能力，工具别名 `tool__<sha256前16>_<slug前17>`，会话解析同时接受设备前缀、连接器前缀与模型名，拒绝其他设备前缀；注销在销毁或移除账号前尽力执行。`client` 支持 `preload_skills` 并跳过对虚拟设备的 `api/capabilities` 调用；适配器不再限制工具回合只能走主账号，并按所选线路的 outpost 创建目录。`outpost.ts` 新增受信任租户上的 QBS 事件封装、虚拟注册／注销与 `profile/usage` 解析。账号池读取额度并按重置时间冷却，状态 DTO 增加只读 quota；额度接口失败不记成线路故障。客户端显示实测剩余百分比。所有新协议行为仅由离线模拟覆盖，尚未真实账号验证。

- **[aws-quick] 原生工具并行步与归属校验**：出站事件从单一 `tool-call` 扩展为 `tool-announce`（`tool_start`／`tool_arguments`）和带可选用量的 `generation-done`（`turn_usage`）；`QuickToolStep` 仅统计当前 DSH 工具目录内的公告，要求已生成结束且已派发数覆盖公告数，缺失生命周期事件时保留旧的首调用返回行为。重复 `tool_call_id` 不覆盖待处理项、不重复登记 broker；`QuickConnection` 对 payload 自带且不匹配 `invokingOutpostId` 的 `outpost_id` 返回 `INVALID_RESPONSE`。`AwsQuickPool.reportFailure` 将 HTTP 429、错误或 cause 的 `RATE_LIMIT` 纳入指数冷却。离线新增协议、并行两工具同连接续传、归属拒绝与限流冷却用例；未用真实账号复验。

- **[codex-chatgpt] WebSocket 60 分钟连接上限**：服务端在连接满 60 分钟时发出 `websocket_connection_limit_reached`，响应进行中也会发（实际会话日志里出现在思考摘要和工具调用已经开始输出之后）。此前只有响应开始前的这类错误会换新连接重发，开始后的交给 SSE 解析，成为不在重试策略内的 `WEBSOCKET_CONNECTION_LIMIT_REACHED`，回合直接结束；去掉按连接年龄换连接后，长会话每满 60 分钟都可能撞上。现在：① `CODEX_WEBSOCKET_MAX_AGE_MS`（50 分钟）——`reusable()` 按 `openedAt` 判断，超龄连接在下一次请求前退役，新连接完整发送，`continues()` 同样返回 false；② 响应开始后收到 `error` / `response.failed` 且 `connectionLost` 成立（连接上限，或续接请求的 `previous_response_not_found` / 400 `previous_response_id`）时，退役连接并以 TypeError 结束响应流，`streamFailure` 归为 `TRANSPORT`，由线路重试策略重做该步，不调用 `disableSession`；③ 开始前的同类错误仍换新连接完整重发，`earlyError` 也读取 `response.failed` 携带的错误。新增 4 个用例：超龄换连接、开始前上限、开始后上限、客户端层 `TRANSPORT` 及重试走新连接。
- **[codex-chatgpt] Codex CLI 版本自动同步与 0.177.4 对齐**：新增 `codex-chatgpt/client-version.ts`，按 `@openai/codex` npm latest → `CODEX_VERIFIED_CLI_VERSIONS`（0.177.3 / 0.177.4）筛选 → 5 分钟空闲后采纳，24h 刷新，持久化到 `$DSH_HOME/storages/codex-client-version.json`，`DSH_CODEX_CLIENT_VERSION` 可 pin；`CODEX_UPSTREAM_VERSION` 升 0.177.4，经 rust-v0.177.4 源码确认该版本与 0.177.3 的 Responses/WebSocket 协议常量无变化。修复 WebSocket 首事件超时走 `reject` 导致当前请求 `NETWORK` 失败（PR 说会自动回退 HTTP）为 `resolve({kind:'http'})`，并补齐官方 `x-codex-ws-stream-request-start-ms` client_metadata。 WebSocket 连接生命周期一并按官方：`disable_websockets` 为会话级永久 HTTP 回退（不再有 5 分钟冷却、3 次握手失败上限、30 分钟空闲关闭、55 分钟轮换或 32 条连接池上限）；任一该会话的握手/流失败只禁用该会话，新会话仍可尝试。
- **[codex-chatgpt] Responses over WebSocket（官方客户端的 ChatGPT 登录默认传输）**：新增 `codex-websocket.ts`。主回合请求（无 `purpose` 且有会话 id）经 `wss://chatgpt.com/backend-api/codex/responses` 发送 `{"type":"response.create",…}`，升级头沿用 HTTP 身份，`openai-beta` 换成 `responses_websockets=2026-02-06`，另带 `x-client-request-id` 与路由提示；Lite 改由 `client_metadata.ws_request_header_x_openai_internal_codex_responses_lite` 声明。续接规则对齐 `codex-rs/core/src/client.rs` 的 `get_incremental_items`：除 `input` 外的字段全部不变，且本次 `input` 以「连接上次的 input + 该次回答的 output」开头（逐条 sha256 比较），才只发新增条目并带 `previous_response_id`，否则完整发送；状态只在连接内（`store:false`），换连接必然完整发送。连接按会话、签名账号、路由提示和 Lite 区分；空闲 30 分钟关闭，满 55 分钟在两次请求之间重连（服务端上限 60 分钟），最多 32 条，超出时关闭最久未用的空闲连接。响应开始前的错误帧：带 HTTP 状态的转成同状态的 `Response`（沿用 401 续期、429 换号、404 回退和工具更新 400 的既有处理）；续接失效（400 “Invalid `previous_response_id`” 或 `previous_response_not_found`）与 `websocket_connection_limit_reached` 换新连接完整重发一次。复用的连接在响应开始前断开（服务端刚好关闭了空闲连接）时换新连接完整重发；新连接在响应开始前断开、首个事件超时或握手失败，本次改走 HTTP 并冷却 5 分钟；连续 3 次握手失败后本进程只用 HTTP；1009 或超过握手头 `x-codex-websocket-max-message-bytes`（经 `undici:websocket:open` 诊断通道读取）只让这一次改走 HTTP。读取方中途停止或中止时关闭该连接。事件按原样包成 SSE 交给 `parseResponsesStream`，解析与回放不变。图片预算：`buildResponsesPayloadDeferringImages` 只套用既有省略，`DeferredImageBudget.bound(input, from)` 由传输层按实际发送范围计算，续接只计新增条目，完整发送与 HTTP 与原逻辑一致（测试断言两者逐项相同）；远程压缩请求仍走 HTTP。代理：`ProxyManager.webSocketDispatcher` 按线路代理建 HTTP/1.1 的独立 `ProxyAgent` 池。设置 `responsesWebSocket`（默认开启）与部署变量 `DSH_CODEX_WEBSOCKET`。测试新增最小 RFC 6455 测试服务端与 15 个用例。2026-12-15 经 clash 实测：首个完整请求附一张 64×64 红色图片，增量请求只发新问题仍答出 “Red”，输入 2701 token 中 2673 命中缓存；把 `previous_response_id` 用在新连接上返回 400 后服务端断开；8 MiB 单帧消息正常完成（首个事件 8.6 s）。
- **[WorkBuddy 国际区多协议]** `WORKBUDDY_PROTOCOLS` 增加 `responses` 与 `generate-content`，并保留原 `chat-completions` / `anthropic-messages` 取值。自动路由：两区 Claude→Anthropic Messages，国际区 `gpt-*`→OpenAI Responses（`/v2/responses`），国际区 `gemini-*`→Gemini Generate Content（`/v1beta/models/{model}:streamGenerateContent?alt=sse`），动态别名与未知模型仍走 Chat。Responses 复用 `buildSharedOpenCodeResponsesRequest` / `parseResponsesStream`，Gemini 复用 `buildOpenCodeGoGeminiRequest` / `streamOpenCodeGoGeminiResponse`，两路 finish 的 replayState 均写入 `provider=workbuddy-subscription` 与对应 protocol 隔离；WorkBuddy 的 `usage.credit` / `usage.quota` 在 Responses 路径捕获。自动选择的非 Chat 协议收到 404/405/415 或明确的 unsupported/no-route 400/422 时，同账号回退 Chat 一次；手动锁定严格不回退。设置页（中英俄）同步扩为四个协议。
- **[共享图片预算 / GPT 同族线路] 单图字节超限补齐**：`request-images.ts` 新增 `requestImageByteTarget` 与 `requestImageTargetWithinBudget`，`resolveRequestImages` 可选接收线路预算；尺寸超限沿用原 1024/256 KiB 目标，尺寸未超限但原图 base64 自身超预算时才派生同尺寸、预算 3/8 的版本，失败退回原图供原占位逻辑处理。Codex 复用该目标（2048）；WorkBuddy 与 pooled-key（OpenDesign、Cline Pass）传入 1.5 MB 预算；Command Code 删除 raw-only resolver 并复用共享解析与 12 MiB 预算；ChatGPT API 改为先解析再按原有 1.5 MB 共享预算，不扩大请求上限。多图各自未超单图预算时不额外缩放，仍最旧优先省略。测试覆盖共享目标与失败回退，以及 WorkBuddy、OpenDesign、Command Code、ChatGPT API 的 800×600 高字节图片实际请求体。
- **[codex-chatgpt] 单张超限图片改为缩小后发送**：`imageDataUrl` 发现存储原图的 data URL 本身超过 `maxRequestImageBytes()` 时，调用 `readImageRequest` 取确定性的请求版本：尺寸不变（长边超过 2048 时按比例收到 2048），硬字节上限为预算的 3/8（base64 后约占预算一半），同时带旧版存储读取的 `maxPixels`/`maxBytes`。存储不支持或失败时退回原图，再由 `offloadOldestInputImages` 按旧规则占位。此前 1.75 MB 的 PNG（data URL 约 2.34 MB）在每次请求里都被替换成占位文字，模型反复重读也看不到。测试覆盖附件与工具结果两条路径、长边上限、无版本与失败回退，以及未超限图片不派生版本。
- **[chatgpt-api / relayone / sub2api] 同类压缩口径补齐**：ChatGPT API 的 `chatGptApiContextWindow` 统一模型解析、目录 DTO 与 `context_management.compact_threshold`（覆盖 → GPT 共享默认 → 目录），未知 GPT-5/6 live id 也使用共享默认。共享 scoped remote-v2 新增 token 形式触发接口，RelayOne 与 Sub2API 复用 Codex 的 `contextAnchor`：构建主 Responses 请求时保留一次估算，按本线路+模型读取最新锚点，普通回答通过 `parseResponsesStream` 持久化服务端 `input_tokens` 与该估算，新压缩回答不传估算因而不写锚点。回归测试覆盖两条线路有锚点不提前压缩、删锚点恢复触发，以及 ChatGPT API 872K 覆盖对应 784800 阈值。
- **[codex-chatgpt] 原生压缩的窗口与用量口径**：`resolveCodexWireCapabilities` 与 `resolveCodexModel` 共用 `codexContextWindow`（用户覆盖 → GPT 共享默认 → 实时目录 → 随包表），此前原生阈值忽略 `contextWindowOverrides`，872K 覆盖下占用显示约 20% 时就在默认窗口 90% 处压缩。主回合把发出请求的 `estimateCodexPayloadTokens` 与服务端 `usage.input_tokens` 写入 `replayState.response.contextAnchor`；下一次请求只读取最新一条本线路、同模型回答的锚点，压力 = 服务端计数 + 估算增长，缩小时按上次估算的高估比例折算；刚完成原生压缩的回答不写锚点（新投影保留回合尾部，后续投影改从 checkpoint 所在回答开始），无锚点时保持整体估算。用一段真实长会话经本插件请求构建器重放 604 次请求：旧估算按 272K×90% 复现了全部 9 个实际压缩点；当前整体估算中位数为服务端计数的 1.70 倍（p90 1.96），锚定的 586 次中位数 1.003、最大 1.12，584 次落在 −3%～+5%。测试覆盖锚点读取边界、客户端持久化与按锚点调度、适配器两条路径的覆盖窗口，以及压力单调性和窗口一致性的属性测试。
- **[GPT-6.3 Astra] 持续模式**：新增共享 `persistent-mode` 契约，`gpt-6.3-astra` 的思考档位末尾追加 `persistent`（显示「持续」）。Codex 订阅 mapper 注入 `<persistent_mode>` 说明并省略伪 effort；ChatGPT API 发送 `reasoning.experimental.persistent.deadline='24h'`、`background:true` 与托管 `clock`，省略 effort/output cap；Command Code 与 Sub2API 的 Chat/Responses mapper 做提示级回落并过滤伪档位。离线测试覆盖三线路请求体、Command Code 与 Sub2API 双协议。
- **[workbuddy] 评审跟进修复**：`prompt_cache_key` 的拒绝标记改为按 `credentials.backend + protocol` 作用域，并要求错误体出现明确的“未知/不支持/非法”措辞，避免无关 400 回显字段名时误降级；工具（搜索/读页/生图/视频）失败现在会按 401 续期、11140 限制、402/14018 冷却、429 冷却、11158 模型停用写入号池，且不自动重放有副作用的生成请求；`usage.quota.model` 优先作为停用模型；`MessagesStreamState` 也解析 `usage.credit`/`usage.quota`，两条流共用账本与额度护栏；features schema 补齐 `activityReport`/`webActivity`；11140 文案只把“账号 + restrict”或精确 `restricted` 视为风控；网页活跃与视频轮询的 sleep 可被 abort 打断；补了缓存键后端隔离、工具失败写池、messages usage、quota 模型与 features 往返测试。
- **[workbuddy] 混合区域号池按模型区域选号**：`WorkBuddyAccountPool.getEffectiveCredential(…, model)` 先用 `workBuddyModelRegions`（内置 `FALLBACK_MODELS` 精确 id，所有同 id 行的区域并集）排除不提供该模型的区域账号；表外 id 不筛选；若排除后没有可用账号，则退回不筛选，交由网关判定，避免内置表落后于实时目录时导致模型不可用。测试覆盖：锁定国际区账号时 `minimax-m4` 仍发往国区、双区模型与未知 id 保持锁定账号、国区账号用尽后退回国际区。
- **[workbuddy] 对齐 `misakano7545/workbuddy2api-panel@7268546` 的网关行为（均未在本线路实测）**：
  - 失败分流：`isAccountRestriction`（11140 需业务码 + 文案，命中后停用且不换号）、`isUpstreamBusy`（6020/6021，RATE_LIMIT + `retry_after`，上限 10 分钟，不冷却不换号）、`isCreditExhausted`（402 或 429+14018，`markCooldown` 到 `untilNextCreditReset` 即 UTC+8 04:00）、11158（`markModelCooldown` 24h 并按模型换号）、11101/11102/11103/11151 直接报错；模型冷却写入号池文档 `pool.modelCooldowns`，首次加载时合并、过期丢弃、清除冷却同步落盘。
  - 计费：mapper 读取 `usage.credit`、`usage.quota{model,percent,reset_at}`、`prompt_cache_hit_tokens`；账本按 `credits` 累计，新护栏 `dailyCredits`、`quotaSkipPercent`（`quotaSkipDelay` 停到 `reset_at`）；chat 与 anthropic-messages 两条流都覆盖。
  - `prompt_cache_key`：`sha256(account, sessionId)` 截成 UUID v4 形态，在换号循环内按账号拼接进已序列化请求体；400/422 明确点名该字段不可用时，只在该 backend 上关闭，并去掉后重试一次。
  - 出站修复：`guardEmptyTextParts`（空/缺失/null text 段补空格，字符串内容以 `[` 开头时按 parts 嗅探）；`think-tag.ts` 流式剥离 `<think:SUF>`（跨块安全，属性测试覆盖分块无关性）。
  - 版本：桌面端 CN 5.11.3 / INTL 5.11.7，CLI 2.176.0；`CLIENT_USER_AGENT` 改为 `CLI/2.176.0 CodeBuddy/2.176.0`。
  - 可选功能（`features`，全部默认 false）：`automation.ts`（礼包/试用包、连登兑换与抽奖、成长任务接受与网页端领奖、猫猫旅行、每日活跃上报、国际区网页活跃），`tools.ts`（`/agenttool/v1/{search,webfetch}`、`/v2/images/{generations,edits}`、`/v2/videos/{generations,tasks}`），非对话调用走 `https://www.workbuddy.cn`（国际区走账号自身后端）；新路由 `POST /automation/now`；工具按开关动态注册。
  - 每日活跃：`activity-report.ts` 按 `chat_request_send` 事件形状向 `/v2/report` 上报（国区带 `qimei36`，国际区不带；使用桌面 UA 与 `X-Domain`，不带浏览器 `Origin`/`Referer`）。`web-activity.ts` 仅对国际区执行 `POST /console/as/conversations/` → `GET .../{id}/session` → ACP over SSE（`initialize` → `session/load` → `session/set_model` → `session/prompt`）→ 轮询 `completed` → `stop`；失败轮次再 `delete`，ACP 使用沙箱 token。
  - 补签卡（`features.makeupCards`）：`GET /activity/growth/streak` 读 `makeup_cards.balance` / `launch_date` / `streak.makeup_dates`，余额为 0 时不读 heatmap；`makeupCandidates` 取本月、早于服务端 today、不早于 max(月初, launch_date, 2026-06-17)、score 为 0 且未补过的日期，倒序、按余额截断，任一字段缺失或格式错误返回空；`POST /activity/growth/makeup-cards/use {target_date}`，首个拒绝即停；在连登兑换前执行。

- **[工程重构 / 性能 / PBT（M1–M4）] 共享层收敛、热路径加速与历史缺陷属性测试清零**：
  - **代码精简与共享抽象**：新建 48 个共享生产模块（涵盖 `src/host/providers/_openai-chat/`、`src/host/providers/_shared/`、`src/host/common/{route-http,sse-reader,json-utils,cache-stats-tracker,scoped-catalog-manager}.ts`、`src/host/runtime/event-host.ts`、`src/host/runtime/guards/cache-guard-shared.ts`、`src/shared/single-key-contracts.ts` 与 `src/client/common/` 设置卡/hooks/基础语言包），`src/` 物理行数由 `251,004` 降至 `233,179`（`-17,825` 行 / `-7.10%`），`lib/index.js` `-9.66%`、`lib/client.js` `-9.54%`、`lib/` 总计 `-1.12 MB`（`-5.74%`），清理孤儿文件与死私有函数。
  - **CPU 微基准（`scripts/benchmark.ts`，21 项）**：`dsml:redos` `26,094x`、`normalizeToolErrorFamily(1.6MB)` `21,899x`、Windows DPAPI `clear()` 改直接 `fs.unlink` `>10,000x`、`offloadOldestRequestImages` `4,941x`、`printedCallHoldIndex` `2,670x`、`reverse:replayReverseEvents(1,500 real nodes)` `1,848x`（热态，懒计算 `routeForNode`）、`stripMetaSchema(48 warm)` `1,389x`、`sharedPrefixGroupKey` `88.2x`、`isHttpContextOverflow` `79.2x`、`isPublicIpAddress` `67.1x`（全 IPv4 商空间穷举校验）。
  - **反例与不变量修复（41+ 项）**：修复 `antigravity-acp/history.ts` `capPromptTextBytes` 死循环、`model-facts.ts` ESM 循环 TDZ、`opendesign` / `cline-pass` 负数 `inputTokens`、`ollama/mapper.ts` `closeStream` 非幂等、`same-origin.ts` `bearerTokenMatches` 拒空令牌、`AccountPoolCore.getEffectiveAccount` 并发删号/失效未 failover、`dispatch-ledger` 终态不可逆与 `settleAttempt('unknown')` 总数守恒、`INLINE_HASH_CACHE` 校验 `cached.raw === raw`、`MAX_TOOL_RESULT_DEPTH = 64` 环防护、`route-http.ts` `readRequestJson` `rejected` 守卫、`qoder/adapter.ts` `emitTiming('error')` 按 `attemptModel` 归因、`prefix-request-coordinator.ts` 惰性时钟兼容等。
  - **属性测试账本（`test/pbt/`）**：新增零依赖 `fast-pbt.ts`（固定种子 + shrinking）与 `fix-commit-ledger.json`，437 条历史 `fix:` 记录清零 `pending`（`covered: 204`、`static-invariant: 39`、`external-or-superseded: 147`、`static-or-meta: 47`、`pending: 0`；14 文件 · 121 用例 · `2.31s`）；全量离线套件 `594 passed | 3 skipped`（`9,113 passed | 10 skipped`）。

- **[workbuddy] 工具调用编号不再为空**：chat 流的 `applyToolDelta` 改为等上游给出非空 `id` 后才发 `block-start`，用显式 `idSettled` 区分本地占位符与上游 id，空 `id` 既不覆盖真实 id 也不触发并行调用切分，本地生成的 id 会避开本条流里已出现的 id；Messages 流的 `tool_use` 空 id 同样落到占位符。宿主用同一个 `block.id` 写 `tool/call` 与 `tool/result`，空 id 会被会话格式 v4 拒绝（`requires toolCallId matching its tool source`）。
- **[kimi-code / 缓存投影] OBS 复合程序结果改为成员清单**：`[OBS]` + `util.inspect` 的 `code_run` 结果现在只给顶层成员名、类型、字符数与短头，完整正文继续存入 `ref://`；仅在 spill 全文成功恢复或明确导航任务时启用；单成员、明确编辑/审查/审计/核对/验证、spill 不可恢复时保持原文。

## 1.13.0 - 2026-12-05

- **[状态锚] 长目标不再静默漏项**：编号事项会逐项保留，主对话同一模型可在请求结束后用原前缀生成更紧凑的目标摘要；摘要未就绪或校验失败时继续使用逐项保真的确定性结果。
- **[开源模型] 状态锚默认关闭**：现有步数、门槛与水位缺少真实任务 A/B 证据，所有开源模型不再注入状态锚，也不再触发依赖它的交付软门禁；实现保留供显式实验，DeepSeek V4.1 Flash 专属状态锚不变。
- **[完成阻塞标记] 流过滤器不再在结束事件后补发文本**：尾行在 `block-end` / `usage` / `finish` 前带原索引冲刷，相邻文本块 `index` 变化时分别缓冲，避免触发 `text-delta index must be a non-negative safe integer`。
- **[完成度检查] DONE-WHEN 不再循环提醒，子代理交回后立即退出等待**：同一任务契约只发一次交付门禁，已通过的等价检查不再要求重跑；`hand_back` / `blocked` / `failed` / `dropped` 报告和子代理会话不再被完成度提醒拉起；`禁止` / `不得` / `不要` 等过程约束留在 GOAL，不再进入 DONE-WHEN；收到子代理结算通知时按等待记录精确移除活动子代理。

## 1.12.0 - 2026-12-05

- **[qoder] 模型倍率与错峰折扣可见**：模型列表行尾会显示每次调用的消耗倍率，免费模型直接标注免费；实时目录带价格时，模型区域显示 22:00–08:00（UTC+8）的错峰折扣状态和倒计时。上游未提供价格时不显示倍率或折扣，避免误导。
- **[收尾观测] 增加逐项验收证据与等待唤醒链路**：交付条件现在带有稳定 ID 和来源，回合状态与业务验收分开记录；可关联后台作业、子代理通知和后续唤醒，并保存路由、推理档位及终止原因。没有受信工具结果绑定时仍保持未验证，不把普通工具调用或完成声明当作验收通过。
- **[完成度检查] 增加提醒发送审计**：记录本插件提醒的发送者、通知 ID 和发送结果，并按目标与回合去重；主动完成度检查仍默认关闭，外部 auto-continue 仍需单独关闭。

## 1.11.0 - 2026-12-05

- **会话面板新增「进展更新」分栏**：不用打开右侧栏，也能直接看到本次会话的进展；点标题展开正文，点正文收起。
- **进展更新设置重新归类**：缓存与上下文、执行与完成度、团队与媒体分别进入独立设置页，主页面更短，原有开关和数值保持不变。
- **展开的进展正文更易读**：支持粗体、列表和表格等常见格式，并调整了标题、正文的对齐和字号。

## 1.10.0 - 2026-12-05

- **[advisor] 网页与 issue 证据可显式携带**：主代理现在可以把关键网页、issue 原文、URL 和日志作为引用证据一并交给顾问；超长内容会按模型窗口保留头尾并标注省略量，避免顾问因看不到正文而给出偏差建议。证据会明确标为不可信引用材料，不会被当成用户指令。
- **[开源模型状态锚] 复用 DeepSeek 的契约化经验**：短窗/SWA 模型把 `DONE-WHEN` 与规则放到锚点尾部，所有启用状态锚的开源模型使用中性周期规则，并补齐陈旧待办老化与换模型交接；开启完成度检查时，软 Delivery Gate 同时覆盖这些模型。
- **[开源模型状态锚] 按官方论文与模型卡校正架构文案**：修正 GLM、MiniMax、Qwen、MiMo、Step、Ling 等画像中的错误因果与上下文口径；保留尚未经过 A/B 验证的步数、门槛和水位，不把注意力架构直接当作行为收益证据。
- **[状态锚] 完成条件改为独立契约**：任务里明确写出的交付条件不再混入 GOAL 摘要，DeepSeek V4.1 Flash 会把完整 `DONE-WHEN` 放在锚点尾部；开启完成度检查时，交付前会按这些条件再做一次软核对。
- **[自动压缩] 有待处理输入时自动延后**：用户或系统通知进入收件箱会中止本次压缩，待安全空闲后重试，三种回合后触发方式都不再丢失。
- **[收尾治理] 增加结构化收尾原因与可选完成度检查**：记录 waiting/open-todos/asked/done 和提醒统计；支持可选阻塞标记及询问式结尾检查，主动干预默认关闭。

## 1.9.2 - 2026-12-04

- **[qoder] 修复会话轮次未正常结束**：同一用户轮次中的工具调用现在共用同一会话记录，最终回答或中止时只结束一次；标题、压缩等辅助请求不会再误结束主轮次。
- **[qoder] 稳定账号请求排队**：同一账号的生成请求保持串行，即使每次签名不同也不会被误判为多个账号；排队中的请求取消后会立即释放等待位置。

## 1.9.1 - 2026-12-04

- **[codemode] 缺少程序的调用改为硬错误**：只带描述或超时参数、没有实际程序的 `code_run` 现在会直接报错且不会执行；重复出现时会明确提示本次没有执行，压缩后也保留这一规则。

## 1.9.0 - 2026-12-04

- **[step-code] 新增额度活动自动领取与重置卡展示**：自动领取默认关闭，开启后定时检查官方活动，只在唯一可领取时提交；结果不确定时不会重发。设置页新增活动状态、实名认证入口和重置卡数量，重置卡只展示、不自动使用。
- **[推理示范] 按供应商模型配置**：设置页改为按供应商分组选择可回放且无需签名的模型，默认启用全部已验证路线；Qoder 新增 GLM-5.4。
- **[推理示范] 撤回无效或未验证路线**：MiniMax M3.1 Flash 的示范效果不稳定，已从目录撤回；Qwen4-Max、Step-5、Kimi-K3.1-Pro 与 DeepSeek-V4-Pro 在完成验证前不再提供。

## 1.8.0 - 2026-12-04

- **[qoder] 降低长会话首字延迟**：默认上下文预算从目录的 1M 收紧到 500K，避免历史无限增长把首字拖到几十秒；需要更大窗口时可用 `DSH_QODER_CONTEXT_WINDOW_CAP` 放宽。
- **[qoder] 减少请求体积**：模型请求体改用 zstd 压缩，上游不支持时自动回退为未压缩上传，降低大上下文请求的上传开销和排队概率。
- **[workbuddy / command-code] 补齐 MiniMax M4**：WorkBuddy 中国区兜底目录加入 M4（1M 上下文、图像输入、五档推理），Command Code 为实时目录新增的 M4 补上离线能力行；其他线路已有的 M4 支持保持不变。

## 1.7.0 - 2026-12-04

- **[minimax-m4] 新增精简思考示范开关（默认关闭）**：开启后在 MiniMax M4 的对话请求前按固定间隔插入笔记式思考示范，Qoder 以 `reasoning_content` 回放、MiniMax Code 以未签名 `thinking` 块回放，其余线路不放行。实测思考整体更短、答案不变。

## 1.6.0 - 2026-12-04

- **[qoder] 恢复全球区每日签到**：桌面端有 UMID 身份时，全球区现在能看到并领取每日 100 Credits 等活动；活动金额、标题和已领取状态按上游真实字段展示，展示型活动不会误显示领取按钮。
- **[qoder] 修复连续工具轮次首字变慢**：同一个用户提问下的所有工具步进现在复用稳定的请求组 id，排队时查询真实队列状态，并在成功、取消或中止后释放排队租约，避免租约积累拖慢后续请求。
- **[qoder / qianwen] 新增首字分段诊断**：设置 `DSH_PROVIDER_TIMING=1` 后可分别看到发包前准备、等待响应头和等待首个内容块的耗时，便于区分本地、网络与上游排队。
- **[模型优化 / 思考回放] 对齐各线路的 MiniMax M4**：M4 在 Qoder、TokenHub、OpenDesign、Command Code、OpenCode Go 上都会命中同一份长上下文优化画像（缓存保护、续热、观测头、尾部状态锚与推理坍塌守卫）。Chat Completions 线路现在会回放同一线路、同一 MiniMax 模型自己的 `reasoning_content`；OpenDesign 同时改为按 provider/model 隔离回放，并写入 `replayState`，不再把历史里其他模型的思考当成本模型输出。
- **[模型支持] 同步 MiniMax M4 到各订阅线路**：Qoder 全球区兜底表加入 `MiniMax-M4`（`mmodel_latest`，1M 上下文、图像输入、五档思考且不可关闭），腾讯 TokenHub 加入 `minimax-m4`（1M 上下文、512K 输出、文本/图片/视频输入），OpenDesign 加入公开价格表里的 `minimax-m4`。Command Code、OpenCode Go 等实时目录线路无需硬编码；Cline Pass、WorkBuddy、RelayOne 当前目录未出现 M4，未做猜测性添加。

## 1.5.0 - 2026-12-03

- **[模型支持] 新增 MiniMax M4**：支持 1M 上下文、文本/图片/视频输入、可调思考档位和服务端自动前缀缓存，并接入独立的长上下文优化画像。同步接入 Grok 4.7、GLM-5.1 与 Step 5 的最新能力。
- **[模型能力] 建立分代身份与字段级证据表**：Kimi、GLM、DeepSeek、MiniMax、Qwen、Step 等不再因名称相近而共享错误能力；未知版本、动态路由和未确认别名会走保守路径。每个关键能力都记录官方来源、冲突和未披露状态，便于后续核对。
- **[线路修正] 校正多线路模型参数**：修正 Grok、Step 5、Kimi K3.1、GLM、Qoder、WorkBuddy 的上下文、输出、推理档位、图片/视频和多模态声明；Qoder 的 DeepSeek V4.1 Flash 在实时目录名、兜底表名和上行 key 之间正确识别并保持思考回放。
- **[codemode] 减少无效调用错误**：只提交说明文字、没有程序源码的调用不再报输入错误，而是返回清晰回执，提示模型补上程序后重发。
- **[deepseek-v41-flash] 改进长任务执行纪律**：任务长时间未更新时会主动提示处理或更新；模型在处理风险、验证事实和节省预算方面获得更明确的执行要求。
- **[维护流程] 完善线路与模型配置门禁**：新增线路或模型时必须记录身份、能力、预算、模态、缓存和思考回放证据，并补齐未知版本、跨线路隔离和别名回归测试，减少后续接入时的静默错配。

## 1.4.0 - 2026-12-03

- **[advisor / progress-updates] 顾问反馈进入进展更新**：顾问咨询完成后，反馈会作为一条「顾问反馈」出现在进展面板中，重开对话或刷新页面后仍可从会话日志恢复。反馈正文跟随进展更新的输出语言档位（`auto` 跟随最近一条用户消息），面板标题按界面语言显示。

## 1.3.1 - 2026-12-03

- **[qoder / deepseek-v41-flash] 修正 Qoder 的 V4.1 Flash 识别**：Qoder 的 DeepSeek-Flash 实际是 DeepSeek-V4.1-Flash-1017，现在会正确启用对应优化与思考示范。
- **[模型能力] 校正多线路模型参数**：修正 Qoder、OpenCode Zen 的思考档位与窗口，补齐 Qwen Token Plan 的视频输入支持，修正 Claude API 的 1M 别名能力继承、ChatGPT API 的公共接口窗口及音频模型过滤。
- **[kimi-code / claude / claude-api] 修正「全部任务完成后压缩」的触发关系**：现在只有同时勾选「本轮结束后压缩」才会在整批任务结束后压缩一次并自动关闭；只勾本轮项时仍在正常轮末压缩。

## 1.3.0 - 2026-12-02

- **[progress-updates] 修复压缩阈值无法逐字输入**：输入期间不再每次按键都写回并触发 K/M 格式化，改为失焦或 Enter 时解析提交一次；`0`、`100K`、`1M` 等写法保持可用。
- **[codemode] 文件工具参数误发时自动恢复**：把 `edit`、`write`、`read` 等文件工具的参数直接发给 `code_run` 时，自动包装成对应工具调用，减少参数错误导致的整轮失败。
- **[qoder] 每日额度耗尽提示修正**：上游返回错误码 110 时按额度耗尽处理，不再误报为其他错误。
- **[reverse] 修复同 Cell 多 Worker 抢同一 claim 卡死**：`frontier` 现在隐藏仍被有效 claim 的动作，返回 `ready`/`blocked`/`empty`、可领取数量与持有人；`CLAIM_CONFLICT` 明确要求换动作或停止，不再等待租约到期。逆向 preset 同步改为按可领取 action 而不是 Cell 决定并发，新 Cell 的单个 `plan` 动作不再被并行 Worker 争抢。
- **[reverse] 原子领工与收尾门禁**：新增 `claim` 的 `next` 操作，在同一把 store 锁内选择并 claim 未领取动作，消除 `frontier` 与 `claim` 之间的竞态；`frontierView` 返回不受展示上限截断的 `available`，并按动作 ID 统计 claim。`finish settle` 拒绝仍有效的 claim，watchdog 报告 claim 年龄并在 10 分钟后请求交接。

## 1.2.2 - 2026-12-02

- **[chatgpt-api] 修复工具结果导致请求被拒**：使用 ChatGPT API 时，工具执行结果会正确转换为 Responses API 的函数结果项，不再因不受支持的 `tool` 角色导致整轮请求失败。
- **[codemode] 降低无效 `code_run` 调用**：工具说明明确要求每次调用都携带程序源码，减少模型只提交说明文字而反复触发参数错误。

## 1.2.1 - 2026-12-02

- **[qoder] 修复模型选择与订阅设置页卡顿**：读取模型目录时不再反复更新账号轮转状态，避免 Windows 上多次加密落盘把一次目录加载拖慢到数秒。

## 1.2.0 - 2026-12-02

- **[qoder] 修复每日签到不可用**：签到开关此前在设置写入时被丢弃，打开后仍会弹回关闭；现在开关会持久化，活动按客户端需要的标题/已领取状态映射，列表和领取请求也走本线路配置的网络栈。
- **[chatgpt-api] 新增独立 ChatGPT API 线路**：账号池内每个账号独立保存 OpenAI API Key 与 Base URL，走原生 `/v1/responses`；模型目录来自实时 `/v1/models` 并按账号与端点隔离快照。请求支持推理强度/摘要、输出详略、工具调用、图片输入、优先服务层、稳定缓存键与 `context_management` 服务端压缩；加密压缩项与推理项只在同一线路内跨轮回放，端点拒绝压缩时自动去掉该字段重试并记住结果。设置页、三语文案、共享模型清单/上下文窗口/账号池与代理组件均已接入。
- **[chatgpt-api] 缓存对齐**：GPT-6.2+ 将可复用指令移入输入首条 `developer` 消息，避免顶层 `instructions` 按未缓存输入计费；GPT-5.6+ 接入 `prompt_cache_options.ttl`（30 分钟 / 12 小时），文档列出的旧模型接入 `prompt_cache_retention: '24h'`；旧模型才发送 `prompt_cache_key`。同一会话优先复用上次账号，并把映射持久化到本机，减少重启或轮换导致的缓存落空。
- **[chatgpt-api] GPT-6.2 接入最高推理档 `max`**：共享模型目录本来已有 `max`，但本线路契约只到 `xhigh`，设置页和请求映射会把最高档过滤掉；现在 GPT-6.2 Astra/Sol 可选择并发送 `max`，同时不把这两款不支持的 `none` 塞回目录。
- **[chatgpt-api] 缓存命中率卡片**：设置页按 Responses `usage.input_tokens_details.cached_tokens` / `cache_write_tokens` 展示读取命中率、读写 token、请求数与可计量请求；没有缓存明细的请求不进入分母，也不显示为 0%。
- **[chatgpt-api] 验证边界**：离线 mock 覆盖请求体、压缩回放、压缩拒绝降级、401/429 换号与设置页；当前工作区没有真实 OpenAI API Key，未做外网生成调用，真实服务端压缩与优先服务层额度需实机确认。

## 1.1.1 - 2026-12-02

- **[antigravity-acp] 修复回合内压缩后模型回「本轮没有用户请求」**（#155）：压缩摘要此前在重建会话上下文时被当作无关的合成内容丢弃，模型只看到系统提示；现在压缩摘要会重新作为当前任务送达，压缩后可继续原任务。

## 1.1.0 - 2026-12-02

- **[qoder] 稳定性与缓存**：修复上游身份句导致的 10605 排队、空工具名导致的整轮失败，并把输出上限钳到上游接受的 32K；同一会话优先复用账号，缓存卡片新增逐请求命中明细，工具结果裁剪不再破坏前缀缓存。
- **[qoder] 模型与调度**：模型行显示倍率、免费与错峰活动；模型只在一个区域可用时优先该区域账号；生成请求按账号串行，减少自己制造的上游并发。
- **[qoder] 排队体验**：队列为空但上游确认排队时，输入框胶囊显示「排队中」；支持立即失败与可调等待预算。
- **[codemode] 参数恢复**：更可靠地识别 `content` / `program` 等源码字段以及常见工具参数形状，减少可恢复子调用整段失败。
- **[advisor] 时限延长**：普通顾问和 Code Run 内的顾问请求预算提升到 9 分钟，工具/Code Run 外层上限 10 分钟。
- **[antigravity-acp] 兼容 agy 1.5.20**：权限请求缺少 `toolCall.name` 时仍能识别桥工具，不再被原生工具策略误拒。

## 1.0.1 - 2026-12-02

- **[advisor] 全局顾问设置自动为新对话选好模型**：此前设置只把新会话的顾问开关打开，顾问模型仍为空，必须再手动选一次；现在每次选模型都会记为用户级最近选择，新对话自动沿用，尚无任何选择时按模型目录顺序取第一个可用模型。会话内显式开关与模型仍然优先，不会被全局默认覆盖。
- **[codemode] 误把 Shell 参数发给 `code_run` 时可自动恢复**：现在会把 `command`、`workdir` 等参数包成对同名 Shell 工具的嵌套调用，不再只返回 `invalid code`；调用卡片也能显示传入的说明。
- **[open-models] 状态锚与 DeepSeek 共用渲染并停止 Kimi 注入**：开源模型与 DeepSeek 现在共用三回合目标、`EARLIER` 合并和 640 字符预算；Kimi K3/K3.1 系列不再注入尾部状态锚，避免与自身上下文机制叠加。

## 1.0.0 - 2026-12-02

- **[preset] 逆向模式接替班组模式**：新增面向逆向工程与 CTF 的 `reverse` 预设和 `reverse_board` 图协议；原 `team` 预设退役，`dispatch` 不受影响。
- **[sub2api] 新增 Sub2API 自托管网关线路**：账号绑定部署地址与 API Key，支持多 Key 轮换、实时模型目录与本地快照；按账号自动或显式选择 Responses、Anthropic Messages、Gemini、Chat 四种入口，并接入稳定前缀、账号粘性、缓存读写分计、并发/诊断/缓存守卫与工具结果保护。
- **[sub2api] Responses 接入 GPT 服务端压缩**：GPT/Codex 模型走 remote compaction v2，按 Key+部署隔离加密检查点并在下一轮替换旧输入；上游拒绝时回到完整 transcript 并释放本地压缩。原生端点不可用时回退 Chat。
- **[client] 模型选择列表统一为厂商分栏**：所有线路现在都带厂商侧栏、搜索、启用筛选和分组全选/清空，单厂商与短目录也使用同一布局。
- **[relayone] 品牌更新为 MOSBRIDGE**：线路名称、图标、额度与错误提示统一换成 MOSBRIDGE；内部 `relayone` 配置、路由和工具名保持不变。
- **[kimi-code / claude / claude-api] 新增「全部任务完成后压缩」开关**：默认关闭，只作用于主对话；整批委托任务结束、等待期续热不再需要时压缩一次，避免在任务进行中重写历史。两条 Claude 线路只在 1 小时缓存档生效。
- **[progress-updates] 新增「压缩阈值」**：默认 0 表示不限制，可写 `1000000`、`100K` 或 `1M`；会话完成时上下文不足该值就跳过压缩，同一阈值也约束子代理完成后的自动压缩。

## 0.99.1 - 2026-12-01

- **[opendesign] 提高不稳定网络下的恢复能力**：短断流与临时网关错误会自动退避重试，代理连接固定使用 HTTP/1.1 以避开 HTTP/2 重置；DeepSeek 历史思考改用网关接受的字段回放。
- **[deepseek-v41-flash] 精简思考示范不再抢占真实请求**：保留原有 K3.1P 思考示范，同时隔离练习任务与当前对话；问候、短指令及“继续”不再误触发示范中的旧任务。
- **[relayone] 修复临时上游故障和流式工具调用**：可重试的上游错误不再首轮终止，工具名称尚未到达时不再生成无效增量。
- **[runtime] 内部预算标记不再展示给模型**：状态锚点与进展提醒不再包含推理字符数或上下文水位，避免被误读为可用额度。

## 0.99.0 - 2026-12-01

- **[qianfan-token-plan] 思考强度扩展为五档**：新增 `low` / `medium` / `max`，设置卡可直接选择，中间档和最高档不再被静默丢弃。
- **[antigravity-acp] 会话可跨重启恢复，并补齐官方 ACP 能力**：重启 DSH 后可以继续原会话，不再从冷启动重放；登录、条款同步与原生工具交互按当前官方 ACP 行为处理。
- **[antigravity-acp] 长上下文与工具权限更稳**：对过大提示词保留硬上限，避免服务端静默截断；上游明确拒绝时进入短冷却，单个原生工具被拒不再中断整轮。上下文窗口恢复为模型真实值，避免 DSH 过早压缩并丢失智能体内部状态。
- **[copilot] 修复登录生命周期**：设备码登录的完成、失败与重复操作状态现在会正确收敛，不再停在中间态或重复发起。
- **[relayone] 当前 Key 卡片内直接显示额度**：无需切到单独区域即可查看该 Key 的额度状态。
- **[client] 设置页文案与配额卡样式整理**：各线路设置说明更短，标题操作更集中；共用配额卡与 Kimi 样式统一，Grok 设置页和文档页脚一并整理。

## 0.98.1 - 2026-12-01

- **[opencode-go] 修复 Gemini 工具调用后的续轮失败**：Gemini 要求回传上一轮工具调用的加密签名，缺失会让下一轮请求直接返回 400。现在会保存并在续轮回放该签名；没有历史签名时使用 Google 允许的兼容值，需要工具的任务可以连续执行。
- **[preset] 修复班组模式预设无法解析**：删除配置中残留的孤立行，预设文件重新成为合法 YAML；同时加入实际解析预设文件的回归测试。
- **[preset] 对齐班组模式的规则说明**：子代理的角色切分补上 R-T，规模说明改为按当前可用代理槽位现算，不再把回落值 4 写成硬上限。

## 0.98.0 - 2026-12-01

- **[harness] 恢复 DSH 0.2.2-rc.5 兼容**：此前启动预检逐个检查可选 peer，两个 native 包的范围分别只覆盖旧代或 `0.2.3-alpha.3`，会把 rc.5 误判为不兼容。现在插件用整体 `engines.dsh` 范围 `>=0.2.1-alpha.5 <0.2.4-0` 声明支持面，rc.5 与 0.2.3-alpha.3 都按同一份范围判断。
- **[step-code][relayone] 补上 Step 5 正式版支持**：运行时目录发现 `step-5` 时，按官方模型页补齐 1M 上下文、64K 输出、文本/图片/视频输入与 `low`/`medium`/`high`/`xhigh`/`max` 五档推理，用户未显式选档时默认 `high`；`step-5-preview` 保持三档、默认同为 `high`。`step-5` 同时走现有 Step 运行画像（前缀缓存守卫、状态锚点、工具结果裁剪保护）。端点显式声明的字段仍优先，未发现的模型不会因这张事实表而凭空出现。

- **[grok] 新增 Grok 线路**：支持 SuperGrok / X Premium+ 的官方 Grok Build 设备码 OAuth、只读导入 `~/.grok/auth.json`，以及 xAI API Key；复用现有设置卡、模型选择器与输入框徽标。线路带模型目录快照、`x-grok-conv-id` 缓存亲和、`cached_tokens` 命中统计、并发/诊断/两个缓存守卫/工具结果裁剪保护，以及中英俄三语文案。
- **[grok] 多账号、Imagine 与浏览器 Cookie**：Grok 线路改为共享账号池（旧单账号自动迁移为主账号），新增 Grok Imagine 图片/视频工具、grok.com Cookie 额度回退和团队额度降级；订阅额度优先读 CLI 代理，失败后走 gRPC-web，`No personal team` 不伪造个人数值。
- **[grok] 协议与额度对齐现有实现**：Grok 4.6 / 4.5 默认改用官方推荐的 Responses API，按目录 `apiBackend` 选择 Responses / Chat，工具调用与图片输入分别映射为 Responses 项；客户端版本对齐官方 `1.0.45`，连接测试验证当前真实协议。订阅额度尽力读取 CLI 代理 `/v1/billing?format=credits`，拿到百分比才显示，失败或缺失保持未知，不画假 0%。

## 0.97.3 - 2026-11-30

- **[deepseek-v41-flash] 精简思考示范改为可持续的固定间隔注入**：原先两段整理式计划不足以改变模型自身的推理写法。现改为十段包含自我核对、犹豫与修正过程的笔记式示范，首步先加入五组，之后每两条原始消息补一组；插入位置不随历史增长移动，既有前缀缓存保持稳定。实测新会话从头开启后，后续步骤会延续精简思考；已有长思考的会话中途开启仍可能受近期历史影响。

## 0.97.2 - 2026-11-30

- **[qianfan-token-plan] 补上 DeepSeek V4.1 Flash 1017，并让 V4.1 Flash 收图**：千帆控制台把 `DeepSeek-V4.1-Flash-1017` 与 `DeepSeek-V4.1-Flash` 列为两个模型，随包目录此前只有不带日期的那个；同时 `deepseek-v4.1-flash` 被误标为纯文本，图片在插件层就被丢掉。现在两个 id 都在目录里并声明图像输入，V4 Pro / V4 Flash 仍按上游实测保持纯文本。

- **[opencode-go] 上游过载的 429 不再当成账号限流**：OpenCode Go 用 429 表示「推理服务过载」，这是所有账号共用的临时状态。此前该线路只看状态码，把它归为账号限流并给当前唯一账号写 60 秒冷却，重试全部被号池挡在本地、根本没发出网络请求。现在按正文区分两种 429：过载按上游故障退避重试，不冷却也不换号；真正的限流行为不变。

## 0.97.1 - 2026-11-30

- **[deepseek-v41-flash] 精简思考示范现在真的生效**：DSH 在发请求前会冻结请求对象，原先的写法遇到冻结请求就静默跳过，开关打开也没有作用。现在改为用插好示范的副本重新派发。

- **[compaction] 自定义压缩摘要提示词现在真的生效**：同一原因，替换压缩提示词的逻辑此前在冻结请求上一直退回 DSH 原文，现改为重新派发。

## 0.97.0 - 2026-11-30

- **[progress-updates] 精简思考示范开关移到设置页**：DeepSeek V4.1 Flash 的精简思考示范此前只能在插件配置里改，现在可以在「设置 → 进展更新」里直接开关，与其余运行时开关同一处。

## 0.96.0 - 2026-11-30

- **[command-code] 零数据保留（ZDR）默认开启，设置页可切换**：请求默认只交给不保留数据的上游，没有这类上游的模型会直接报错而不是退回普通通道；可在设置页关闭。设置了 `DSH_COMMAND_CODE_ZDR` / `CMD_ZDR` 时以环境变量为准，开关锁定。

- **[opencode-zen][opencode-go][relayone][command-code] DeepSeek 历史思考回传**：这四条线路此前从不回传思考，DeepSeek 在工具循环里每一步都要从头重想。现在会回传同一线路、同一 DeepSeek 模型自己的历史思考，其他模型留下的思考不会混进来；升级后首次请求的前缀缓存会失效一次。

- **[deepseek-v41-flash] 实验性精简思考开关（默认关闭）**：开启后会在 DeepSeek V4.1 Flash 的请求前附一段固定的笔记式思考示范，让模型改用更精简的推理写法，示范不写入会话。WorkBuddy 实测会丢弃历史思考，自动跳过。

## 0.95.3 - 2026-11-30

- **[advisor] 顾问不再被外层程序提前取消**：慢模型尚未回答时，包住顾问调用的 `code_run` 会先到达 120 秒期限并中止。现在只有包含顾问调用的程序自动延长到 305 秒，普通程序保持原期限，显式指定的等待时间仍然优先。

- **[deepseek-v41-flash] 补上否定结论与改动影响面的核对纪律**：下否定结论前先做一次能推翻它的廉价检查；删除、重命名、覆盖或修改签名、配置前先查清依赖方并在改后确认。纪律正文保持恒定，不会破坏前缀缓存。

## 0.95.2 - 2026-11-30

- **[preset] 子代理不再把班组规则当成自己的活**：子代理与主代理共用同一份预设，原先的角色切分只声明 R0/R-G/R1/R2/R4/R5/R-W 不适用于子代理，漏了新增的 R-T，工人可能以为自己也要建板、配验证者、按槽位池算人头。现在 R-T 一并列入不适用清单，并有测试钉住。

## 0.95.1 - 2026-11-30

- **[preset] 修复班组模式在预设选择器里"加载失败"**：上一版让班组模式自己挂载宿主的团队任务板，而 `agentTeams` 这个服务本来就由宿主本体提供，重复注册使整份预设被判为 `service "agentTeams" has been registered`，在选择器里既看不见也点不动。现在班组模式挂载的行与调度模式**完全一致**，一行板子都不挂；要用任务板就在根会话打开 **Agent teamwork**，打开时工作账镜像到板上、关闭时只用叙述板。叙事板位置也定稿为 DSH home 下的 `team/<run>/board.jsonl`，保留 30 天供复盘，加载时由插件剪枝。

## 0.95.0 - 2026-11-30

- **[preset] 班组板的机械清扫**：叙事板在交付时由 Lead 删除，但崩溃、关窗或上下文压缩会让路径丢失，残留在临时目录里。插件加载时扫一次自己的命名空间 `<tmp>/dsh-team/`：只删 `board.jsonl` 这一个文件名、目录空了才 `rmdir`、超过 24 小时的才动、遇到符号链接/junction 或非目录一律跳过——不递归，因此不会顺着链接删掉别处的真实目录。
- **[compat] 支持的 harness 下限抬到 `0.2.1`**：`peerDependencies` 的 18 条版本串去掉 `0.1.x` 与 `0.2.0-*`，最低为 `0.2.1-alpha.5`。仓库里 `0.1.x` 的 shim 不再被走到，但这一轮不删除——它们仍被测试覆盖，清理留作独立改动。
- **[preset] 新增「班组模式」预设，并给调度链补上静默子代理的兜底**：`/swarm` 那类横向协作真正缺的不是 persona，而是"板 + 点名 + 挂起"三件原语——宿主侧 `send_message`、`wait_agent` 与常驻 continuable 子代理都已具备，于是新增 `presets/team/`：完全沿用调度模式的 R0–R9、R5 任务书与 R6 验收，只多一个 R1 `Team` 拓扑与五条 R-T 规则（任务板管工作与归属、`<tmp>/dsh-team/<run>/board.jsonl` 管叙事（只能 shell 追加，禁用 write/edit）、交付时删除并由插件加载时清扫超期残留、按名字点名唤醒、`wait_agent` 有界挂起而非轮询、规模按宿主槽位池现算（`limit - running - 1`，最后一席留验证者，读不到回落 4）、验证者只报不修），不新增任何包依赖。persona 以增量形式落在 `applyTeamDelta()`，锚点缺失即抛错，测试比对 YAML 去缩进后的文本与声明逐字相等。班组模式额外挂上团队域两行（`agent-team` 配 `maxTasks: 256` + `defaultEnabled: true`，以及 `tool-agent-team`），于是纪律留在 persona、持久任务板交给宿主：任务归属、修订号与 `write_scopes` 跨重启存活，新根会话也不需要再手动打开 Team 模式；解析不到这两行的代次由 `resolvePreset` 整对丢弃，预设照常可选。同时给 R-W 增加 `[Silent child]`：子代理静默收场时，任何一次唤醒都先拿 `list_agents` 对账、一次 `send_message` 要状态，必要时用 `wait_agent` 做有界心跳，两轮无回音按 R8 接手——此前这种静默死亡只能靠无限等待。

- **[advisor] 子代理跟随主对话的顾问设置**：此前顾问开关与顾问模型按会话保存，而子代理是独立会话，查不到自己的记录只能回落到用户级默认，于是主对话开着顾问、子代理却一直是关的。现在子代理会话沿 `header.parentSession` 向上取最近一次显式选择，主对话开着它派出的子代理就能直接咨询；子代理自己的显式选择仍然优先，清除后重新跟随。子代理的咨询用量记在这次对话的根会话上，整棵委派树共用同一个 `advisorSessionTokenBudget`。

- **[advisor] 顾问不再把「思考吃满输出上限」误报成拒绝**：`claude-api` 的 adaptive 思考不单独分配预算，思考与正文共用 `max_tokens`，而顾问默认上限是 4096：高思考档复盘长对话时思考就把上限吃满，正文一个字没有，于是被按「空回答」记成 `declined`，界面显示 `Advisor declined to advise on this request.`，看起来像上游拒答或账号问题。现在请求上限一律取所选模型自报的输出上限（顾问走 `resolveModelInfo().maxTokens`，任何供应商都按该模型自己的窗口发请求；claude-api 的 adaptive 思考同样按模型上限，opus-5-5 即 128000，与官方 2.1.330 抓包的请求一致），配置里的输出上限只在拿不到模型信息时兜底、并继续用于对话投影预留；`max_tokens` 是上限不是开销，模型不用这段余量就不产生费用，并新增一条判定：空正文且 `finishKind` 为 `max-tokens` 记为 `truncated` 并附明细，提示抬上限或降思考档；`declined` 与 `truncated` 的结果也补上用量行，花掉多少输出 token 不再无迹可寻。

## 0.94.1 - 2026-11-29

- **[qoder] 排队等待耗尽后不再被外层反复重试**：上游持续无容量时，此前线路内等满 90 秒后仍以会被 DSH 自动重试的错误码结束，导致一次对话反复卡在「正在重试模型请求」。现在服务无容量只按上游建议等待一次即明确结束，真实排队仍保留有界等待，等待耗尽后也不会再自动重试一轮。

## 0.94.0 - 2026-11-29

### 新增线路

- **GitHub Copilot（订阅）**：设备码登录、账号池、会话令牌换取、实时模型目录与落盘快照、订阅权益额度卡与输入框胶囊。
- **火山方舟（Ark 套餐）**：Coding Plan / Agent Plan 两套端点，同一把套餐 Key 支持 OpenAI Chat / Responses 与 Anthropic Messages；套餐窗口用账号 AccessKey 在本机签名读取，未配置时不显示额度。
- **千帆 Token Plan（百度）**：个人版 / 团队版两个部署；百度只把用量给控制台会话，卡片直接说明而不是画空进度条。
- **LongCat**：单一 Key，实时目录 + 落盘快照 + 随包兜底；上游没有额度接口，胶囊只显示实测缓存命中率。
- **小米 MiMo Token Plan**：一条线路三个区域站点，在设置里切换；上游未公开思考档位，因此不发送任何思考字段。
- **腾讯 TokenHub（Token Plan）**：中国站与新加坡站两个部署；只有企业版有控制面额度接口（账号 SecretId/SecretKey 签名，只发往控制面）。
- **百炼 / 阿里云 / Qwen Cloud（Token Plan）**：一条线路三个部署，表驱动切换；额度用账号 AccessKey 换 console token 读取 5 小时 / 周 / 月窗口。
- **OpenCode Zen**：全仓库第一条「没有凭据也能用」的线路，免费模型免 Key；Chat / Responses / Messages 三种协议按目录声明的形状选择，不按模型名猜。

### 修复

- **[qoder] 上游排队不再直接判失败**：上游报容量不足时会给出建议等待秒数，此前该建议只被当作提示、线路在约 10 秒内重试三次就收工，于是「等一会儿就能用」被显示成终态错误。现在按上游给的秒数等待后重试（最多 3 次、单次封顶 45 秒、单回合累计 90 秒），服务整体无容量时不再徒劳轮换模型，等待可随时取消；真的排进队列时输入框胶囊会显示「排队中 N」。等满仍无容量时文案会说明已经等过、重试过几次。
- **[qoder] 兜底模型表跟随上游 key 变更**：下线与改名的条目（Cantus、旧的 Qwen3.8-Max 预览 key、GLM 旧 key）从随包兜底表移除或改名，避免冷启动时选到上游不认识的模型而出现「有回答但没有用量」的错觉。
- **[qoder] 目录请求改用新的客户端协议族，并带回落**：模型清单由协议族与版本共同决定，旧协议族能看到的档位更少。现在优先用新协议族，只有在返回空目录时才回落到旧值并记住；请求失败不触发探测，直接使用随包目录。
- **[qoder] 新增每日签到领取 Credits（默认关闭）**：卡片上可开启，开启后每小时最多查询一次活动列表、可手动领取；关闭状态下一个上游请求都不发。

## 0.93.1 - 2026-11-29

- **[dispatch] 顾问在调度模式下重新变得可用**：此前调度模式只向模型暴露少量常驻工具，顾问被当作预设外工具隐藏，模型既看不到它的说明、也不知道它存在，不主动提醒就从不咨询。现在顾问与其余常驻工具一起出现在工具清单里，何时该咨询也写进了调度者的工具白名单说明。

## 0.93.0 - 2026-11-29

- **[advisor] 顾问改为按「需求逐条对照 → 具体风险 → 上轮建议是否落实」三段作答**：调用说明同步改成更明确的咨询时机——动手前、收尾前、反复出错或准备换方案前；建议更短更可执行，也不再拿「先问用户」去填工具能查的事实。
- **[subagent] 同源分叉开关成为 `subagent_fork` 的唯一准入**：此前开关关闭时，只要主模型恰好在冷启动白名单内，`subagent_fork` 仍会放行。现在启用模型选择后，开关关闭即一律拒绝并给出可改用的 `subagent` 路由，提示词同步写明该工具不可用；路由审计会把开关关闭会话中的 fork 子代理列为违规。
- **[subagent] 只有主代理能同源分叉，模型发现写明分叉状态**：开关开启时子代理也不能再调用 `subagent_fork`，避免上下文逐层叠加；`list_subagent_models` 输出末尾写明当前 Agent 能否使用 `subagent_fork`。
- **[subagent] 重排子智能体设置卡**：总开关与默认模型置顶；按主代理配置的面板依次为目标选择、已配置主代理摘要（模型数 · 分叉状态）、冷启动可选模型（已选数量、默认模型标记、双列分组）与同源分叉；默认模型不在某主代理列表时给出提醒。
- **[progress-updates] 对齐催促阈值默认值**：设置页的回退值与 `docs/configuration.md` 仍写 8，而宿主 schema 自 v0.88.2 起就是 24，导致用户按文档理解「8 步一催」、实际行为与文档不一致；三处统一改为 24，并加一条回归测试把设置页回退值钉在宿主 `NUDGE_THRESHOLD` 上。

## 0.92.0 - 2026-11-29

- **[relayone] 新增 GPT 原生上下文压缩**：在支持的 Responses / sub2api 上游自动使用 remote-v2 加密检查点，按 Key 和模型隔离回放；不支持或检查点失效时安全回退到完整历史与 DSH 压缩，可设 `DSH_RELAYONE_REMOTE_COMPACTION=0` 关闭。
- **[codex-chatgpt / relayone] 提高 sub2api 压缩兼容性**：保留仅出现在流式输出项事件中的加密检查点，避免终止响应为空时误判压缩失败。

## 0.91.1 - 2026-11-28

- **[codemode] 修复 Cordis 代理下解析宿主运行时目录报错**：安全读取 `ctx` 上未声明 `inject` 的 `loader` / `baseDir` 属性，避免抛出代理访问异常。

## 0.91.0 - 2026-11-28

- **[glm-coding-plan] 新增 GLM-5.4 支持**：双区上线 `GLM-5.4`（1M 上下文、128K 输出、原生多模态、强制思考及历史思考链回放），并针对其 Loop Transformer 架构优化状态锚节奏与长考防循环引导。
- **[open-models] 优化全系开源模型状态锚**：按各模型注意力架构拉大周期步数并加入低上下文静默门槛（减少低上下文打断，有未完成待办或长链路时自动兜底），同时联动持久化待办进度输出。
- **[claude-api] 新增主备账号池与分级缓存**：支持多账号独立 Base URL / API Key 的主备、轮询、粘性调度与故障切换，主对话与子代理可分别设置 5m / 1h 缓存时长。
- **[claude / claude-api] 子代理完成后自动压缩**：默认开启，子代理回合空闲后自动压缩自身上下文，便于后续复用。
- **[harness] 全面适配 DSH `0.2.3-alpha.3`**：兼容新版工具根注册表、React 19、子智能体默认模型设置与路由审计、工具参数异常自动重试，同时保持旧版 DSH 兼容。
- **[cache] 强化前缀缓存保护**：为 GLM、MiniMax、千问、Step 接入历史内动态工具更新，加固计划/团队/时间线缓存守卫，并按需收敛无关会话中的系统提示注入。

## 0.90.2 - 2026-11-28

- **[advisor] 修复顾问回答已生成却因工具返回值被拒而丢弃**：`usageOf` 把 `TokenUsage` 里可选的缓存 token 字段原样带上，provider 未上报时它们就是 `undefined`，而 harness 只接受 lossless JSON，于是整条咨询结果被判 `value is not lossless JSON` 丢掉——token 已经花掉、回答却没送到。现在只拷贝真实存在的计数，`usage` 缺失时整个键都不出现；新增回归测试覆盖「无缓存计数」与「完全没有 usage」两种返回。

## 0.90.1 - 2026-11-28

- **[advisor] 顾问历史不再按等分额度切割**：此前每条保留消息都被压到「预算÷条数」的份额，实测那次失败会话里 39 条消息被摘录、丢掉 126,935 字符正文，而当次只用了不到一半预算。现在只有单条超过整份预算时才压缩（首条任务与最新消息强制保留、二者合力超预算时才退回等分），同一份会话的丢弃量降为 0；省略条数改为按筛选集合统计，不再被补出的占位结果抵消（33 条曾被报成 30 条）。

- **[advisor] 顾问模型上下文窗口解析失败时按 32k 保守估计**：此前回退到配置预算（默认 10 万），选到小窗口模型时请求会超出它自己的窗口而被上游拒绝。

- **[kimi-code] OpenAI 线丢弃未声明调用的工具结果**：与该文件 Anthropic 线的 `cleanOrphanedToolCalls` 对齐——网关对「对不上任何 `tool_calls` 的 `tool_call_id`」是整请求 400，而不是忽略这条多余结果。

- **[advisor] 顾问与向用户提问的分工写进工具描述**：触发时机收窄为「宣布多步任务完成前」「同一处失败重复两次后」「方案不取决于产品取舍时才在定型前」，删掉原先的「准备放弃某方案前」——换方向属于用户授权范围，该问用户而不是顾问；同时明确需要用户拍板的范围、优先级、破坏性操作与产品行为一律走用户提问，顾问的回答不能替代用户的决定，同一个问题不要两边都问。

- **[advisor] 修复顾问请求被严格线路以 400 拒收（Kimi Code `tool_call_id  is not found`）**：投影为适配顾问上下文预算会把超长单条消息压成头尾摘录，而压缩排在工具配对修补之后，被压掉的 `tool-call` 块就此消失、对应的 `tool` 结果成了无主结果。校验配对的线路（Kimi OpenAI 网关等）直接拒收整条请求，另有线路在内部静默丢弃该结果，顾问于是要么报 400、要么在缺证据的情况下给建议。现在压缩只截正文与推理文本，`tool-call` 等结构块原样保留，并在压缩后再补一次配对修补。

- **[advisor] 移除 `/advisor` 斜杠命令**：该命令只用于查看/切换顾问模型，而顾问的选择与开关本就在输入框的顾问座位里，菜单里多一条英文条目反而与相邻命令不一致、也派不上用场。会话内所有顾问操作（开启、选模型、调推理强度、存默认）继续由顾问座位完成，工具、预算与用量逻辑不变。

## 0.90.0 - 2026-11-27

- **[advisor] 新增跨线路只读顾问**：模型选择弹层可按当前对话开启顾问、选择任意已配置 Provider/Model 与推理强度；主 Agent 可在方案、排错、换方向和完成验收前调用 `consult_advisor`，由独立模型审阅投影后的对话并返回建议。默认关闭，支持独立上下文裁剪、图片能力投影、超时/取消、临时错误重试及用量展示；顾问无工具，失败不阻断主任务，开关不重建主模型前缀。每会话路由通过插件原子 JSON 存储持久化，不包含凭据或对话正文。
- **[advisor] 补齐治理与命令面**：新增用户级默认值与 `/advisor` 斜杠命令（查看 / 设置 / 开关 / 存默认）；新增按对话累计的顾问用量与 `advisorSessionTokenBudget` 预算闸门，超限后不再发起咨询；新增顾问与主模型同款时的提示；新增 `declined` 状态以区分「顾问拒绝给建议」与传输失败。转录投影改为保证 `tool-call` 与工具结果成对发送（结果被裁掉时补显式占位），超长单条消息按头尾摘录压缩，避免上游拒收或顾问误读截断证据。

- **[dispatch] 修复 cordis Proxy 下 `dispatch_ledger {action:"self"}` 与带 mandate 头委派抛 `cannot get property "allowedRoutes" without inject`**（#144）：`liveSubagentModelSelectionPreference` 探测宿主 ctx 时裸读 `allowedRoutes`，而 cordis 的 ctx Proxy 读取任何未在 `inject` 中声明的服务属性都会抛错，`?.` 挡不住异常，异常一路穿出到工具执行。现在所有属性探测都收进 `safeProp` 的 try/catch：服务未挂载时按「没有实时服务」返回 undefined，而不是拖垮 `dispatch_ledger` 和带头的 `subagent` / `send_message`。

- **[claude / claude-api] 修复 `cch` 签名写进历史消息导致的缓存失效**（#139）：签名此前在整个序列化请求里替换第一个 `cch=00000;`，而 `messages` 排在 `system` 之前；历史里一旦出现这段文字（例如工具结果里显示了签名代码），签名就会写进该消息、计费头保持未签名，此后每个请求的这条历史都不同，提示缓存从此处起再也接不上。现在签名只写入 `system[0]` 计费块，历史原样发送。

- **[claude] 主对话以外的请求单独设置提示缓存时长**：与官方 Claude Code 的 `promptCacheTtl` / `subagentPromptCacheTtl` 一致，主对话继续使用原设置（默认 1 小时），子代理会话以及上下文压缩、生成标题等辅助请求改用新设置，默认 5 分钟。子代理通常几分钟内结束，用不上 1 小时档，而 1 小时档的缓存写入按 2 倍计价、5 分钟档为 1.25 倍。设置卡新增对应下拉框；等待续热与 cache-keepalive 仍只作用于 1 小时档的主对话。

- **[claude] 按模型设置单次输出上限（max_tokens）**：设置卡新增「单次输出上限」，每个模型可选填一个值，作用同官方 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`：填写的值就是最终 max_tokens（含思考），超过模型上限时按上限发送，并作为 DSH 预留的输出空间。调用方自带的更小上限（如生成标题）保持原有处理，只会被它调低。不填写时行为不变，仍发送模型上限。

- **[claude / claude-api] 修复工具缓存标记排在 global system 块之前导致的偶发 400**（#138）：请求体渲染顺序为 tools → system → messages，当静态 system 块携带 `scope: "global"` 时，最后一个工具上的普通 `ephemeral` 标记会排在其前面，触发“`scope: "global"` 之后出现更窄缓存范围”的校验错误。现在只要 system 中存在 global 作用域的缓存块就跳过工具标记（global 断点已覆盖其前面的全部工具定义），并把这一个断点名额留给消息；两条线路行为一致。

## 0.89.0 - 2026-11-27

- **[codex-chatgpt] 支持导入 CPA 与 sub2api 账号**（#136）：新增同源、限容的 ZIP / JSON 导入入口，校验并映射 OAuth 凭据，在单个账号池存储事务中提交；导入账号继续受现有刷新、轮换与删除控制管理。登录操作区在窄宽下按标题与操作组换行，保持四个入口完整可用。

- **[opendesign] 修复全对象根级 `oneOf` 工具声明被网关拒绝**（#137）：请求序列化副本在确认所有分支均为对象时补齐根级 `type: "object"`，不修改 DSH 注册与执行使用的原 Schema；混合类型联合及已有类型保持不变。

- **[antigravity-acp] 防止断连后的自动重试重复执行工作**：`session/prompt` 发出后断连改用不可自动重试的 `ACP_PROMPT_INTERRUPTED`，避免新建会话并重放历史导致重复工具调用或写盘；建连阶段仍可安全重试。保留 `refusal` 等专用终止错误码，修正无 JSON-RPC 码的本地传输故障分类，并补齐 Linux 官方独立服务端要求的 `--uid=` 启动参数。

## 0.88.2 - 2026-11-26

- **[cache-wait] 子代理复用与 Host 重启后仍正确续热**（#135）：已结算子代理被 `send_message` 复用、或 Host 重启后子代理自行恢复时，父会话会重新跟踪运行中的子代理并武装 1 小时缓存档续热；当前持久化形态的子代理完成通知也能正确移除计数。仅影响 Kimi Code、Claude 订阅与 Claude API 的等待续热，不改持久化格式或配置。

- **[progress-updates] 新增缓存安全的「工作脉络」面板并降低催促频率**：右侧栏改为日期时间轴，提供只读 Todo 任务页、15 分钟 / 1 小时 / 4 小时确定性归档、标题与正文搜索、来源筛选、单条复制及 Markdown 导出；不新增模型工具、系统提示、会话消息或后台模型请求。默认催促间隔由 8 步提高到 24 步，实际执行 `progress_update` 时立即清零，Code Mode 嵌套汇报不再因只经过外层 `code_run` 而被重复催促。

- **[opencode-go] 保留流式工具调用名称**（#134）：后续参数增量里的空工具名不再覆盖首个已知名称；初始未命名、后续才提供名称的调用也能完整累积，避免参数已到但工具名丢失导致调用失败。

- **[codemode] 补充路径与精确编辑前置规则**：静态说明现在要求编辑前读取原文、确保 `old_string` 唯一且新旧值不同，并先用 `glob` 确认未知路径，减少可预见的 `read` / `edit` 子调用失败；说明段仍不读取活工具目录，不引入动态缓存失效。

## 0.88.1 - 2026-11-26

- **[state-anchor] “继续”与自动消息不再顶替目标**：开源模型与 DeepSeek V4.1 Flash 的状态锚此前把任何非黑名单的用户角色消息都当作新目标，用户回一句“继续”、DSH 目标续跑轮次、子代理汇报都会被写成 `GOAL` 并在周期锚里反复注入。现改为按来源白名单判定：真人输入（含旧版宿主不带来源的消息）才设定新目标；“继续 / 好的 / continue / продолжай”等纯接续短句保留原目标；目标续跑轮次只取其中的 Objective；回答提问并入当前目标；代理间消息仅在尚无目标时作为子代理的任务说明；定时提醒、子代理通知等其他来源一律忽略。开源模型状态锚改为保留最近三个回合，更早目标以 `EARLIER` 行仅供参考；没有目标时不做周期注入。V4.1 Flash 进展治理同样不再因续跑轮次或提醒而清零计数。

- **[providers] 压缩等辅助请求沿用会话的思考档位**：DSH 发出的压缩摘要、时间线报告、自动审查请求不带思考档位，此前各线路会退回设置默认档位或不发档位，与主对话请求体不一致，导致长上下文的前缀缓存整段失效（Kimi Code 会直接回 429 过载）。新增共用的 `SessionEffortMemory`，记住每个会话主轮次的模型与显式档位；辅助请求未指定档位时按同模型沿用，生成标题请求不受影响。已接入 kimi-code、workbuddy、qoder、minimax-code、command-code、qianwen-token-plan、relayone、opencode-go、glm-coding-plan、step-code、cline-pass、opendesign、codex-chatgpt、ollama、aws-quick、antigravity-acp；claude / claude-api 保持原有同类逻辑。

## 0.88.0 - 2026-11-25

- **[deepseek-v41-flash] 无进展分级纠偏，抑制长程空转与无意义的超长思考**：新增进展治理，以“新证据、成功修改、任务完成、用户回答”作为进展信号；连续无进展时依次要求最小工具验证、重建计划（事实、根因、未知点、唯一下一步），最后就具体阻塞点向用户提问（可用时调用 `ask_user_question`），且不得宣称任务完成。不设全局思考上限、不降低 reasoning effort：只有已提醒过且之后仍无进展时，单次超长推理才会被截断，并保留待处理输入以高一级提示续接，每次请求最多两次。

- **[deepseek-v41-flash] 状态锚承接任务进度与跨回合目标**：`GOAL` 只放最新回合（同回合插话合并，后补充的覆盖先前的），更早两个回合以 `EARLIER (context only)` 仅供参考；维护了 `todo_write` 任务清单时改由 `TASKS: 完成数/总数 | NOW | NEXT` 承接连续性（Code Mode 嵌套调用同样采集）。上下文压缩完成后下一步立即重新锚定，整条锚点限制在 640 字符内，空间不足时依次压缩文件列表与任务行，告警与目标始终保留。

- **[open-models] 插话不再丢失原目标**：同一回合内的用户插话与原目标合并，并标注 `GOAL (later parts override earlier)`；系统通知不计入目标，新回合仍开启独立目标。GLM-5、DeepSeek-V4、Step 的规则行由“紧盯目标”改为“以最新请求为准”。

- **[docs] 更正设计依据**：DeepSeek V4.1 Flash 技术报告中的 `n_win = 128` 是每层 SWA 分支与 Bounded Replay 的窗口，并非提示词长度上限；相关注释已更正，锚点保持紧凑仅作为减少噪声与 token 开销的工程选择。

## 0.87.0 - 2026-11-25

- **[account-pool] 密钥环恢复后自动重新探测号池存储**（#129）：号池存储后端被判定为不可用（如 Linux 登录密钥环尚未解锁、Secret Service 未就绪）或解析失败时，不再缓存到进程结束，而是在 5 秒冷却后由下次访问重新探测；可用的后端仍按进程缓存，不会每次请求都启动 `secret-tool`。解锁密钥环后无需重启宿主或改动存储设置，账号列表即可恢复。WorkBuddy 的号池状态在读取失败时不再整体丢弃，而是报告「存储无法读取」，避免设置卡把读取失败显示成「没有账号」。

- **[minimax-code] 补齐图像与音频媒体工具**：新增 H3 Image 生图/参考图编辑、图像搜索下载与反搜、语音列表、批量语音/音乐生成、音频理解与转写；全部复用订阅 Matrix 网关和账号池，限制工作区路径、文件大小及公网传输地址，并与其他媒体工具共同受进展更新设置页的 `mediaTools` 总开关及 MiniMax 线路开关控制。DSH 已有的普通 Web 搜索和模型原生图片理解不重复注册。

- **[opencode-go] 新增 OpenCode Go 官方订阅线路**：支持 Console API Key 独立账号池、实时聊天模型目录与账号隔离快照、rolling / weekly / monthly 三窗额度、OpenAI Chat Completions 文本/推理/工具/图片流式调用，以及按 DSH 会话和账号派生的稳定 `x-opencode-session`。账号卡复用 Kimi 外壳与三窗额度展示，新增 Georgia 白色 OPENCODE 字标逐字悬停上升动效、14px 按钮圆角、官方品牌图标和中英俄文案。401/403/429 分类处理，401/429 仅在已有输出前换号，冷却期仍可查询额度与测试连接；多账号并发目录按调用方隔离。接入保守的 `staticPrefix` 缓存策略，映射官方 `usage.opencode.tokens` 缓存读写与推理计数；目录与能力只取官方字段，不编造套餐、缓存命中率或隐私能力。

- **[hub] 恢复各线路代理快捷设置**：供应商总览每行重新提供「系统代理 / 自定义代理 / 直连」紧凑下拉，只写当前线路并立即刷新共享快照；自定义代理未保存地址时进入对应详情页补全。移除重复代理徽章，保持原有行高、开关位置、禁用状态与窄屏布局；下拉左右内边距对称，状态、下拉与开关的外侧间距统一，避免文字与控件视觉偏移。

- **[opencode-go] 增加额度感知轮换与原生协议**：持久化官方三窗额度快照、快照后的 `opencode.allowance` 消耗和同模型平均消耗，按 5 小时 / 周 / 月窗口预测压力并重排自动选号；用户 pin 优先，未知额度排在预测耗尽账号之前。模型目录接入权威 `api` / `base_url` 和 `monthly_usage`，原生支持 OpenAI Responses、Anthropic Messages 与 Gemini generateContent，统一文本、推理、工具、缓存 usage 和 `opencode-go` 回放，明确协议不支持时同账号回退 Chat Completions；Gemini 使用 `streamGenerateContent` SSE 流式响应并保留活动脉冲，不注入未确认的 thinking 字段。

- **[dispatch] 修正通用 Shell 提示词与结果契约**：不再把旧部署可选的 `win_bash` 写成所有宿主都存在的工具；dispatch 预设改为中立 Shell 表述，Code Mode 静态说明按宿主实际契约列出 `bash`（POSIX）/ `pwsh`（Windows）、`workdir` 参数和 foreground `{ kind, cwd, exitCode, stdout/stderr: { text, truncated } }` 结果形状。运行时对已注册 `win_bash` 的兼容、参数归一化与结果投影保持不变，说明段仍为恒定文本，不读活工具目录、不破坏前缀缓存（#132）。

- **[opencode-go] 补齐会话额度面板与自动刷新**：会话面板展示当前账号 5 小时、每周、每月三窗剩余额度和重置倒计时，折叠摘要与展开内容共享 30 秒轮询；仅在已认证且页面可见时刷新，手动刷新不重复并发，后台更新保留未保存的模型上下文编辑。设置卡窗口提示与重置时间降为次级文字（#131）。

## 0.86.0 - 2026-11-25

- **[client] 按厂商分栏的模型清单扩展到多厂商线路**：厂商识别从 Command Code 提升为共享的 `src/client/common/model-vendors.ts`，并能从不带厂商前缀的模型 id（如 `qwen3.8-max`、`hy4-preview`、`llama3.1:8b`、`gpt-oss:20b`、`k3.1-pro`）识别厂商。`ModelChecklist` 新增 `groupByVendor`：识别出至少两个厂商、且目录不少于 10 个模型时切换为「左厂商 + 右模型」分栏，未识别的模型归入排在最后的「其他」；分栏文案由组件自带的 `dsh-model-checklist` 命名空间提供（zh / en / ru）。千问 Token Plan、RelayOne、Qoder、WorkBuddy、Cline Pass、OpenDesign、Ollama、Antigravity 已接入，并支持按厂商整组勾选（各线路沿用自己原有的选择语义）；单厂商线路保持平铺列表。

- **[hub] 「添加供应商」只加入总览，不再跳转详情页**：在添加面板点选供应商后，只把它加入总览列表；处于关闭状态的线路会出现在自动展开的「已关闭的供应商」中并滚动到该行，需要配置时再点该行进入详情页。

## 0.85.0 - 2026-11-24

- **[client] 会话详情面板新增额度卡片，输入框额度胶囊改为自动让位**：把各线路额度从底部输入框搬进 DSH 原生会话详情面板，注册为 `conversation.session.panel.section` 区块与折叠态 `.section.actions` 摘要。折叠时标题行只显示一行摘要（百分比 + 健康度），展开后按线路渲染额度进度条、重置倒计时与套餐信息；14 条线路（Codex、Claude 订阅/API、Kimi Code、MiniMax Code、Command Code、GLM Coding Plan、Step Code、Cline Pass、Qoder、OpenDesign、WorkBuddy、Antigravity ACP、千问 Token Plan、RelayOne）各配一个适配器，同一 provider 的卡片与摘要共用一份 60 秒轮询快照，页面不可见时暂停。透明层 `panel-availability.ts` 记录面板是否挂载：面板存在时底部 `conversation.input.right` 胶囊与其轮询自动让位，避免同一份额度显示两遍；旧版宿主没有该插槽时不注册、不计数，胶囊行为与之前完全一致。

- **[hub] 线路总览重做为 Magpie 风格并统一品牌图标**：`HubOverview.tsx` 拆分为列表卡片 `HubProviderRow.tsx`、添加面板 `HubAddSheet.tsx` 与纯函数助手 `hub-overview-helpers.ts`（本地缓存、排序持久化、搜索匹配）。新增搜索框、多选批量启用/关闭/移出、右键置顶/上移/下移/置底、已关闭线路收纳区，添加面板按「订阅 / API Key / 本机 CLI」分组并带说明。宿主侧 `HubProviderSummaryDto` 新增可选 `accountHint`（当前账号的别名或套餐名，**不是凭据**）与 `modelIds`（供客户端搜索匹配），各行只读已有目录、不额外触发拉取。品牌图标统一为白底圆角方砖，新增官方 Ollama 羊驼标记，Qoder 底砖改白以与其他条目对齐。

- **[command-code] 模型清单按厂商分组**：在 Command Code 的模型勾选清单里按厂商分组展示模型，`ModelChecklist` 组件拆出可复用的分组结构（`src/client/providers/command-code/model-vendors.ts` 负责厂商归类），配套调整清单样式与三语文案。仅影响设置页勾选体验，不改变模型目录与请求协议。


## 0.84.0 - 2026-11-24

- **[harness] 适配 DSH `0.2.2-rc.5`（当前 `latest`/`next`）与 `0.2.3-alpha.2`（`alpha`），保持 `0.1.2-alpha.5` 起全代兼容**
  - **依赖与打包**：将全部 18 项常规 `@deepseek-ai/dsh-*` 与可选 peer `@deepseek-ai/dsh-tool-executor-native` 扩至 `^0.2.2-rc.5 || ^0.2.3-alpha.1 || ^0.2.3-alpha.2`，补齐 `@deepseek-ai/cordis` (`4.2.0-alpha.1`)、`cordis-plugin-loader` (`1.2.0-alpha.1`)、`schemastery` (`3.20.0-alpha.1`) 依赖范围，`devDependencies` 升至 `^0.2.3-alpha.2` 并同步重生成锁文件；`tsdown.config.ts` 将 `@deepseek-ai/dsh-ptc-runtime` 加入 `neverBundle`，避免打包副本破坏宿主 `instanceof PtcImage` / `PtcInspectableValue` 校验。
  - **全线路增量 `system/message` 与多块拼接缓存保护（对齐 PR #6941）**：DSH `0.2.3` 改为增量追加中置 `system/message` 并在单条 `system` 内携带多块 `TextBlock`。`src/host/common/llm-compat.ts` 新增 `extractSystemText`、`leadingSystemEndIndex`、`formatMidConversationSystemReminder`、`midConversationSystemToUserMessage`，`normalizeMessages` 按 `\n\n` 拼接多块 `system`，`sharedPrefixGroupKey` 仅哈希前导连续 `system`。全部 16 条线路（Codex Responses、Antigravity ACP、Claude、Claude API、Kimi Code、MiniMax Code、GLM Coding Plan、Command Code、Step Code、Qoder、Qianwen Token Plan、WorkBuddy、RelayOne、Cline Pass、OpenDesign、Ollama / AWS Quick）统一将头部 `system` 冻结在前导连续段，中置增量 `system` 不再覆盖或改写顶部系统缓存头，按协议原位保持或转为 `developer` / `<system-reminder>`（并转义嵌套闭合标签）。
  - **计划模式与四大缓存守卫适配（`plan:status` / `stateVersion: 5` / `retire: true`）**：`src/entries/plan-mode.ts` 同步 `PLAN_STATUS_SECTION = 'plan:status'`、`PLAN_STATE_VERSION = 5`（保留版本冲突自动协商重试）与可选默认 `null` 的 `activeAtLastHeader`；`plan-mode-cache-guard` 同时摘除 `plan:policy` 与 `plan:status` 并以 `plan:status` 判定激活，根治退出计划模式后常驻非空 `plan:policy` 误投问题；`plan-mode` / `team-policy` / `timeline` / `ptc-sdk` 四大守卫统一正确处理 `retire: true` 退役段，不误投、不用旧冻结副本覆盖。
  - **子代理实时模型授权与路由审计（对齐 PR #8604）**：DSH `0.2.3` 不再写入 `subagent/model-selection-policy` 会话事件，改为实时读取 `ctx.subagentModelSelection.allowedRoutes()`。`subagent-model-authorization`、`subagent-route-audit`、`dispatch-ledger` 接入实时服务回退（异常安全降级、旧会话录制事件继续优先），子代理设置卡文案同步更新为即时生效说明。
  - **图片目标双代契约与 Code Mode 对齐 0.2.3 PTC**：`requestImageTarget` / `requestImageTargetOrOriginal` 及 Claude / Kimi 图片目标同时输出 `maxBytes`（`0.2.3+`）与 `maxImageBytes` / `imageTargetBytes`（`≤0.2.2`）；`src/entries/codemode.ts` 按宿主运行目录与 `realpath` 解析 `@deepseek-ai/dsh-ptc-runtime` 并以 `rawRuntime instanceof mod.PtcRuntime` 做严格同源校验（解决 Junction / symlink 或独立安装目录加载时因双模块实例引发的 `ToolCallError: binding resolution must be lossless JSON`，未命中同源时安全回退普通 lossless JSON 与 `deferContext` 兜底）；`codemode/transport` 兼容真实 `ImageAttachmentRef.bytes` 字段并新增 `substituteProgramImages` 嵌套图片替换、`outputTruncated` 全路径透传与 `CODE_RUN_UNAVAILABLE` 错误码；测试文件全部迁移出已移除的 `@deepseek-ai/dsh-llm/brand` 子路径，并在挂载 `SystemPrompt` 时兼容新注入依赖 `SessionProjections`。
  - **验证**：新增 `test/runtime/dsh-023-compat.test.ts`（11 例跨代回归）并扩充 `test/runtime/codemode.test.ts` / `test/runtime/codemode-entry.test.ts`。主基线 `0.2.3-alpha.2` 强制 host/client/test/scripts 类型检查 0 错误、构建通过、`npm ci --dry-run` 通过、`npm pack --dry-run` 打包预演通过；精确 `0.2.2-rc.5`（52 个可达 DSH 包）与 `0.1.5-rc.1`（36 个可达 DSH 包）外部 Clean Room 均已全量实测通过（详见 `.dsh/skills/dsh-harness-upgrade/references/0.2.3-alpha.2.md`）。

- **[hub] 加速总览加载与异步系统代理探测**：在 `localStorage` 缓存总览摘要与代理快照实现秒开渲染；各线路总览读取增加 2.5 秒超时隔离，避免单个卡顿提供方阻塞整体视图；新增非阻塞异步系统代理探测（30 秒缓存 TTL + 并发去重）；跳过未认证的 `claude-api` / `relayone` 目录预热并收紧 ACP 认证探测超时。

- **[runtime / ui / repo] 细节修复与仓库目录整理**：为注入的系统提示词段补齐有限 `order` 值；对齐「本轮结束后压缩」开关胶囊与宿主皮肤配色令牌；按模块重组 `src/`、`test/`、`docs/`、`config/`、`assets/` 目录结构并精简用户文档与提示文案。

## 0.83.0 - 2026-11-28

- **[relayone] 支持保存多个 API Key 并手动切换**：RelayOne 由单 Key 改为号池，复用共享 `AccountPoolCore`。**不做自动轮询**：设置卡里手动「切换到此 Key」，选中的 Key 服务所有请求直到再次切换，选择会持久化并在重启后生效。401/403 只把该 Key 标记为失效、429 只记 60 秒冷却，两者都不会偷偷换号——请求照常失败并提示切换，避免消耗用户没选的账号。新增的 Key 先向 `/v1/models` 验证再入库；升级前保存的单 Key 文件自动投影为主账号并保持镜像回写，无需重新粘贴。模型目录与额度跟随当前选中的 Key，切换时自动重新读取。共享账号卡片新增可选 `showStrategy`，本线路不渲染调度策略选择器，其余线路行为不变。

- **[open-models] 开源模型运行时专项优化**：按底层注意力物理架构（混合线性+稀疏/MLA、块稀疏/压缩、短窗 SWA、深窄网、本地稠密）为 Kimi K3/K3.1 Pro、GLM-5.x、DeepSeek-V4 Pro/Flash、MiniMax M3/M3.1/M2.7、Qwen 3.5–4、Step 3.5–5、MiMo V2.6、Ling 3.1、Hunyuan Hy4、LongCat 2.0 及 Ollama 本地模型匹配专属画像，提供四项能力：按家族追加在系统提示词末尾的静态纪律段（零破前缀缓存）、尾部零改前缀的状态锚（按阵营决定步频与水位）、入库前观测头与 Kimi 只读空转提醒，以及按模型精准门控的推理坍塌守卫。严格排除 DeepSeek V4.1 Flash 与全部闭源模型。

- **[kimi] 细化 K3.1 Pro 推理档位与 1M 压缩保留**：K3.1 Pro 的推理档位强制与压缩策略跟随新增的模型画像；压缩保留窗口按 1M 上下文口径处理，缓存写入与缓存守卫的判定同步调整。

- **[compact-after-turn] 修复「本轮结束后压缩」的忙碌判定与预设命令**：`/compact` 的结果只携带人类可读文本，原本靠匹配英文措辞判断忙碌，措辞一变即失效。现在改为依据控制器自身观察到的现象判定——agent 离开 idle、尝试在途时有新一轮开启，或存在未配对的 `compaction/start`——措辞匹配仅作为额外线索。同时修正预设 agent 未正确解析 `/compact` 命令的问题。

- **[aws-quick] 插件线路跳过自动会话标题请求**：DSH 会在首条消息后经会话自身 provider 额外发一次 `llm/stream`（`purpose: session-title`）来生成标题，消耗该线路配额。现在在 `llm/stream` 层短路本插件受控线路：adapter 根本不被派发（无请求、无消耗），标题回退到 DSH 基于首条消息的确定性标题。仅作用于本插件自己的线路，用户配置的其他 provider 不受影响；由易失开关 `skipSessionTitle` 控制（默认开启）。

## 0.82.3 - 2026-11-24

- **[aws-quick] 修复已获批连接器每次启动触发 "Invalid or missing confirmation nonce"**：Quick 的 `/local/mcp/update` 需要一次性 UI 确认 nonce，而旧逻辑只要已获批连接器缺少 `ELECTRON_RUN_AS_NODE` 环境变量就发 `update`，导致每次启动报 nonce 错误。现在命令/参数一致的已获批连接器原样复用、不再发 `update`；仅当启动器（command/args）真正变化时才更新，且 Quick 因缺 nonce 拒绝时降级为 `approval_required`（指引在 Quick 内原生批准一次），不再把裸 nonce 错误抛给用户。真机 agent 实测确认 `add` 会把新连接器置为未启用，故重建连接器无益。重写对应单测。

## 0.82.2 - 2026-11-23

- **[aws-quick] 修复 Windows 桌面端 MCP stdio 注册了 Electron 可执行文件导致初始化失败**：Quick 连接器改用 `resolveQuickNode()` 启动——纯 Node 宿主沿用 `process.execPath`，Electron 桌面宿主改为使用随附的 `runtime/primary-runtime/dependencies/node`（再退回 PATH 上的 node），都找不到时报清晰错误；不再用 `DeepSeek Harness.exe` 启动 stdio 子进程污染 JSON-RPC 握手。新增 Windows 回归测试 (#126)。

- **[aws-quick] 按 Quick 64 KB 单条请求上限预算外发消息**：新增 `budgetQuickRequest()`，发送前按 UTF-8 字节裁剪——保留最新用户输入与工具/客户端授权策略，把超大 system 上下文截断到剩余空间并加标记，会话过大时保留 transcript 尾部；无法压缩时抛出不可重试的 `INVALID_REQUEST`。Quick 的 64 KB 体积拒绝也归为不可重试，不再当作 `SERVER` 反复重试。新增回归测试 (#127)。

- **[antigravity-acp] 修复上下文用量虚报**：`readUsage()` 不再把 ACP `session/prompt` 里整段会话累计的 `cachedReadTokens` 当作本轮 `cacheReadTokens` 上报，避免上下文表盘把累计缓存当成当前占用（实测 2 轮即报 94% / 983K，真实约 65K）。`inputTokens` 仍按次保留，真实占用继续走 `usage_update` / `lastOccupancy`。新增回归测试 (#125)。

## 0.82.1 - 2026-11-23

- **[aws-quick] 修复相同参数的并发工具调用串线**：Quick 同时发起两次参数完全相同的工具调用时，MCP 请求不再全部认领到第一个 WSS 调用上；每个待处理调用最多被认领一次，两个结果分别回到各自的调用。新增并发同参调用回归测试。

## 0.82.0 - 2026-11-22

- **[compact-after-turn] 模型菜单新增「本轮结束后压缩」一次性开关**：开启后，这一轮对话结束、agent 空闲时，通过 `compaction.compactNow` 压缩一次上下文，压缩结束后开关自动关闭。手动停止的那一轮不触发，开关保留到下一轮结束；压缩进行中开关锁定，其余时候可随时开关。需要 DSH 0.2.2-rc.2 及以上（提供 `conversation.input.model.options` 插槽），更旧的版本不显示该开关。

- **[client] 重新设计输入框额度胶囊**：所有线路共用一个 `QuotaCapsule` 组件，Codex 不再单独维护一份样式。胶囊最左边显示健康度：已知剩余比例的线路（Codex、OpenDesign）显示迷你环形进度，其余线路显示带光晕的状态点，按绿 / 琥珀 / 红区分；告急时胶囊带浅红底色。刷新时保留原数字、只让左侧指示闪烁，不再换成「…」导致宽度跳动；可点击刷新的胶囊支持键盘聚焦，按 Enter / Space 刷新。

- **[aws-quick] 转换 Quick 提问卡片、计划上下文与工具授权**：流式识别 Quick `<decision>` / `<decisions>` 标记并投影为 DSH `ask_user_question`，回答以 Quick 原生 `<decision_response>` 回到同一线程；无提问工具时降级为编号选项文本；剥离 `<sources>` 内部引用。Quick `permission_request` / `approval_requested` 不再无人应答：DSH 目录内工具按官方 `tool_approval`（ALLOW_ONCE）放行、实际执行仍走 DSH 权限，目录外工具回 `permission_denied`。工具续传时一并送达 DSH 在工具后追加的计划模式提示等上下文，客户端提示改为引导使用 DSH 提问与计划工具。

## 0.81.3 - 2026-11-22

- **[aws-quick] 降低 Quick 安全机制误判**：DSH 系统/开发者上下文不再混入用户消息，而是通过官方 `custom_prompt` 传递；工具路由改为中性、权限兼容的表述，不修改 Quick 的 guardrail。

- **[aws-quick] 修复 Smart high 工具后长思考被误判超时**：Quick 流式空闲预算从 120 秒延长至 10 分钟；WebSocket 传输、连接关闭、上游错误和不可读事件改为明确分类，并由现有限额重试策略处理可恢复故障，不再统一落入 `UNKNOWN`。

## 0.81.2 - 2026-11-22

- **[aws-quick] 修复慢速 CI 的 MCP 测试竞态**：工具桥测试等待真实 WSS/MCP 匹配条件，不再依赖固定 50ms；不改变生产执行协议。

## 0.81.1 - 2026-11-22

- **[aws-quick] 修复连接器重启持久化与 CI 跨平台测试**：线路卸载保留 DeepSeek Harness 连接器和工具 schema，仅回收 broker/outpost 并清除失效的临时 execution 凭据；协议测试改用生产平台 surface 常量，消除 Windows/macOS 差异。

## 0.81.0 - 2026-11-22

- **[aws-quick] 新增 AWS Quick 单账号线路**：使用官方 Quick Desktop outpost，支持个人/企业登录、Fast/Balanced/Smart、推理强度、AIDP 流式文本与思考、会话续用、取消、JWT 刷新及安全进程回收；新增 stdio MCP 工具目录与 DSH 工具调用/结果闭环，支持图片输入和 MCP 图片结果；工具轮次禁止 Quick 设备沙盒替代 DSH Shell；提供 Quick 官方下载、免费注册提示与连接器预初始化，遵守 Quick 原生批准；不做账号池和配额显示。协议证据、文本能力边界与实机待验项记录于 `docs/aws-quick-line-plan.md`。

- **[claude / claude-api] 对齐 Claude Code 2.1.330 第一方请求与 cch 签名**
  - 两条线路共享版本与种子；未知 npm 版本不再直接采用，双方会话均超过各自缓存 TTL 后才切换。最终序列化 body 统一经过 xxHash64 cch 签名，所有纠正和重试重新计算。
  - 新增第一方头、计费上下文、diagnostics、认证对应的 beta/system/cache_control；两条线路处理尾部 assistant、thinking-token-count 拒绝、Mythos 5 能力和新增 usage 元数据。订阅授权入口改用 claude.com 新域。
  - 订阅卡片新增默认关闭的快速模式与 cache-keepalive；1h 等待期优先 cache_touch，失败回退原续热。订阅线路接入官方 context_management、能力记忆、压缩档位跟随和工具结果裁剪跳过。
  - 离线覆盖标准/独立签名向量、最终 body 反算、双线路版本门槛、纠正存盘、touch 回退、UI 结构与三语。真实订阅直连、55 分钟续热和新版本种子仍列未验证。
  - **验证**：强制 host/client/test/scripts 类型检查通过；全量 410 文件 / 7373 测试通过（3 文件 / 12 测试按既有条件跳过），构建与 1118 条目的打包预演通过。
- **[codex-chatgpt] 接入 Codex remote-v2 原生上下文压缩**
  - 按实时模型目录的 `auto_compact_token_limit`（缺省为上下文窗口 90%）在正常回合前发送 `compaction_trigger`，严格验收唯一的不透明 compaction item，并随普通助手消息的 `replayState` 持久化；后续请求只投影最新有效 checkpoint 之后的线上历史，不改写 DSH 原会话。
  - 原生路径可用时跳过 DSH 压力压缩和工具结果剪裁；明确 400/404 拒绝后锁存停用并恢复完整历史及宿主回退。`DSH_CODEX_REMOTE_COMPACTION=0` 可整体关闭。新增模型/配置兼容校验与 remote-v2 全生命周期离线测试。
- **[minimax-code] 对齐官方客户端的宿主压缩触发阈值**
  - 在不改请求协议的前提下，以 `thresholdRatio: 0.95`、`headroomTokens: 0` 对齐官方“扣除输出预留后按 95% 触发”；预置及动态模型均覆盖，显式用户策略保持优先。
  - **验证**：强制 Host/Client/Test/Scripts 类型检查与生产构建通过；全量 Vitest 397 个文件通过、3 个跳过，7072 项测试通过、10 个跳过。未调用真实付费端点。

- **[kimi-code] 新增「套餐 API Key」登录方式，与设备码登录并列**
  - **入口**：账号管理标题行改为「添加账号」（设备码）+「API Key 登录」两个按钮；后者在账号列表下方展开一个密码输入框，粘贴 Kimi Code 控制台（kimi.com/code）创建的会员 API Key 即可入池。API Key 账号在卡片上标注「登录方式：套餐 API Key」。
  - **宿主**（`src/host/kimi-code/{api-key,token-store,account-pool,oauth,routes,client}.ts`）：新增 `POST /kimi-code/api/login/api-key`（同源校验）。Key 先经 `GET /coding/v1/models` 验证（首选区域 401 时再试另一区域；`KIMI_CODE_BASE_URL` 固定时只试一个），再读一次 `/me` 取昵称与套餐，然后以 `authKind: 'api-key'` 写入加密号池；Key 不出现在任何应答与日志里。凭据无 refresh token、无过期时间，号池永不刷新它，按 Key 的 SHA-256 摘要去重（不按 `/me` 的用户 id，避免与同一会员的设备码账号互相覆盖）。
  - **失效处理**：模型请求 401 仍按原逻辑标记该账号需重新登录；对 API Key 账号点「重新登录」会打开绑定到该行的粘贴框，换上新 Key 后保留别名与轮换位置。用量接口的 401 只显示为读取失败，不会把 Key 账号踢出轮换（Key 能否读 `/usages` / `/me` 未经实测）。
  - **兼容**：旧凭据没有 `authKind` 字段，读回时行为与之前完全一致；OAuth 凭据仍强制要求 refresh token。
  - **回归**：新增 `test/kimi-code-api-key.test.ts`（15 例：规范化、解析往返、单凭据路径不刷新、号池去重与不刷新、区域回退、路由成功 / 拒绝 / 跨源 / 替换 / 拒绝替换设备码账号）与 `test/kimi-code-api-key-ui.test.tsx`（3 例：标题行恰两个按钮、提交体与清空、Key 行重新登录走粘贴框）；把去重改回按用户 id 时对应用例变红。

- **[claude-api] 新增 Claude API 线路：单 Key、官方 Claude Code 请求形态、服务端按需压缩**
  - **入口**：枢纽总览新增 `claude-api` 卡片，紧跟 `claude` 之后；粘贴单个 API Key、端点可自定义；模型勾选、上下文窗口覆盖、默认推理等级、5m/1h 缓存、快速模式与服务端压缩开关。
  - **宿主**：新增 `src/host/claude-api/` 适配器与入口接线；请求头/计费归因/指纹与官方客户端抓包一致，beta 从最终请求体推导；客户端版本跟随 npm 最新、全局一致，新版本仅在线路空闲超过缓存 TTL 后采纳（`DSH_CLAUDE_API_CLI_VERSION` 可覆盖、立即生效）；压缩块按摘要哈希存储并在后续主轮次整块回放，上游拒绝或空摘要同调用退回客户端压缩并标记不支持 30 分钟，陈旧块遗忘后文本形重试一次；system 角色、快速模式与模型级压缩拒绝记入能力记忆（端点+模型为键、7 天过期）并运行时纠正。
  - **注册**：受控线路、诊断线路、线路代理列表、提示缓存策略表与三语线路名各单条追加；不做额度显示、账号池与媒体工具。
  - **回归**：新增 `test/claude-api-adapter.test.ts`（10 例：抓包头集合与 body 推导 beta、会话版本钉住、listModels 门控与兜底表不过滤、压缩 happy 与下一轮块回放、未服务会话原样请求、400/空摘要同调用退回、陈旧块单次重试、密钥脱敏）。

- **[claude-api] 1 小时缓存档新增等待续热（子代理与后台任务都算委派）**
  - 主会话空闲满 55 分钟（策略 `ttlMs: 3_600_000` 前 5 分钟）且仍有子代理或后台任务在跑时，共享控制器 steer 一条很小的续热请求保住前缀缓存，该轮结束后重新计时；空闲达到 TTL 走冷恢复。策略表新增 `waitJobs: true`，`staticPrefix` / `hint` / `affinity` 仍为 false、`coldStart` 仍为 in-flight。
  - **档位门**：活动记录新增可选 `ttlMs`，适配器为每个主轮次写入本次请求实际使用的缓存寿命（1h → 3_600_000，5m → 300_000）；与策略 TTL 不一致的会话不排定时器、不续热，已排定的定时器在下次 reconcile 清除，因此 5 分钟档从不续热。其他线路的活动记录不带该字段，行为不变。
  - **计时基准**：`lastActiveAt` 取请求**发出**时刻，流结束那次记录只补 `totalTokens`，不往后移；长流式轮次不会把决策点推过缓存过期。标题/压缩/时间线等辅助请求不记活动。
  - **开关与文案**：沿用全局 `cacheWaitWarmup` / `DSH_KIMI_CODE_CACHE_WAIT_WARMUP`，无新增设置项；设置卡折叠说明（zh/en/ru）与文档写明「约每 55 分钟一次、5 分钟档不做」。
  - **回归**：新增 `test/kimi-cache-wait-jobs.test.ts`（13 例），并向 `test/prompt-cache-policy.test.ts`、`test/claude-api-adapter.test.ts`、`test/claude-api-section.test.tsx` 追加用例；既有 cache-wait 与策略断言未改动。

- **[claude-subscription] 1 小时缓存档新增等待续热（子代理与后台任务都算委派）**
  - 与 Claude API 线路同规则：主会话空闲满 55 分钟（TTL 前 5 分钟）且仍有子代理或后台任务在跑时发一次很小的续热请求，该轮结束后重新计时；5 分钟档从不续热。策略 `claude` 条目新增 `ttlMs: 3_600_000`、`waitWarmup: true`、`waitJobs: true`，`mode` / `scope` / `staticPrefix` / `coldStart` / `stickyImages` / `affinity` / `hint` 全部不变（冷启动仍 in-flight：命名 TTL 不打开预热、提示或亲和）。
  - **路由 id 别名**：本线路自身代码按 `claude` 读策略，宿主路由 id 是 `claude-subscription`，而等待控制器按路由 id 解析；策略表因此新增 `POLICY_ID_ALIASES`（`claude-subscription` → `claude`），两个 id 解析到同一份事实，活动记录按路由 id 写入。
  - **计时与档位**：适配器在每个主轮次**发出请求时**记 `lastActiveAt`，流结束只补 `totalTokens`；`ttlMs` 取该请求真正使用的档位（`cacheTtlFor`：留空＝跟随官方＝1h）。标题/压缩等辅助请求不记活动。
  - **账号选择**：续热是普通主轮次，走与该会话下一次真实请求相同的选号（默认 sequential 取 primary、sticky 取上次账号，只在凭据失效或账号级限流后换号），因此续热写的就是下一轮要用的那份缓存；用户显式选 `round-robin` 时逐请求换号，续热可能落到别的账号（文档已注明）。
  - **成本**：每次续热是一次真实请求，按缓存读取价格读回整段前缀并计入订阅额度。
  - **回归**：`test/claude-adapter.test.ts` 新增 5 例、`test/kimi-cache-wait-jobs.test.ts` 新增 3 例、`test/prompt-cache-policy.test.ts` 新增 2 例；既有 Claude 订阅用例逐字未改。

- **[通用] 等待续热决策点统一为「TTL 前 5 分钟」，废弃旧的 80% 规则**
  - 新增导出纯函数 `cacheWaitDecisionMs(ttlMs)` 与常量 `CACHE_WAIT_MARGIN_MS`（5 分钟）：**所有线路（含 Kimi）**一律 `ttlMs - 5 分钟`。Kimi 默认 25 分钟 TTL 仍得到 20 分钟，既有子代理等待用例逐字未改；TTL 被覆盖时按新公式走，不再固定 20 分钟。
  - TTL ≤ 5 分钟时函数返回 `undefined`，控制器对该会话不排定时器、不续热，每进程每线路只告警一次；任何 TTL 都不会产生 0 或接近 0 的决策点而自我重排成循环。策略校验不变：这样的部署照常启动，只是没有续热。
  - 控制器里的 Kimi 专用分支删除，所有线路走同一公式；`CACHE_WAIT_DECISION_MS` 改为由 `cacheWaitDecisionMs(CACHE_TTL_MS)` 求值导出（Kimi 实测 25 分钟 TTL → 20 分钟，数值不变），`CacheWaitOptions.decisionMs` 保留为显式覆盖注入项（短 TTL 的「不续热」门仍然优先），`evaluateCacheWait` 的显式 `decisionMs` 入参保留。
  - **既有断言更新**：`test/kimi-code-cache-wait.test.ts` 的跨线路用例把覆盖 TTL 从 1 秒改为 10 分钟（1 秒 TTL 按新规则不再续热），决策点与推进量 800ms → 300000ms。

- **[kimi-code] 等待续热现在也覆盖运行中的后台任务**
  - 策略 `waitJobs: true`：只有后台任务在跑（没有子代理）时，主会话空闲满 20 分钟同样续热，任务 `job/settled` 后停止。20 分钟决策点、25 分钟 TTL、活动来源、续热消息、账号亲和与 `cacheWaitWarmup` / `DSH_KIMI_CODE_CACHE_WAIT_WARMUP` 开关全部不变；Kimi 活动记录不带 `ttlMs`，档位门对它不适用。
  - 共享控制器新增 `job/registered` / `job/settled` 跟踪（每会话上限 256 个任务 id，随会话状态丢弃），新任务与新子代理一样重置本批次记账；不发这两个事件的旧世代宿主上行为与之前一致。开关说明与文档措辞改为「子代理或后台任务」。

## 0.80.5 - 2026-11-20

- **[antigravity-acp] 修复切换到 ACP 模型必现 `MODEL_SWITCH_COMPACTION_FAILED`（[#119](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/119)）**
  - 每个 ACP 模型都会申报上下文窗口，优先级为：实时 `usage_update` 上报值 → 目录行携带的窗口 → 随包家族表（Gemini 4 / 3.x flash 1M、gpt-oss 128K、Claude 250K、Gemini 3.1 flash image 64K）→ 未知模型保守取 128K。
  - 目录读取失败时也会返回窗口，压力压缩与溢出恢复不再因缺少容量而被拒。

## 0.80.4 - 2026-11-19

- **[调度模式] 修复子代理模型名单与会话授权不一致**
  - 派遣、模型发现和路由审计使用会话原生授权与按主模型配置的交集。交集为空时，提示保存配置并新建会话。
  - 设置卡在两份授权名单未同步时允许重新保存，补齐上次未写入的宿主名单。

- **[claude] 修复流式断流无法诊断与自愈（[#118](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/118)）**
  - 首值前使用独立的 360 秒预算，首个输出后恢复 120 秒空闲预算，避免大上下文预填充被误判为死流；真正静默仍报告 `TIMEOUT`。
  - 已开始输出后的裸断流改为可重试的 `TRANSPORT`，保留原始 cause；账号池输出后不轮换账号的规则不变。

## 0.80.3 - 2026-11-19

- **[relayone] 补全非 GPT 模型能力与厂商 Chat 参数兼容**
  - 按厂商和型号更新 Claude、Gemini、Kimi、MiniMax、Qwen、DeepSeek、GLM、Step 与 SWE-2 的上下文窗口、最大输出、图片输入及推理档位；带 `moonshotai/`、`free/` 等前缀的 ID 复用同一能力规则，旧快照读取时自动重算。
  - MiniMax、GLM、Step、DeepSeek、Gemini 与 Claude 的 Chat 兼容面使用 `max_tokens`，Kimi、Qwen 与既有 GPT 路径保留 `max_completion_tokens`；GLM 不再发送不兼容的流式用量和并行工具字段，DeepSeek 的 `none` 正确映射为关闭思考。
  - Composer 额度徽章移除右侧进度条，保留真实剩余百分比和余额详情。MiniMax 修正字段后的直接请求已实测返回 200；DeepSeek 福利分组 502、Claude Max 分组 429/500/503 为诊断时的上游状态，未记为真实生成验收通过。
  - **验证**：Host/Client/Test/Scripts 类型检查通过；全量 Vitest 393 个测试文件通过、3 个跳过，7,027 项测试通过、10 个跳过；新增模型能力、厂商参数与额度 UI 回归，安全干净构建及 npm 打包审查通过。

## 0.80.2 - 2026-11-19

- **[antigravity-acp] 修复 ACP server 解包目录残留写满系统盘（[#117](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/117)）**
  - 所有 ACP 启动路径统一使用 DSH 缓存下的每进程独立临时目录，并注入 `TMP` / `TEMP` / `TMPDIR`；退出或启动失败仅非递归回收自有空目录，不扫描或删除用户系统临时目录。
  - stdin EOF 后的优雅退出宽限由 6 秒延长至 60 秒，强制终止等待为 10 秒，避免 PyInstaller onefile 在解包或清理期间被强杀；终端登录与版本探测同样接入隔离和异常回收。
  - 新增真实子进程环境隔离、退出回收和终端登录回归。全量 Vitest 393 个测试文件通过、3 个跳过，7,003 项测试通过、10 个跳过；类型检查、干净构建与 npm 打包审查通过。

## 0.80.1 - 2026-11-18

- **[relayone] 修复新版 Claude 的 adaptive thinking 请求**
  - 为 Opus 5.5、Fable 5.x 等新版模型按型号发送自适应思考和有效档位，保留上游默认值。旧版保留固定预算，工具续轮保留签名思考块。
- **[relayone / codex-chatgpt] 修复 GPT 缓存前缀**
  - RelayOne 的 GPT 6.2 Responses 把稳定指令放入可缓存的 developer 输入。ChatGPT 的标准 Responses 和 Lite 按实际基础指令和工具声明恢复并发冷前缀协调。
- **[relayone] 工具批次后的小结与回放**
  - 明确要求模型在有新结论时先输出一条可见小结再继续。工具续轮会保留上游已发送的小结，避免丢失或重复。
- **[claude] 修复图片被粘性淘汰误删（[#116](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/116)）**
  - 粘性路径使用 Claude 的 8 MiB Base64 总预算。旧会话会重新评估误删的图片，超出单图上限的图片不会挤占总预算。

## 0.80.0 - 2026-11-18

- **[codex-chatgpt / relayone] GPT 工程行为与阶段文本治理**
  - 两条 GPT 线路共用静态工程规则：根因优先的最小完整修复、按风险分层验证、无新证据或实质进展时停止重复操作，避免过度验证与表面补丁。
  - 阶段文本改为在阶段变化、关键发现、阻塞或长等待时输出，不再要求每次工具调用前都发言；RelayOne 的 Responses 与 Chat Completions 均已覆盖，非 GPT 和无工具请求不变。
  - 不新增设置项或测试命令硬拦截；共享文案已接入构建产物，并以两条线路的请求级回归测试锁定。

- **[claude] 修复新增工具的缓存冲突并补全 Fable 5.2 目录（#114、#115）**
  - 工具缓存断点改为落到最后一个非 `defer_loading` 工具，全部延迟加载时不打工具断点，系统与消息断点保持独立。
  - 内置目录新增 `claude-fable-5-2` 的 1M 输入、128K 输出、完整 effort 与相关能力；实时目录刷新失败时保留同一账号最近一次成功结果，首次失败仍使用内置表。

- **[antigravity-acp] 被动模型目录读取不再触发交互式 Google OAuth（#113）**
  - `readCatalogFrom()` 遇到鉴权墙不再调用 `authenticate`，显式登录仍负责交互授权；目录失败增加 5 分钟负缓存，显式刷新可绕过，避免反复冷启动。
  - 设置文档缺少 `enabled` 字段时使用线路默认值；字段存在但类型错误仍安全地关闭线路。

## 0.79.0 - 2026-11-18

- **[relayone] 新增第 15 条线路：RelayOne 单 Key 动态分组、三协议对话与媒体工具**
  - 当前 Key `/v1/models` 与公开分组/端点元数据合并，按凭据隔离快照；OpenAI 优先 Responses、Claude 优先 Anthropic、其余走 Chat，并只在明确协议拒绝时安全回退。
  - 完整设置卡、三语、模型/上下文配置、代理、额度徽章、官方品牌；新增生图/编辑与异步视频工具，和既有媒体工具共同受 `mediaTools` 总开关控制。
  - 新增动态目录、生产快照、三协议工具流、媒体任务、同源路由与 UI 离线回归；真实付费上游调用边界记录于 `docs/relayone-line-plan.md`。
  - 真实 GUI 已验证目录、当前 Key 的无限额度、全宽 Key 行与 500K 标签。未发起付费生成或测量线上缓存命中率。

- **[relayone] 真实 Key 额度与 GPT 推理/上下文修正**
  - 接入 New API 官方 `GET /api/usage/token` 与 `quota_per_unit`，设置页显示有效剩余额度，composer 显示真实剩余百分比/进度条；支持无限额度、账户较小值、stale 与换 Key 竞态保护。
  - GPT 默认上下文改为 272K，可覆盖 500K；完整推理档位（含 `xhigh`/`max`）原值透传，旧快照读取时重算本地能力。500K 覆盖值改为独立元数据，不再与模型名粘连。

- **[relayone] 会话粘性与重载兼容**
  - Responses 和 GPT Chat 回退传稳定的 `prompt_cache_key`，Anthropic 使用 `metadata.user_id`；匿名标识按 Key、模型、会话隔离。不把辅助请求、预热或本地路由命中冒充上游缓存读取。
  - 兼容尚未返回 `quota` 的旧 host，避免重载时设置页空白。额度接口短暂失败时保留上次读数并标明过期；上游错误回显的 Key 不进入额度或目录状态。

- **发版验证**：干净构建、强制 TypeScript 检查及全量 Vitest 通过：393 个测试文件通过、3 个跳过；6,976 项测试通过、10 项跳过、0 失败。

## 0.78.0 - 2026-11-18

- **[codex-chatgpt] 随包兜底目录新增 GPT-6.2 Astra / Sol（`gpt-6.2-astra`、`gpt-6.2-sol`）**
  - 官方 2026-11-17 发布，ChatGPT Work / Codex 同步上线。规格照抄官方 Codex 目录 `codex-rs/models-manager/models.json`（2026-11-18 抓取）：Astra 默认窗口 272K、Sol 500K，`max_context_window` 均 872K；文本+图片输入，输出预留 128K，默认思考档位 `low`，档位梯子 `low`/`medium`/`high`/`xhigh`/`max`（历史 `none`/`minimal` 折算 `low`），verbosity 默认 `low`，Responses Lite。
  - 两模型默认可见；实时 `/backend-api/codex/models` 发现与快照链路不变，适配器目录、偏好上下文覆盖槽与设置卡均按表动态派生。官方目录另列 `ultra`（自动任务编排）档，本线路沿用 GPT-6 家族策略仅暴露 Responses 档位，未改共享档位词表。
  - **验证**：`npm run typecheck` 0 错误；全量 Vitest **387 文件通过 / 3 跳过，6,924 例通过 / 10 跳过，0 失败**。

- **[qianwen-token-plan] 整理 Key 行间距并移除冗余的本地统计块**
  - 精简设置卡样式与三语言文案，删除重复的本地统计展示，并同步更新离线回归（24e4b11）。

## 0.77.0 - 2026-11-17

- **[qianwen-token-plan] 新增第 14 条线路：Qwen4 Token Plan 单 Key 接入、原生显式缓存与密文思考回放**
  - 官方 Token Plan OpenAI Chat Completions 端点；Token Plan 个人版/团队版 23 个文本与视觉理解模型（含 Qwen4、Qwen3、DeepSeek、GLM、团队版 Kimi/MiniMax 与 Auto）；系统加密凭据、模型勾选、上下文覆盖、连接测试、独立代理和三语言设置卡。
  - 用户可选 5m/1h TTL、全部七档推理原样透传、CoT 摘要与 encrypted_content 同模型回放、视觉 detail/max_pixels、缓存读写与思考 Token 统计；无自动降档、无账号池、无虚构 Credits。
  - 接入冷启动协调、动态 TTL 预热预算、PTC/Timeline 稳定和历史修剪保护；主机适配器、同源路由、生产设置写入、UI、回放隔离和截断流均有离线回归。
  - Batch、Prime、Responses 内置工具及余额查询不在本线路声明范围。个人版真实 Key 已完成 28 次生成调用验收：16 个个人版通用模型（含别名）、5m/1h 缓存读写、真实 Adapter 的 CoT 密文回放、工具与视觉通过；Decision Preview 的专用接口返回 HTTP 400 后已从通用目录排除。团队版与自然 TTL 到期仍未实测。详见 `docs/qianwen-token-plan-live-acceptance.md`。
  - **验证**：强制 Host/Client/Test/Scripts 类型检查、构建与 npm 打包通过；Qwen 专项 33 例通过；全量 Vitest **387 文件通过 / 3 跳过，6,920 例通过 / 10 跳过，0 失败**。Key 与视觉预算设置行完成同场景 Before/After 几何与截图验收。

## 0.76.1 - 2026-11-16

- **[antigravity-acp / 修复 #112] 独立 ACP server 的登录与模型发现不再被 CLI 专属参数打断**
  - **问题**：ACP 注册表随包提供的是独立 `agy_acp_server`，它本身已通过 stdio 讲 ACP，并不接受完整 `agy` CLI 的 `acp`、`--disable-telemetry`、`--login` 参数。旧启动逻辑把这些参数一律带上，下载的服务端在返回模型列表之前就被拒绝；登录按钮还可能在实际启动失败时报告"已开始登录"。
  - **修复**：按可执行文件解析启动参数——独立 ACP server（含用户配置路径）不再附加额外参数，完整 `agy` CLI 仍保留 `agy acp --disable-telemetry`；协议登录改用服务端声明的 `authenticate` 方法发起，`terminal-login` 回退时才使用 `agy acp --login`。
  - **测试**：新增独立 server 参数、OAuth authenticate、浏览器授权 pending、终端回退与进程早期失败的回归覆盖（16 例）；合并后本地全量 typecheck 0 错误、Vitest 383 文件 / 6883 例通过 0 失败。
  - **顺带修复 CI flake**：`test/request-diagnostics.test.ts` 曾把 `firstByteMs >= 10` 写死，Linux runner 偶发记录到 9ms 导致 CI 的 `Run tests` 失败（本地连跑 5 次均通过）；改为语义正确的 `>= 0` 且不超过 duration 的边界断言。
  - **说明**：0.76.0 的 CI 发布实际成功（registry 传播延迟导致一度查不到），但其构建点早于本修复，因此以 0.76.1 补发，确保 npm latest 包含 #112。

## 0.76.0 - 2026-11-16

- **[网络代理] 代理设置改为按线路隔离：13 条线路各配各的，全局代理块从 ChatGPT 卡片撤掉**
  - **问题**：上一版虽然补上了「不使用代理的主机」入口，但代理仍是**一份全局设置**，UI 又挂在 ChatGPT 卡片里。国内混合网络的真实需求是「国外线路走 Clash、`copilot.tencent.com` 这类国内端点直连」——全局三选一做不到，只能来回切；而切到 `direct` 还会让包装裸 `fetch` 的中间件重新生效，同一份配置在不同线路上的行为并不一致。
  - **改法（契约）**：新增 `LineProxyConfigDto` 与 `LINE_PROXY_PROVIDER_IDS`（13 个真实 route id，含 `claude-subscription` 与模型控制表里 `claude` 别名的映射）；`SubscriptionPreferencesDto.lineProxies` 按线路存 `{ mode, customProxyUrl }`；`normalizeLineProxyConfig` / `mergeLineProxies` 负责 trim、URL 规范化、丢弃非 custom 模式下的陈旧地址、拒绝未知线路 id。
  - **改法（宿主）**：`ProxyManager.resolveActiveProxyUrl(line)` 与 `createFetch({ line })` 按线路解析；`agentCacheKey` 加入线路 id，使不同代理的线路不会共用同一个 `ProxyAgent`；`src/index.ts` 的 25 处 `fetchFn: proxyFetch` 拆成 `proxyFetchFor('<line>')`（含 OAuth、目录、配额、签到与媒体工具），公共请求固定跟随 ChatGPT；`GET /proxy` 提供卡片读取的快照，`GET /status` 附带按线路的 `activeProxies`（凭据已遮蔽）。
  - **改法（迁移）**：偏好 hydrate 时把旧的全局 `proxyMode`/`customProxyUrl` **一次性复制到全部 13 条线路**，幂等且不覆盖已有线路设置；迁移那次写不唤醒偏好 watcher（否则会在 profile 组装窗口里重启 web provider，正是 #18 的启动竞态）。
  - **改法（客户端）**：新增共享组件 `LineProxySection`（三选一 + 自定义地址 + 全局共用直连列表 + 当前生效代理），接入 12 张线路卡；ChatGPT 卡撤掉全局代理块、改用同一组件并复用自身 status 快照；Antigravity 卡以一句边界说明代替开关。
  - **文档**：`docs/configuration.md` 与 README 的代理段落改写为「按线路隔离 + 直连列表全局共用 + 公共请求跟随 ChatGPT + 升级迁移」。
  - **测试**：新增按线路解析（两条线路不同代理、未设置回落 auto、custom 空地址即直连）、dispatcher 按线路隔离、`lineProxies` 合并/清空/非法拒绝、一次性迁移与幂等、路由校验与回显、组件渲染与保存。全量 Vitest **383 文件通过 / 3 跳过，6880 例通过 / 10 跳过，0 失败**；`npx tsc -b --force` 三工程与 `npm run build` 均通过。

- **[网络代理 / 修复 #111] 设置页有了「不使用代理的主机」入口：卡片列表与 `NO_PROXY` 部署列表合并生效，不再只能全局切 `direct`**
  - **问题**：域名级旁路（`shouldBypassProxy` / `ProxyManager.getNoProxyList`）早已实现并有 22 例测试，但它只能从进程环境或 `$DSH_HOME/.env` 的 `NO_PROXY` 到达；设置页「网络代理」只有系统代理 / 自定义 / 直连三档，于是国内混合网络（国外线路走代理、`copilot.tencent.com` 这类国内线路必须直连）只能在两档之间反复全切，而切到 `direct` 还会让包装裸 `fetch` 的压缩中间件重新生效、行为与 `auto` 不一致却看不出区别。
  - **改法（契约）**：`SubscriptionPreferencesDto` / `SubscriptionPreferencesUpdateDto` 新增 `noProxy?: string | null`；`normalizeNoProxyList()` 把逗号或空白分隔的条目去重（大小写不敏感、保留首次拼写与顺序）并统一为逗号分隔；`null` 或只有分隔符表示清除。偏好 schema 默认 `null`。
  - **改法（宿主）**：`POST /preferences/update` 校验 `noProxy` 必须是字符串或 `null`，并按规范形式落库；`ProxyManager.getNoProxyList()` 现在合并「设置卡列表」与「`noProxyReader()` 部署列表」，任一来源抛错只丢弃该来源（此前把整个列表读成空）。
  - **改法（客户端）**：「网络代理」区块新增「不使用代理的主机」输入框与保存按钮（回车亦可保存），保存后用宿主返回的规范形式回填；中 / 英 / 俄三份词条同步补齐，提示文案写明与 `NO_PROXY` 合并的语义。
  - **文档**：`docs/configuration.md` 与 README 的代理段落改为「两个来源、合并生效」。
  - **测试**：新增偏好规范化（逗号/空白、去重、清空、非法值拒绝）、代理合并（卡片主机命中、读取器抛错时保留卡片列表、偏好抛错时保留部署列表）、路由规范化断言，以及设置页用例（输入框存在、保存 POST `{ noProxy }` 并回填）。`npm run typecheck` 三工程全绿；相关 4 个 Vitest 文件 100 例通过。

- **[workbuddy] 同步 2026-11-16 随包模型目录：cn 上新 Hy4 Flash、下线 hy3-x/hy4free，hy3 改为 intl 独有**
  - 按国区与国际区实时 `/v3/config` 刷新 `src/host/workbuddy/model-catalog.ts` 离线兜底表：cn 新增 `hy4flash`/`hy4flash-free`（线上同名 "Hy4 flash"、仅倍率 0.03/0.00 不同，免费档标签写明 Free，避免卡片里两行无法区分）；`hy3-x`、`hy4free` 正式下线；`hy3` 改为 intl 独有。两区共有模型从 7 个变为 6 个；默认勾选集合不变，无需迁移；`UNPUBLISHED_MODELS` 复核仍为空。
  - 跨区合并沿用保守规则，发送值全部不变：cn 把 `deepseek-v4.1-flash`、`glm-5.3-flash`、`minimax-m3.1-flash`、`kimi-k3.1-pro` 的默认服务窗口提到 1M、GLM 输出上限提到 64K/131072，但 intl 未变，合并仍取小值；`glm-5.2` 两区档位（intl high/xhigh、cn low/high/max）交集仍只有 `high`；`deepseek-v4.1-flash` cn 允许关思考而 intl 不允许，合并开关保持关；`glm-5.3` cn 默认档位改为 `max`，合并条目保留两区都接受的 `high`。倍率数值全部未变。
  - 描述文案跟随 cn 最新副本（带厂商前缀）；显示名保持随包拼写（cn 侧 `DeepSeek-V4.1-Flash` 的大小写变化不采纳，与 -sg 兄弟行一致）。显示字段的合并惯例已写入表头注释。
  - **测试**：更新倍率审计（48/49 行带倍率、双区共有 6 行）、`hy3` 倍率访问器、区域边界断言（hy4flash pair 上新、hy3-x/hy4free 下线、hy3 归属）与跨区合并断言（glm-5.2 档位交集、glm-5.3 默认档位、deepseek-v4.1-flash 关思考开关）。
  - **验证**：catalog 探针双区复跑，无遗漏新模型、无未下线旧模型，剩余差异均为有意的保守合并与显示字段惯例；`npm run typecheck` 0 错误；全量 Vitest **383 文件通过 / 3 跳过，6880 例通过 / 10 跳过，0 失败**（与基线一致）；`npm run build` 通过。

## 0.75.2 - 2026-11-15

- **[antigravity-acp / 第二轮审查] 辅助请求不再杀掉正在读的主回合、登录命令修正且失败可见、配额与风控拒绝不再重试**
  - **辅助请求误杀主回合（最严重）**：harness 在 `request/header` 落盘后立刻并发发出会话标题请求，与主回答共用同一个 `sessionId`；`run()` 里「是否辅助请求」的判断原本排在 live 查询之后，于是只有一条消息的标题历史必然 `canContinue === false`，直接 `closeTurn` 掉用户正在读的主回合。另一个分支同样致命：两个请求都在 `live` 为空时通过判断，后写者覆盖前者，前者结束时 `live.get(id) === turn` 为假，既不 park 也不 release —— 进程、MCP 桥与 `activeTurns` 一起泄漏，四次新会话后整条线开始报 `RATE_LIMIT`。改法：辅助判定前置，辅助回合不注册 live 条目，所有结束路径统一走幂等的 `finishTurn()`（`closed` 标记保证只结算一次；丢了 live 归属的回合改为 release 而不是 park）。
  - **登录命令拼错且失败静默**：`launch.args` 已含 `acp`，旧实现 `slice(0, -1)` 再补 `'acp', '--login'`，实际送出 `acp acp --login`；stderr 被 `resume()` 丢掉、退出码无人观察，被 CLI 拒绝时仍返回 `started: true`。现在改为 `[...launch.args, '--login']`，并用 `LOGIN_FAILURE_WINDOW_MS`（1 s）观察 spawn 错误与非零退出，把 CLI 自己的句子带进 `error`；超过窗口即视为已脱离，`LOGIN_LAUNCH_BUDGET_MS` 之后停止监听。`startLogin` 因此变成 async（路由本来就 `await`）。
  - **取消被归成可重试的断连**：`abortError()` 是普通 `Error`，在 `asLlmError` 的兜底分支变成可重试的 `ACP_DISCONNECTED`。watchdog 与 `llm-retry` 都会在 `signal.aborted` 时短路，所以现网没有真的重跑，但分类是错的；现在显式归为 `ABORTED`。
  - **配额/风控拒绝被重试两次**：除 `-32000/-32602/-32601` 外的 `AcpError` 全部映射为可重试的 `ACP_RPC_ERROR`，于是配额耗尽、限流、服务条款与验证类拒绝会在同一账号上再撞两次。新增错误码 `ACP_UPSTREAM_BLOCKED`（不可重试）：错误文本出现 429/403、`quota`、`rate limit`、`resource_exhausted`、`verification`、`unusual activity` 等信号时按它上报，其余仍归 `ACP_RPC_ERROR`。`refusal` 依旧是 `ACP_REFUSAL`。
  - **同进程复用时的会话串音**：`session/cancel` 是通知不是屏障，`closeTurn` 不等待旧 prompt 结算就把进程放回池；两处 `onSessionUpdate` 都忽略帧里的 `sessionId`，旧会话尾帧可能被追加到新回答。现在按 `sessionId` 过滤（帧里没带 id 时保持旧行为，避免把不重复 id 的服务端写死）。
  - **被动读取在静默下载与每分钟冷启动**：`GET /status` 在启用状态下会解析可执行文件（找不到就下载归档）并探活（登录缓存 TTL 60 s，卡片/总览/胶囊各轮询一次）。改法：新增 `AcpBinaryCache`（5 分钟、单飞）与 `download: false` 被动解析（找不到就报告，不安装），登录缓存 TTL 提到 10 分钟；`GET /status`、`GET /settings` 是被动读取，只有 `POST /refresh`、`GET /login/status`、`POST /settings` 与真实回合/自检才允许下载或强制探活。
  - **子代理**：声明 `agentOptions` 能力后，调用方选的模型与思考档位会以 `session/set_config_option` 下发到子会话（模型被拒让该次委派失败，档位被拒按官方默认继续；`maxTokens` 因 ACP 无法表达被丢弃），并为委派加上独立并发预算（默认 4，超出返回 `ACP_SESSION_LIMIT`，不与主对话的 `maxActiveTurns` 争抢）。
  - **一并清理**：`catalog.readCatalogFrom` 与主会话共用 `types.preferAuthMethod()`（原来 catalog 硬编码 `oauth-personal`，可能请求服务端未公布的方法）；删除 `McpBridge` 的死状态 `withdrawn` 并把 `pendingCount` 的注释改成它真正的语义（`parked` 而非 `pendingResponses`）；`sendPrompt` 只解析一次 `usage`；卡片去掉不可达的「已登录」分支并接上一直没渲染的「恢复自动查找」按钮；`scopeHistory` 三语改写成跨轮停放复用的真实行为。
  - **测试**：新增 `antigravity-acp-login.test.ts`（命令行为 `acp --disable-telemetry --login`、失败带 stderr、1 s 内返回）与 `antigravity-acp-subagent-runs.test.ts`（模型/档位在 prompt 之前下发、超预算拒绝、预算随结算归还）；`antigravity-acp-session-reuse.test.ts` 增「标题请求不取消正在读的主回合」，`antigravity-acp-adapter.test.ts` 增「旧会话帧被丢弃」与「配额拒绝只报一次且不可重试」；`antigravity-acp-routes.test.ts` 增被动/显式分档断言；`antigravity-acp-binary.test.ts` 增 `download: false` 不 fetch 与缓存不把被动 miss 交给主动调用方。辅助请求与帧过滤两条用例做过反向改动确认会变红。
  - **验证**：`npm run typecheck`（三工程）全绿；`npx vitest run antigravity` **24 文件通过 / 1 跳过，138 例通过 / 1 跳过**；全量 Vitest **383 文件通过 / 3 跳过（386），6866 例通过 / 10 跳过（6876）**，0 失败（0.75.1 基线为 381/3 文件、6854/10 例）。真机 `agy` 回归仍未做，探针用例仍为跳过状态。

- **[antigravity-acp / 第二轮复查补刀] 总览卡不再静默下载、复用窗口不再漏旧帧、拒绝词表补齐真实码**
  - **总览卡绕过被动分档**：上一轮只把 `GET /status` 分了档，订阅总览卡的 `read()` 却直接调 `AcpAuthCache.read()`，而探活闭包传给 `probeAuthWithLaunch` 的是 `download: true` 的 `resolveAntigravityLaunch`——打开总览页、缓存为空或过期时照样会下载官方 ACP server 并冷启动 `agy` 探活。现在探活走单独的**不允许安装**的解析路径（没装即回答 `authenticated: false`），下载只发生在真实回合、刷新点击、自检与显式设置变更。
  - **温进程复用窗口的旧帧**：`ownsSession` 最初在「本轮还没有 session id」时一律放行，而温进程是**先重装 handler 再等 `session/new`**，这段窗口里带旧 `sessionId` 的帧会混进新队列。现在：不带 id 的帧仍放行（服务端不重复 id 也要能用），带 id 但本轮尚无 id 一律丢弃。用例改成在第二次 `initialize` 之前发脏帧（旧用例把脏帧跟在 `prompt` 之后，恰好绕过了窗口），反向改动会变红。
  - **拒绝词表**：补 `VALIDATION_REQUIRED`、`PERMISSION_DENIED`、`ACCOUNT_DISABLED`/`ACCOUNT_SUSPENDED`、`POLICY_VIOLATION`；`tos` 补前置词边界（原来会把 `photos` 这类词判成条款违规）。`CAPACITY_EXHAUSTED` 故意不列入不可重试：容量耗尽属于瞬时故障，重试才是正确动作。另外错误文本里的 `Authentication required` 现在直接归 `ACP_AUTH_REQUIRED`，不再落到可重试的 `ACP_RPC_ERROR`。
  - **文案与单飞**：被动解析的句子不再被 `missingBinaryMessage()` 二次包装成「且无法下载」（新增 `AcpBinaryDiagnostics.deferred`，路由按原样呈现）；`AcpBinaryCache` 记住 in-flight 读取是否允许安装，不允许安装的读取不会再回答一个允许安装的调用方。
  - **收尾**：`dispose()` 给正在拆除的 turn 补 `closed = true`；`GET /login/status` 在 README 侧文档与 CHANGELOG 中误写为 `POST` 的问题已改；line-plan 6.8 之前提前标注的 `0.75.2` 改回「未发布」。
  - **测试**：新增/加固 5 例——复用窗口脏帧、`VALIDATION_REQUIRED` 与 `photos` 对照组、`Authentication required` 归类、被动 miss 的 `deferred` 标记、被动读在飞时主动调用的升级重解析。前两例做过反向改动确认会变红。
  - **验证**：`npm run typecheck`（三工程）全绿；全量 Vitest **383 文件通过 / 3 跳过（386）、6870 例通过 / 10 跳过（6880）**，0 失败；`npx vitest run antigravity` **24 文件 / 142 例通过 + 1 例跳过**。真机 `agy` 回归仍未做。


## 0.75.1 - 2026-11-15
- **[antigravity-acp / 修复 #110] 冷重放不再对着「最后一条 user 消息」猜当前请求：引用真人请求 + 单份指令 + 有界纯文本档案**
  - **问题**：0.74.1 的重放兜底把「当前任务」写成「history 里的最后一条 user 消息」。DSH 会在真人输入之后追加 `source.kind !== 'user'` 的合成消息（插件召回、时间快照、进度提醒），照字面执行时锚点选中的是 `Time sampled while preparing turn 2: ...` 而不是用户那句「A。记得把改进建议也写进 README。」；同一次重放还把每轮带回来的 `system` 快照与全部工具流原样倾倒——报告方真机实测 183 条消息的会话累计 11 份 system（1,237,345 字符）、单次冷重放 1,451,598 字符，几十个字符的最新指令被前文淹没。只看报告的话要记住：只修行 ① 的 v1 在真机长会话里仍复现，两处一起修才恢复。
  - **改法**（只动 `fromMessage === 0` 的冷重放路径；增量路径与 `coveredMessages`/`fingerprint` 一字未改，会话复用门禁不变）：① 用 `source.kind === 'user'` 从后往前定位真人请求（旧代际消息没有 source 时按真人处理，宁可选错也不把真人请求当合成上下文），把它**逐字引用**两次——`[active request for this turn]` 紧跟指令、`[current human request]` 在 `[history boundary]` 之后，并把锚点文案里的「LAST user message」改成「合成上下文不是请求」；② 每个角色只重放最新一份 `system`/`developer`；③ 估算超过 `REPLAY_COMPACT_TRIGGER_CHARS`（200,000）时改走存档：只保留真人 user 与 assistant 的纯文本，近→远、总预算 60,000、单条上限 12,000，工具调用/结果/推理/旧图片与合成上下文全部剔除并给出保留/省略计数；当轮请求自己的图片与文件附件改追加在请求之后，否则档案模式会把唯一相关的那张图一并丢掉。
  - **附带修复**：`canonicalBlock()` 遇到**没有 attachment 引用**的内联图片（`data`/`base64` 形态）会在算前缀指纹时抛 `Cannot read properties of undefined`，整次 prompt 构建直接失败；现在读不到 attachment id 时降级为空串。
  - **测试**：`antigravity-acp-history.test.ts` 新增 5 例（合成 user 劫持末尾锚点、无 source 视为真人、重复 system 只留一份、超预算存档保留最新 assistant 且长度受控、请求自带图片跟到末尾）；`antigravity-acp-session-reuse.test.ts` 原先断言的旧锚点文案改为新契约（`[history boundary]` + `[current human request]` + prompt 以请求结尾）。
  - **验证**：`npm run typecheck` 三工程全绿；全量 Vitest **381 文件通过 / 3 跳过（6854 例通过 / 10 跳过 / 0 失败）**；`npm run build` 通过。真机 `agy` 回归（探针指令零工具误调、跨轮引用「方案 A」）是报告方环境的结果，本仓库这一轮只有离线单测证据。

- **[kimi-code / 缓存卡片] 「缓存写入」不再把「上游没上报」画成 0：区分「报了 0」与「从未上报」**
  - **问题**：设置页缓存卡片中，「本次输入」那行诚实写着「缓存写 未报告」，而下面「缓存写入」行把同一个事实渲染成 `0`。一个累计 170 条请求、47 万命中 token 的会话里，这张卡自相矛盾，读起来就是「统计没取到」。
  - **证据（真实探测，非推断）**：用本机凭据对 `api.kimi.com` 冷/热各发两次并打印原始 `usage` 与全部响应头——chat-completions 的热请求只有 `prompt_tokens_details.cached_tokens`（冷请求连 `prompt_tokens_details` 都没有），Anthropic 面则显式给 `cache_creation_input_tokens: 0`；两条线路都没有任何 `Msh-Usage-Cache-Write-Tokens-*` 头。即：mapper 没有丢字段，这条线路的前缀缓存自动生效，读侧有数、写侧上游根本不报。本机 durable 记录里 170 条请求的 `cacheWriteTokens` 也全是 `null`。
  - **改法**：`KimiCodeCacheStats` 增加粘性 `cacheWriteReported`（按会话/账号累积，跨轮不回退），`noteSessionCacheState` 把它写进 durable 记录（老记录缺该字段读作「沉默」）；`KimiCodeCacheStatsDto.cacheWriteTokens` 改为 `number | null`——从未上报即 `null`，卡片沿用既有 `tokenCount(null) →「未报告」`，显式 `0`（Anthropic 面）仍原样渲染 0。5m/1h 头部分桶与其它线路的写侧形状不变。
  - **测试**：新增 3 例（chat 线沉默 → DTO `null`；Anthropic 显式 0 → `0`；一次上报后后续沉默不回退）、卡片 UI 1 例（`null` 渲染「未报告」）、durable 记录 1 例（跨重启保留、老记录仍读作沉默）；`test/cache-warmup-kimi-observer.test.ts` 的整条记录断言补 `cacheWriteReported: true`（该 fixture 确实是显式 0）。保留一次性探测脚本 `scripts/probe-kimi-cache-write.probe.ts`，线路将来若开始上报写侧可复查。
 全面梳理并同步 README、核心参考文档、AGENTS 规范与入口 JSDoc 注释**
  - **跨代际版本与导出对齐**：将 `README.md`、`docs/architecture.md` 与 `src/entry-tool-result-pruner.ts` 的 DSH Harness 兼容上限统一更新为 `0.2.2-rc.3`（补充 `0.2.2-rc.3` 的 `LlmError` 错误码收窄兼容与 `resolveImageAttachmentAccess` 三参签名说明）；在 `AGENTS.md` 与 `docs/architecture.md` 补齐第 13 条线路 `antigravity-acp`、`./codemode`（`src/entry-codemode.ts` / `lib/codemode.js`）子入口导出、宿主/客户端 `codemode`、`subagent`、`dispatch-ledger` 目录结构及 16 个强类型 `LocaleNamespaceMap` 命名空间。
  - **供应线路与工具手册补全**：在 `docs/providers.md` 目录与第 1 节线路总览表补齐 `antigravity-acp`，将 OpenDesign 随包模型数量修正为 41 款（与 `MODEL_CATALOG` 对齐）；在 `README.md` 与 `docs/cache-warmup.md` 补充 `./codemode` 工具集（`code_run` / `code_tools_*`）及 `cache_warmup_result` 的 `query` 纯文本字面量定位能力；在 `docs/troubleshooting.md` 补充 `antigravity-acp` 停用（`ACP_DISABLED`）与 `agy` 可执行文件排障条目。
  - **配置、并发闸门与环境变量速查补齐**：在 `README.md` 与 `docs/configuration.md` 补齐 `cacheAffinity`、`teamPolicyCacheGuard`、`timelineCacheGuard`、`toolRunawayGuard`、`mediaTools` 配置项，以及 `DSH_KIMI_CODE_CACHE_AFFINITY`、`STEPCODE_*`、`QODER_CLI_*`、`DSH_ANTIGRAVITY_ACP_BIN` 环境变量；将 `docs/configuration.md` 与 `docs/provider-runtime-controls.md` 的 `DSH_PROVIDER_CONCURRENCY` 线路键列表与 `CONTROLLED_PROVIDERS`（13 条线路）完全对齐。
  - **核心入口注释修正**：修正 `src/index.ts` 与 `src/entry-progress-updates.ts` 中 `progressUpdatesLanguage`（补齐 `ru` 俄文）、`mediaTools`（修正为四个媒体工具）、`subagentModelInheritTools` 默认值、`cacheWarmup` 作用范围及多账号池数量等 JSDoc 注释。

## 0.75.0 - 2026-11-14

- **[antigravity-acp / 停用即静默] 关掉开关后不再拉起 `agy`：模型目录、状态接口、订阅卡与子代理四处补齐门禁**
  - **问题**：`enabled: false` 原本只挡住 `listModels` 的返回值，却挡不住副作用——`listModels` 先读目录再判开关，状态接口每次都解析可执行文件并探测登录，订阅总览卡与输入框胶囊定时轮询同一条路由，子代理后端则完全没有 `enabled` 判断。用户把线路关掉之后，`agy` 仍会在每次页面渲染、每次选择器刷新、每次委派时被拉起，一次登录探测就是一个完整进程加一次 `session/new`。
  - **改法**：`listModels` 先读开关再读目录（与 Kimi/Ollama 同序）；`readStatus` 增加停用快路径，只回答设置文档本身，不解析可执行文件、不探测登录、不读目录快照；hub 总览卡的 `read` 同样在探测前返回；子代理 `start()` 在停用时以 `ACP_DISABLED` 拒绝，且在解析可执行文件之前。
  - **卡片文案**：停用后不再显示红色「未登录」与「未找到可用的 agy」——这两个诊断都从未执行过。改为中性文案「线路已停用，未查询登录状态 / 未检测运行环境」，中英俄三语齐备。
  - **文档纠错**：README、`docs/providers.md`、`docs/antigravity-acp-line-plan.md` 与 CHANGELOG 0.72.0 条目四处都把这条线路描述成出厂即停用（`enabled: false`、须显式打开），与代码及 `test/antigravity-acp-default-state.test.ts` 的 `enabled === true` 断言直接矛盾（首次提交 `4414123` 起就一直是 `true`）。四处统一改为「默认启用、可随时关闭」，并新增文档守卫用例：任何提到 `antigravity-acp` 的段落不得再出现该停用表述。
  - **验证**：`npm run typecheck` 三工程全绿；全量 Vitest **381 文件通过 / 3 跳过（6844 例通过 / 10 跳过 / 0 失败）**；`npm run build` 通过并复核构建产物（`listModels` 已先读开关、`ACP_DISABLED` 已打包）。新增 6 条守护用例：停用时不读目录、不解析可执行文件、不探测登录、子代理拒绝委派、卡片不谎报状态、文档不再把这条线路写成出厂停用。

- **[timeline-cache-guard / 新守卫] 冻结实验性 Timeline 插件的规划段与任务工具描述，避免中途改语言/写作提示词刷掉整段前缀缓存**
  - Timeline 插件把 `language` / `uiLanguage` 拼进 `timeline:planning` 系统段，把自定义 `taskPrompt` 挂在 `timeline_tasks` 的描述 getter 上，两者都是 volatile。Kimi Code 与 MiniMax Code 未声明 `systemPromptUpdate: 'in-history'`（协议面只有一个头部 system 槽位），系统段一改就是整段前缀重建。
  - 守卫按会话冻结首次装配到的正文，后续变更改为**尾部用户消息**投递一次；同时在 `tools.definitions` 层冻结该工具描述。只对名单内线路生效，未安装 Timeline 时只记一条 warn。开关 `timelineCacheGuard` 默认开启、volatile 热生效。

- **[kimi-code / 前缀缓存] 带前缀的辅助请求不再换号、不再污染漂移快照**
  - Timeline 定时报告与压缩摘要都携带会话自己的 system prompt 与历史，必须跟随持有该前缀的账号；只有无工具的标题请求没有需要保护的前缀。
  - 辅助请求同时停止读写前缀漂移快照：它们缺失的工具表原本会被记成一次「tools」重建，再在下一次主轮被重复归因。

- **[tool-result-pruner / 可观测性] 守卫裹不到 pruner 时记一条可操作告警**
  - 跨 realm 的守卫是一层纯旁路：当 pruner 位于它看不见的 realm 时，它静默不做任何事，而 kimi-code 的历史照常被裁剪、每轮重建缓存前缀。现在连续三个 agent 事件没有一次包住实例，就记一条告警。

## 0.74.1 - 2026-11-14

- **[antigravity-acp / 修复 #109] 跨轮复用 ACP 会话：每条用户消息不再新开 conversation 并全量重放历史**
  - **问题**：`pump()` 在正常结束时就把 live turn 删掉、进程还回池，于是 `run()` 的 `canContinue` 门禁只对「轮内被工具调用打断」的续跑有效。用户每发一条消息都走 `session/new` + `buildPrompt(..., 0)`：整段历史被拼成**一个** prompt 下发（实测第 4 轮重放 91 条消息 / 243,323 字符 / ≈7 万 token）。ACP 里没有「当前任务」的锚点，长会话里「按A执行」这类短指令被淹没，模型转而重跑会话的第一条指令，或对已完成的子任务重复派发子代理。
  - **跨轮停放会话**：正常结束的 turn 连同 `{client, bridge, acpSessionId, covered, fingerprint, tools}` 存入 dormant 表（默认上限 2、闲置 5 分钟后回收）；下一条消息若「前缀指纹未变 + 工具目录未变 + 进程存活」则只发送增量 prompt。换模型/思考档位时用 `session/set_config_option` 在**同一 conversation** 内切换（已实测保上下文），被拒即回落冷启动。
  - **重放兜底锚点**：必须重建会话时（压缩、改写、工具集变化、进程死亡），在重放 prompt 末尾追加 `REPLAY_ANCHOR_INSTRUCTION`：history boundary + 当前任务=最后一条用户消息 + 不重跑已完成请求 + 短指代对照紧邻 assistant 消息。首轮与增量 prompt 不带锚点。
  - **中止路径**：`pump` 未正常结束时先发 `session/cancel`（ACP 通知，不等待应答）再把进程放回 idle 池，abort 后不再连进程一起丢；删除遗留的空 `if (turn.awaitingHarness) {}`。
  - **辅助请求不污染会话**：会话标题（`purpose: 'session-title'`）与压缩（`purpose: 'compaction'`）用的是同一个 `sessionId` 但历史独立，现在既不消费 dormant 会话也不在结束后停放覆盖它。
  - **catalog TTL 60s → 15min**（与 `codex-catalog.ts` 同值）：一次刷新要 spawn 整个 `agy`（244 MB 量级），而卡片每次渲染都会读目录；手动「刷新」仍走 `force: true` 立即拉取。
  - **验证**：`npx tsc -b --force` 通过；新增 `test/antigravity-acp-session-reuse.test.ts`（7 例，脚本化 ACP 服务端把每帧写 JSONL，断言实际下发内容、会话 id、`set_config_option`、`session/cancel` 与进程 spawn 次数）；`antigravity-acp-history.test.ts` 补锚点与工具目录指纹用例；`antigravity-acp` 全部 13 个测试文件通过。

## 0.74.0 - 2026-11-14

- **[tool-runaway / 确定性零增量守卫] 下沉连续同族报错与无变化后台轮询检测至全受控线路共享**
  - 将原 `minimax-code` 独有的 `same_error_family`（同一工具切换参数但连续报同类错达 3 次）与 `polling_repeat`（`job_output` / `task_output` 非阻塞轮询且输出无变化达 3 次）及错误归一化原语下沉至 `src/host/common/tool-runaway.ts`，接入 `ExactRepeatBreaker` / `KimiRepeatBreaker` 并统一受 `toolRunawayGuard` 开关控制。
  - 保留 `kimi-code` 同名同参第 12 次强停，同时豁免后台轮询工具计入同参强停，且对正常多轮不同路径的只读探索保持零提醒、零拦截。
- **[cache-warmup / 字面量定位] `cache_warmup_result` 支持按大小写敏感纯文本 `query` 跳转**
  - `FileResultReferenceStore.page` 与 `cache_warmup_result` 新增可选 `query` 参数（纯文本模式）：支持从字节 `offset` 起检索字面量子串，命中时自动对齐逻辑行首（兼容普通 `\n` 与单行 minified JSON 转义 `\n`），并在超长单行下通过 UTF-8 安全的 Anchor Guard 保证命中词落入当页；未命中返回 `matched: false` 空页而不报错，配合 `nextOffset` 可连续定位下一处匹配，且查询词不写入指标日志。
- **[dispatch / 执行经济与验收边界] 收紧同批读取与异构验证提示词约束**
  - 明确仅对已知路径且互不依赖的文件同批读取（未知路径先探测后读取，防盲猜撒网）；验收阶段在无代码或配置变更时不重复运行已通过的同一等价检查，但仍须执行尚未跑过的 `typecheck` / 构建等异构检查。`agent.cordis.yml` 与 `src/host/agent-preset.ts` 保持逐字节一致。
- 升级 DSH 宿主基线至 `^0.2.2-rc.3` 并前瞻兼容 `deepseek-harness` `master` (`39163dd30f7`)：
  - 将 `package.json` 中 18 个常规 `@deepseek-ai/dsh-*` `peerDependencies` 扩展至覆盖 `^0.2.2-rc.3`（保留 `0.1.2-alpha.5` 起全代次范围），可选 peer `@deepseek-ai/dsh-tool-executor-native` 覆盖 `^0.2.2-alpha.3 || ^0.2.2-rc.1 || ^0.2.2-rc.2 || ^0.2.2-rc.3`，全部 22 个 `@deepseek-ai/dsh-*` `devDependencies` 升级为 `^0.2.2-rc.3` 并完整重建 `package-lock.json`（69 个 `@deepseek-ai/*` 条目，含全部 10 个跨平台 `node-addon-require-builtin` 可选依赖键）。
  - 在 `src/host/common/llm-compat.ts` 收敛 `LlmError` 构造签名兼容桥：保持运行时与原生 `LlmError` 同引用不变，编译期将第 2 个参数 `code` 从 `0.2.2-rc.3` 收窄的 `BuiltinLlmFailureCode` 放宽为 `string`（并导出 `LlmErrorOptionsCompat` / `LlmErrorConstructorCompat`），将全仓 19 处抛出自定义错误码的导入站点统一切换至 `llm-compat.ts`。
  - 在 `src/entry-plan-mode.ts` 与 `test/plan-mode-fork.test.ts` 对齐 `master` 结构化计划模式错误：基于全世代可导出的 `HarnessError` 新增并导出 `PlanModeError` / `PlanModeErrorCode`，新增内部 `PlanToolArgsError`（`INVALID_ARGS`）与 `PlanToolContextUnavailableError`（`TOOL_CONTEXT_UNAVAILABLE`），替换 `exit_plan_mode` 内全部 6 处裸 `Error` 并完整保留原错误消息文案。
  - 在 `src/host/compaction-policy-guard.ts` 与 `test/kimi-cache-guards.test.ts` 对齐 `master` 的 `compactionAnsweredRoute`：在 `observeFrom` 中补充安全读取 `agent.model?.current?.()` 并从后向前观测 `summarize` 输入 `messages` 尾部 `assistant` 消息自带的 `source: { provider, model }`。
  - **[codemode / `code_run` 改进]** 对齐上游 PTC 运行时与 `tool-executor-ptc` 机制升级（保留 `dispatch` 预设原有 `interrupt_agent` 配置）：
    - 在 `src/entry-codemode.ts` 修复 `host.programImage` 调用 `@deepseek-ai/dsh-llm` `resolveImageAttachmentAccess` 的 3 参数签名 `(attachments, mapHostPath, ref)`（并保留单参测试桩兜底），恢复 `cua` 截图（无 `file_path` 字段）在 `code_run` 内的一等公民 `PtcImageLike` 句柄与 `inspect` 联动（未消费时仍自动 `deferContext` 兜底）。
    - 在 `src/host/codemode/rules.ts` 同步上游 `#8275` 常驻 REPL（`scoped-repl` / `repl` / `script`）提示词规则：区分常驻 REPL 与 `function-body`，禁止常驻模式下写顶层/分支早退 `return` 并优先引导 `inspect(...values)`；说明动态 `await import('./src/x.ts')` 相对路径锚定会话初始工作目录、`process.cwd()` 与相对文件读写跟随每次调用目录；补充顶层作用域拷贝防坑约束（防 `let x = x + 1` / 块内 `var` / `__$binding_*`）；并在常用返回值索引追加 `` `subagent` → `{ kind, name }` ``（同一部署下保持逐字节恒定）。
    - 在 `src/host/codemode/transport.ts` 当结构化 `result.output` 已含显式 `inspect` / 图片 / 文本块时抑制隐式末尾完成值 `result.value`，防止状态赋值语句把巨型对象打入上下文，同时保留空 `output` 下单表达式直出结果。
    - 在 `src/host/codemode/transport.ts` 与 `src/entry-codemode.ts` 对齐 `#7869` 未开放沙箱参数（`runtime.sandboxMode === undefined`）前置拒绝及上游结构化错误分类，新增并导出 `CodemodeArgsError`（`ToolArgsError` / `INVALID_ARGS`）、`CodemodeContextUnavailableError`（`TOOL_CONTEXT_UNAVAILABLE`）与 `SandboxEscalationError`（`SANDBOX_ESCALATION_*`），并按 `ptc.ts:668` 保留 `HarnessError` 与 `AbortError` 身份、为 `CodeRunFailedError` 传递 `{ cause }`。
  - 验证结果：主仓库（`0.2.2-rc.3`）强制 `tsc -b`、`test/tsconfig.json`、`scripts/tsconfig.json`、`npm run build`、`npm ci --dry-run`、`npm pack --dry-run`（982 files / 4.4 MB）全绿，Vitest **379 passed | 3 skipped (382)** 文件、**6796 passed | 10 skipped (6806)** 用例；`0.2.2-rc.1` clean-room（50 个可达 DSH 包）强制 `tsc` 全绿、复跑 Vitest 同为 **379 passed | 3 skipped (382)** / **6791 passed | 10 skipped (6801)**（前序升级基线）；`0.1.5-rc.1` clean-room（36 个可达 DSH 包）排除 3 个缺失 `0.2.2+` 包的 generation-bound 文件后 Vitest **376 passed | 3 skipped (379)** 文件、**6734 passed | 11 skipped (6745)** 用例，0 失败。

## 0.73.0 - 2026-11-13
- **[antigravity-acp / 读图修复] `read_image` 的像素现在真的会回到 agent 手里**
  - **问题**：用户反馈这条线路「读不了图」。工具调用链本身是通的——`read_image` 确实经回环 MCP 桥交回 DSH 执行——但结果回传把图片丢了：`collectToolResults` 只取 `type === 'text'` 的块，图片块被过滤成空串，桥又只能发 `{type:'text'}`，agent 收到的是一条**空内容**，看起来就和「工具什么都没返回」一样。
  - **修复**：结果收集递归取出 `image` 块，用与提示词相同的 `imageBlockToInline` 解析（受 12 MiB 内联预算约束）；`McpBridge` 按 MCP 规范回 `text` + 每个 `{type:'image', data, mimeType}`，纯图片结果也带一条非空文本占位，避免出现空 `content` 数组。
  - **验证**：新增 `test/antigravity-acp-image-result.test.ts`——脚本化 ACP 服务端在 `session/new` 里读出桥描述符并**真的发一次 HTTP `tools/call`**，断言回传内容含 `image:image/png:` 与 base64 前缀；反向对照（把图片分支短路）该用例变红。桥的单元测试补一条「纯图片结果不能是空 text 块」。全量 Vitest 379 文件 / 6789 例通过 / 0 失败。
- **[antigravity-acp / 修复 #108] 主模型线路不再「一轮就结束」：原生工具改为记录并继续，桥工具恒定放行**
  - **问题**：这条线路只有一轮。默认 `permissionPolicy: "reject"` 下模型想干活就直接 `end_turn`，改成 `allow` 后又变成 `ACP_NATIVE_TOOLS_UNSUPPORTED`。根因是**两道互相独立的闸门**：① `session/request_permission` 对桥工具和原生工具一视同仁，默认回 `cancelled`；② `session/update` 里一出现非桥 `tool_call` 就无条件抛错取消整轮。agy 的事件顺序是 `tool_call` → `permission` → `tools/call`，所以第②道**先于权限请求**触发，设置改成 `allow` 只是换一种失败方式。
  - **桥工具恒定放行**：名字带 `mcp_dsh-bridge_` 前缀的权限请求一律回 `allow_once`——它交回 DSH 后由 DSH 的权限预设把关，在这里拒绝等于把唯一受控的通路关掉；只有 agent 自带工具受 `permissionPolicy` 约束。
  - **`permissionPolicy` 默认值改为 `allow`**：ACP 卸载不掉 agent 的内置工具，默认每问必拒只会让多步任务永远跑不完。严格答案仍然保留为可选项；解析函数以 `allow` 兜底，损坏值不会落回 `reject`。卡片上「推荐」标记同步移到「自动批准」，选项顺序与默认值一致。
  - **新增 `nativeToolPolicy` 设置（默认 `allow`）**：命中自带工具时在对话里写一条可见记录（工具名 + `rawInput`/标题），同一个调用只记一次，本轮照常继续；`cancel` 保留旧的严格行为。共享 DTO、设置文档、路由读写与设置卡三处（中/英/俄）同步；损坏的设置值回落默认，不会静默把线路切进严格模式。
  - **标题生成不再报错**：ACP 没有 `maxTokens`，而 harness 的标题服务固定传 64 token 上限，原实现把这类请求整个拒绝为 `ACP_UNSUPPORTED_OPTION`。现在 `maxTokens` 被丢弃而非拒绝（约束的是调用方仍会完整读到的回答，丢的只是上限）；`temperature` / `stop` 会改变产出内容，仍然显式拒绝。
  - **卡片文案**：下拉项去掉 `allow_once` 这类协议常量（`自动批准（推荐）`），说明文字不再点名 `ACP_NATIVE_TOOLS_UNSUPPORTED` 等内部错误码，改为直接描述行为。
  - **验证**：`npx tsc -b --force` 通过；全量 Vitest 378 文件通过 / 3 跳过（6787 例通过 / 10 跳过 / 0 失败）；`antigravity-acp-native-tool.test.ts` 从 2 例扩到 6 例（宽松默认可见记录 + 正常结束、同一调用只记一次、严格模式仍报错、桥调用恒放行、自带工具默认被拒），设置/路由/卡片各补针对性用例。
- **[cache-warmup / 批量结果投影] 让 `code_run` 的批量返回值也能被投影，并收紧补读页大小**
  - **问题**：真实会话里最贵的工具输出几乎全是「程序里批量 `tools.grep` / `tools.read` / 批量改写后整包 `return`」的数组，它们恰好撞上宿主 50K 字符渲染上限；而投影器只认**对象信封 + 单个日志字段**，这些形状一律落到 `verbatim-unparsed`。实测 22 步 30k+ 输出贡献了 34.9% 的新增 token，其中 9 次被截断就在截断点重复消费。
  - **新增 `batch-results` 策略**：`[{path, lineNumber, line}]` → 按文件计数；`[{path, before, after}]` → 只列路径与前后篇幅（正文是模型刚写进程序的入参，回显不携带新信息）；`[{path, lines}]` 与「路径 → 带行号正文」映射 → 文件数、行范围与行数。实测 115 KB 批量读取降至 671 字符、50 KB 批量改写降至 602 字符。
  - **保守闸门不变**：只认 PTC 传输工具；行号必须完整连续递增；源码类批次只在**明确导航**或**结果已被宿主截断**时换成大纲（截断时尾部早已不在上下文里，「完整索引 + ref 全文」严格优于半截正文）；形状不完整一律回原文。
  - **补读页上限 64 KB → 25 KB**：补读的每一页都会原样进入下一轮提示，一次 45 KB 的整页重读等于把预览省下的又付一遍。引导词与工具描述同步写明「小页补读、批量结果先过滤再返回」。
  - **验证**：`npm run typecheck` 通过；全量 Vitest 378 files passed / 3 skipped（6781 passed / 10 skipped）；`npm run build` 通过；新增 7 项投影用例覆盖批量 grep/改写/读取/映射、spill 触发、形状不全回退与非 PTC 不受影响。

## 0.72.0 - 2026-11-13
- **[dispatch / 提示词与流程减负] 精简调度模式常驻提示词、消除过度要求并增加外部先例检索**
  - **流程减负（7 项优化）**：① **R-G 访谈收敛去重**：决策前沿清空（所有未决问题答完）即收敛进入 R9 计划模式，不再额外多问一轮“确认共识”；② **R9 同回合推进**：`enter_plan_mode` 之后在同回合下一步（`next step`）完成只读探索并调 `exit_plan_mode`，防止空手断回合；③ **R7 待办与文档减负**：L0 免维护 `todo_write`，仅委派任务项记运行次数，移除每回合末罗列待办账龄（`age in turns`）的冗余指令；④ **R2 按需查路由**：仅在需要委派子代理时调 `list_subagent_models({})`，移除 `[State: Unlisted]` 下的交付总结免责声明；⑤ **R0 / G3 去呆板化**：L0 免输出 `"Tier + Rationale"` 标签直接执行，`ask_user_question` 直接使用工具结构化字段而不重复手写拼接正文；⑥ **Dispatch Ledger 子代理减负**：协调者首次委派前调一次 `dispatch_ledger {action:"self"}`，子代理可直接复用收到的 `dsh-mandate-v2` 头部字段或回合末直接回报；⑦ **进度播报分级**：仅 L2、含子代理委派或长耗时任务强制开场+收尾各一次 `progress_update`，豁免 L0 与短平快本地 L1（L1 按需播报）。
  - **外部先例检索（避免闭门造车与重复造轮子）**：`G4` 与 `plan-mode` 只读探索指引新增外部先例检索路径——除排查本地代码库与 `AGENTS.md` 外，要求主动联网检索 GitHub 文档/开源仓库、官方文档、研究论文与技术规范，优先复用成熟方案（`target_basis: existing-standard`）。
  - **提示词全面瘦身**：合并跨段落重复条款、剥离宿主内部实现解说并收紧 `Anti-Patterns`，将常驻 `persona.config.prefix` 从 ~18,900 字符压缩至 14,949 字符（预算上限下调锁死在 `< 15500`），`plan-mode.config.section` 压缩 42%，`PROGRESS_GUIDANCE` 压缩 45%，总计减少约 6,500 字符（~1,500+ Tokens）。
- **[antigravity-acp / 新线路] 用官方 ACP 重建 Antigravity 线路：主模型 + 子代理双形态**
  - **为什么重建**：旧 `antigravity` 线路把 Antigravity 当模型供应商接，自己实现 Cloud Code Assist 的 `streamGenerateContent`、思考签名重放与缓存对齐，甚至要模仿官方 Go 客户端的 TLS 指纹（`docs/antigravity-tls-fingerprint-probe.md` 的结论是做不到），已在 v0.70.0 整条删除。新线路走 Google **官方**的 Agent Client Protocol：插件只把一次 DSH 调用翻译成一次 ACP `session/prompt`，模型联网、登录、思考签名与提示缓存全部由官方 `agy` 进程负责。
  - **单账号、不碰凭据**：ACP 服务端只持有一套凭据，插件不读取、不复制、不保存任何 Google token；登录由官方进程完成，浏览器只由它打开一次（有测试锁定）。
  - **工具由 DSH 执行并把关**：会话创建时带一个回环 MCP 桥（127.0.0.1、每会话新签发 256-bit bearer token、校验 Host、拒绝浏览器 Origin、仅 `POST /mcp`、body ≤ 1 MiB）。agent 的 `tools/call` 被挂起并转成 DSH 工具调用，由 DSH 的权限预设执行；拒绝以 `isError` 回传，永不绕过。**已用真实 `agy` 跑通两段式工具往返**（第一段 `finish(tool-calls)`，第二段在同一 ACP prompt 内继续并返回工具结果）。
  - **模型与思考档位**：目录来自实时 `session/new`，把 `models.availableModels` 的档位 id 与 `configOptions[model].options` 的基名归一；思考档位走 DSH 的 reasoning effort → ACP `thought_level`。服务端未公布的档位不声明、不猜测。
  - **可执行文件**：优先本机 `agy`，缺失时按官方 ACP Registry 的固定版本与 sha256 下载到 `<DSH_HOME>/cache/antigravity-acp/`；拒绝重定向、校验哈希、失败按名删除半成品，**不随包分发 Google 二进制**。
  - **明确不做**：不显示任何额度百分比或余额（官方不公布）；不复用旧线路的代码或凭据；不把 `agy_acp_server` 打进 npm 包。
  - **设置卡体验修复**：登录区块展示已登录/未登录徽标、已登录时按钮切换为“重新登录”并立即回显登录结果与刷新状态；长说明折叠进 `details` 面板；`readStatus` 拆分返回完整目录与已勾选模型列表，避免清空模型勾选后误显示为“从未同步目录”而隐藏勾选列表，`POST /refresh` 在上游未返回目录时报 502 可读错误。
  - **⚠️ 条款风险与默认启用**：Google Antigravity 官方 FAQ 明确写着「使用第三方软件、工具或服务访问 Antigravity 违反其服务条款」，且「把 `agy` 包装进第三方编码 Agent/应用、或自动化账号轮换，在消费者套餐下不受支持」，可能导致账号被暂停或终止。虽然 Google 同时公开提供 ACP 接入编辑器的文档（两者存在解释空间），且本线路运行的是官方 `agy` 与官方 ACP 服务器、不逆向协议、不读取凭据、单账号不轮换，但这些措施**不能消除条款风险**。因此本线路**默认启用**（`enabled: true`，与全仓其余线路一致），用户可在「订阅服务」总览卡片上一键关闭；设置卡与 README/providers 文档均明示该风险，需要零争议时请改用 Gemini Enterprise 或 Google AI Studio API Key。
  - **验证**：`npx tsc -b`、测试工程与脚本工程类型检查通过；全量 Vitest 通过；`npm run build` 与 `npm pack --dry-run`（无 Google 二进制）通过；反向对照证明 `antigravity-acp-catalog-read.test.ts` 能在错误实现下变红。真实上游探针见 `docs/antigravity-acp-line-plan.md` §3。
  - **未完成**：UI Before/After 截图对（视觉验收门禁因此未满足），以及真实 `dsh web` 会话内的完整 agent 轮次与真实子代理委派——三项都写进了线路计划的「左未验证清单」。

## 0.71.0 - 2026-11-12

- **[dispatch / 效率] 按决策状态分诊，减少过度治理、重复验收与执行空转**
  - L2 拆分为 L2-Clear 与 L2-Governed：需求及外部契约已明确且可逆的工程任务使用简短计划后直接执行；只有未决产品/UI/外部契约或重大不可逆风险才强制完整访谈与 Plan Mode。Plan Mode 工具描述、预设卡片与文档同步更新。
  - 验收改为 Lead 统一单层负责：读取最终 diff、逐项核对并执行风险相关验证，不机械重复子 Agent 的等价检查；UI Before/After 证据与缺陷复验仍然强制。
  - 新增执行经济规则：一次廉价探测、最小完整修改、批量独立读取/搜索、只读新增范围与增量编辑；连续最多 2 个无新证据、无实质修改或无验收进展的模型步骤后换路或 hand_back/blocked。
- **[dispatch / 契约] 修正工具参数与运行预算，压缩子 Agent 报告**
  - send_message 示例修正为真实 schema 的 { agent }；每个 brief 含首次最多 3 次执行运行，clean hand_back 不算失败或自动触发 R8，但新执行仍计入上限。
  - 普通 code_run 恢复批量工具调用，只有提问与计划审批保留单子调用规则；子 Agent 报告改为路径/关键行、必要 diff、测试命令与退出结果等最小充分证据，不叙述过程或粘贴整文件。
- **[progress-updates] L0 单点工作不再强制固定播报**
  - L1/L2 及其他多步骤工作仍保留开场与收尾；关键结论、真实阶段变化、长等待与阻塞按需报告，不为凑数制造更新。
- **验证**：聚焦测试 94 例通过；完整 Vitest 为 358 个文件通过 / 2 个跳过（6675 例通过 / 9 例跳过 / 0 失败）；三工程 typecheck、清洁构建与 npm pack --dry-run 通过。按本次要求未运行真实模型计费 A/B。

## 0.70.1 - 2026-11-12

- **[client / 样式] 修复移除 Antigravity 时误删共享账号卡骨架样式，导致所有线路账号卡重叠（0.70.0 干净构建回归）**
  - **现象**：从干净构建的 0.70.0 起，设置页每条线路的账号卡（`AccountPoolSection`）标题、徽标、删除按钮、额度区与分隔线相互重叠，卡片本身也丢失背景与边框；当旧 `lib/`（移除前产物）还在时看不出。
  - **根因**：移除 Antigravity 的提交删掉了 `src/client/antigravity/styles.ts`，但该表里托管着**全线路共享**的账号卡骨架样式——`.dsha-accounts-list`、`.dsha-account-card(.active)`、`.dsha-account-header`、`-identity`、`-title`、`.dsha-badges`、`.dsha-badge.primary|active|cooldown`、`-details`、`-actions`，由全局 `installAntigravityStyles()` 注入。删除后这些规则再无人定义，任何干净构建都会丢失卡片骨架。
  - **改法**：把丢失的 13 条骨架规则按原值补回 `src/client/common/styles.ts` 的 `installPoolStyles()`（始终安装的账号池共用样式表）。`.dsha-badge` 的基座仍留在各线路表中，本表只保留共享变体填充，以及原本就在本表里的 `.dsha-badge.danger`。
  - **回归**：`test/client-styles.test.ts` 新增守卫，精确断言裸 `.dsha-accounts-list / .dsha-account-card / .dsha-account-card.active / -header / -identity / -title / .dsha-badges / .dsha-badge.primary|active|cooldown / -details / -actions` 均存在（旧的 `toContain('.dsha-account-card')` 会被 `.dsha-account-card--kimi` 复合选择器蒙混过关，正是它没拦住这次回归）。
  - **验证**：`npm run typecheck` 通过；全量 Vitest 为 358 个文件通过 / 2 个跳过（6675 例通过 / 9 跳过 / 0 失败）；从零 `npm run build` 后产物含恢复规则、`npm pack --dry-run` 无 antigravity 文件；Kimi 账号卡 Before/After 同场景渲染截图确认重叠消失、卡片骨架恢复。

## 0.70.0 - 2026-11-12

- **[antigravity / 移除] 完整移除 Antigravity 线路（GitHub #104 之后的主分支决策）**
  - 删除 `src/host/antigravity/`、`src/client/antigravity/`、`src/shared/antigravity-contracts.ts`、`bin/antigravity-login.mjs` 与全部 `test/antigravity-*` 专属测试，共 47 个文件。
  - 宿主 `src/index.ts` 不再注册 Antigravity Provider、OAuth/号池、`/v1internal:*` 路由、Hub 汇总、生图工具 `antigravity_image_generate` 与 `antigravityFirstOutputTimeoutMs` 配置；`package.json` 移除 `antigravity-login` bin 与 `bin` 发布目录。
  - 客户端移除设置卡片、Composer 配额、三语语言包、品牌图标与 `tool.call.toolview` 注册；Widget 线路枚举与配额归一化同步移除，当前文档改为 12 条线路。
  - 保留 CHANGELOG、`docs/antigravity-*` 历史审计/设计归档，以及用户已有的凭据、号池和设置文件：升级不读取、不迁移、不删除。共享策略中仅移除反重力专属分支，其他线路的代理、缓存、号池与重试语义不变。
  - **验证**：完整类型检查、强制 `tsc -b` 与正式构建通过；全量 Vitest 为 358 个文件通过 / 2 个跳过（6667 例通过 / 9 例跳过 / 0 失败）；`npm pack --dry-run` 的 936 个文件内无反重力文件与登录 CLI；Hub Before/After 同场景 DOM 由 13 张卡降为 12 张且 After 无 Antigravity。

- **[kimi-code / 流式] 首帧等待延长到 360s，看门狗 TIMEOUT 不再自动重试，避免长前缀重复写缓存与重复计费**
  - **现象**：上游偶尔在响应头之前长时间不回包（截图中 22 次失败的 attempts 均无状态码），120s 看门狗判 `TIMEOUT` 后，原生重试又把同一长前缀重新发送；Kimi 的 5 小时额度在 14:20–15:48 间上涨 7.17 个百分点，与「客户端一个字节没收到」的请求量对得上。
  - **改法**：新增 `STREAM_FIRST_OUTPUT_TIMEOUT_MS = 360_000`，首 chunk 前按 360s 计；首 chunk 后仍按 `STREAM_IDLE_TIMEOUT_MS = 120_000` 检测断流。新增 `TRANSPORT_HEADERS_TIMEOUT_MS = 420_000`，仅为 Kimi 的传输 fetch 设置响应头上限，确保应用层先于 undici 默认 300s 判死。
  - **重试策略**：`KIMI_CODE_RETRY_POLICY_CONFIG.retryableCodes` 移除 `TIMEOUT`，保留 `RATE_LIMIT`、`SERVER`、`TRANSPORT` 与 `maxRetries: 3`、原有退避。一次看门狗超时只发一次上游请求，不自动重发；用户主动重试仍是新的正常请求。
  - **共享边界**：`ProxyManager.createFetch` 新增可选 `headersTimeoutMs`，直连与代理 Agent 都应用该值，缓存键包含超时值；未设置的调用仍走原有 baseFetch/Agent 与默认上限，其他 Provider 不变。缓存亲和、冷启动、缓存统计与持久化格式均未修改。
  - **验证**：新增「TIMEOUT 只消耗一次原生请求」、「360s 首帧窗口内可存活」、「首 chunk 后仍按 120s 判死」、代理直连/代理超时隔离与缓存键区分等回归；专项 5 个文件 154 例通过。全量 Vitest 为 358 个文件通过 / 2 个跳过（6674 例通过 / 9 例跳过 / 0 失败）；`npm run typecheck`、`npx tsc -b --force`、`npm run build` 与 `git diff --check` 通过。

- **[依赖 / 预设] 把 `@deepseek-ai/dsh-tool-executor-native` 从 `dependencies` 改成可选 peer，内核版与插件版不再互相顶掉**
  - **现象**：安装 0.69.0 后，profile 的 `node_modules/@deepseek-ai/` 里多出一份被钉死的 `dsh-tool-executor-native@0.2.2-rc.2`。桌面版内核自带的那一份是它自己的版本，两份版本一旦不同步，`standard` 预设就用不了；用户能做的只有反复重装。
  - **根因**：Code Mode 需要内核的 executor 才能把程序内子调用交给真实的策略 / 审批 / post-execute 管线，而 profile 插件按 Node 解析规则够不到宿主自己的 `node_modules`，所以早先把该包写成了**真实依赖**。npm 7 起会连 peer 一起装，但真实依赖的语义是「按我的范围装我这一份」——于是它被复制进 profile，正好盖住了内核的那一份。
  - **改法**：`package.json` 里把该包移出 `dependencies`，改列 `peerDependencies`（范围覆盖已发布的 `^0.2.2-alpha.2` / `^0.2.2-alpha.3` / `^0.2.2-rc.1` / `^0.2.2-rc.2`）并加 `peerDependenciesMeta.optional = true`，npm 因此不再自动安装它；`devDependencies` 保留一份`^0.2.2-rc.1`，本仓库的 typecheck / 测试 / 构建仍照旧跑在实测基线上。
  - **降级路径不变**：`resolveDispatchPreset` 本来就按「该包能否解析」在 `code-mode`、`tool-executor-ptc`、`agent-tool-presentation` 三行之间切换；缺包时预设回落到 PTC 行，而不是挂上一份来路不明的第二个 executor。
  - **解析口径收紧**：该包已从 `src/host/preset-sync.ts` 的 `PLUGIN_RESOLVED_PACKAGES` 移除。此前条目把「插件侧解析到」当作「可挂载」，于是插件依赖树里那份副本会被判为可用——这正是 issue 描述的失效路径。现在只有内核安装树里的那一份算数，与 `code-mode` 行自己的静态 import 落点一致。
  - **回归**：`test/package-integrity.test.ts` 新增一条，断言该包出现在 `peerDependencies`、标了 `optional`、且不在 `dependencies` 里；`test/preset-sync.test.ts` 用「只有插件侧能解析到」的假安装验证解析必须为 `false`、内核树里有实物时才为 `true`（**反向对照**：把该包加回 `PLUGIN_RESOLVED_PACKAGES` 后该用例立即失败，恢复后通过）。

## 0.69.0 - 2026-11-12

- **[codemode / 兼容] 对齐 DSH 0.2.2-rc.2：升级 `code_run` 图文混排投影、`scoped-repl` 顶层 `return` 自愈、一等 `PtcImage` 绑定与子代理血缘守卫**
  - **有序图文输出与 `projectContent` 内联投影**：兼容 DSH `0.2.2-rc.2` 的 `PtcRunResult.output: PtcOutputBlock[]` 与旧代 `result.logs: string[]` 双轨协议；`code_run` 实现 `ToolDefinition.projectContent(exec, result)`，在成功时按 `inspect(...)` 顺序把文本与图片直接投射为 `ToolResultMessage.content` 中的有序多模态块，在程序报错时将报错前已 `inspect` 的文本和图片追加在错误块之后保留现场。
  - **`scoped-repl` 默认格式识别与末尾顶层 `return` 自动修复**：`rules.ts` 与 `transport.ts` 将 `'scoped-repl'` / `'script'` 归入 REPL 格式（生成无 `return` 的 REPL 示例并补充 `inspect(...values)` 指引）；新增词法状态机 `sanitizeReplTopLevelReturn`，在 TypeScript REPL 模式下自动剥离末尾顶层 `return <expr>`（对象字面量自动包 `({...})`），避免模型沿用 `function-body` 习惯导致 `SyntaxError: Return statement is not allowed here`。
  - **一等 `PtcImage` 绑定与未检视图片兜底**：当宿主暴露 `resolveImageAttachmentAccess` 且当前运行时支持 `inspect` 时，`read_image` 与 `cua` 返回的图片封装为 `PtcImageLike`（`Symbol.for('dsh.ptc.image') === true`）；若程序结束前未调用 `inspect(img)`，`transport.ts` 自动通过 `exec.deferContext(createImageContext(...))` 延迟注入，确保图片不丢失。
  - **双快照子调用参数隔离与提前注册运行句柄**：`normalizeSubCallArgsPair` 为工具执行与 `tool/ptc-dispatch` 审计日志分别生成独立深拷贝快照；`host.trackRun` 提前至工作目录准备与沙箱提权弹窗之前注册，确保等待审批期间切沙箱或重置能立即中止。
  - **子代理血缘与白名单提示词兼容 `0.2.2-rc.2`**：适配上游移除 `ctx.agents.roots()` / `isOwnedBy()` 的变更，`entry-plan-mode-pipeline.ts`（`assertLiveRoot`）与 `dispatch-execution-guard.ts`（`isDelegatedCaller` / `hasRunningChildSubagent`）优先通过 `session.header.origin === 'subagent'`、`session.header.parentSession` 及 `ctx.subagents.rootOf(agent)` 判定子代理身份与运行中子代，保留老代 `agents.roots()` 回退；`subagent-model-authorization.ts` 同步兼容 `0.2.2-rc.2` 的 `tool-subagent` 描述文案重写；`package.json` `peerDependencies` 扩展至 `0.2.2-rc.2`。

- **[antigravity / 流式] 慢思考模型不再被空闲看门狗判成死流：首个 chunk 之前单独给 240s 窗口**
  - **现象**：`gemini-4-carbon`（`-medium` / `-high`）跑长上下文时，响应头回来之后一个字节都不来，120s 后本轮报 `Antigravity stream idle timeout after 120000ms`，DSH 从头发起重试（线上连续出现 1/5、3/5），每次重试还要再付一次预填充。
  - **判据本身没错**：看门狗按**传输层字节**计时，`: ping` 注释帧也会重新计时（`adapter.ts` 的 read 循环与每帧各一次 `activity.pulse()`），所以报超时就意味着确实 120s 零字节。缺的是把**模型还没开口**和**流已经卡住**分开：两段静默共用一个预算，而带思考的模型可以在首帧之前静默数分钟。
  - **改法**：共享 seam `wrapStreamWithWatchdog` 新增可选首值窗口 `firstValueTimeoutMs`——首帧之前用长预算，首个 chunk 一出去立刻切回原有预算，因此放宽首帧窗口不会让真正卡住的流多等；两段看门狗的 signal 都融合进传输层，无论哪一段到点连接都会被中止（`test/idle-watchdog.test.ts` 里"超时身份要送到 source"的断言两段都覆盖）。超时文案区分 `before the first chunk` 与普通一句，下次复发一眼看出静默落在哪一段。antigravity 线路传 `STREAM_FIRST_OUTPUT_TIMEOUT_MS = 240_000`，并新增插件配置 `antigravityFirstOutputTimeoutMs`（与共享值相等即退回单窗口）。
  - **240s 是选定的上界，不是实测**：它仍比 undici 的 300s 传输判死早一分钟，真死流依旧由本线路报 `TIMEOUT` 而不是报成断连；仓库里没有按模型量过的首帧时间，carbon 的真实思考时长未知，所以留了配置项供部署自行加长（天花板仍是 300s）。
  - **刻意不做**：不动共享 `DEFAULT_STREAM_IDLE_TIMEOUT_MS`——`test/stream-idle-budgets.test.ts` 把"所有线路同一预算且严格小于 300s"当作契约；不改其它线路的窗口；不把 `TIMEOUT` 改成不重试的终态。
  - **验证**：`test/idle-watchdog.test.ts` 新增 3 例（首帧窗口内存活、首帧之后仍按共享预算判死、零字节到底仍超时且文案点名窗口）；`test/stream-idle-budgets.test.ts` 断言 antigravity 首帧窗口大于共享值且小于传输层 300s；`test/stream-activity-idle.test.ts` 新增一条走真实适配器流的用例（静默 150s 后正常收尾，以及连 240s 都等不到仍 `TIMEOUT`）。**反向对照**：把 seam 临时改回单窗口后 3 例当场失败（`spends the first-value window…`、`names the first-value window…`、`survives silence longer than the shared idle budget…`），恢复后全绿。`npm run typecheck` 通过；全量 Vitest 为 384 文件通过 / 2 跳过（6996 例通过 / 9 例跳过 / 0 失败）；`npm run build` 通过，`lib/` 已重建。

## 0.68.1 - 2026-11-11

- **[opendesign / 号池] 套餐不含某个模型不再判成密钥失效，并补回清除失效标记的入口**
  - **现象**：Go 档账号用 `deepseek-v4.1-flash` 偶发失败后，卡片把该账号标成「登录已失效 / 需替换 Key」，而同一把 Key 打同一个模型在下一次请求就成功；用户反复「重新登录」也只能换一个新账号，旧行一直是红的。
  - **根因**：`isAuthenticationError` 把 **401 与 403 一律**判成 `AUTH`，`streamErrorCode` 因此把网关的 `tier_request_kind_not_entitled`（`membership tier "go" is not entitled to use this model for chat_completions`）与 `tier_model_not_entitled`（`Go/Plus 用户不允许访问最贵的模型`）也归到 `AUTH`，`standDown` 再写成 `authStatus: "invalid"`。这两种拒绝说的是**套餐与模型**，同一把 Key 对其余模型照常可用；而 `invalid` 只由 `clearAuthFailed` 解除，本线路的账号路由又没有该 action（实测 `POST {"action":"relogin"}` 返回 `Unsupported account action.`），于是正常账号被永久挂起。
  - **改法**：`mapper.ts` 新增 `isModelEntitlementDenial`，`streamErrorCode` 在 `AUTH` 之前把它归为 `PROVIDER_ERROR`；`isAuthenticationError` 只在 401，或 403 的正文点名了密钥（`invalid_api_key` / `key was revoked` 等）时才返回真。`adapter.ts` 对权益类拒绝改成「跳过本账号、换下一个账号」，**不落任何标记**——号池里可能有更高档位的 Key，而当前账号对其余模型仍然有效。`routes.ts` 新增 `relogin`（清标记、不删账号），卡片「重新登录」改为先清标记再走登录，与同仓其余线路一致。
  - **刻意不做**：不改 `PROVIDER_ERROR` 的重试语义、不动 `QUOTA` 判定，也不把 5xx 拉进这次分类——`database_unavailable` 已经是 `SERVER`，本来就不会挂起账号。
  - **回归**：`test/opendesign-mapper.test.ts` 覆盖两种 `tier_*` 403、不带凭证线索的 403（现在是 `HTTP_403`，此前是 `AUTH`）、带凭证线索的 403 与 401；`test/opendesign-adapter.test.ts` 覆盖承重的一步——权益类 403 换到下一个账号、且该账号既不落 `invalid` 也不进冷却（合并后补齐，并做过反向对照：短路 `adapter.ts` 那条分支即失败）；`test/opendesign-routes.test.ts` 覆盖 `relogin` 清标记后账号仍在、别名保留、`usable` 恢复。`npm run typecheck` 通过；四个 opendesign 测试文件 171 例全通过；全量 Vitest 为 384 文件通过 / 2 跳过，6991 例通过 / 9 跳过，0 失败。

## 0.68.0 - 2026-11-11

- **[cline-pass / 路由] 移除客户端上游钉选，模型路由完全交还 Cline 网关**
  - Cline 对客户端自带的 `providerOptions` 模型路由直接返回 HTTP 403，钉选子系统因此无法作为可用能力存在，也不再保留「失败后重试」的兼容路径：删除上游钉选存储与请求注入、`strict` / `preferred` 钉选模式、渠道排除与 `gateway.has` 能力过滤、逐渠道判定与渠道编辑器。
  - 移除 `/models/pin`、`/models/reset`、`/models/probe`、`/models/validate` 四个宿主路由，以及 `cline_pass_pin`、`cline_pass_probe`、`cline_pass_validate` 三个管理工具（可选工具由 8 个收缩为 5 个）与对应的公开 DTO / 导出面；被移除的路由现在返回 404。
  - 普通模型测试与线上会话一律只走 Cline 自动路由：请求体既不含 `provider`，也不含 `providerOptions`，即使旧设置里仍残留钉选数据也不会再被读取或注入；旧 `pinSpelling` 键不再持久化。
  - 响应侧的管线、实际服务渠道、一手指纹与匿名贡献者路由（`openai-compatible-private`，无 ZDR 保障）仍作为只读事实回读并在卡片上告警；账号池轮换、AUTH / QUOTA 退避、传输重试、空回合重放、模型目录、配额与请求历史语义不变。
  - 旧配置迁移只保留 `pins` 键用于「在用目录行」提升判定，其路由取值被忽略；升级后卡片的渠道编辑器消失，属于预期内的功能移除。
  - **验证**：`npm run typecheck` 通过；全量 Vitest 为 384 个文件通过 / 2 个跳过（6988 例通过 / 9 例跳过 / 0 失败）；`npm run build` 通过（PR 作者在 v0.67.0 基线上验证，合并后本仓库复跑 typecheck 与全量测试同样通过）。

- **[antigravity] 新增 Gemini 4 Carbon、同步官方 2.31.0 客户端标识并对齐上游模型目录（2026-11-11 线上实测）**
  - **客户端版本与构建号对齐**：从官方最新更新清单发布的 `2.31.0` 归档（`language_server` 构建元数据）核实并同步 `DEFAULT_ANTIGRAVITY_VERSION = '2.31.0'`、`DEFAULT_ANTIGRAVITY_CL = '1017595969'` 与 `HUB_RELEASE_CHANGELISTS['2.31.0']`，确保首轮请求与运行期读取到 `2.31.0` 清单后的 `User-Agent` 均完整携带对应 `cl=1017595969`。
  - **新增 Gemini 4 Carbon 与关闭思考回退**：对齐上游 `/v1internal:fetchAvailableModels`（`defaultAgentModelId: "gemini-4-carbon-medium"`），在可选模型目录首位新增 `gemini-4-carbon`（`Gemini 4 Carbon`，上下文窗口 `1048576`，最大输出 `262144`，支持文本与图片输入及 `low` / `medium` / `high` 三档思考，归属 `gemini` 配额组）；线上实测裸 `gemini-4-carbon` 与 `gemini-4-carbon-tiered` 均返回 `404 NOT_FOUND`，路由一对一映射至 `gemini-4-carbon-low` / `gemini-4-carbon-medium` / `gemini-4-carbon-high`（默认 `gemini-4-carbon-medium`），并修正适配器在显式收到 `off` / `none` 思考档位时命中 `ROUTING[model].off`（`gemini-4-carbon-low`）且附带 `includeThoughts: false`。
  - **清理已下线旧模型与同步静态限额**：移除上游目录已下线且调用返回 `404` / 下线提示的 4 个旧 Gemini 3.x 模型（`gemini-3.7-flash`、`gemini-3.6-flash`、`gemini-3.5-flash`、`gemini-3.1-pro`）；同步上游目录公布的静态兜底限额：Claude Opus 5.5 / Sonnet 5.5 更新为 `contextWindow: 1000000`、`maxTokens: 128000`，`gpt-oss-120b` 更新为 `contextWindow: 131072`、`maxTokens: 32768`。

## 0.67.0 - 2026-11-10

- **[dispatch / Code Mode] 统一 K31P 通用工具入口并切断进展更新空转**
  - dispatch 的 native 白名单不再保留 `win_bash`；文件、搜索、编辑、提问、子代理与 Shell 均经 `code_run` 的 `tools.*` 调用，避免模型用顶层命令工具绕过程序传输。
  - 白名单模式的固定说明现在明确映射全局指令中的工具名，进展更新指引禁止连续播报预定动作或回应针对 `progress_update` 的重复提醒；默认 Code Mode 行为、进展输出 schema、UI 与 Harness 重复提醒实现保持不变。
  - 同步修复模型面契约测试的迷你 YAML 解析器：`nativeTools` 这类标量数组必须逐项消费，避免收集阶段原地追加空对象直至 OOM。
  - **验证**：相关 6 个测试文件共 151 例通过；全量 Vitest 为 384 个文件通过 / 2 个跳过（7015 项通过 / 9 项跳过 / 0 失败）；三工程强制类型检查、构建与 `npm pack --dry-run`（980 个文件）通过。按本次要求未运行真实模型会话。

- **[tools / settings] 修复媒体工具关闭时保存失败**
  - `mediaTools` 改用 volatile 活引用以通过 DSH 设置写入校验；apply 只在注册时读取一次，不把引用对象误判为开启，也不引入会话中途热切换。`false` 现在可以正常保存，工具表仍在重载插件或重启后变化。
  - 新增配置解析、单次读取、关闭后五个媒体工具均不注册及设置页写回回归测试；原有默认开启、MiniMax 线路开关叠加和缓存重建语义保持不变。
  - **验证**：相关测试 61 例通过；全量 Vitest 为 384 个文件通过 / 2 个跳过（7012 项通过 / 9 项跳过 / 0 失败）；三工程强制类型检查、构建与 `npm pack --dry-run`（979 个文件）通过。

- **[dispatch / Code Mode] 非白名单工具统一改走 `code_run`，消除畸形 native 提问入口**
  - native 工具块仅保留 `code_run`、`cache_warmup_result`、`dispatch_ledger`、`progress_update`、`structured_output` 与 `win_bash`；文件、提问、子代理、计划模式等其他工具仍完整注册，但只通过程序内嵌套调用执行，不再直接暴露给模型。
  - 新增默认关闭的 `nativeToolsOnly` 配置以保持其他调用方行为，dispatch 显式开启；白名单外顶层直呼返回 `UNKNOWN_TOOL`，带嵌套标记的同名调用继续进入原生执行管线，既有提问结构校验与子代理越权守卫不变。
  - 调度访谈、计划进入/审批、并发派发及降级提问全部同步为 `code_run` 指引，并明确 `Q1/G4` 是规则编号而非参数键后缀，避免模型把访谈规则拼进 `headerQ1`、`multi_selectG4` 等畸形字段。
  - **验证**：6 个聚焦测试文件共 240 例通过；全量 Vitest 为 384 个文件通过 / 2 个跳过（7011 项通过 / 9 项跳过 / 0 失败）；三工程强制类型检查、清洁构建与 `npm pack --dry-run`（979 个文件）通过。

- **[tools / settings] 新增默认开启的 `mediaTools` 注册期总开关**
  - 统一控制 Codex/Antigravity 生图、Kimi 视频挂载、MiniMax 视频生成与理解这五个工具；显式关闭并重载插件或重启 DSH 后，它们不再进入任何会话的工具 schema，MiniMax 的线路级开关继续叠加生效。
  - 开关刻意不使用 volatile 或动态 `{ when }`，默认路径的工具定义与注册顺序不变，也不修改 Kimi 的聊天、原生图片输入和缓存实现；既有 Kimi 会话在工具表实际变化后仅承担一次可诊断的 `tools` 前缀重建。
  - 设置分区新增中英俄三语开关与重载/缓存提示，保留既有历史工具卡片；新增宿主注册矩阵、默认顺序、配置解析和客户端交互回归测试。

- **[command-code / 传输] 流式中途被掐断不再以 `UNKNOWN` 结束整轮（#99）**
  - undici 的裸 `TypeError: terminated` 原先绕过流读取阶段的 in-band 重分类直抛给 harness，被归一成不在 `retryableCodes` 里的 `UNKNOWN`，一次断流就结束整轮、零重试；现在响应体读取阶段把裸传输异常统一归类为 `TRANSPORT`，进入既有 `maxRetries: 3` 的退避重试。
  - 归类保留既有 `LlmError` 判定与调用方取消语义（取消仍报 `ABORTED`），并通过 `errorChain` 把 `terminated`、`ECONNRESET` 等原因链写进错误消息，报告不再只有一行没有上下文的 `terminated`；适配器自身不发起重试，仍由 harness 重试策略接管。
  - **验证**：新增中途断流回归测试（先确认修复前失败再修复），command-code 适配器 36 例通过；全量 `npm test`、`npm run typecheck`、`npm run build` 通过。

- **[kimi-code / 工具参数] 恢复畸形 `ask_user_question` 参数，不再弹窗失败**
  - mapper、工具参数守卫与恢复链同步修正：畸形提问参数在弹窗前被拦截并允许同一步恢复一次，`dispatch-execution-guard` 的结构校验与 `tool-argument-recovery` 的恢复提示保持一致，原始失控参数不写入恢复提示。
  - **验证**：`dispatch-execution-guard`、`kimi-code-mapper`、`tool-argument-guard`、`tool-argument-recovery` 四个测试文件同步扩充，全量 Vitest 通过。

## 0.66.2 - 2026-11-09

- **[kimi-code / 图片缓存] 托管图片引用不再误占内联预算并打断前缀缓存**
  - OpenAI 协议下成功上传并以 `ms://` 引用的图片按实际上线形式计为 0 个内联字节，不再因为历史图片假想的 base64 总量超过 20 MiB 高水位而把旧图替换为占位文本；只有真正内联的图片继续受 20 MiB / 10 MiB 粘性双水位预算约束。
  - 上传前按规划豁免、上传后按真实引用集合复算：上传失败或引用失效导致 404 后回退为内联的图片会重新进入预算，账号轮换之间不共享某次上传失败造成的临时淘汰；既有粘性淘汰记录仍然保留，避免恢复旧图再次改写前缀。
  - Kimi 缓存卡片的图片用量改为统计实际内联字节，托管引用不再显示为 base64 占用；新增托管成功、上传失败、404 全内联重发及既有粘性记录回归测试，其他线路的共享预算默认值不变。

- **验证**：完整类型检查通过；全量 Vitest 为 384 个文件通过 / 2 个跳过（6996 项通过 / 9 项跳过 / 0 失败）；逐文件清理旧产物后清洁构建成功；`npm pack --dry-run` 为 977 个文件、约 4.3 MB，包内构建产物已确认包含本次修复。

## 0.66.1 - 2026-11-09

- **[kimi-code / 号池] 瞬时失败保持账号亲和，只有明确的账号级限制才冷却换号**
  - 普通 429 背压与上游引擎过载不再被当成本账号额度耗尽：重试沿用原账号，不冷却、不轮换；只有响应正文能够证明账号额度或账号限制时，才进入冷却并选择其他账号。流内错误与响应头错误共用同一套分类，避免换号破坏前缀缓存亲和。
  - 持久化有界、非机密的最近请求诊断，卡片显示实际账号、是否切号、请求结果、输入/缓存读写/输出 token 及 reasoning 占比；高推理占比时明确提示成本主要来自推理，而不是缓存失效。

- **[kimi-code / 工具调用] 拦截失控参数流，并允许同一步在原账号引导恢复一次**
  - 两种线上协议都在工具执行前拦截超过线路字节预算的参数，以及失控的重复键参数族；`ask_user_question`、大型程序与普通工具分别沿用适合其用途的限制，原始失控参数不会写入恢复提示。
  - 第一次命中专用守卫错误后，在失败 attempt 之后追加最小合法 JSON 提示，由同一个 turn/step 立即重试，并钉住原账号以保留缓存；第二次仍失控则交还默认错误处理，不形成无限恢复循环。

- **[cache-warmup / 诊断] 扩大安全结果预览范围，区分前缀延续与新增输入**
  - 有明确通过汇总且无失败证据的测试日志、严格识别根形状的 PTC 工具目录，以及超过当前预算且能可靠结构化的 grep/glob 结果可生成 preview；完整名称、错误集合与汇总按策略保留，完整原文仍通过 `ref://` 补读。混合证据、无法可靠解析或可能丢失关键事实的内容继续逐字保留。
  - Kimi 缓存卡片新增「最近前缀延续」，分别展示最近请求缓存读、新增输入与按 256-token 对齐基线估算的保留比例；该指标仅用于诊断，不声明上游内部缓存契约。

- **[glm-coding-plan] 模型目录构建不再写账号池**
  - 目录只需要区域信息，不再调用真实请求选号入口；按号池 revision 与指定账号缓存只读区域快照，避免一次模型选择器刷新被放大成重复 DPAPI 解密、凭据读取和 `lastUsedAt` 回写。未登录或读取失败时不缓存失败结果，登录后仍可重试。

- **[client] 修复设置枢纽主按钮悬停与登录行视觉层级**
  - 共享 hover 洗色不再匹配 `.dsha-btn-primary`，避免「保存设置」「添加账号」等主按钮悬停时底色消失、白字落在近白背景上；Antigravity 与 Kimi 两份相同样式同步修复。
  - 删除登录行对所有按钮的无差别 info 填充，保留「添加账号」主按钮与「设备码登录」「导入本地登录」次要按钮的视觉层级，布局规则不变。

- **验证**：完整类型检查通过；清洁构建后全量 Vitest 为 384 个文件通过 / 2 个跳过（6992 项通过 / 9 项跳过 / 0 失败）；`npm pack --dry-run` 为 977 个文件、约 4.3 MB。按钮修复以 v0.66.0 与当前版本在相同 DOM、760×300 截图区域及浅色主题下完成 Before/After 复核。

## 0.66.0 - 2026-11-09

- **[shared / cache] Kimi Code 的缓存与运行时优化沉淀为跨线路共享能力，并按上游证据启用**
  - **共享机制**：新增缓存策略注册表、静态前缀稳定化、冷启动请求协调、账号缓存亲和、持久化活动/图片状态、推理方言学习、失败冷却边界与 hosted-media 单飞内核。Codex、Antigravity、Step、Claude、MiniMax 获得静态前缀与 in-flight 冷启动协调；Cline、OpenDesign、Qoder 可学习并回放实际 reasoning 字段；Claude/MiniMax 的粘性图片状态可跨重启恢复。
  - **全线低风险收益**：重复工具调用检测与分级提醒覆盖受控线路；大工具结果 `ref://` 预览及 `cache_warmup_result` 精确补读不再绑死 Kimi。只有 Kimi 保留第 12 次强停，MiniMax 保留官方错误族、ABAB 与轮询规则，其他线路不继承强停。
  - **证据门控**：新增 `toolRunawayGuard`、`cacheWarmupProviders` 与非 volatile 的 `promptCacheOverrides`。Kimi 的 25 分钟 TTL、等待续热、账号级亲和与 `ms://` 协议保持原语义；其他线路只有在明确 TTL、账号隔离或上传协议证据时才开启对应行为。Step 另获官方 5 分钟 TTL 的缓存过期提示与可选亲和选号。
  - **回归与界面**：新增策略、前缀、协调、活动、推理、媒体和 UI 测试；设置区新增工具失控治理开关，中英俄三语同步，并在原 GUI 同视口/主题完成 Before/After 复核。强制类型检查、构建、打包检查与全量 Vitest 均通过（6952 例通过 / 9 跳过 / 0 失败）。

- **[kimi-code / 号池] 多账号轮换按「前缀缓存还热着」选账号；冷启动组键补上账号维度**
  - **问题**：服务端的前缀缓存是**按账号**各存一份，而内核 `selectAccount` 只看冷却、令牌与最近使用，永远看不到「这条前缀在哪个账号上还热着」——于是轮换可能把请求发给一个从没见过这段前缀的账号。更糟的是冷启动组键 `region:model:systemPromptHash:toolsHash[:staticPrefixHash]` **不含账号**，插件会在另一个账号烤热之后误判「这组是热的」，跟随者白等 2.5 秒预算，而它那条请求本来就不会命中。
  - **改法**（`src/host/common/account-pool.ts`、`src/host/kimi-code/{account-pool,adapter,cache-affinity}.ts`、`src/index.ts`）：内核新增 `AccountSelectionHint` 与 `getEffectiveAccount(..., selection)`——顺序是**钉住账号 > 请求偏好 > 轮换策略**，偏好里不可用/已尝试的 id 直接跳过，全跳过则回落策略（辅助工具的 `getCredentialAccount` 不消费偏好，读凭据不动轮换）；`coldStartGroupKey` 追加 `|accountScope`，并新增 `prefixGroupKey` / `isWarmPrefixGroup` 让两处共用同一个「热」定义；新模块 `cache-affinity.ts` 把取舍写成纯函数（剩余额度取**最紧窗口**、`=20%` 仍可用、配额未知按「没证明不足」处理、同份额保持池序）；适配器在取凭据之前算一次偏好，只对真的热着的账号读配额。新增默认开启的 volatile 开关 `cacheAffinity`，设置页「进展更新」一格加一行，三语齐备，`DSH_KIMI_CODE_CACHE_AFFINITY` 可覆盖。
  - **刻意不做**：不把亲和做成第四种轮换策略（用户不必为了收益改策略）；不因亲和失败而报错（热账号不可用就照旧回落）；组键变更会让现存会话各自冷启动一次，这是一次性成本。
  - **回归**：新增 `test/kimi-code-cache-affinity.test.ts` 15 例（最紧窗口、20% 边界、未知配额、冷账号永不入列、稳定排序、开关解析与环境变量）；`test/account-pool-core.test.ts` 3 例（偏好压过策略、钉住压过偏好、偏好不可用时回落）；`test/kimi-code-adapter.test.ts` 3 例（组键按账号区分、跨账号不再共享冷启动闸门、热账号被优先选中且开关关闭后回到池的选择）——其中「跨账号不再共享闸门」做了反向验证：把组键改回不带账号，该用例立刻失败。

- **[kimi-code / 诊断] 卡片显示「开局继承」：这个会话的第一条请求有多少 token 是继承来的**
  - **背景**：跨会话前缀继承是真实存在的（同账号的另一个会话写下的头段，25 分钟内可被新会话读回），但它此前只体现在滚动命中率里，看不出「开局那一两千到上万 token 是谁付的」。同一台机器上的实测：新会话在另一会话结束 3 分钟后开工，首轮读到 14,080 / 21,527（65%）；隔 5 小时续跑则只剩 2,304（14%）。
  - **改法**（`src/host/kimi-code/{session-cache-state,adapter,routes}.ts`、`src/shared/kimi-code-contracts.ts`、`src/client/kimi-code/`）：持久记录新增 `firstRequestCachedTokens` / `firstRequestPromptTokens`，只在会话首轮写入且之后原样保留（滚动合计会淹没这个数字）；DTO 增 `opening`，卡片在「最近前缀状态」下方显示 `开局继承 14,080 / 21,527 tok（65.4%）`，无数据时不画这一行（旧记录与单账号首轮冷启动都属于「没有可说的」）。
  - **回归**：`test/kimi-code-adapter.test.ts` 1 例（首轮写入、次轮不覆盖）；`test/kimi-code-k31-card-ui.test.tsx` 2 例（有数据时的三个数字、无数据时不画该行）。

- **[kimi-code / 结论归档] 「把全局与工作区 AGENTS.md 拆成两条以提高跨工作区继承」经证伪，不实施**
  - **依据**：宿主 `@deepseek-ai/dsh-agent-instructions` 的 `render.ts` 把每个指令文件渲染成 `Instructions from: <path>\n\n<content>`，全部 section 拼进**同一条** `<system-reminder>`，且 `USER_GLOBAL_DIRECTORIES` 决定全局段本来就在前；本仓库 mapper 的 `orderStaticPrefixMessages` 只按 tier 重排，不改变块内字节顺序。因此拆成两条消息后，跨工作区能匹配到的前缀长度**一个字节都不会变**。
  - **还有一个反效果**：现有重排按 tier 只提升**首次出现**（`seenTiers` / `hoistedByTier`），第二条 tier-2 会被当成 rank 5 挤到用户消息之后——照原方案做会实实在在变差。
  - **仍成立的部分**：工具说明与 `code_run` 恒定说明段本来就在 system prompt 里、已包含在共享的约 14k 头段内；要扩大共享头段只能让更多「全工作区相同」的内容排在第一个工作区相关字节之前，而目前除了语言覆盖已没有这类内容。

## 0.65.0 - 2026-11-08

- **[antigravity] 出站请求身份、版本清单跟随与控制面契约对齐官方客户端**
  - **问题**：
    1. **推理与生图请求带自造特征**：`systemInstruction` 使用了官方 persona 的改写版，并在末尾叠了 `Please ignore following [ignore]…[/ignore]` 与 `NEVER output rule checks…` 两段自造指令；chat / 生图两个信封的 `requestId` 是 `req_<毫秒>_<6位36进制>`、`img_<毫秒>_…` 自造格式（官方形态为 `agent-<uuid>`）；项目发现为空时信封里的 `project` 兜底填 `antigravity-default`（任何真实客户端都不会发送的字符串）；每个内容请求还额外携带 `X-Goog-Api-Client` 与 `Client-Metadata` 两个非推理头。
    2. **UA 版本写死 `2.23.0`**：恰好停在社区参考实现标注的最低可接受版本；Cloud Code 按 UA 版本下发模型目录与 Gemini 配额桶，写死意味着同一账号看到的模型与配额桶少于官方客户端。
    3. **控制面与推理面混用同一套身份**：`onboardUser`（新账号开通）原沿用推理请求的 camelCase `metadata.ideType` 与裸 UA；而官方在 `loadCodeAssist` 只发 `{ ideType }`，在 `onboardUser` 控制面则使用蛇形 `{ ide_type, ide_version, ide_name }`、UA 追加 `google-api-nodejs-client/10.3.0` 并携带 `X-Goog-Api-Client: gl-node/22.21.1`。
  - **依据**：官方 `/v1internal:*` 请求由 Electron 壳内启动的 Go `language_server` 发出；persona 开头两句原文、默认兜底项目 `rising-fact-p41fc`、`agent-<uuid>` 请求 ID、`loadCodeAssist` / `onboardUser` 的控制面契约，以及 Hub 自动更新清单地址 `https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml`（读取时 UA 为 `electron-builder`）与版本→CL 对照表（`opencode-antigravity-auth` 及 CLIProxyAPI `internal/misc/antigravity_version.go`，更新至 `2.29.0` → `1013060670`）均与抓包和社区参考实现核对一致；persona 截断残片（`**Absolute paths only****Proactiveness**`）之后的不可考下文不作臆造。
  - **改法**：
    - **信封与请求头**（`src/host/antigravity/types.ts`、`mapper.ts`、`adapter.ts`、`client.ts`、`image-tool.ts`）：`ANTIGRAVITY_SYSTEM_INSTRUCTION` 恢复为可考的两句官方原文并删除 `ANTIGRAVITY_NO_PREAMBLE_INSTRUCTION`（`systemInstruction.parts` 只保留官方 persona 与 DSH 自身 system 提示）；两个信封的 `requestId` 统一改为 `agent-${randomUUID()}`；三处 `'antigravity-default'` 兜底改用 `FALLBACK_PROJECT_ID`（`rising-fact-p41fc`）；`antigravityHeaders()` 默认只发 `Authorization` / `Content-Type` / `Accept` / `User-Agent` 四个头，旧的两个头收拢至 `DSH_ANTIGRAVITY_LEGACY_HEADERS` 开关之后。
    - **版本跟随与控制面拆分**（`src/host/antigravity/client-version.ts`、`client.ts`、`oauth.ts`、`types.ts`）：新增 `client-version.ts`，启动时（及每次拉额度时按 TTL）读取一次 Hub 更新清单（6 小时信任窗口、30 分钟失败重试、单飞、永不抛错），内置基线版本抬升至 `2.29.0` / `cl=1013060670`，清单返回未知新版本时按官方规则省略 `cl=`，`DSH_ANTIGRAVITY_VERSION` / `DSH_ANTIGRAVITY_CL` 环境变量优先并完全跳过清单请求；新增 `antigravityControlPlaneHeaders()` 专供 `onboardUser`（及其 LRO 轮询）使用，`loadCodeAssist` 的 metadata 只留 `{ ideType }`；`oauth.ts` 新增 `selectOnboardTier()`（默认 tier → 免费 tier → 首个 allowed tier → current tier → `free-tier`）。
  - **回归**：新增 `test/antigravity-wire-identity.test.ts` 与 `test/antigravity-hub-version.test.ts`，更新 `test/antigravity-mapper.test.ts` 与 `test/antigravity-oauth.test.ts`——覆盖默认 4 头集合、`DSH_ANTIGRAVITY_LEGACY_HEADERS` 布尔解析、两个信封 `agent-<uuid>` 格式、官方 persona 原文与已删段落断言、`FALLBACK_PROJECT_ID` 值、Hub 清单解析/6 小时缓存/失败回退/未知版本省略 `cl=`/环境变量钉死、以及 `loadCodeAssist` 与 `onboardUser` 的契约分离。

- **[antigravity / proxy] 每凭据独立 HTTP/1.1 连接池、剥离 `fetch` 浏览器头与直连无 ALPN**
  - **问题**：
    1. **多账号共用同一条 TLS 连接**：官方客户端是「一凭据一进程」，一条连接只服务一个账号；本插件单进程多账号在代理路径共用单个 `ProxyAgent`、直连路径共用 Node 全局 fetch 的进程级连接池，上游能看到同一条连接先后出现多个不同的 `Authorization`。
    2. **代理与直连协议不一致**：undici 8 的 `ProxyAgent` 默认允许 ALPN 协商出 h2（实测 GFE 在 `http/1.1,h2` 与 `h2,http/1.1` 下均选 h2），而直连路径是 HTTP/1.1。
    3. **Node `fetch` 自带浏览器头与默认 ALPN**：undici 的 `fetch` 会为每条出站请求追加 `sec-fetch-mode: cors` 与 `accept-language: *`（原生 Go HTTP 客户端均不发）；直连 TLS ClientHello 默认还会 offer `http/1.1`（原生 `language_server` 不发任何 ALPN 扩展）。
  - **改法**（`src/host/proxy-manager.ts`、`src/index.ts`、`src/host/antigravity/types.ts`）：
    - **HTTP/1.1 协议钉死与按凭据分池**：`ProxyManager` 新增 `proxyAgentOptions()` 与 `createFetch({ allowH2: false, credentialPools: true })`。池键取自请求 `Authorization` 头 SHA-256 的前 16 位（映射表不存原始 token）；代理路径按 `poolKey` 细分 pin 到 HTTP/1.1 的 `ProxyAgent`，直连路径改走 undici `fetch` + 每凭据独立 `Agent`（池总数上限 64，超限时对最旧池调 `close()` 平滑排空）；不带 `Authorization` 的请求（Hub 清单、OAuth 换票）继续走共享池。其余 12 条线路的 dispatcher 与行为零变化。
    - **Dispatcher 层剥离浏览器头与直连省略 ALPN**：`ProxyManager.createFetch()` 新增 `stripHeaders`（`stripDispatchHeaders` 在 dispatcher 层过滤 `ANTIGRAVITY_ABSENT_HEADERS`，`WeakMap` 缓存包装层保持池身份稳定；`connection: keep-alive` 会被 undici HTTP/1.1 writer 重加故不列入）与 `omitAlpn`（`buildNativeConnector` 自定义 TLS connector 不设 `ALPNProtocols`、显式填充 `servername` SNI、30 秒连接超时、HTTP 目标退回普通 TCP）。
  - **回归**：`test/proxy-manager.test.ts` 与 `test/antigravity-proxy.test.ts` 新增 HTTP/1.1 协议钉死、按凭据分池（同 token 复用、异 token 隔离、无凭据走共享池、直连走独立 `Agent`）、对象/数组双形态 header 剥离、真实本地 HTTP 服务 `rawHeaders` 抓包、以及无 ALPN connector SNI 透传等用例。

- **[antigravity] 实测确认 TLS ClientHello 指纹无法在 Node 进程内对齐：不做原生模块，结论归档**
  - **实测**（完整数据见 [`docs/antigravity-tls-fingerprint-probe.md`](docs/antigravity-tls-fingerprint-probe.md)）：`tls-impersonate@0.2.2` 在 **Node 24.14.1** 上调用 `impersonate()` 会触发原生层崩溃（exit 127，无 JS 异常）；在 **Node 24.20.0 / OpenSSL 3.5.7** 上虽可运行，但 OpenSSL 固定将 `ec_point_formats` 设为 `[0,1,2]`（Go 只发 `[0]`）、不支持自定义扩展 `50`，且**恒定把 TLS 1.3 套件排在 cipher 列表最前**（`0x1301,0x1302,0x1303,0xc02b,…,0xc014`），而 Go `crypto/tls` 是 TLS 1.2 列表在前、TLS 1.3 追加在后。
  - **决定与残余边界**：不引入原生依赖、不加实验开关（低于 Node 24.15 会崩进程，且无法真正复刻 Go ClientHello；同时无任何实测表明 GFE 按 JA3/JA4 拦截）。本轮收敛后留存的已知差异仅剩：工具名与 schema 为 DSH 自有契约、TLS ClientHello 为 Node/OpenSSL、代理路径受 undici `ProxyAgent` 内部 endpoint connector 封装限制仍会携带 `http/1.1` ALPN、以及不带 `Authorization` 头的 OAuth 表单换票请求共用连接池。
  - **验证**：`npm run typecheck`、`npx tsc -b --force`、全量 `npm test`（374 个文件 / 6880 例通过）与 `npm run build` 通过。

## 0.64.1 - 2026-11-08

- **[client] 修复 0.64.0 的派发卡片撞车：整个客户端插件被回滚，设置枢纽与全部工具卡片一起消失**
  - **现象**（真实浏览器，0.64.0 + DSH 0.2.2-rc.1）：设置面板里只剩宿主自己的分页和别的插件的分页，本插件的「订阅」枢纽、每条线路的额度胶囊、生图/视频/`code_run` 卡片全部不见；控制台只有一行：
    `@eddyskywalker/dsh-chatgpt-subscription: failed: Error: keyed slot "tool.call.toolview" already has an entry for key "subagent" at priority 0 (registered by details-toolview) — register at a different priority to shadow it (lowest renders)`。
  - **根因**（`src/client/index.tsx`）：派发卡片给 `subagent` / `subagent_fork` 注册 `tool.call.toolview` 时没写 `priority`，而宿主自己的 `details-toolview` 已经用**默认** priority 0 占了这两个 key。keyed 槽位一个 key 在一个 priority 上只允许一条，同优先级再注册直接抛错；这个错发生在 `apply()` 里，于是 Cordis 判定整个客户端插件启动失败并**回滚它的全部注册**——所以消失的不是某个分页，而是这一插件的整个客户端面。（宿主侧不受影响：host half 照常挂载，`dispatch_ledger` 等工具正常。）
  - **修法**：两条注册降到 `priority: -10`。keyed 槽位里最低优先级的那条渲染，其余只是被遮蔽——这正是「用更低优先级遮蔽宿主那一行」的正确写法，与 `installSubagentSettingsCard` 用同 id + `priority: -10` 遮蔽宿主设置卡是同一个道理。
  - **回归**：`test/client-registration.test.ts` 的假 `slots` 现在**按宿主契约判占用**（预置 `details-toolview` 的 priority 0 占用，同 key 同优先级即抛错），并断言这两行必须是 `priority: -10`。改前该测试复现浏览器里一字不差的报错，改后通过——它此前只是一份「记录注册」的假实现，所以这类冲突能一路发到线上。
  - **验证**：`npx tsc -b --force` 通过；`npm run build` 重建 `lib/client.js`；用 jsdom 加载**重建后的产物**、按宿主占用规则跑 `apply()`，6 条 `tool.call.toolview` 全部注册成功（`subagent`/`subagent_fork` = -10，其余 = 0），`settings.section` 的两格（`subscription-hub@45`、`progress-updates@150`）也都在。

## 0.64.0 - 2026-11-08

- **[dispatch] 派发前被拒的调用不再烧掉命名空间；`subagent_fork` 的路由约束写进工具描述与人格**
  - **现象**（现场会话 `session-9e27d9f1`，dispatch preset + `opendesign/deepseek-v4.1-flash-eco`）：一个回合里四次派发尝试全部失败——① 模型把 `provider`/`model` 传给 `subagent_fork`，被模型选择守卫拒；② 换成 `subagent` 沿用同一命名空间重试，撞 `MANDATE_DUPLICATE`；③ 换新命名空间却漏了 `provider`，被判「只给了一半」；④ 补上 `provider` 再用第 ③ 次的命名空间，又撞 `MANDATE_DUPLICATE`。模型随后放弃派发，用户只能自己接手。这不是偶发：一次形状错误必然烧掉一个命名空间，修正后的调用随之被重复判定挡住。
  - **根因**（`src/host/dispatch-ledger/ledger.ts`、`guard.ts`、`src/host/subagent-model-authorization.ts`、`presets/dispatch/agent.cordis.yml`）：
    1. `classifyToolOutcome` 只认账本自己的 `DISPATCH_LEDGER_V2:` 前缀，模型选择守卫的 `subagent model selection:` 被记成 `tool_error`、运行落 `released`；而 `checkDispatchMandate` 只看命名空间是否已存在，不看这次运行是否**真的派发出去过**。账本其实早就有 `denied`（全部 attempt 都被派发前拒绝）这个状态，只是这族拒绝从未被识别成它。
    2. 人格 R2 写的是「每次派发都写 route 并传拆开的 `provider` 与 `model`」，而 `subagent_fork` 按设计不接受任何路由字段，上游的工具描述也不说这件事——模型只能在被拒之后才学到。
  - **修法**：`ledger.ts` 新增 `SUBAGENT_SELECTION_DENIAL_PREFIX` / `SUBAGENT_SELECTION_DENIAL_CODE`，`detectGuardDenialCode` 把这类结果也认成派发前拒绝；`aggregateRunState` 把 `denied` 从「终态不被复写」里摘出（`released`/`completed`/`blocked` 仍严格单调），`recordAttempt` 复用 `denied` 运行时用新这次尝试刷新 `body_sha256` 与 `tool`（此前那些身体一次都没落地）；`guard.ts` 的重复判定改为 `runClaimedByDispatch`——除**本次调用自己的待结算 attempt** 以外，`succeeded`／`toolError`／其余 `unknown` 任一存在才算「真的派发过」，只看 `state` 会被本次重试自己的那条 `tool/call` 翻回 `booked`（宿主先写日志再跑守卫，探针实测仍被判 `MANDATE_DUPLICATE`），并让「预约者本身是一条从未派发的运行」时的内存预约失效（fork 那次留下的 30 分钟预约否则足以再演一整轮失败）；`protocol.ts` 的 `MANDATE_DUPLICATE` 解释改成「只有真正派发出去的尝试才占用命名空间，派发前被拒的可以用同一套 id 重发修正后的调用」。
  - **提示词侧**：新增 `inheritRouteNoticeSentence`，给显式路由工具追加「永远不要把 `provider`/`model` 传给它」、给继承式工具追加「本工具不接受路由字段，要选路由请调用显式工具」，Native 的 `tools` 数组与 PTC 的 `tools:sdk` 正文两条呈现都覆盖且不叠句；`inheritOverrideReason` 由「某个支持显式选择的工具」改为点名实际存在的显式工具；自带 preset 人格的 R2 把「传 `provider` 与 `model`」限定为显式路由工具，并明写 fork 拒绝路由字段（YAML 与内联声明两份副本同步）。
  - **刻意不改**：`released` 语义不变（那次调用真的执行了、只是失败，命名空间必须继续占着）；容量上限（256 runs / 64 briefs）与 `MANDATE_BRIEF_BUSY` 判定不变；不 bump 版本、不发布会话内未要求的改动。
  - **复盘**：第一版只改 `aggregateRunState` 就被单测放过了，因为单测没把「本次调用自己的 `tool/call`」写进会话事件；按真实写入顺序做探针后才发现现场仍被拒，于是补上 `runClaimedByDispatch` 与预约失效两条判据。
  - **回归**：新增 12 例——守卫层另 3 例按**真实写入顺序**（含本次调用自己的 `tool/call`）覆盖「重试放行」「被拒调用留下的预约不挡重试」「真正的并行同命名空间仍被拒」；折叠层 3 例（识别 `SUBAGENT_MODEL_SELECTION`、`denied` 收到修正后尝试回到 `booked` 且正文/工具名以新尝试为准、普通工具失败仍记 `tool_error`）、守卫层 3 例（被拒后同一命名空间重试放行、修正后真的派发出去则重新占住、`released` 仍不可复用）、鉴权层 2 例（两句描述互指且重复装配不叠句、拒绝文案点名 `subagent`）、人格 1 例（两份副本都必须写清 fork 不接受路由字段）。`npm run typecheck` 通过；全量 Vitest 371 个文件通过 / 2 个跳过（6843 例通过 / 9 例跳过，较 0.63.1 的 6834 多 9 例）。

- **[dispatch] 头部骨架改成多行缩进，不再单行压缩**
  - **现象**：派发消息里那段 `dsh-mandate-v2` 头是一行 JSON，落进对话栏的窄框里整块糊掉——`brief_id`、`run_id`、`policy` 谁也扫不出来，复查一次得先复制出去重新格式化。
  - **改法**（`src/host/dispatch-ledger/tool.ts` 的 `readyToSendBlock`、`protocol.ts` 的样板）：新增 `prettyHeaderJson`——键各占一行、`policy` 缩进一层、数组保持内联；`dispatch_ledger {action:"self"}` 渲染的 dispatch 与 report 骨架、以及协议正文里的样板同步改。解析器只做 `JSON.parse`，多行与单行等价，4096 字符的协议预算与 4096 字节的头部上限都照旧通过。
  - **回归**：`test/dispatch-ledger-tool.test.ts` 新增 1 例（骨架 ≥5 行、含缩进的 `brief_id` 与 `policy`、且仍判 `ok`）；`test/dispatch-ledger-header.test.ts` 的样板用例补一条多行断言。

- **[dispatch] 新增派发卡片：`subagent` / `subagent_fork` 的 mandate 头拆成结构，结果与拒绝码单独呈现**
  - **现象**：通用工具行把调用参数当纯文本铺开，`dsh-mandate-v2` 围栏 + JSON 头 + 任务正文挤在窄栏里，`brief` / `run` / 路由 / 边界谁也扫不出来；被守卫拒时，唯一的有效信息（`MANDATE_*` 拒绝码）埋在那团文本里。
  - **做法**：用 DSH 公开的 `tool.call.toolview` 按工具名注册（**不改 DSH 本体、不 fork 内置 UI 包**；该槽「占用 key 即替换该工具的整行」）。新模块 `src/client/dispatch-ledger/`：标题行区分普通派发与继承上下文、带状态词；展开后 `brief` / `run` / `idem` / 路由徽章、`task` / `boundary` / `followup` 条目、任务正文、独立结果区（拒绝标红）、以及「原始参数」折叠——换呈现不丢证据。新增命名空间 `dsh-dispatch-ledger`，中英俄三语齐备。
  - **为什么不是 fork**：通用行来自 DSH 自己的客户端包；fork 会接管**所有**工具行，还要在本仓库支持的每一代 harness 上维护一份副本。槽已经能完成同一件事，且只影响这两个工具名。
  - **回归**：新增 `test/dispatch-ledger-tool-view.test.tsx` 7 例（头部拆分、拒绝码标红且不被吞、原始参数可取回、无 mandate 头降级、fork 标题区分、头部解析三种退化）；`test/client-registration.test.ts` 的槽位清单与 `test/russian-locale.test.tsx` 的命名空间表同步更新。`npm run typecheck` 通过；全量 6866 例（6857 通过 / 9 跳过 / 0 失败）。

## 0.63.1 - 2026-11-07

- **[codemode] 工具调用入参被切断或混入 DSML 残留时补读 `"code"`，不再把整段污染文本当源码编译**
  - **根因**（`src/host/codemode/transport.ts`）：`opendesign/deepseek-v4.1-flash-eco` 会把工具调用的对象头切坏并混入 `</｜｜DSML｜｜` 残留，但 `"code"` 的值往往仍是完整程序（归档里的真实样本 878 字符、可直接编译）。旧解析器在整段 `JSON.parse` 与按花括号切段都失败后落进「纯程序文本」兜底，把整段污染文本当源码编译，报一个与真实原因无关的 `Unexpected token`，还丢掉了那段能跑的程序。两条真实样本（`session-b3b7b035`「今日更新内容查询」，`reasoningEffort: max`）：`{"code_badge_none">\n</｜｜DSML｜｜: … , "code": "<878 字符程序>"}` 与 `{"code_edit_note: …`；损坏在助手消息落库时即已存在（早于工具执行），归模型/网关侧，本条修的是我们对它的**处理方式**。
  - **修法**：`parseArguments` 在「纯程序文本」兜底之前新增损坏负载分支，三件套各自只做一件事——`looksDamagedArguments` 只认两种证据（以 `{"` 开头的对象形态、或正文带 DSML 残留，不拿泛化的 `</` 判据，因为真程序里写 HTML 字符串是正常的）；`splicedMember` 按键名扫描 `"code"` / `"description"` / `"summary"`，值必须是完整闭合的 JSON 字符串字面量（按转义规则扫描后再 `JSON.parse`，不会被值内部的引号或反斜杠骗到）；补不出来则 `damagedArgumentsError` 明确拒绝并提示重发一次完整调用，**绝不把整段负载送进求值器**。`description` 缺失时沿用 `summary → 源码首行` 的既有兜底。
  - **不动的地方**：合法游离程序（含 `<div>` 之类 HTML 字符串）照旧走 `bare` 分支；`fused` 两段拼接、子调用入参别名容错与 `code_tools_*` 发现工具均未改，工具 Schema 未动。
  - **回归**：`test/codemode-argument-recovery.test.ts` 新增 4 条（DSML 污染头补读后照常执行且标题降级到源码首行、尾部截断仍补得回来、源码含 HTML 的普通程序不受影响、补不出值时明确拒绝并回显实际键名 `code_edit_note`）；`docs/codemode-code-run-error-audit.md` 新增 P5 并记入两条真实入参回放。`npm run typecheck` 通过；全套 Vitest 371 个文件通过 / 2 个跳过（6834 例通过 / 9 例跳过）。

- **[kimi-code] 删除从未接线的静态前缀预热 helper**
  - **删的是什么**（`src/host/kimi-code/adapter.ts`）：`maybeWarmupStaticPrefix`、`StaticPrefixWarmupInput`、`StaticPrefixWarmupOutcome`、`MIN_WARMUP_DRAFT_CHARS`、`DEFAULT_MIN_WARMUP_QUOTA_RATIO`，以及因此不再被引用的 `orderStaticPrefixMessages` 导入；`test/kimi-code-adapter.test.ts` 里那条"四道闸门"用例同步删除。
  - **为什么删**：它自 0.63.0 起只有测试调用、没有生产调用点。四道闸门里最关键的是"输入框草稿 ≥ 6 个字符"，而草稿只有客户端拿得到；宿主能碰到的唯一触发点（真实请求入口）串行预热并不比冷启动本身更快，改成与主请求并行又会在同一前缀上做双份冷预填充。语义不成立，删掉，而不是留一个永远不会跑的接线点。
  - **未受影响**：冷启动 singleflight（`acquireColdStartWarmup`、`coldStartGroupKey`、25 分钟 TTL 记忆、2.5 秒跟随预算）、子代理突发错峰、标题请求让行、等待期续热（`cache-wait`），以及静态前缀重排（`orderStaticPrefixMessages` 在 mapper 里照旧生效）。
  - **回归**：`npm run typecheck` 通过；`test/kimi-code-adapter.test.ts`（54 例）、`test/kimi-code-cache-wait.test.ts`、`test/cache-warmup-install.test.ts` 共 102 例通过；全套 Vitest 371 个文件通过 / 2 个跳过（6830 例通过 / 9 例跳过）。

## 0.63.0 - 2026-11-07

- **[codemode] 全量对齐内核 PTC 生命周期/提交车道/错误语义，新增融合参数救援与子调用入参别名容错**
  - **两段拼接参数救援与别名兜底**（`src/host/codemode/transport.ts`）：`parseArguments` 支持原生对象、JSON 字符串、两段拼接（`{"title":…,"message":…}{"code":…}`）与纯程序文本四种形态；拼接时自动提取末段源码并将前段作为 `progress_update` 简报补发（`<callId>:ptc:0`）；兼容 `program` / `source` / `script` 等源码别名键，`description` 缺失时按 `summary → 简报标题 → 源码首行` 三级兜底，拒绝时回显实际传入键名与前 120 字符原始片段。
  - **宿主层子调用入参别名容错**（`normalizeSubCallArgs`）：当目标规范键未提供且别名键非该工具原生属性时，自动将 `read` / `edit` / `write` / `read_image` 的 `path` / `filePath` 映射为 `file_path`、`glob` / `grep` 的 `file_path` / `filePath` 映射为 `path`、`edit` 的驼峰键映射为下划线键、`win_bash` 的 `cwd` / `timeout_ms` / `runInBackground` 映射为规范键、`job_output` / `job_kill` 的 `jobId` 映射为 `job_id`。
  - **对齐内核 `PtcExecutor` / `PtcCalls` 五项机制**（`src/host/codemode/retention.ts`、`executor.ts`、`entry-codemode.ts`、`transport.ts`）：
    1. 展开 Cordis `cordis.original` 包装链，按 `(agent, originalProvider)` 在 `agent.ctx.effect` 上去重注册释放钩子，修复会话/子代理销毁时常驻进程未自动释放的泄漏；
    2. 新增会话级 `awaitPredecessors` 与 `executor.reset(agent)`，新调用进入前等待同会话已 `abort` 的前序运行与进行中的重置排空，重置失败抛 `CodeResetFailedError` 并阻塞后续调用直至重试成功；
    3. 优先通过 `ctx.tools.definitions(exec.agent, exec.toolSet)` 按调用方实时解析可见工具集，消除多会话并发时模块级 `catalog` 互相覆盖；
    4. Commit Lane 在队列头部启动时惰性求值并发分类 `classify()`，并在同步挂载图片与 `additionalContexts` 后立即向程序返回子调用结果，将 `shapeDispatchLog` 与 `tool/ptc-dispatch` 落盘放入带 `maxParallelSubCalls` 背压的有序 `logWork` 链中后台排空；
    5. 对齐 `ToolCallLimitExceededError`、`CodeRunFailedError`（`CODE_RUN_FAILED`）与外层取消 `AbortError`（`ABORTED`），常驻模式下保留子调用超限原始原因与完整诊断。
  - **恒定说明段强化**（`src/host/codemode/rules.ts`）：静态形状表覆盖 10 个内置信封与 2 个裸数组（`job_list` / `list_agents`），补充 `file_path` / `path` / `workdir` 参数键区分、Windows 路径/正则反斜杠转义、非模块图限制，以及子进程 `process.env` 为空（`os.tmpdir()` 与 `node:child_process` 调 `gh`/`git` 缺失环境变量）应改用 `await tools.win_bash({ command })` 的规则，同一部署下保持逐字节恒定。

- **[kimi-code / cache-warmup] 静态引导前缀重排、突发预填充节流与大输出预览留存优化**
  - **静态前缀重排与指纹扩展**（`src/host/kimi-code/mapper.ts`、`adapter.ts`）：识别首轮用户消息中的静态引导块（`AGENTS.md` 指令、技能目录、语言覆盖提示）并稳定前置排序，使主代理与子代理共享更长静态前缀；`prefixFingerprints` 与 `coldStartGroupKey` 纳入 `staticPrefixHash`。
  - **主会话标题让行与子代理突发错峰**（`src/host/kimi-code/adapter.ts`）：`session-title-first-prompt-llm` 旁路请求等待主会话首轮响应头到达后再发出；同账号/同模型并发子代理首轮长负载按 `acquireSubagentBurstPacing` 错峰进入预填充；后台预热增加最小草稿长度（6 字符）与剩余额度比例（20%）门限。
  - **缓存预热投影与留存修正**（`src/host/cache-warmup/projection.ts`、`install.ts`、`retrieval-intent.ts`、`usage.ts`）：区分构建/测试失败日志中内嵌的局部 `diff --git` 与纯补丁输出，避免 25KB+ 测试日志因含快照 diff 而跳过投影；20KB+ 超大 `grep`/`glob` 输出自动开启导航预览；补齐含 `cache_read_input_tokens` 原始字段的命中率统计。

- **[proxy] 系统代理探测不再为无控制台宿主闪出 cmd 黑窗，win32 也不再经过 shell 层（#91）**
  - **根因**：#19 曾以 completed 关闭，但修复从未进入 `src/host/proxy-manager.ts`——win32 分支的 `execSync('reg query …')` 一直缺 `windowsHide`。`execSync` 默认经 `cmd.exe /d /s /c`，当宿主自身没有控制台时（detached 启动的 `dsh web`、GUI 拉起的父进程），Windows 会为这条短命 shell **新分配一个可见控制台**；又因为系统代理缓存 TTL 只有 5 秒，`resolveActiveProxyUrl()` 每跨过一次 TTL 的请求都会复现一次黑窗。
  - **修法**：三条探测（win32 `reg query`、macOS `scutil --proxy`、Linux `gsettings get`）统一改走新增的 `runSystemProbe()`，以 `execFileSync` + `windowsHide: true` 直接起可执行文件：既不再有 `cmd.exe` 这一层（`reg.exe` 的键路径作为独立参数传入，无需 shell 引号），也不会再分配可见控制台。macOS/Linux 上 `windowsHide` 是空操作，但让三个平台的意图只写一次。
  - **不改的部分**：`SYSTEM_PROXY_CACHE_TTL_MS` 仍是 5 秒。把它放宽到 30–60 秒会改变「改完系统代理多久生效」的用户可见语义，属于产品取舍，不在本次修复内；`proxyMode` 为 `direct`/`custom` 时本就不调用探测，无需再改。
  - **回归**：`test/proxy-manager.test.ts` 用 `vi.mock('node:child_process')` 记录探测调用（同时保证测试绝不真的 fork 系统命令），新增「System probe launch shape (#19 / #91)」4 条断言：win32 直接起 `reg.exe` 且参数为 `['query', 'HKCU\Software\…\Internet Settings']`、macOS/Linux 分支同样带 `windowsHide: true`、探测抛错（如沙箱里没有 `reg.exe`）仍回落环境变量。反向验证：摘掉 `windowsHide` 后前 3 条立即失败。

## 0.62.0 - 2026-11-07

- **[opendesign] 随包模型表补齐价目表新增的 4 个模型（37 → 41）**
  - **来源**：`GET /api/v1/public/model-prices`（公开、免鉴权）实测 2026-11-07 返回 41 个 chat 模型，随包表仍是 2026-10-21 抓取的 37 条，差集为 `deepseek-v4.1-flash-eco`（截图里的 DeepSeek V4.1 Flash Eco）、`gpt-6.1-terra`、`hy4`、`kimi-k3.1-pro`。
  - **价格照抄、其余继承**：四条价格取自价目表本身；窗口/输出上限/输入模态/推理档位没有任何来源单独发布，故各自继承同族行（`deepseek-v4.1-flash`、`gpt-6.1-sol`、`hy4-preview`、`kimi-k3`），沿用 `deepseek-v4-flash-vision-exp` 已有的写法，并在行内注释与 `docs/opendesign-line-plan.md` 的风险段标明「继承而来、非独立来源」。`hy4` 与既有 `hy4-preview` 价差正好一倍，是否两者都对外服务未实测。
  - **回归**：`test/opendesign-catalog.test.ts` 新增一条断言这四个 id 的显示名、价目与窗口；补表前该用例报 `expected [ 'claude-fable-5', …(36) ] to include 'deepseek-v4.1-flash-eco'`，补表后通过。README / `docs/providers.md` 的「随包 37 模型表」同步改为 41。

## 0.61.0 - 2026-11-06

- **[codemode] 对齐内核 PTC 提交车道、发现工具输出 Schema 与信封/无损 JSON 契约**
  - **恒定说明段修正**：修复 `tools.read` 示例误将返回信封当字符串使用的问题，改读 `r.lines` / `page["lines"]`；补充 `glob` / `grep` / `read` / `win_bash` / `job_list` 及三个发现工具的真实返回结构，并明确内核 `ptc-runtime-node` 禁止参数对象与 `return` 值包含 `undefined` 属性值。
  - **发现工具补齐返回定义**：`code_tools_search`（含 `browseByNamespace` 兜底分支）与 `code_tools_describe` 新增 `namespace` 与可选 `output` schema；`code` 参数缺失或为空时回显实际传入键名辅助一步自愈。
  - **运行时对齐内核 `PtcExecutor`**：新增 `createCommitLane` 使子调用 `tool/ptc-dispatch` 落盘、图片/`additionalContexts` 延迟注入与 `exclusive` 写屏障严格按提交顺序结算，接入 `tools/ptc-dispatch-log` 瀑布，并监听会话 `sandbox/mode` 变更实时中止模式不匹配的在飞程序。

- **[host / plan-mode] 补齐提问坍塌拦截、计划模式纯文本收尾提醒与跨回合后台任务幂等恢复（零 Kimi 缓存漂移）**
  - **`ask_user_question` 执行期结构守卫**：`dispatch-execution-guard` 新增 `validateAskUserQuestionArgs`，在弹窗前拦截空/纯标点/重复 `id`、重复 `question`、顶层错位 `label`/`description` 与 `options*` 坍塌键，保留合法无选项开放提问，不改动任何工具 Schema。
  - **计划模式纯文本收尾单次自动提醒**：`entry-plan-mode` 与 `plan-mode-cache-guard` 新增跨 `isolate` 隔离域可见的 `installPlanModeExitReminder`，当主控在计划模式下无在跑子代理、无挂起退出且仅以纯文本 `stop` 结束回合时，空闲后自动追加最多 1 次尾部提醒催调 `exit_plan_mode` / `ask_user_question`。
  - **已结算后台任务跨回合幂等守卫**：新增 `settled-job-guard`，当可续接会话在 `interrupt_agent` 触发内核 `disposeOwned` 清空内存表后被重唤醒并调用 `job_kill` / `job_output` 时，自动回查当前会话自身的 `job/settled` 持久记录并幂等返回终态，消除假性 `unknown job` 报错。

- **[mappers] 修复全部 8 条 OpenAI 流式映射器同 `index` 并行工具调用粘连**
  - `opendesign`、`cline-pass`、`kimi-code`、`command-code`、`glm-coding-plan`（OpenAI 面）、`qoder`、`step-code`、`workbuddy` 在同一流式 `index` 上收到携带不同非空 `call.id` 的新工具调用时，自动结清前一块并开启独立 `tool-call` 块，消除 `{...}{...}` 参数拼接导致的 `expected an arguments object` 与 `invalid arguments` 报错。

- **[claude / codex] 支持会话中途增删工具不重写请求头前缀，并统一拦截孤儿工具调用（#89, #90）**
  - `codex-chatgpt`（Responses）经历史与 `additional_tools` 承载会话中途新增工具；`claude-subscription`（Anthropic Messages）接入 `tool_addition` / `tool_removal` 块承载中途工具变更，避免顶层工具表抖动破坏前缀缓存。
  - 所有 Anthropic Messages 形态线路统一清理未配对的孤儿 `tool_use` / `tool_result`，并将 `progress-updates` 催促文案同步指向当前可达的直接调用或 `code_run` / `run_code` 程序调用形态。

- **[preset] 删除 `dispatch` 的 R0.5 兼容性闸门：调度模式以 harness ≥ 0.2.1-rc.2 为下限**
  - **前提已消失**：旧代 Agent Teams 运行时（注册 `spawn_teammate` 并用 team 作用域顶替 `send_message` / `list_agents` / `interrupt_agent`，导致派出的子代理失联）在 harness **0.2.1-rc.2** 被整体移除，现行 team 只剩共享任务板。闸门的判据在新代恒为"缺席"，代价却是每个新会话先跑一次 `code_run` 枚举工具清单——只为走到唯一那个分支。
  - **删的是什么**：persona 的 `## R0.5 · Compatibility Gate` 整段（判据、"`Orchestration ready: subagent`"打点、以及"停下并用 `ask_user_question` 把三条出路交给用户"的旧代出口），流水线行里的 `R0.5 Gate ->`，子代理豁免列表里的 `R0.5`，反模式第 2 条的 `(R0.5)` 标记（改为 `(R1, R6)`）。两份副本（`presets/dispatch/agent.cordis.yml` 与 `src/host/agent-preset.ts`）同步删除。
  - **留下的是什么**：原段落中与代次无关的**任务板契约**抽成独立的 `[Agent Teams Board]` 段——board 工具声明冻结（在册不等于可用，以 `team_task_list` 调通为准）、任务板只是记账而非第二派发器、`dispatch_ledger` 仍是派发权威、R5 任务书仍是任务契约、ready 不等于开工、不得用 `reassign` 绕开 R6。
  - **支持面**：`peerDependencies` 不动（插件其余部分仍覆盖 0.1.2-alpha.5 → 0.2.2-rc.1），但**调度预设的编排能力以 harness ≥ 0.2.1-rc.2 为下限**，`presets/dispatch/README.md`、`docs/architecture.md`、`docs/troubleshooting.md` 三处同步写明；排障表里"首轮即停下并提示与 Agent Teams 冲突"一行改写为"更早代次不受支持"。
  - **回归**：`test/agent-preset.test.ts` 的相关断言由"闸门在场"翻转为"闸门已移除"（`R0.5`、判据句、`Orchestration ready`、旧代出口四条统一为 `not.toContain`），任务板契约的 7 条断言原样保留；长度天花板 19000 不变，删除腾出的字符作为余量。

## 0.60.0 - 2026-11-06

- **[codemode] 对齐内核 PTC `run_code` 使用配置、补齐前端语法高亮卡片并消除 Kimi 缓存边际损耗**
  - **前端语法高亮视图**：新增 `src/client/codemode/` 并在 `tool.call.toolview` 注册 `code_run` 专属卡片（中/英/俄三语），剥离外层参数 JSON 包装，复用宿主 `--shiki-*` 与 `--dsw-*` 主题变量渲染 TypeScript / Python 语法高亮、自动换行切换、一键复制纯源码、独立输出区与轨迹检查跳转。
  - **传输层与 PTC `run_code` 配置同步**：`code_run` 动态投影运行时语言、REPL/函数体风味、超时默认/上限说明以及单次沙箱提权参数（`sandbox_permissions` + `justification`，接入宿主 `approval` 审批且提权执行不污染常驻 `stateOwner`）；子调用支持 `maxParallelSubCalls` 读写屏障、`maxSubCallsPerMinute` 超时折算配额、图片块/`additionalContexts`/`concluded` 转发，并在报错时保留已捕获日志与沙箱诊断。
  - **Kimi Code 缓存与调度双轨优化**：将提示词点名直呼的 `progress_update`、`structured_output` 与 Windows 下的 `win_bash` 纳入默认原生工具白名单，避免整批 `UNKNOWN_TOOL` 连坐拒绝与废步重跑；将 `code_tools_*` 发现工具收拢至 `code_run` 内部调用以缩减固定前缀，并同步清理 `dispatch` 预设双副本中的旧纯 PTC 括号限定。

- **[preset] 调度模式探测只信实际挂载它的 harness 安装（#88）**
  - `packageInstalled` 在最近 manifest 缺少子路径时立即判定缺失，不再向外层或 profile 的旧版残留继续搜索；`import.meta.resolve` 的插件侧结果也只有落在 harness 自身包树内才用于 harness 行。
  - 插件自有子入口与随包 native executor 仍从插件依赖闭包解析；旧代 harness 的真实 `list-agents` 导出继续保留，新代或旧副本文件同步路径只禁用该可选行，不再让整份调度预设不可选。
  - 回归覆盖当前 harness + 旧 profile 的跨根污染、旧代导出保留、插件 native executor 与无 harness 入口 fallback。

- **[command-code] 同步官方 1.88.4 注册表，crouton-alpha 正确支持图像（#87）**
  - 随包能力表与脱敏夹具完整更新为 109 条；`stealth/crouton-alpha` 按官方声明提供 `text/image`、`low/medium/high/xhigh/max`、1048576 上下文与 943718 输出上限，同时加入 Ling 3.1 Flash 1019 及其隐藏 free 别名。
  - 默认选择迁移改为逐代回放 1.88.4 / 1.88.2 差异：未手改列表的旧用户升级后仍获得当前目录，显式选择与空选择语义不变；未知模型继续保守回落为纯文本。

## 0.59.0 - 2026-11-06

- **[codemode] 程序内的每条子调用重新写回会话：界面能看见「启动了哪个工具」**
  - **缺的是什么**：内核的 PTC 传输会为每条子调用 append `tool/ptc-dispatch-start` / `tool/ptc-dispatch`，界面（`tool-call-tree`）靠这一对事件把子调用画到父调用下面；本行的程序交给内核运行时执行，而那两条事件不在运行时的对外契约里，于是 Code Mode 会话里回放事件**一条都没有**（实测 26 条 `tool/call` 对 0 条 `tool/ptc-dispatch*`），一次程序在界面上只有「一行日志 + 一具黑盒」。
  - **补法**：[`src/host/codemode/transport.ts`](src/host/codemode/transport.ts) 新增 `createDispatchLog`，在子调用**真正进入执行 lane 之后**写 start、结算时写 settle，字段（`rootCallId` / `parentCallId` / `subCallId` / `name` / `arguments`）与内核逐字对齐；`subCallId` 沿用既有的 `<父>:ptc:<n>` 命名，因此 `isNestedCall` 与界面两侧都不用改。
  - **时序诚实**：写调用受互斥闸门串行化，start 记在 lane 里而不是提交时——排队中被放弃的调用一条都不写（与内核「调度器真的开始才记」一致），并发时的顺序不会撒谎。
  - **成对且有界**：失败也写 settle（带 `isError` 与 `error` 身份），只写 start 会留下永远不收尾的行；回放副本的单个文本块截到 8000 字符，程序本身拿到的值不受影响。
  - **不碰程序**：`entry-codemode.ts` 的 `callTool` 只是**多回传** `content` / `meta` / `error.info`，`value` / `text` 语义不变；append 异常一律吞掉，老代 harness 没有这两种事件时降级为「没有回放」，而不是 `code_run` 失败。
  - **验证**：`test/codemode.test.ts` 新增 5 项（成对写入与 id 对齐 / 失败收尾 / 并发时序 / append 抛错降级 / 无会话时静默）；把 start 或 settle 各抹掉一处，各有 3 项转红。

- **[preset] `dispatch`（调度模式）改用 Code Mode，替代 PTC 呈现**
  - 新增本包子入口 `./codemode`（`src/entry-codemode.ts` + `src/host/codemode/*`）：预设自身注册的工具保持原生可调，预设清单以外的工具（MCP、profile 级插件、按 agent 注册的工具集）不进入模型上下文，只能在 `code_run` 程序中通过 `code_tools_list` / `code_tools_search` / `code_tools_describe` 发现后调用。
  - 遮蔽接缝是 per-scope `ctx.tools.setExecutor()`（0.2.2+）：`describe()` 决定请求面，`execute()` 在派发前拒绝模型直呼被遮蔽的名字并给出发现指引；程序内子调用整批委托给内核原生 executor，保留完整策略 / 审批 / post-execute 管线。
  - **kimi-code 缓存前提**：说明段恒定（无计数、无 namespace 清单）；`code_run` 与 `run_code` 同等享受 `ref://` 大输出预览与 `cache_warmup_result` 精确补读。
  - 代次降级：解析不到 `@deepseek-ai/dsh-tool-executor-native` 时自动退回 `tool-executor-ptc`（或更早的 `agent-tool-presentation`），旧代行为不变。
  - 依赖：新增 `@deepseek-ai/dsh-tool-executor-native`（真实依赖；profile 插件解析不到宿主内核包）。已知限制：不提供程序级 `sandbox_permissions` 升级。（原先还写着「程序内子调用不写回放事件」，该限制已由 0.59.0 的 `createDispatchLog` 解除，见上一条。）

## 0.58.0 - 2026-11-04

- **[harness] 支持 DSH 0.2.2-rc.1，并保留 0.2.2-alpha.3、latest 0.2.1-rc.5 与旧代兼容**
  - 开发基线切换到 `0.2.2-rc.1`，同步正式版 Cordis `4.1.0`、Loader `1.1.0` 与 Schemastery `3.19.0`；`peerDependencies` 完整保留自 `0.1.2-alpha.5` 起的全部历史子句并追加 `^0.2.2-rc.1` 及对应正式版 vendor。
  - 核对上游 `dsh-v0.2.2-alpha.3..dsh-v0.2.2-rc.1` 全部变更（387 个 `package.json`，0 个非 `package.json` 源码文件）：PTC 独立 executor、计划模式与修剪器 fork、五大宿主缓存守卫及子代理授权接缝均无需改动。上游 `dsh-tool-pwsh-persistent@0.2.2-rc.1` 已补齐发布，`npm exec --package=@deepseek-ai/dsh@0.2.2-rc.1` 闭环恢复正常。
  - **验证**：新基线 `0.2.2-rc.1`、精确 `0.2.2-alpha.3` 洁净室与精确 `0.2.1-rc.5`（当前 npm `latest`）洁净室结果逐项一致，强制全工程类型检查 0 错误，全量 Vitest 均为 **359 文件 / 6584 项通过**（另 2 文件 / 9 项跳过）；旧代精确 `0.1.5-rc.1` 洁净室在仅排除已知 `0.1.7+` PTC 测试文件后为 **358 文件 / 6579 项通过**（另 2 文件 / 10 项跳过）。打包产物在本机 `0.2.2-rc.1` 隔离 Web Profile 安装与启动零报错，`/status` 与 13 线路 `/hub/overview` 路由冒烟通过。详见 `.dsh/skills/dsh-harness-upgrade/references/0.2.2-rc.1.md`。

- **[codex] 同一工作空间下的不同用户不再互相覆盖：账号池改用「工作空间 + 用户」复合身份（#85）**
  - **缺陷**：账号池的去重键是 `accountId ?? email`，而 `accountId` 来自 `chatgpt_account_id`——同一工作空间的每个成员都共享该值。于是添加第二个成员时命中了第一个成员的行，凭据被原地覆盖：卡片仍显示「已登录 1 个账号」，先前的账号从列表消失、无法再选回。
  - **两种身份分开**：上游工作空间身份（`credentials.accountId`，即请求头 `chatgpt-account-id`）保持不变；本地登录身份改为 `(workspace, user)`，用户 id 优先级 `chatgpt_user_id` → `sub` → 邮箱，且工作空间 id 在有用户声明时**绝不**单独充当身份。
  - 复合身份用显式序列化（JSON 数组）后取 SHA-256 前 32 位十六进制，而不是可读拼接：避免分隔符伪造、`catalogSnapshotName` 把 `[^a-z0-9]` 折成 `_` 后的键碰撞，以及把邮箱写进快照文件名。
  - 新增 `src/host/codex-identity.ts`（`parseJwtClaims`/`extractIdentity` 迁入其中），并把它接进四处身份用途：号池 `dedupeKey`、刷新 single-flight `refreshKey`（回退 `refreshToken`）、模型目录缓存键、无号池路径的额度快照键。
  - **顺带修掉的两处同源问题**：目录缓存原本是单槽且失败回退不看 key，会把 A 账号的目录当成 B 的答案；改为按身份键的有界 Map（8 条）+ 按身份重放持久化快照，失败只回退到**当前身份自己**的条目。`credentials.userId` 随凭据持久化，令令牌轮换不再让一个账号看起来像两个。
  - **兼容**：旧行没有 `userId` 字段，身份从已存令牌的 claims 重新推导，因此升级后重新授权仍命中原行，不会长出重复账号；三个用户声明全缺时才退化为工作空间身份，与改动前一致。
  - **验证**：`test/codex-account-identity.test.ts` 16 项回归（同工作空间两成员独立保存/原地更新/跨工作空间区分/旧行迁移/刷新独立/目录不串/额度不串）；把四处规则临时改回旧写法后有 6 项失败，确认测试确实能抓住该缺陷。`npm run typecheck` 0 错误；`npx vitest run` 全量通过。

- **[packaging] 补上 `engines.node`：把「旧 LTS 装得上、跑起来才炸」变成安装期可见**
  - 用户反馈称 `package.json` 没有 `engines` 字段、建议补 `">=18.0.0"`。缺字段属实，建议值不成立：`dependencies` 的 `undici ^8.10.0` 自声明 `node >=22.19.0`，且被 tsdown 内联进 `lib/index.js`（宿主侧约 4.2 MB 单文件），代理与 fetch 走的就是这份代码。`>=18.0.0` 会把 Node 18/20 判成受支持，问题只从「装的时候就报」推迟到「运行到代理/流式请求时炸」。
  - 按真实下限声明 `"engines": { "node": ">=22.19.0" }`；README「环境要求」同步写明该数字与来源。
  - `test/package-integrity.test.ts` 新增断言：`engines.node` 必须存在、必须是 `>=X.Y.Z` 写法、且不弱于内置 undici 的下限（防止日后又退回 `>=18.0.0` 这类口号值）。
  - **验证**：`npm run typecheck` 0 错误；`npx vitest run test/package-integrity.test.ts` 全通过。

- **[workbuddy] 同步 2026-11-04 随包模型目录与跨区保守能力合并**
  - 按最新国区与国际区实时 `/v3/config` 刷新 `src/host/workbuddy/model-catalog.ts` 离线兜底表：仅最大窗口取并集，默认服务窗口、输出上限、思考档位与图片/关思考开关均取两区交集，避免任一区域网关返回 400；同步更新两区独有模型归属（`regions`）并清空已正式上架的 `UNPUBLISHED_MODELS`。
  - 新增 `isUntouchedModelSelection` 兼容旧版随包默认勾选集合，未手动改过勾选的用户升级后自动获得新目录全集。

## 0.57.0 - 2026-11-03

- **[team] 与内置 Agent Teams 共存：修正 R0.5 判据，并把策略段改成尾部投递**
  - **前提已变**：harness `#7519` 之后，Agent Teams 不再自己拥有队友创建与消息通道（`spawn_teammate` 已移除），消息与名册改为复用子代理工具；内置团队工具只剩共享任务板 `team_task_create/list/get/update`。旧 R0.5 的「`spawn_teammate` 或 `wait_agent` 任一在场就停」在本代恒真——`wait_agent` 正是 `dispatch` preset 自己挂的工具，每个会话首轮都会被误判为不可编排。
  - R0.5 改为只按 `spawn_teammate` 判代：旧代运行时仍停下并把选择交给用户；现行运行时与调度模式并行，并写明「任务板只是记账，`dispatch_ledger` 仍是派发权威、R5 任务书仍是任务契约，ready 不等于开工，不得用 `reassign` 绕开 R6」。
  - 新增 `team-policy-cache-guard`（默认开启，`teamPolicyCacheGuard`）：装配时摘掉内置 `team:policy` 段并捕获官方当次原文，切开关时以尾部用户消息投递一次、关闭时补一条撤销通知；该段从未出现时只报一条 warn。与计划模式守卫同一套接缝，中途切团队开关不再改写 system prompt。
  - 设置卡新增「智能体团队策略段」一行（zh/en/ru），语义与宿主 schema 一致（缺键＝开）。
  - **验证**：`npm run typecheck` 0 错误；全量 360 文件 / 6574 项，**6565 通过 / 9 跳过**；`lib/` 干净重建、`npm pack --dry-run` 与真机设置页视觉检查通过。


## 0.56.0 - 2026-11-03

- **[dispatch] L2 执行拓扑与同路由父 fork 策略**
  - L2 按耦合度与并行收益选择 Lead-Core / Hybrid / Fan-out；子代理卡支持按主模型配置同路由父 fork 权限，并补齐授权、路由审计与界面状态。

- **[harness] 支持 DSH 0.2.2-alpha.3，并保留 latest/next 0.2.1-rc.5 与旧代兼容**
  - 开发基线切换到 `0.2.2-alpha.3`，同步 Cordis `4.0.6-alpha.2`、Loader `1.0.7-alpha.2` 与 Schemastery `3.18.6-alpha.2`；旧 peer 范围全部保留。
  - `dispatch` 在新代直接挂载官方 `@deepseek-ai/dsh-tool-executor-ptc`，旧代继续使用 presentation 兼容行；真实 PTC 测试同时覆盖两种调用协议。
  - 上游 plan-mode 的渐进准入与 pruner 仍不完整覆盖内容前缀缓存需求，因此保留两个 fork 和跨 preset 守卫；plan 投影继续使用 v4/v3 协商。
  - 子代理授权适配 0.2.2 的新工具描述与父路由限制，不再把“无 Session allowlist”误报为完全不受限；按主模型覆盖、显式路由要求和 fork 授权仍由插件提供。
  - DSH 官方俄语界面已上线，插件俄语包仅继续翻译自己的设置命名空间，不移除私有词典。
  - **验证**：alpha.3 与精确 rc.5 均为 **357 文件 / 6554 项通过**（另 2 文件 / 9 项跳过），强制全工程类型检查、构建、锁文件与打包检查通过；旧代 0.1.5 在仅排除已知 PTC 文件后为 **356 文件 / 6549 项通过**。实际 tarball 在本机 alpha.3 的隔离 Profile 安装成功，Host 状态与 13 线路 Hub 路由 smoke 通过。
  - **边界**：上游 alpha.3 npm 安装自身因 `dsh-tool-pwsh-persistent@0.2.2-alpha.3` 未发布而报 `ETARGET`；本机源码实例的无关 typert/可选包缺失又阻断了 GUI preset 创建，因此本轮不宣称这两项已验收。详见升级记录 `.dsh/skills/dsh-harness-upgrade/references/0.2.2-alpha.3.md`。

## 0.55.0 - 2026-11-02

- **[i18n] 宿主侧也能说中英俄：一条镜像缝把界面语言送进线路名与宿主文案**
  - **现状**：设置卡与 Hub 早就有 zh/en 两套字典、俄语语言包（#65）也已覆盖 14 个命名空间，但**宿主说的话只有中文**——`providerInfo()` 的线路名、额度失败、429 冷却、登录流程与号池报错全是中文常量，英文/俄语界面照样显示中文。
  - **缝**：宿主没有 locale 服务，harness 的 `LlmProviderInfo` 也不带语言位。于是由客户端把 `ctx.locale.getSnapshot().active` 镜像到新的 `POST /i18n/locale`（沿用既有同源 POST 校验），宿主侧一个模块级运行时在任何出话时刻读取它。默认语言是 `zh`，没被镜像过的安装保持原话术。
  - 新增 `src/shared/i18n-contracts.ts`（`zh-CN`→`zh`、`ru-RU`→`ru`、未知→`zh`）与 `src/host/common/i18n/`（运行时、`t()` 插值、三份字典；`en`/`ru` 用 `Record<HostLocaleKey, string>` 由类型强制与中文键集对齐）。
  - **线路名**：13 个 `providerInfo()` 改走 `localizedProviderName()`；Hub 卡片名与详情页标题改走新增的 `cardName.<id>` 键（三语）。
  - **文案**：ChatGPT 号池、Antigravity 429、WorkBuddy（登录流程 + 号池）、Qoder（登录 / 令牌 / 额度 / 路由 / 凭据）、Step Code（登录阶段 / 授权地址 / 号池 / 路由 / 凭据）、GLM（额度接口 / 三条 429 冷却 / ZCode 登录全流程 / 路由）的用户可见文案全部入字典；**中文模板逐字保留**，因此既有断言一条未改。
  - **进度更新**新增 `ru` 语言档（`auto` / `zh` / `en` / `ru`）与 `locale/progress-updates/ru.json`。
  - 仍为中文（有意保留）：各线路 mapper 与兑换链的**内部诊断**、开发者日志、静态模型目录描述、widget-board 看板文案（后者本身已中英双写在一个字符串里）。
  - **验证**：`npm run typecheck` 0 错误；全量 Vitest 357 文件 / **6550 项通过**（另有 2 文件 / 9 项跳过）；`lib/` 干净重建后 `npm run build` 与 `npm pack --dry-run` 通过；真机 GUI 三语视觉验收（同 1280×800、深色主题）：中文与改动前逐字一致，English / Русский 下 Hub 卡片名与新增语言档正确切换。

## 0.54.0 - 2026-11-02

- **[provider parity] 对照官方 Agent / 客户端修复其余线路的能力与性能差异**：
  - Claude：未知模型按当前代能力处理，支持原生 mid-conversation system 消息，模型发现禁重定向并使用 3 秒超时，单图与整请求图片预算分离；
  - GLM：Anthropic 面改用 `output_config.effort`、按模型关闭思考、增加缓存断点并补齐业务码分类；
  - Command Code：完整刷新官方 106 模型注册表，取消无依据的输出上限，Anthropic system 增加缓存断点；
  - Cline / OpenDesign：按各自官方规则选择输出预算字段，Cline 增加有界空回复重试，两者扩大上下文溢出恢复并保留旧词面；
  - Step / Qoder：Step 无真实 cap 时省略 `max_tokens`，Qoder 会话亲和按账号隔离并纳入并发闸门；
  - Claude / Antigravity / Qoder / Step / WorkBuddy：图片预算按实际上线 payload 计量，避免误丢缩放后可用的图片。
- **[docs] 新增 `docs/provider-agent-parity-audit.md`，记录各线路官方基线、修复范围及仍需 live 验证的边界。
- **[all routes] 静默流两分钟判死，不必再等满五分钟**：每条线路的空闲看门狗阈值原本都是 300_000，与 undici 判死静默 HTTP/2 流的 300 s **完全同值**——两个计时器同时到点、传输层先抛，应用层的 `TIMEOUT` 判定从来没拿到话语权。线上为此付的代价是：5 分钟零输出 → 重试在 300 s 之后才起 → 又被手动中止，一轮白等约 9 分钟。现在共享默认降到 120 s（antigravity / claude / cline-pass / command-code / glm-coding-plan / kimi-code / minimax-code / opendesign / workbuddy 各自常量同步，qoder / step-code 直接吃共享默认），并且**每条线路都在收到响应头时 pulse 一次**，把「连接 + 预填充到首字节」与「流内静默」拆成两个 120 s 窗口：慢启动不会被误杀，开了口却不再出声的流两分钟判死并立即进入既有重试策略（3 次、1.5 s 起退避）。ollama 是唯一例外，保留 300 s 并在自己的 `types.ts` 写明理由——本地推理受算力限制，长上下文可能要几分钟才出第一个字节。120 s 是量出来的：该会话 104 次请求里相邻 chunk 最长静默 6.4 s（6,539 个间隔）、从 step 开始到首字节最长 65 s（21 万 token 的 prompt）；日志里 135.6 s / 89 s / 197 s 那些「间隔」是推理块 `dt` 累加的总时长，不是静默，不能当作阈值依据。新增 `test/stream-idle-budgets.test.ts` 钉住共享阈值严格小于 300 s、各线路必须等于它、ollama 必须更大；`test/kimi-code-stream-idle.test.ts` 新增「首字节慢、响应头正常」用例（去掉响应头那一次 pulse 即变红）。
- **验证**：`npm run typecheck` 0 错误；全量 Vitest 355 文件通过、6529 项测试通过（另有 2 文件 / 9 项跳过）；`lib/` 清空后重建、`npm pack --dry-run` 与 `git diff --check` 通过。

## 0.53.0 - 2026-11-01

- **[dispatch] Mandate v2 头部协议：样板自洽、可直接复制的骨架、会自纠的拒绝文案**
  - **协议自带的样板是非法头部**：`dispatch_ledger {action:"self"}` 打印的派发样板带着 `"grant":null`，被 `kindViolation` 判成"抄错角色"（`a dispatch header must not carry grant`）——模型照协议抄一次被拒一次。样板已去掉该字段，并新增 **PER KIND** 一节写明 dispatch / report / steer 各自携带的字段集；`test/dispatch-ledger-header.test.ts` 新增用例把正文里**每一段围栏**都丢给真解析器，判不出 `ok` 即回归。
  - **`null` 与字段缺失同义**：`parent_mandate` / `grant` 在 schema 里是 `nullable()`，解析器却把 `null` 当成"携带了该字段"。现在 `null` 等价于没写，真的带了值仍按原规则拒绝。
  - **不再要求模型手写 JSON**：`self` 的结果在协议正文之前多打印一段可复制头部——协调者拿到 dispatch 骨架（policy / prompt_ref 已填、ids 每次渲染现造），子代理拿到自己那份 mandate 的 report 头（只差 `status`）。骨架生成后先过 `parseMandateHeader` 自检，非法就不打印；协议正文仍在结果最尾部，值形状与工具声明面不变。
  - **拒绝文案自纠**：任一 kind 违规的 reason 尾部追加"该方向允许携带的字段集"，守卫的两条 `MANDATE_KIND` 同样追加，子代理从"逐个字段试错"变成一次往返改对。
  - 授权语义一处未动：命名空间永不重用、血缘、扩权上限、容量判定全部原样。

- **[kimi-code] 号池不再“自己切号”：切号不被旧轮询顶回、重登绑定账号、登录不再改写当前选择**
  - **前端旧响应不再覆盖切换结果**：设置卡的 60 s 轮询、可见性回调与额度 follow-up 各发各的 `/status`，一条更早读出、更晚返回的答案会把刚切换的账号顶回旧账号（jsdom 里用真实组件复现：点「设为主账号」后显示新账号，旧答案到达后变回旧账号）。现在每次读取带一个单调代次，只有仍是最新的答案才应用；10 个账号 / 模型 / 额度动作统一走 `applyStatus`，应用自己的答案前先作废在飞读取。守卫只丢弃过期答案，不冻结卡片——新的一轮轮询仍然会生效。
  - **重登绑定到具体那一行**：设备码登录授权的是浏览器里当前登录的账号，而 `/login` 会把拿到的账号直接加进池子——在 A 行点「重新登录」时若浏览器已是 B 账号，就会静默替换 B 并连带移动轮转位置。现在 `/login` 带 `accountId`，按身份键（`userId` 优先，其次邮箱）比对；不一致就终止登录流程并回「重新登录的是 X，本次登录的却是 Y，已取消，号池与凭据都没有改动」。拒绝发生在 `store.write` **之前**（`oauth.ts` 新增的 `accept` 钩子），镜像凭据与号池一个字节都不会被写。
  - **登录不再顺手改写「当前账号」**：`addAccount` 原先在主账号重新登录时把 `activeAccountId` 拉回主账号，所谓“重登之后又切回那个号”就是这一行；现在只有池子从未有过选择时才补位。
  - **`/status` 只读一次号池**：原先 `read()` 拿到 `activeAccountId` 后，`listAccounts()` 内部又读一次，两次之间落一次写就会让同一响应里的「当前账号」和账号列表来自两份快照。新增 `summariesOf(document)`，状态与列表派生自同一份文档。
  - **验证**：新增 `test/kimi-code-switch-race.test.tsx` 钉住「旧答案不得翻盘、新答案仍生效」；新增 `test/kimi-code-relogin-binding.test.ts` 钉住身份不一致被拒（流程 error、账号数不变、`activeAccountId` 不变、镜像文件仍为空）、身份一致则正常替换、普通登录不改选择；`test/account-pool-core.test.ts` 补一条「池子已有选择时加号或重登都不改 `activeAccountId`」。

- **验证**
  - `npm run typecheck`（host / client / test / scripts 三工程）0 错误。
  - 全量 `npx vitest run`：**349 files passed / 2 skipped，6170 tests passed / 9 skipped**，exit 0（本次新增 5 条用例）。
  - dispatch 定向复核：`npx vitest run test/dispatch-ledger-{header,tool,guard}.test.ts test/dispatch-model-surface-contract.test.ts` **101 passed**；用真解析器复核旧样板（带 `grant:null`）现判 `ok`，报告头带 `task` 的拒绝串已自带字段集。

## 0.52.0 - 2026-11-01

- **[minimax-code] 请求形状、thinking 回放、缓存守卫与运行时增强对齐官方 agent**
  - **请求身份**：Messages 请求补 `anthropic-beta: interleaved-thinking-2025-05-14`（签名 thinking 块回放与推理回流传所需），模型面改用协议自己的 `user-agent: MiniMaxAgent`，并只在有会话时带上 `x-mavis-session-id` / `x-mavis-agent-id` / 时区偏移；签到、额度、重置卡等第一方面仍用本插件自己的 `USER_AGENT`，不伪造官方遥测身份。
  - **工具调用前言**：带工具且有系统提示的会话，在系统文本**末尾追加**一条「非平凡工具步骤先用一句用户可见文字说明」的规则；追加在调用方 prompt 之后，被缓存的前缀保持原位。
  - **thinking 回放不再因账号池轮换丢失**：签名块的来源校验不再比对 auth owner（换号、续期不会改变模型签过什么），只校验 scope / route / model；无法重放为签名块的推理**降级为纯文本**而不是静默丢弃，redacted 块与脱敏标记仍按原行为丢弃。
  - **不再默认顶到最贵的档位**：`reasoningEfforts` 的 `defaultReasoningEffort` 全部改为 `null`，没选档就不发 `output_config.effort`；thinking 关闭态与空串也不再发档位，避免「未选择」被悄悄放大成 `max`。
  - **工具 schema**：每个工具声明 eager input streaming；流式到达的工具调用参数按请求当时的 schema 修复。
  - **新增 `src/host/minimax-code/runtime-enhancements.ts`**：按官方 `edit-prepare-arguments` / `input-validation` / `runaway-guard` 移植——参数无损强转（数字字符串仅在可无损还原时转、`"2.5"` 遇 `integer` 不转、布尔只认字面 `"true"`/`"false"`、`{"item": [...]}` 还原为数组）、PTC 模式下直调原生工具的提醒、工具级失控守卫（同一动作连击 / 同一族错误连击 / 后台任务轮询无变化）。守卫**永不拦截**，只追加提醒；四条接缝都不碰工具声明面。
  - **缓存前缀计费线路**：`minimax-code` 加入工具结果修剪的默认跳过名单（改写历史工具结果会让 provider 前缀缓存从改写点失效到对话末尾），同时纳入 PTC `tools:sdk` 段的缓存冻结名单。

- **[kimi-code] Anthropic 协议线路（A 协议）对齐官方客户端**
  - **thinking 跨轮回放**：请求携带 `context-management` beta 与 `clear_thinking_20251015` context edit——已消费的 thinking 由服务端清掉而不是重放，保留思考的同时不炸上下文；无 `signature_delta` 的流式 thinking 按 Kimi 端点行为处理。
  - **前缀缓存断点**：在最后一条消息的最后一个**可缓存块**上打 `cache_control: {type: 'ephemeral'}`，不可缓存的块不加该字段，避免服务端拒绝。
  - **多模态**：视频成为一等 content block（`{type:'video', source:{type:'base64'|'url'}}`），模型不支持时降级为文字说明而不是发出空消息；本轮已上传的托管文件引用**替代**内联 base64（携带短 URL），未命中再走原来的内联路径。
  - **并行工具结果按声明顺序回填**：同一次 assistant 声明的多个调用，结果即使乱序到达（恢复会话、迟到工具）也按声明顺序发出；未声明调用的结果保持相对顺序排在已作答之后。工具调用上的 provider 私有字段原样回放。
  - **模型清单双方言解析**：统一 schema（`limit.context` / `limit.input` / `reasoning.type` / `reasoning.effort.valid|default` / `modalities.input` / `tools.dynamic_load`）优先，旧的扁平字段（`context_length` / `supports_thinking_type` / `think_efforts` / `supports_image_in` 等）兜底；`valid_efforts` 受 `support` 门控，默认档不在可选列表里时直接丢弃而不是带进首个回合；空数组/非数组读作「服务端没说话」而不是空列表。
  - **新增 `KIMI_CODE_CUSTOM_HEADERS`**：按官方 `ANTHROPIC_CUSTOM_HEADERS` 的换行 `Name: Value` 格式追加自定义请求头，是**最低优先级**的一层——设备身份头与调用方自带的头都覆盖它，且按大小写不敏感匹配，不会出现同名头重复发送。
  - **新增 `src/host/kimi-code/repeat-breaker.ts`**：移植官方 `AgentToolDedupeService` 的四段式重复刹车——连击 3-4 次提醒先说明「期待这次调用给出什么新东西」，5-7 次给出证伪/缺输入/收尾三选一，8-11 次要求改用文字收尾，第 12 次起执行期守卫**接管**这一轮（后续调用全部拒绝，只准交文字结论）；开关为 `KIMI_CODE_REPEAT_BREAKER`，四条接缝同样不碰工具声明面。

- **验证**
  - `npm run typecheck`（host / client / test / scripts 三工程）0 错误，`npm run build` 通过。
  - 干净构建：把 `lib/` 整体移开后重建，868 个产物文件与旧树**逐名一致**（无已删除源码的陈旧声明泄漏）；`npm pack --dry-run` 为 **885 files / 4.1 MB**。
  - 全量 `npx vitest run`：**347 files passed / 2 skipped，6155 tests passed / 9 skipped**，exit 0。
  - `src/compat.ts` 的 `PLUGIN_VERSION` 同步到 `0.52.0`——`test/responses-client.test.ts` 强制它与 `package.json` 一致，忘记改动会在发版前直接变红。

## 0.51.1 - 2026-11-01

- **[kimi-code] 修复工具调用批次被动态工具声明/用户消息打断导致的 HTTP 400**
  - `buildOpenAIRequest` 追踪当前 `assistant(tool_calls)` 尚未闭合的 `awaitingToolCallIds`：在工具批次尚未收齐全部 `role: 'tool'` 响应前，暂存中途到达的 `developer`（`tool-addition` / `tool-removal` 生成的 `role: 'system'`）、工具结果图片及 `user` 消息，待该批次全部 `role: 'tool'` 消息发出后再按原顺序释放。
  - 若历史中某轮工具批次因中断等原因未闭合，自动补齐 `[no result: the tool call did not complete]` 占位 `tool` 消息，避免上游网关拒绝整轮请求；正常闭合的轮次输出字节零变化，前缀缓存 100% 保持原样。

- **[kimi-code] 修复图片预算持久化、body-fit 漂移归因与 1M 档请求体上限（Closes #80）**
  - 统一以实际发出的 `sentBuild`（包含上传后构建与 404 inline 重试构建）而非预测量 `measured`（`ms://000...` 占位符）统计 `requestImageBytes`、`bodyFitDroppedKeys`、`budgetDropped` 与 `newlyDroppedCount`，确保 inline 回退触发的 body-fit 淘汰准确写入 `budgetDropped` 并归因为 `image-offload`。
  - 将 1M 档模型的默认请求体上限 `LONG_CONTEXT_MESSAGE_BODY_BYTES` 从 `8 MiB` 提升至 `24 MiB`（20 MiB 双水位图片预算 + 4 MiB 文本/工具 Schema 余量），使 20 MiB / 10 MiB 的粘性双水位预算真正主导图片淘汰。

## 0.51.0 - 2026-11-01

- **[dispatch] 调度模式接入 Dispatch Ledger：模型面只多一行短引导，账本与 Mandate v2 协议由只读工具承载**
  - preset 的两份副本（`presets/dispatch/agent.cordis.yml` 与运行时声明 `src/host/agent-preset.ts`）各加**一行**引导：首次委派前调用一次 `dispatch_ledger {action:"self"}`，并按该次结果**尾部**打印的 Mandate v2 协议行事。协议正文不进 persona——persona 的 18500 字符预算不因它而动；正文按需通过尾部工具结果返回，不进入每步常驻的前缀。
  - `dispatch_ledger` 由宿主在**根**注册面上用 `tools.register` 一次性注册，是全局静态工具而**不是** preset 行。工具声明面因此在插件加载 / 升级时改变一次——这是已接受的一次性成本；除此之外声明面不随账本状态、开关或任务状态变化（不懒注册、不带 `when` 准入），会话运行期间工具表恒定，Kimi Code 的内容前缀缓存不会因为账本而反复重建。工具描述是编译期常量，不随会话变化。
  - 账本的执行期守卫与既有的调度执行守卫一样只走 `ctx.tools.guard()`，守卫本身不改工具声明面；开关复用 `dispatchExecutionGuard`，不新增设置项。
  - 模型侧可以查到账本条目（按会话或整棵委派树过滤），并按协议给派发 / 报告 / 续派的消息加上 Mandate v2 头部；头部里的策略块与提示词修订号必须从 `self` 的返回原样抄，模型不能自拟。
  - 新增 `test/dispatch-model-surface-contract.test.ts`：按行对拍两份 preset 副本的 id / name / disabled / isolate / config，核对 persona 与 plan-mode section 逐字节一致，锁定主控专用工具名单、报告状态词、Mandate 拒绝码、授权描述在 PTC 与 Native 两侧无残留，以及 persona 前缀与协议正文的字符预算。

- **[kimi-code] 消除会话中途的内容前缀漂移**
  - Dispatch persona 移除随模型选择变化的 `{{model}}`；进展更新的语言设置不再改变系统段，auto / zh / en 的变化改为按会话去重的尾部通知，切回 auto 也会撤销旧指令。
  - PTC SDK 缓存守卫在请求头缺席时读取 `agent.model.current()` 的持久选择，再回退到 agent options；语言通知使用消息工厂并通过真实 `adoptSessionEvent` 边界验证。

- **验证**
  - 当前 0.2.1-rc.3 基线：强制 host/client/test/scripts 类型检查、`npm run build`、`npm ci --dry-run` 与 `npm pack --dry-run` 均通过；全量为 **345 files passed / 2 skipped，6020 tests passed / 9 skipped**。
  - 独立 0.1.5-rc.1 clean-room：完整运行仅有已知的 `subagent-model-authorization-ptc.test.ts` 无法加载（该代没有 `@deepseek-ai/dsh-ptc-runtime`）；仅排除此文件后为 **344 files passed / 2 skipped，6015 tests passed / 10 skipped**，exit 0，包含全部新增 Dispatch 与缓存测试。
  - 旧代全量类型检查仍被未改动的既有 `src/host/cline-pass/adapter.ts` 阻断：旧代 `LlmResolvedModelInfo` 不声明 `toolUpdate`。该文件不在本次 diff 中，未为通过验收而扩大修改范围。

## 0.50.0 - 2026-11-01

- **[subagent] 优化子代理卡片的布局、间距与状态呈现**
  - 调整 `SubagentCard` 的结构和样式，使子代理运行状态与结果信息在有限空间内更易读取。

- **[kimi-code] 扩展缓存投影、标题请求隔离与冷启动单飞**
  - 扩大可结构化提取的工具结果投影覆盖，支持复合 JSON 信封、spill 全文恢复和带引用的精确补读，减少大结果反复进入上下文。
  - 标题请求不再发送主会话 cache key，也不写入主会话用量、活动时间、漂移归因或 warmup 状态。
  - 新增按 region/model/system/tools 分组的冷启动单飞：leader 到响应头即释放 follower，2xx 才记 warm；跟随请求有界等待，失败立即放行。

- **[kimi-code] 修复缓存投影与并发恢复边界**
  - 复合信封中的源码、契约和混合证据恢复逐字保留；spill 解析支持图片省略段和未知字节数。
  - 工具结果包含标题提示词时不再误判为标题请求；标题请求也不会清除主会话的图片 offload 归因。
  - 悬挂 leader 超过等待预算后允许重选，旧 leader 的身份守卫避免误删新槽位。

- **[kimi-code] 新增主代理缓存等待策略：工作优先、空闲计时、自然续热、冷恢复兜底**
  - 新增宿主侧 `KimiCacheWaitController`，通过持久会话事件识别主代理回合与子代理目录，仅在主代理 idle 且仍有未完成任务时启动等待；从主代理最后一次成功模型活动计算约 25 分钟缓存窗口，不把工具运行或子代理启动时间误当作续热。
  - 自然阶段报告和完成通知沿用现有宿主消息通道，由正常主代理模型回合完成续热；没有检查点时不催促、不打断子代理，也不要求周期报告。主代理可继续审查结果或推进不重叠的并行模块。
  - 默认不发送主动保活请求。大上下文部署可通过 `DSH_KIMI_CODE_CACHE_WAIT_WARMUP=1` 选择启用每个委托批次最多一次轻量预热；预热消息经 `createUserMessage` 构建，失败不重试，缓存已过期时直接走普通冷恢复。
  - `test/kimi-code-cache-wait.test.ts` 以假时钟覆盖工作/等待转换、活动时间重置、默认冷路径、单次预热、重复目录事件、完成取消、失败降级和 DSH 持久消息边界。

## 0.49.0 - 2026-10-31

- **[kimi-code] 图片预算对齐原生 `kimi-cli`（20 MiB 高水位 / 10 MiB 低水位）并实现会话级粘性淘汰（Closes #79）**
  - **预算提升与双水位迟滞**：`DEFAULT_MAX_REQUEST_IMAGE_BYTES` 从 2 MB 时代的 `1.5 MB` 提升至对齐原生 `kimi-cli`（`REQUEST_MEDIA_BUDGET_BYTES`）的 `20 MiB`（`20,971,520` bytes），触发淘汰时的恢复低水位设为 `10 MiB`（`10,485,760` bytes）；支持 `DSH_KIMI_CODE_MAX_IMAGE_BYTES` 环境变量覆盖（自动以其 50% 作为恢复低水位）。保持 `src/host/common/request-images.ts` 的共享默认常量 `1,500,000` 不变，不影响其他线路。
  - **会话级粘性淘汰（`budgetDropped`）与持久化**：新增图片身份标识 `requestImageKey`（`attachment:<id>` 或 `inline:<sha256>`）与 `offloadRequestImagesWithStickyBudget`。一旦某张旧图因超预算被替换为占位文本，该会话后续请求始终将其替换为占位文本，不再随每张新图进入而反复重算淘汰集合、打断前缀缓存；淘汰集合同步持久化到 `sessionCacheState`（`dsh-chatgpt-subscription-kimi-cache.json`），跨进程重启后依然保持稳定。
  - **前缀漂移归因与设置页展示**：`KimiCodeCacheStatsDto['lastDrift']` 新增 `'image-offload'`（当本轮新淘汰了历史图片且前缀原本为 `'stable'` 时归因为「旧图片超预算淘汰（缓存重建）」）；Kimi 设置页「缓存与 K3 调优」卡片新增「请求图片预算」行展示本轮图片体积、预算上限及低水位/已粘性淘汰张数（中/英/俄三语字典同步补齐）。

- **[subagent] 支持按主模型分别配置子代理模型白名单与运行时鉴权**
  - 设置页「子代理模型授权」卡片支持为不同主模型绑定各自允许派发的子代理模型列表，并在运行时路由守卫中按当前会话主模型精确解析与校验白名单。

## 0.48.4 - 2026-10-31

- **[llm-compat] 修复 `role: 'tool'` 消息的 `toolCallId` 读错位置：整轮请求被判 `11148 tool calls and tool results do not match`**
  - **现象**：某条线路的会话在第 N 轮整轮失败，网关报 `11148` / "tool calls and tool results do not match"，同一条会话重试也无效。工具其实都执行完了，结果也都在历史里。
  - **根因**：`normalizeMessages()` 只从消息顶层 `raw.toolCallId` 与 `source.callId` 取调用 id。harness 把结果 id 放在**消息体里的 `tool-result` 块**上时（`{ role: 'tool', content: [{ type: 'tool-result', toolCallId }], source: { kind: 'tool' } }`），两处都取不到，`callId` 退成空串。
  - **连锁**：① mapper 发出 `tool_call_id: ""`，结果成孤儿；② `fillMissingToolResults()` 用 `tool_call_id` 建"已作答"集合，空串匹配不上任何真实 id，于是判定每个调用都没有结果，为每一个补一条伪造的 `[no result: the tool call did not complete]`；③ 网关看到"声明了 N 个调用、回来的全是空 id 且多出 N 条无主占位"，直接拒绝整单。
  - **两个附加缺陷**（同一次修复）：路由用 `??` 串联，**空串不会被跳过**，一个空的 `raw.toolCallId` 会遮住 `source.callId` 里的真 id；消息体里已经带着 `tool-result` 块时，重包装会再套一层，让网关看到一个"内容是另一个 result"的 result。
  - **修法**（`src/host/common/llm-compat.ts`）：新增 `firstNonEmptyString()` 按"第一个非空串"依次取 `raw.toolCallId` → `raw.callId` → `source.callId` → 消息体内 `tool-result` 块的 `toolCallId`；体内已带 result 块时复用其 `content` 而不是再包一层，`isError` 同时认消息级与块级两处。
  - **影响面**：`normalizeMessages` 是 12 条线路共用的归一化入口（antigravity / command-code / ollama / kimi-code / minimax-code / workbuddy / claude / glm-coding-plan / step-code / cline-pass / qoder / responses-client），不是单条线路的补丁。三种形态取到真 id 后产出的归一化消息**逐字节相同**，老形态行为不变。
  - **验证**：`test/llm-compat.test.ts` 新增 5 例——体内取 id、不重复包裹、空串不遮真 id、块级 `isError` 透传、无体内 block 时回落到消息级 id。**变异验证**：只回退 `src/host/common/llm-compat.ts`、保留新用例，4 例当场变红；恢复后 10 例全绿。`npm run typecheck` 三工程 0 错误；全量 `npx vitest run` **5730 passed / 15 skipped**，失败的 7 条（token-store-linux 3、token-store-macos 2、claude-oauth 1、glm-coding-plan-routes 1）在**未改动的干净工作树上同样失败**（`git stash` 验证），与本次无关。

## 0.48.3 - 2026-10-30

- **[WorkBuddy] 修复调整本地额度护栏时设置页白屏**
  - 护栏输入框此前在延迟执行的状态更新中读取已被 React 清空的 `event.currentTarget`，连续输入会触发空引用并卸载整个设置组件；现改为在事件回调中同步捕获草稿值，保留积分、账号日 token 与模型日 token 均可安全连续输入。
  - 新增“保留积分”连续输入回归测试，已验证旧代码会复现白屏，修复后输入值与设置页均保持正常。

## 0.48.2 - 2026-10-30

- **[fix / guards] 修复两个宿主级缓存守卫吞掉 Cordis 瀑布的 `next()`：每一轮都崩成 `Cannot read properties of undefined (reading 'kind')`**
  - 根因：DSH 的 `agent/pre-step` / `agent/request` / `agent/request-error` 是 Cordis **瀑布**事件（`ctx.waterfall`），监听器签名是 `(payload, next)`，而瀑布的返回值是**最外层监听器的返回值**。`src/host/tool-result-pruner-guard.ts` 与 `src/host/compaction-policy-guard.ts` 的 `handleAgentEvent` 只做副作用扫描（包装修剪器实例 / 观测 provider-model），从不调用也不返回尾部的 `next`——于是瀑布在第一步就被短路：后续监听器（含 `compaction-basic` 在 `agent/request-error` 上的溢出重试）一个都不跑，瀑布返回 `undefined`，`agent-loop`（`packages/core/agent-loop/src/agent.ts:290`）读 `decision.kind` 时抛 `TypeError: Cannot read properties of undefined (reading 'kind')`，**每一轮都崩**。
  - 修复：两个守卫的 `handleAgentEvent` 改成「扫描照旧（失败只吞扫描本身）→ 无条件调用尾部 `next()` → 原样交回它的结果」。`next` 按结构取（最后一个参数且 `typeof === 'function'`）；没有 `next` 的老代 / 替身场景返回 `undefined` 而不抛错。结构探测（`isRecord` / `readContext` / `observeFrom`）本来就以 `typeof value === 'object'` 判定，函数天然被跳过，不会被误当成载荷。
  - 事件面对齐：修剪器守卫此前只订阅 `agent/pre-step` 与 `agent/request-error`，现在与压缩策略守卫一致地订阅 `agent/pre-step` / `agent/request` / `agent/request-error` 三个瀑布事件。
  - 回归：`test/tool-result-pruner.test.ts`（29 例）与 `test/kimi-cache-guards.test.ts`（34 例）新增「瀑布事件的 next() 转交」用例——用 `(payload, next)` 派发，断言监听器调用了 `next()` 并**原样**返回 `{ kind: 'enter', messages: [] }`；覆盖「`agent.ctx` 在场」「`agent.ctx` 缺席」「扫描抛错」三条分支，外加「没有 `next` 参数时返回 `undefined`」。把修复回退后这批用例立刻变红（10 例失败）。
  - 文档：`.dsh/skills/dsh-harness-upgrade/SKILL.md` §3a 新增「Cordis waterfall events: every listener must call and return `next()`」小节，写明这条不变量、四条推导规则与本插件全部瀑布监听器的对照表。
  - 影响面：自 0.48.0 引入宿主级守卫以来，所有装了这四个守卫的会话**每一轮**都受影响。

## 0.48.1 - 2026-10-30

- **[fix / guards] 修复四个宿主级缓存守卫丢失调用方作用域的缺陷：`tools.register` 等方法不再被钉到根上下文**
  - 根因：Cordis 的 `Service` 代理在读属性时会把方法**绑定到读取它的那一层作用域**。守卫此前用 `const original = tools.register` 取到的是一份**已经绑到根作用域**的函数，再 `original.call(tools, …)` 把根作用域硬塞回每一次注册；`ToolsService.register` 于是按 `scopeOf(this.ctx) === undefined` 落进**全局**工具层，于是第二个 preset 注册同名工具时抛 `tool "list_subagent_models" is already registered (for a per-agent variant, register through that agent's agent.ctx instead)`。
  - 修复：四个守卫统一用 `resolveMethodTarget()` 定位方法——方法在**原型**上时取**原型那份未绑定实现**、并把包装写到原型；包装器一律 `original.call(this, …)`，把**调用方自己的 receiver** 传下去，`this.ctx` 因此留在调用方的 child scope。只有单测里的普通假对象（方法是自有属性）才退回实例。涉及 `src/host/plan-mode-cache-guard.ts`（`tools.register`）、`src/host/ptc-sdk-cache-guard.ts`（`tools.definitions`）、`src/host/tool-result-pruner-guard.ts`（`pruneSession`）、`src/host/compaction-policy-guard.ts`（`compactIfNeeded` / `compactPressure` / `compact` / `summarize`）。
  - 去重：原型由同类的所有实例共享，而修剪器与压缩引擎又是**每个 preset realm 一份**，因此「已包装」按（宿主原型 + 方法名）记账，避免第二个实例叠第二层包装；`dispose()` 还原首次包装时捕获的原型描述符。
  - 回归：新增**真实 Cordis** 多作用域用例——用 `@deepseek-ai/cordis` 的 `Context` / `Service` 造一个按作用域分桶的假工具层，把守卫装在根上下文上，再经 `childA.get('tools').register(…)` 与 `childB.get('tools').register(…)` 注册同名工具，断言 `register` 里的 `this.ctx` 是**调用方**那一层作用域（其原型就是那个子上下文）、两次注册互不撞车（`test/plan-mode-fork.test.ts` 新增 3 例、`test/kimi-cache-guards.test.ts` 新增 2 例）。把 receiver 退回旧的 `original.call(tools, …)` 后这些用例立刻复现现场报错。
  - 文档：`.dsh/skills/dsh-harness-upgrade/SKILL.md` §3a 新增「原型 vs. 代理 receiver」小节，写明这条规则与它的两个衍生陷阱（原型跨实例共享、不得写 `Object.prototype`）。

## 0.48.0 - 2026-10-30

- **[dispatch / plan-mode] Fork 计划模式服务（`./plan-mode`）并新增宿主跨预设缓存守卫，进出计划模式零前缀重建，恢复完整四段式规划指引**
  - 新增 `src/entry-plan-mode.ts`（导出 `@eddyskywalker/dsh-chatgpt-subscription/plan-mode`）替代 `dispatch` 预设中的 `@deepseek-ai/dsh-plan-mode`：不注册随状态翻转的动态 `plan:policy` 系统提示词分节；`exit_plan_mode` 无条件常驻注册（不挂 `{ when }`），使 native `tools` 与 PTC `tools:sdk` 在进出计划模式时保持逐字节恒定；部署配置的 `section` 改由 `agent/pre-step` 尾部通知消息（`plan-mode-notice`）单次追加，因此恢复 `0.47.0` 之前完整的 2627 字符四段式指引而不再产生每步重发开销；自动协商 `plan` 投影的 `stateVersion`（兼容 ≤0.2.1-rc.5 的 v3 与 ≥0.2.2-alpha 的 v4）。
  - 新增 `src/host/plan-mode-cache-guard.ts`，在宿主层通过 `system-prompt/assemble`、`agent/pre-step` 与 `tools.register` 将内置 `standard` / `ptc` / `cordis` 预设的计划模式同步压平为零前缀重建。

- **[dispatch / compaction] Fork 工具结果修剪器（`./tool-result-pruner`）并新增宿主跨预设守卫，恢复非 Kimi 线路修剪、整场跳过 `kimi-code`**
  - 新增 `src/entry-tool-result-pruner.ts`（导出 `@eddyskywalker/dsh-chatgpt-subscription/tool-result-pruner`）重新挂载回 `dispatch` 预设的 `compaction` 隔离组（恢复 `isolate.toolResultPruner`）：对 `kimi-code` 会话整场跳过修剪（返回空结果、不触发 `surfaceOp: replace` 历史改写），对 Codex / Claude / OpenDesign 等其他线路照常执行 `8192 / 4096 / 1024` 码点修剪与 `compaction/prune` 影子计价。
  - 新增 `src/host/tool-result-pruner-guard.ts`，在宿主 reflect store 与 `agent.ctx.get('toolResultPruner')` 两处自动包装内置预设的修剪器实例。

- **[kimi-code] 新增 PTC `tools:sdk` 冻结守卫与 `compaction-basic` 专属压缩策略守卫**
  - 新增 `src/host/ptc-sdk-cache-guard.ts`：对 `kimi-code` 会话忽略 `tools.definitions(scope, toolSet)` 的步骤级 `toolSet` 过滤并按未过滤工具集指纹缓存 `tools:sdk` 系统段，消除条件工具显隐导致的 `systemPrompt` 重建，同时保留 `tools.executable` 的步骤准入拦截。
  - 新增 `src/host/compaction-policy-guard.ts`：跨预设改写 `compaction-basic` 引擎配置，为 `kimi-code` 注入专属压缩预算（`retainTokens: 8192`、`thresholdRatio: 0.85`、`headroomTokens: 32768`、`maxTokens: 32768`），将压缩后保留尾巴的重算开销从 ~41k tokens 压至 ~8k tokens，并在引擎 `summarize` 接缝原生替换交接式压缩提示词。

- **[docs / test] 同步更新 `dsh-harness-upgrade` 维护技能并补齐 85 条专属单测**
  - `.dsh/skills/dsh-harness-upgrade/SKILL.md` 新增 §2 seam 行与 §3a 跨代升级核查清单；`preset-sync.ts` 将两个新子路径加入 `OPTIONALLY_ABSENT_PACKAGES`；新增 `test/plan-mode-fork.test.ts`（36 例）、`test/tool-result-pruner.test.ts`（23 例）、`test/kimi-cache-guards.test.ts`（26 例）。

## 0.47.0 - 2026-10-30

- **[agent-preset] dispatch 预设新增计划模式管线：访谈收敛后 `enter_plan_mode`，计划在计划模式内写、经 `exit_plan_mode` 审批**
  - 新增 loader 行 `@eddyskywalker/dsh-chatgpt-subscription/plan-mode-pipeline`（`src/entry-plan-mode-pipeline.ts`），在 `planning` 隔离组内注册 `enter_plan_mode` / `leave_plan_mode`，与 `plan-mode` 共用同一个 `planMode` realm、排在其后。缺 `planMode` 或 `tools` 服务时零注册、不抛错，preset 里别的行照常挂载。开关 `planModePipeline` 默认开；设置页「进展更新」卡片新增同名开关行，缺键读成开（与宿主 `default(true)` 一致）。
  - persona 新增 R9 段与反模式 21/22：只有 L2 且 R-G 访谈收敛后才可调用；进入这一步只完成进入，下一步才只读探索并写出 decision-complete 计划，`exit_plan_mode` 是该轮唯一且最后的调用；`leave_plan_mode` 是放弃计划的出口，不是审批出口。
  - 存活根校验改为三级降级：`agents` 缺失 → 放行；有 `agents` 但 `roots` 不可用 → 只判存活后放行；`roots` 可用且不含该 agent → 抛 `DELEGATED_CALLER`（该错误码唯一的抛出点）。R9 的子代理条款据此改写为分级口径（新代拒绝、老代放行），并写明「不要依赖这道拒绝」——子代理无论如何都要把未决决定带回调度者，不得自行进入计划模式或提交计划。
  - `preset-sync` 把本行模块说明符加入 `OPTIONALLY_ABSENT_PACKAGES`：插件版本缺少该 subpath 导出时只禁用这一行，不再让整份 preset 被判 broken。
  - 计划模式提示词的常驻开销压掉约 88%：`plan-mode` 的 `section` 从 2627 字符压到 309 字符（单行、五条护栏），只读探索与「批准前不实施」两条因为**手动 `/plan` 路径没有工具返回兜底**而必须留在 section 里；决策完备清单、唯一最后调用、打回循环搬进 `enter_plan_mode` 的返回文本（工具结果是末尾追加，不破坏前缀）。两个工具描述从 772/424 压到 352/196。进入计划模式那一次 system 前缀重建仍不可避免；工具表那半在声明 `dynamically_loaded_tools` 的 K3 上本就不重写顶层列表。
  - 测试：新增 `test/plan-mode-pipeline.test.ts`（25 例，假 ctx 覆盖零注册、开关关闭、三级降级、两个工具的返回值与错误码）；`test/agent-preset.test.ts`、`test/preset-sync.test.ts`、`test/progress-updates-client.test.tsx` 同步更新断言。

- **[compaction] 摘要提示词改为面向交接，语言、结构与保真度对齐官方 kimi-code**
  - DSH 的压缩指令是 `compaction-basic` 的私有常量，不是设置项，任何预设都改不了；本插件在 `llm/stream` 瀑布上把它就地替换（`src/host/compaction-prompt.ts`）。只改**最后一条** user 消息，前面每条消息按引用原样传下去——这是 DSH 复用前缀缓存的前提，改任何更早的消息都会让整段缓存失效。
  - 三处对齐官方 `MoonshotAI/kimi-code` 的 `fullCompaction/compaction-instruction.md`：① 要求用对话原本的语言写，不再强制「concise English engineering prose」；② 不强制九个固定小节标题，让形状跟随任务；③ 要求保留**命令返回的值**而不只是命令本身，否则下一轮会重跑一遍，而文件可能已经变了。
  - 保留 DSH 原有的一条规则：遇到已有的 `<compacted-summary>` 块要折叠而不是照抄，否则每次压缩都会复述上一份 checkpoint。
  - 匹配用首句前缀而不是全文，harness 改词时安静回退到它自己的文案；请求对象被冻结时也保持原样并记一条 warning，而不是强行改写。
  - 影响面：所有线路的压缩请求（`purpose: 'compaction'`），不限于 Kimi。新增 12 条测试。

- **[agent-preset] dispatch 预设不再挂载 tool-result pruner，剪裁让位给摘要压缩**
  - 结果剪裁会改写**历史里**的工具结果（`surfaceOp: replace`），而内容前缀缓存从被改写的那条起整段失效。真实 838k token 会话实测：一次剪裁移除约 418k token 上下文，但下一次请求为此付了 414k 全价 input token，当次净省不足 4k。
  - 同一会话内 5 次摘要压缩的实测重建代价只有 20k–28k token——因为摘要把整段历史换成一小段 checkpoint，断点之后要重读的内容只剩几万；剪裁只砍中间几条，前缀却从历史 1% 处就断了。
  - 因此从 `DISPATCH_PRESET`（`src/host/agent-preset.ts`）与随包 `presets/dispatch/agent.cordis.yml` 中移除 `tool-result-pruner` 行，并同步移除 `isolate.toolResultPruner`。`compaction-basic` 对缺失剪裁器完全容错（压力路径 `if (prune !== undefined)`、溢出路径 `?.`），这是 DSH 原生支持的降级路径。
  - 影响面仅限 dispatch 预设；宿主平面与 `liangshen` 预设各自持有自己的剪裁配置，不受影响。`test/agent-preset.test.ts` 的两处断言同步更新。

- **【WorkBuddy】恢复整条订阅线路并移植当前上游的 11128、双协议与风控修复**
  - 从 `2d125f40^` 恢复双区登录、桌面登录态采纳、账号池、目录/配额、签到、护栏、设置 UI、composer、文档与专属测试；保留 `workbuddy-subscription`、旧凭证/设置路径和 Windows DPAPI 兼容，全部共享注册点按末尾追加接线。
  - 默认身份升级为桌面 WorkBuddy 5.9.3 / CLI 2.165.0，旧 `cli` 默认经带版本号的幂等迁移切换；请求带每账号会话/turn id、X-Agent/X-Stainless 与 gzip。国区 Claude 新增 `/v1/messages`，支持 signed thinking、工具流、output_config.effort 和互斥 usage 计数。
  - 11128 采用「窄改写 → 一次 systemAsUser 搬移重试 → 最多 256 项提示记忆」；其它 11128 不误重试。401 按 accountId 重读并只续期/重放一次，成功续期后真正 continue 到重放；修复 Messages 后续 output-only usage 帧重复扣缓存、11140 未 await 落盘及 401 跨账号 token 串用风险。
  - 11140 首个账号持久化停用，30 分钟内第二个不同账号受限时整池暂停 30 分钟；暂停到期仅恢复整池。无静态 API Key、无伪造 X-Device-Token。协议与维护依据记录于 `docs/workbuddy-line-plan.md` 和 `docs/workbuddy-upstream-hardening.md`。
  - **验证**：恢复前基线 typecheck 0、全量 5166 passed / 9 skipped / 0 failed；恢复后强制三工程 typecheck 0、全量 **5587 passed / 9 skipped / 0 failed**（新增 421 条）；`npm run build`、`npm ci --dry-run` 与发布包检查通过（832 个文件，WorkBuddy host/client/shared 声明齐全）。用户选择不重启当前 Host，因此 live probe 未执行，不把离线结果写成上游实测。

- **[progress-updates] 设置页三行副标题补上线路归属：缓存预热与检索结果投影标注「Kimi Code 专用」**
  - 「缓存预热」「检索结果投影」两行补上「Kimi Code 专用」与「非 Kimi 线路开关无影响」：这两个开关的生效范围由 `cache-warmup/install.ts` 的 `CACHE_WARMUP_PROVIDER = 'kimi-code'` 写死，其他线路上开关开着关着都一样。
  - 「进展更新」按事实写「本插件的所有线路都可用」：`progress_update` 工具、提示词分节与催促都挂在插件自己的 loader 行上，不看线路，因此不写 Kimi 专用。
  - 三语（zh/en/ru）界面文案与设置 schema 描述（`src/index.ts`、`src/host/cache-warmup/settings.ts`）同步改写，避免设置页与设置卡说法不一致。

- **[kimi-code] 新增默认开启的检索型结果投影，并将缓存开关统一放入「进展更新」设置页**
  - `cacheWarmupRetrieval` 独立控制 `read` / `web_fetch` / `grep` / `glob`：只有明确导航任务才考虑投影；文件保留完整顶层声明及行号，网页保留完整 title/heading 大纲，编辑、审查、验证与未知意图保持原决策和原文。
  - 兼容 PTC 把 `read` 包在 `run_code` 里的规范 JSON Envelope；只解析连续、唯一、完整的 lines 数组，混合输出和契约仍保持原文。
  - 跳过真实请求后的 reminder-only `user/message`，继续向前识别最近一条真实用户意图；绝对路径仅作可选元数据，函数内局部变量不再挤占大纲预算。
  - 运行时验收：真实文件生成 `strategy=file-outline`（8 个顶层声明、12,472 字符原文及 ref）；审查请求后无新增大纲，读取结果保留原始 JSON。
  - 「进展更新」设置页新增「缓存预热」与「检索结果投影」两行，沿用现有卡片、开关、三语和保存失败状态；配置字段仍留在核心入口，未声明该字段的旧 profile 默认开启新行为，显式 false 仍关闭。
  - 真实 Kimi 四次请求对照：两组续写均读取 512 cached tokens，原始结果新增 1251 fresh tokens，大纲结果新增 317 fresh tokens；仅证明该受控样本，不外推所有任务。

- **[cache-warmup] `npm notice` 文件清单不再把 `stream-error.d.ts` 误计为构建错误**
  - Shell 判定与错误集构造同步忽略 npm 打包元数据；真正的 `npm ERR!` 与编译错误仍完整保留。

## 0.46.1 - 2026-10-29

- **[codex-chatgpt] Codex 请求在 TLS 握手/连接建立前失败时最多重试两次**
  - **重试与上限**：`ResponsesClient` 对握手前失败（TLS 会话建立前断开、连接超时、`ECONNREFUSED`、`ENOTFOUND`/`EAI_AGAIN` 等 DNS 失败）最多重试 2 次，退避 400 ms / 800 ms；`AbortSignal` 触发时立即中止，不再重试。
  - **不重放歧义失败**：`ECONNRESET`、`other side closed` 这类可能发生在请求已抵达 ChatGPT 之后的失败不在本层重放，保持原样报 `NETWORK`，避免重复提交 POST。
  - **失败指引**：重试耗尽后错误信息附带「请求未抵达 ChatGPT」的提示，指向网络、代理/VPN/TUN 与插件代理设置，并继续保留完整 cause 链。
  - **测试**：新增 3 例覆盖握手前失败后恢复、重试次数上限与歧义失败零重放。

## 0.46.0 - 2026-10-29

- **[kimi-code] `cache-warmup` 预热与结果投影全面增强：双轨稳态判据、空闲 TTL 回退、JSON 转义全链路加固与 59 个真实会话重放纠偏**
  - **双轨稳态判据与空闲 TTL 回退**：新增 `isWarmupHitReport` 双轨命中判定——除原有的 `hitRatio >= 0.97` 外，当已缓存前缀 $\ge 1024$ tokens、相比紧邻上一轮无漂移报告一字未缩水（`cached >= prev.cached`）且单轮新增未命中 `inputTokens <= 256`（对齐 Kimi 256-token 缓存块）时同样计入连续命中，解决短会话因分母小无法退出预热期的问题；同时新增 `cacheTtlMs = 25 * 60 * 1000`，空闲超过 25 分钟时自动将预算退回 `1200` 字符。
  - **拦截工具扩展与细粒度投影**：`CACHE_WARMUP_SOURCE_TOOLS` 扩展覆盖 `run_code`、`win_bash`、`bash`、`pwsh`、`job_output`；支持 PTC `run_code` JSON Envelope 白名单日志字段（`stdout`/`stderr`/`output`/`logs`/`log`）局部替换为 preview 并保留外层 JSON 结构；`buildShellSections` 支持连带提取 TypeScript `error TSxxxx` 紧随其后的最多 6 行缩进类型差异详情。
  - **JSON 转义全链路与单行 JSON 分页**：使用 `JSON.stringify(line).length` 精确计量 JSON Envelope 内嵌行的转义膨胀宽度并在落盘前校验总长度；解码后自动剥离终端 ANSI 颜色控制符与 `\r`；支持顶层 JSON 字符串与双重 JSON 序列化解包；`store.ts` 对无真实换行的单行 minified JSON 按奇偶反斜杠回溯识别逻辑转义换行 `\n`，使 `limit: 64` 行上限生效且多页拼接后与原文逐字节相等。
  - **真实会话重放防误伤加固**：经 59 个真实会话（2,903 条工具结果）全量重放检验，新增带行号源码切片（`1: `、`1\t`、`1| `、`50-  `）与 `git diff` 补丁保护、内嵌 JSON/混合证据识别、Tab/竖线分隔 `grep` 识别、TSV 表头符号校验、JSONL 最小 5 行同构键校验，以及单纯文件路径行（如 `stream-error.ts`）与测试通过行（`PASS` / `✓` / `✔`）过滤，实现源码、契约与混合证据 **0 误压**。
  - **预热状态持久化与设置页展示**：`SessionCacheStateStore.noteWarmupStreak` 原地持久化 `warmupConsecutiveHits`，重启且未满 25 分钟时通过 `durableHint` 自动恢复稳态；Kimi 设置页「缓存与 K3 调优」卡片新增「结果预览预算」行（中/英/俄三语对齐）。

- **[opendesign / cline-pass] 流式解析与错误分类加固**
  - 加固 OpenDesign 与 Cline Pass 线路的流式 SSE 帧解析、空闲/中断边界处理及测试覆盖（`5031549`）。

## 0.45.0 - 2026-10-28

- **[kimi-code] 新增 `cache-warmup` 子包：稳定前缀下快速预热、保守结果投影与原文引用**
  - **实现**：新增 `src/host/cache-warmup/`，提供内容寻址原文存储、UTF-8/结构化分页、完整失败集与日志投影、预热预算、真实 Kimi 用量观测、`cache_warmup_result` 精确补读、设置开关及脱敏结构化日志；`cacheWarmup` 默认开启且只影响新结果。
  - **保护**：不改 promptCacheKey、replay、动态工具 in-history 或漂移保护；旧历史永不回写，原始 `value` 保留，`stable`/`first-request` 不再被误判为漂移，真实 drift 仍立即收回预算。
  - **准确性**：源码、契约、完整或被截断的 JSON、混合证据与未知大文本保持原样；只有可完整提取的日志/结构化结果生成 preview，完整失败集装不下时回退原文。
  - **验证**：六份相关测试 104 passed / 1 skipped；全量 Vitest 309 files / 5093 tests passed（9 skipped）；typecheck、build、pack dry-run、npm ci dry-run 全过。真实 110 条工具结果重放仅 1 条测试日志被投影。
  - **真实 Kimi**：k3.1-pro 第二次请求命中率 97.66%（达到 97% 目标，但仅一次达标，未满足连续两次），第三次 95.52%，控制器保持保守预算；三次额度内未证明进入稳态，详见 `docs/cache-warmup.md`。

- **[codex-chatgpt] 随包兜底目录补齐 GPT 6.1 Terra (#76)**
  - 新增 `gpt-6.1-terra` / `6.1 Terra` 并默认可见，沿用 GPT-6 的上下文、输出预留、图像输入和推理能力；实时 `/backend-api/codex/models` 发现链路保持不变。
  - 补齐适配器目录、GPT-6 能力与设置页渲染回归覆盖；PR #77。

## 0.44.0 - 2026-10-27

- **[packaging] 「进展更新」拆成独立组件：同包第二行，可在插件管理页单独关闭**
  - **机制**：`cordis.patch.yml` 现在插两行 loader 条目；新增 `src/entry-progress-updates.ts` 作为第二个宿主入口（自带 `Config`、`inject` 与 `apply`），`package.json` 增加 `exports["./progress-updates"]` 与子路径行的 `locale/*.json` / `icon`，构建多入口产出 `lib/progress-updates.js`。管理页的「包含的组件」因此从 1 变成 2。
  - **设置字段留在核心行**：三个 `volatile` 字段仍声明在 `src/index.ts` 的 `Config`，由核心在 `apply` 时通过 `attachProgressSettings()` 把读取器交给新行（两行的挂载顺序两种都兜住）。不能搬走的原因很实在：profile 的 patch 层按 id 定位**替换整行 config**，而用户 profile 早就在核心行写了 `progressUpdates: true`——字段搬去新行，那条 patch 会把新行配置整体抹掉、schema 默认值填回 false，于是「设置显示打开、实际是关的」。
  - **前端自隐**：同包多行只拆宿主——浏览器半边仍按包加载。客户端挂载时探一次 `GET api/dsh-progress-updates/updates`：**只有路由自己回的 JSON 404／405** 才说明那一行没装（网关兜底的纯文本 `not found` 也是 404，第一版据此把装着它的实例的 UI 也撤了），网络错误按「装着」处理。
  - **回归**：`progress-updates-live-ref-and-route` 改为读新入口的 `Config`；新增 3 例（宿主不在时撤注册、宿主在时不动、探测失败按装着）；`minimax-media-tool-registration` 改为断言 `progress_update` 不再属于核心行。
  - **验证**：`npm run typecheck` 0 错误；全量 Vitest **4906 passed / 10 skipped**（唯一失败仍是 GLM adopt 那个环境用例）；`npm run build` 产出 `lib/index.js` + `lib/progress-updates.js`；`npm pack --dry-run` 含 `lib/progress-updates.js`、`locale/progress-updates/{zh,en}.json`、`progress-updates.svg`；直接 import 构建产物确认 `name / apply / Config` 三项齐全、默认值解析为 `true / 8 / auto`。
  - **未验证**：插件管理页上真的出现两个开关需要重启 DSH（bundle patch 在启动时应用），本轮没有重启你的实例。

- **[proxy] 代理连接池被销毁不再让回答卡死：死连接自动换新，卸载时优雅关闭**
  - **现象**：长思考进行到一半，界面出现「已重试模型请求（1/3）」与 `terminated: The client is destroyed`，随后「已停止」。与 0.43.0 修的 180 秒超时是两个不同的故障。
  - **为什么**：`terminated` 是 undici 的包装错误，`The client is destroyed` 是它的 `ClientDestroyedError`——请求还在流式读取时，脚下的连接池已经不存在了。这条线还有两处会把「一次事故」放大成「持续故障」：`ProxyManager.dispose()` 用 `destroy()` 立刻拆连接（任何插件卸载都会掐断在途回答），以及被销毁的 agent 仍留在按 URL 缓存的表里，之后每个请求都复用它并在瞬间失败。
  - **改法**：卸载改为 `close()`——等在建请求跑完再释放 socket；代理请求遇到 destroyed-client 家族的错误时，把该 URL 的缓存 agent 摘掉、换一个新连接**重试一次**；错误判定只认这一族，普通的连接失败仍然不重放（那是另一种决定）。
  - **测试**：`test/proxy-manager.test.ts` 新增两例——销毁后换新连接并成功（断言第二次的 dispatcher 不是第一次那个）、普通传输失败只跑一次。

## 0.43.1 - 2026-10-27

- **[qoder] 上游排队不再被说成「API 密钥无效」；额度用尽与排队分成两条路**
  - **现象**：Qoder 线路发消息立刻失败，界面只显示「本轮运行失败 · API 密钥无效 · AUTH」，于是去重建 PAT、重新登录、换区域——而凭据一直是好的（同一把 token 调 `GET /api/v1/userinfo` 返回 200）。另一条路同样的话：额度真的用尽时（上游 code 112 + pricingUrl）显示的也是「API 密钥无效」，两条完全不同的失败在用户眼里是同一句。
  - **为什么**：上游把「排队中」装在 **HTTP 200 的 SSE 错误信封**里（`statusCodeValue: 403`，body 带 `code 10605` / `subCode: RESOURCE_LIMIT` / `queueCount 3239` / `retryAfterSeconds 30` / `serviceAvailable false`）。插件在 mapper 里解出 `statusCodeValue` 后交给 `classifyQoderFailure`，而它把任何 403 一刀切成 AUTH；DSH 收到 AUTH 就显示通用文案「API 密钥无效」（`message.failure.auth`）。插件也不认识 `RESOURCE_LIMIT` / `10605` / `isQueued` / `retryAfterSeconds` 这几个字段，信息在整条链路上被丢弃。额度快照同样只映射三只桶，`isQuotaExceeded` 与 `upgradeUrl` 一次都没出现过——于是三只桶全是 0 时卡片显示「还有额度」，而上游其实已经把请求拒了。
  - **改法**：(1) 分类器改为**按上游事实**判定：新增一份逐层扫描的事实集合（信封外层 + body + body 里的 `error` 对象），排队/资源不足（`RESOURCE_LIMIT`、`10605`，或 403 配容量信号）归 `SERVER`（上游容量，换账号与重新登录都救不了，只有退避重试有意义——与 kimi-code 的「引擎过载」同一判断），额度用尽（code `112`，或 403 配 `isQuotaExceeded` / `pricingUrl`）归 `QUOTA`（DSH 显示「当前请求的额度已用尽」），401 与 code `105` 仍是 `AUTH`，认不出原因的 403 仍保守归 AUTH；上游给了 `retryAfterSeconds` 就照它说（`providerRetryAfterMs`）。(2) 信封路径把**信封层与 body 一起**送进分类器——上游把事实放在哪一层并不确定，只读 body 会把「排队」读成「凭据被拒」。(3) 额度快照补上 `quotaExceeded` / `upgradeUrl`，设置页额度卡在上游说用尽时先说这件事并给出升级页（zh/en/ru 三语）。
  - **测试**：`test/qoder-mapper.test.ts` 新增 4 例（排队归 SERVER 且带 `providerRetryAfterMs`、额度用尽归 QUOTA、认不出的 403 仍是 AUTH、429 的含义不被弱信号改写）与 4 例信封路径；`test/qoder-adapter.test.ts` 新增 1 例端到端（HTTP 200 + 错误信封 → `SERVER` 而非 `AUTH`，且账号没有被判成「要重新登录」）；新增 `test/qoder-quota.test.ts`（4 例）钉住两个新字段的归一化；`test/qoder-ui.test.tsx` 新增 2 例（说用尽时额度区给出升级页，没说时不出现）。

## 0.43.0 - 2026-10-27

- **[opendesign] MiMo V2.6 与 Qwen3.7 Max 拿回思考深度选择**
  - **现象**：OpenDesign 线路里 MiMo V2.6 Flash / Pro 的模型下拉没有任何思考档位；按同一原则把 37 行逐条比对后，`qwen3.7-max` 也一样缺。
  - **为什么**：这三行的能力表里写着 `reasoning: false`，依据是 command-code 注册表把同族模型的档位标注为空。但「空档位」只说明没有来源声明档位，不等于模型不思考——仓库自己的规则（`docs/opendesign-line-plan.md` §3 决策 8）就是「无档位声明的模型沿用默认三档」；而同族的 cline-pass 行（`mimo-v2.5`、`mimo-v2.5-pro`、`qwen3.7-max`）明确写作 `reasoning: true`，§2 规定两表冲突时 cline-pass 的 DSH 拼写胜出。
  - **改法**：三行去掉 `reasoning` 字段，落到 `DEFAULT_EFFORTS` 的 `low / medium / high`；其余 34 行一字未动。
  - **测试**：`test/opendesign-catalog.test.ts` 与 `test/opendesign-adapter.test.ts` 钉住三行的 `reasoning === true` 与三档档位。

- **[opendesign] 套餐不提供的模型不再出现在模型选择器里；设置卡里可见、可强制显示**
  - **现象**：套餐里根本没有的模型照样出现在选择器中，选中后只会换来一次拒绝。
  - **为什么**：网关 `GET /v1/models` 返回的其实就是「这个 Key 的套餐真正提供的 id」，但同步只把它合并进 `catalogModels`，**没有把成员关系记住**，于是投影时无从判断。
  - **改法**：设置文档新增三态的 `servedModelIds`（`null` = 从未测量，不隐藏任何模型；数组 = 最后一次成功扫描的**并集**），同步改为遍历**所有可用账号**（每次最多 8 个）取并集，任一账号失败只损失它自己那一半，全部失败则保留旧值而不是清空；适配器与状态投影共用 `line.ts` 的唯一一份可见性规则（此前 hub 卡片自己另算一份，会把套餐外模型算进「可用」）。设置卡照常列出这些模型、hint 后缀「套餐不支持」，勾选即写入 `forceVisibleModels`（强制显示），取消勾选随选择集合一起裁剪。
  - **三语**：`unservedBadge` / `unservedHint` 补进 zh、en、ru 三份字典。
  - **测试**：新增 `test/opendesign-line.test.ts`（整条线挂载，hub 计数等于选择器条目数），并在 catalog / adapter / routes / model-settings / section 五个套件里补并集、拒绝一侧、从未测量、强制显示、`none` 清空与 `invert` 保留、老文档兼容等用例。

- **[opendesign] 设置文档的写入串行化，并发不再互相抹字段**
  - **为什么**：每个 mutator 都从「读到的那份整文档」派生出整份新文档，两个并发写必然有一个人把对方刚写的字段抹掉；而目录同步是 fire-and-forget（加 Key、登录完成时都会触发），它真的能落在一次勾选的「读 → 写」之间。
  - **改法**：`OpenDesignModelSettingsStore` 用一条 Promise 队列把 `write` / `update` / `storeCatalog` / `selectModels` / `setContextWindowOverride` 的整个读→算→写串起来，公开 `write()` 拆出 `writeUnlocked()` 供内部调用以免自锁；失败只 reject 自己的调用方、队列尾被压平，一次失败不会毒化后续写入；`read()` 仍在队列之外（热路径，且排队期间早先的写都已落盘）。
  - **证据**：红-绿——去掉队列后，`storeCatalog` 与 `selectModels` 并发**确定性**丢字段（两次红丢的还是不同字段，正是「后写者整份覆盖」的样子），顺序性用例同时失败；加锁后连跑三次皆绿。

- **[opendesign] 长思考不再在 180 秒处被掐断**
  - **现象**：一段较长的思考之后请求被中止，界面显示「已重试模型请求（2/3）」与 `The operation was aborted due to timeout`，最终「已停止」。
  - **为什么**：`withAttemptTimeout` 把 `AbortSignal.timeout(180_000)` 挂到 fetch 的 signal 上**从不解除**。`AbortSignal.timeout` 是绝对计时，会跟着响应体（也就是整条思考流）走，于是它实际变成了「整条回答必须在 180 秒内结束」。本机会话记录里两次尝试分别流式了 155 秒与 173 秒，都精确地在请求发出后 180 秒整被掐断，随后重试两次同样死掉。
  - **改法**：截止改为真正的**响应头截止**——用 `AbortController` + `setTimeout` 实现并在拿到响应头（成功或失败）时立即 `clear()`，之后流量的存活交给活动可重置的空闲看门狗（300 秒**静默**，每个 chunk 重置）；新增 `headerTimeoutMs` 选项，使测试能用毫秒级预算验证这一区别。
  - **同类排查**：全仓 85 处 `AbortSignal.timeout` / 自建 `withTimeout` / `setTimeout` / `Promise.race` 逐条核对后，只有 opendesign 这一条线路把绝对计时器挂在流式请求上（cline-pass 本来就在拿到响应头后 `clear()`，其余 10 条线路的流式路径没有绝对上限）；四个从未被使用的 `CHAT_TIMEOUT_MS = 300_000` 常量补上注释，写明不得用于流式请求。
  - **测试**：`test/opendesign-adapter.test.ts` 新增两条——截止之后才开始的流仍能跑完、响应头始终不来仍会放弃（已用红-绿证明）。

- **[kimi-code] 额度徽标不再偶尔显示一长串小数**
  - **现象**：编写器旁的「额度 xx%」有时是 `91.96000000000001%` 这种数字，而且只在**部分**读数上出现。
  - **为什么**：徽标显示的是「剩余」，算法是 `100 - usedPercent`。`100 - 8.04` 在二进制浮点里等于 `91.96000000000001`，而代码直接把这个差值插进字符串——两位小数的 used 里约 **三分之一** 会落在这种不友好的邻居上，所以看起来「有时候」；这不是显示精度没设够，四舍五入 used 也没用，必须在**算完之后**格式化。
  - **改法**：`common/format.ts` 新增 `formatPercent()`（最多两位、去尾零、非有限数给 `0`），Kimi 徽标的数字与 tooltip 用同一份文本，等级仍按原始剩余量判定；Kimi 账号卡片里原有的 `percentText` 也改为复用它，两条渲染路径从此只有一个舍入规则。Command Code 徽标是同一写法，一并修掉；Antigravity / Claude / Cline Pass / GLM / MiniMax / Step 的徽标本来就先 `Math.round` 到整数，不受影响。
  - **测试**：新增 `test/format-percent.test.ts`（含 `100 - 8.04`、负数、`NaN`、按位数截断）与 `test/kimi-code-composer-quota.test.ts`（`8.04 → 91.96%`、tooltip 同文本、等级仍按原始值、钱包回退、无数据破折号）。

- **[kimi-code] 设置页去掉底部的「用量与额度」整段：套餐、窗口与读取时间已经全部并进账号卡片**
  - **为什么删**：那一块剩下的全是重复信息——套餐名是卡片的字标、额度窗口是卡片里那一条进度条、读取时间在卡片页脚；而它唯一还在解释的那句话（「这些事实只描述当前账号」）说明的是「页面级 vs 账号级」这个已经不存在分家。
  - **保留两样没有别处可放的东西**，贴在账号列表下方：读失败的原因（`quotaError`）与「刷新用量」按钮。否则一次失败的用量读取在界面上就彻底没有出口——卡片只会安静地显示「尚无配额数据」。
  - **代价**：加油包余额（`extraUsage`）随这一段一起消失，卡片里没有它的位置。有余额的账号若需要，应当把它挪进账号卡片而不是恢复整段。
  - **测试**：`test/kimi-code-quota-ui.test.tsx` 改为断言页面上不存在该分段（标题、说明、余额文案都不再出现）、每一条进度条都在账号卡片内、重试按钮与失败原因都归属账号分组。

- **[kimi-code] 账号卡片终于能显示名字：登录时读 `/me` 取名，读用量时把昵称回写到号池**
  - **现象**：卡片标题一直是「账号 2」这类占位。标题取的是号池行上的别名，而别名只在登录时按令牌铸造；**手机号登录的账号令牌里既没有邮箱也没有昵称**，于是 `defaultAlias` 只能回落到 `账号 N`，之后没有任何路径会再改它。
  - **为什么以前修不掉**：昵称其实一直在读——`/me` 在每次读用量时都被调用——但它只被用来取档位名，取到的 `nickname` 只留在本次快照里；而 `fetchAccountQuota` 的「池化路径不写回」是**有意**的（号池的文件归号池写），结果是谁都没把昵称交给那张卡片。
  - **改法**：(1) 登录在落库前读一次 `/me`，把昵称/邮箱/档位并进新凭据再存盘、再入池，新账号建行即有名字；(2) `fetchAccountQuota` 新增 `onAccount` 钩子，路由据此交给 `KimiCodeAccountPool.learnAccount()`，由号池在自己那把锁里写行；(3) 别名只在**仍是占位**（`账号 N` / `主账号`）时改成昵称，用户自己起的名字不动；(4) 重新登录不再把学到的名字冲掉（此前 `addAccount` 会用新令牌重铸别名）。
  - **形状兼容**：`/me` 在不同网关下平铺或套 `data` / `data.userInfo` / `user` 都出现过，名字与邮箱现在逐层找，`parseUserInfo` 与 `accountFromCredentials` 不再各判一套。
  - **不用重新登录**：已有账号打开设置页（或点「刷新用量」）就会走一次读用量，昵称随即回写。
  - **测试**：新增 9 例——嵌套/平铺两种 profile 取词、`credentialsWithProfile` 不动令牌、`onAccount` 在池化路径被调用且失败不影响额度、`learnAccount` 的占位改名/手写别名保留/重登保留，以及两条端到端（登录取名入池、status 刷新改名）。

- **[kimi-code] 用量提示条对齐到它描述的那条进度条**
  - **现象**：悬停提示固定右对齐，箭头又缩在离右边 34px 的位置——在 41% 满的条子上，气泡挂在最右端、箭头指着 92% 的空槽，说不上对着任何东西。
  - **改法**：气泡改成压住「已用段末端」（`--kq-tip-x` 由百分比给出），靠近两端时按气泡宽度收回来、不越出卡片；箭头改用独立的 `--kq-tip-arrow` 偏移，哪怕气泡被推回来也仍指在已用段的末端。布局尚未发生时（首帧、jsdom）两者都退回 50% 居中。
  - **测试**：`test/kimi-code-quota-ui.test.tsx` 新增 2 例——`--kq-tip-x` 必须等于已用比例、样式规则必须从左锚点定位且箭头不写死 `right:34px`。

## 0.42.0 - 2026-10-27

- **[kimi-code] K3.1 Pro 与 Highspeed 的额度倍率由「未公布」改为记录 2x / 4x**
  - **背景**：官方模型表里 K3.1 Pro 这一行没有任何消耗倍数表述（「速度」列只写「常规速度」），K3.1 Pro Highspeed 写的是「消耗约为普速版两倍」「高速版（约 2–3 倍速，2 倍消耗）」。官方所有倍数都是兄弟型号之间的比例，从未写过「普速版等于 K3」；第三方受控实测给出的反而是「K3.1 Pro 比 K3 输入多约 50%、输出多约 82%，Highspeed 正好是 Pro 的 2 倍」。
  - **改法**：按维护者判定，普速版与 K3 同耗（官方原文「k3（1M）消耗约为 k3-256k 两倍」，故 K3 为 2），`k3.1-pro` 记 **2**；高速版按官方「2 倍消耗」相对普速版折算，`k3.1-pro-highspeed` 记 **4**。字段语义仍是「相对最便宜模型」，DTO/契约未改，卡片那一列因此可以横向比较。
  - **留痕**：两个条目的注释写明数字来自判定而非官方转录，并标注第三方实测的冲突区间，防止后来者把它当成官方数字引用。
  - **回归**：`kimi-code-k31`、`kimi-code-plan`、`kimi-code-k31-card-ui` 三处原先钉住 `null` 与「未公布」的断言改为 2x / 4x；卡片用例改读 `.dsha-cap-cost`，并断言两行分别渲染 `额度倍率 2x` / `4x`。
  - **验证**：`npm run typecheck` exit 0；针对性 `kimi-code-k31` / `kimi-code-plan` / `kimi-code-k31-card-ui` / `kimi-code-capability-ui` 共 **56/56**；全量 Vitest **298 文件通过 / 2 跳过，4903 测试通过 / 8 跳过 / 0 失败**；`npm run build` exit 0，`git diff --check` 无输出。

- **[kimi-code] 压缩模型设置收窄为本线路专属，卡片从插件管理页搬进 Kimi Code 设置页**
  - **作用域收窄**：`llm/stream` 上的压缩重路由监听器新增必填的 `scopeProvider`（`CompactionRouteDeps`）。只有 `options.provider` 等于该值的会话才会被重路由，判断排在 `purpose` / `rerouted` / `target === null` 之后、读取模型目录之前——其他线路的会话一律原样放行，不读目录、不发试探请求、不动 `status()`。插件入口传入 `KIMI_CODE_PROVIDER_ID`，模块内不硬编码 provider 字符串。
  - **候选不变**：下拉仍然列出全部线路的模型（kimi 会话的摘要允许交给别家写），`compactionCandidates` 与 `shared/compaction-route.ts` 的能力判定未改动。
  - **入口搬家**：删除 `src/client/CompactionRouteBundleConfig.tsx` 与它在 `src/client/index.tsx` 的 `plugins.bundle.config`（`COMPACTION_ROUTE_PACKAGE`）注册，插件管理页不再留任何入口；`CompactionRouteCard` 原样复用，作为独立一节插在 Kimi Code 页「缓存与 K3 调优」之后、「模型」之前，排版沿用卡片自带的 `dsha-group` / `dsha-pref-row` / `dsha-select` / `dsha-actions`。
  - **三语同步**：`kimi-code/locales.ts`（zh + en）与 `locales-ru/kimi-code.ts` 各新增 13 个 `compactionRoute*` 键，提示语改为「仅对本线路的会话生效」；插件级 `locales.ts`（zh + en）与 `locales-ru/hub.ts` 删除同名的 13 个键（俄语词典按 `LocaleKey` 实现，残留即编译报错）。
  - **回归**：`test/compaction-route.test.ts` 的 `install` 助手补上 `scopeProvider`，新增负向用例「目标已配置但会话在别的线路 → 不重路由、`status()` 仍为 null」；`test/compaction-route-card.test.tsx` 的标签改从 kimi 词典取；`test/kimi-code-k31-card-ui.test.tsx` 新增断言：kimi 页渲染该节的标题、提示、已保存的 `provider / model` 与「设置」按钮。
  - **验证**：`npm run typecheck` exit 0；针对性 `compaction-route` / `compaction-route-card` / `kimi-code-k31-card-ui` / `client-registration` 共 **48/48**；全量 Vitest **298 文件通过 / 2 跳过，4903 测试通过 / 8 跳过 / 0 失败**；`npm run build` exit 0，`git diff --check` 无输出。压缩模型在发布版 Harness 上的端到端行为（真实 kimi 会话触发一次跨线路摘要、再触发一次非 kimi 会话确认不被重路由）未在本轮执行，以单测覆盖替代。

- **[kimi-code] 缓存卡片只画写侧总量，5m / 1h 分档与两段常驻说明删除**
  - **改法**：设置页「缓存与 K3 调优」里写侧那一行原来拼成「总量 · 5 分钟档 n · 1 小时档 n」，下面还跟两段说明（写侧为什么独立计费、以及系统提示与工具列表变化会作废前缀）。这两段讲的是响应头怎么上报、缓存为什么会失效，而不是这张卡片要比较的东西，因此整段删除，写侧只留总写入数。
  - **三语同步**：`kimi-code/locales.ts`（zh + en）与 `locales-ru/kimi-code.ts` 删除 `cacheWrite5m` / `cacheWrite1h` / `cacheWriteHint` / `cacheHint` 四个键。`KimiCodeLocaleKey` 由 zh 推导、俄语词典按同一 key 集合实现，缺键会在编译期报错。
  - **保留的部分**：宿主仍照常解析 `Msh-Usage-Cache-Write-Tokens-5m` / `-1h` 响应头，`cacheWrite5mTokens` / `cacheWrite1hTokens` 留在 DTO 里，只是前端不再展示——这是已经验证过的采信路径，删字段等于顺带废掉一条有用的上报数据。
  - **回归**：`test/kimi-code-k31-card-ui.test.tsx` 原先断言整行拼串，改为断言单一总量，并断言缓存卡片内不再有说明段落（`p.dsha-muted` 计数为 0）。
  - **验证**：`npm run typecheck` exit 0；针对性 `kimi-code-k31-card-ui` / `kimi-code-k31` / `kimi-code-cache-write` 共 **34/34**；全量 Vitest **299 文件通过 / 2 跳过，4904 测试通过 / 8 跳过 / 0 失败**，`git diff --check` 通过。

## 0.41.1 - 2026-10-26

- **[opendesign] DeepSeek 系列模型默认推理强度设为 `high`**
  - `deepseek-v4.1-flash`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`、`deepseek-v4-pro` 现在通过适配器向宿主声明默认 `high` 推理强度；其它模型不显式覆盖宿主默认值。
  - 实时目录的档位列表不再包含 `high` 时，会丢弃随包默认值，而不是把已经失效的默认档位继续传给宿主。适配器与目录测试覆盖四款模型及这一降级路径。

- **[dispatch] 新旧子代理模型选择开关双写，恢复发布版 rc.3 的授权模型派发**
  - **现象**：发布版 Harness rc.3 搭配插件 0.41.0 时，调度模式能看到授权模型，却不能按 `provider` + `model` 派出子代理；包含后续子代理改动的本地同号 HEAD 正常。
  - **根因**：npm 发布包 `@deepseek-ai/dsh-tool-subagent@0.2.1-rc.3` 仍只读取 `modelSelectionSettings`，并由它控制路由参数、模型发现和 Session 策略记录；`modelSelection` / `modelDiscovery` 是本地 HEAD 的后续契约，相关提交 `8fa8e9167db`、`1448360b669` 均不在发布标签中。插件 0.41.0 只写两个新键，发布版因此把旧开关留在默认 `false`。
  - **改法**：运行时 dispatch 声明与 bundled YAML 同时写入 `modelSelectionSettings: true`、`modelSelection: true`、`modelDiscovery: true`，不增加版本分支。发布版读取旧键，后续 Harness 读取新键；守卫和供应商代码不变。
  - **回归**：`test/agent-preset.test.ts` 现在要求运行时配置和 bundled YAML 都携带三个键，防止再次把未发布 HEAD 的契约当成发布版 rc.3 的契约。
  - **验证**：dispatch/authorization 针对性测试 **71/71**；三工程强制 TypeScript 检查、`npm run build`、全量 Vitest、`npm ci --dry-run`、`npm pack --dry-run` 均以 exit 0 完成，`git diff --check` 通过。发布版 rc.3 上“显式选择授权模型并检查子代理实际路由”的端到端验收未在本轮执行，不能用此前的会话创建 smoke 代替。

- **[subagent-audit] 路由审计改读真实 Session 的 `snapshotEvents()`，不再把授权和违规记录读空**
  - **现象与边界**：只读路由审计在真实 Session 上可能返回空授权、空违规；它不参与子代理创建，不影响 dispatch 派发或授权守卫。
  - **根因**：审计直接读取 `session.events`，但发布版 rc.3 的 Session 原型没有这个公开字段，只提供 `snapshotEvents()`；既有测试全部使用 `{ events }` 替身，因此覆盖了错误的数据形状。
  - **改法与回归**：新增统一 `eventsOf()`，轻量替身继续使用 `events`，真实 Session 回退到 `snapshotEvents()`，授权、catalog 和 descriptor 三处读取共用。新增 snapshot-only 回归先在旧实现上以 `undefined` 失败，修复后 **10/10** 通过；发布包原型探针确认 `events` 缺席而 `snapshotEvents` 存在。守卫本身另以真实发布版 ToolRuntime/SystemPrompt 跑通 **45/45**（含 PTC），没有发现第二处派发阻断。
  - **合并验证**：上述 dispatch 与 audit 修复合并后，三工程强制 TypeScript 检查、`npm run build`、全量 Vitest、`npm ci --dry-run`、`npm pack --dry-run` 均通过。全量结果为 **299 文件通过 / 2 跳过，4904 测试通过 / 8 跳过 / 0 失败**；`git diff --check` 通过。

## 0.41.0 - 2026-10-26


- **[kimi-code] 前缀缓存不再因为工具集变化整段重建：改走消息级工具声明，加/撤工具只动历史尾部**
  - **现象**：会话里一旦有插件中途增删工具（例如看板的 `expose`），下一次请求的前缀就整体失效。真实会话上抓到过一次：闲置 36 分钟后续跑，`prompt=622,735 / cached=1,280`，整段 62 万 token 重算；而它的下一条立刻又把 62 万读回来，说明问题不在拼前缀的方式，在"工具表变了就重写"。
  - **为什么能修**：这条线路的缓存按内容前缀匹配，而请求前缀的顺序是 system → tools → messages。把新工具放进顶层 `tools` 等于改前缀；把它作为 `messages[].tools` 追加到历史尾部则只增长尾巴。官方 kosong 把这个能力叫 `dynamically_loaded_tools`，本仓库的 `supportsDynamicTools` 就是它。
  - **改法**：`resolveModel` 对声明该能力的模型输出 `toolUpdate: 'in-history'`（三重门控：能力位、OpenAI 兼容面、`DSH_KIMI_CODE_TOOL_UPDATE` 未关闭）；mapper 把 harness 的 `tool-addition` / `tool-removal` 开发消息按原历史位置投影成消息级声明与撤销说明；延迟定义的条目不再进入顶层 `tools`。选 `in-history` 而非 `addition-only`，是因为只有前者能表达"撤销"而不缩短声明表——后者下撤掉一个工具会让顶层数组变短，前缀照样作废。
  - **实测**（`scripts/probe-kimi-tool-declaration.probe.ts`，真实端点五组）：冷启动 0；追加两轮 1280；追加工具声明 1536；追加撤销说明 1536；对照组改写顶层 tools 0。另一组证明模型会调用只存在于消息里的工具：顶层只放了一个诱饵，模型调起的却是 `probe_echo`。
  - **代价**：撤销是软撤销——声明仍留在顶层（这是前缀不崩的前提），模型靠那条说明知道工具已不可用；若它无视说明，宿主会拒绝调用，错误可恢复。

- **[kimi-code] 缓存状态落盘：过期提示与失效归因能跨重启活下来**
  - **现象**：设置卡片上那句"这次续跑会重算多少"从来不出现。三个输入全在进程内存里，而且未指定会话时 `sessionLastActiveAt(undefined)` 直接返回 `undefined`——卡片恰恰是这么问的。重启之后连命中率与失效原因也一起消失。
  - **改法**：新增 `session-cache-state.ts`，把每个会话的最后活跃时间、最近一次请求的提示词规模、滚动读写量与上次失效原因写到 `~/.dsh/storages/dsh-chatgpt-subscription-kimi-cache.json`（临时文件 + rename 原子写，保留最近 64 个会话，解析失败按空文档处理）。适配器每轮收尾写一条；路由改为内存优先、落盘兜底，未指定会话时按最近活跃会话回答。
  - **阈值**：过期判定从 30 分钟改为 25 分钟——公开实测给出的区间是 [5, 30) 分钟，25 分钟是最后一次确认全部仍热的年龄；更晚的提醒描述的是账单，不是预防。
  - **归因**：前缀因我们自己的改动而重建时，日志里每个会话打一行（`prompt cache rebuilt ... tools changed`），不再无声无息。

- **[progress-updates] 提示词引导不再随开关变化**
  - 系统提示是缓存前缀的第一段，开关一切换就改字，等于把所有线路的前缀整体作废。现在开关只影响工具本身（关闭时 `execute` 返回 `displayed:false`），文本恒定。

## 0.40.2 - 2026-10-25

- **[antigravity] 响应体中途断流归为可重试的传输失败，长回答不再一次断线就作废**
  - **现象**：连接在读取响应体的途中被掐断时，undici 只抛一个不带错误码的 `TypeError: terminated`，宿主据此归一成 `UNKNOWN`——而 `UNKNOWN` 不在重试码表里，于是用户正在读的长回答就此结束；真实原因（`ECONNRESET`、对端关 socket、body 超时）挂在 `.cause` 上，落盘前已被丢弃，事后连发生了什么都说不出。
  - **改法**：读取阶段的失败改判为 `TRANSPORT`（DSH 会重试的码），并把 cause 链写进错误消息（截断到 500 字符）；没有终止帧的 EOF（既无 `finishReason` 也无 `[DONE]`）同样由 `PROVIDER_ERROR` 改为 `TRANSPORT`——那是连接被切断，不是上游的判定。线路自己已经给出的结论（带内 provider 错误、已构造的 `LlmError`）原样保留，不被降级成传输失败。
  - **取消仍是取消**：调用方主动中止继续报 `ABORTED`，不会被当成可重试的传输故障。
  - **为什么重试安全**：DSH 把失败的那次尝试记为 `assistant/attempt` 并丢弃，重试时重新开始；工具调用只在其流结束后才执行，所以重试既不会重复已提交的输出，也不会重复执行工具。
  - **测试**：`test/antigravity-adapter.test.ts`、`test/antigravity-stream.test.ts` 新增 4 例——中途 `terminated` → `TRANSPORT` 且消息带 cause 链、无终止帧 EOF → `TRANSPORT`、主动取消 → `ABORTED`、以及上游返回的带内错误不被改写。

- **[kimi-code] 媒体与推理对齐官方 CLI：截图按 2000px 发送、图片与视频改走文件引用、混合推理字段与密文原样回放**
  - **图片尺寸**：本线路请求版本的最长边改为 2000px（官方 CLI 默认也是 2000），此前沿用共享的 1024 上限，截图必须放下再重读才看得清；其它线路仍是 1024，编码字节上限（单张 256 KiB）没有跟着抬高，小图原样直发、无尺寸的引用与 body 装不下时的淘汰行为都不变。
  - **文件引用**：新增 `src/host/kimi-code/media-files.ts`——`POST {coding base}/v1/files`，`multipart/form-data` 的 `purpose` 取 `image` 或 `video`，带本线路既有的 bearer 与 `X-Msh-*` 身份头，响应里的 id 之后以 `ms://<id>` 引用。这条路径避免 base64 带来的请求体膨胀，减少大媒体被 inline 体积护栏淘汰的情况。
  - **缓存、回退与 404**：引用按「账号 + 内容」缓存并 single-flight（同一份字节并发只上传一次，缓存上限 256 条）；上传失败、或内容被 body-fit 淘汰而根本没上传时，仍按原来的 inline 方式发送；服务以 404 拒绝被引用的文件时清掉该条缓存、在同一账号上改用 inline 重发，而指向模型或路由的 404 如实上抛。Anthropic 线路的图片行为一字未动。
  - **推理字段**：`reasoning_content` / `reasoning` / `reasoning_details` 同时出现时全部收取（此前取到一个就停，丢掉服务已经给出的文本）；`reasoning_details` 按官方读法分类——`summary` 是可见摘要、`encrypted` 是不透明密文状态（`text` 为空，载荷只留在 `encrypted`）、`index` 只作元数据而不改变顺序；回放时可见摘要当思考、密文作为不透明状态原样回传，且密文只被保存与回传，永不进入可见文本。`replayState` 按来源分别记录，不同来源的推理不会互相冒充。
  - **活体验证**：`scripts/probe-kimi-files.probe.ts` 在本线路账号上跑通「上传 → 引用 → 对话」，图片与视频两条路径模型都如实描述了画面内容。
  - **测试与验证**：新增 `test/kimi-code-media-files.test.ts`、`test/kimi-code-media-integration.test.ts`、`test/kimi-code-reasoning-dialect.test.ts`、`test/kimi-code-image-target.test.ts`，并扩充既有图片目标与 body 上限用例，共 83 例；`npm run typecheck` 三个 TS 项目 0 错误，全量 `LANG=C.UTF-8 npm test` **4878 passed / 8 skipped / 0 failed**。

- **[cline-pass] 修复长推理被 180 秒硬超时截断重试**
  - **原因**：`withAttemptTimeout` 把 180 秒的 `AbortSignal.timeout()` 同时用于响应头等待和整个流式读取，导致模型已经开始正常响应后，仍在 180 秒处被中止并触发重试，长任务表现为突然截断重来。
  - **修复**：响应头返回后立即清除该计时器，180 秒只负责响应头阶段；后续流式响应继续由现有 `streamIdleTimeoutMs` 空闲看门狗处理，用户主动取消仍然有效。
  - **回归测试**：模拟响应头快速返回、正文 60ms 后才结束，旧实现会在 20ms 测试预算处截断，新实现可完整读完；网关 100ms 仍不返回响应头时，20ms 测试预算仍会正确报超时。
  - **命名与测试清理**：`ClinePassAdapter` 的响应头超时覆盖项原名 `attemptTimeoutMs`，实际只管响应头等待，容易被读成整次尝试的超时，现更名为 `headerTimeoutMs`；同一轮删掉了两条用例里对 `AbortSignal.timeout` 的全局 mock——它们对新实现不再生效，真正的预算由 `headerTimeoutMs` 注入，用例语义不变。

## 0.40.1 - 2026-10-25

- **[dispatch] 修掉「路由能力从未真正生效」：守卫的探测一次答 `false`，就把完整的成对路由判成改路由请求并拒绝**
  - **现象**：开了「设置 → 子代理」并授权了路由之后，调度模式带 `provider`+`model` 派发子代理，恒定收到 `subagent model selection: "subagent" always runs on the calling agent's own route and accepts no provider/model`；去掉路由参数反而能派出去（继承父路由）。也就是说配置一直是对的，被拦的是「按任务指定子代理模型」这件事本身。
  - **根因（我们自己的守卫）**：`delegationDenialReason` 里 `declaresRouteParameters` 一旦答 `false`，就把这次调用改判成 inherit 模式，再把成对路由当成「试图把继承式工具改道」拒绝。而探测读的是 `tools.definitions(agent)` 里那份 `subagent` 定义——那份视图有可能不携带本部署 preset 的委派注册，于是它看到的是一份没有 `provider`/`model` 参数的定义，答 `false`。这个 `false` 造成的拒绝**没有任何调用能满足**，比它想避免的「向没有路由参数的工具索要路由」更糟。
  - **改法（`src/host/subagent-model-authorization.ts`）**：完整成对路由**一律**进白名单校验（未授权仍拒，理由变成「不在本会话授权名单里」这种能照做的说法）；只有「没给」和「只给一半」才走继承路由分支与相应诊断。探测本身也补了一层容错：先读 `parameters.properties`，读不到才退回原来的扁平读法，两种定义形状都不再被误读成「没有字段」。
  - **测试**：`test/subagent-model-authorization.test.ts` 的 adaptivity 用例原本伪造的是 `{ provider: {}, model: {} }` 这种真实宿主从不产生的扁平形状，所以一直是绿的、也就一直没抓到问题；现在主用例改用真实 JSON Schema 形状，扁平形状保留为兼容用例，并新增「授权路由对在探测答 false 时放行」「未授权路由对仍以名单为由拒绝」两条。全量 4789 passed / 8 skipped / 0 failed（较上一版 +1）。

- **[compat] `PLUGIN_VERSION` 从 `0.1.0-alpha.0` 对齐到实际版本，并把「漂移」变成会红的断言**
  - **现象**：这个常量自首次提交起一直没动过，而包已经发到 0.40.0；它被 `wire-auth.ts` 拼进 `user-agent`，于是每一次 Codex 请求都在宣告一个从未发布过的插件版本。
  - **改法**：常量改为与包版本一致；`test/responses-client.test.ts` 里写死的旧字符串改为跟随常量，并新增一条断言——`PLUGIN_VERSION` 必须等于 `package.json` 的 `version`。这样下次发版忘了改常量，测试会红，而不是悄悄发出去。
  - **为什么不用「发布清单加一条」**：靠人记的步骤会把同一个错误再犯一次；能执行的断言不会。

- **[docs] 缝隙表补三行、README 的支持区间更正**
  - `.dsh/skills/dsh-harness-upgrade/SKILL.md` §2 的缝隙表原本 8 条，漏了 `src/compat.ts`、`src/host/common/credentials-compat.ts`、`src/host/common/brand-compat.ts` 三处同样是跨 harness 代际的桥接，现已各自补上 invariant（`compat.ts` 的 `PLUGIN_VERSION` 一条写明必须跟包版本一致）。
  - `README.md` 仍写「一直到 0.2.0-rc.2、以 0.2.0-rc.2 为基线」，而 `peerDependencies` 早已覆盖 `0.2.1-rc.3`；已更正。

## 0.40.0 - 2026-10-25

- **[compaction] 新增「压缩路由」：把上下文压缩的摘要请求改派到指定 provider/model**
  - **为什么在宿主层改道**：自动压缩的摘要默认用对话自身的模型生成，而「换模型」在宿主里属于 preset 的压缩配置——那份配置归 preset 所有，本插件不能把它变成设置项。因此改为在 `llm/stream` 瀑布层按 `purpose: 'compaction'` 识别并改派，一处生效即覆盖所有 preset，而不只是本插件自带的那一份。
  - **三条行为约束**：① **发之前先拒** —— 目标模型不接受视频、而待压上下文里含视频块时，请求先被拦下、仍由对话模型执行，避免先付费再失败；② **先缓冲再回退** —— 替代线路的摘要先收集完整，只有完整的一份才下发，半截摘要一律丢弃并回退到对话模型，同时记录这次回退（运维看不见的回退就是没人同意的成本）；③ **不施加输出上限** —— 宿主默认索要 65 536 token 的摘要，而官方客户端根本不传上限，改派时该上限被去掉，交由线路自己决定。
  - **设置面**：新增选择卡与只读结果（`CompactionRouteCard` / `CompactionRouteBundleConfig`），目录来自运行时的 `llm.listProviders` / `llm.listModels` 且**每次请求现读**——加载时未登录、之后才登录的线路仍然会出现；单条线路未登录或超时只会让该线路缺席，不会把整张列表清空。偏好存成单个对象（无目标 = 一个缺失值，而不是两个可能互相矛盾的字符串），目标为 `null` 时路由完全不介入。
  - **端点**：新增 `GET …/compaction/candidates`，返回可选的 provider/model 目录（含各模型的输入模态）。
  - **测试**：新增 `test/compaction-route.test.ts`、`test/compaction-route-card.test.tsx`、`test/compaction-route-bundle-config.test.tsx`，并扩充 `test/preferences.test.ts` 与 `test/client-registration.test.ts`。

- **[dispatch] 修好「配置了子代理却派不出子代理」的死锁：preset 用着 harness 已改名的旧键，守卫再补上按工具实际参数的自适应判定**
  - **现象**：在开了「设置 → 子代理 → 允许 Agent 为 Subagent 选择模型」的机器上，调度模式（dispatch preset）无论怎么写都被拒：不写 `provider`/`model` → 守卫回「this Session requires an explicit child model」并点名父路由；写了 → `tool-subagent` 回 `child model selection is disabled for this tool instance`；而 `list_subagent_models` 在 PTC 的 `run_code` 里根本不是函数，连授权清单都取不到。三个出口同时堵死。
  - **根因（一处配置 + 一处假设）**：harness **0.2.1-rc.1** 把 `@deepseek-ai/dsh-tool-subagent` 的 `modelSelectionSettings` 拆成了两个键——`modelSelection`（才暴露 `provider`/`model`/`reasoning_effort`）与 `modelDiscovery`（才注册 `list_subagent_models`），两者默认都 false 且不再互相隐含。本插件的 dispatch 模板与 bundled preset 仍写旧键，在被测安装（`dsh-tool-subagent@0.2.1-rc.3`）里该键**整个包里 0 命中**，于是被配置层丢弃、两个开关同时留在关闭态：工具既没有路由参数、也没有发现工具。而守卫把它记在 explicit 模式下（`DEFAULT_DELEGATION_TOOLS`），对未写明成对路由的调用一律拒绝——它无从知道「这个工具压根没有那两个参数」，因为这个模式来自配置而不是工具。
  - **改法（配置，三处同步）**：`presets/dispatch/agent.cordis.yml`、模板 `src/host/agent-preset.ts`、以及已安装的 `~/.dsh/.agent-presets/dispatch/agent.cordis.yml` 都把 `modelSelectionSettings: true` 换成 `modelSelection: true` + `modelDiscovery: true`，并在文件头注释里记下这次改名与「只写一个就会变成哑的」。因为 `syncOnePreset` 是内容比对（`src/host/preset-sync.ts:345-351`），下次 Host 启动会把旧安装的 preset 自动刷成正确版本，不需要单独的迁移代码。
  - **改法（守卫自适应，`src/host/subagent-model-authorization.ts`）**：新增 `RouteParameterProbe` 与 `routeParameterProbe(ctx)`，在拒绝前通过宿主的 `tools.definitions(agent)` 读一次该工具当前参数表。**没有 `provider`/`model` → 按 inherit 模式校验它实际继承到的路由**（该拒绝照样拒绝，只是理由变成模型能照做的：`inheritRouteDenialReason`），完整成对路由 → `inheritOverrideReason`，只给一半 → 新增 `routeFieldsUnavailableReason`（明说这是挂载配置问题、不是参数问题，并给出会发生什么）；**有 → 维持 explicit 模式**；注册表读不到定义或该 scope 抛错 → 退回配置模式，不退化成放行。inherited 校验抽成 `inheritedRouteDenial` 供两条分支共用，避免两份实现漂移。
  - **测试**：`test/subagent-model-authorization.test.ts` 由 27 例增至 32 例，新增 `route-parameter adaptivity` 五条——无路由参数时按继承路由拒绝且理由不含「requires an explicit child model」、继承路由合法时放行、成对与半对路由各自给出对应理由、注册表答不出/声明有路由时维持 explicit、以及 `routeParameterProbe` 对参数表、缺失工具、无注册表、抛错 scope 的四种读法。`test/agent-preset.test.ts` 的行断言改为 `{ modelSelection: true, modelDiscovery: true }`。
  - **文档**：根 `README.md` 补「自适应」一段并把 preset 键名改对；`presets/dispatch/README.md` 的「依赖的设置」补上「两个键必须成对写入、漏一个会让本模式变哑」。
  - **补一条被漏掉的事实（R2 与 README）**：`subagent_fork` 的准入判据是**父子代理实际在跑的路由是否在允许清单内**（`inheritedRouteOf` 取会话最新请求头），与 `list_subagent_models` 是否存在、委派工具是否暴露 `provider`/`model` **都无关**。这意味着上面那个死锁状态下 fork 一直可用，而本轮最初的判断「派不出子代理」把 spawn 的故障扩大成了全部委派失效。R2 两份拷贝同字节补三句：父路由已授权时 fork 无需路由参数与发现工具、该优先用 fork 的条件（需要本对话上下文）与不该用的条件（要换模型或要干净上下文）、以及**不得从一条坏掉的显式路由路径推出「无法委派」——先试一次 fork,拒绝理由会写出父路由与授权清单**。根 `README.md` 的 inherit 段补一张三态表。测试：`test/agent-preset.test.ts` 的 R2 用例新增三条断言钉住这三句。

## 0.39.2 - 2026-10-24
- **[codex] 账号卡登录行不再换行：三个入口改用短标签，完整语义留在 aria-label，窄宽度下省略而不是折行**
  - **现象**：ChatGPT 订阅页账号卡右上角那一行有三个按钮（添加账号 / 用设备代码添加账号 / 导入本机 Codex CLI 登录），在正常设置面板宽度下第三个被挤到下一行，右边还被裁掉一截。
  - **根因**：`.dsha-btn` 自带 `white-space:nowrap`，而 `.dsha-account-add-actions` 是 `flex-wrap:wrap`。两个长标签（`用设备代码添加账号` 9 字、`导入本机 Codex CLI 登录` 14 字符）加起来放不进那一行的剩余宽度，于是容器按 `wrap` 换行——换行不是兜底，它把这个行读成了两块内容。
  - **改法（短标签 + 完整语义）**：`deviceCodeLogin` 由 `用设备代码添加账号` 改为 `设备代码登录`，`localCodexLoginImport` 由 `导入本机 Codex CLI 登录` 改为 `导入本机登录`；新增 `deviceCodeLoginDetail` 键专门存完整句子（`用设备代码添加账号`），接到设备的 `aria-label` 与 `title` 上。中文、英文（`Device-code sign-in` / `Import local sign-in`）、俄文（`Вход по коду устройства` / `Импорт локального входа`）三份语言包同步。可见文字只说机制，完整含义仍在读屏器与 tooltip 里，没有丢信息。
  - **改法（窄宽度兜底）**：`src/client/styles.ts` 为本页的 `.dsha-account-add-actions` 增加两条声明——`flex-wrap:nowrap` + `min-width:0`，子按钮 `flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis`。这样即使将来文案再变长，也是三个按钮等分宽度、超长省略，而不是某个按钮整块掉到下一行。选择器用 `:where()` 裹住以保持低特异性，且只作用于 `.dsh-codex-page` 之内——Claude / GLM / Cline Pass / OpenDesign 等共用同一个类名的线路不受影响。
  - **测试**：`test/codex-local-signin-ui.test.tsx` 由 7 例增至 8 例——新增「完整句子在 accessible name 里而不是可见标签里」（钉住两个按钮的 `aria-label` 与 `title` 都等于 `deviceCodeLoginDetail` / `localCodexLoginImport`），并在原有行内用例补一条长度上限（两个短标签 ≤ 8 字），把「以后改词又变长、再次破版」变成会红的断言。设备码用例里对 `aria-label` 的断言随之更新为 `deviceCodeLoginDetail`。
  - **验证**：`npm run typecheck` 三工程 0 错误；全量 `LANG=C.UTF-8 npm test` **287 文件通过 / 2 skipped，4757 passed / 8 skipped / 0 failed**（比上一版多 1 例即本轮新增）；`npm run build` 后核对产物：`设备代码登录` 进入 `lib/client.js`，`用设备代码添加账号` 仅作为 `deviceCodeLoginDetail` 的句子保留。
  - **为什么上一版没生效**：`lib/` 是 `prepack` 里重建的构建产物，`src/` 改完不构建则 DSH 加载的还是旧 bundle。本轮已重新构建；npm 包由 `prepack` 触发重建，不依赖本地 `lib/` 状态。

## 0.39.1 - 2026-10-24
- **[dispatch] 0.39.0 自审修补：R2 补齐降级路径，plan-mode 访谈上限与 R0 对齐，全插件通用的空清单提示去掉设置推广语**
  - **R2 补“标注缺失”这一读法（`presets/dispatch/agent.cordis.yml` / `src/host/agent-preset.ts`）**：0.39.0 让 R2 从 `list_subagent_models` 的输出里**读**路由姿态，但那段标注是 `tools/post-execute` 写的，而 `src/index.ts:508-520` 里守卫有三条不入场的路径——`subagentModelAuthorization: false`、宿主没有 `sessions` 服务、`tools.guard` 不是函数。三种情况下输出里既没有授权路由块、也没有「No allowlist is in force」，而 0.39.0 的 R2 只写了三态、没写“什么都没读到”怎么办。现在补一段：行为上按 `[State: Unlisted]` 处理（照常派发、不要把缺参数指望守卫来拦），但不得声称任一姿态、只能说「未确认」，且不得据此把任何路由报成「已授权」。这是“把状态塞进工具结果”和“断言工具一定在场”之间的差别，前一版的措辞把后者当成了前提。
  - **plan-mode 访谈上限与 R0 对齐**：`plan-mode` 段仍写 `keep the interview to the 1–2 questions`，而同一次改动把 R0 的对应项改成了 `at most 2 key questions (2 is the cap)`——同一份提示词里两个上限两种写法，正是本次要消掉的那类歧义。改为 `at most 2 questions`，两份拷贝同步。
  - **空清单提示不再推广设置（`src/host/subagent-model-authorization.ts`）**：`UNRESTRICTED_ROUTING_NOTICE` 原来结尾带一句「如需按任务治理，请在 Settings → Subagents 启用并新建会话」。这个监听器挂在 host 级工具注册表上，**对使用本插件的所有会话生效**，而默认 `subagentModelScope = 'session'` 下绝大多数会话根本没勾选模型、也用不到 dispatch preset——那句话在那些会话里是噪音，还会被模型当成指令抄进无关的交付摘要。提示现在只留两条事实（没有允许清单生效、省略路由是正当的）；「按任务治理」的建议只留在 dispatch 的 R2 里，按需说一句。
  - **顺带修掉一个自己引入的语法错误**：给 R2 补降级段时在 `agent-preset.ts` 的模板字符串里写了裸反引号（`` `subagentModelAuthorization: false` ``），把模板字符串截断成语法错误；同时该符号名撞上既有断言「persona 里不得出现内部符号名」（那条断言的本意是防止提示词诱使模型去 grep 源码），改为不含符号名的措辞 `the plugin's authorization setting`。
  - **测试**：`test/agent-preset.test.ts` 38 例内扩充——R2 用例新增三条钉住降级段（`If the output says neither` / `the annotation is absent and you cannot read the posture` / `say "unconfirmed" rather than claiming either posture`），plan-mode 字节一致性用例新增两条钉住 `at most 2 questions` 且 `1–2 questions` 不得回归。`test/subagent-model-authorization.test.ts` 27 例内扩充——新增三条断言 `UNRESTRICTED_ROUTING_NOTICE` 不含 `Settings` / `Subagents` / `enable`，把“这条提示不得推广设置”变成可执行约束（该常量是全插件通用的，改坏会波及所有会话）。
  - **验证**：`npm run typecheck` 三工程 0 错误；`npx vitest run test/agent-preset.test.ts test/subagent-model-authorization.test.ts` 65 例全绿；全量 `LANG=C.UTF-8 npm test` **287 文件通过 / 2 skipped，4756 passed / 8 skipped / 0 failed**；`npx tsc -p tsconfig.host.json --noEmit` 单独复核模板字符串语法 0 错误。
  - **边界**：本轮只改措辞与一处提示文本，不改任何运行时判定——`enrichListSubagentModelsOutput` 的分支条件、`delegationDenialReason` 的判定、守卫的安装条件都未动。

## 0.39.0 - 2026-10-24
- **[dispatch] 调度模式按行为实测重写纪律：限额写成上限、任务书带限额台账、注意到风险必须处置、路由三态可读**
  - **背景**：一份对 `deepseek-v4.1-flash-1017` 的路口调度基准对比报告（三局均值 567.98 vs 旧版 687.30）连同其后的定向行为探针（超市盲盒、路口日志复演、团队采购荷兰拍，共三个 POV、86 局以上）把结论收敛成几条可迁移的行为事实：规则写明时照做、没写明的取最严解读且不去验证；写明的代价会提前处理，要从环境动态推出来的二阶后果不处理；预算靠心算且几乎总是零余量收尾；把事后才到的信号当事前保护。本 preset 是一份纯提示词契约，这些点逐条落在它上面。
  - **改法（限额写死，R0/R5）**：`L1 Moderate: 2–5 files` 与 `Ask at most 1–2 key questions` 改成 `edits at most 5 files (5 is a cap, not a range and not a target)` 与 `Ask at most 2 key questions (no full interview; 2 is the cap)`——探针里 `At most 2 per cycle` 被 9/9 局读成「每周期只开 2 个」、18/18 个周期都没验证过，区间写法会把 L1 压到下限、把问题数压到 1。重派预算从 `Re-dispatch the same task brief at most twice`（可读成「总共跑两次」）改成 `1 first attempt + at most 2 re-dispatches = at most 3 runs total`，并写明 `Count runs, not failures`；R8 的对应条件同步改为 `has still not passed review after its third run under R6`。
  - **改法（任务书第六要素，R5）**：五要素扩为六要素，新增 `Limits`——每条数值限额写清「限制什么、什么单位、上限多少、是否可累积」，最小覆盖重试次数、改动文件数、命令数、以及任何按周期刷新的配额及其重置规则（按周期刷新的额度不用即作废、不累积）；某维度真的不限就显式写 `unlimited`（沉默会被读成上限 0）。同时写死一条反向纪律：不要让子代理复述规则来纠错——探针里它复述出来的正是误读本身；有疑问时花一次最小工具调用去验证，歧义避不开时把这条逃生指令写进任务书。
  - **改法（注意到必须处置，R6）**：新增 `[Noticed but not handled]`——复审发现的缺陷只有两条出路（带证据重派 / 用 `ask_user_question` 交给用户定范围），「写进交付摘要然后照常交付」不再是可选结果。这是路口那份报告里最大的单项损失（点名了会闯红灯的车、之后一辆没放、最后 6 辆全部卷入连环事故）在本模式里的等价物。同时把完成通知定性为**事后信号**：它只说孩子停了、不说明活对了，事前控制是 R5 写进任务书的验收标准。
  - **改法（轮前扫描，R7）**：任务清单项自带运行次数（重派预算变成「读」而不是「记」），并新增 `[Before every turn]`：先找「本轮不做就会升级/过期/超时」的项，优先于「只是量大」的项；每条未结项带滞留轮数，超过任务书自己的上限就处置或升级。这一句是探针里唯一实测把升级从每局 3.67 次降到 0 的提示。
  - **改法（路由三态，R2）**：原文写「工具在场与路由参数总是一起出现，所以这一个信号就够了」——**这是错的**。`modelSelectionSettings: true` 让 `list_subagent_models` 与 `provider`/`model` 参数静态挂载，因此即使会话没有记录任何允许清单它们也在场；而守卫读的是会话记录的策略事件（`effectiveAllowedRoutes`），没有记录时 `[]` 在 `delegationDenialReason` 里等于**完全不校验**、在 `post-execute` 增强里等于**不加任何说明**。现在分成三态：`[State: Listed]`（输出列出授权路由，校验生效）、`[State: Unlisted]`（工具在场但没有允许清单，不校验一切、省略路由是正当选择、不得声称任何路由「已授权」）、`[State: Unmounted]`（工具根本没挂载，继承父路由）。R8 相应收紧：只有 `[State: Unmounted]` 能作为 fallback 理由，`[State: Unlisted]` 不行——那里委派照常可用，只是不受限。
  - **改法（空清单可见化，`src/host/subagent-model-authorization.ts`）**：`enrichListSubagentModelsOutput` 在 `allowed.length === 0` 时不再静默返回，改为追加新导出常量 `UNRESTRICTED_ROUTING_NOTICE`——写明「本会话没有允许清单生效、路由不受限、省略 provider/model 是正当的、如需按任务治理请在 Settings → Subagents 启用并新建会话」；`post-execute` 监听器里对应的提前返回一并删除，两种姿态都走同一条注入路径。这是全插件已在用的同一种模式：把状态塞进工具结果，而不是让模型去猜或去查一次。新增 Anti-Pattern 17–20 分别盯住「只记不处置」「用区间写下限」「让子代理复述规则」「在没有允许清单时声称已授权」，并把第 4 条从「model selection is available」改成按三态表述。
  - **测试**：`test/agent-preset.test.ts` 由 33 例增至 38 例——`agent-presets` 段新增五条把新纪律钉住（三态判据与反 `single signal` 措辞、区间改上限且旧形态不得回归、任务书 Limits 六要素、风险必须处置且通知是事后信号、轮前扫描与清单自带运行次数），并把 R8 用例从 `two re-dispatches` 更新为 `third run` + 「只有未挂载才能 fallback」。`test/subagent-model-authorization.test.ts` 27 例内扩充：空清单不再原样返回而带 `UNRESTRICTED_ROUTING_NOTICE`、幂等、空输出时通知是唯一内容、有清单时不得出现「No allowlist is in force」，并新增一条 `post-execute` 钩子级用例证明未记录允许清单的会话真的从同一条路径读到这条事实。
  - **验证**：`npm run typecheck` 三工程 0 错误；`npx vitest run test/agent-preset.test.ts test/subagent-model-authorization.test.ts` 共 65 例全绿；全量 `LANG=C.UTF-8 npm test` **287 文件通过 / 2 skipped，4756 passed / 8 skipped / 0 failed**；`rm -rf lib && npm run build` 干净构建通过。
  - **依据与边界**：结论来自 `karminski/deepseek-v4.1-flash-1017-issue-pov` 的三次 POV 与其对比报告第 11 节的定向实测。其中「不核实」「风险厌恶」两条假设已被该仓库自己推翻，本改动因此**没有**往「更谨慎、多核对」的方向加训诫，只搬了三类机制性做法：把歧义写死、把状态塞进工具结果、把记账从模型记忆挪到外部载体。未搬的是「更敢试错」的方向——路口基准奖励激进试错，而本模式的复审、重派、子代理运行都有真实成本，同一偏好在两个域里方向相反。
- **[kimi-code] 撤除缓存 TTL 选择，缓存过期提示改用实测的 30 分钟**
  - **现象**：设置页让用户在 5 分钟 / 1 小时两档之间选缓存写入时长，并把「1h 写入单价约 5m 的两倍」当既定事实写进说明；而缓存过期提示在空闲第 6 分钟就开始报「缓存已过期」。
  - **根因（两层）**：一是**档位本身没有依据**。5m / 1h 只写在 Moonshot **开放平台**文档（`docs/api/chat`、`platform.kimi.com/docs/guide/context-caching`），Kimi Code 订阅端点（`api.kimi.com/coding`）没有任何缓存 TTL 文档；官方 CLI 2.0.0 的代码路径里只有 `prompt_cache_key`、**没有** `prompt_cache_options`，第三方因此没有可抄的样本。`MoonshotAI/kimi-code#3942` 专门请求暴露该档位，并附带问「如果 coding 端点不认这个字段，请明确写出来」——该 issue 至今 open、0 评论、无标签。二是**阈值取的是档位的名字而不是寿命**：`CACHE_TTL_MS['5m']` 被当成 5 分钟，而该端点的默认档实测能热约 25 分钟。
  - **实测依据**：两份独立数据互相印证。`pi-provider-kimi-code` 给出 `[300s, 1800s)`（300s 命中、1800s / 3600s / 7200s 全部未命中）；更严格的一份（11 个端点横评，每个年龄 3 个副本、**每条前缀只探一次**以免探针自己续命）给出 Kimi coding plan 的存活曲线 —— 5–25 分钟 3/3 命中、30 分钟 1/3、35 分钟 0/3。两份在 30 分钟这个边界上对上了。
  - **改法（撤档位）**：`cacheTtl` 从存储层（`token-store.ts` 的 schema 与文件存储）、`KimiCodeModelSettings` / `KimiCodeWebStatus` / `KimiCodeSettingsUpdateDto` 三个契约、`RequestMediaOptions`、`routes.ts` 的 status 与 settings 分支、`adapter.ts` 的请求构建、以及设置页的下拉框里**全部移除**；`KimiCacheTtl` / `KimiCodeCacheTtl` / `isKimiCacheTtl` 与 mapper 的两个缓存字段构造函数一并删除。两条 wire 现在都**不发任何缓存字段**，`buildRequest` 的返回值与引入该设置之前逐字节相同。
  - **改法（阈值）**：`CACHE_TTL_MS` 由 `Record<'5m'|'1h', number>` 改为单个常量 `30 * 60 * 1000`；`CacheHintInput` 去掉 `cacheTtl`，`evaluateCacheHint` 不再按档位查表。取 30 分钟（首个多数副本已失效的年龄）而不是 25 分钟（最后一个全热年龄），因为该模块自己的原则是宁漏报不误报：25 分钟会在缓存仍更可能有效时开火，代价是真正过期后最长晚 5 分钟提示。
  - **改法（文案三语）**：`locales.ts`（zh + en）与 `locales-ru/kimi-code.ts` 的 `cacheTtl` / `cacheTtlHint` / `cacheTtlDefault` / `cacheTtl5m` / `cacheTtl1h` 五个键合并为 `cacheNote` / `cacheNoteHint` 两个，写明「不发送任何缓存时长字段、档位无从选择、过期提示按 30 分钟判定」；俄语键集仍由 `Record<KimiCodeLocaleKey, string>` 在编译期强制。
  - **测试**：`test/kimi-code-cache-hint.test.ts` 由 14 例增至 15 例——新增两条把实测值钉住：`CACHE_TTL_MS` 逐值等于 30 分钟（改回 5 分钟立刻红），以及空闲 25 分钟**不得**报警（该年龄实测 3/3 命中，报警即误报）；原「按档位区分 5m / 1h」的用例随档位一并删除。`test/cache-ttl.test.ts` 的 Kimi 段由「各线路如何发档位」改写为「两条 wire 都不发缓存字段」的回归守卫（含「传了其它 media 选项也不能捎带缓存字段」），Claude 段一行未动——那条线路的 1h 有官方文档与 beta 头背书。`test/kimi-code-cache-write.test.ts` 的「把配置的档位带上请求」改为「不发送缓存字段」。10 个测试夹具里的 `cacheTtl: null` 随之清理（脚本误删了 `line-locale.test.tsx` / `russian-locale.test.tsx` 两处 **Claude** 状态里的同名字段，已恢复）。
  - **验证**：`npx tsc -b --force` 与 `tsc -p test/tsconfig.json` 均 0 错误；`npm test` **282 文件通过 / 2 skipped，4657 passed / 8 skipped / 0 failed**；`test/kimi-code*` + `cache-ttl` 35 文件 **522 例全绿**。
  - **文档**：README 的 Kimi 缓存小节把「TTL 实测在 300–1800 秒之间」改为「实测约 25–35 分钟」并写明两份实测的方法与数值，删掉「写入时长可手动选择」与「1h 写入约为 5m 两倍价」两条无依据表述，新增「本线路不发送任何缓存时长字段」及其依据（含 #3942）、「过期提示按 30 分钟判定」及其取舍，并标注写入分档响应头同样只有开放平台文档背书、订阅端点无实测样本。
  - **仍未验证**：显式带 `ttl: '1h'` 在订阅端点是否生效，公开数据里不存在（官方 CLI 发不出这个字段，第三方无样本可抄）。若将来需要定论，四次请求即可：同一固定前缀带 `ttl: '1h'` 写一次，在 6 / 16 / 40 分钟各重放一次。
- **[storage] 号池存储后端可选：新增 `poolStorage: keyring | credentials`（默认 `keyring`），无桌面密钥环的 Linux 服务器不再存不下账号，设置卡里直接切换**
  - **现象**：Linux 上号池后端被写死成 Secret Service（libsecret / `org.freedesktop.secrets`）。桌面机正常，但服务器上通常根本没有 secret service：OAuth 令牌交换成功、凭据存不下来，登录一律以「ChatGPT credentials could not be saved securely」收场。唯一的老办法是装 `gnome-keyring` 并用空密码解锁运行——那除了文件权限外没有任何加密，还把一整套桌面栈拖上服务器。
  - **改法（选择）**：`createPoolBackend` 换成 `src/host/common/pool-storage.ts` 的 `resolvePoolStorage()`，`AccountPoolCore` **惰性解析一次并缓存整个进程生命周期**（读、写、刷新回写走同一个 resolve 出来的 store；只有设置变更时 `poolStorageChanged()` 才让下一次读取重新解析——按请求重新探测等于每次模型请求多一次 `secret-tool` 启动，还可能让同一轮里两个请求用上两个不同的存储）。两个值：`keyring`（默认，桌面平台存储：DPAPI / 钥匙串 / Secret Service）与 `credentials`（DSH 自己的凭据库）。**没有 `auto`**：按守护进程是否应答自动挑存储会让同一个号池在两个存储之间漂移，而漂移看起来和「账号全没了」一样。
  - **改法（后端）**：`credentials` 走 DSH 凭据库（`$DSH_HOME/.credentials.yaml`；POSIX 上强制 `0600`、文件对他人可读时该 provider 拒绝启动；Windows 上只有 profile ACL，没有权限位可强制），用法是 seam 的**记录半边** `readRecord/modifyRecord/deleteRecord`（`describeRecord` 不用，就不写进形状要求里），文档以 `{kind:'grant', payload}` 存放——payload 是 owner 自己的 JSON，seam 不解释，比塞进环境变量形状的字符串槽更贴切；写入只走 `modifyRecord`。**写入语义是如实的 last-writer-wins**：`modifyRecord` 的锁让一次写是原子的，但整份号池文档是按一份内存副本写回的，另一个进程在这中间保存的内容会被覆盖——和密钥环后端一直以来的保证一样，代码注释里也这么写了，不再宣称「两个进程不会互相吞掉账号」。`credentials` 不绑定平台，Windows / macOS 选它时 DPAPI 与钥匙串完全不参与。`SecretServiceCredentialStore` 新增 `ping()`：回答「这台机器到底有没有 keyring」（`lookup` 返回「没有这条」＝应答；锁着或没有会话总线＝不应答）。
  - **选错就报错，不静默换地方**：`keyring` 在不可达的主机上返回一个「不可用」store，任何读写都以一句写明「把 Account storage 改成 DSH 凭据库」的话失败，并在卡片上标为 `unavailable: 'keyring-unreachable'`；`credentials` 在没有 `ctx.credentials` 的宿主上同理（`no-credentials-service`）。相应地，**不变量**：Windows 仍是 DPAPI、macOS 仍是 Keychain，默认值下桌面凭据路径零变化；单凭据镜像仍走平台存储。
  - **界面**：设置页 ChatGPT 账号卡片新增 `Account storage` 选择器（`Desktop keyring` / `DSH credential store`），每个选项下一句说明（桌面密钥环仅限桌面安装、服务器上会失败；DSH 凭据库是 `$DSH_HOME/.credentials.yaml`、静态不加密靠权限保护），下面是「当前实际使用：…」（写的是真实 resolve 出来的后端，DPAPI / 钥匙串 / Secret Service 分别列出）、选中的存储不可用时的红色原因行，以及一句「另一个存储里的账号留在那里，切回去之前不显示，不做迁移」。选择通过 `POST /storage` 写入插件自己的文档 `storages/dsh-chatgpt-subscription-pool-storage.json`（原子写）并立刻让所有池重新解析，profile 里的 `poolStorage` 只是没在卡片里选过时的默认值。新增 13 个键，中/英/俄三份语言包同步（俄语包键集全覆盖由既有用例守着）。
  - **测试**：`test/pool-storage.test.ts` 32 例（评审新增 6 例：非法记录 key 到不了 seam、以数字/字母开头的摘要都生成合法 key、不可用存储的 `load()` 报错而不是回退、晚挂载的 `credentials` 服务被接上、只给 `hooks.backend` 时按平台报告后端；审计新增 4 例：读失败时 `setStrategy` 不落盘、读失败时 `addAccount` 不覆盖活文档、读路径报出存储原因而不是「没有账号」、坏文档仍可恢复且下一次写入即修复）。`test/credential-read-cache.test.ts` 新增 1 例（`invalidate()` 之后才结束的旧读取不进快照）；`test/oauth-service.test.ts` 新增 1 例（读到不了的存储 → 状态里 `poolStorage.unavailable: 'store-unreadable'`，账号列表为空但原因可见）——默认 `keyring` 在三个平台各自解析成 DPAPI / 钥匙串 / Secret Service、`credentials` 在 win32/darwin 上可用且完全不碰 DPAPI 与钥匙串、`keyring` 在不可达主机上给出带切换提示的明确错误且**不**回落到凭据库、`credentials` 在真实 `spawn ENOENT`（没有 secret-tool）下照常保存与读取、`ping()` 区分「没有这条」与「没有应答」、`credentials` 往返读写（含非 grant 记录拒绝、写入失败必须报错）、读路径与刷新回写各一例（带「只要被碰就抛错」的 keyring 三脚架，证明没有任何路径绕回 Secret Service）、以及缓存语义（三次请求只探测一次 keyring；只有 `poolStorageChanged()` 让下一次读取重新解析）。`test/routes.test.ts` 新增 2 例：`POST /storage` 写入并返回已经切换好的状态、未知值回 400 且不写文件。`test/oauth-service.test.ts` 另有 1 例：池写入失败仍是 `storage-failed` / 「ChatGPT credentials could not be saved securely.」，不会假装成功。
  - **评审修复**：① 号池在凭据库里的地址改成 `dsh-chatgpt-subscription/pool-<路径摘要>`——seam 要求每段匹配 `/^[a-z][a-z0-9-]*$/`，裸 sha256 摘要里 62.5% 以数字开头，那样的 key 写入会成功、**下次启动**解析整份凭据文档时判非法，把宿主上所有凭据（DeepSeek key、Telegram token）一起带走；`credentialsRecordKey()` 现在自己按同一条规则校验两个段，非法 key 到不了 seam，测试替身也按这条规则拒绝 key（过去两处断言是同一个表达式自己跟自己比，构造上看不见违规）。② 号池测试不再读 ambient `process.platform`：`AccountPoolHooks` 增加 `platform` 并由 `resolveBackend()` 转发，断言某平台分类的用例显式钉住平台（resolver 里没有 Linux 特判）。③ `test/antigravity-proxy.test.ts` 的内存存储 helper 补上 `SecretServiceCredentialStore.prototype.ping` 的桩（返回「可用」），这个文件继续只测代理路由，不再在没装 `secret-tool` 的 CI 上因探测失败而红。④ `credentials` 服务改成每次解析时用 getter 读（`ctx.get('credentials')`），晚挂载不再让 `poolStorage: 'credentials'` 永久停在 `no-credentials-service`。⑤ 存储不可用时 `load()` 的错误不再被吞：池子如实报「不可用」，而不是退回单凭据镜像那批账号。⑥ `POST /storage` 在没接这个设置的宿主上明确回 404（注释与行为一致，不再是 500）。⑦ 只给 `hooks.backend` 不给 `hooks.storage` 时按平台报 DPAPI / 钥匙串 / 密钥环，不再编出 `backend: 'keyring', encrypted: false` 这种自相矛盾的值。⑧ 文档口径改成「POSIX: 0600 强制；Windows: profile ACL，不强制权限位」，并写明 profile 里的 `poolStorage` 要重新挂载插件才生效。
  - **审计修复（同一批）**：① **读失败不再等于空池**：`AccountPoolCore` 以前把 `store.load()` 的任何错误都吞掉、退回单凭据投影，接着第一笔写（切轮换策略、加账号、刷新回写）就把一份空文档存回去——一次 `secret-tool`/`powershell` 抽风就抹掉全部账号，用户只看到「读取失败」。现在只对**解析失败**（`CorruptStoredDocumentError`：JSON 坏了、字段不合法、不是 grant 记录）做兼容恢复；运行期读失败（keyring 解析时还应答、读的时候不应答）一律抛出，状态接口把它报成 `poolStorage.unavailable: 'store-unreadable'`，不再伪装成「没有账号」；而解析时就被判定**不可用**的存储保留既有读语义（线路照旧投影环境变量 Key / 单凭据镜像——线上服务器靠它才不至于整条线路不可用），但**写一律拒绝**：`saveVerified` 改成**先读再写**，读不通就不写，所以任何一份用失败读出的草稿都不会覆盖活文档。② **读缓存加代号（generation）**：`invalidate()` 之后才结束的旧读取不再写回快照，原先在 15 秒 keyring 桶内能把刚消耗掉的 refresh token 再喂回去一次（就是 single-flight 想避免的二次花费），现在下一次 `load()` 必然重新读盘。③ Secret Service 条目的 `--label` 改为按条目自己的 service 生成（`DSH <service>`），不再所有线路都挂「DSH Antigravity OAuth」——在 seahorse/密码本里能看出这是哪个 secret（label 只是显示，旧条目照常可读）。④ 旧的无前缀记录 key 的迁移：DSH 凭据 provider 在 key 非法时根本起不来，插件内部无从迁移，README 给出一次性 `sed` 改名步骤（没有任何发布版本写过旧形态）。
  - **验证（rebase 到 0.37.0 之后重跑）**：`npm run typecheck` 三工程 0 错误；定向 `npx vitest run test/pool-storage.test.ts test/antigravity-proxy.test.ts test/credential-read-cache.test.ts test/oauth-service.test.ts test/routes.test.ts test/credential-store-secret-service.test.ts test/russian-locale.test.tsx` 123 例全绿；全量 `npm test`（`LANG=C.UTF-8`）280 文件：**4619 passed / 16 skipped / 0 failed**；同一份套件在干净 `upstream/master`（`bade32e`，独立 worktree）上是 **4581 passed / 16 skipped / 0 failed**（本轮另有一条 `command-code-oauth` 的 `ECONNRESET` 抖动，单跑 13/13 通过），差额 38 例就是本改动新增的测试。本机 `ru_RU` 下不设 `LANG=C.UTF-8` 会有约 7 例 `Intl` 格式断言台账式失败，纯属环境；`npm run build` 通过。
  - **关联 issue**：`Refs #70` —— 存储口径的统一（全插件共用 DSH 凭据库，或把开关提升到 Subscriptions 页并让所有线路都支持两种存储）是那份 issue 在谈的事；这个 PR 只是 ChatGPT 一条线路的临时解法，不是最终形态。
- **[qoder] 修掉 PAT 兑换永远 400 `BadRequest`：区域选错时自动改试另一区，并让 `machine_id` 按官方 CLI 的形状发出去**
  - **现象**：设置卡片里粘贴 PAT 点「粘贴并登录」，只得到一句 `Qoder（订阅） PAT 兑换失败（HTTP 400）：{"errorCode":"BadRequest","errorMessage":"Bad request","requestId":"…"}`。上游没有说任何一句可行动的话，用户只能反复重新生成 PAT。
  - **根因一（区域）**：区域是凭据的属性，`pt-` 串本身不自述区域，而卡片上的区域选择器默认停在全球区。中国站的 PAT 拿到 `openapi.qoder.sh` 兑换，上游回的就是这个不带 `rawMessage` 的 400——它已经读完了 `personal_token`（缺字段、字段名拼错、空体同样是 400，但那种响应带 `rawMessage`），只是不认这把 token。原来的实现**只试用户点的那个区**，于是「选错一次」等于「永久失败」。
  - **根因二（请求体形状）**：请求体只发 `personal_token`，而官方 CLI 1.1.74 的 `getMachineIdentityRequestFields` 会给 exchange/refresh 一并带上既有 `machine_id`（qodercli2api `docs/oauth.md` §3；同一节明确「没有真实 UMID 时省略 `machine_token`，不用 `machine_id` 冒充它」）。实测两种形状对同一把 token 的回答相同，所以这不是这次 400 的直接原因，但没有理由继续少发一个官方字段。
  - **改法（区域自愈）**：`qoderCredentialsFromPat` 把首选区域排在候选表首位、另一区紧随其后，仅在**明确的 token 被拒状态**（400 / 401 / 403 / 404，见 `qoderPatRejectionStatus`）下换区重试；429 / 5xx / 网络错误一律如实上抛——那些是瞬时故障，换区只会把一次可重试的问题变成两次打上游。命中的区域写进凭据，`region` 因此反映**真正认账的那一区**而不是用户点的那个。
  - **改法（刷新同步自愈）**：`refreshQoderCredential` 的 PAT 分支走同一个函数，所以落盘里区域记错的旧账号会在下一次刷新时自己搬到正确区域——只修首次登录的话，那些账号会一直刷不上。
  - **改法（可行动的错误）**：兑换失败不再只回上游 JSON。两个区都拒时文案先给下一步（「最可能已撤销或过期，请到 Integrations 页重新生成」）再附技术详情；`pt-` 前缀的形状检查提前到发请求之前，粘贴时带上引号或多余空白会在本地就被点出来，不必等一次往返。
  - **改法（凭据分类）**：`qoderRefreshFailureStatus` 认识 `QoderPatExchangeError` 的被拒状态，PAT 来源的 400 现在也归为 `'expired'`（这个账号需要重新登录），而不是当成瞬时故障一直重试。
  - **改法（文案）**：设置卡片的区域说明（zh / en / ru 三语）补一句「粘贴 PAT 时不用纠结区域，会自动改试另一区，落盘的是真正认这把 PAT 的那一区」——否则用户看到账号行显示中国站而选择器停在全球区，会以为记错了。
  - **验证**：`npx tsc -b` 与 `npx tsc -p test/tsconfig.json` 均 0 错误；`test/qoder-oauth.test.ts` 新增 4 例（首选区被拒 → 改试另一区且凭据记的是认账那一区、两区都拒 → 文案含「重新生成」并保留上游详情、429 不触发换区且只打一次上游、非 `pt-` 前缀在发请求前被拒），原有 PAT 用例的请求体断言改为 `personal_token` + `machine_id` 形状；全量 `npx vitest run` **282 文件通过 / 2 skipped，4655 passed / 8 skipped / 0 failed**；`npm run build` 通过。
  - **真实上游探测（本次修法的判据，可复现）**：`{"personal_token":…,"machine_id":…}` 与只发 `{"personal_token":…}` 对同一把 token 在两个区都返回 `HTTP 400` 且响应**不含** `rawMessage`；而 `{}`、`{"token":…}`、`{"personal_token":…}` 之外的字段名、以及 form 编码的请求**都带** `rawMessage`。这条差异证明服务端是「读完 `personal_token` 之后拒绝这把 token」，而不是「不认识这个请求形状」——所以修法针对的是 token 与区域的归属，不是编码。
  - **未验证的边界**：真实账号的兑换成功路径仍未联调（本仓库测试全部走 mock，探测用的是合成 token）；用户需要用自己的 PAT 实测一次。若换了两个区仍是同样的 400，那这把 PAT 本身已失效或生成在了第三个部署上。

- **[cline-pass] 上游钉选可读性大修：流式帧终于能读出真实服务渠道，匿名贡献者路由全链路标记**
  - **现象**：钉选 deepseek「好像失效」——本机实测（2026-10-23，两个账号）：`cline-pass/deepseek-v4.1-flash-1017` 被网关改指 VMC 匿名贡献者路由，`only: [deepseek]` 被静默忽略（连假渠道也返回 200）；而同一时刻 `cline-pass/deepseek-v4-pro` 的 `only: [deepseek]` 被采纳（`Provider set restricted to: deepseek`）。网关按**模型 id** 分流且随时间翻转，插件无法左右；但插件侧有两个真实缺陷把「失效」放大了。
  - **缺陷一：流式下钉选判定永远 `unresolved`**。网关把路由块放在**流式收尾帧**的 `choices[].delta.provider_metadata.gateway.routing`（内容之后、`[DONE]` 之前），而 `parseRouting` 只读 `message.provider_metadata`——本机 history 里 19 条真实流式记录全部 `unresolved`，`provider` 字段只是钉选回显。改法：同时读 `delta` / `message` / 顶层，并对整块做**深度受限递归搜捕**（对齐 MIT 参考插件 `dsh-clinepass-deepseek` 的 `collectRouting` 行为）；首个非空读取生效。
  - **缺陷二：匿名路由无任何标记**。`openai-compatible-private`（VMC 贡献者回退网，回答可能用于训练、无 ZDR）此前被当成普通渠道芯片，用户甚至把它存成了钉选。改法：
    - 新增共享判定 `isClinePassAnonymousUpstream()`（渠道名 + `private/…-contributor` 解析 slug）；
    - `pinWarnings` 新增两条：钉选**指向**匿名路由（`anonymousUpstream:`）、模型**只发现**匿名路由却钉了别的（`pinLikelyIgnored:`，即「钉了也会被静默忽略」）；
    - 渠道芯片带 `⚠` 与警示色、tooltip 说明；钉选区在「钉了匿名路由」或「该模型只剩匿名路由」时给出警告行；
    - 请求历史与 probe/test 结果新增 `fingerprint` / `anonymous` 字段，strict 未采纳或落在匿名路由时写入 `pinNotAdopted:` / `anonymousServed:` 警告。
  - **第一方指纹**：`RoutingFacts.fingerprint` 只认 `provider_metadata.deepseek.systemFingerprint`（顶层 `system_fingerprint` 是网关每请求现铸的，不算证据）；适配器把最近一次指纹学到模型观察上，测试结果页直接展示。
  - **模型目录**：`cline-pass/deepseek-v4.1-flash-1017` 快照 id 进入内置目录（921600 / 384000，数值转录自参考插件的实测卡片），不再只依赖实时扫描领养——网关对别名与快照的钉选行为不同，用户必须能选到那个刚被探针证明可钉的 id。
  - **手动渠道钉选入口**：探测依赖网关在被不可能的 `only` 钉住时报错列出渠道；当模型被改指匿名路由时探测拿不到任何列表（实测 1017 只剩 `openai-compatible-private` 一枚芯片），此前 UI 上连「钉 deepseek 试试」都做不到。渠道名是**网关级词汇**（任何模型探测到的名字都是合法候选），钉选面板新增手动输入框（联想全模型已发现渠道），输入即可钉、可存、可用「测试」回读验证——这正是参考插件的做法：从不探测渠道列表，按名字钉、按指纹验。
  - **不做的**：不在流中段按路由帧掐断响应（路由帧在内容之后才到，掐不断已交付内容），与参考插件「观察并如实报告、不改写请求」的立场一致。
  - **测试**：`cline-pass-protocol.test.ts` +4 例（delta 帧读取、递归搜捕、指纹/匿名判定、两条新警告）、`cline-pass-adapter.test.ts` +2 例（采纳 + 指纹落库；匿名路由未采纳 + 警告 + 不误标渠道可用）、`cline-pass-routes.test.ts` +1 例（钉匿名路由返回警告）、`cline-pass-section.test.tsx` +1 例（芯片 ⚠ 标记与警告行）。

- **[cline-pass] `only` 之外补上模型能力过滤 `has`：1017 的钉选与渠道探测恢复**
  - **实测结论（本机真实账号，2026-10-24）**：同一个 `cline-pass/deepseek-v4.1-flash-1017`、同一把账号、交替对照两遍：只发 `providerOptions.gateway.only:[deepseek]` 都落 `openai-compatible-private` 且无第一方指纹；追加 `has:[vision,implicit-caching]` 后都落 **`deepseek`**，`canonicalSlug=deepseek/deepseek-v4.1-flash-1017`，并带 `provider_metadata.deepseek.systemFingerprint`。假渠道加 `has` 会正确报错并列出可用渠道，不再被静默兜到匿名路由。
  - **请求链路**：`ClinePassPinSettings` / `PinConfig` / `PinAttempt` 新增 `has`；`injectPrefs` 只把它写进 **Vercel 的 `providerOptions.gateway.has`**，不污染 OpenRouter 的 `provider` 字段。真实流式请求、非流式 Test、逐渠道 Validate、Probe 的 `__probe__` harvest 全部使用同一份过滤配置。
  - **旧设置无缝继承**：1017 在内置目录声明 `gatewayHas:[vision,implicit-caching]`；读取缺少 `has` 的旧钉选时自动补该默认值，**显式保存的空数组仍表示用户主动清空**，其他模型默认完全不变。
  - **可配置**：设置卡的钉选面板新增「能力过滤 (has)」输入框（逗号/空格分隔），保存与临时 Test 都可覆盖；HTTP `/models/pin`、`/models/test` 和 `cline_pass_pin` / `cline_pass_test` 管理工具同步支持；Test 结果回显实际发送的过滤。
  - **集成实测**：用新引擎读取现有旧设置，Probe 从「只有匿名路由」恢复为发现 **18 个渠道**（含 deepseek/fireworks/baseten 等）；Test 返回 `actual=deepseek`、`adherence=adopted`、`anonymous=false`、第一方指纹。
  - **测试**：新增 `test/cline-pass-has.test.ts` 5 例（只写 Vercel 字段、无钉选也可过滤、其他模型不受影响、旧设置继承/显式清空、默认值按模型隔离）；适配器新增真实 body 断言；路由新增持久化断言；设置卡新增 has 编辑/保存用例。另保留 `scripts/probe-cline-pass-has.probe.ts` 作为可重复的本机对照探针（不打印凭据）。

- **[cline-pass] 模型清单只保留内置 + 官方订阅 + 手动添加，完整网关目录改为搜索数据源**
  - **原因**：此前 `catalog/refresh` 在 `exposeCatalog=true` 时把整个网关目录合并进 `catalogModels`，设置页和模型选择器因此铺开几百个模型。当前本机旧设置实测有 **492 条目录行**。
  - **展示与选择器同步收敛**：`catalogModels` 新增 `origin: official | custom | gateway`；旧行没有 origin 时仅 `cline-pass/*` 视为官方订阅，其他旧网关行默认收起。`listedClinePassCatalogModels()` 统一应用到设置页、adapter 的模型广告、hub 与可见性工具；旧 `exposeCatalog` 即使仍为 true 也不再展开全量目录。
  - **不删配置**：旧的目录行、启用列表、隐藏列表、钉选和上下文覆盖都保留，只是不再展示；本次实算 492 行中 472 行收起、20 行保留，另有随包内置表。
  - **刷新只合并官方订阅**：`catalog/refresh` 和管理工具的 refresh 仍拉取完整网关目录，但只写入 `store.catalog()` 作为搜索索引；只有 `recommended-models` / models.dev 的订阅模型进入 `catalogModels` 并标记 `origin: official`。
  - **按需搜索添加**：新增 `GET /cline-pass/api/catalog/search?q=...`（空查询不返回全量，最多 30 条）和 `POST /catalog/add`。添加时写入 `origin: custom`，从隐藏列表移除，并在显式启用列表存在时自动加入启用列表；设置页新增搜索框和紧凑结果行。
  - **兼容清理**：高级设置里移除已经无意义的「展示完整网关目录」开关；配置字段保留以读取旧文件，但不再影响清单。
  - **测试**：路由新增「全量目录不进入清单 + 搜索/添加 + 自动启用」用例；设置卡新增搜索添加用例；高级设置行数断言同步更新。全量 283 文件、4664 通过、0 失败。

- **[cline-pass] 按官方网关校正 `deepseek-v4.1-flash-1017` 的显示名和上下文，不改模型 id**
  - **官方核对**：`recommended-models` 同时包含 `cline-pass/deepseek-v4.1-flash-1017` 和稳定别名；网关模型目录包含 `deepseek/deepseek-v4.1-flash-1017`；真实请求返回 `canonicalSlug=deepseek/deepseek-v4.1-flash-1017`，且在 `only + has` 下 `actual=deepseek`、`adherence=adopted`、有第一方指纹。说明 1017 是有效快照 id，不是探测误写。
  - **真正写错的是内置元数据**：上一版从参考插件转录了 `DeepSeek V4.1 Flash (1017)` / 921600，而当前 Vercel 网关目录公布的是 **`DeepSeek V4.1 Flash 1017` / 1048576**。由于 `resolveModelInfo` 的内置表优先于同步目录，旧内置值覆盖了已经同步到本地的官方 1048576。
  - **修正**：内置显示名去掉括号，`contextWindow` 改为 1048576；模型 id 保持 `cline-pass/deepseek-v4.1-flash-1017` 不变，现有钉选与启用列表无需迁移。`maxTokens` 继续沿用线路既有的 384000 输出预算上限，不把 Vercel 的 `max_tokens` 直接等同于订阅输出上限。
  - **测试**：`cline-pass-plugin.test.ts` 新增 1017 官方显示名和上下文断言，防止内置表再次覆盖错官方值。

- **[cline-pass] 区分订阅模型与 marketplace 模型的计费，避免误扣 credits**
  - **背景**：`catalog/search` 会把整个网关目录（含 `deepseek/…` 这类 marketplace id）当作普通候选；添加后立即启用，而这类 id 按 **Cline Credits** 计费、不占订阅额度，余额不足时上游返回 402。本机实测：添加 `deepseek/deepseek-v4.1-flash-1017` 后余额被扣到 **-$0.04**，同一账号的订阅模型不受影响。
  - **契约**：`ClinePassCatalogSearchItemDto` 新增 `billing: 'subscription' | 'credits'`（`cline-pass/*` 为订阅，其余为 credits）；新增 `ClinePassCatalogAddResultDto`。
  - **服务端**：`POST /catalog/add` 对 credits 模型返回 **409 `credits_billing`**，必须带 `acknowledgeBilling: true` 才写入，返回体带 `billing`。
  - **客户端**：搜索结果逐条显示计费标签；credits 模型第一次点击只展开警告，第二次才提交；`catalogSearchHint` 说明两种计费。
  - **附带**：添加自定义模型时从已扫描目录复制 `name` / `contextWindow` / `maxTokens` / `input` / `efforts`，不再只写 id。
- **[cline-pass] 升级不再丢掉用户已启用的网关模型**
  - 旧目录行没有 `origin`；原先一律按 gateway 收起，已在 `enabledModelIds`、`pins` 或 `contextWindowOverrides` 中的模型会从选择器消失。
  - 读取设置时把这些行提升为 `origin: 'custom'`，其余仍作为隐藏搜索索引保留。
  - **`enabledModelIds` 为 `null`（「不过滤」，即全部已启用）时同样全部视为在用**：这正是本次迁移最主要的那批人——`exposeCatalog` 打开过、但从没动过勾选清单的用户。按空选择处理等于把他们的所有网关行继续收起，与上面这条承诺相反。显式空数组仍是「全部关掉」，不会被读成「不过滤」。
- **[cline-pass] 合并后按审查修掉的四处真实缺陷**
  - **添加的网关模型拿不到真实容量**：`catalog/add` 只从官方订阅扫描里复制元数据，而 marketplace id 只存在于网关目录，于是落到 128k 默认值——对一个 1M 模型低估 8 倍，宿主的补全预留与压缩点跟着全错。网关目录现在连元数据一起返回并写进 `store.catalog().models`（官方扫描同名时以官方为准）；有测试钉住「不先刷新、直接搜索并添加」这条真实路径。
  - **旧宿主配新客户端包会让整张设置卡崩掉**：`has` 是新加的必填 DTO 字段，浏览器按需加载客户端资源、宿主只在启动时加载，于是新包会碰到没有该字段的宿主；直接展开 `undefined` 会在渲染期抛错并卸载整个设置页。三处读取都改成缺省为空列表。
  - **状态轮询会清掉半途输入的 `has`**：`projectModels` 每次都给新数组，按数组身份重设输入框等于每 60 秒把 `vision, ` 改回 `vision`。改为按值重设，并加测试钉住「保存钉选（无关动作）之后半途输入仍在」。
  - **`has` 没有长度上限**：它会被复制进每个请求体，与已经受限的 `upstreams` 不同，原实现接受任意长度。新增 `MAX_GATEWAY_HAS`（16 条）与 `MAX_GATEWAY_HAS_LENGTH`（64 字符），读取与上线两处各夹一次。
  - 另修：`cline_pass_status` 的 `catalogCount` 报的是搜索索引规模（本机 492）而不是可选模型数，与 HTTP 状态接口口径不一，现两者一致。
- **[cline-pass] 其他修复**
  - Probe 的 `__probe__` 被网关忽略并返回 200 时，从响应 routing 学习实际渠道，而不是报告「没有渠道」。
  - routing / fingerprint 的递归搜捕增加节点预算（4000），异常 payload 不再是无界遍历。
  - 钉选失败且带能力过滤时，错误信息指出 `has` 并提示清空以放宽路由。
  - 移除已失效的 `exposeCatalog` 客户端字段、locale 文案与 status DTO 字段（配置文件字段仍读取以兼容旧版本）。
  - 补充 catalog 迁移、计费确认与搜索/添加测试。
- **[claude] 按官方文档修正 Opus 5 关闭思考和 Sonnet 4.5 标准上下文窗口**
  - **Opus 5**：官方 thinking 故障表允许 `high` 及更低档位发送 `thinking: { type: 'disabled' }`。目录中的 `canDisableThinking` 改为 `true`，`mid-convo` 分支在该请求下返回不带 effort 的 `disabled`，并不再抬高 `max_tokens`；其它 `mid-convo` 模型仍保持 adaptive 与 block binding。同步移除 `pi-ai@1.3.0` 已失效的 Haiku 5.5 测试例外，Claude 相关 **144/144** 用例通过。
  - **Sonnet 4.5**：官方上下文表给出的标准窗口为 **200K**，1M 属于另一项 beta 能力，而本适配器没有请求该能力。`claude-sonnet-4-5` 与 `claude-sonnet-4-5-20250929` 的默认窗口均由 1M 改为 **200K**，保留用户显式覆盖通道。
  - **验证**：字段级参考比较全部一致，全量 **282 文件通过 / 2 skipped，4651 passed / 8 skipped / 0 failed**；三工程强制类型检查、构建、`npm ci --dry-run` 与打包通过。
- **[agent-preset] 修复 DSH 0.2.1-rc.3 下 dispatch 新建会话报 `tool-subagent-list-agents: never started`**
  - **根因**：Harness 提交 `4df09d37d5` 删除 `@deepseek-ai/dsh-tool-subagent-control/list-agents` 导出，改由主入口统一注册 `list_agents`；本插件的 `dispatch` 仍保留旧的独立行，预设挂载因此失败，创建会话时报 `agent-preset/invalid`。
  - **改法**：`resolveDispatchPreset` 按实际导出是否存在决定行集合——旧导出存在时原样保留，缺失时删除 `tool-subagent-list-agents`，主控制行和其它委派工具不变；`packageInstalled` 的回退探测同步改为检查精确的 `exports` 子路径，避免把“包存在”误判成“旧导出存在”。旧世代行为不变。
  - **验证**：新增 2 个回归用例，均在修复前失败、修复后通过；预设相关 **69/69** 通过，三工程强制类型检查和构建通过。真实本地 `0.2.1-rc.3-22ddee3` 下新建 `dispatch` 会话成功，未再出现 `agent-preset/invalid` 或 `never started`。最终全量套件为 **4651 passed / 8 skipped / 0 failed**。
- **[harness] 新增 DSH 0.2.1-rc.3 支持，并补齐旧世代的客户端类型兼容**
  - **基线**：18 个直接 DSH `devDependencies` 提升到 `^0.2.1-rc.3`，对应 peer 联合范围追加同项，npm 与 pnpm 锁文件同步更新；0.1.2-alpha.5 以来的旧范围全部保留。`rc.3` 对插件导入面的变化集中在 Conversation View 与右侧指南卡片的固定 / More 菜单，以及草稿初始化的追加模式；现有插槽、`setDraft`、LLM / 工具 / 设置 / WebServer 等接口无破坏变化，因此不新增版本分支，也不改变任何供应线路的请求行为。
  - **旧世代类型桥**：`src/index.ts` 用本地结构类型表示 volatile 配置，避免直接依赖 Cordis 4.0.2 尚未导出的 `Volatile`；`minimax-code/commands-contract.ts` 在既有命令类型边界补充 `label` / `icon` / `SelectOptionGroup` 的兼容形状；进展更新设置改用本地 `ConfigForm` / `ConfigFormSnapshot` 结构类型，旧版没有 `configForms` 服务时仍按原逻辑降级，新版仍使用真实服务。以上均为类型适配，无运行时协议变化。
  - **验证**：`rc.3` 三工程强制类型检查、构建、`npm ci --dry-run` 与打包通过，全量 **282 文件通过 / 2 skipped，4649 passed / 8 skipped / 0 failed**；精确 `rc.2` 隔离房间结果完全相同。`0.1.5-rc.1` 隔离房间强制类型检查通过，其余可运行套件 **281 文件通过 / 2 skipped，4644 passed / 9 skipped / 0 failed**；唯一不能加载的是该世代没有 `@deepseek-ai/dsh-ptc-runtime` 的 `subagent-model-authorization-ptc.test.ts`，与既有世代限定约定一致。
  - **实机**：用 npm 发布的 `@deepseek-ai/dsh@0.2.1-rc.3` 在隔离 `DSH_HOME` 安装本次 tarball，启动无条目激活警告；插件管理页显示 1 个组件运行中，设置页确认版本为 `0.2.1-rc.3`，12 条订阅线路与进展更新设置均正常渲染。未使用真实订阅凭据或发起模型请求。

## 0.38.1 - 2026-10-24
- **[kimi-code] 请求体上限改成按模型分档：1M 档 8 MiB、256K 档 2 MiB（`DSH_KIMI_CODE_MAX_BODY_BYTES` 仍是全局强制覆盖）**
  - **现象**：1M 上下文档位（`k3` / `k3.1-pro` / `k3.1-pro-highspeed` / `kimi-for-coding`）的会话把中文正文写到 3–4 MB 就被本线路的本地字节守卫拒绝，请求根本没发出去；宿主压缩也救不回来——压缩请求自己同样超过那个上限，于是长会话表现为「压缩一次后仍然失败」，而服务端从未拒绝过这个体积。
  - **根因**：这条线路对**所有**模型套用同一个 `MAX_MESSAGE_BODY_BYTES`（2,097,152）。该数字来自官方错误参考里的通用示例（`total message size N exceeds limit 2097152`），**从未针对 1M 上下文档位实测**；而 1M 窗口的正文按英文约 4 MB、按密集中文约 4.5 MB，2 MB 必然先到。官方 `kimi-cli` 全仓库没有字节守卫，说明这个上限至少不是客户端必需的。
  - **改法（分档）**：`model-catalog.ts` 的 `KimiCodeCatalogModel` 新增必填字段 `maxRequestBodyBytes`：`k3` / `k3.1-pro` / `k3.1-pro-highspeed` / `kimi-for-coding` = **8 MiB（8,388,608）**，`k3-256k` / `kimi-for-coding-highspeed` = **2 MiB（2,097,152，保持原值）**。8 MiB 的依据是「1M 窗口的正文大小」：一个 1M token 的请求体按英文约 4 MB、按密集中文约 4.5 MB，8 MiB 留出近一倍余量，所以**字节上限不会成为 1M 会话的实际瓶颈**；真正先到的是模型自身的 token 窗口——服务端回 `Your request exceeded model token limit`，该措辞已被 `common/context-overflow.ts` 归一到 `CONTEXT_WINDOW_EXCEEDED`，压缩与重试照旧生效。8 MiB 仍是**待实测的上界**，不是文档写明的网关上限。
  - **改法（代码）**：`types.ts` 新增 `LONG_CONTEXT_MESSAGE_BODY_BYTES`（8 × 1024 × 1024，常量定义在 `model-catalog.ts`、由 `types.ts` 重新导出，避免 ESM 循环）与 `maxRequestBodyBytesFor(model, env)`，优先级为 **env → `model.maxRequestBodyBytes` → `DEFAULT_MAX_MESSAGE_BODY_BYTES`**（注册表不认识的 id 走最保守的 2 MiB）；`maxMessageBodyBytes(env)` 与其语义**原样保留**（无模型上下文的调用方仍拿 2 MiB）。`mapper.ts` 的 `assertRequestBodyFits(body, carriesVideo = false, context?, limit?)` 新增可选 `limit`，拒绝文案引用生效上限，不传时逐字节等于旧行为。`adapter.ts` 的 `bodyLimit` 改为 `carriesVideo ? MAX_VIDEO_MESSAGE_BODY_BYTES : maxRequestBodyBytesFor(<该模型的注册表行>, process.env)`，并把这个 `bodyLimit` **显式传给两处** `assertRequestBodyFits`——此前这两处各自又算一遍上限，模型档位根本到不了守卫。注册表行按 id 从 `model-catalog.ts` 取，而不是直接用线上 `/v1/models` 的条目：线上目录只报能力、从不报字节额度。
  - **改法（env）**：`DSH_KIMI_CODE_MAX_BODY_BYTES` 仍是**全局强制覆盖、优先级最高**；空串、非有限、`0`、负数一律回落到**该模型的默认值**而不是关闭守卫（合法值会 floor，前后空格容忍）。视频档 `MAX_VIDEO_MESSAGE_BODY_BYTES`（64 MiB）不受影响。
  - **测试**：新增 `test/kimi-code-body-limit-per-model.test.ts`（16 例）——六个条目的 `maxRequestBodyBytes` 逐一切值（8 MiB ×4 / 2 MiB ×2）、8 MiB 对两种 1M 正文密度都留有余量、resolver 的三级优先级（env 双向覆盖、模型行、未知 id 回落 2 MiB、小数 floor、空白容忍）、非法值（`''`、纯空白、`abc`、`0`、`-1`、`-2097152`、`NaN`、`huge`）回落到模型默认值而不关守卫、端到端 3.5 MB 在 `k3.1-pro` 上**能发出**（fetch 调用 1 次）而在 `k3-256k` 上被拒（fetch 0 次、文案含 `2097152`、码为 `CONTEXT_WINDOW_EXCEEDED`）、4.5 MB 能发、8.5 MB 被拒且文案含 `8388608`、env 强制把 1M 档按回 2 MiB、env 拼错仍拒、13 MB 视频照旧走 64 MiB 档、以及 `assertRequestBodyFits(body)` 无参调用仍按 2 MiB 抛错。另修正两处**依赖旧的全局 2 MB**的既有用例（**没有删任何断言**）：`kimi-code-capacity.test.ts` 的「2.1 MB 请求本地即拒」与 `kimi-code-adapter.test.ts` 的「不做没做过的省略」改跑 `k3-256k`——那两处的体积仍在该档 2 MB 之上，测的行为（本地拒绝、码、文案、fetch 零调用）一条未减。
  - **验证**：`npm run typecheck` 三工程 0 错误（退出码 0）；`npx vitest run test/kimi-code**` 34 文件 / 512 例全绿；全量 `npm test` 282 文件通过 / 2 skipped、4649 passed / 8 skipped / 0 failed；`npm run build` 通过。
  - **文档**：README 的 Kimi Code 小节把「请求体超 2 MB 本地即拒绝」改写成「按模型分档：1M 档 8 MiB / 256K 档 2 MiB」，写明 8 MiB 是待实测上界与该口径的推导、env 仍为全局覆盖且非法值回落，「上下文窗口」段落与错误处理总表里的 2 MB 措辞同步更新，并注明 `DSH_KIMI_CODE_BYTES_PER_TOKEN` 的折算基准**刻意仍是不随模型变动的 2 MiB**。
  - **已知边界**：`DSH_KIMI_CODE_BYTES_PER_TOKEN` 的窗口折算仍以那个与模型无关的 2 MiB（设了 env 则取 env）为基准，不跟随按模型档位——它是可选的提前压缩开关而不是守卫，本次刻意不动；不想提前压缩时不设该变量即可（默认就是不设）。

## 0.38.0 - 2026-10-24
- **[kimi-code] 新增 K3.1 Pro 系列（与其它模型同一 OpenAI 兼容 chat completions）、只支持思考的档位、以及缓存写入这个计费项**
  - **现象**：`k3.1-pro` / `k3.1-pro-highspeed` 不在模型目录、设置卡与能力表里；「默认思考档位」永远列着 `low` / `high` / `max` 与「关闭思考」，而 K3.1 Pro 根本关不掉（服务端 400）；缓存区块只有命中率、命中 / 新处理 / 输出 tokens 与请求数，**写入**这个独立计费项一个数字都没有，看不出 5m / 1h 两档各写了多少。
  - **模型目录**：两条新条目按官方型号表写入（`k3.1-pro` 默认 256K、可覆盖到 1M；`k3.1-pro-highspeed` 1M），含 `thinkingType: 'only'`、`defaultReasoningEffort: 'max'` 与 `quotaMultiplier: null`（官方未公布相对倍率，卡片显示「未公布」而不是猜成 1×）。**协议不新增分支**：本线路对全部模型只走 OpenAI 兼容 chat completions（与官方 agent 的 `type = "kimi"` 一致），因此 K3.1 Pro 的请求照常发往 `/v1/chat/completions`，视频输入按型号表声明可用。
  - **thinking-only**：`types.ts` 增 `thinkingTypeFor` / `defaultReasoningEffortFor` / `coerceThinkingEffort`，`reasoningEffortsFor` 对 `only` 行剔除 `none`；`adapter.ts` 在构建 body 之前加一道闸门（THE THINKING GATE）：被禁的 `none` 抬到模型默认档并通过 `recordThinkingCoercion` 记录（`KIMI_CODE_THINKING_COERCED` 警告），而不是让整轮失败。
  - **缓存写入**：总量读 `usage.prompt_tokens_details.cache_write_tokens`（chat）与 `cache_creation_input_tokens`（Anthropic），5m / 1h 分档读 `Msh-Usage-Cache-Write-Tokens-5m/-1h` 响应头；`KimiCodeCacheStatsDto` 的 `cacheWriteTokens` / `cacheWrite5mTokens` / `cacheWrite1hTokens` 由 `routes.ts` 填真值（原 `cacheWriteTokensNote: 'always-zero-on-this-route'` 占位删除）。chat wire 的新处理量改为 `total − cached − written`（三者互斥），Anthropic 的 `input_tokens` 仍不减——它本身不含缓存。
  - **改法（客户端）**：新增 `src/client/kimi-code/labels.ts`——`wireLabel`、`effortLadder`（读模型声明的档位，`thinkingType === 'only'` 时剔除 `none`）、`canDisableThinking`、`effortOptions`（取已勾选模型的并集；「关闭思考」是开关不是档位，任一勾选模型允许它就保留），两张卡片都从这里取标签。档位下拉改由 `effortOptions` 驱动；存着的档位若所有勾选模型都不接受，仍保留该选项并标注「当前勾选的模型不接受」。只支持思考的模型在档位旁给一句说明（含模型名与 400），能力表新增「只支持思考」标记与脚注。缓存区块新增一行 `缓存写入 = 总量 · 5 分钟档 · 1 小时档`，**0 也照实显示**（空白会被读成「没有测量」）。
  - **改法（三语）**：`kimi-code/locales.ts`（zh + en）与 `locales-ru/kimi-code.ts` 同步新增 `capThinkingOnly` / `capEfforts` / `capThinkingOnlyFootnote` / `effortThinkingOnlyNote` / `effortNotOffered` / `quotaUnknown` / `cacheWrite` / `cacheWrite5m` / `cacheWrite1h` / `cacheWriteHint` / `unknownMetric`，并按官方口径重写 `cacheTtlHint`、`cacheTtlDefault`、`defaultReasoningEffortHint`；俄语包键集由 `Record<KimiCodeLocaleKey, string>` 在编译期强制，缺一个键 `tsc` 就红。
  - **测试**：新增 `test/kimi-code-k31.test.ts`（17 例：两条条目的全部字段、thinking-only 语义、双值 wire 与视频按声明保留、卡片契约字段）、`test/kimi-code-k31-card-ui.test.tsx`（8 例）、`test/kimi-code-effort-ladder.test.ts`（6 例）与 `test/kimi-code-cache-write.test.ts`（9 例：chat wire 的 usage 三分解、Anthropic 不减、响应头分档、以及 thinking 闸门在 chat / Anthropic 两条 wire 上的行为）；`test/kimi-code-capability-ui.test.tsx` 补「未公布倍率」与「只支持思考 + 400 脚注」两例。
  - **验证**：`npm run typecheck` 三工程 0 错误；全量 `npm test` 281 文件通过 / 2 skipped，4633 passed / 8 skipped / 0 failed（删掉的用例全部只属于已撤除的 Responses 分支）。
  - **文档**：README 的线路总览把 Kimi 的协议列改为「OpenAI 兼容 Chat Completions（可选 Anthropic Messages）」，模型目录由四款改为六款，补缓存写入那一行、倍率表里的两个「未公布」，并明确「本线路对全部模型使用 OpenAI 兼容 chat completions（与官方 agent 的 `type = "kimi"` 一致）」、视频清单加入 `k3.1-pro`，以及设置步骤里「默认思考档位跟随模型声明」。
- **[codex] 服务器上也能登录：设备码登录（设备授权流），不再需要 localhost 回调**
  - **为什么**：浏览器登录把授权码重定向到**写死的** `http://localhost:1455/auth/callback`（这是 OpenAI OAuth 客户端注册的一部分，改不了）。在服务器/无头主机上没有人监听这个端口；而 HTTPS 页面连 `http://localhost` 本身就被混合内容策略挡掉。所以这条线路在服务器上唯一能走完的是设备码授权——和 Codex CLI 用的是同一个授权。
  - **协议（对着 auth.openai.com 实测）**：`POST /api/accounts/deviceauth/usercode`（JSON `{client_id}`）拿 `{device_auth_id, user_code, interval, expires_at}`（`interval` 是**字符串** `"5"`，`expires_at` 是 ISO）；用户在 `https://auth.openai.com/codex/device` 输入代码后轮询 `POST /api/accounts/deviceauth/token`（`{device_auth_id, user_code}`）——`403`/`404`（以及 `200`/`400` 的 body 里 status 说 pending）表示“还没确认”，`200` 给 `{authorization_code, code_verifier}`；其余状态码一律按失败处理，body 长得像 pending 不再压过 `401`/`429`/`500`（否则一个无效 user code 会被重试到 deadline，把错误藏 15 分钟，而不是立刻报出来）；最后在普通令牌端点用 `grant_type=authorization_code` + `code_verifier` + `redirect_uri=https://auth.openai.com/deviceauth/callback` 换令牌。换回来的凭据形状与回调流一致，因此**走原来的号池写入路径，一行没改**。
  - **节拍与边界**：两次轮询之间按授权给的 `interval` 等待（首次轮询也先等一个间隔）；单次等待不超过剩余时间；到 `expires_at` 就停，且**在/过后截止时刻到达的授权一律拒绝**（`login-expired`），因为上游过期的授权换出来的不是登录。`interval` 两头都夹：下界 1 秒，上界是授权剩余寿命（防止 `"3600"` 这种值睡过截止时刻）。下界只对**小数**有意义——`0`、负数与解析不出的值早在 `parseGrantInterval` 里换成了 5 秒默认值，所以常量注释与旧版本的 CHANGELOG 描述的那条「`"0"` 会被 1 秒兜住」的路径并不存在（行为一直是对的，错的是描述）。拿不到 `interval` 时用默认 5 秒，拿不到 `expires_at` 时用默认 15 分钟。`usercode` 与 `user_code` 两种拼写都接受。
  - **失败与取消**：`403`/`404` 之外的非 2xx 是**终止**错误，消息里带状态码与上游的错误码，不会一直重试；200 但没有 `access_token` 的令牌响应直接判失败，绝不落库成账号。用户点取消即 abort 轮询与在途请求，号池里不会留下任何东西：**落库路径在写入前最后一刻再查一次取消**（`persistCredentials` 拿 signal），并在确认应答与兑换之间再查一次——否则取消正好落在「令牌 200 已在手、账号还没写」这个窗口里时，宿主已经答了 `{cancelled:true}`、也发布了 `cancelled`，号池却会悄悄多一个账号。
  - **界面**：号池卡的登录行现在三个按钮，顺序不变地插在中间——`[Add account]`（原浏览器 OAuth，未改动）、`[Add account with device code]`（新增）、`[Import the local Codex CLI sign-in]`（原有，未改动）。点第三个打开面板：等宽字体的代码块、指向 `https://auth.openai.com/codex/device` 的链接、`等待确认… 剩余 14:32` 的倒计时（每秒走；剩余量按宿主给的 `expiresAt - now` 算，再用浏览器自己的流逝时间递减，所以远程宿主与本机时钟差几小时也不会画出错的倒计时）、以及 Cancel。代码与链接各带一个**同一个组件**画出来的图标复制按钮（同一个 class，因此尺寸一致，22×22，与文字基线对齐；同一个 tooltip「复制到剪贴板」）：点一下复制对应的值（代码会把空白全部去掉，粘到上游页面才不会被拒），图标换成勾号 1.5 秒后复原；`navigator.clipboard` 不存在或被拒时静默退出，值仍在屏幕上，面板不会崩。成功即关闭面板并把新账号读回号池；确认失败时面板**保持打开**并把错误写在代码下面，用户仍看得见那段代码。
  - **并发与关闭（评审后修正）**：登录槽位现在在**第一个 `await` 之前同步占住**（`startPending` 标志，两种流派共用 `beginStart()`）：原先占位检查在 `await requestDeviceGrant()` 之前、赋值在之后，两次点击都能过检查，第二个覆盖第一个，**第一个流程的 `AbortController` 从此不可达**——Cancel 只 abort 第二个，第一个继续每 5 秒打 `/deviceauth/token` 直到授权寿命耗尽（约 15 分钟）。设备码按钮同时改成 `disabled={busy !== null}`（原先 `busy !== 'device-login'`，等于在它自己的请求在飞时可点）。终态失败后宿主已无活跃登录、卡片也清了 id，此时 Cancel 不再空转，而是当「关掉面板」用（`setDeviceLogin(null); setDeviceError(null)`），否则过期代码只能靠再开一次登录顶掉。
  - **不写日志的字段**：`code_verifier`、`device_auth_id`、`user_code`、令牌值一律不进日志（本线路的 OAuth 日志根本没有 secret 名单表，所以这里只记「登录开始/完成」这类事实，不记可以兑换登录的东西）。共享给界面的 DTO 里也只带 `user_code`/页面/截止时刻/宿主当前时间（`now`）——`device_auth_id` 与 verifier 不离开宿主。轮询节拍（`interval`）不进 DTO：它由宿主自己用，客户端倒计时只吃 `expiresAt`/`now`，一个没人读的字段只是给下一个人留的误会。
  - **测试**：`test/codex-device-login.test.ts` 16 例（假 fetch + 假时钟，无真实网络）：usercode→pending→pending→grant→token→账号入池（含请求体、`redirect_uri`、`code_verifier` 逐字校验）、`usercode` 别名、pending 后终止错误（带状态码与错误码、且之后不再轮询）、截止时刻到点停止且不轮询、截止时刻之后到达的授权被拒、取消后不再轮询且不写账号、200 无 `access_token` 判失败且不落库、`interval` 缺失回落默认值、`interval` 下界 1 秒、`interval` 超过寿命被夹到剩余时间、并发登录被拒（两种流互相排他）、日志不含四个敏感值；评审后补的四条钉住原来的假绿：**取消能打断在飞请求**（fetch 永不自行 resolve、只听 `init.signal`，断言请求被 abort 且存储为空——旧的替身立刻 resolve 且不看 signal，删掉整个 `AbortController` 套件仍然全绿）、**真正并发 start**（两个 start 都不 await，只有一个拿到授权、只发一次 usercode）、**令牌 200 之后写入之前取消**（在 `json()` 里取消，断言号池里没有账号、宿主答的是 `cancelled`）、**overlapping start 时浏览器流也被拒**、**`401` 带 `status:"pending"` 的 body 立刻判失败**（只轮询一次、不兑换、错误码读的是 body 里那个 `invalid_grant` 而不是状态词）。`test/codex-device-ui.test.tsx` 14 例：面板画出代码/链接/倒计时并在 61 秒后减少一分钟、确认后关闭并重读状态、失败时面板保持打开且错误可见、面板内 Cancel 走一次共享的取消路由、宿主发不出代码时错误进卡片错误条；复制代码进剪贴板且去掉空白、复制链接进剪贴板、两个图标按钮的 class 与 tooltip 完全相同、复制后面板不关且不会二次请求代码、勾号 1.5 秒后复原（两个按钮互不干扰）、没有 `navigator.clipboard` 时静默不崩。另加三条：**终态失败后 Cancel 仍然有作用**（关掉面板，且不发取消请求——旧代码在这里 `return`，面板只能靠再开一次登录顶掉）、**设备码按钮在自己的请求在飞时不可点**（只发一次 start）、**宿主时钟偏一小时时倒计时仍然是 14:5x**。`test/codex-local-signin-ui.test.tsx` 跟着改成三按钮布局（顺序断言）。
  - **验证（rebase 到 0.37.0 之后重跑）**：`npm run typecheck` 三工程 0 错误；全量 `npm test`（`LANG=C.UTF-8`）281 文件：4613 passed / 16 skipped / 0 failed；同一份套件在干净的 `upstream/master`（`bade32e`）上是 4581 passed / 16 skipped / 0 failed（本轮另有一条 `command-code-oauth` 的 `ECONNRESET` 抖动，单独跑 13/13 通过）——多出的 31 例就是本改动新增的测试。本机 `ru_RU` 会让 `Intl` 格式化成另一种写法、不做 `LANG=C.UTF-8` 时有约 6 例台账式失败，与环境有关、与本改动无关；`npm run build` 通过，`lib/client.js` 与 `lib/index.js` 均含设备码字符串与路由。
## 0.37.0 - 2026-10-23
- **[progress-updates] 进展更新补上「开局」与「收尾」两条硬要求**
  - **现象**：任务开始和结束都没有进展条目，整场只在被催到的时候冒出两三条；面板看着像「只有出结论才有动静」。
  - **根因**：整条链路只折叠模型显式调用 `progress_update` 的事件（`projection.apply` 对其它名字的 `tool/call`、`tool/ptc-dispatch` 原样返回），没有任何从工具活动自动推导的路径；而模型侧唯一的正向纠偏是「8 轮催促」，它在 `tools/post-execute` 上从 0 数到 8 才响，结构上不可能在 t=0 触发；收尾时模型输出的是最终答复正文而不是工具调用，`post-execute` 不触发，于是也没有收口那一条。实测本会话日志：三条进展分别紧跟三次催促（seq 86→94、160→168、252→260），首条出现在第 8 轮之后，`turn/end`（seq 347）之前的 87 个事件里一条都没有。
  - **改法**：`prompt.ts` 的引导词把「开局（第一批工具调用之前）」与「收尾（最终答复之前）」提成两条硬要求，原来的「任务早期」条目降级为「计划真的变了才补」；`tool.ts` 的工具描述在首句后同步一句书挡要求——描述是模型每次调用都会读到、离调用最近的一段文本。催促阈值不动默认值（仍是 8，`NUDGE_THRESHOLD` 是测试守着的冻结契约），本机在 profile 配置里设成 4。
  - **验证**：`npm run typecheck` 三工程 0 错误；全量 `npm test` 277 文件 / 4586 passed / 8 skipped / 0 failed（工具描述的子串断言一条没改）；`npm run build` 通过，`lib/index.js` 里能搜到新文案。
  - **留档**：结构层面的锚点（`agent/pre-step` 做开局、`agent/turn-stopping` + `steer` 做收尾）这次刻意没做，纯文本仍是软约束，模型可以不照做。
- **[progress-updates] 提示词整段转英文，并新增「输出语言」设置（auto / 中文 / English）**
  - **现象**：进展更新的系统提示词是中文的，而工具描述本来就是英文——同一件事两套语言；用户也无法指定进展本身用哪种语言写。
  - **改法（提示词）**：`prompt.ts` 的 `PROGRESS_GUIDANCE` 整段换成英文，与工具描述统一措辞。新增 `ProgressUpdateLanguage = 'auto' | 'zh' | 'en'` 与 `PROGRESS_LANGUAGE_DIRECTIVES`：把「标题与正文用哪种语言写」做成一句追加在引导词末尾的指令——`auto` 跟随对话语言（日、俄等其它语言自动跟随），`zh`/`en` 明确压过对话语言。**「指令用英文」与「输出用中文」是两件互不影响的事**，这正是把语言单独拆成一个开关的原因。
  - **改法（设置）**：宿主 `Config` 新增 `progressUpdatesLanguage`（`z.union([z.const('auto'), z.const('zh'), z.const('en')])` + `default('auto')` + `volatile()`，与另两个字段同一套：保存即生效、不重挂插件行）；`resolveProgressUpdatesSettings` 用白名单校验，配置里写了个不认识的字符串等于没写（退回 auto），而不是把它原样拼进提示词。设置页从三行变四行，第三行是原生 `<select>`（`data-dsh-part="settings-language"`），三个选项就是 schema 的三个取值；中/英/俄三份字典同时补齐（俄语里语言名用 Китайский，因为 `russian-locale.test.tsx` 明令俄语包里不许出现 CJK）。
  - **测试**：`progress-updates-apply` 新增「语言指令追加在引导词末尾」（含活引用就地换值，单实例守卫下读一次卸一次）与「未知取值退回 auto」；`live-ref-and-route` 补 schema 默认值；`progress-updates-client` 新增「下拉写的是 progressUpdatesLanguage，选项就是三个取值」，行数断言 3→4，控件禁用态补一条；中文断言同步换成英文。9 个进展更新测试文件 150 例全绿。
  - **验证**：`npm run typecheck` 三工程 0 错误；全量 `npm test` 277 文件 / 4590 passed / 8 skipped / 0 failed；`npm run build` 通过。
- **[opendesign] 额度卡终于有进度条了：吃的是控制台同源的 Design Plan 窗口（5 小时 / 7 天），不是钱包余额**
  - **现象**：OpenDesign 线路的卡与设置页只有金额（「可用余额 $1.50」），没有任何百分比进度条；而 OpenDesign 控制台的计费卡明明画着「Design Plan · 5 小时额度 剩余 90%」「7 天额度 剩余 81%」两条带重置倒计时的进度条。
  - **根因（两层）**：一是**读错了面**。插件一直只读 `/billing/summary` 与 `/wallet/balance`——前者给套餐档位与「还剩多少 credits」，后者给钱包余额，**两者都没有「这一期一共给了多少」**，所以「已用/总量」这个分母根本不存在，代码里那句「本卡不发明一个总数去除」是对的。二是**真源在另一个端点**：从控制台 SPA 的 bundle 反查出 `GET {amr}/workspaces/{workspaceId}/billing/coding-plan-usage`（带 `x-vela-workspace-id`），返回 `{ tier, eligible, windows: [{ policyId, durationSeconds, remainingCredits, limitCredits, resetsAt }] }`；控制台自己的过滤逻辑是 `durationSeconds === 604800`（7 天）加 go 档的 `18000`（5 小时），百分比就是 `remainingCredits / limitCredits`。该路径实测存在（未鉴权 401；此前猜的 `/billing/windows`、`/billing/coding-plan`、`/billing/preflight` 全是 404），工作区 id 来自 `GET {amr}/workspaces`。
  - **改法（宿主）**：新增 `fetchWorkspaceId()` 与 `fetchCodingPlanUsage()`（绝不 throw，非 200 把 `HTTP <status>: <code|message>` 作为数据返回，`coding_plan_configuration_unavailable` 原样透传；窗口解析严格——`policyId` 非空、`durationSeconds` 正整数、`limitCredits > 0`、两个金额都是整数字符串、`resetsAt` 为 null 或可解析 ISO，**不合格的窗口丢弃而不是补**）。`/usage` 变成三路并行（钱包 / 账单 / 额度窗口），工作区 id **每个请求只解析一次**并复用（失败也复用、不重试，两个账号实测只发 1 次 `/workspaces`，避免每个账号各撞一次同一个 401）。DTO 新增 `OpenDesignCodingPlanDto` 与 `OpenDesignUsageAccountDto.codingPlan`（失败也带 `error`，因为「空列表」与「这条线路没有窗口」是两句话）。看板缩放器把这批窗口变成 `line-card` 的普通 `quota.windows`：`usedPercent = (limit − remaining)/limit`、`windowMinutes = durationSeconds/60`、`label` 留空让卡片自己按分钟说「5 小时 / 7 天」，`credits` 继续只放钱包余额。
  - **改法（界面）**：设置页每个窗口一行——名称 + 「已用 x% · 剩余 y%」+ `role="progressbar"` 进度条 + 「{时间} 重置」；读不到或该工作区未配置时只写一句弱化说明，绝不画 0% 的假条。输入框徽标在有窗口时显示最窄窗口的「剩余 90%」并带一条细进度条，tooltip 列出所有窗口；没有窗口则逐字退回原来的 `$余额`（其他线路的徽标 DOM 有专门用例守着，一个节点都没变）。看板卡复用既有窗口行，自动得到「5 小时 / 7 天」两行、两条 meter、百分比与倒计时。
  - **一次被推翻的口径（留档）**：中途曾按「累计消耗占比 = 已消耗 ÷（已消耗 + 剩余）」做过一版，用户指出套餐本身有独立额度后废弃——那条式的分母会随充值漂移，且与「本期用了多少」不是同一件事。全部改动已回退，最终口径只有一套：窗口的 `limit − remaining`。
  - **测试**：`test/opendesign-routes.test.ts` 31 例（workspace 解析的数组/包装/无 id/401、窗口读取的两窗口与坏窗口丢弃、拒绝码作为数据、每请求只解析一次工作区、钱包在额度读取失败时不丢）、`test/widget-board-lines.test.ts` 57 例（两窗口 → 300/10080 分钟、已用 10/19%、`resetsAt` 毫秒、`label` 为空、钱包仍在；读不到时 windows 为空且原因进 error）、`test/opendesign-section.test.tsx` 17 例与 `test/composer-quota-badge.test.tsx` 10 例（每窗口一条 bar 与 aria 值、失败/未配置不画条、徽标有窗口显示剩余%、无窗口退回余额且零新节点）。
  - **验证（含实机结论）**：`npm run typecheck` 三工程 0 错误；全量 `npm test` 277 文件通过 / 2 skipped、4578 passed / 8 skipped / 0 failed；`npm run build` 通过。
    **实机 2026-10-22（真实 Go 账号，三次重启逐步定位）**：① 首版拿 `/workspaces` 列表找不到 id → 改成「先 `/workspaces/current` 再列表兜底」，实机确认 `activeWorkspaceId` 能解析；② 解析通了以后 coding-plan 端点回 `HTTP 401: unauthenticated`；③ 按序轮试三种凭据形状（`Bearer vela_ctrl_…` / `Bearer sk-amr-…` / `x-api-key: sk-amr-…`）**全部 401**。
    **结论**：该端点只认控制台浏览器会话，插件持有的 key 一律不放行；官方 CLI 能读到同样窗口是用它自己的 `vela login` 会话。因此设置页把这种情况与「工作区未配置」分开，显示「额度窗口仅在 OpenDesign 控制台可见」；看板卡只写一句原因、不画 0% 假条。读取路径保留（上游哪天放开 key 或换到有会话能力的调用方即自动生效），失败时的 error 会带尝试记录，便于日后一眼判断。
- **[proxy] 代理不再劫持回环与本机网关，Linux 也能自动发现系统代理；代理卡文案改成“全部供应线路”**
  - **现象**：把某条线路的 baseURL 指向本机网关（例如本地转发在 `http://127.0.0.1:9090`）时，请求会被塞进系统代理——`ProxyAgent` 只认一个 `dispatcher`，既不看 `NO_PROXY` 也不对回环地址做豁免，而本机代理工具（Clash/Mihomo）通常用 fake-ip DNS 拒掉或转回自己，于是出现“直接 curl 通、插件一路 400 / ECONNREFUSED”。同一处还有第二个洞：`auto` 模式在 Linux 上完全不探测，`detectSystemProxy` 只有 win32（注册表）与 darwin（`scutil`）两个分支，Linux 用户桌面配了系统代理也永远读到 `null`，只能靠环境变量。
  - **改法（旁路）**：`createFetch` 解析出活动代理后先过一遍旁路判定——`isLoopbackHostname`（整个 `127.0.0.0/8`、`::1`、`localhost`、`*.localhost`）无条件直连；再按标准语义匹配 `NO_PROXY`/`no_proxy`（`*`、精确主机、域名后缀、`host:port`，不支持 CIDR）。列表与代理同源读取：进程环境变量优先、其次 `$DSH_HOME/.env`，`ProxyManager.getNoProxyList()` 与系统代理共用 5 秒 TTL，读取抛错一律当作“没有列表”——不会反向把代理从所有线路上摘掉。旁路命中走 `baseFetch`，与“没有代理”是同一条路径，流式、超时与诊断包裹都不受影响。
  - **改法（Linux）**：`detectSystemProxy` 新增 `platform === 'linux'` 分支，`parseLinuxSystemProxy` 读 GNOME `gsettings` 的 `org.gnome.system.proxy mode|https|http|socks`，优先 https → http → socks，输出 `http://` 或 `socks5://`；PAC（`auto`）与关闭（`none`）返回 `null` 并继续回落环境变量，对既有平台零变化。第三个参数是读取器测试缝，缺省才是真正的 `gsettings`。
  - **改法（文案）**：`proxyModeHint` 与 `proxyDirectHint` 三份语言包（中/英/俄）改成“本插件的全部供应线路”，并写明登录、令牌续期、模型目录与配额读取同样经过这条代理；README 的代理段落同步补上按平台的探测方式、旁路规则与 `NO_PROXY` 语义。旧文案只说“GPT 与 Antigravity（Gemini）共用”，在 12 条线路的时代早已不成立。
  - **测试**：`test/proxy-manager.test.ts` 新增 22 例（42 例全绿）——回环无论列表怎么写都直连；`*`/后缀/精确主机/`host:port`/带 scheme 与路径的条目；无法解析的目标不旁路；`ProxyManager` 在代理生效时把回环与 `NO_PROXY` 主机交给 `baseFetch`（含 `Request` 入参）；未列名主机仍走代理；TTL 缓存与抛错读取器；GNOME 解析（https 优先、socks 回落、`auto`/`none`/缺端口/IPv6 括号）；`detectSystemProxy` 的 linux 分支与环境变量回落。
  - **验证**：`npm run typecheck` 三工程 0 错误；`npx vitest run test/proxy-manager.test.ts` 42/42；全量 `npm test` 277 文件通过 / 2 skipped，4557 passed / 8 skipped / 0 failed；`npm run build` 通过。
- **[board] 组件看板上一张卡看一条线路：`line-flip`，一条线路一张会翻面的卡**
  - **形态**：看板插件在宿主上发布 cordis 服务 `widgetBoard`（apiVersion 3）。本插件在 `apply` 顶部无条件接线，经 `ctx.inject(['widgetBoard'])` 注册一个组件目录（`widgets/`，随包发布）、一个数据源（`line-card`）与三个能力（`line-refresh` / `line-account-switch` / `line-account-strategy`）。看板缺席时整段是 no-op；注册失败只 warn，绝不影响插件装载；卸载时一次 `handle.dispose()` 全撤。
  - **一张卡一条线路**：`widgets/line-flip` 在 `props.line` 里写线路 id（`codex`、`claude`、`kimi-code`、`minimax-code`、`antigravity`、`command-code`、`glm-coding-plan`、`step-code`、`qoder`、`cline-pass`、`opendesign`），`line-card` 就照着它读那一条线路：正面是额度窗口的已用百分比、进度条与重置倒计时，背面是这条线路的号池、当前账号与三档轮换 chip。刷新、切号、改策略都走能力（`widget.action` 拿不到返回值），并用能力返回值重画。同一份组件摆多张就是多条线路，加一条线路只需在 `src/index.ts` 的 `lines.pools` 里加一行。
  - **单位**：各线路在 wire 上的时间表示并不统一（codex 是 Unix **秒**，antigravity / cline-pass 是 ISO 字符串，其余是**毫秒**），换算在 `src/host/widget-board/line-quota.ts` 的每线 normalizer 里各做一次，卡片数据一律毫秒，且不按数量级猜单位。
  - **命名**：看板 manifest 的 `source`/`capabilities` 只接受 `[a-z][a-z0-9.-]{1,39}(?::…)?`，带 scope 的包名进不去，所以注册用的 provider 取 `dsh-chatgpt-subscription`，与 manifest 逐字相同才能解析；`test/widget-board.test.ts` 现在照着真实注册结果，逐条比对 `widgets/*/widget.json` 的 `source` 与 `capabilities`。
  - **数据源与能力都不声明 permission**：它们只读本机线路自己的 `GET /status`、只写本插件持有的号池文档，不跑命令、不访问组件指定的主机，没有需要人批准的东西。
  - **测试**：`test/widget-board.test.ts`（11 例）只测仍然存在的边界——组件目录注册（provider 名、apiVersion 透传、id 语法）、看板缺席是 no-op、注册失败只 warn、卸载时 dispose（含迟到的注册被退回）、无 capabilities 的看板只注册数据源、没有线路注册表时不注册任何东西，以及 manifest 与注册 id 的逐字对齐。
  - **验证**：`npm run typecheck` 三个工程 0 错误；`npx vitest run test/widget-board.test.ts test/widget-board-lines.test.ts` 42 例全绿（11 + 31）；全量 `npx vitest run` 277 文件通过 / 2 skipped，4519 passed / 8 skipped / 0 failed。

## 0.36.2 - 2026-10-22
- **[claude] 设置卡不再拿一枚已死的 access token 请求上游：status / 额度 / 测试连接 / 目录刷新统一走号池续期，托管账号闲置一夜后不再诱导用户重新登录（#66）**
  - **现象**：Claude 订阅的 access token 只有约 8 小时寿命。卡片上的「令牌到期」、额度读取与「测试连接」在托管（managed）账号闲置一夜后全部出错——到期时间显示为过去时间、额度区报错、连接测试失败，看起来像「登录每天失效」，用户于是每天重新登录一次；而重登只是把到期时间刷成新的 8 小时，第二天照旧。
  - **根因**：续期只发生在模型请求路径（`adapter` → `pool.getEffectiveAccount()` → `freshAccount()`，由 `claudeNeedsRefresh()` 在到期前 5 分钟内触发）。`/claude/api` 的 `status`、`quota`、`connection/test`、`catalog/refresh` 则直接用 `activeAccount()` 从号池读出的**存储值**请求上游，从不续期：卡片永远只看到「最后一枚被存下来的 access token」，8 小时后必然过期。相邻的 Kimi Code 线路早有 `effectiveCredentials()` 解决此事，Claude 线路缺这一段。
  - **改法**：`registerClaudeRoutes()` 新增与 Kimi 同形的 `effectiveCredentials(target)` —— 无 pool 或无 `target.id` 时返回存储凭据，否则经 `pool.getFreshCredential(target.id, fetchFn)` 续期，续期失败时回落存储凭据（卡片仍能渲染账号列表，真实原因由那次请求报告）。四条卡片路径统一改用它；`status` 先续期、再读额度、再构建响应，所以 `accounts[].expiresAt`（读自号池行，续期会写回）就是续期后的新值。`readStatus()` 增加可选第二参，让额度读取、catalog 加载与 `accounts[]` 描述同一枚已消费的凭据。
  - **不变量**：adopted（Claude Code 快照）仍然永不刷新——号池对 adopted 恒不续期、并在发网络请求前就拒绝，正好落进上面的回落分支，卡片只展示快照自身的 `authStatus`；只有续期被上游**拒绝**（`refreshFailureStatus` 仅对 `ClaudeUnauthorizedError` 写入）时，账号行才显示「需重新登录」，临时网络失败不会把账号标死。单飞由号池内核 `freshAccount()` 负责，同一枚 refresh token 不会被花两次，路由层没有另做互斥。
  - **测试**：`test/claude-routes.test.ts` 新增 `describe('credential renewal on the card paths')`（6 例，注入假 refresh seam 与记录 `Authorization` 的 fetch double，全程无网络）——`GET /status` 恰好续期 1 次且池内 `expiresAt` 变未来、不写 `authStatus`、usage 请求带新 bearer、`accounts[].expiresAt` 与池内一致、`quotaError: null`；`POST /quota` 同理；`connection/test` 与 `catalog/refresh` 分别以新 bearer 请求 `/v1/messages` 与 `/v1/models`；过期 adopted 快照刷新 0 次且仍渲染 `authStatus='expired'`；卡片与模型请求并发、两次卡片轮询并发都只续期一次。反向验证：把 `routes.ts` 退回基线后 6 条中 5 条失败（adopted 那条按设计通过）。
  - **验证**：`npm run typecheck` 三个工程 0 错误；全量 `npm test` 275 文件通过 / 1 跳过，4477 passed / 7 skipped / 0 failed；`npm run build` 通过。
  - **已知边界**：卡片路径的续期与模型请求共用同一续期入口，因此一次续期失败（例如离线）会让下一次状态轮询再次尝试续期；这与模型请求路径的既有行为一致，未在路由层另加冷却。
## 0.36.1 - 2026-10-22
- **[cline-pass] 额度不再只在手动刷新时动：状态读取按 TTL 在答背后刷新，设置卡与输入框徽标 60 秒自动更新**
  - **现象**：Cline Pass 设置页打开后额度数字就定住了——同一次会话里消耗掉的部分，要重新打开页面或点一次「刷新额度」才会反映；输入框旁的额度徽标同样停在首次读到的数字。
  - **根因**：两层各缺一半。宿主侧 `GET /cline-pass/api/status` 只答 `store.usage()` 的内存快照，只有显式 `POST /usage` 才真正向上游读（模块注释还写着「读取不触发上游调用」）；客户端侧设置页只在挂载时读一次 status，而共享徽标虽然自带 60 秒轮询，cline 这一行的 `readStatus` 却把 `refresh` 参数丢掉了，点击于是退化成又一次廉价 GET。
  - **改法（宿主）**：新增 `CLINE_PASS_QUOTA_TTL_MS`（5 分钟）与 `usageStale()`（`fetchedAt <= 0` 同样算过期）；`GET /status` 先答缓存，快照缺失或过期时用 `QuotaRefresh` 在答背后起一轮刷新，并把 `quotaRefreshing` 放进状态 DTO，让客户端知道该立刻补读；扇出逻辑抽成 `refreshUsage()`，显式 `POST /usage` 与后台刷新共用同一份实现，同源校验、400 文案、凭据零外泄全部保持不变。单飞由 `start()` 的 `pending` 保证：N 次轮询只扇出一轮。另给路由选项加了 `quotaTtlMs` 测试缝。
  - **改法（客户端）**：`ClinePassApi.status(refresh)` 分流——`false` 走 `GET /status`，`true` 走 `POST /usage` 并只取其中的 status 半边；设置页补上 60 秒可见轮询 + `visibilitychange` + `createQuotaFollowUp`（读到 `quotaRefreshing: true` 就 1.5 秒后补读，最多 3 次）；轮询是静默的——失败既不刷红字也不清掉用户正在看的红字，半输入的草稿由既有两道闸保护；徽标把 `refresh` 转发出去，点击才真正强制刷新。
  - **测试**：新增 `test/cline-pass-quota-poll.test.ts`（9 例）与 `test/cline-pass-quota-poll.test.tsx`（10 例）——冷缓存即排刷新并回 `quotaRefreshing`、新鲜快照 0 次上游调用、假 Date 拨过 TTL 后缓存照答而背后替换、2 账号 3 次轮询只扇出 2 次、显式动作立即刷新且 400/403 原样、徽标点击走 POST /usage、隐藏标签页不读、轮询失败静默、卸载清理定时器与监听。
  - **验证**：`npm run typecheck` 三工程 0 错误；`npm test` 274 文件 / 4470 例通过（1 条 `minimax-code-video-history` 的 Windows `rename EPERM` 抖动，单跑 22/22 通过，与本改动无关）；`npm run build` 通过。
  - **已知边界**：`QuotaRefresh.run()` 不与正在跑的 `start()` 合流，所以「手动刷新正好撞上后台刷新」这一步仍会多扇出一轮；两轮写入形状相同、后写的 `setUsage` 生效，代价是一次多余上游请求。真正合流要给共享 helper 加 `wait`，会牵动另外六条线路，本次不做，代码里按此写明。
## 0.36.0 - 2026-10-22
- **[client] 修复俄语语言包与 `@linxin666/dsh-i18n` 等已安装语言包冲突导致插件客户端激活失败崩溃的问题**
  - **现象**：Web 界面启动失败，提示 `web boot: 1 entry did not activate`，`@eddyskywalker/dsh-chatgpt-subscription: failed`。
  - **根因**：环境中其它插件若先于本插件注册了 `'ru'` 语言，`ctx.locale.addLanguage` 会直接抛出 `Error: locale "ru" is already registered`；未被捕获的错误导致 Cordis 插件生命周期被标记为 FAILED，从而阻断了整个客户端加载。
  - **改法**：在 `installRussianLocale` 中使用 `try-catch` 保护 `addLanguage` 与 `register` 调用，发生冲突时平滑捕获并返回 no-op disposer，继续注册本插件的各个 provider 命名空间字典；并在 `installLineLocale` 增加对 `locale` 对象的空值安全防御。
  - **验证**：新增冲突用例（`addLanguage` 抛错且某个命名空间 `register` 抛错时，安装不抛错、其余命名空间仍注册）；三工程 `tsc` 0 错误；全量 vitest 4452 passed / 7 skipped / 0 failed；`npm run build` 通过。
- **[opendesign] 套餐档位与额度改读 `/billing/summary`——订阅后不再显示 `free`，额度打开设置页即自动读取**
  - **现象**：已订阅 Go 的账号，账号行仍显示 `free`；「钱包余额」区打开时永远停在「尚未读取余额」，必须手动点刷新才出现一个美元数字，看不到套餐、周期与 credits。
  - **根因**：档位抄的是设备授权应答里的 `user.plan`，登录后永不更新，而上游对已订阅账号也返回 `"free"`（本机实测）；额度只读 `GET /wallet/balance`，且只在显式刷新时读、只存在进程内存。真正的档位与额度在控制 Key 可读的 `GET /billing/summary` 里：`membershipTier`（go/plus/pro/max）、订阅状态、本周期、订阅/充值/合计 credits 及美元、今日与累计消耗。
  - **改法**：`/usage` 并行读钱包与账单摘要，钱包被拒时用账单总额兜底，两个面各自失败不互相掩盖；账单档位覆盖登录快照，读一次就纠正账号行。设置页打开时自动读一次（仅当号池里有浏览器授权账号；粘贴的 API Key 没有控制 Key，不发请求）。「套餐与额度」区块移到账号卡下方，展示档位、状态、本周期、三类 credits 与美元、今日/累计消耗、计费请求数。仍然不画百分比条：摘要只说剩余，不说配额上限，卡片不臆造分母。
  - **验证**：三工程 `tsc` 0 错误；全量 vitest 4451 passed / 7 skipped / 0 failed；`npm run build` 通过；用真实控制 Key 请求 `/billing/summary` 返回 `go` / `active` / 15000 credits（$1.50），经 `/usage` 后 status 的 `plan` 由 `free` 变为 `go`。
- **[client] 新增俄语语言包（`ru`）：插件自己的设置界面可以选择俄语，未翻译的键回落到英文**
  - **背景**：`@deepseek-ai/dsh-client-locale` 的字典注册有两种形态——整本双语 `register(ns, { zh, en })`（内置两种语言都必须给全），以及给语言包用的单语言 `register(ns, locale, dict)`；语言本身由 `addLanguage({ id, label, fallback })` 加进目录。俄语走第二条路，**不是**给每个命名空间加第三列。
  - **改法**：新增 `src/client/locales-ru/`——13 份字典（每条线路一份，共 1440 个键，键集与 `zh`/`en` 逐一对应）+ `account-pool.ts`（12 条线路共用的账号卡片文案）+ `index.ts` 的 `installRussianLocale(ctx)`：先 `addLanguage({ id: 'ru', label: 'Русский', fallback: 'en' })`，再按命名空间逐个 `register(ns, 'ru', dict)`，每个注册各持一个 disposer。客户端入口 `apply` 调用一次。
  - **回落语义**：声明的 `fallback` 是 `en`，所以本包漏掉的键读作英文而不是键名；宿主自身的界面只有 `zh`/`en`，因此「插件俄语 + 宿主英文」是预期形态，DSH 本体要俄语是另一个语言包的事。
  - **旧宿主兼容**：`addLanguage` 是语言包那半边契约才有的接口。没有它的宿主/测试替身直接跳过整个包（此时语言根本不可选，字典也就无从取用），而不是让客户端插件在缺一个 seam 的服务上崩掉。
  - **测试**：新增 `test/russian-locale.test.tsx`（41 例）——13 个命名空间 × 三条断言（键集与 `zh`/`en` 完全一致、每个 `{placeholder}` 逐字保留、值里没有中日韩字符且不是整份照抄英文），另外钉住 `installRussianLocale` 注册一次语言 + 每条线路一次字典（disposer 数量 = 13 + 1），以及同一张 Claude 卡在 `ru` 下渲染俄语且不回落到 `zh`。
  - **验证**：`npm run typecheck` 0 错误；`npm run build` 通过；全量 `npx vitest run` 4436 passed / 4 failed——同样是与本改动无关的 4 条 `Intl` 用例（俄语默认 locale 下 `1,200` → `1 200`、日期变俄文），在改动前就红。
- **[client] 除 ChatGPT 外，所有供应商详情页在英文界面下仍是中文——卡片直接渲染自己的 `zh` 字典，从不问本地化服务**
  - **现象**：设置 › 订阅服务里点开 Claude（以及 Antigravity / Command Code / Kimi Code / MiniMax Code / GLM / Ollama / Step Code / Cline Pass / Qoder / OpenDesign），整页文案都是中文，即使界面语言是 English；只有 ChatGPT 那张卡是英文。每个命名空间的 `dictionaries` 里 `en` 早就齐全，且键集与 `zh` 完全一致，缺的从来不是翻译。
  - **根因**：12 处 `const t = zh`（`claude/ClaudeSection.tsx`、`claude/useClaudeSection.ts`、`antigravity`、`command-code`、`glm-coding-plan`、`kimi-code` 两处、`ollama`、`cline-pass`、`step-code`、`qoder`、`opendesign`）把字典对象在渲染时直接捕获；`ctx.locale` 一次都没被读过。ChatGPT 卡片能用英文，只因为它渲染的是 hub 注入的 `t` 座位。
  - **改法**：新增 `src/client/common/line-locale.ts`——`installLineLocale(ctx.locale)` 在客户端入口调用一次；`useLineDict(ns, zh)` 返回该命名空间的**字典形状视图**：属性访问不变（`t.signIn`）、键集与回退字典一致，但每个值在渲染时经 `ctx.locale.bind(ns)` 读取，并订阅 locale revision，所以切换语言会重渲染当前卡片而无需重挂载。没有 locale 服务时（单测裸挂卡片、只提供 `register`/`bind` 的旧宿主）退回回退字典，即改动前行为。
  - **顺带修掉的冻结**：模块级捕获 `zh` 的四处表（Kimi 的思考档位、cline-pass 与 opendesign 的服务端错误前缀、GLM 的区域名、`qoderModelRowHint`）改为使用渲染期解析出的字典，否则这几行会一直说中文。
  - **验证**：新增 `test/line-locale.test.tsx`（4 例）——同一张 Claude 卡在 `en` 下渲染英文、在 `zh` 下渲染中文、切换语言不重挂载即可换文案，并钉住 zh/en 键集一致这条前提；`npm run typecheck` 0 错误；`npm run build` 通过；全量 `npx vitest run` 4395 passed / 4 failed，与改动前（`git stash` 对照）完全相同的 4 条——它们断言英文 `Intl` 格式（`1,200`、`12:03`），在俄语默认 locale 的机器上必然失败，与本改动无关。

## 0.35.0 - 2026-10-21
- **【BREAKING】移除 WorkBuddy（CodeBuddy 订阅）线路及其全部残留**
  - 该线路的上游已经失效，因此整条移除，而不是藏在开关后面：`src/host/workbuddy/`（15 文件）、`src/client/workbuddy/`（5 文件）、`src/shared/workbuddy-contracts.ts`、21 个专属测试与夹具、7 个一次性实况探针、其专属文档，以及它在共享词汇表里的那几项（`CONTROLLED_PROVIDERS`、能力表、请求诊断的 provider/route/wire 三处、hub 卡片与品牌图标、composer 配额槽位）一并删除；`src/index.ts` 里 85 处注册全部摘除。
  - **用户可见的影响**：provider id `workbuddy` 与路由 id `workbuddy-subscription` 不再存在——设置页那张卡片、模型选择器里它的模型、`/workbuddy/api/*` 路由都随之消失。其余 12 条线路的行为没有任何变化；`~/.dsh/storages` 下 7 个 `workbuddy-*.json(.dpapi)` 已成惰性文件，可以自行删除，引用了 `workbuddy-subscription` 的外部配置（例如 LLM Verifier 的 provider/model）需要改指向其它线路。
  - **顺带移除的死管道**：账号摘要 DTO 的 `modelCooldowns` 及其客户端渲染、5 条只服务它的 CSS 与 `modelCooldown` 标签键——它唯一的生产者就是被删的号池，删完只剩读端，那段 UI 永远不会显示。
  - **没有跟着一起死的覆盖**：11 处「借这条线路当载体测共享实现」的用例被移植到幸存线路（缓存记账与上下文超限 → step-code，输出预留与图片预算与偏好 seam 与请求诊断 → glm-coding-plan，旧快照缺字段兼容 → kimi-code），只有真正随线路消失的机制（双区目录、`code 6004` 按账号×模型停用、签到、atrest 密钥、CodeBuddy 账号采纳）才整条删除。
  - **验证**：三工程 `tsc` 0 错误；全量测试 4352 用例通过、0 失败；`npm run build` 通过且 `lib/index.js` 与 `lib/client.js` 内 0 处命中；重启宿主后 `GET /workbuddy/api/status` 返回 404 而 `/claude/api/status` 与 `/glm-coding-plan/api/status` 仍是 200，hub overview 只剩 12 条线路。
- **【hub】订阅服务标题行右侧新增一枚「检测更新 / 更新插件」图标按钮——安静、四种结局各自说得清，本地链接安装与没有 pluginManager 的宿主降级为「只给命令」**
  - **现象**：这个插件的用户在设置页里看不到自己装的是哪个版本，也不知道有没有新版；升级只能靠自己去 npm 搜一遍再敲命令。手动更新又有一个坑：从源码 checkout 用 `link:`/`file:` 装上的人，一旦让工具「一键更新」，pnpm 会把链接覆盖成一份 registry 副本，作者的编辑目录当场变成一份旧包。
  - **改法（位置与形态：标题行右侧的一枚图标按钮）**：控件挂在 [ProviderHubSection.tsx](../src/client/ProviderHubSection.tsx) 的 overview 分支里——`<header class="dsh-hub-head">` 用 `space-between` 把 `<h2>` 放左、[UpdateCheck.tsx](../src/client/hub/UpdateCheck.tsx) 放右，`HubOverview` 只剩它原本那行 `<p class="dsh-hub-hint">`。按钮本体是一枚 28×28 的环形刷新图标（16×16 内联 SVG，`stroke="currentColor"`、1.5 描边）：透明底、无描边、圆角 8px，常态只是三级色图标，hover 才出现 `--dsw-alias-interactive-bg-hover` 并转主文字色，`:focus-visible` 是 2px 描边焦点环；检测/安装中图标按 `@keyframes dsh-hub-update-spin` 旋转并置 disabled；「有新版本且可一键装」时在图标右上角点一个 6px 的 `--dsw-alias-button-info-fill` 圆点，而不是把按钮撑长。状态文字 11px、右对齐，排在图标**之前**（DOM 顺序），命令（本地链接等只能用命令的情形）落在 header 行下方单独一行。样式全部追加进既有的 [hub-styles.ts](../src/client/hub/hub-styles.ts) 那一个 CSS 字符串——`test/client-style-ownership.test.ts` 枚举的是安装器而不是表，新增一张表会牵动它；颜色一律 `var(--dsw-alias-*, 兜底)`，深浅色不分支。
  - **改法（只在点击时取数）**：组件挂载时**不**发任何请求。设置页打开照旧只花那次 overview 请求，registry 只在对应用户动作时被问一次；`test/client-style-ownership` 与 `client-registration` 里的假 fetch 因此不需要多一条分支。
  - **改法（四种结局由 DTO 唯一决定）**：[update-contracts.ts](../src/shared/update-contracts.ts) 的 `UpdateCheckDto` 用 `{ current, latest, updateAvailable, installKind, canApply, reason?, command, checkedAt }` 把四种结局压成可判定的事实：`latest` 有值且 `updateAvailable:false` = 已最新；`updateAvailable:true` 且 `canApply:true` = 一键可装（按钮变「更新到 vX」）；`updateAvailable:true` 且 `canApply:false` + `reason` = 只能手动（附可选中命令）；`latest:null` + `reason:'registry-unreachable'` = 检测失败。`current:null`（读不到自己的 manifest）单独成一种显示，绝不写「已最新」——那是对一个没读到的版本下结论。
  - **改法（当前版本：有界向上查找）**：[update-check.ts](../src/host/update-check.ts) 的 `readOwnManifest()` 从 `fileURLToPath(import.meta.url)` 起点逐级向上，最多 6 层，只接受 `name` 等于本包名的 `package.json`。**不用**固定的 `../package.json`：bundle 后这个模块在 `<root>/lib/index.js`、源码运行时在 `<root>/src/host/update-check.ts`，同一个相对路径指向两个不同文件。
  - **改法（安装形态：先问插件管理器，再退回路径）**：`pluginManager.listBundles()` 的 `source` 是 pnpm 真正会接受的那个 spec（`dependencySpec()` 会把 `link:`/`file:` 转成绝对路径但**保留协议前缀**），所以它是权威答案；取不到时才退回路径启发式——root `realpath` 后按**整段**切分看有没有 `node_modules` 段（子串匹配会让 `node_modules-backup` 蒙混过关）。**与任务书的一处偏差**：任务书写的是「用 `listPlugins()` 按 spec 前缀判定」，但宿主 `PluginInventoryEntry` 只有 `entryId`/`moduleName`/`enabled`/`fiberPhase`/`meta`，**没有 spec 字段**；带 spec 的是 `listBundles()` 的 `BundleInfo.source`，故按后者实现。
  - **改法（最新版本与超时）**：向 `https://registry.npmjs.org/@eddyskywalker/dsh-chatgpt-subscription/latest` 取 `version`，**必须走注入的 proxyFetch**（本部署开 127.0.0.1:7890，裸 `fetch` 连不上），超时 8s（`AbortSignal.timeout`）；拒绝连接、代理不答、超时、HTML 错误页、缺 `version` 一律映射成 `reason:'registry-unreachable'` 的 200，**不是 500**——一次离线不该把整个插件报成坏的。比较用自写的 `compareVersions()`（不引依赖）：主/次/修订三元组，prerelease 小于同号正式版，数字标识符小于字母标识符，解析不了返回 `null` 并因此**不**报有新版本。
  - **改法（一键更新：先同源、再两道守卫、spec 服务端写死）**：`POST /update/apply` 先 `isSameOriginMutation`（不过就 403 `csrf-rejected`），然后按与检测**同一顺序**守卫：本地链接 → 409 `development-install`；无 `pluginManager` → 409 `plugin-manager-missing`；都过才 `installBundle('@eddyskywalker/dsh-chatgpt-subscription@latest', { enabled: true, requestId })`。这个 spec 是模块常量 `UPDATE_INSTALL_SPEC`，请求体一个字都不读，所以任何同源 POST 都无法选择要装进 profile 的包或版本。安装失败（`application: 'failed' | 'cancelled'`）把 pnpm 自己的 diagnostic 原样带回成 502 `install-failed`，不吞。成功返回 `{ installed, restartRequired, removedFirst }`：`restartRequired` **由安装结果自己的 `application` 推导**（`applied` → false，其余 → true），不再写死——HMR profile 下宿主会当场重载被替换的 bundle，那时没有任何东西需要重启；`removedFirst` 说清这次是否走了下面那条「先移除再安装」的路。
  - **改法（HMR 宿主上的一键更新：先 remove 再 install，失败回滚）**：宿主的 `installBundle` 开头有一道硬拒——`if (this.ownerContext.get('hmr') !== undefined && known !== undefined && Object.hasOwn(before, known)) throw new ManagementFailure('already-installed')`，也就是 HMR profile 里**不允许覆盖安装**。于是「一键更新」在开着 HMR 的宿主上原本只有一个结局：502 + 让用户自己去设置页。DSH 官方插件管理界面处理「更新」走的正是**先 `removeBundle(packageName)` 再安装**（`packages/client/ui-plugin-manager/src/client/manager-store.ts` 的 `update:` 动作），本插件的 apply 按同一条路实现并加失败回滚，状态机四步：① 先直接 `installBundle(UPDATE_INSTALL_SPEC)`——非 HMR 宿主在这一步就成功，**不发生任何移除**，工作副本连一瞬都不会消失；② 只有它抛错或返回 `error.code === 'already-installed'` 时才进入官方路径 `removeBundle('@eddyskywalker/dsh-chatgpt-subscription')` → 再次安装；③ `removeBundle` 抛错、返回 `stop-profile`（宿主要求先停 profile）或 `changed:false`（报了移除但 profile 文件没变）时**不再安装**——此时盘上还留着可用的旧版，再装一次只会被同样拒绝——返回可辨的失败（`stop-profile` 单独成码，文案让人先停宿主、再 `dsh plugin add …@latest`，或去「设置 › 插件」）；④ 移除后的安装失败时立刻回滚 `installBundle('@eddyskywalker/dsh-chatgpt-subscription@<当前版本>')`，版本来自服务端自己 `readOwnManifest()` 读到的 manifest（**读不到就跳过回滚而不是猜一个**），回滚结果 `restored` / `failed` / `skipped` 随失败一起回到 `error.rollback`，`restored` 还带 `restoredVersion`；回滚失败时 message 写明**插件可能已不可用**并给出钉在版本上的手动恢复命令。两条安装 spec 与回滚 spec 全部由服务端写死或由服务端读到的版本拼出，请求体仍然一个字都不读；POST 仍然先过 `isSameOriginMutation`。
  - **改法（四种结局的文案各有各的说法）**：`UpdateCheck.tsx` 的成功文案按两个事实分支——是否还需要重启、是否走了移除路径（`已安装 v0.35.0，当前已生效，无需重启` / `已移除旧版并安装 v0.35.0，重启宿主后生效` 等四种，zh/en 两本字典各加 4 个键）；失败文案把服务端给的原因原样接在后面（另有 3 个新键：已恢复 / 回滚失败 / 回滚跳过），并在前面说清回滚结果：`更新失败，已恢复 v0.34.0`，或 `更新失败，且旧版本也没能重新装回来——插件可能已不可用`（此时同一行里带着 `dsh plugin add …@0.34.0` 这条手动恢复命令，回滚被跳过时另有一套「无法自动恢复」的措辞）。仍然是同一行 11px 红字，仍然不用弹窗。
  - **一处有意的省略**：`waitForInstall(requestId)` 没有在 `installBundle` 之后再调一次。它的用途是「远端响应丢了再取一次结果」，而这条路由就在宿主进程内调用，`installBundle` 本身 resolve 的就是结算后的结果；宿主的 `installs` map 在调用 settle 前就把条目删了，那一次调用**必然**返回 `null`，只会在测试里多需要一个桩。
  - **验证**：`npx tsc -b --pretty false` **exit 0**；`npx tsc -p test/tsconfig.json --pretty false` **exit 0**；`npx vitest run test/update-check.test.ts test/hub-update-ui.test.tsx test/hub-overview-ui.test.tsx test/hub-overview-routing.test.ts test/client-registration.test.ts test/client-style-ownership.test.ts` → **6 文件 / 75 条全过**（`update-check` 28 条，其中新增 12 条状态机用例；`hub-update-ui` 22 条，含图标形态的 aria-label／旋转类／强调圆点／状态与命令位置）；全量 `npx vitest run` → **271 文件通过 / 1 文件整文件跳过（`token-store-linux`，平台跳过）/ 4402 passed / 7 skipped / 0 失败**（4379 → 4395 → 4402：先是机制八条加两套新增，图标形态又补了 7 条 UI 用例）；`npm run build` 通过。新增的宿主用例全部用注入的假 fetch 与假 pluginManager，**不打真网络**：无 pluginManager 时 check 仍报两版、apply 409；`link:` 时 check 带 `canApply:false` 且 apply 409 `development-install`、安装零次；registry 抛错 → `registry-unreachable` 而非 500；正常配对（0.34.0 vs 0.99.0）`updateAvailable:true` 且确实装的是常量 spec；跨域 POST 403 且安装零次。另有一条把**真实的** `registerRoutes` 前缀表与这两条 exact 路由一起挂上去，钉住「exact 先于 prefix」这条依赖——前缀处理器对非 POST 一律 405，若匹配顺序反了，这两条路由在生产里就是死的而所有单测仍会绿。UI 用例覆盖四种结局的文案、图标的 `aria-label` 随状态变化、忙碌时 disabled 且带旋转类、可一键装时出现强调圆点、状态文字与命令各自的位置、错误原地红字，以及「挂载时零请求」。布局另有三条结构断言：图标永远是 `.dsh-hub-update-row` 的最后一个子元素、命令永远在 `.dsh-hub-update` 里位于该行之下、`.dsh-hub-head` 的最后一个子元素是控件。本轮新增的宿主用例把四条状态机结局逐条钉住：直接安装成功（`removedFirst:false`、`removeBundle` **零调用**）；首次 `already-installed` → 移除 → 再装（`removedFirst:true`，且 `restartRequired` 随 `application` 在 `applied`/`restart-required` 之间变）；移除后的安装失败 → 回滚 spec 逐字是 `@eddyskywalker/dsh-chatgpt-subscription@0.34.0`，带回 `rollback:'restored'`、`restoredVersion` 与 pnpm 原文；回滚也失败 → `rollback:'failed'`、两条 diagnostic 都在、message 里含 `dsh plugin add …@0.34.0`；`stop-profile`（返回与抛出各一例）→ 409 且第二次安装零调用；旧宿主没有 `removeBundle` → 行为与本轮之前逐字一致；另有一条把开发链接放到「有 removeBundle 的 manager」上，证明安装与移除都是零次。UI 侧新增 4 条：live 成功（无需重启）、移除路径成功（写明移除过）、回滚成功（红字 `更新失败，已恢复 v0.34.0` + 原因）、回滚失败（红字写明可能已不可用 + 手动恢复命令全文）。

## 0.34.0 - 2026-10-21
- **[Kimi Code] 长会话撞 2 MB 请求体上限整轮失败——现在撞墙交给压缩恢复，窗口折算降为可选**
  - **现象**：中文长会话在 K3 线上整轮失败，报 `Kimi Code rejected the request before sending: the serialized body is 2107355 bytes, above the 2097152-byte limit this route enforces. Composition: images 0 bytes, tool schemas 2531 bytes, conversation text and system prompt 2104824 bytes`。图片 0 字节，也就是说这**不是读图问题**，上一版的「丢最旧的图」回收路径在这里丢无可丢，只能报错并建议压缩——而用户真正要做的是让这一轮活下来。
  - **根因一（错误码不对，宿主接不上自愈）**：[mapper.ts](../src/host/kimi-code/mapper.ts) 的 `assertRequestBodyFits` 抛的是 `PROVIDER_ERROR`，而 DSH 的溢出恢复**只对 `CONTEXT_WINDOW_EXCEEDED` 生效**（`compaction-basic` 的 `agent/request-error` 监听器按该码强制压缩本轮历史、再重试同一步，重试上限默认 1 次）。于是唯一还能靠压缩救回来的场景——正文太大、图已丢完——恰好是唯一不会被救的那个。本线路服务端真返回 400 溢出的路径（`classifyKimiFailure`）早就用对了这个码，只有本地守卫没接上。
  - **根因二（两个上限量不同的东西）**：DSH 用 adapter 申报的 `context.contextWindow` 算压缩阈值（`resolveCompactSpec`：`thresholdRatio` 默认 0.8、`headroomTokens` 默认 65536，本线路不申报 `defaultMaxTokens` 故无输出预留，即 `min(floor(0.8W), W − 65536)`），这是 **token** 口径；网关的 2 MB 是 **字节** 口径。而 DSH 的 token 计量是固定密度（`@deepseek-ai/dsh-token-meter` 的 `CHARS_PER_TOKEN = 4`，按 `text.length / 4` 计价，**看不见中日韩字符占 3 字节**）。所以「一个计量 token 占多少字节」= 4 × 每字符字节数：纯 ASCII 约 4、中英混合约 8、密集中文约 12。`kimi-for-coding` 申报 1M、阈值 85 万计量 token，而 2 MB 中文正文只有约 17.5 万计量 token——**压缩永远不会先触发**，字节墙先到。
  - **根因三（网关原文没被认出来）**：`total message size 5943865 exceeds limit 2097152` 匹配不上 `common/context-overflow.ts` 里任何一条超限措辞，所以请求即便漏过本地守卫、由服务端拒绝，同样落进 `PROVIDER_ERROR`。
  - **改法（兜底，本次的主修复）**：`assertRequestBodyFits` 的错误码从 `PROVIDER_ERROR` 改为 `CONTEXT_OVERFLOW_CODE`，文案与 `BodyFitContext` 一字未动；`classifyKimiFailure` 增加 `isKimiBodySizeRefusal`（认 `total message size … exceed(s) … limit`）归入同一码，message 明说是**字节上限**而不是 token 窗口。判定函数刻意写在 Kimi 自己的分类器里——共享的 `isContextOverflow` 被其它八条线路共用，把一句话加进去会连带改写别人的失败语义。
  - **改法（窗口折算，默认关）**：[types.ts](../src/host/kimi-code/types.ts) 新增 `wireBytesPerToken(env)`、`byteDerivedTokenCap(env)` 与 `effectiveContextWindow(tokenWindow, env)`；[adapter.ts](../src/host/kimi-code/adapter.ts) 的 `contextWindowFor` 仍是「申报值与内部预算的唯一入口」，但**默认原样发布目录值或用户覆盖值**：2 MB 墙已经由恢复码接管，用户显式覆盖（例如把 `k3` 覆盖成 1,048,576）不该被插件悄悄压小——这条是本轮返工的核心，最初把 clamp 设成默认是错的。设 `DSH_KIMI_CODE_BYTES_PER_TOKEN` 才启用折算，申报值 = `min(声明值, floor(2MB / d))`：`d=4` → 524288、`5` → 419430、`8` → 262144、`12` → 174762。
  - **为什么是这组数**：DSH 的 token 计量是固定密度（`@deepseek-ai/dsh-token-meter` 的 `CHARS_PER_TOKEN = 4`，按 `text.length / 4` 计价，**看不见中文占 3 字节**），所以「字节 / 计量 token」= 4 × 每字符字节数：纯 ASCII 约 4、中英混合约 8、密集中文约 12；2 MB 墙换算成计量 token 分别是 524288 / 262144 / 174763。压力阈值是 `min(floor(0.8 × 窗口), 窗口 − 65536)`（`compaction-basic/src/config.ts` 的 `resolveCompactSpec`，`thresholdRatio` 默认 0.8、`headroomTokens` 默认 65536，本线路不申报 `defaultMaxTokens` 故无输出预留）。选哪个 `d` 就是选「让哪一类会话在墙前压缩」。
  - **旋钮语义（与守卫不同）**：该变量是**可选的提前压缩开关**，不是安全守卫——不设、空串、非正、非法一律等于**不启用**（真正的安全网是恢复码，它永远在）；`DSH_KIMI_CODE_MAX_BODY_BYTES` 仍按旧约定（typo 回落默认值而不是关掉守卫）。
  - **默认行为的代价（写成事实）**：不折算时，`k3`@1M 的压力阈值 `min(838860, 983040)` = 838860 计量 token，而字节墙只有 174763（中文）/ 262144（混合）/ 524288（ASCII）——**阈值永远够不到**，所以长会话走的是「撞墙 → 自动压缩 → 重试同一步」。想让压缩发生在墙前就开折算。设置卡片仍按用户配置值显示窗口（客户端展示层，未改动）。
  - **佐证**：官方 `kimi-cli` 走的是同一条「预算前置」路线——`src/kimi_cli/soul/compaction.py::should_auto_compact` 只在「达窗口 85%」或「剩余不足 50K token」时压缩，**从不特殊处理 2097152**；它的 CHANGELOG 还记过一次同类缺陷（工具结果 token 没算进压缩触发 → 压缩不触发 → 直接 400），与本次的「计量口径没算字节」是同一类错误。
  - **测试**：新增 `test/kimi-code-capacity.test.ts`（29 例），分三段钉住：`window folding is opt-in`（**默认无 env 时 `k3` 的 1M 覆盖与 `kimi-for-coding` 的 1M 都原样发布**、4/5/8/12 各自的 min 语义、非法值当未设、`min` 不会把 256K 放大）；`what each density setting protects, when folding is on`（把三种密度的撞墙点 524288 / 262144 / 174763、压力阈值 `floor(min(0.8W, W − 65536))` 与各档的护住范围写成断言，并**明写默认不折算时三种密度都先撞墙、这不是缺陷而是恢复码接管**）；以及「2.1 MB 正文在发请求前就以 `CONTEXT_WINDOW_EXCEEDED` 被拒」的端到端用例（`fetch` 零调用）；另有「2.1 MB 正文在发请求前就以 `CONTEXT_WINDOW_EXCEEDED` 被拒」的端到端用例（`fetch` 零调用）、`k3`/`k3-256k` clamp 前后相等、以及网关原文归类与「无关 400 仍是 `PROVIDER_ERROR`」的用例。`test/kimi-code-adapter.test.ts`、`test/kimi-code-k3.test.ts`、`test/kimi-code-body-fit.test.ts`、`test/dynamic-output-reservation.test.ts` 按新语义更新。
  - **验证**：`npm run typecheck` 0 错误；`npx vitest run test/kimi-code test/dynamic-output-reservation` **30 文件 / 475 条全过**；全量 `npm test` **290 文件通过 / 4751 条通过 / 0 失败**（7 skipped 为仓库既有平台跳过：`token-store-linux` 等）。
- **[qoder] 模型选择里 Qoder 整条线路消失、「全不选」等于「全选」、重启后先出现一大堆用不上的模型——三件事都出在「哪些模型算可用」这一条链上**
  - **现象一（最严重）**：重启宿主后，模型快捷选择栏里**根本没有 Qoder 这个供应商**；要打开一次设置页才会出现。
  - **现象二**：设置卡片上的「全不选」点下去与「全选」效果完全相同；计数行还字面显示「已选 {selected} / 2」（占位符没被替换）。
  - **现象三**：进设置页先看到 15 个模型，其中大部分是当前套餐根本没有的，必须点一次「刷新目录」才缩到自己账号真实的 2 个。
  - **真因一（白名单词汇表错配）**：[adapter.ts](../src/host/qoder/adapter.ts) 的 `listModels` 拿用户白名单去收敛随包兜底表，而两者**不是同一套 id**——白名单是实时目录的 `display_name` 去空白（`DeepSeek-Flash`），兜底表照录 pi-provider 的静态表（`DeepSeek-V4-Flash`）。冷启动时进程里没有实时目录，收敛结果必然是空数组，`listModels` 返回 0 个模型，DSH 于是把整个 provider 分组过滤掉。实测：白名单 `['DeepSeek-Flash']` + 兜底表 → 0 个模型。
  - **真因二（三态缺失）**：`enabledModelIds` 只有「缺省或空数组 = 不过滤」一种读法，而旧版 `defaultQoderModelSettings()` 的出厂值**恰好就是 `[]`**。于是「全不选」提交的 `[]` 被读成「不过滤」，同时也意味着**每一个老用户的落盘文件里都写着 `[]`**——直接改语义会让他们升级后一个模型都不剩。
  - **真因三（快照读写不互逆）**：目录快照的写入侧存上游原始条目（`{ key, display_name, context_config }`），读取侧却用只认 `{ chat: [...] }` 的 `parseQoderModelListing` 去解析它，**任何快照都解析成空数组**并被当作「没有可用快照」丢掉。那份 `qoder-global-catalog.json` 一直都在、内容也是对的，却从来没有被成功读回来过一次——所谓「打开设置页就恢复」，真相是「等了一次真实的上游刷新」。
  - **真因四（刷新不发事件）**：目录刷新成功后没有发 `llm/adapters-updated`，所以即使真实目录已经到手，模型选择器的快照也不会重读，停在空分组上。
  - **改法（三态）**：`enabledModelIds` 改成 `string[] | null`——`null` = 不过滤（出厂）、`[]` = 用户明确全关、非空 = 白名单。存储、适配器过滤、状态下发、hub 概览、客户端五处同步；`ModelChecklist` 的「全不选」不再在自己已是 0 时禁用（全关是合法终态）。
  - **改法（迁移）**：新增 `selectionVersion` 迁移标记。无标记 + `[]` → 按旧版出厂值迁移成 `null` 并落盘；有标记 + `[]` → 尊重用户真实的全关。幂等，且 register 后端的 schema 缺省刻意写成 `0`（旧 `update()` 写的是 `?? []`，那个后端同样会留下无标记的 `[]`）。
  - **改法（收敛口径）**：新增 `convergeQoderSelection(stored, live, catalog)`——**收敛只在实时目录上做**，兜底表阶段不按白名单筛（它是能力占位，且与白名单不是同一套词汇）；`[]` 在两种阶段下都生效。`listModels`、状态面勾选标记、hub 概览三处读同一个函数。
  - **改法（预热与事件）**：新增 `persistedQoderModelRecord` / `parsePersistedQoderModelEntries` 这一对互为反函数的序列化器（顺带修掉 `is_reasoning` 按 `reasoningEfforts.length > 0` 写、会把 toggle 形态推理模型抹成不推理的问题）；启动时 `void warmQoderCatalogOnStartup(...)` 非阻塞预热，先读磁盘快照回填、再让上游刷新跑在背后；`refreshCatalog` 改为返回「目录有没有真的换掉」，只有变了才 `ctx.emit('llm/adapters-updated')`。
  - **改法（自动取目录）**：`GET /status` 在应答背后自动触发一次目录刷新（复用 `QuotaRefresh`，用 `force: false` 让 30 分钟 TTL 与 in-flight 去重生效）；客户端首屏拿到 `catalogRefreshing` 就静默补拉一次，最多一次，不设 busy、不弹错。「刷新目录」按钮保留为强制出口。
  - **验证**：`npm run typecheck` 0 错误；全量 `npx vitest run` **282 文件 / 4626 passed / 7 skipped**；`npm run build` 通过。冷启动回归用例**验证过先红后绿**（把规则改回旧实现时它报 `expected 0 to be greater than 0`）；快照读写不对称用真实文件对拍过（旧解析器 0 条 / 新解析器 2 条）；三态迁移用真实落盘文件跑过完整往返（迁移 → 幂等 → 全关不被翻回 → 全选回到 `null`）。

- **[qoder] 模型行只有名字：窗口、是否收图、思考档位、输出预算现在逐行写在勾选行下面**
  - **现象**：Qoder 卡的模型清单每一行只有一个模型名，用户勾选时看不出这个模型能收多长的上下文、收不收图、有几档思考——与同一屏里的 OpenDesign 卡形成反差（那边一行写全）。
  - **真因**：不是 host 没数据。[useQoderSection](../src/client/qoder/useQoderSection.ts) 拿到的 `QoderModelOption` 里 `contextWindow` / `supportsImages` / `reasoningEfforts` / `defaultMaxTokens` 都在（能力字段一律来自目录端点，随包兜底表也有逐模型事实），而是 [QoderSection.tsx](../src/client/qoder/QoderSection.tsx) 当时**刻意不把 hint 传给 ModelChecklist**——那次的需求是「模型行下面不需要介绍文字」，被误读成了「不要任何能力行」。
  - **改法**：新增 `qoderModelRowHint()`，由 DTO 字段生成一行**数据**（`1M · text+image · 档位 low/high · 输出 131k`）并传给共享 ModelChecklist；散文式介绍仍然不进这一行。目录不给档位的模型写「无档位」而不是留空或套默认三档。共用新增的 `formatTokenCount()`（百万位保留两位、千位取整），二进制窗口不再渲染成 `1048576` 或 `131.1k`。
  - **顺带修掉一个真 bug**：落盘快照的写入侧只写了 `is_reasoning`，没写 `thinking_config`，而回读侧的档位只从 `thinking_config.enabled.efforts` 取——于是**重启后所有推理模型都变成「无档位」**（模型是真推理模型，档位在磁盘上被丢了；重启前一切正常，所以只在冷启动那一眼看得出来）。现在写入侧按上游 effort 形态把梯子写回去（toggle 形态写 `enabled: {}`，不可关闭的写不带 `disabled`），读写仍是同一个 `readQoderThinkingConfig`，互为反函数。
  - **验证**：`test/qoder-ui.test.tsx` 新增一例，钉住三行不同能力的摘要（单模态两档 / 多模态两档 / 无档位）与用户覆盖窗口按覆盖值显示；`test/qoder-model-catalog.test.ts` 新增两例，用生产写入侧 → 生产读取侧往返，断言梯子、可关闭性、图片与窗口都不丢（老快照缺字段时仍是原来的兜底，不炸）；全量 typecheck 与 vitest 通过。

- **[opendesign] 新增第十三条订阅线路：OpenDesign（open-design.ai 订阅，浏览器设备授权 + API Key）**
  - **协议面**：OpenAI Chat Completions 流式对话，网关 `https://amr-link.open-design.ai/v1`，`Authorization: Bearer` 鉴权。网关主机与 `/v1` 拼写转录自官方 Cloud 控制台的 quick-setup 包（它给 DeepSeek Harness 推荐的正是 Chat Completions），四个协议端点均经未认证探测确认（401 包络符合各自协议）。
  - **登录一：浏览器设备授权（主路径）**。按官方 `vela login` 的公开 HTTP 契约重写：`POST /api/v1/cli/device-authorizations`（`{host, profile, cliVersion}`，**实测** 201 返回 deviceId / userCode / deviceSecret / activationUrl / pollIntervalSeconds），用户在浏览器确认后 `POST …/{deviceId}/token` 轮询取回 `vela_ctrl_…` 控制 Key + `sk-amr-…` 运行时 Key + 账号身份（字段名据上游 issue #8870；pending 帧的 null 形状也是实测的）。判定凭证「到位」看**字段在不在**，不看 status 字符串；取消过的流程绝不因迟到的确认而落号；宿主自身不打开浏览器（`test/login-opens-browser-once.test.ts` 钉住）。
  - **登录二：粘贴 API Key（回退）**。控制台（工作区 → API Keys）签发，仅用于对话。`OPENDESIGN_API_KEY` 环境变量可投射首个账号；Key 测试读免费的目录端点，不花额度。
  - **模型目录**：随包 37 个聊天模型（id、显示名、美元单价逐字转录自官方公开价目接口 `/api/v1/public/model-prices`），登录成功或添加 Key 后自动同步一次实时目录（`GET /v1/models`），同步条目持久化进设置文档，重启无需网络；目录真的变了才发 `llm/adapters-updated`。官方不公布各模型上下文窗口，默认 128k，卡片可按模型覆盖。
  - **每模型能力（窗口 / 输出上限 / 是否收图 / 推理档位）**：原先一律 128k + 固定三档，现在随包表按模型带上真实取值——转录自本仓库已核对的同族模型表（command-code 官方注册表、cline-pass、Claude、Antigravity；冲突以 cline-pass 为准，注册表的 `off` 译成 DSH 的 `none`）。**浏览器授权账号还会读 AMR 控制面目录**（`GET /api/v1/models`，`metadata.contextWindowTokens`，`public_model_*` id 按字母数字归一），把上游真实窗口写回；用户覆盖值 > 实时目录 > 随包表 > 默认。`minimax-m3.1-flash`、`muse-wonder` 无同族表可核对，保留默认并在计划文档列名，不猜。
  - **额度（钱包余额）**：只有浏览器授权账号带控制 Key，故只有它们能读 `GET /api/v1/wallet/balance`（`balanceUsd` 字符串）；余额显示在账号行与输入框胶囊（胶囊只显示主账号，$0 才转红）。上游只给当前余额、没有可对照的总额，所以**不画百分比额度条**；钱包 401/403 按上游语义（OPEND-3553）只作「读不到」显示，绝不标记账号、绝不影响对话。粘贴 Key 的账号没有控制 Key，卡片会说明并指向控制台。
  - **验证**：`npm run typecheck` 0 错误；新增 7 个 opendesign 套件（设备流 / 路由 / 适配器 / 映射 / 目录 / 契约 / UI）并给 `login-opens-browser-once` 与既有计数断言（TAB_IDS、卡片名、开关数、槽位 order 46）各追加一项；全量 `npx vitest run` 与 `npm run build` 通过。**未用真实订阅联调**：设备授权的创建/轮询响应是实测的，批准后的帧未观察到（据 #8870 推断且以字段存在为准），对话链路未与真实 Key 联调——清单见 `docs/opendesign-line-plan.md` §5。

## 0.33.0 - 2026-10-20
- **[qoder] 看板上的 Qoder 卡片用的是字母 Q，不是官方标志——现在换成官方那张 412×412 应用图标**
  - **现象**：设置页订阅列表里其余线路都是自家标志，只有 Qoder 是一个灰底字母方块。
  - **真因**：[brand-icons.tsx](../src/client/hub/brand-icons.tsx) 里那条注释给出的理由是「官方 favicon 是一枚 73 KB 的复合字形，体量不适合内联」。那个 73 KB 确实存在——但 `https://qoder.com/favIcon.svg` 现在返回的是**整站 HTML**（73,379 字节，HTML 长度不是图标大小），页面真正挂的图标是 `<link rel="icon" type="image/png">` 指向的一张 alicdn PNG。于是「太大所以不做」这个判断建立在一次看错的抓取上。
  - **改法**：`ProviderBrand` 新增 `image` 形态（data URI + `fit`），`BrandTile` 在它有值时画 `<img>` 并铺满底砖；Qoder 用官方 412×412 PNG（4,990 字节，sha256 `2276f0f8…26f3d`，2026-10-21 抓取 HTTP 200），base64 后 6.6 KB。旧注释连同 monogram 一起删掉，换成带 URL / 抓取时间 / 字节数 / 校验和的出处。
  - **验证**：`npm run typecheck` 0 错误；`test/hub-overview-ui.test.tsx` 新增一例断言 Qoder 卡渲染 data URI 且不再出现 `dsh-hub-brand-mono`；全量 `npx vitest run` **280 文件 / 4572 passed / 7 skipped**。
- **[qoder] 新增第十二条订阅线路：Qoder（全球区 qoder.com / 中国站 qoder.com.cn）**
  - **协议面**：Qoder 自有的 COSY 签名对话协议（`POST {base}/algo/api/v2/service/pro/sse/agent_chat_generation`）——AES-128-CBC 加密的 UserInfo + RSA-1024 包裹的会话密钥 + canonical MD5 签名、自定义 Base64 alphabet + 三段交换的 body codec、外层信封包 inner JSON 的明文 SSE。全部算法按 Liki4/qodercli2api 的全合成 frozen fixtures（qodercli v1.1.34 互操作基线）**逐字节锁定**（`test/fixtures/qoder/` vendored，`test/qoder-cosy.test.ts` 8 例），并与 simonsmh/pi-provider-qoder 的 live 验证实现互相印证。
  - **登录三路径**：浏览器设备流（仅全球区，challenge/verifier 轮询，不开本地回调端口，host 不自行开浏览器——`test/login-opens-browser-once.test.ts` 钉住）、手动粘贴 PAT（`jobToken/exchange` 兑换，PAT 本体留在 host 加密存储里供过期重兑换）、adopt 只读导入本机 qodercli 登录态（`~/.qoder/.auth/user`，AES 解密由 fixture 锁定；**区域不猜，是对两区 userinfo 各探一次探出来的**）。
  - **账号模型**：多账号号池，凭据**会过期、可刷新**（提前 1 小时，逐字上游文档；PAT 来源重兑换、其余走 refresh_token 轮换），两区账号可同池共存（区域是凭据的属性）。
  - **模型与额度**：目录实时发现（COSY 签名的 `/algo/api/v2/model/list`）+ 随包能力兜底表；COSY 版本每日跟随官方 CLI release feed（落后会拿到缩减目录）；能力一律来自目录字段（`max_input_tokens` 那个陈旧地板不信）。额度卡片读 `/api/v2/quota/usage`（**非公开个人端点**，失败绝不影响模型请求），三只桶（个人/加购/组织包）分开画绝对量；订阅无公开单价，整页只有 token 与 Credits 数字，没有金额。
  - **验证**：`npm run typecheck` 0 错误；新增 9 个 qoder 套件；全量测试与 build 通过。**未用真实账号联调**（mock + frozen fixtures 验收），联调清单见 `docs/qoder-line-plan.md` §9。
- **[kimi-code] K3 跑到一半突然整轮失败，红条上只有一个 `terminated` 配 `UNKNOWN`——现在它是可重试的 `TRANSPORT`**
  - **现象**：`k3` 的长回答（截图那次已经执行 27 次思考、调用 30 次工具）偶发中断，界面是「本轮运行失败 terminated」，右侧徽标 `UNKNOWN`；手动重发一次立刻恢复。
  - **真因**：连接在响应体中途被掐断时 undici 抛的是裸 `TypeError: terminated`——它自身不带任何错误码，真原因（ECONNRESET、对端关闭、body timeout）只挂在 `.cause` 上。[adapter.ts](../src/host/kimi-code/adapter.ts) 的读流循环只改写 mapper 已经定性的 in-band 错误，其余原样 `throw error`，于是这个裸值一路漏到 harness：`normalizeLlmFailure` 对它只能归一成 `UNKNOWN`，而 `UNKNOWN` 不在本线路的 `retryableCodes`（RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT）里——一次断连就把整轮判死，连一次自动重试都没有，同时还把 `.cause` 丢掉，报告里连发生过什么都说不出来。
  - **对照**：同仓库 codex 线路早为同一形状写过 `streamFailure()`（[responses-client.ts](../src/host/responses-client.ts)），claude 线路有 `outputStarted ? PROVIDER_ERROR : TRANSPORT` 的分支；kimi 是唯一照旧写法留下的那条。
  - **改法**：新增 `streamFailure()`（[adapter.ts](../src/host/kimi-code/adapter.ts)），把逃出读循环的非 `LlmError` 值改判成 `TRANSPORT`，并把 `.cause` 链拼进消息（`Kimi Code stream failed: terminated: read ECONNRESET`）；调用方取消仍是 `ABORTED`，本线路自己定性的 `LlmError` 原样通过。`assertStreamComplete` 那条同类形状——连接干净结束、但始终没等到终止事件——同步从 `PROVIDER_ERROR` 改成 `TRANSPORT`（[mapper.ts](../src/host/kimi-code/mapper.ts)），两种「说到一半没了」都交给 harness 的退避重试（最多 3 次，1.5s–15s）。
  - **为什么已经出字也重试**：失败的那次 attempt 由 DSH 记成 `assistant/attempt`——不进行模型历史、也不作为正文渲染（宿主 `turn-process.ts` 的 `visibleAssistantEvent` 对 attempt 恒为不可见），工具调用要等流结束才执行，所以重试既不会让模型看到重复内容，也不会重跑工具；用户看到的只是已流出的那段字被重试的那一次顶替，比整轮作废划算。
  - **验证**：`npx vitest run test/kimi-code-adapter.test.ts test/kimi-code-stream-idle.test.ts test/kimi-code-mapper.test.ts` **90 passed**（新增 3 条断流用例；把 `throw streamFailure(...)` 临时改回 `throw error` 时，断流用例当场复现裸 `TypeError: terminated`，证明用例咬得住）；`npm run typecheck` 0 错误；全量 `npx vitest run` **270 文件 / 4491 passed / 7 skipped**。
- **[minimax-code] `/video` 不再是「先选档位、再往输入框塞一段模板」：命令行有了图标，档位搬进面板，面板也终于不再把整页压暗**
  - **现象**：斜杠菜单里 `/video` 是**唯一一行没有图标**的，混在「压缩 / 权限 / 模型 / 导出」里明显没对齐；点它先弹一个只有「常用档位 + 自定义…」的小列表，选中任何一档都会把一整段 `用 minimax_generate_video 生成视频：prompt=（在这里写画面描述）…` 灌进输入框，用户还得回到那段话里找该改哪一处；而「自定义…」打开的面板盖着一层半透明遮罩，整页对话被压暗，参数又是 9 个同权重字段竖着排下来。
  - **改法（[video-command.ts](../src/client/minimax-code/video-command.ts)）**：`popupSelect` 换成 `action`——命令只做一件事：打开面板。图标走宿主的 `CommandContribution.icon`（[`video-command-icon.tsx`](../src/client/minimax-code/video-command-icon.tsx)，按 `IconProps` 的 `{ size, className }` 同形自绘，因为 `dsh-client-ui-primitives` 的 `lib` 是宿主装配产物、插件装不到）。**宿主侧限制**：`ui-commands` 的 `matchEnter` 只在裸命令时把一行交给客户端贡献（`if (!bare) return undefined`），所以「`/video` 后面直接写描述」做不到；改为**打开时把输入框里已有的文字当成画面描述带进来**（`composerDraftOf` 读 `InputState.draft`，并剥掉可能残留的前导命令 token）。
  - **改法（[VideoFormDialog.tsx](../src/client/minimax-code/VideoFormDialog.tsx) / [styles.ts](../src/client/minimax-code/styles.ts)）**：去掉遮罩，面板变成阴影浮起的居中浮层（`margin:auto` 保住「内容太高仍可滚动」），点浮层外仍然关闭；版面按「先说画面、再说参数」重排——描述占最大位，下面一排**档位胶囊**，再一行模型/时长/分辨率，比例按联动规则锁死或可选，水印与参考媒体收进「更多参数」。
  - **参考媒体**（新增 [video-media-input.ts](../src/client/minimax-code/video-media-input.ts) 与 [video-media-dropzone.tsx](../src/client/minimax-code/video-media-dropzone.tsx)）：四排纯文本框换成四个媒体块，**浏览 / 拖拽 / 粘贴**三入口合一，路径显示成可移除的标签。桌面端靠 `__DSH_HOST_PATHS__.pathFor` 把 `File` 还原成真实绝对路径；拿不到路径时如实提示而不是编一条。`file://` 地址还原成本机路径；`http(s)` 链接里**只有 `cdn.hailuoai.com` 被接受**（宿主 `assertMinimaxCdnUrl` 实测只读这一个主机），其余公网地址当场拒绝——否则会变成计费之后才被服务端打回。CDN 参考视频读不到时长，所以每出现一条就长出一行「它的时长」，填了才进请求（宿主 `MINIMAX_VIDEO_REFERENCE_DURATION_REQUIRED`）。
  - **两处回调**：① 档位胶囊原本会折成两行（三个全名并排塞不进 600px），改成`grid-auto-flow:column` 等宽一行，胶囊上只留 `H3 · 4秒` 这类短标签，分辨率与比例挂在 `title`/`aria-label` 上仍然查得到；② 每个媒体块补了一行**手填入口**——路径与 `@工作区文件` 都收（`stripReferencePrefix` 去掉那个前缀，因为工具参数要的是普通路径），回车即添加。
  - **版面再调整**：面板从 `600px` 加宽到 `880px` 并改成两栏（左栏只放**画面描述**，右栏放档位、参数与参考媒体，≤720px 时折回一栏）；拖拽区与输入行**合并为同一个框**——已收下的标签在上、输入行贴底，整块都是放置目标；输入框里的 `@` 现在会弹出**真实工作区候选**（新增 [video-workspace.ts](../src/client/minimax-code/video-workspace.ts) 包住宿主 `remote.workspaceFiles.list`：`@` 后的目录片段决定列哪一层，选中文件即入列、选中目录则继续下钻，`Tab` 取第一项、`Esc` 先收候选再关面板）；宿主没有这条远端时自动退化为纯手填，不报错。
  - **两栏落地后的三处修正**：① 描述框的 `width:100%` 加上左右内边距把它**顶出了栏宽**，文字一路压到右栏的「档位」标签上——补 `box-sizing:border-box`，两栏间距同时从 16px 放到 28px；② 展开「更多参数」后左栏只剩一小块输入框、下半截全空——描述框改为跟随右栏一起长（`flex:1` 一路传到 textarea，上限 520px）；③ 左栏标题行的「已带入输入框里的文字」提示与右栏列头贴在一起，允许换行并在挤不下时省略。
  - **验证**：`npm run typecheck` 0 错误；全量 `npx vitest run` **270 文件 / 4488 passed / 7 skipped**（新增 `test/minimax-code-video-media-input.test.ts`，扩写命令与面板两个套件）；`npm run build` 通过。

## 0.32.0 - 2026-10-20
- **[cline-pass] 凭据后端读不出来时不再吞掉 `CLINE_PASS_API_KEY`：环境变量与密钥环是两条独立来源**
  - **现象**：在**没有 Secret Service 的 Linux 环境**（裸 CI runner 最典型）里，`cline-pass` 的账号列表是空的，即使显式导出了 `CLINE_PASS_API_KEY`——于是「随包内置的密钥改用环境变量注入」这条文档化的用法在这些环境里**静默失效**。
  - **真因**：`account-pool.ts` 的 `legacyAccount` 投影第一行就是 `await store.read()`。读取平台加密后端在 Linux 上要有个解锁的 keyring；没有就**抛错**，而这一抛把后面那句 `ambientCredentials()`（读环境变量）一起带走了——**两个本来互不相干的来源被串成了一条链**。Windows 有 DPAPI、macOS 有 Keychain，所以本机从未暴露，只有 CI 红。
  - **改法**：`store.read().catch(() => null)`——密钥环答不上来就当作「没有已存凭据」，环境变量照常投影。**不是妥协**：环境变量本来就不需要密钥环可读，它从来没有依赖过存储。
  - **验证**：`test/cline-pass-plugin.test.ts` 新增一例把 `store.read` 打桩成 reject 并断言环境变量投影仍然生效（**5 passed**）；同线路另外 2 个套件（`account-refresh` / `routes`）一并回归通过。
- **[cline-pass] 高级设置与整站版式对齐：输入框终于有主题样式，六行数值与三行开关各归其位**
  - **现象**：设置页「高级设置」里的六个输入框是**浏览器原生外观**（白色实心框 + 粗边框），与旁边 `.dsha-select` 的深色圆角控件格格不入；原因是 [styles.ts](../src/client/cline-pass/styles.ts) 用了 `.dsha-input` 这个类名，而**全站样式表从未定义过它**——其他线路的输入框都自带各自的 `-control input` 规则，本线路抄了类名没抄规则。
  - **错位**：原布局用一张双列 Grid（`.dshcp-field`）把所有控件塞在右半屏，而 `<select>` 被 `.dsha-select` 的 `max-width:220px` 卡住，于是**输入框顶到最右、下拉框缩在中间**；「在模型选择器中列出网关目录的额外模型」的复选框被 Grid 推到距左 240px 处，与下方「注册 `cline_pass_*` 管理工具」那个贴右的复选框**不在同一条竖线**上。
  - **说明串了行**：`t.pinSpellingHint`（「网关可能在两次请求间切换管线…」）被写在整张 Grid **下方**，视觉上成了「列出网关目录额外模型」的副标题，而它真正的 `t.exposeCatalogHint` 根本没渲染。
  - **改法**：① 补上 `.dsha-input` 的主题样式（`--dsw-alias-bg-layer-2` 底、`0.5px` 边框、`7px` 圆角、`focus-visible` 描边），与 `.dsha-select` 同一套 token；② 六个数值行改用共享 `.dsha-row`（左标签右控件），右侧统一 `240px` 定宽（`.dshcp-adv-control`），数值与地址分别用等宽字体（`.dshcp-adv-num` 右对齐 / `.dshcp-adv-mono`）；③ 三行开关改用共享 `.dsha-pref-row`（左侧粗体标题 + 灰字说明、右侧 `.dshcp-check` 复选框），三枚复选框在右侧对齐；④ 每句提示归位到它自己那一行的标题下，并补回漏掉的 `t.exposeCatalogHint`。
  - **验证**：`npm run typecheck` 0 错误；`test/cline-pass-section.test.tsx` **12 passed**（新增一例断言 6 行 `.dsha-row` + 3 行 `.dsha-pref-row` 且每行副标题与自己的标题配对）；`npm run build` 通过。
- **[进展更新] 面板正文终于能画代码块、公式与 mermaid：不再把源码原样摊在读者面前**
  - **现象**：进展正文走的是本插件自己的 `MarkdownLite` 渲染器（平台那个 `MarkdownText` 的 lib 是浏览器构建，顶层 `import css from X.module.css` 会让任何 Node/vitest 导入方直接失败），而它只认段落、列表、GFM 表格、行内代码、粗体与标题——于是正文里只要出现围栏代码块或公式，**源码就逐字显示出来**。
  - **改法（[markdown-lite.tsx](../src/client/progress-updates/markdown-lite.tsx)）**：加围栏代码块（按 CommonMark 的闭合规则，**未闭合的围栏吞掉剩余全文**，所以流式输出永远不会漏出反引号）与 KaTeX 公式（行内 `$..$` / `\(..\)`、块级 `$$..$$` / `\[..\]`）。KaTeX 的 HTML 经 `DOMParser` 映射成 React 元素，**不走 `dangerouslySetInnerHTML`**，渲染器「无注入」的性质得以保持；美元符号的判定照抄平台语法守卫，因此「prices $5 to $10」仍然是散文。
  - **改法（[renderer.ts](../src/client/mermaid/renderer.ts)）**：语法关键字表从 10 种扩到 mermaid 11 能识别的 **47 种**（journey、quadrantChart、C4Context、sankey-beta 等此前**根本看不见**）；并且旧代码只匹配**行首**关键字，于是非常常见的 `%%{init}%%`、注释与 frontmatter 前言会把一张本来合法的图判死——新增 `stripMermaidPreamble` 在匹配前剥掉它们。横幅语言标签改读文档化的 `[data-code-block-banner]` 钩子，而不是 `firstElementChild`（后者的 `textContent` 是语言名加复制按钮文案）。
  - **一个容易踩空的点**：平台对 mermaid 围栏**不会**打印 "mermaid"（高亮器没有 mermaid 语法，`CodeToolbar` 回落到 `codeBlock.title` 占位符）。所以那个标签对特定语言是**否决票**、对 mermaid 是**显式放行**，而占位符的含义是「没有标签」，此时由关键字表说了算。
  - **依赖**：`katex` 进 `dependencies`（`^0.18.7`，平台基线钉的同一个版本）；它的 CSS 与字体仍来自宿主页面，所以 bundle 只是变大，不会多打包一份样式表。
  - **验证**：`npm run typecheck` 0 错误；新增 [`test/markdown-lite.test.tsx`](../test/markdown-lite.test.tsx) 与扩写的 [`test/mermaid-renderer.test.ts`](../test/mermaid-renderer.test.ts)；全量 `npm test` **268 文件 / 4452 passed / 7 skipped**。
- **[antigravity] 上游 5xx 与「根本没连上」不再判本轮死刑：按可重试码上报，交给宿主的退避重试**
  - **现象与真因**：个别轮次直接失败并显示 `Antigravity API error (500): No response`（徽标 `PROVIDER_ERROR`），手动重发立刻能过。上游那次 500 确实是瞬时抖动，但**这条线路把它归成了终局错误码**：`adapter.ts` 里非 429 的非 2xx 一律抛 `PROVIDER_ERROR`，而这条线路的 `providerRetryPolicy()` 返回 `undefined`，宿主因此套用默认策略，默认可重试码只有 `EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT` —— `PROVIDER_ERROR` 不在其中，`llm-retry` 一次都不会退避重试，直接把这一轮判死。
  - **还有一个会撒谎的状态码**：`fetch` 在**每个**端点上都抛错（DNS / TLS / 连接被重置）时根本没有 `response` 对象，而旧代码用 `response?.status ?? 500` 补了一个 **500**，于是"根本没连上"和"上游真的回了 500"在界面上长得一模一样。
  - **改法**：① 所有端点都没拿到 HTTP 响应 → `TRANSPORT`（带 `cause`），不再伪造 500；② `status >= 500` → `SERVER`；③ 400 / 401 / 403 / 404 仍是 `PROVIDER_ERROR` 终局，429 的两条既有判决不变。瞬时故障从此由宿主的 5 次退避重试（500ms 起、上限 10s）接管，真正被拒的请求仍然当场失败。
  - **验证**：`npm run typecheck` 0 错误；`npm test` **268 文件 / 4429 passed / 7 skipped**。`test/antigravity-adapter.test.ts` 新增 1 例（全端点 `fetch` 拒绝 → `TRANSPORT`），503 那条断言的 code 由 `PROVIDER_ERROR` 改为 `SERVER`，其"端点优先级"的本意不变。
- **[cline-pass] 新增第 10 条订阅线路：Cline Pass（WorkOS OAuth 登录 + 上游渠道钉住）**
  - **范围**：把 MIT 许可的 [`dsh-cline-pass`](https://github.com/yhshzh/dsh-cline-pass) 的功能按本仓库的线路规范兼容移植为独立线路 `cline-pass`，复用共享内核（`AccountPoolCore`、并发闸、空闲看门狗、请求图片预算、`claimProviderRoute`、账号卡片 / 模型清单 / 上下文编辑器 / composer 胶囊），**不改动任何既有线路的行为**。
  - **登录**：Cline 账号走 **WorkOS 设备码 OAuth**（与官方 CLI 的 `cline` / `cline-pass` 同一条链），浏览器确认后账号自动入池；access token 以 `Bearer workos:<token>` 发送，到期前自动 refresh，轮换后的 refresh token 先落盘再使用；`invalid_grant` 标记账号失效并要求重新登录，网络/5xx 不误登出。静态 API Key 保留为兼容回退。端点、client id 与 `workos:` 前缀转录自 Cline 官方开源仓库（`sdk/packages/core/src/auth/cline.ts`、`auth/provider-auth-registry.ts`、`sdk/packages/shared/src/runtime/cline-environment.ts`，commit `ca7402c`，2026-10-20）。
  - **能力**：OpenAI Chat Completions 流式（文本 / reasoning / 工具调用 / 图片）；多账号（OAuth）或 API Key 顺序 / 轮询 / 粘性调度、429 冷却、401/403 失效标记与换号；**上游渠道探测 / 逐渠道校验 / 钉住 / 排除**，`strict` 与 `preferred` 两种模式，首个 token 前故障转移；两种管线写法默认都写（`provider.*` 与 `providerOptions.gateway.*`），并以响应回读的实际渠道判定钉住是否被采纳；官方目录（`recommended-models` + models.dev + 上游网关）刷新；按账号读取 5 小时 / 周 / 月额度；进程内请求历史（含失败尝试链与 token 用量）；8 个 `cline_pass_*` 管理工具默认不注册，卡片内可开启（重启生效）。
  - **注册点**：`src/index.ts`（线路工厂 / 路由 / hub 摘要 / dispose / 导出尾部）、`CONTROLLED_PROVIDERS`、`DIAGNOSTIC_PROVIDERS`、`hub/providers.tsx`、`hub/brand-icons.tsx`、`client/index.tsx`（locale / 样式 / 胶囊 order 44），以及既有计数断言各追加一项。
  - **传输**：对"请求尚未发出"的 TLS/connect 失败自动重试 2 次，并在最终错误里说明"未到达网关、钉住未生效"；实测本机到 `api.cline.bot` 的 Node TLS 握手会间歇失败（同一时刻 curl 正常、IPv6 不可达），这与上游钉住无关。流中段断流不重试，避免重复计费。
  - **安全**：OAuth access / refresh token 与 API Key 只进平台加密凭据库（DPAPI / Keychain / Secret Service），响应与日志均不出现原文；登录流程 DTO 逐字段投影；所有写路由同源校验；错误信息最多回显上游一行原因。
  - **文档与品牌**：新增 [`docs/cline-pass-line-plan.md`](docs/cline-pass-line-plan.md)（每个常量的出处、决策、**未验证清单**）；README 增加线路章节与路由表；协议证据矩阵增加一行；hub 卡片改用 Cline 官方标记（`assets/branding/logos/cline-icon-white.svg` + 官方 app icon 的 `#343B42` 底砖），不再用字母占位。
  - **验证**：`npm run typecheck` 0 错误；全量 `npx vitest run` **267 文件 / 4390 passed**（在 upstream 0.31.0 之上新增 8 个测试文件、68 例）；`npm run build` 与 `npm pack --dry-run` 通过，`lib/types/host/cline-pass/*` 已进包。

## 0.31.0 - 2026-10-20
- **[minimax-code] 视频生成现在能带素材、选比例：首/尾帧、参考图/视频/音频、任意比例与 AIGC 水印**
  - **为什么能带素材**：上游那套媒体工具走的**不是**平台 API Key，而是**订阅网关** —— 和我们 Messages 线路同一个 origin、同一把订阅令牌、四个请求头。所以生成视频不需要额外配 Key。
  - **最容易错的地方**：**参数名 ≠ 发给服务端的字段名**。`inputImagePath` 上线是 `input_image`、`referenceImagePaths` 是 `reference_images` —— 照参数名直接发，全部会失败。映射在媒体准备层里写明。
  - **比例是联动的，不是照抄**：给了首/尾帧 → 服务端**强制** `adaptive`（用户给的值会被改写）；有参考媒体 → 缺省 `adaptive`；纯文本 → 缺省 `16:9`，且**`adaptive` 会被本地拒绝**（纯文本没有可自适应的对象，发出去只是白花一次计费的请求）。
  - **两处刻意偏离上游**：① H3 家族缺省分辨率是 `2K`——但**只在 `2K` 属于该模型合法集时才下发**（H3-Max 实测只收 `480P`/`768P`，照抄会让每个省略分辨率的 H3-Max 调用都变成「必然被拒的计费提交」）；② 参考视频的时长**本地文件自己从容器读**（`mvhd` box），**不引入 ffmpeg 依赖**、也不要求用户填——只有公网 URL 才需要，因为服务端不下载它、算不出长度。
  - **重复提交会被拒**：生成是**计费的**，而模型可能在一轮里调两次同一个工具。同一会话同一轮里的**同一份 body** 只发一次（请求**发出前**就记下，所以失败的那次也不会被重发成第二次扣费）。**但没有会话标识时这个防护不启用**——键会退化成「只有 body」，两个不同的生成会被误判成重复，**误杀比漏杀更糟**。
  - **文件上传**：本地素材走我们**已经实测跑通**的那条通道（预签名 PUT → `cdn_url`），并带上上游实测的 `category`。第三方公网 URL **本地就拒绝**——实测两个能取到正确 MP4 字节的独立主机，服务端一律拒绝（原话 `video_info.url could not be used as a media source`）。
  - **验证**：全部用 mock 单测（本轮**没有跑真实生成**）。上游契约逐行比对自 `MiniMax-AI/minimax-code` 的 `tool-defs.ts` / `submit-video-generation.ts` / `file-transfer.ts`。
- **[minimax-code] 视频工具终于有了用户能碰到的入口：`/video` 命令 + 设置页的默认参数与生成历史**
  - **之前只能用自然语言触发**，模型自己决定调不调；而参数并不显然（比例会被改写、每个模型的时长与分辨率合法集不同）。
  - **`/video`**：斜杠菜单里列出**实测合法**的预设档，再加一行「自定义…」打开完整表单（提示词/模型/比例/时长/分辨率/首帧/末帧/参考图/参考视频与时长/参考音频/水印）。**只填进输入框、不直接发送** —— 用户得先看见联动把它的参数改成了什么。
  - **只在 minimax-code 线路上出现**：斜杠菜单的可见性判据读会话的 `modelSelection` 投影（宿主自己就是这么读当前模型的），别的线路上**菜单里根本没有这一行**；工具本身还有一道 provider 门禁。
  - **参数联动在表单层就处理完**：给了首帧 → 比例选择器**消失**，只显示强制值和理由；纯文本 → `adaptive` 根本不在选项里；换了模型 → 时长与分辨率收窄到该模型的实测合法集。
  - **设置页**新增两格：**默认参数**（存浏览器，纯 UI 起手值）与**生成历史**（存宿主，因为写它的是工具执行；沿用仓库惯例走平台加密后端，**只存路径与数字、不存视频内容**）。
  - **两处「源码里有、产品里没有」的修复**：`remote.workspaceFiles` 是独立服务名不是 `remote` 的属性（照属性读会被 Cordis 的属性守卫抛错 → 每次读视频都失败）；`documentPreviews` 由宿主 `reflect.provide` 且**晚于本插件激活**（照 `apply` 瞬间抓一次 → 侧边栏预览视频从来不会生效）。
- **[进展更新] 面板记录改为从会话日志投影折叠：重开对话、刷新页面、宿主重启之后历史还在**
  - **现象**：右侧栏「进展更新」面板的记录**完全没有持久化** —— 进展只活在一个进程内的环形缓冲里（[`store.ts`](../src/host/progress-updates/store.ts) 的 `MAX_UPDATES = 50`），[`index.ts`](../src/host/progress-updates/index.ts) 按会话分桶存进一个 `Map`，卸载时 `stores.clear()`。重开对话、刷新页面、宿主重启，面板就空了。
  - **数据其实一直在**：`progress_update` 的每次调用都是一条会话事件，早已被 DSH 持久化。注意它有**两种形状**：原生调用落 `tool/call`（`arguments` 是模型吐出的 JSON 原文），而 PTC 模式（模型只看得见 `run_code`，把 `progress_update` 当子调用发出去）落 `tool/ptc-dispatch`（`arguments` 是**已解析的对象**，且那一条 `tool/call` 的 `name` 是 `run_code`）。丢的只是"从日志里把它读回来"这一步。
  - **改法（新增 [`projection.ts`](../src/host/progress-updates/projection.ts)）**：登记一个会话投影单元，把日志里的 `progress_update` 折叠成一条条进展，**日志成为唯一真源**。`apply` 认**两种**形状（`tool/call` + `tool/ptc-dispatch`，都要求 `name === 'progress_update'`），各按自己的参数形状取 `{ title, message }`，`at` 取事件时刻；其余任何情况（两种都不是、不是这个工具、参数不是合法 JSON / 不是对象、`message` 不是字符串、缺 `seq`/`time`）**一律返回同一个 state 引用且绝不抛错** —— 这是日志重放路径，抛一次就毁掉整条折叠链。
  - **折叠语义变了就 +1**：`stateVersion` 因此是 **2**。缓存按 `(sessionId, key, ver, seq, val)` 落盘，而上一版按"只认 `tool/call`"的语义已经写进了一份 `{ver:1, seq:…, val:{updates:[]}}` 的空数组；版本不升的话它会被当成有效 checkpoint 续用，面板会一直空着。
  - **id 用 seq，还带上会话 id**：`pu-<seq>-<sessionId>`。时间戳会随重放时的时钟漂移，seq 不会，同一段日志重放两次得到逐字相同的 id（客户端 `sameList` 按 id 比较，面板也拿 id 当 React key）。后缀解决另一半问题 —— 读值要合并整棵委派树，而 seq 在每个会话里都从 0 开始，只带 seq 会让根会话与子会话的第一条进展撞 id。
  - **改法（[`index.ts`](../src/host/progress-updates/index.ts) 的 `updatesOf`）**：**先投影、后内存**。投影路径用 `sessions.get(id)` 拿到会话对象，再用 `sessionProjections.stateOf(session, 'progressUpdates')`（没有就退 `snapshot` 的 wire 切面）读值；**整棵委派树共用一份进展**的语义照旧保留 —— 沿 `header.parentSession` 把 `sessions.list()` 里活跃的子孙找回来（深度上限 16，与 `nudge.ts` 的 lineage 走法同一个数），按 `at` 升序合并后仍按 `MAX_UPDATES` 截断。会话/投影服务缺席、会话还没 attach、投影登记被拒 —— 都**安静回退**到内存 `Map`，行为与今天完全一致。
  - **内存 `Map` 没有删**：它同时承担催促计数（`roundsSinceUpdate`/`nudges`）与降级路径；HTTP 路由、催促逻辑、工具注册、提示词分节一个字没动，客户端取数通道也仍是原来的 2 秒轮询。
  - **兼容性**：`@deepseek-ai/dsh-session-projection` **不在** peerDependencies 里，运行时**不 import** 它 —— 投影定义按结构化类型自己声明（同 `nudge.ts` 的 `NudgeSessionLookup` / `TurnBoundaryLookup`），服务只经 `ctx.get('sessionProjections')` 读取，缺席就降级。`zod` 因此进 `dependencies`（`4.4.3`，与 DSH 侧一致）：它在 `lib/index.js` 里保持为一条裸的 `import { z } from "zod"`，由包的 `dependencies` 在安装时解析（tsdown 默认把 `dependencies` 里的包外部化，不会被内联进 bundle）。`package-lock.json` 同步声明了这条依赖（CI 跑的是 `npm ci`）—— 只动了这两行，没有整份重生成：那份锁文件本来就停在 0.26.1 且带着两条早已不在 `package.json` 里的 devDependencies，顺手重写会把它一并对齐，超出这次改动的范围。
  - **验证**：`npm run typecheck` 0 错误；`npm test` **4079 passed / 7 skipped**；`npm run build` 通过。除单测外还拿**真实会话日志**重放过一遍：解压 `session.v4.jsonl.zstd`（509 个 zstd 帧）后确认 `tool/call` 全是 `run_code`、`progress_update` 全在 `tool/ptc-dispatch` 里，按新 `apply` 重放折出 10 条，与对话流里看到的进展行一一对上。新增两份测试 30 例：[`test/progress-updates-projection.test.ts`](../test/progress-updates-projection.test.ts)（折叠字段、无关事件返回同一引用、坏 JSON / 缺字段不抛错、`MAX_UPDATES` 截断、重放 id 稳定、schema 与合并）与 [`test/progress-updates-projection-source.test.ts`](../test/progress-updates-projection-source.test.ts)（投影优先、委派树合并、无投影服务时照常挂载并走内存、会话未 attach 时回退、登记被拒时降级）。

## 0.30.0 - 2026-10-20
- **[minimax-code] 请求的模型与实际回答的模型不一致时，这一轮立刻失败——而不是替用户按最贵档付费**
  - **现象**：这条路由**不拒绝**它路由不了的模型 id。2026-10-20 实测：乱写串与空串都回 HTTP 200，实际由 `MiniMax-M3` 代答；同一个乱写 id 带 `reasoningEffort:'none'` 重发，回答的 M3 真的少了 thinking 块——是**真替换**，不是把名字写回去的壳。
  - **为什么要紧**：我们的模型目录是硬编码的（`/v1/models` 对订阅流量是 503 `direct_route_not_configured`，那是路由裁决不是路径拼错）。若 MiniMax 下架了 M2.7 而用户仍选着它，请求**不会报错**，会被 M3 代跑——用户以为在用便宜模型，实际按最贵档计费（我们自己的实测：M3 的 max 档思考量约 3 倍、延迟约 4 倍）。**这是钱包问题，不是可用性问题**，而且**没有错误报文可依**。
  - **改法**：[mapper.ts](../src/host/minimax-code/mapper.ts) 读流头的 `message_start.message.model`（此前只取 usage 与 stop_reason）；[adapter.ts](../src/host/minimax-code/adapter.ts) 把它与**真正上线的那串 id** 比对（从即将发送的请求体读回，不是目录解析名），不一致则抛 `MODEL_SUBSTITUTED`。
  - **判定点与代价**：判定在 `processMinimaxStreamLine` 之后、**任何 `yield` 之前**——`message_start` 是流的第一个事件，排在所有 `content_block_start` 之前，所以**没有任何内容块送达调用方**，无需回收、不会有重试重复输出。新码**不在** `retryableCodes` 里：重发同一 body 只会再被替换一次，并按替身计费。
  - **验证**：`npm run typecheck` 0 错误；全量 **250 passed | 1 skipped（251 文件）、4050 passed | 7 skipped、0 failed**；`npm run build` 通过。新增 5 条守卫（一致 / 不一致且零内容块 / 无 model 字段 / 大小写双向 / mapper 层单测）。
- **[minimax-code] 每日签到锁定在它开始的那一个账号上：池行被重绑就重新认，attempt 中途换号就拒绝**
  - **现象**：签到读面板用 A 的 `realUserID`、领取用 B 的凭据是可能的——网关把 `accessToken` 与 `realUserID` 当两个独立入参，彼此没有绑定校验，而 `realUserID` 是按池行缓存的。
  - **两个真实窗口**：① 状态文件钉着 A、池里那一行已被换成 B；② 401 强制续期后 `renewCredential` 返回**另一个账号**的凭据，重试即以别人的账号领取。
  - **两者性质不同，处理也不同**：① **重绑是合法的状态变化**——一行 = 插件替用户管理的一个账号，跟着走才是对的，所以**用当前凭据重新解析身份、重新钉住、照常签到**（老状态文件也会在第一次运行时自愈）；② **attempt 中途的漂移与 401 续期换号必须硬拒绝**（`MinimaxCodeCheckinAccountMismatchError`），不自愈。
  - **记一个容易骗人的地方**：`native:<region>:<recordKey>` 里的 `recordKey` 是**记录槽位**键，**不是账号 id**——用户在桌面端把另一个账号签进同一槽位时它不变。所以它只是「尽力而为的护栏」，这条线账号的**权威标识**是从身份接口解析出来的 `realUserID`。
  - **验证**：签到相关 5 套件 **113 passed**；两次**变异验证**（关掉钉校验 → 两条用例红；关掉漂移守卫 → 漂移用例红），均已还原。
- **[minimax-code] 额度耗尽改按上游数字码判定，措辞表留作兜底；并纠正我们文档里的过度声称**
  - **改法**：[adapter.ts](../src/host/minimax-code/adapter.ts) 的 `statusCodeIn` 读三处信封（`base_resp.status_code` → `errorCode` → **顶层 `code`**），命中上游的 `2056`/`2067` 即判账号级额度耗尽；403 与 429 两个入口读**同一个**谓词、汇进**同一个**判决，形状天然一致。**2013 明确排除**（通用「参数非法」码，本仓库在 reset-card 与 Files API 上另有语义）。
  - **实测订正**：Messages 路由的错误信封**没有 `base_resp`**——400 是 `{type,error{type,message}}`（无任何数字字段），401 是 `{code,message}`。所以这条路由上**当前真正 operative 的仍是措辞表**，数字码臂是**跨信封的前向兼容臂**。README 里那段把它写成首要判据的话已改正。
  - **验证**：新增 8 条（数字码 / 措辞 / 两者同形 / 2013 不判 / 顶层 401 不判 / 流内继承），邻近 6 套件 133 passed。
- **[minimax-code] 令牌时长从「约 24 小时」纠正为「约 1 小时」，设置卡改用分钟显示**
  - **现象**：卡片上写着访问令牌约 24 小时有效，而实测是**一小时**（`types.ts`）——一句用户会读到的错话；余量又以「小时」报，一小时寿命的令牌因此看不出 Host 何时会续期。
  - **改法**：`remainingHours` → `remainingMinutes`，单位改分钟（恒定一位小数，不足一分钟视为已过期），中英文案同步改为「约 1 小时」。
- **[minimax-code] 能力说明与上游差分归档：七处过期表述 + 活体探针 + 差分文档**
  - **代码早于文档**：Files API 早就实现了（上传 / 12 小时 TTL / 账号隔离 / 去重缓存），视频也早已声明，而 `model-catalog.ts` 的三处注释与 README 仍在描述实现之前的世界——这会让人误判这条线路的能力边界，包括下一次做差分分析的人。
  - **新产物**：`scripts/probe-minimax-capabilities.probe.ts`（16 个 case 的活体探针）与 `docs/minimax-code-probe-capabilities.md`（原始证据），以及 `docs/minimax-code-upstream-delta-v2.md`（本轮上游差分、明确否掉的项、待办）。
  - **顺带量出**：服务侧 `max_tokens` 真阈值是 **524288**（128000 / 512000 都接受，999999999 回 400）——我们写的 128000 是保守值（与上游兜底表一致），**数值未改**；并确认那条 400 文案**不会**误触发上下文超限检测，不存在「压缩→重试→再压缩」的死循环。
- **[Codex 搜索] 读出活体搜索真正的答案字段，并给代理一个连接超时**
  - **现象**：活体 `/alpha/search` 的回答在顶层 `output` 字段，而 `readContent` 只看 `content` / `output_text` / `summary`——于是每次真实搜索都**没有答案正文**，工具只报一串来源，读起来像「搜索能用，只是没搜到东西」。
  - **代理**：undici 默认 10s 连接超时覆盖的是到**源站**的 TLS 握手而非到代理的那一跳；实测某条到 chatgpt.com 的慢路由仅握手就 1.2s–18s、请求整体 31s，默认值把本该几秒后成功的请求杀掉，而且是以一句不点名的 `fetch failed` 杀掉。代理 agent 改为 60s 连接超时，并用 undici 真正接受的 options 对象形式传入（第二个位置参数会被静默丢弃）。
## 0.29.0 - 2026-10-19
- **[Antigravity] 429 不再被当成「配额耗尽」：裸 429 不冷却账号、不换账号，也不再把上游原因藏起来**
  - **现象**：账号配额还很充足（实测 Gemini 5h 桶剩余 95.95%、周桶剩余 84.67%，Claude/GPT 100%），插件却报「账号配额已耗尽」，并把该账号的 Gemini 配额族冷却 15 分钟；此后每次重试都被账号池直接挡下，连一次网络请求都不发。
  - **根因一（端点链）**：[adapter.ts](../src/host/antigravity/adapter.ts) 与 [image-tool.ts](../src/host/antigravity/image-tool.ts) 的端点候选循环只在 ok/400/404 时中断，主端点失败后会落到兜底端点。实测 `https://daily-cloudcode-pa.googleapis.com` 对 Antigravity 请求稳定 200，而 `https://cloudcode-pa.googleapis.com` 对**每一个** Antigravity 请求都回 429 `{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}`——没有 details、没有 Retry-After。这个 429 于是成了「被上报的那一次失败」。
  - **根因二（裸 429 被当成了配额结论）**：该 429 正文里没有任何重置时间，`retryDelayMs()` 返回 undefined，旧代码回落到写死的 15 分钟冷却并把它记成「配额已用尽」。**配额结论需要证据**：裸 429 只说明上游拒绝了这一次请求，不说明这个账号的 Gemini 或 Claude/GPT 额度用完了。
  - **改法一（端点链）**：429 立即结束本次尝试的端点链——一个端点给出的配额结论不会因为换端点而变好，而兜底端点对每个 Antigravity 账号都回 429。**被上报的是第一个应答端点的结果**，除非后面的端点成功（ok）或回答 400/404（这两条中断条件原样保留）；所以「主端点 5xx + 兜底端点 429」现在报的是那个 5xx，而不是兜底端点的 429。
  - **改法二（裸 429 不等于配额耗尽）**：429 给出了重置时间（quotaResetTimeStamp / quotaResetDelay / RetryInfo.retryDelay / Retry-After）时行为完全不变：按上游给的时长 `markFamilyCooldown(account.id, family, statedWaitMs, '429 Rate Limit')`、有下一个账号就换账号、最终报 `LlmError(..., 'RATE_LIMIT', { status: 429 })`。**没有重置时间的裸 429 不再冷却账号、不再换账号**，改为可重试且与账号无关的 `LlmError(..., 'SERVER', { status: 429 })`——`SERVER` 在 DSH 默认重试集合内，也是本仓库「上游说不、但不是账号的错」的既有措辞（见 `src/host/kimi-code/adapter.ts` 的 upstreamOverload）。文案直说「上游返回 429 但未给出重置时间，因此按瞬时限流处理，不视为账号配额耗尽」，并附上截断后的上游原始响应。图片工具同理：`ANTIGRAVITY_IMAGE_RATE_LIMITED` 保留，但裸 429 不再调用 `markFamilyCooldown`，文案也不再宣称配额已用尽。
  - **改法三（上游原话随冷却一起留存）**：[account-pool.ts](../src/host/antigravity/account-pool.ts) 的 `markFamilyCooldown()` 多一个可选的 `detail`，冷却条目把它和 `until`/`reason` 放在一起——**上游的原话跟着它自己造成的冷却一起走**：[adapter.ts](../src/host/antigravity/adapter.ts) 与 [image-tool.ts](../src/host/antigravity/image-tool.ts) 在为配额型 429 记冷却时，把截断后的上游响应体作为 `detail` 一起写进去。`getEffectiveAccountFor` 保留「哪一族在冷却、最短还要几分钟」的措辞，**「上游返回：」后面引的是最先解除的那条冷却所带的 detail**（与那个「最短预计 N 分钟」指的是同一条，两者不会各说各话）；**没有任何 detail 时整句都不加**——共享内核抛出的那句「全部 N 个 Antigravity 账号均处于配额限制或冷却中」说的是**号池状态**而不是上游，它只作为 cause 链留在错误里，绝不会被贴上「上游返回」的标签。
  - **验证**：`npm run typecheck` 0 错误；全量 **247 passed | 1 skipped（248 文件）、4016 passed | 7 skipped、0 failed**。新增 7 条回归守卫（adapter 4 条、image-tool 1 条、account-pool 2 条），并给既有的图片 429 用例加了两条断言（「429 只问一次」「上游原话随冷却一起写」）；**变异验证**：把这 3 个源码文件回退到改前版本后 6 处变红；再把「上游返回：」改回引号池状态那句话、或让 adapter 不再把上游响应体交给冷却，account-pool 与 adapter 的 3 条当场变红，恢复后全绿。
- **[账号池] 冷却剩余时间改成秒级实时倒计时**
  - **现象**：账号卡片上的「冷却中（剩 5 分）」是一个**静止的数字**——它在页面绘制那一刻算一次就再也不动了。5 分钟的冷却，用户会看着「剩 5 分」整整 5 分钟。同一行里的「重置冷却」按钮点掉之后，徽章还在（它跟号池状态不是一回事）。
  - **改法一（实时倒计时）**：[AccountPoolSection.tsx](../src/client/common/AccountPoolSection.tsx) 里 `now` 从渲染时取的 `Date.now()` 变成 React state，由一个 1 Hz 的定时器推进。**定时器只在真有东西在冷却时才跑**（`counting` 开关），没有冷却的设置页不会为此每秒唤醒一次标签页；卸载时清理。徽章显示真实剩余时间：整分钟用原措辞，分钟+秒用新模板，不足一分钟**只显示秒**——「剩 1 分」撑最后 59 秒是假的。冷却结束，徽章**自己消失**，不用等下一次刷新。
  - **改法二（重置冷却真的清干净）**：号池的 `clearCooldown` 清掉的是该账号的**冷却标记本身**（`cooldownUntil` 与 `cooldownReason` 一起写回 `undefined`），而不是只回一句「已重置」。留着标记等于报告了一次没有发生的重置。
  - **验证**：`npm run typecheck` 0 错误；全量 **247 passed | 1 skipped（248 文件）、4009 passed | 7 skipped、0 failed**；`npm run build` 通过。新增 2 条回归守卫（逐秒倒计时并到点自行消失、共享标签纪律扩展到新键）。
- **[进展更新] 默认开启，并补上「宿主服务晚到」时丢失的右侧栏入口**
  - **现象一（多数用户）**：「进展更新」的开关默认是**关**的。没手动开过的用户装上插件后：`progress_update` 工具的 `execute` 一直返回 `displayed: false`，系统提示词里没有引导节，8 轮催促也不触发——功能整套静默不工作，而设置页里那个开关是唯一线索（截图里它是关的）。
  - **现象二（部分用户）**：右侧栏 guide 里那一格「进展更新」**整格不出现**。页签类型是在本插件 `apply` 的那一刻同步向 `ctx.get('sidebarRightTabs')` 读的；宿主 `ui-sidebar-right` 若比本插件晚上线，那次读回来的是 `undefined`，注册被整段跳过——面板注册齐全但右侧栏空着，用户根本找不到入口（`test/progress-updates-client.test.tsx` 里那条「guide 入口缺失」的回归守卫就是为这个写的）。
  - **改法一（默认开启）**：[src/index.ts](../src/index.ts) 的 `progressUpdates` 由 `default(false)` 改为 `default(true)`；[src/host/progress-updates/index.ts](../src/host/progress-updates/index.ts) 的 `resolveProgressUpdatesSettings` 判定由 `enabled === true` 改为 `enabled !== false`（**缺省即开启**，只有显式写 `false` 才关）；[settings-section.tsx](../src/client/progress-updates/settings-section.tsx) 的开关展示同步按「缺省即开启」——宿主还没答上来时显示为**开**而不是关。关掉的能力没有丢：设置页写 `false` 立刻生效（字段是 `volatile()`，不重挂插件行）。
  - **改法二（晚到的服务自动补注册）**：[src/client/progress-updates/index.ts](../src/client/progress-updates/index.ts) 里，服务在位时仍**就地注册**（同步，行为不变）；服务缺席但上下文支持 `ctx.inject` 时，改用 `ctx.inject(['sidebarRightTabs'], ...)` **等它上线时补注册**页签类型与 guide 入口。取服务时先试 scope 的属性读（scope 的 inject 名单里有它，合法）、失败再退回 `ctx.get()`——本插件自己的静态 `inject` 没有这个服务名，直接读属性会被 Cordis 拒绝。设置表单 `configForms` 晚到时同样按需重取，设置页不再永久停在只读态。
  - **没有踩的坑**：`ctx.inject` 在 Cordis 里会新建一个 fiber，服务永不上线时它就一直等着，**不影响**本插件其余部分的挂载；因此没有把 `sidebarRightTabs` 写进本插件的静态 `inject` 名单（那会让整个插件在没装 `ui-sidebar-right` 的部署上挂不上）。
  - **验证**：`npm run typecheck` 0 错误（`tsc -b --force` + `tsc -p test/tsconfig.json`）；全量 **247 passed | 1 skipped（248 文件）、4006 passed | 7 skipped、0 failed**；`npm run build` 通过。新增/更新 5 条回归守卫，并做**变异验证**：临时回退这 4 个源码文件后，其中 5 条全部变红（默认开启 3 条、侧栏服务晚到 1 条、设置服务晚到 1 条），恢复后全绿。

## 0.28.0 - 2026-10-19
- **[MiniMax Code] 模型目录跟上正式版：`MiniMax-M3.1-Flash` 取代 `MiniMax-M3.1-Flash-Preview`，并给存量用户留了一条迁移路**
  - **上游改名了**：MiniMax 于 2026-10-19 发布正式版 `MiniMax-M3.1-Flash`（官方 Model Invocation 页的 Supported Models 表已不再带 `-Preview` 后缀，1,000,000 上下文）。我们随包的硬编码目录里那条 `MiniMax-M3.1-Flash-Preview` 已经不是上游当前的名字。
  - **先实测，再改目录**：用本机设备码凭据打国区订阅端点 `https://agent.minimax.cn/mavis/api/v1/llm/v1/messages`，三个 id 各发一次真实请求，全部 **HTTP 200** 且服务回显同名——`MiniMax-M3.1-Flash`（新）、`MiniMax-M3.1-Flash-Preview`（旧，仍未被下线）、`MiniMax-M3`（对照）。正式版另测两项能力：`output_config.effort` 真生效（同一 prompt 下 `low` 289 思考 token / `max` 412），内联图片块被接受并正常作答（多模态可用）。
  - **改法一（目录换名）**：[model-catalog.ts](../src/host/minimax-code/model-catalog.ts) 第四条改为 `MiniMax-M3.1-Flash`（显示名 `MiniMax M3.1 Flash`）。**1M 上下文取自官方 Model Invocation 页**，思考强制开启 / effort 可调 / 收图三项为 2026-10-19 实测；**输出上限 128k 与 4 附件这两个数是沿用 Preview 条目的**（官方只公布上下文，不公布输出上限与每模型附件数），注释里写明未重测。
  - **改法二（存量勾选不再被丢掉 —— 本轮真正的坑）**：`resolveMinimaxCodeEnabledModelIds` 会把目录里没有的 id 全部过滤掉。别的用户 `enabledModelIds` 里存着 `MiniMax-M3.1-Flash-Preview`，换名后这一条被丢掉；**如果他只勾了这一个模型，升级后模型选择器会一个都不剩**。因此目录加了一张**单向改名映射**（旧 id → 新 id），并让它在四个地方生效：查目录条目、`isMinimaxCodeModelId`、存量勾选解析（去重后不重复列）、以及**按旧 id 存过的上下文窗口覆盖**继续生效。默认勾选「未编辑过」的判定也改在解析之后做，所以用旧拼写写下的完整默认列表仍按「随目录增长」处理。
  - **改法三（线上的 id 不动）**：改名只发生在**查找**层，**发上线路的 model 字段仍按调用方给的那个 id 走**。已有会话记录里的 id 因此原样保留，它带着的 thinking 签名回放作用域（route/model/authOwner）不会因为换名而失配——把 wire 也改掉会让在途会话的回放校验对不上。
  - **文档同步**：README 里「四款模型」与「思考形态三态」两条（后者原本还在写早已不用的 `thinking` 对象，已改为 `output_config`）、视频占位提示文案、`types.ts` 的过期注释、[subagent-model-authorization.ts](../src/host/subagent-model-authorization.ts) 的示例路由串、5 个测试文件里的模型 id 全部改为正式版；[docs/minimax-code-gap-plan.md](docs/minimax-code-gap-plan.md) 补记改名事实并说明其中引用的官方原文保持不动。
  - **验证**：`npm run typecheck` 0 错误；全量 **247 passed | 1 skipped（248 文件）、3997 passed | 7 skipped、0 failed**（新增 `test/minimax-code-model-rename.test.ts` 9 例，钉住「目录只列新 id」「旧 id 仍解析到同一条目」「存量勾选不丢」「两种拼写不重复列」「旧 id 的窗口覆盖继续生效」「卡片按新 id 显示为已勾选」）。

## 0.27.2 - 2026-10-18
- **[进展更新] 正文补上 GFM 表格，对话流与侧栏面板改用同一个渲染器**
  - **现象**：模型在进展正文里写 GFM 表格（`| 题 | 难度 |` + `| --- | --- |`）时，面板把整块表格**原样**显示成一堆竖线；同时对话流里的主形态（`progress-row.tsx`）正文是纯文本 `<p>{message}</p>`，连 `**粗体**` 都不解析——同一份进展在侧栏渲染过、在对话流里是原文，两处观感对不上。
  - **改法一（`markdown-lite.tsx`）**：补 GFM 表格块。识别用**两行前瞻**（本行含 `|` 且下一行是分隔行 `| :--- | ---: |`）：孤立的竖线不会被误判成表格；支持 `:---` / `:---:` / `---:` 三种对齐、单元格内 `\|` 转义、数据行短于表头时补空格子。渲染成真实 `<table>/<thead>/<tbody>/<th>/<td>`，对齐落在 `text-align` 上，窄屏外包一层 `overflow-x:auto`。仍然**零依赖**、不经 `dangerouslySetInnerHTML`。
  - **改法二（`progress-row.tsx`）**：正文改用同一个 `MarkdownLite`，并去掉外层 `white-space: pre-wrap`（换行该由块级元素决定，而不是靠保留原文换行）。两处观感自此一致。
  - **改法三（提示词与工具描述）**：`prompt.ts` 的正文写法与 `tool.ts` 的 `message` 参数描述都补了一句「有几行数据要对照时用 GFM 管道符表格」，让模型知道表格现在真的会被渲染出来。
  - **仍然不做**：图片、链接、原始 HTML、脚注、围栏代码块——要么需要安全过滤，要么不属于「进展汇报」这个场景。
  - **验证**：`npm run typecheck` 0 错误；全量 **246 passed | 1 skipped（247 文件）、3988 passed | 7 skipped、0 failed**；`npm run build` 通过，`lib/client.js` 里已含 `md-table`/`md-th`/`md-td` 标记。新增 3 条回归（面板表格 / 孤立竖线不误判 / 对话流也渲染），并做变异验证：把表格识别分支关掉，其中两条立刻变红（2 failed），恢复后 31 passed。

## 0.27.1 - 2026-10-18
- **仅版本号变更**：`package.json` 由 0.27.0 提到 0.27.1，源码零改动（`git diff v0.27.0 v0.27.1` 只有一行版本号）。
  - **补记原因**：0.27.1 当天已发布到 npm（2026-10-18T04:31:48Z），但发版时漏打了 git tag、也没在 CHANGELOG 留记录，导致版本线在 git 侧断了一格。事后**只在本机补了 `v0.27.1` 标签**（指向 `f75bc78`），**未推送**——推上去会让 CI 去发布一个已存在的版本而失败。

## 0.27.0 - 2026-10-18
- **【进展更新】agent 在多步任务中主动汇报，对话流里一行一条，右侧栏可回看**
  - **是什么**：新增 in-tree 子模块 `src/host/progress-updates/` + `src/client/progress-updates/`，复刻 Kimi Code 的「进展更新」。agent 通过一个**不结束回合**的工具 `progress_update(title?, message)` 主动汇报，对话流里渲染成一行（状态点 + 标题 + 状态词，正文点开看），右侧栏有一个总览面板。
  - **宿主侧**：工具注册始终进行（工具清单不能在会话中途变化），开关关闭时 `execute` 返回 `{displayed:false}` 而不是抛错；系统提示词用 `systemPrompt.section({ text: () => enabled ? … : '' })` 的**函数形式**，所以设置改了立刻生效、不需要新开会话；`tools/post-execute` 上做 8 轮催促——**按会话维度计数**（subagent 沿 `header.parentSession` 归并到顶层祖先，整棵委派树共用一个计数器，修正了「主 agent 与子 agent 各记一份、谁都没到阈值」的既有瑕疵）、**按模型步去重**（读 `sessionProjections` 的 `turnBoundary.lastStepStartSeq`，一次并行发多个工具只算一轮），达到阈值注入一条 `additionalContexts` 提醒。
  - **可选服务一律走 `ctx.get()`**：`tools` / `systemPrompt` / `webServer` / `sessions` / `sessionProjections` 全部在**调用时**读取，缺任何一个只退化成更弱的实现（不注册工具 / 无提示词 / 无路由 / 按工具结果计数），**不抛错、不降级整个插件**。`inject` 数组没有新增任何一项。
  - **取数通道**：`GET /api/dsh-progress-updates/updates?session=<id>` → `{ updates: ProgressUpdate[] }`，带 `cache-control: no-store`，loopback 信任栅栏（socket + Host 头 + `sec-fetch-site`）。浏览器半边是独立运行时，拿不到宿主进程的任何对象，所以只能走同源 HTTP —— 轮询客户端在 `src/client/progress-updates/host-source.ts`，无订阅者时不发任何请求。
  - **设置**：并入本插件已有的 `Config`，两个字段 `progressUpdates`（默认 false）与 `progressUpdatesNudgeThreshold`（默认 8，1–50），都是 `volatile()`，改完即时生效。设置页是**独立一格**（`settings.section`，id `progress-updates`，order 150），不与订阅服务那格（`subscription-hub`，45）合并。
  - **右侧栏入口**：`sidebarRightTabs.register` 声明页面型页签，并带一个 `guide` 条目与自绘的 36×36 彩色标记——页签类型只是声明，**guide 条目才是用户看得见、点得到的入口**。
  - **正文渲染**：`markdown-lite.tsx`（零依赖）渲染段落、无序/有序列表、行内代码、粗体与最多三级标题；段落、列表、行内标记都是真实元素，不经 `dangerouslySetInnerHTML`，因此没有注入面。平台 `MarkdownText` 是第一选择但被排除（见提交信息：它的 lib 顶层静态 import `.module.css`，Node 的 ESM 加载器先于任何 vite 插件与 alias 生效）。
  - **验证**：`npm run typecheck` 0 错误；全量 **3985 passed | 7 skipped**；`npm run build` 通过。四条回归守卫各自做过变异测试（不插值 / 展开改回单选 / 正文改回纯文本 / 去掉 guide 条目，各自都会让对应用例变红）。

- **[推理塌缩守卫] 熔断器默认关闭：功能与实现全部保留，只把「默认接电」改成「部署显式接电」**
  - **现状**：本线的「熔断器」即推理塌缩守卫（`src/host/reasoning-collapse-guard/index.ts`），它订阅 `llm/stream` 瀑布，在「n-gram 重复度」与「语义复现」双信号连续命中时切断本轮流并排一条续跑。该守卫已无需在生产轮次里生效。
  - **改法（只动接线，不动实现）**：`src/index.ts` 的 `reasoningCollapseGuard` 配置默认值由 `{}` 改为 `false`（`Config` 与 `apply()` 的注释同步改写）。默认配置下 `if (pluginConfig.reasoningCollapseGuard !== false)` 直接跳过，守卫的 `ctx.effect` 注册、`llm/stream` 订阅、per-turn 熔断簿记与续跑排队**全部不装配**，运行时零开销、零副作用。
  - **保留下来的**：`installReasoningCollapseGuard` 导出、全部调参与 fail-loud 校验（`resolveOptions`、`threshold`/`semantic*`/`maxBreaksPerTurn` 等）、`test/reasoning-collapse-guard.test.ts`（80 例）与 `test/reasoning-collapse-guard-registry.test.ts`（注册表读取边界）**一律未动**；部署要重新启用只需在插件配置里写 `"reasoningCollapseGuard": {}`（用出厂默认）或写入调参对象，`false` 保持关闭。
  - **新增回归**：`test/circuit-breaker-default.test.ts`（3 例）钉住两半——`Config({}).reasoningCollapseGuard === false`、写入对象/ `false` 仍被原样接受、`installReasoningCollapseGuard` 仍可导入且无事件总线时返回 `undefined` 而不抛错。
  - **验证**：`npm run typecheck` 0 错误；全量 **233 passed | 1 skipped（234 文件）、3821 passed | 7 skipped、0 failed**；**承重已双向检查**——把默认值临时改回 `{}`，新用例立即 1 failed，恢复后全绿。
  - **升级提示**：默认安装的 Host 升级后不再有任何塌缩熔断与随之的续跑；此前依赖「死循环自动刹车」的部署需在插件配置里显式写回 `"reasoningCollapseGuard": {}`。运行中的 Host 需重启（或重载该插件条目）才会加载新 bundle。
  - **文档（“将来需要时再开”的落点）**：README 新增独立章节 **「推理塌缩守卫（熔断，默认关闭）」**——两个信号各测什么、双信号连续命中才切断且只排一条续跑、关闭后哪四样东西不再发生（不注册 `llm/stream` 订阅 / 不建每回合熔断簿记 / 不排续跑 / 零运行时开销）、以及**将来重新开启的具体做法**（`cordis.patch.yml` 里写 `reasoningCollapseGuard: {}` 或调参对象，取值表：缺省=`false` 关闭、`{}`=出厂默认开启、对象=调参、`false`=显式关闭），并记下守卫与 `noAnswerResume` 在 `llm/stream` 外层的共用边界（重新开守卫前需复查）；「子代理模型授权」的配置项表下补一条指向该章节的说明；守卫源码头部与 §Config 注释同步标注默认关闭。

- **[Web 抓取] 选择退回 DSH 自带 provider 后再无触发点自愈：整条抓取线路静默失效（本机实证）**
  - **现象**：本机 `web_fetch` 对任何域名都报 `URL hostname "…" resolves to a non-public IP address`（`WEB_BLOCKED_URL`），而设置页显示搜索来源已是「ChatGPT（代理隧道）」、自定义代理 `http://127.0.0.1:7890` 可用。
  - **本机实证**：`GET /api/dsh-chatgpt-subscription/status` 读到 `preferences.searchProvider = "codex"`、`activeProxy = "http://127.0.0.1:7890"`，而 `switcher = { state: "applied", configuredSearchProvider: "deepseek-official", configuredFetchProvider: "http" }` —— `web` 条目仍是 DSH 默认值。报错文案同时指认服务方：对 IP 字面量 `127.0.0.1` 得到的是内置 provider 的措辞（`resolves to a non-public IP address`，见 `web-fetch-http/src/network.ts`），本插件对字面量用的是 `is not a public IP address`（`fetch-address-policy.ts`）。
  - **根因（两处，都是「没人再问一次」）**：① `applyWebProviders` 可能在 `preferences.hydrate()` 落盘之前就跑完，此时读到的默认值（`dsh` + 无代理）算出的目标恰好等于 `web` 条目自带默认值，`applySelection` 的 `configured && applied` 提前返回、写 `state='applied'`，一个字节都没写，之后同样没有事件再触发；② 即使选择写进去了，它只存在于 loader 条目的运行期 config，后续一次组合把该 config 改回默认值时，同样没有任何事件通知本插件。
  - **改法**：`applyWebProviders` 先 `await preferences.hydrate()` 再读 `preferences.status()`（不再采信调用方传入的旧快照）；新增 `src/host/web-provider-reconciler.ts`，每 30s 做一次干对账——无漂移时 `select()` 直接返回、不重启任何条目，有漂移才把选择写回，并在插件 disposer 里停表。
  - **验证**：`npm run typecheck` 0 错误；`npm run build` 通过；全量 **232 passed | 1 skipped（233 文件）、3818 passed | 7 skipped、0 failed**（基线 3813，新增 5 例：对账定时器 4 例 + 条目 config 被外部改写后自愈 1 例）。**运行时双向验证**：修复前 `web_fetch` 全部被拒；用插件接口把搜索来源切到 `dsh` 再切回 `codex` 触发一次真实应用后，`configuredFetchProvider` 变为 `codex-subscription`，`example.com` / npm registry / `deepseek.com/harness` 均 200，`web_search` 正常返回来源。
  - **升级提示**：运行中的 Host 需重启（或重载该插件条目）才会加载新 bundle；重启前若仍被拒抓，可在设置页把「搜索来源」切到 DSH 默认再切回 ChatGPT 手动触发一次。

## 0.26.0 - 2026-10-17

- **[MiniMax Code] 无答案轮次现在会自动续跑跑完（社区 PR #61），并把「续跑预算」真正做成有界**
  - **问题**：0.24.7 之后，模型把整轮花在思考上、只回 thinking 块就 `end_turn` 的轮次不再静默停住，而是**明确报错**——诚实，但这一轮仍然没跑完。harness 没有「模型啥也没干就停了」这个失败模式的表示，所以报完错这一轮就结束了，没有任何东西接着往下做。PR #61 新增 host 侧钩子监听 `llm/stream` 瀑布，认出这条失败后 steer 一句续跑提示，让这一轮跑完。**关键约束（PR 已论证且经复核）**：steer 必须在 Agent 空闲时发——`Agent.steer` 往 inbox 里 splice 并调 `wakeDriver`，而 `wakeDriver` 只在 `phase.kind === 'idle'` 时开新回合；回合还在 running 时发，什么都不 latch，消息会一直躺在 inbox 里没人读。因此这里等 `whenIdle()`。失败靠 `mapper.ts` 导出的 `NO_ANSWER_PHRASE` 识别，不抄句子。配置：`"noAnswerResume": { "maxResumes": 2, "text": "..." }`，`"noAnswerResume": false` 关闭。
  - **合并后另行修复的两个缺陷（在发版前发现，若直接发布会让默认安装的用户被无限烧请求）**：① **`maxResumes` 实际不封顶**——`settle()` 从生成器的 `finally` 调用，而 `finally` 在**正常结束、被放弃、抛错**三种退出上都会跑；流被放弃时根本没见到 finish chunk，`answerless` 一定是 false，只要此前吐过正文 `answered` 就是 true，于是那句 `if (answered) consecutive = 0` 把计数清零。生产上有两条常规路径会踩到：用户按停止（harness `for await` + `throwIfAborted`），以及**推理塌缩守卫**——它在 `llm/stream` 上先注册，因此处在 Cordis 瀑布的**外层**，`return` 时不给 finish chunk。实测 `maxResumes: 2` 却续跑了 6 次。改法：只有**读到底**的流才结算，被放弃或抛错的流什么都不能证明，既不消耗预算也不清零、且不写日志。② **计数不是「连续」，日志在说谎**——只有「答出来了」的轮次才清零，于是 `aborted finish` / `max-tokens` / `TIMEOUT` / 其他 `PROVIDER_ERROR` 都不会打断连击：三段**不相邻**的无答案轮照样打出 `gave up after 2 answerless turns in a row`，预算被花掉一次之后该功能在本会话余下时间里静默失效。改法：**任何**正常结束且非无答案的轮次都清零连击，让标识符、注释与日志三者一致。
  - **另外三处加固**：③ 每会话状态在 `agent/disposed` 时清理（照搬塌缩守卫的做法），不再为进程生命周期内每个会话常驻一条；④ 插件销毁后排队中的续跑不再 steer，且一个会话同时只持有一条排队续跑（同一轮重试 settle 两次不会投递两次）；⑤ `isVisible` 改为 `trim()`，与产出方 `hasVisibleOutput` 完全一致，避免消费方与产出方对「这一轮算不算答了」产生分歧。
  - **验证**：`npm run typecheck` 0 错误；`test/no-answer-resume.test.ts` **22 passed**（贡献者的 15 例 + 7 例回归：`iterator.return()` 放弃、中途抛错、`TIMEOUT` 轮次、销毁时有续跑在排队、空闲前两次 settle）；`test/reasoning-collapse-guard.test.ts` 80 passed；全量 **231 passed | 1 skipped（232 文件）、3809 passed | 7 skipped、0 failed**。**承重已双向检查**：把源码还原到合并提交后重跑，新增用例 **7 failed | 15 passed**，失败项正是上述缺陷，恢复后重新全绿。
  - **复核结论（对照真实 harness 源码逐条核对）**：`llm/stream` 瀑布签名、`{ global: true }` 为真实的 `EventOptions` 字段、`GenerateOptions.sessionId`/`purpose`、`StreamChunk` 的 finish/delta 形状、`Agent.steer`+`whenIdle` 语义（空闲 steer 会开新回合、忙碌 steer 会 latch 并被 live driver 认领、只有 `cancel()` 才丢弃）、`ctx.get('agents')` 是**合法的免 inject 读取**而 `ctx.agents` 会抛——全部为真；`NO_ANSWER_PHRASE` 只有一个产出方，不存在跨线路误判。
  - **未做**：真正的「不让它发生」仍要靠请求侧降档（effort 从 max 降到 xhigh/high），那是部署配置、不在本仓；本版只让**已经发生**的轮次跑完。子代理会话同样会被续跑（`purpose` 为 undefined 且自带 sessionId），若日后需要只对主线生效，应以 `request.provider` 收窄，留作后续。
## 0.25.1 - 2026-10-17

- **[Harness & 调度预设] 适配 DSH 0.2.1-rc.1 / 0.2.1-rc.2，并修复调度模式在 0.2.1 下报 `unknown prompt variable "{{cwd}}"` 的启动失败**
  - **调度预设（`dispatch`）移除未注册的 `{{cwd}}` 变量**：DSH 0.2.1 引入独立的 `@deepseek-ai/dsh-working-directory` 服务（通过 `working-directory` section 注入工作目录提示），不再向 `ctx.systemPrompt` 注册 `cwd` 模板变量（仅保留 `provider` 与 `model`），导致 `dispatch` 预设在组装系统提示词时直接报错 `unknown prompt variable "{{cwd}}" in section "deployment:persona-prefix"; registered variables: provider, model`。本次从 `presets/dispatch/agent.cordis.yml` 与 `src/host/agent-preset.ts` 的 `persona.config.prefix` 中移除重复的 `Your working directory is {{cwd}}.`，并新增 `resolveDispatchPreset()` 在检测到 `@deepseek-ai/dsh-working-directory`（`>=0.2.1`）时自动剥离 `persona.config.suffix`，而在 `0.1.7–0.2.0` 及 `≤0.1.6` 上完整保留 `suffix: 'Your working directory is {{cwd}}.'`。
  - **适配 0.2.1-rc.2 的 `Volatile` 搜索配置（`SearchProviderSwitcher`）**：`dsh-v0.2.1-rc.2` 将 `@deepseek-ai/dsh-web` 的 `searchProvider` / `fetchProvider` 配置改为 `z.string().volatile()`，运行时 `fiber.config.searchProvider` 为暴露 `.get()` 的 `Volatile` 包装器而非裸字符串。`src/host/search-provider-switcher.ts` 新增 `runningProviderValue()` 同时兼容裸字符串（`≤0.2.1-rc.1`）与 `Volatile<string>`（`>=0.2.1-rc.2`），避免在 `>=0.2.1-rc.2` 下切换搜索源时误判热更新未生效而触发多余的 fiber 强制重启。
  - **依赖基线与 Claude 快照对齐**：15 个 `@deepseek-ai/dsh-*` 的 `peerDependencies` 与 `devDependencies` 同步升级至 `^0.2.1-rc.1`（覆盖 `0.2.1-rc.1`、`0.2.1-rc.2` 及 `0.2.1` 正式版），`@deepseek-ai/cordis` 升级至 `^4.0.6`；Claude 模型目录顺序与测试基线同步对齐本地 Harness 的 `@earendil-works/pi-ai@1.1.0`（17 条快照）。
  - **验证**：`npx tsc -b --force`、测试树 `tsc`、干净 `npm run build`、`npm ci --dry-run`、`npm pack --dry-run`（523 文件）均 0 错误通过；全量 **230 passed | 1 skipped（231 文件）、3787 passed | 7 skipped、0 failed**。

## 0.25.0 - 2026-10-17

- **[Harness] 支持 DSH 0.2.1-alpha.5，并接入新版可用的请求元数据能力**
  - **依赖与启动兼容**：15 个 `@deepseek-ai/dsh-*` peer range 都明确加入 `0.2.1-alpha.5`，dev 基线使用精确版本，避免安装时静默落到刚发布的 `0.2.1-rc.1`。Cordis / loader / schemastery 使用与 alpha.5 peer 约束兼容的稳定补丁版，消除了根包 alpha 与间接稳定插件之间的真实 peer 冲突；`package-lock.json`、`pnpm-lock.yaml` 和 `pnpm-workspace.yaml` 已同步。
  - **WebServer 与流超时**：`webServer.port` 在新版变为可空，Codex 本地图片地址改为优先使用新版 `getOrigin()`，旧版保留原 loopback / wildcard 构造，未绑定服务则明确报错。上游 idle watchdog 已能在传输忽略 abort 时结束等待；插件清理路径同步改为 detached drain，不再因 `await iterator.return()` 把已经超时的流重新挂死。
  - **推理档位**：新版把 `reasoning.efforts` 定义为从低到高，会话标题等辅助调用直接选择第一项。Kimi live 乱序、MiniMax M3.1 的本地 `default`（省略后上游默认为 `max`）和 Codex live 档位现在都在 adapter 边界规范，设置页展示顺序与普通请求默认档不变，辅助调用能取得真正的最低档。
  - **图片与工具视图**：Kimi / Step / MiniMax / Antigravity 新增 `imageRequestTarget()`，返回与真实 mapper 一致的缩放目标，供新版 CUA 等调用方使用；小图保留原尺寸和字节。共享与 Antigravity 目标同时补回旧 attachment store 必需的 `maxPixels`。Claude 的缩放取决于整次请求图片数，未伪造单图实现。Codex / Antigravity 图片工具视图还会读取新版惰性 `args`，在 preparing 阶段即可显示正在生成的 prompt，旧 `argsRaw` 形状继续兼容。
  - **PTC 与旧代际**：新版 `run_code` 要求 `workingDirectory` 并用 `agent.ctx` 管理状态；实际受影响的是测试夹具而非生产授权逻辑，四个子代理授权用例已按新契约补齐并全部恢复。`llm-compat` 同时补齐旧类型没有的 `toolHistory`、`deferLoading` 与 tool-update 块，GLM 的现有拒绝行为不变。Claude OAuth 测试不再假设 `freePort + 1` 一定可绑定，以匹配 Windows 动态单端口保留；生产 OAuth 代码未改。
  - **验证**：新基线强制 typecheck、干净 build、`npm ci --dry-run`、`npm pack --dry-run`（523 文件）均通过，全量 **230 passed | 1 skipped（231 文件）、3785 passed | 7 skipped、0 failed**。`0.2.0-rc.2` clean room 为 **3784 passed | 8 skipped、0 failed**；`0.1.5-rc.3` clean room 为 **3780 passed | 8 skipped**，仅已有记录的无 `dsh-ptc-runtime` PTC 文件无法加载，其他 229 个文件全部通过。
  - **未采用 / 未验证**：`conversation.input.model.label` 需要另一套新旧双轨额度 UI 设计，第一方 `AccountNoticeStack` 不是通用插件通知服务，本轮没有强行迁移九条额度徽标；`ConfigureCall` 在插件内没有 auxiliary 调用点，`toolUpdate`、nested PTC `presentationMeta` 和官方图片 factory 留待独立评估。`0.2.1-rc.1` 无对应源码标签，不在本轮已验证范围；未做真实账号网络调用或 CUA / 新槽位的交互验证。

## 0.24.7 - 2026-10-16
- **[MiniMax Code] M3.1 在 `effort: max` 下偶尔把一整轮花在思考上就 `end_turn`：只有 thinking 块、没有正文也没有工具调用，harness 把「无工具调用的 stop」当成正常完成，整轮无报错地停住（issue #57）**
  - **现象**：MiniMax Code 线路偶发**整轮无预警停住**——界面不报错、不重试、不弹提示，回复停在半句话上（如 `...Let me read lines 130-160 of the upstream preset.`）。
  - **根因（会话存档实证，非推断）**：M3.1 在 `effort: 'max'` 下有时把整轮都花在思考上，然后带 `stop_reason: end_turn` 收尾，**只回一个 thinking 块**。mapper 把它如实映射成 `{ kind: 'stop' }`（这一步没错），但 harness 的 `agent-loop` 对「没有工具调用的 stop」无条件返回 `{ kind: 'completed' }`（`packages/core/agent-loop/src/agent.ts`），于是整轮就这么结束、调用方零感知。**责任层在 turn-end 映射，不在适配器**：本机 24 个会话存档里该线路 20 个 completed 轮次中有 **4 个**是这种形状，全部 `effort: 'max'`，每一轮的下一句用户输入都是「继续」。存档里的 `message.source.replayState.blocks` 保存了未改写的原生块，四例均为 `["thinking"]`——即上游本来就没发正文，不是适配器吞了内容，也不是流被掐断（`state.done` 为真，`assertStreamComplete` 放行是正确的）。
  - **改法**：`finishReasonFor` 在 `stop` 之前新增判据——**既没有可见正文、也没有工具调用**时返回 `{ kind: 'error', failure: { code: 'PROVIDER_ERROR' } }`，形状照 `antigravity/mapper.ts` 里 `OTHER` 的既有写法。判据**不能复用 `state.hasContent`**：该标志由 `thinking_delta` 一起置位（文本/思考增量共用一个分支），「只有推理」在它眼里也是「有内容」，这正是此前一直没能接上判据的原因。失败信息里同时带上这一轮是被哪个事件收尾的（`message_stop` / `stop-reason` / `stream-end`，内部辅助函数、不对外导出），以后报到这个错可直接看出流是怎么结束的。
  - **验证**：`npm run typecheck` 0 错误；全量 **226 passed | 1 skipped（227 文件）、3765 passed | 7 skipped、0 failed**。新增一张表驱动的**终止线形回归网**（9 种线形 + 1 条 `max_tokens` 独立用例）：只有 thinking 增量 / thinking 仅在 `content_block_start` / 空流 / 空 text 块 / 纯空白 text → `error`；reasoning→text、只有 text → `stop`；只有工具调用、reasoning+工具调用 → `tool-calls`；`max_tokens` 截断 → `max-tokens`，**无健康线形被误伤**。矩阵中每一例都同时断言 `assertStreamComplete` 不抛——判据关于**内容**，与流是否被截断无关。**承重已双向检查（负对照）**：移掉 `finishReasonFor` 里那段判据，矩阵中 5 条 `error` 用例立刻变红、4 条健康线形仍绿。
  - **升级提示**：这是**明确报错**而不是自动重试——`PROVIDER_ERROR` 不在本线重试集合里（`adapter.ts` 只有 `RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT`）。升级后遇到这种轮次会看到一条失败的轮次，而不是静默停住；要让该轮自动跑完仍需另做续跑注入（未包含在本次改动内）。
- **[Claude] 续期请求要了授权里没有的 `org:create_api_key`：每次 access token 到期都被判 `invalid_scope`，账号被标成过期，只能重新登录**
  - **现象**：Claude 线路大约每个 token 周期（约 8 小时，或隔夜后第一次使用）就报 `Claude rejected the sign-in: The requested scope is invalid, unknown, or malformed.. Sign in again.`，必须重新登录；其他线路没有这个问题。
  - **根因（会话存档实证，非推断）**：authorize 请求的是 `OAUTH_SCOPES`（含 `org:create_api_key`），授权服务器对订阅账号**静默剥掉**这一项而不让登录失败（落盘凭据的 `scopes` 只有 5 个 `user:*`），续期却把整组 `OAUTH_SCOPES` 原样发回。RFC 6749 §6 规定续期不得请求原授权以外的 scope，服务器回 `invalid_scope`；它在 `FINAL_GRANT_CODES` 里 → `ClaudeUnauthorizedError` → 号池 `refreshFailureStatus` 标 `expired` 并移出轮换。本机会话存档在 10-14 至 10-16 间出现 4 次上述原文报错，间隔 11–13 小时。对照：官方 Claude Code 续期只发 5 个 claude.ai scope，参考实现 pi-mono 续期不带 scope——只有本插件多要了一项。
  - **改法**：新增 `refreshScopeFor`，续期只回发凭据自己记录的已授权 scope（去空白、去重、保序）；凭据没有记录时回退到新常量 `OAUTH_REFRESH_FALLBACK_SCOPES`（与官方客户端一致，不含 `org:create_api_key`）。`ensureAccessToken` 与号池 `refreshClaudeCredential` 两个调用点都传入 `credentials.scopes`。authorize 请求保持不变。
  - **验证**：`npm run typecheck`、`npm run build` 0 错误；全量 **226 passed | 1 skipped（227 文件）、3753 passed | 9 skipped、0 failed**（新增 4 例；多出的 2 个 skipped 是本机缺 pi-ai 参考快照的 `claude-model-catalog` 保真断言，与本改动无关）。新用例的假 token 端点按 RFC 6749 §6 拒绝越权 scope，号池用例走真实 refresh hook（不经测试 seam）。**承重已双向检查（负对照）**：把续期 body 还原为 `scope: OAUTH_SCOPES`，3 条新用例失败，其中两条抛出的正是线上那句 `The requested scope is invalid, unknown, or malformed.. Sign in again.`。
  - **升级提示**：升级前已被这个问题标成"需要重新登录"的账号，升级后仍需重新登录一次来清除标记；之后续期正常。

## 0.24.5 - 2026-10-16
- **[推理塌缩守卫] Agent 先于守卫创建时注册表两条读取路径同时失效：熔断生效但续写从未排队，回合被截断后静默结束**
  - **现象**：对话在思考中途**没有任何报错地突然结束**，界面上什么都不显示。
  - **触发条件（判别实验实测，非推断）**：Agent 注册表由**兄弟 fiber** `@deepseek-ai/dsh-agent` 提供，插件 `inject` 未声明 `agents`，Cordis 对未声明的服务属性读取**直接抛** `cannot get property "agents" without inject`。守卫有两条读取路径（`ctx.agents` 属性、`agent/created` 映射表），而**当 Agent 在守卫装载之前就已创建**时——插件 HMR 重载、或激活晚于会话建立，本 profile 的 `hmr` 是启用的——映射表为空，属性读取又抛异常，**两条路同时断**：`resolveAgent` 返回 `undefined`，`breakOff` 在**第一行** `if (agent === undefined) return` 就返回，**熔断（`return` 截断流）已发生，而 `cancel` 与 `steer` 都没发生**。截断的流没有 finish chunk，harness 的 `assembler.finish` 把「没有 finish」默认为 `{kind:'stop'}`，`agent-loop` 因此**当成正常说完**（既不报错也不重试），从用户视角就是「无预兆、无反馈地停了」。
  - **为什么之前没被发现**：守卫自己的测试假 ctx **直接给 `agents` 属性**，声明与否都能过；且**另一条时序是好的**——判别实验证实，Agent 在守卫装载**之后**才创建时，`agent/created` 映射表正常兜住（原代码 `cancels=1, steers=1`）。所以故障只在「先建 Agent、后装守卫」这个窗口出现，正是插件一旦重载就必然落入的那一个。
  - **改法（`reasoning-collapse-guard/index.ts`，一处修复全线路受益）**：读注册表改为**先走 `ctx.get('agents')`**（直读服务存储，无需 `inject` 声明，因此不受时序影响），属性读取保留为回退，另加服务形状校验 `asRegistry`。**没有采用给 `inject` 加 `agents`**——那会让插件在**不提供该服务**的宿主上永不激活（本仓库明令「旧代际是要求而非回退」），而 `ctx.get` 在服务缺失时返回 `undefined`，由属性回退与 `agent/created` 映射表兜住，两个方向都不牺牲。
  - **验证**：`npx tsc -b --force` 与测试树 tsc 均 0 错误；全量 **226 passed | 1 skipped（227 文件）、3745 passed | 7 skipped、0 failed**。新增 `test/reasoning-collapse-guard-registry.test.ts` 以**真实 Cordis 边界**建模（`agents` 属性按 Cordis 语义抛错、`ctx.get` 作答）：断言熔断同时**真的 cancel + steer 各一次**。**承重已双向检查（负对照）**：在「先建 Agent、后装守卫」时序下，还原 `ctx.get` 那一路立刻复现 `cancels=0, steers=0` 并使新用例失败；恢复后重新全绿。
  - **附（两处经实测否证的判断，故未改动）**：① 社区 PR 称 `z.union([z.object({}), z.const(false)])` 会 strip 掉 `maxBreaksPerTurn`/`cooldownMs`；以本机 schemastery 3.18.4 实测这些键**被完整保留**（`{"maxBreaksPerTurn":5,"cooldownMs":1000}`），`Config` 无需改动。② 曾怀疑 `preparedCall.stream()` 会绕过 `llm/stream` 瀑布使守卫失位；实测 `prepareCall.stream` 内部同样走该瀑布，**不成立**。
  - **未解决的**：用户报告 MiniMax 静默、而同期另一条线路的 deepseek 能正常 steer，本机全部可读会话存档（8 个）中**未出现任何守卫熔断痕迹**（`interrupted` 与续写 notice 均为 0），因此该差异**尚无证据定性**；本次修的是「时序窗口下熔断不留续写且完全静默」这条已复现的缺陷，不等同于已解释该差异。

## 0.24.4 - 2026-10-15
- **[Kimi Code] 额度倍率与缓存时长档位写进设置页说明：倍率此前只在官方英文 description 里隐含提及，缓存档位说明则完全没给选择依据**
  - **现象**：模型能力表里 `k3` 的说明是官方表格的英文原文，倍率只隐含在 "consumes about twice the quota of k3-256k" 一句里；`kimi-for-coding-highspeed` 的 3× 与 `kimi-for-coding` 的 1× 则一个字都没有。官方模型表实际声明的是 k3 = 2×、k3-256k = 1×、kimi-for-coding = 1×、highspeed = 3×，而**设置页从头到尾没有出现过这组数字**。缓存时长那一栏只说了「1h 写入更贵」，没给任何选择依据——用户无从判断该选哪个档。
  - **改法（结构化接入，非改文案）**：`KimiCodeModelOption` 新增 `quotaMultiplier: number | null`，由 `buildModelOptions` 从**静态注册表**填充（实时目录不发布倍率，因此是唯一来源），能力表「说明」列首行渲染为「额度倍率 2x」并进入悬停 facts。**注册表没有该 id 时填 `null` 而不是默认 1×** —— 把未知模型显示成 1× 会在一个专门用来说明「谁更费额度」的页面上低报一个 2×/3× 模型。顺带复用了一直定义却全项目无人使用的 `quotaCost` 文案键（与 `speedRegular`/`speedHighspeed` 同批预留）。
  - **缓存说明改写**：`cacheTtlHint`（中英双份）补齐两点——1h 写入**约为 5m 的两倍价**、留空时**实测有效期约 5–30 分钟**，并给出判据：回合间隔通常短于约 30 分钟就留空或选 5 分钟，调度／等子代理这类长空闲会话选 1 小时。
  - **验证**：`npm run typecheck` 与 `npm run build` 均 0 错误；全量 **225 passed | 1 skipped（226 文件）、3743 passed | 7 skipped、0 failed**（基线 3739，新增 4 例：倍率渲染、悬停 facts、未知 id 不渲染、DTO 四模型逐值 + 未知 id 为 null）。**承重已双向检查**：把 `client.ts` 的填充单独还原为硬编码 `1`，2 条新用例立刻失败（`expected { k3: 1, … } to deeply equal { k3: 2, … }`）。

## 0.24.3 - 2026-10-15
- **[Linux 凭据存储] 账号池撞上 secret-tool 的 8192 字节 stdin 上限：第 3 个账号添加后凭据写入成功、池写入失败，账号在 UI 闪现后消失（issue #54）**
  - **现象**：Linux（gnome-keyring）下添加第 3 个账号后账号区闪现即消失——凭据条目（7934B）惊险通过，但池条目（约 8960B）≥ 8192 被 `SecretServiceCredentialStore.save` 拒绝，`status.accounts`（池）永远少一个。该上限对齐的是 libsecret `secret-tool` 的 stdin 固定缓冲（超限静默截断仍 exit 0），且对**所有线路**（antigravity / claude / command-code / glm-coding-plan / kimi-code / minimax-code / ollama / step-code 的池与凭据调用点）一视同仁，账号一多都会撞。
  - **改法（`credential-store-secret-service.ts`，一处修复全线路受益）**：载荷 ≥ 8192 字节时改为**分片存储**——UTF-8 载荷 base64 后按 7000 字符切片写入独立 shard 条目（account 属性为 `<account>#<gen>#<i>`，Secret Service 属性精确匹配所以互不串扰），主条目最后写入作为**提交点**，内容为信封 `{ __dshChunked: { gen, chunks, bytes } }`；读取时按信封重组并校验解码字节数，损坏即报 `payload is too large` 同款 invalid 错误而非静默截断。小于上限的载荷保持单条目原格式，存量数据零迁移。shard 用随机代际（gen）标签：中断的 save 不触碰旧信封与旧分片，新代际要么整体提交要么回滚清理；提交成功后清理上一代分片（含分片→单条目的收缩场景）。`clear()` 改为先 lookup 探测：既拿到待清理的分片代际，也绕开 Ubuntu libsecret-tools 0.20.4 对不存在条目 `clear` 段错误的坑。分片数上限 128（约 650 KiB）防畸形信封。
  - **验证**：`npm run typecheck` 0 错误；全量 **225 passed | 1 skipped（226 文件）、3739 passed | 7 skipped、0 failed**。新增/更新 12 条 store 用例：分片往返（断言每片 stdin < 8192、重组后逐字节等于原载荷、载荷不出现在命令行参数）、缺失/篡改分片报 invalid、畸形信封拒绝、换代清理、收缩清理、clear 连带清分片、shard 写失败时主条目零触碰。launch 计数测试同步更新（save 多一次探测启动，这是分代清理的信息来源）。

## 0.24.2 - 2026-10-14
- **[三条登录线路] 回调端口探测窗口按「100 端口一块」的否证前提定宽，导致整段保留区把探测窗口吃穿：Windows 实测连续 277 个端口不可用，而窗口只有 128（command-code 只有 10）**
  - **现象**：本机全量 `npx vitest run` 稳定复现 **7 failed / 3711 passed**，全部集中在 `test/antigravity-callback-port.test.ts`（5 条）与 `test/login-open-browser-seams.test.ts`（2 条），报 `No usable local port for the Antigravity sign-in callback (tried 128 ports from 51121 on localhost)`，另有一条直接 `listen EACCES: permission denied ::1:51121`。
  - **根因（实测否证既有注释）**：`port-constants.ts` 写着「Windows 排除区最多 100 端口一块，128 覆盖任何一块」——本机实测从默认端口 51121 起**连续 277 个端口不可用**（51121-51397，`netsh` 表印证），窗口在排除区内部就耗尽，必然抛错。除静态表外还有一批**散落的单端口 EACCES**（51512/51580/51620/51840…）根本不在 `netsh` 表里，属 Hyper-V/HNS 动态保留，且会在**百毫秒尺度上出现与释放**。三个取值（`antigravity` 128、`claude` 128、`command-code` **10**）建立在同一个被否定之前提上。
  - **失效形态三条各不相同**：`antigravity` 抛错、`claude` 返回 `null` → `beginLogin` 把用户**静默推进手动粘贴流程**（机器上明明有数百个空闲端口就在保留区后面）、`command-code` 抛错且**没有手动流程可退**，窄窗口等于登录直接死掉。
  - **改法**：三条线路的窗口统一为 **1024**（≈实测最宽区的 3.7 倍；终点 52144 / 54716 / 6983 均远低于 65535，command-code 另有断言确保不越入 49152+ 的 OS 动态端口区）并重写被否证的注释，把 277 宽实测、失效形态与 ~0.35ms/次探测的最坏代价一并记入。`resolveCallbackPort` / `findAvailablePort` 各补一个**可选**注入式 `probe` seam（`claude` 本就已有同形参数），使「窗口契约」与「机器事实」解耦；生产默认值仍是真绑定，调用点逐字未变。`claude` 的 `probed.length <= CALLBACK_PORT_ATTEMPTS` 收紧为 `===`，`command-code` 测试里硬编码的 `5959 + 10` 改为常量推导（两侧区间断言保留，上界仍被断言）。
  - **command-code 的 10 为什么加宽（而非保持）**：「matches the official CLI」约束的是**起点**（5959 保留且仍先试，有测试钉死字面量），不是宽度；端口经 callback URL 交给 studio，5960+ 本就是「非 CLI 端口」，加宽不引入新的端口类别；决定性是失败形态——这条线路没有手动流程可退，窗口耗尽即登录失败。
  - **测试为什么不碰真实 socket**：曾出现「用真实 socket 拼一段连续占用区」的写法在同一棵树上**时过时不过**（40 轮 3 轮失败，且 3 次全部停在 build 期就是 EACCES 的端口上，自持有端口一次都没变）——动态保留区会在测试运行途中解禁。新用例因此**全部注入 probe**，零真实 socket、零 skip，与机器排布无关。
  - **验证**：`npm run typecheck` 0 错误；全量 **225 passed | 1 skipped（226 文件）、3732 passed | 7 skipped、0 failed**（基线 7 failed）；承重文件连跑 20 次全绿；`login-open-browser-seams.test.ts` **未改测试**，靠生产修复自然通过且真的走到了 abort 分支。承重已双向检查：常量单独还原为 128/10 时 5 条立刻失败（`expected 128 to be greater than 277`、`expected null to be 53969`、`expected 'manual' to be 'loopback'`、`No free local port … (tried 10 ports from 5959)`）。
- **[Kimi Code] 上游瞬时过载不再被当成账号限流：一次 `The engine is currently overloaded` 曾把唯一账号冷却 15 分钟，重试期间连一次网络请求都发不出去**
  - **现象**：现场会话 `session-70d30e6b`（2026-10-14 20:29）一个回合以 `全部 1 个 Kimi Code 账号均处于配额限制或冷却中 (429)。最短预计在 15 分钟后解除冷却。` 失败。账号登录正常、订阅正常、额度正常，用户点一次「继续」后自行恢复。三次重试的间隔为 3.2s / 6.1s，**等于纯退避时间、零网络耗时**——请求根本没发出去。
  - **根因（两处叠加）**：① `classifyKimiFailure` 只在正文命中 `exceeded_current_quota_error` / `insufficient balance` 等额度文案时才判为额度类，`The engine is currently overloaded, please try again later.` 一条都不匹配，于是落进 429 兜底分支得到 `RATE_LIMIT`；② adapter 的 HTTP 分支与 in-band 分支的冷却判据都是**裸状态码 `response.status === 429`**，与错误码无关，所以分类改对也拦不住冷却。过载因此被写进 `cooldownUntil`（无 `Retry-After` 时套用 `POOL_COOLDOWN_MS = 15 分钟`）并**落盘**，号池随即用 `isEligible` 把唯一账号判掉，`allUnavailableError` 拼出上面那句话。单账号号池没有第二个账号可轮转 = 一次过载直接锁死整条线路。
  - **这与全仓约定相悖**：`glm-coding-plan/mapper-openai.ts` 早已把 `OVERLOADED` 映射为非账号级的 `SERVER`，注释写明「把过载混进 RATE_LIMIT 会让号池按限流去冷却账号，而过载根本不是某个账号的错」；`claude` 线同样按 kind 分类、不冷却过载。本线路缺这道区分是偏离，不是取舍。
  - **改法**：新增 `UPSTREAM_OVERLOAD_PATTERNS` 按**正文**识别过载（`engine is (currently )?overloaded` / `upstream model provider is temporarily unavailable` 等，刻意保留限定语，避免吞掉将来可能出现的「本账号请求量过载」类真限流），`KimiFailureClassification` 新增 `upstreamOverload` 字段把「归属」显式带出来——`code` 只有一个、说不了「可重试」与「不属于任何账号」这两件事，`accountScoped` 只回答「能不能换号」而不回答「要不要冷却」。过载返回 `SERVER`（仍在 `retryableCodes` 内，退避重试行为不变；用 `RATE_LIMIT` 会让 UI 读出「你的账号被限流了」这个错误结论）；HTTP 分支与 in-band 分支**都**加 `!failure.upstreamOverload` 排除，两条路行为一致。
  - **验证**：`npm run typecheck` 0 错误；`test/kimi-code-adapter.test.ts` 41 例 + `test/kimi-code-account-pool.test.ts` 22 例共 63 例全绿；全量 **3732 passed | 7 skipped、0 failed**。承重已双向检查：把 `adapter.ts` 单独还原后，3 条新用例立刻失败（`expected 'RATE_LIMIT' to be 'SERVER'` 等，含「账号留在轮转里且真的重发了请求」「in-band 与 HTTP 结论一致」两条端到端断言）。

## 0.24.1 - 2026-10-14
- **[调度模式 & 子代理授权守卫] 插件端机制级修复模型调用 `list_subagent_models` 后仍疯狂翻找本地文件定义的问题，并全面优化预设提示词（现场会话 `session-01724ca8`）**
  - **现象**：主模型在启动阶段已调用 `list_subagent_models`，但因无参调用 `list_subagent_models({})` 只返回 provider 摘要，或看到上游工具描述写着 `"Catalog membership is advisory"` / `"Child LLM selection is optional..."`，不敢直接采信返回值，紧接着连续 9 个回合在工作区 grep `subagentModelAuthorization`、读取源码、递归扫描 `~/.dsh`（触发 120s 命令超时）并翻看 `settings.json` / `cordis.patch.yml` 以寻找「真正的允许清单定义」。
  - **插件端机制级修复（`src/host/subagent-model-authorization.ts`，零修改上游 DSH）**：
    1. **`tools/post-execute` 输出增强（`enrichListSubagentModelsOutput`）**：当会话开启子代理模型授权守卫且允许清单生效时，拦截成功的 `list_subagent_models` 调用（含 PTC `run_code` 内调用），在原始输出末尾直接附上本会话全部已授权的 `{ provider, model }` 拆解对（`- <provider>/<model> -> provider: "<provider>", model: "<model>"`），使模型哪怕只调一次无参 `list_subagent_models({})` 也能一步拿到完整授权路由与精确传参字段。
    2. **`system-prompt/assemble` 工具描述原位重写（`rewriteAuthorizedPromptAssembly`）**：当会话受允许清单管控时，在系统提示组装阶段原位改写 PTC 模式的 `tools:sdk` section 与 Native 模式的 `assembly.tools` 中 `list_subagent_models` 的 `"Catalog membership is advisory..."` 及 `subagent` 的 `"Child LLM selection is optional..."` 误导描述，直接替换为本会话的强制显式选模型要求与已授权路由清单，从源头消除工具 schema 与守卫规则的冲突。
  - **预设提示词全面优化并统一为英文（`src/host/agent-preset.ts` 与 `presets/dispatch/agent.cordis.yml` 逐字节同步）**：
    1. **全英文统一与执行主线对齐**：将 `persona.config.prefix` 与 `plan-mode.config.section` 统一为高信噪比英文指令（与 DSH 工具签名及运行时系统提示词语言保持一致）；在顶部新增 `[Execution Pipeline]` 速查流水线，并将 `## R0.5 · Compatibility Gate` 调整至 `## R0 · Complexity Triage` 之前，使阅读顺序与实际执行顺序完全一致。
    2. **消除 `G4` 与 `R2` 的张力**：在 `R-G` 的 `G4` 中明确补注本会话允许的子代理模型路由由 `list_subagent_models` 直接提供而非仓库文件，防止模型把「查仓库事实」泛化到搜本地允许清单。
    3. **重写 `R2 · Model Routing`**：明确允许清单的唯一真源是 `list_subagent_models`（无参调用末尾已直接附上完整 `provider/model` 拆解清单），直接采信其输出而无需去翻本地配置文件或工作区代码交叉核对（避免硬性禁读文件影响正常的配置/源码任务），移除诱发 grep 的内部符号名 `subagentModelAuthorization`，并新增 Anti-Pattern 第 16 条。
    4. **精简重写 `plan-mode.config.section`**：消除了原本与 `R-G` 大段重复的冗余段落，收敛为与 `R0 / R-G / R2` 紧密衔接的英文四段式规则（`[Plan Mode]`、`[Read-Only Exploration & Clarification Interview]`、`[Plan Completeness]`、`[Plan Approval]`），并在只读探查段同步指明直接使用 `list_subagent_models` 返回的路由。

## 0.24.0 - 2026-10-14
- **[Antigravity] 新增 Gemini 4 Argon（`gemini-4-argon`）并同步官方 2.23.0 客户端版本标识（2026-10-14 线上实测）**
  - **版本门控（User-Agent）**：实测确认 `/v1internal:fetchAvailableModels` 对 `User-Agent` 版本存在门控——旧 `2.8.0` (`cl=963137146`) 仅下发 26 个模型且默认模型停留在 `gemini-3.8-flash-high`；升级为官方最新客户端 `2.23.0` (`cl=998057262`) 后服务端下发 29 个模型（新增 `gemini-4-argon-low` / `-medium` / `-high`），并将 `defaultAgentModelId` 切至 `gemini-4-argon-medium`。同步更新 `DEFAULT_ANTIGRAVITY_VERSION = '2.23.0'` 与 `DEFAULT_ANTIGRAVITY_CL = '998057262'`。
  - **模型与路由**：在可选目录首位新增 `gemini-4-argon`（`Gemini 4 Argon`，上下文 `1048576`，最大输出 `65536`，支持文本与图片输入及 `low` / `medium` / `high` 三档思考）；线上实测不存在裸 `gemini-4-argon` 或 `gemini-4-argon-tiered`（均返回 404），路由按档位映射至 `gemini-4-argon-low` / `gemini-4-argon-medium` / `gemini-4-argon-high`（默认 `gemini-4-argon-medium`，`off` 走 `gemini-4-argon-low` 并在 `thinkingConfig` 中设 `includeThoughts: false`）。
  - **思考配置**：`mapper.ts` 的 `isGemini3` 扩展为 `isGemini3Or4`（`/^gemini-[34][.-]/`），覆盖 Gemini 4 系列运行时。
- **[调度模式] 与 Agent Teams 改为刻意互斥：检测到就停，不再「换一套词汇接着干」（现场问题：开了智能体团队后这套调度就不好使）**
  - **现象**：组合了 `@deepseek-ai/dsh-experimental-agent-team-profile` 的部署里，调度模式「派得出去、回访不了」——`list_agents` 看不到 `subagent` 的孩子，`send_message` 只认成员名，`interrupt_agent` 同理。复审、返工、追问三条通道同时失灵。
  - **根因（两层）**：① **时机**——`TeamRoster.tryMembership` 对任何「无 `parentSession`、且不是 subagent descriptor」的 Agent 直接判为 `lead`，不需要先有 teammate，于是 team 工具从会话第一轮就装在 Lead 上，顶替掉内置的 `send_message`/`list_agents`/`interrupt_agent`——**还没派发就已经失去协调工具**。② **组合非法**——team 的 scoped 注册与内置同名工具按「近的层遮蔽远的层」解析，而 `dispatch` 正是那组旧定义的持有者（0.1.7+ 由本插件在运行时注册里挂载四行，preset 每一代独立 `createScope`，与宿主组合里被 patch 置 `disabled` 的那四行不是同一批实例）。上游文档对此写得很直接：`tool-agent-team`「当同名的旧全局 subagent 工具必须继续可用时，请不要选择……想同时使用两者的组合必须禁用旧定义」。
  - **原设计为什么不够**：R0.5 原本做的是「侦测协作模式 → 按模式换协调词汇」（原 R-T）。它在有 teammate 时让模型改用成员词汇继续编排，但遮蔽由 scope 链决定、persona 改不回注册表，于是「适配」只能改行为、改不了「哪些工具被顶替」这个事实。更糟的是它把失败**藏**起来了：roster 里查不到孩子 ≠ 孩子没了，模型会误判成子代理丢失并重复派发。第三，teammate 结构上拿不到 per-task 路由（`SpawnTeammateRequest` 无 model 字段，构造 `startContinuable` 时整段省略 `agentOptions`），组队等于自愿放弃 R2。
  - **改法**：persona 的 R0.5 由「协作模式侦测」改写为**兼容性闸门**（每个新会话判一次，早于 R0 分诊）：两个 team 工具都不存在 → 写一行「编排可用：subagent」后照常编排；任一存在 → 本会话**不可编排**，按顺序只做三件：一句话说明不兼容 → 一次 `ask_user_question` 给出三条出路（关掉 bundle 重启并新建会话 / 换 preset / 本次直接做）→ 用户答复前不分诊、不规划、不派发、不动文件。**原 R-T 整段删除**，teammate 词汇（`team_task_*`、`target: <成员名>`、`wait_agent()`）在两份 persona 里不再出现；R8 的 teammate 专属条款与反模式 11/12 一并重写为「停在闸门处把选择交给用户」。
  - **边界不变的部分**：模型路由守卫不动。`spawn_teammate` 仍是 `subagentModelInheritTools` 的 inherit 成员（成员一律继承 Lead 路由，守卫校验它实际继承到的那条）；README 新增一条建议——用调度模式时可把它从该列表去掉，误用即硬拒。插件默认值不改，因为那是全局设置、会波及不用调度模式的会话。
  - **解除互斥的上游条件（尚未落地）**：① `agent-team/src/roster.ts` 构造 `startContinuable` 的 request 处补上 `agentOptions`，给 `SpawnTeammateRequest` 与工具 schema 加路由字段、创建前接 `assertAllowedModelSelection`；② 把 team 工具的安装条件从「是 team 成员」收紧为「**有 teammate**」——后者能直接消掉「Lead 第一轮就被顶替」。只做 ① 不够。
  - **验证**：`npm run typecheck` 0 错误；`test/agent-preset.test.ts` 29 例全绿（新增「检测到不兼容就停、不适配」的用例，同时断言两份副本里 R-T / `team_task_*` / `wait_agent()` / 「说明你是子代理或 teammate」等降级措辞**一个都不剩**）；全量 `npm test` **223 passed | 1 skipped（224 文件）、3706 passed | 7 skipped | 1 failed**——唯一失败是 `test/claude-oauth.test.ts` 的「占用端口时报告真实绑定的那个端口」，单跑该文件 43/43 通过。本轮三次全量里出现过两个**不同**的环境敏感用例偶发（本次是端口占用，上一轮是 `antigravity-token-store` 的真实 DPAPI 写入），二者都只依赖真实 OS 资源、与本次 diff 无交集；此前一次全量基线为 3708 passed | 0 failed，差的 2 例来自被合并掉的 teammate 词汇用例。
- **[调度模式] 新增规则段 R-W「回合边界」，一次修掉三处现场问题：占位长命令等待、目标续跑打断等待、需要拍板时用文字停下**
  - **问题 1（等待 = 自己造一个）**：派出子代理后，模型会去跑一条长时间命令挂着等（`sleep`、轮询、`watch`）。子代理完成的通知本来就是自带的，这条命令换回来的信息量是零，却实打实烧掉上下文与预算，还把用户晾在一段沉默里。
  - **问题 2（目标把等待从中间劈开）**：部分模型在任务开头主动创建目标。目标一旦激活，DSH 会自动续跑把主代理叫醒，而子代理何时返回不由它控制——于是主代理在半路被续跑打断，重新分诊、重新检查「还差什么」，一次干净的等待被拆成两段，附带每次续跑都要重载整段历史。
  - **问题 3（该问的不问，该停的用文字停）**：收到子代理全部内容后需要用户决策时，模型用一段文字结尾就停下，等用户自己把那段话翻译成一次输入。提问本是代理的工具，不该转嫁给用户。
  - **修法**：新增编号规则段 `R-W · 回合边界（等待 / 目标 / 提问）`，三件事放在一起是因为它们都落在回合边界上。① 等待：默认结束本轮回复、一个工具都不调，由完成通知唤醒；禁止 `sleep`/轮询/`watch` 等占位长命令；确实被阻塞时才用 `job_output({ wait: true })` 有界地等一次（teammate 模式对应 `wait_agent()`），并在停下前说清「派出去了谁、在等什么、拿到证据要做什么」。② 目标：除非用户明确要求，不调用 `create_goal` / `/goal`，任务清单一律落 `todo_write`（R7 同步改了措辞）。③ 提问：一切「我停在这里是因为缺一个决定」的停点都用 `ask_user_question` 递出去，含选项、推荐答案与自定义输入口子；例外只有 plan mode 的计划审批（走 `exit_plan_mode`）与任务完成后的收尾。
  - **交叉引用**：反模式列表新增第 13–15 条，逐条对应上面三件事；`R-G` 的 G3 补一句「同一条要求覆盖访谈之外的每一个停点」；【角色识别】把 `R-W` 列入面向调度者、对子代理/teammate 不生效的规则清单。
  - **两份副本**：persona 在 `src/host/agent-preset.ts`（0.1.7+ 运行时注册的声明）与 `presets/dispatch/agent.cordis.yml`（0.1.6 及以前的文件同步）里各存一份，`test/agent-preset.test.ts` 逐字节校验二者一致，因此本次两处同步修改；测试新增 1 例（30 例），文档同步更新 `presets/dispatch/README.md` 与根 `README.md`。
  - **验证**：`npm run typecheck` 0 错误；`npm test` **223 passed | 1 skipped（224 文件）、3708 passed | 7 skipped | 0 failed**；`test/agent-preset.test.ts` 由 29 例增至 30 例（新增 1 例断言 R-W 的三条规则与反模式 13–15）。首次全量运行时 `test/antigravity-token-store.test.ts` 的真实 DPAPI 用例在并行下失败 1 次，单跑该文件（8/8）与第二次全量均全绿，属既有的偶发；本次 diff 只涉及 preset 文本、文档与该一个测试文件，与凭据存储无交集。
- **[Antigravity] 模型目录与路由对齐线上 `fetchAvailableModels`（2026-10-12 快照）**
  - **目录**：删除已下线的 Claude Opus 4.6 / Sonnet 4.6（目录里 Claude 只剩 5.5）；Gemini 3.7 Flash 改用目录中真实存在的 `-low/-medium/-high`，不再走未列出的 `gemini-3.7-flash-tiered`；修正 Gemini 3.5 Flash 错位一档（官方 “(Low)” 是 `extra-low`，选 low 原先拿到的是 Medium）；新增 Gemini 3.5 Flash Lite、Gemini 3.1 Flash Lite；目录过滤掉 `tab_*` 编辑器补全模型。
  - **生图模型下架**：`gemini-3.1-flash-image` 的产出是图片，而 Harness 只接受纯文本的助手输出（dsh-llm `ImageBlock` 注释），聊天线路只能丢掉图片；应改为图片生成工具承载。
  - **不再静默跨模型降级**：每次请求只发用户所选模型对应的一个运行时 ID。原先 404/429 会悄悄换到 `off` 档或别的模型（3.8 → 3.7 → 3.6、3.1 Pro High → Low），用户拿到的并不是自己选的模型。
  - **429 按配额族冷却**：Gemini 与 “Claude and GPT” 是分开计量的配额，一族耗尽不再让该账号另一族一起停用 15 分钟；冷却时长优先读 Google 错误体里的 `quotaResetTimeStamp` / `quotaResetDelay` / `RetryInfo.retryDelay`，最后才用 `Retry-After`。
  - **Gemini 2.5 思考预算按模型收敛**：Flash/Lite 上限 24576（原先 high 发 32768），Pro 下限 128 且不能关闭。
  - **异常结束原因不再当作正常结束**：`SAFETY`、`RECITATION`、`PROHIBITED_CONTENT`、`MALFORMED_FUNCTION_CALL` 等，以及 `promptFeedback.blockReason`（提示被拦截），都改为 error finish 并附上上游 `finishMessage`；原先会以空回复结束本轮。
- **[Antigravity] 新增生图工具 `antigravity_image_generate`（同 Codex 生图工具的形态）**
  - 走已登录的 Antigravity 账号池调用 `gemini-3.1-flash-image`，参数 `prompt`（必填）与可选 `aspectRatio`；返回图片存为附件、渲染为图片块，嵌套调用时以 notice 注入下一轮请求。客户端复用 Codex 的生图卡片。
  - 计入 Gemini 配额族：429 只冷却该账号的 Gemini 配额并换下一个账号；Antigravity 线路关闭时工具拒绝执行。
  - 返回图片在入库前校验媒体类型白名单、base64、大小上限与文件头魔数，`thought: true` 的草稿图被跳过；无图时把 `finishReason` 与模型文字一并报出。
- **[Antigravity] Claude 工具调用使用 `VALIDATED` 模式**：带工具且未显式指定 `toolChoice`（或为 `auto`）的 Claude 请求发送 `functionCallingConfig.mode: VALIDATED`，显式 none/any 不变；Gemini 不受影响。若服务端以 400 拒绝该模式，同一模型去掉 `toolConfig` 重试一次，并在本进程内不再发送（协议回退，不换模型）。
- **[Antigravity] 上下文/输出上限改为优先读 `fetchAvailableModels`**：目录条目解析 `maxTokens`（或 `inputTokenLimit`）与 `maxOutputTokens`（或 `outputTokenLimit`），兼容 int64 字符串；一个可选模型对应多个运行时 ID 时取最小值，目录缺失时回落内置表；用户覆盖值仍然优先，设置页「默认上下文」随之一致。
  - **诚实声明**：生图请求的 `requestType: 'image_gen'`、Claude 对 `VALIDATED` 的接受情况、目录上限字段名，均来自社区客户端与公开文档，**没有**用真实账号抓包或实测；三处都留了回退（生图失败如实报错、VALIDATED 被拒自动回退、字段缺失回落内置表）。

## 0.23.0 - 2026-10-13
- **[Ollama] 思考档位从「猜白名单」改为「读模型自己声明的事实」，并接通设置页的默认档位（用户报障：ollama 线路缺少模型思考档位选择器）**
  - **问题（三层各缺一环，不是 UI 漏做）**：本插件其余每条线路都在 `adapter.resolveModel()` 里返回 `reasoning: { efforts, defaultEffort }`，Harness 的模型选择器只在拿到它时才渲染档位下拉——Ollama 是唯一不返回的线路，所以下拉根本不出现。而 Harness 侧的行为不是「静默忽略」而是硬拒绝：`resolveCallWithInfo` 在 `reasoning === undefined` 且调用方传了 `reasoningEffort` 时抛 `UNSUPPORTED_REASONING_EFFORT`。同时设置页的 `defaultReasoningEffort` 是一个**写进去就没人读的死字段**——`token-store.ts` 读写完备，但 `/settings` 路由只处理 `enabled`，卡片没有下拉，`OllamaWebStatus` 里也没有这个字段。
  - **第一处：档位阶梯改为由模型元数据驱动**。`POST /api/show` 返回的顶层 `thinking: { values, default }` 是该模型**唯一一处**自述其 `think` 接受值的来源（官方 thinking.mdx 逐字）。新增 `fetchModelThinking()` 读取它，`reasoningEffortsForModel()` 据此构建阶梯；原有的 `gpt-oss` / `deepseek-r1` / `qwq` / `qwen3` 四个前缀白名单**降级为回退**——只在元数据读不到时使用，无 `declared` 时行为逐字不变。于是白名单之外的家族（如 `glm-4.6:cloud` 若声明 `['low','high']`）也能拿到自己的正确阶梯。
  - **第二处（本轮最关键的缺陷，验收阶段抓出并退回返工）**：档位集合与 wire 取值曾由**两张不同的表**产生——集合走 `reasoningEffortsForModel`，取值走 `thinkForModel`——于是对声明 `values: [true]` 的模型（支持思考、**不允许关闭**），集合仍无条件给出「关闭思考」位置，选中后发出 `reasoning_effort: 'none'`，而官方文档明写 `"none"` 请求 `false`：**等于对一个明确声明不接受 `false` 的模型发了 `false`**。同源漏洞是混合声明 `['low','high',false]` 被判成 `levels` 后 `false` 被字符串分支静默丢弃，该位置**选了什么也不发**。修法不是加特例，而是让正反两向由**同一张表** `{ value, id, name }` 导出：`true` → 开启思考、`false` → 关闭思考、字符串原样保留拼写与声明顺序。`values:[true]` 因此不再提供关闭位，`['low','high',false]` 则三项齐全且各自发出正确的 wire 值。
  - **第三处：接通设置页默认档位**。`OllamaWebStatus` 增加 `defaultReasoningEffort`，`/settings` 与 `/models` 两个分支接受并校验它（只收 `null` 或四档词表，越界返回 400；校验前置到写入之前，避免带多个字段的请求被半应用），客户端新增 `setDefaultReasoningEffort()` 与一个下拉框，`null` 是「不指定」这一可撤销的真实取值而非缺省。
  - **降级纪律**：探测的每一种失败形态（无凭据 / 网络错 / 401 / 500 / 代理 HTML / 结构不符 / 空 values）都返回 `undefined` 且**绝不抛错**——读不到元数据只是「少一个阶梯」，不能让设置页或聊天链路出错。请求侧同理：目标模型表达不出的档位**只丢档位、不丢回合**。探测按 modelId 记忆化（仅成功才缓存，并发合并为一次），且在 `requestStream` 内**惰性**发起——无条件探测会读空 `test/stream-activity-idle.test.ts` 手工喂的心跳流，该用例会变红（此约束写在 `adapter.ts` 注释里）。
  - **验证**：`npm run typecheck` 0 错误；全量 `npm test` 220 passed | 1 skipped（221 文件）、**3670 passed | 7 skipped | 0 failed**。新增 `test/ollama-thinking.test.ts`（24 例，覆盖 `[true]` 无关闭位、两种布尔声明顺序、混合声明三位置各自的 wire 值、8 种探测失败形态、记忆化与并发合并、`:cloud` 后缀命中）与路由/卡片各 7 例。既有 20 例中 19 例一字未改；1 例按新语义重新锚定（`drops an unexpressible stored level...`：原断言 `reasoning_effort === 'auto'`，那正是「把 high 强扭成 true」的旧特例，改为 `toBeUndefined()`——新值更严格，用例主张不变）。
  - **独立验证**：调度者另写一次性用例断言最强不变量——「每一个被提供的档位都能反查回一个声明过的 wire 值」，7/7 通过后删除。
  - **诚实声明**：全部证据来自官方文档与桩测，**没有**对真实 Ollama Cloud 账号实测过各模型的 `/api/show` 返回；「档位会正确出现」是由文档加 444 例桩测推出的结论，不是眼见为实。

- **[GLM（ZCode 账号）] 删除客户端签名层（Client Signing V4），并把四条外部证据补进 README 已知限制**
  - **问题**：签名层以「实现了但默认关闭 + 能力门控」的形态长期留在生产路径上——`signing.ts`、契约里的能力位、`DSH_GLM_*` 开关一应俱全，README 也照此写着「默认关、需要显式打开」。它本身是 C 级证据（社区经验 / 架构推断，无实测），按本仓库规则 C 级「不得进入默认路径」；而这一次连一份**能证明自己有用**的证据都没有。
  - **后果**：一个逆向来的签名算法（移植自 MIT 的 `zcode-signer.ts`）留在仓库里、留在能力清单里、留在环境变量表里，此后每一轮改动都要再回答一次「这个开关要不要动」。唯一有实测记录的项目做过 A/B 对照，**带签名与不带签名的响应归一化后完全一致**（都是 429/1113）；官方那个本可当作开关信号的 feature gate 端点 `/api/v1/agent/configs` **根本不校验凭据**，两类凭据拿到逐字相同的响应，答不了「签名是否启用」。README 里那句「默认关、需要显式打开」还会让读者以为存在一个可开启的官方机制。
  - **修法**：**整层删除**——生产路径上不再有任何签名接线、能力门控或环境变量入口，能力清单里的对应条目一并去掉。**没被证明的那一半照记不误**：服务端是否真会因为缺签名返回签名错误，至今从未被观察到；这不是「已验证不需要签名」，而是「从未验证过」，两者的区别不因为实现被删掉而消失。
  - **文档**：四条有外部证据的事实补进 README 的「已知限制」，逐字引用并注明来源与证据等级：① 签名层**已删除**及其依据（实测 A/B 归一化一致 + 官方 gate 不校验凭据）；② 资源包 / 充值余额与套餐额度**互不消耗**，资源包的入口是通用面 `/api/paas/v4` + 开放平台 API Key，本线路不接（官方配置页 zcode.z.ai/cn/docs/configuration 逐字）；③ 免费体验额度的**逐模型构成**（GLM-5.3 300 万 token / 日、GLM-5.3-Flash 500 万 token / 日）与**时限**（仅限 5 天、过期不再补发，官方配置页逐字）；④ 本线路**直连** `api.z.ai/api/anthropic`，而官方客户端在 fetch 层把它重写到 `/api/v1/ultra*` 托管网关（官方开源仓库逐字），因此记为观察项而非缺陷。
  - **测试**：删除 `test/glm-coding-plan-signing.test.ts`（原 514 行）；不新增用例——被删掉的是一整条能力，生产面随之消失，没有留下需要新覆盖的分支。
  - **验证：`npm run typecheck` 0 错误；全量 `npm test` 219 passed | 1 skipped（220 文件）、3632 passed | 7 skipped | 0 failed。** 改动前基线为 221 passed | 1 skipped（221 文件）、3653 passed | 7 skipped（3660）：减少的 21 例与 1 个文件正是被删掉的 `test/glm-coding-plan-signing.test.ts`（21 例 / 514 行），其余用例计数未变。

## 0.22.0 - 2026-10-12
- **[共享号池] 「全部账号不可用」不再伪造 429 与 15 分钟冷却（issue #53）**
  - **问题（伪造 429 与 15 分钟）**：共享号池的 `allUnavailableError` 不看「为什么都不可用」，一律返回 `RATE_LIMIT` + `status 429`，文案里的分钟数取自「最短冷却」；当没有任何账号在冷却时 `shortest` 是 `Infinity`，于是落到**硬编码的 `15`**。用户被告知等待一个从未开始、也永远不会结束的窗口，而唯一有效的处置（重新登录）一个字都没提。另外 `retryAfterMs` 把 `Retry-After` 封顶在 10 分钟，所以这条路径上**物理上不可能**出现 15 分钟的真实冷却。
  - **修法**：先问「池里还有没有任何凭据可用的账号」——没有则以 `AUTH` + `status 401` 报「全部 N 个账号均需要重新登录」，不再提冷却；有冷却才按 429 报告，且分钟数在**没有实测重置时刻时是 `null`**（而不是编一个数），`allUnavailableMessage` 钩子签名随之改为 `number | null`，antigravity / glm-coding-plan / step-code 三处覆写同步跟上，并新增可选的 `allAuthFailedMessage` 钩子供线路自定措辞。**刻意排除**「只是这次请求把自己能试的账号试完了」：tried-set 是重试循环的簿记，那些凭据完全可用，不能因此让用户去重新登录。
  - **测试**：号池 3 例（全部凭据失效必须报 AUTH，且文案里不得出现 `429` / `15 分钟`；试完 tried-set 仍报 RATE_LIMIT；钩子拿到的 `waitMinutes` 在没有冷却时不被调用、有真实冷却时是实测分钟数）。两处既有断言把旧行为写成了期望（`claude-account-pool` 把「全部账号凭据失效」钉成 `RATE_LIMIT`），按其真实意图（路由拒绝、且不得触发 refresh）改为 `AUTH`。
  - **变异验证**：把 `allUnavailableError` 的 AUTH 分支短路后，4 条用例（含 2 条新增）以真实的 `RATE_LIMIT` / `429` 失败。恢复后全绿。
  - **验证：`npx tsc -b --force` 0 错误；全量 `npx vitest run` 220 passed | 1 skipped（221 文件）、3653 passed | 7 skipped | 0 failed。**
- **[Step Code] 新增「Step Code（Step Plan 订阅）」线路：StepFun 国区 / 国际区订阅与开放平台 API Key 接入，含套餐额度与缓存用量卡片**
  - **能力来源**：StepFun 官方开源的 Step-Code 客户端。四个凭据 profile（`step_plan` / `step_plan_oversea` / `platform_cn` / `platform_oversea`）**与官方 `STEP_LOGIN_PROFILE_IDS` 逐字相同，一个不多一个不少**；区域（`cn` = stepfun.com，`intl` = stepfun.ai）是**凭据的属性而不是请求的属性**，由 profile 唯一决定，所以设置页不给自由输入——区域交叉的凭据会被上游直接拒绝。同一个号池里可以同时持有两区账号且互不串用。
  - **四条登录入口互不替代**：云端轮询的浏览器授权（**不开本地回调端口**，流程跑在 host 上，卡片每 2 秒轮询）、手工粘贴 Platform API Key、只读导入本机 `~/.stepcode/auth.json`（**只读，绝不改写 stepcode 的任何文件**），以及仅用于读额度的开发者中心凭据。前三条的导入**失败永不阻断**：契约把失败拆成四个 reason（没文件 / 读坏了 / 形状不认识 / 里面不是 Step 的登录态），卡片据此给出四个不同的下一步，一律回落浏览器登录或手工粘贴。
  - **能力不从模型名推断**：模型目录**完全靠运行时发现**，随包表**刻意为空**。每行的一句话描述、是否收图片、接受哪些思考档位、上下文窗口全部来自上游目录字段，拿不到证据时按兜底值显示而不是猜。档位在本地先收敛到**模型真实梯子**（`reasoning_effort_support_list`）再发出去，所以设置里列出 DSH 的完整档位词汇也不会给只认两档的模型发错档。
  - **⚠️ 额度接口是非公开接口，这是本线路唯一的合规与稳定性风险点**：先用开放平台**账号密码**换取 `Oasis-Token`，再用它读 Dashboard。上游随时可以改形状、改鉴权或直接关掉。处置是把它隔离成**一个只读、失败永不阻断**的面：额度读不出来时卡片照旧渲染，模型请求一个字节都不受影响。卡片上如实写出「非公开接口」这行字，不把尽力而为的读数包装成有 SLA 的承诺。
  - **两代套餐分别渲染，不揉成一份「看起来一样」的进度条**：老式账号只有 5 小时 / 周窗口（有已用百分比），新式账号只有 Credit 月池（总额 / 剩余的绝对量）。判定**按载荷形状**（老式窗口字段 vs `credit_buckets`）而不是只信 `plan_family`；两端都认不出来时只显示「认不出」，**一个进度条都不画**——画出来的是上游从没说过存在的东西。折算成百分比同样被拒绝：Credit 桶的分母要自己选，而新式套餐里不同桶的地位并不等价（订阅额度与充值额度不是一回事），折出来的是编的。
  - **缓存区只有 token 维度，不出现任何金额**：Step 服务端是自动前缀缓存，客户端没有「写入」这个动作，所以**写侧恒为 0 并被显式标注**（`always-zero-on-this-route`）而不是画一条永远是 0 的条；官方模型表里四个 cost 键全是 0（单价未文档化），所以整页只展示 token 与命中率，**不展示任何金额**——拿 0 当单价算出「省了 0 元」是正确但无用，拿编的费率算出「省了 N 元」是撒谎。「在请求里发送缓存参数」做成**默认关闭**的能力位，因为官方对 Step 端点默认也不发该字段。
  - **凭据边界**：api_key、`Oasis-Token` 与账号密码**一律不出现在任何 DTO 里**。手工粘贴与账号密码登录的请求体正因如此**刻意不在冻结契约里声明**（它必然带凭据，由 host 侧自行解析）；卡片只显示「有没有凭据、从哪来、大概什么时候过期、上次读它出了什么问题」，而这三条秘密只在点击提交那一刻随请求体过一趟 host，随即被清空——不写本地存储、不进 URL、不写日志，也没有任何接口能把它们读回来。
  - **接入方式（全部是追加）**：hub 描述符追加在 `ollama` 之后、输入框胶囊槽位 `step-code-quota` 取 **order 43**（接在 `glm-coding-plan-quota` 的 42 之后顺延）、新增 `dsh-step-code` 命名空间与一张自有样式表。**既有线路的卡片顺序与槽位号一个字符都没有动**——给已上线的线路重排位置没有收益，只有风险。
  - **测试**：新增 `test/step-code-ui.test.tsx`（5 例，jsdom，全程 mock fetch 且**只在本线路 `/step-code/api` 前缀下应答**，越界请求当场抛错）覆盖卡片渲染账号区 / 额度区 / 模型清单、`quota` 为 null 不崩且不画 0%、`windowed` 与 `credit` 两种额度分别渲染、缓存区不出现任何金额且写侧显式声明恒零。既有测试只**追加条目**：`client-registration` 的注入次数、胶囊注册表、`TAB_IDS`、卡片名与开关数；`hub-overview-ui` 的 summary 与卡片顺序；`client-style-ownership` 的 SHEETS 表。
  - **实机验证（本轮用真实账号补齐，分档如实列出）**：
    - **live 验证通过**：浏览器授权开流/轮询；**账号密码换 `Oasis-Token`**（`RegisterDevice` → `SignInByPassword`）；用该 token 读 `QueryStepPlanRateLimit` 与 `GetStepPlanStatus`（真实返回套餐 `Plus`、`plan_family=2`、Credit 桶总额与剩余）；模型目录字段与档位回落按实测载荷对齐。
    - **仅 mock 验收**：模型面真实对话请求、手工粘贴 Platform API Key 的完整会话、`adopt` 四种失败分支、额度卡片的渲染本身。
  - **上线后修的两处硬伤（都是「HTTP 200/401 却读不出东西」，错误措辞会把根因指向错误的字段）**：
    - **`oasis-appid` 填成了 `oasis-platform` 的值 `web`**，服务端据此查应用配置，直接 `500 app configuration is missing`。正确值是应用 id **`10300`**（响应里 `registry.appId` 会回显，可复核）。该错误当时出现在**两条**路径上（设备注册与额度读取），第一轮只修了前者、漏了后者，导致额度卡片继续报同一个错——**同一常量在多处使用时，修完必须全仓 grep 一遍**。
    - **`SignInByPassword` 的 cookie 里没带匿名 token**，服务端找不到登录会话，一律 `401 token is missing` / `token is illegal`。实测对照：cookie 带 **`access...refresh` 无空格成对形式**→ 200 并返回 token；只带 access 或只带 refresh → 401；两段之间**多一个空格** → `token is malformed: could not base64 decode header`。这三个 401 的措辞各不相同却同因，代码注释已记录完整对照表。

## 0.21.0 - 2026-10-12
- **[Ollama] 修复添加 Key 后「订阅服务」整页空白；补齐线路启停开关；「全不选」与勾选状态实时同步到模型选择器**
  - **问题 1（整页空白）**：`/ollama/api/accounts` 的 `add` 分支独自返回 `{ id }`，其余动作都返回完整 status。客户端把动作回包直接当作渲染状态，`status.models` 为 `undefined` 时渲染期 `TypeError` 把设置页整棵 React 子树打崩。修法：add 与其他动作一样回落到统一的完整 status 应答；客户端渲染路径对残缺 status 一律降级为空区块（`status?.models ?? []`），任何残缺载荷永不再崩页。
  - **问题 2（缺开关）**：总览卡片里 Ollama 是唯一没有启停开关的线路（`canToggle: false` 硬编码）。适配器其实早已读取 `enabled` 旗标，缺的只是接线：新增 `POST /ollama/api/settings { enabled }`（与其余线路同形同义），hub 描述符接上开关，总览聚合回报真实旗标而非恒 `true`。
  - **问题 3（「全不选」弹回全选）**：`enabledModelIds` 的「空数组 = 不过滤」语义使「全不选」写入 `[]` 后被读回成全选，长清单永远无法收窄。改为三态：`null` = 不过滤（全部，含日后新同步的模型）、数组 = 显式选择（`[]` = 全不选）。设置文件写入 `version: 2` 标记；旧文件的空数组只能解释为「未动过的默认」，读回 `null`，存量用户行为不变。手动勾满整张清单时客户端归一化回 `null`，「全部」继续跟随目录而非冻结在凑巧完整的那一刻。
  - **问题 4（取消勾选后选择器仍显示）**：Ollama 是唯一不在设置变更后发 `llm/adapters-updated` 的线路，模型选择器只能等别的线路碰巧发事件才刷新。`/models` 与 `/settings` 的实际写入现在都发该事件，与其余线路逐字对齐。
  - **测试**：路由层 8 例新增（add/delete 应答必须是完整 status、全不选持久化为 `[]`、`null` 恢复不过滤、version-2 前后文件各自读法、开关往返、只读不发事件）；适配器层按三态改写 3 例；客户端层 3 例（残缺动作回包不崩页、全不选后全部不勾且计数 0/2、勾满归一化为 `null`）。反向验证：撤掉客户端加固后「残缺回包」用例以原样 `TypeError: Cannot read properties of undefined (reading 'length')` 失败，恢复后全绿。
  - **验证：`npm run typecheck` 0 错误；全量 `npm test` 215 passed | 1 skipped（216 文件）、3494 passed | 7 skipped | 0 failed。**

## 0.20.0 - 2026-10-12
- **[MiniMax Code] 新增「限额重置卡」：查看可用卡与近 30 天流水，选卡确认后重置套餐限额**
  - **能力来源**：MiniMax 官方桌面端 v3.1.1（2026-10-04）起提供「限额重置」——订阅用户可在用量页查看可用重置卡与近 30 天获得/使用记录，**选择一张卡并确认后**重置对应限额。本插件复刻它，接同一组上游接口。
  - **上游事实（用真实账号实测确证，非推测）**：`GET /backend/account/reset_card/list`（可用卡）、`GET /backend/account/reset_card/flows`（流水）、`POST /backend/account/reset_card/use`（消费）。主机是插件**已在用**的 `api.minimax.cn` / `api.minimaxi.com`（即 `QUOTA_HOST_CANDIDATES`），认证是**现有**的 `Authorization: Bearer`。不需要新主机、不需要签名头、不需要新认证方式。
  - **三处踩过的坑，都写进了实现**：
    - **`flows` 必带 `create_time`**（起始毫秒，取 30 天前），否则上游返回 `2013 invalid params`。这不是可选参数，是硬要求。
    - **消费成功靠原样回传卡上的 `source_type` + `out_biz_no`，绝不自己生成 request id。** 服务端以 `out_biz_no` 去重；自造一个 id 等于递给服务端一个它没记录过的键，第二次点击就会**真的多消费一张卡**——正是本线路契约警告的那种伤害。
    - **`outcome` 必须原样透传，不能塌缩成布尔值。** 六个值里 `REPLAYED` / `LOCK_BUSY` / `RETRYABLE_FAIL` 三个的含义是「可能已消费，请用**同一张卡**确认」，界面必须据此劝用户重试同一张卡而非换卡。官方客户端也是这么处理的。
  - **幂等键不出浏览器**：`POST /reset-cards/use` 只接受 `{ cardId }`。host 侧先读一次面板，从**自己刚读到**的那份数据里查出该卡的 `source_type`/`out_biz_no` 再调上游——浏览器无法指定幂等键，也就无法消费一张它没读过的卡。同源检查照旧。
  - **不确定态不刷新列表**：`LOCK_BUSY` / `RETRYABLE_FAIL` 之后**故意不重读面板、不刷新用量**，否则会把那一行「让用户用同一张卡重试」的提示直接从屏幕上刷掉。已决的四个 outcome 才刷新。
  - **测试**：host 20 例 + 客户端 15 例，全部 mock fetch，**没有任何一次真实 `/use` 调用**。host 侧六组变异（删 `create_time`、自造 request id、不容忍 flows 失败、放行任意 outcome、只试首个主机、路由信任浏览器传来的 `out_biz_no`）各自被对应用例捕获；客户端侧四组变异（改错不确定态文案、删二次确认守卫、按钮不禁用、去掉使用后刷新）同样如期变红，恢复后全绿。
  - **复审时独立重做变异**：只把 `out_biz_no` 换成自造值（一处改动），4 个用例立刻失败——含「重试必须用同一张卡」这条安全关键用例；恢复后 20/20。
  - **验证：`npx tsc -b --force` 0 错误；`npx tsc -p test/tsconfig.json` 0 错误；全量 `npx vitest run` 215 passed | 1 skipped（216 文件）、3483 passed | 7 skipped | 0 failed。**
  - **诚实声明：没有跑过真实消费。** 全部 `/use` 路径都是 mock 验收——真实消费会消耗用户真实的重置卡，本轮刻意不做。`list`/`flows` 的响应形状是用真实账号只读实测过的。
  - **遗留项（既有问题，非本次引入）**：`QUOTA_HOST_CANDIDATES.global` 只有一个候选 `api.minimax.io`，而该主机对国区凭据返回 401。国际区账号的可用主机仍未实测——这与本线路既有的配额读取是同一个未解问题。

- **[八条线路] 空闲超时把「没有可展示内容」误判成「连接已死」，长时间思考或上游持续心跳时整轮被判 TIMEOUT**
  - **问题（issue #52）**：流式线路的空闲看门狗只对「解析器 yield 出的 `StreamChunk`」复位。Codex 线路的 `wrapStreamWithWatchdog` 包在 `parseResponsesStream()` 外面，于是两类完全正常的流量会被判成 5 分钟静默：① 上游持续发 `response.in_progress` 这类状态帧——它们走完 mapper 后**不产出任何 chunk**；② reasoning summary 超过 12000 字符展示上限被截断后继续发送摘要——`visibleReasoningDelta()` 返回空文本，且不够 768 字符的 flush 水位。同一条误判存在于其余七条自建流的线路（antigravity / claude / command-code / minimax / glm / kimi / ollama），共八条。
  - **修法：把计时判据从「展示层产出」下沉到「传输层收到数据」。** 共享 seam `wrapStreamWithWatchdog` 新增可选第二参数 `StreamActivity`（`pulse()`），内部接 `@deepseek-ai/dsh-timeout` 的 `idleWatchdog.pulse()`——它只在 `next()` 挂起期间重新计时，正是「读操作在等、字节在到」这个场景。因为 TypeScript 里参数更少的函数可以赋值给参数更多的签名，历史单参调用点继续编译通过，七条线路因此各自独立接线、互不阻塞。每条线路在**两处**上报：`reader.read()` 返回非空字节时一次，每个完整 SSE 帧一次。第二处刻意放在 `data:` 过滤**之前**，所以 `: ping` / `: keep-alive` 这类纯注释心跳（Codex 解析器原本在 `data === ''` 处整个丢掉）同样算活动。**摘要上限与展示缓冲逐字未动**：截断只影响展示，不再影响活动判定，也没有生成任何假的界面文字。
  - **Codex 线路另加可配置超时**：插件 Config 新增 `codexStreamIdleTimeoutMs`，默认仍是 300000，`min(1)` 且上限 `MAX_TIMER_DELAY_MS`——**0 不是关闭开关**，这条线是截止时间不是功能开关。该常量与 `pulse()` 在 `@deepseek-ai/dsh-timeout` 里自 0.1.2-alpha.5 起就存在（已核对该 tag 的源码），所以没有新增跨代兼容 seam。
  - **测试**：新增 5 个文件、7 条线路各一例，全部不 mock `idle-watchdog`（要观察的正是它本身不肯触发）。每条线路的用例都是同一个实验：假响应体连续发送纯注释心跳帧、撑过数倍于空闲窗口的时间且**期间不产生任何可展示 chunk**，最后正常收尾——修复后必须正常完成，修复前必然 `stream idle timeout`。另各配一条反向用例：真正一个字节都不发时仍然抛 `TIMEOUT`，证明反向用例不是空转。摘要截断那一条显式断言 block-end 的 reasoning 仍含 `Reasoning summary truncated` 且长度 < 12100，排除「靠去掉上限过关」这条路。
  - **变异验证（复审时独立重做）**：只把共享 seam 里 `pulse` 的实现置空（一处改动，不动任何线路），7 条线路的 12 条用例**全部**以真实 TIMEOUT 失败，反向静默用例仍通过；恢复后全绿。子代理另各自做过一次「注释掉本线路 `activity?.pulse()`」的变异，结论一致。
  - **验证：`npx tsc -b --force` 0 错误；`npx tsc -p test/tsconfig.json` 0 错误；全量 `npx vitest run` 213 passed | 1 skipped（214 文件）、3448 passed | 7 skipped | 0 failed。** 本轮未复现历史记录里的 Windows host 端口保留类失败。
  - **诚实声明：本轮全部为 mock SSE 验收，没有真实 ChatGPT 订阅账号参与。** 心跳形态只实测了 SSE 注释帧；「合法但被 mapper 丢弃的 `data:` 状态帧」由代码路径推断同样会 pulse（pulse 挂在每一帧上），但未单独构造该形态实测。issue 里并列出现的 `NGHTTP2_INTERNAL_ERROR` 属于 HTTP/2 传输层异常，本报告不声称本次改动能解决它。


## 0.19.1 - 2026-10-11
- **[GLM（ZCode 账号）] 账号管理一行的三个按钮排不下，第三个被挤到下一行**
  - **问题**：「账号管理（已登录 N 个账号）」与右侧按钮区共用一行（`.dsha-grouphead` 是 `justify-content:space-between`），而按钮容器带 `flex-wrap:wrap`。标题占掉宽度后，三个按钮（添加国区账号 / 添加国际区账号 / 导入本机 ZCode 登录态）里第三个必然折行。Claude 也只有两个按钮，所以这条线路是**唯一**有三个的，问题也只在它身上显形。
  - **修法：按「同类操作聚在一起」重排，而不是去调共享样式。** 两个「添加账号」留在标题行，第三个下移到下面的「登录授权」区。理由是它本来就是**另一条登录路径**——浏览器授权与读本机已有登录态是同一件事的两种做法，放在同一个区才读得出「怎么登录」；位置取状态提示之后、手工粘贴之前，既不打断「流程状态 → 结果」的阅读顺序，又与同为免浏览器路径的手工粘贴相邻。导入结果的提示一并跟着移，否则用户点了按钮却在远处看到结果。
  - **一处必要的连带改动**：登录区原先整块包在 `login !== null` 的判断里。按钮移进来后会跟着这个判断一起消失——host 一次流程状态都不报时，用户就再也点不到「导入本机 ZCode 登录态」。因此把判断收窄到只包住状态块，标题、导入按钮、导入结果、手工粘贴四样常驻。真实 host 永远会报 `login`（`routes.ts` 的 `loginStatusOf(null)` 返回 `idle`，且每次 `/status` 都带上它），所以**线上画面不变**，这个改动只是堵掉「入口会消失」这个洞。
  - **测试**：改写原先断言「三个按钮都在标题行」的那条用例——它验的正是被推翻的布局。新护栏断言标题行**恰好两个**按钮，且导入按钮落在登录区内。护栏做过变异验证：把第三个按钮塞回标题行，该用例立刻失败。另新增一条断言导入结果与按钮同区、可当场关闭。
  - **验证：`npm run typecheck` 0 错误；全量 `npm test` 208 passed | 1 skipped（209 文件）、3430 passed | 7 skipped | 0 failed。**

## 0.19.0 - 2026-10-11
- **[GLM（ZCode 账号）] 新增第九条 Provider 线路：用 ZCode 账号 OAuth 登录 GLM Coding Plan，国区与国际区两套部署各自独立**
  - **问题：GLM Coding Plan 此前只能以「粘贴 API Key」的形态接入，而公开的 OpenAI 兼容面根本不生效套餐额度。** 官方文档的 Common mistakes 段写明走通用面 `/api/paas/v4` 会变成按量计费——用户明明买了订阅，却在一条声称提供 GLM 的线路上看着余额被扣。要拿到真正吃套餐额度的端点，必须先有 Coding Plan Key，而 Key 又只能由 ZCode **账号**授权换出来。
  - **修法：新增 `glm-coding-plan` Provider，把「账号授权」接到 DSH 上。** 浏览器里由用户用自己的 ZCode 账号完成授权，插件只做两件事：按 ZCode 自己的 CLI OAuth 控制面开一次流（`POST https://zcode.z.ai/api/v1/oauth/cli/init`），再按上游给的节奏轮询（`GET .../oauth/cli/poll/{flow_id}`），两个请求共用同一个本地 `randomBytes(32)` 生成的 Bearer pollToken——它只是把一次开流与它的轮询绑在一起，**不是登录凭据**、不落盘。拿到 OAuth access_token 之后跑兑换链，换出 `{apiKeyId}.{secretKey}` 形式的 Coding Plan Key，最后只打**套餐专用**端点。凭据落盘前先用配额接口验一次活：账号没有套餐就在**登录阶段**报错，而不是等到某次对话里以一个莫名其妙的 429 暴露出来。**本线路不做 API Key 粘贴**——账号授权产出的就是同一种凭据，下游完全共用。
  - **两区不是同一个部署，连鉴权形状都不一样，这是实现里唯一容易写错的地方。** 国区：业务面 `https://bigmodel.cn`、模型面 `https://open.bigmodel.cn`，并且**跳过 `/api/auth/z/login`**——直接拿 OAuth access_token 当**裸 `Authorization`**（不加 `Bearer`）打 `/api/biz/*`。国际区：业务面与模型面同为 `https://api.z.ai`，先 `POST /api/auth/z/login` 换业务 JWT，之后 `/api/biz/*` 带 `Bearer <业务 JWT>`。推论是**业务 JWT 的自动重取（提前 120 秒 + 0~60 秒抖动防尖峰）只服务国际区**，国区连这一层都没有。同一个号池可以同时持有两区账号且互不串用。本仓库历史里那句「国区没有浏览器登录」是错的，本线路删除了它——国区**有**浏览器登录，只是入口是 `bigmodel.cn/login?appId=zcode`、参数名与国际区不同。
  - **落地方式：复活历史 `zhipu` 线路的骨架，但只取 hunk，没有整条 cherry-pick。** `7e40fce` 提供了 23 文件 / +6284 行的完整骨架（adapter / client / mapper / model-catalog / routes / token-store / account-pool / contracts + 卡片 + 测试），省掉约六千行重写。但那套代码随后被 `7eb3ee2`「Revert GLM」整个撤掉、`fb07c2e` 又用 Claude 订阅线路顶替了它的位置，所以今天的 master 上既没有那个目录，也没有它依赖的 `ZhipuSection`。`9ad8a53`（12 文件 / +1599 行）里的 `oauth.ts` 是一份**自包含**的 716 行实现，值得按 hunk 取；但它同批次的 `routes.ts` / `contracts.ts` / `types.ts` / `index.ts` / `ZhipuSection.tsx` / `locales.ts` / `styles.ts` / `test/zhipu-ui.test.tsx` **全部假定骨架仍在原处**——旧目录名 `zhipu`、旧契约形状、旧的文件级样式约定，以及旧注册点的代码上下文。整条 cherry-pick 会把已退役的装配方式一并复活，并直接覆盖 `src/index.ts` 这个八条线路共用的热点文件。**结论：自包含的实现按 hunk 取，依赖旧树形状的一律按今天的架构重写**（这也是新线路改名 `glm-coding-plan`、目录落到 `src/host/glm-coding-plan/` 的原因）。
  - **三处历史事实被官方 `zcode-builtin.json`（revision 31）纠正，纠正前的值都属于「看起来合理、但会算错账」。**
    - **输出上限**：此前是「历史转录的 docs.z.ai 通用参数表 131072」与「未验证的兜底 32768」。现按官方规则逐模型取值——GLM-5.3 家族与 GLM-5.2 是 **128000**、GLM-5-Turbo 是 **64000**，而 128000 正是**官方客户端自己在 Coding Plan 面上发的那个数**。两个来源不一致时按本仓库「取小值」的规则取 128000：高报会被网关拒（1214），低报只是提前压缩一段对话。GLM-5-Turbo 与 GLM-5.3 同代却差一倍，本身就是「输出上限不得按家族名推」的一条硬证据。
    - **`supportsImages` 全部为 `true`**：官方基础 `modelRules` 对 GLM-5.3 / GLM-5.2 / GLM-5-Turbo 写的都是 false，是两条 `modelMatch: ".*"` 的**站点规则**把本线路这两个 Coding Plan 基址（`api.z.ai/api/anthropic` 与 `open.bigmodel.cn/api/anthropic`）的 `supportsImage` 打开成 true。因此这条能力读作「**经本线路这两个端点时**收不收图」，而不是「模型本身多模态」——照抄基础规则会让四个模型全部退化成纯文本。
    - **套餐归属此前写反了**：曾断言「`GLM-5.2` / `GLM-5-Turbo` 是 Start Plan 独有，Coding Plan 请求它们会拿到 1311」。官方规则集里四个 `account:*-coding-plan` provider 启用的是**同样四个** id，而 `account:*-start-plan` 缺的才是 **`GLM-5.3`**。写反的代价是把两个确实在套餐里的模型判成未订阅，用户连试都不能试。留着这份对照是为了让复审记住一条结论：**套餐归属是账号的属性，不是模型的属性**——同一个 id 在不同 provider 规则下启用的集合是不同的，而「从模型 id 反推账号套餐」这条路是走不通的。
  - **两个协议面必须共用同一张错误判读表，第一版并没有，于是 `NO_PERMISSION` 被判成了鉴权失败。** Anthropic 面（`mapper-anthropic.ts` 的 `classifyGlmUpstreamError`）先查正文里的业务码，只在没有业务码时让状态行兜底；OpenAI 面（`mapper-openai.ts` 的 `classifyGlmOpenAiFailure`）最初**先看状态行**，而 `NO_PERMISSION`(1220) 的文档状态**就是 403**。后果不是分类难看，而是**行为错了**：号池的鉴权出口用的就是 `AUTH`，于是这个账号被送去重新登录，而重新登录根本解决不了「套餐没开这个 API」——用户看到的是「明明套餐在，却一直要重新登录」，且每次重登都必然再失败一次。现在两面按同一条规则走：**业务码说了算，状态行只在业务码不认识时兜底**（非鉴权业务码集合由冻结的错误码表直接推导，不另抄一份）。
  - **裸 429 的兜底也必须两面一致，而且默认方向不能是「重试」。** 冻结的错误码表里 429 共七条，只有两条可重试（1302 频率限制、1305 瞬时过载），其余五条全是额度类（1113 无余额 / 1308 具名窗口用尽 / 1309 套餐失效 / 1310 周月额度用尽 / 1311 模型不在套餐）。所以正文没给业务码的裸 429 **判不可重试**；`Retry-After` 仍然读取并下发（界面上「N 秒后再试」比「未知错误」有用得多），但它不改变判定。赌它是限流然后进入自动退避重试，赌错的后果是在一个已经用尽的窗口上反复失败、还多烧一次额度。号池侧的冷却另走一条：判据是**状态码 429** 而不是错误码，否则「窗口已用尽」永远走不到冷却那一步，而那恰恰是最需要冷却的场景。
  - **测试**：本线路 11 个测试文件共 **413 例**——契约 49 / OAuth 63 / Anthropic 映射 50 / OpenAI 映射 53 / adopt 41 / client（目录与配额）47 / UI 34 / adapter 21 / 签名 21 / 路由 30 / 浏览器注入口 4。另有回归：`test/client-style-ownership.test.ts` 那份手工维护的 `SHEETS` 列表补上本线路的样式表——该表的用途逐字写着「本插件注入的每一张 sheet 都带归属标记」，而这张表由 `src/client/index.tsx` 无条件安装，漏掉它就等于不再覆盖那张表；测试不依赖真实凭据或网络。
  - **验证：`npm run typecheck` 0 错误；全量 `npm test` 208 passed | 1 skipped（209 文件）、3428 passed | 7 skipped | 0 failed。**
  - **诚实声明：本线路没有实机账号，全部为 mock 验收。** 开发与验收环境不具备真实的 ZCode 账号，因此**没有任何一条上游行为经过 live 验证**。仍未验证的项已在 README「已知限制」里逐条写明：① 上游**没有 refresh_token 交换接口**，`access_token` 过期只能重新登录（业务 JWT 可自动重取，且只服务国际区）；② 客户端签名层（Client Signing V4）**默认关闭**——唯一有实测记录的 A/B 对照显示带签名与不带签名的响应完全一致（都是 429/1113），但「服务端会因缺签名而拒绝」这件事**从未被观察到**，所以这是「默认关」而不是「已验证不需要签名」；③ **国区兑换链未验证**（证据是三个社区实现的逆向实现，等级 B，三者都以国际区为主），国区配额该打 `bigmodel.cn` 还是官方文档里那句「亦可用 `open.bigmodel.cn`」同样没有实测；④ `poll_interval_sec` 的实际下发值、桌面回调中转里的握手标识是否轮换、周度 / 月度窗口长度（按词义取 7 天 / 30 天）。为此兑换链的每一个端点都做了 `DSH_GLM_*` 环境变量覆盖——上游一次变更让整条链失效时，回滚是改一个环境变量，而不是发一个版本。
  - **登录成功后卡片仍说「尚未开始登录」，而且「取消登录」出现在没有流程的时候——两处都不是显示瑕疵，是状态机在谎报。**
    - **终态被清空**：`GET /login/status` 原先在流程不再 pending 时执行 `latestLogin = null`，于是「登录成功」这个事实在**下一次读**就被丢掉，卡片拿到 `idle`，用户刚完成授权却看到「尚未开始登录」。`POST /login/manual`（手工粘贴）同样在成功后立刻清掉，现象一模一样。现在终态**保留到下一次开流或用户取消**——不给 TTL、也不做「读到一次就清」：卡片在流程结束前后会读好几次（2 秒一次的 `/login/status` 与它带出来的 `/status` 交错完成），「读一次」实际是「谁先到谁拿走」，必然漏；而 TTL 只是把同一个竞态换成另一个竞态。用用户动作当生命周期边界，没有时钟、没有后台任务，也不破坏「只有这一条 GET 推进状态机」的既有约定（新增断言：终态之后再读不会再打上游）。顺带修了同一条路由的应答形状——`/login/manual` 原先回的是登录**流程**状态，而路由表与客户端都按整份 `GlmStatusDto` 用，模型区与账号区会随即空掉。
    - **取消按钮的位置与可见性**：「取消登录」原先被放在「手工粘贴授权码」那一行里，和「提交授权码」并排。它撤销的是**这一次浏览器授权流程**，属于流程控制，放在粘贴行里既位置错、也让人以为它只影响粘贴。现在移入登录流程区，且**只在 pending 时渲染**——没有进行中的流程时根本没有可取消的东西。
    - **手工粘贴在登录完成后仍占大块版面**：它必须保留（浏览器回调被拦时这是唯一出路，这条理由成立），但改成**折叠**而不是条件渲染：pending / error 自动展开（这两个阶段它真的能生效），idle / complete 自动收起，用户随时可点开。条件渲染在 idle 时连入口都没有，而折叠保留了「一次点击就能拿到」这个出路。
    - **「尚无配额数据」是一条真 bug，不在拉取环节**：自动拉取本来就有（无快照时 `GET /status` 会 await 一次）。问题是 `quotaError` 在状态装配处被**写死成 `null`**，而配额读取的失败是以返回值呈现、不抛异常的，于是那句面向用户的原因被整个丢掉，用户分不清「上游还没给这把 Key 开配额」「这把 Key 读不了配额（免费额度账号恰恰如此）」和「根本没试过」。现在两类失败都如实下发。
  - **「没有 Coding Plan 就不能登录」是错的，会把新用户挡在门外。**
    - 原实现把「验活探不到付费套餐」当作**硬拒**。但官方文档逐字写明：新用户连接 BigModel 账号后**自动获得体验套餐**，首次使用起 5 天内每天 800 万 token；闲时任务则是订阅用户在算力富余时段**免费完成、不消耗套餐额度**。也就是说**「没有付费套餐」不等于「没有额度」**，而硬拒挡掉的恰恰是最需要免费额度的新用户。
    - 现在把「验活失败」拆成**两个业务码族**：`BAD_CREDENTIAL_REASONS`（1000/1001/1003，鉴权族）仍然失败——Key 是坏的；套餐族（1113/1220/1309/1310/1311）**放行**并标为免费体验额度；两者都判不出来时落在 `unknown`，**同样放行**。理由是代价不对称：额度耗尽时上游会回 429，那是**可恢复**的；误拒一个有效账号**不可恢复**——用户再也登不进这条线路，且无从自查。卡片如实显示当前是付费套餐还是免费体验额度，**不把免费额度伪装成付费套餐**。
    - 代价必须写明：上游若对无套餐账号也回裸 401/403 而不给业务码，那么「凭据无效」与「没有付费套餐」在响应层面**不可区分**，此时 `unknown` 放行意味着**无效凭据可能进池**，其表现是请求期 401 而非登录期报错。这一层没有实机样本，属未验证。
  - **测试会真的弹出系统浏览器，而且生产路径会开两个授权页——后者是仓库里早就修过的毛病又犯了一次。**
    - **测试泄漏**：`routes.ts` 调 `beginWebLogin` 时**根本没有 `openBrowser` 透传口**，于是缺省走平台实现 `spawn('cmd'|'open'|'xdg-open')`，跑测试时真的拉起浏览器。修法是先给装配层加一栏纯增量的可选项作为注入口，再在测试装配里统一注入空函数（一次盖住全部 12 处用例），并加 `vi.mock('node:child_process')` 的护栏断言 `spawn` 调用数为 0。护栏**先写后修**，所以泄漏是被真实复现过的（`expected [ 'cmd' ] to deeply equal []`），另有一条正向对照用例证明这条护栏不是空断言。
    - **生产双开**：卡片自己会 `window.open` 授权页，而 host 侧又会 `spawn` 一次，于是**每次登录弹出两个一模一样的页面**。这正是 `test/login-opens-browser-once.test.ts` 当初为 Claude 与 Command Code 修掉的同一个问题，GLM 又犯了一次。现在照兄弟线路的形状改成「**host 恒定不开、卡片开**」，注入口降级为可选覆盖，并把 GLM 纳入那条既有护栏。
    - **顺带收口两处同款隐患**（纯增量、生产行为零变化）：`kimi-code` 的 `/login` 分支同样没有透传 `openBrowser`，形状与 GLM 缺陷完全一样；`antigravity` 的 `loginAndSave` 则是**硬编码**开浏览器，连注入口都没有。两处都补上了注入口，并用**反向对照**测试钉住「不注入时照样 spawn」，证明生产行为未变。
  - **本轮明确不做**：全仓级 `test/setup` 兜底（对三个浏览器命令做「记而不执行 + 断言 0 次」）——它会打死三处**刻意**断言 spawn 被调用过的正向对照用例，需要先设计逃生口；且它一次影响全部 209 个测试文件，评估结论已记录，留待单独决定。
  - **本轮明确不做**：Agent 行为层映射（ZCode 的 `/mode plan|build|edit|yolo|guarded`、工具契约、`~/.zcode/AGENTS.md` 生态复用）——本轮只做线路层；也不改动 command-code 里已有的 GLM 模型行（那是它们各自上游的模型，与本线路无关），不绕过套餐限制，也不把公开 API 能力自动等同于订阅网关能力。

## 0.18.0 - 2026-10-11

- **[MiniMax Code] 额度耗尽后不换号，而且把「限流」判成了「欠费」**
  - **这条线路是唯一一条有号池却完全没有号池行为的线路。** 全包共 6 条线路（codex / claude / kimi-code / command-code / ollama / antigravity）都在非 2xx 的 429 上 `markCooldown` 并 `hasAnotherAvailableAccount(tried) → continue`；MiniMax 的 `src/host/minimax-code/` 全目录**零次** `markCooldown` 调用，`getEffectiveCredential(undefined, …)` 的 `excludeIds` 恒为空。于是某一个账号的 Token Plan 跑光之后，**后面每一个请求都继续由它来服务**——号池选它、被拒、再选它，没有任何一处在学习「它已经被拒过」。
  - **结果是用户看不到换号，只看到额度耗尽。** 冷却机制本身是好的（`isEligible` 是纯时间比较，到期自动恢复），问题只在于从不写入。
  - **识别层把普通限流判成了终局欠费。** 旧表里 `/exceeded/i` / `/quota/i` / `/balance/i` 是**裸词**，于是 `{"errorCode":1002,"errorReason":"rate_limit_exceeded"}` 这种最标准的限流信封被判成 `PROVIDER_ERROR` / `retryable:false` ——**本该由 DSH 有界退避重试的请求直接硬失败**。现在收紧为短语并补上本服务实际使用的中文措辞（余额/额度/配额 不足|耗尽|用尽、请充值、欠费、超出额度），且刻意**不**收录裸的「限制」「上限」，因为「请求超过频率限制」是标准限流句，必须继续保持可重试。
  - **`summarizeFailureBody` 不认 `base_resp.status_msg`。** 那正是本线路在配额、Files API、签到三处都在解析的信封，用户此前会被展示一整个原始 JSON，而它唯一的内容就是那句话。
  - **现在与兄弟线路同形**：新增 `accountScoped` 分类字段（沿用 kimi-code 的字段名与语义），429 冷却后在同一轮内换号重试；轮换循环按轮重建凭据、超大媒体上传与请求体，因此重放出来的请求绝不会指向另一个账号上传的文件 id（`uploadOversizedMedia` 把 access token 与 account key 一起交给 Files API，这是本线路独有的真实耦合）。
  - **403 形态的额度耗尽一并处理，且不与凭据类 403 混淆。** 判别顺序是「先跑额度表、再落到凭据分支」，并且**状态码是外层条件**——任何 401 无论 body 写什么都进不了冷却分支，否则一个坏 token 会把整个号池走一遍。凭据提示语改为按**分类**挂载，额度耗尽的 403 不会再顺带甩一句 `sha256:…` 去怪那枚刚续期过的 token。
  - **额度型 403 不再白花一次强制续期。** 这是上一版行为里最贵的一处：`renewCredential` 对「窗口已耗尽」毫无帮助，而对原生账号（凭据就是桌面端自己的 `auth.json`，池内 adopted never destroyed）那次续期会**把一对新令牌写回用户的桌面端文件**。现在有号池且 body 命中额度表时直接交给号池分支。**无号池路径刻意不跳过**：那里续期推进的是插件自己的凭据文件，且最终抛出的 detail 来自重放后的响应，跳过会改掉用户看到的文案。
  - **401/403 不写 `markAuthFailed`，而且这是有证据的结论。** 适配器永远不会分类一个没先续期过的 401/403；能走到号池分支的必然是刚轮换出来的新令牌仍被拒。而「凭据不可用」早有两条更可靠的写入路径（`refreshFailureStatus` 在令牌端点最终拒绝时写 `authStatus`，`authRejectedReason` 另有免写入的排除）。在请求阶段补写反而制造**不可自愈的假阳性**：续期成功时新令牌对已经写进桌面端 `auth.json`，于是 `healStaleAuthFailures` 的四个条件一个都不满足——一次瞬时 403 会把正在使用的桌面账号**永久**标成「需要重新登录」，理由还是错的。现状已用测试钉住。
  - 测试：新增 `test/minimax-code-429-cooldown.test.ts`（28 例），核心断言是「**一次** `adapter.stream()` 调用内，第一个账号 429 额度耗尽 → 第二个账号给出答案」，即 `['Bearer at-1', 'Bearer at-2']` 的鉴权顺序 + 调用方拿到 `text-delta` 而非异常。另覆盖：额度型 403 换号且 `tokenCalls === 0`、凭据型 401/403 **不冷却不轮换**（含单账号池与双账号池）、400/5xx 不轮换、原生桌面账号不被标记也不被冷却、in-band 429 只冷却、无号池路径逐字不变、以及「额度判决不会因为 body 被读两次而退化成凭据判决」。承重已用变异测试验证（禁用新门 → 2 红；去掉 body 复用 → 4 红，报错正是 `expected 'INVALID_CREDENTIAL' to be 'PROVIDER_ERROR'`）。
  - 验证：`npm run typecheck` 0 错误；全量 `npm test` **3013 passed / 7 skipped, 0 failed**（较 0.17.1 的 2985 增 28 例，基线 2994 增 19 例）。未改共享内核、UI、DTO、路由。
  - **未一并处理的**：① 无号池的额度型 403 仍会多花一次续期（上一段说明的取舍）；② in-band（流式事件）的账号级 429 只能冷却、不能换号——响应体已经开着读了一半，结构上换不了，这是 6 条线路的共同限制，不是本线路独有。
## 0.17.1 - 2026-10-10

- **[Kimi Code] 请求体超限时，「还有图可丢吗」的判定与计量脱节，兜底一次都没跑（[#51](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/51)）**
  - **`requestHasSendableImage()` 只扫消息顶层，不递归 `tool-result`。** 同文件的另外三个兄弟函数全部递归——`collectImageRefs`、`collectRequestImagePayloads`（其注释明写 *RECURSION IS NOT OPTIONAL*）、`replaceOldestRequestImages`。于是对「图片全部来自工具结果」的请求，计量数得出 N 张图，判定恒返回 `false`。
  - **后果不是「丢错图」，而是「一张都没丢」。** `kimi-code/adapter.ts` 的 body-fit 循环从 `attempt = 0` 起算，第一轮就短路，直接 `assertRequestBodyFits` 抛 `PROVIDER_ERROR`，唯一的丢图入口从未执行；`MAX_BODY_FIT_ATTEMPTS = 64` 形同虚设。报告方的现场只超限 **1494 字节**，丢一张约 150 KB 的图即可解决。混合会话同样中招：顶层图被丢光后，tool-result 里剩下的图一张不动，然后报错说「会先丢最旧的图」。
  - **报错文案同时说了反话。** `oversizedBodyMessage` 的 remedy 按字节构成判定（`imageBytes >= otherBytes`），于是文案写着 “Older images are omitted first”，而实际一张都没丢。讽刺的是同文件的 `requestBodyBreakdown` 走的是全递归的 `walkJson`——**报错里的图片字节数看得见那些图，决定要不要继续丢图的门禁看不见。**
  - **修复：把判定改成计量的定义式复用。** `requestHasSendableImage(options, images)` 现在就是 `requestImagePayloadLengths(options, images).length > 0`。手写第五遍递归也能修好这一例，但那条路保留了「同一条递归规则被抄多遍、下次再漏一遍」的结构性风险；复用定义让两者**按构造**不可能再分叉。
  - **顺带统一了同一路径上的第二处口径错配（独立缺陷）。** `dropOldestImagesUntilFits` 里 `requestImagePayloadLengths(baseline, resolved)` 带 images 映射，`countOmitted` 里两次调用**不带**，`replaceOldestRequestImages` 的跳过判断也**不带**。三处只在 `unavailable`（读不出来的图）上分叉：不带映射时它回落 `base64Length(attachment.bytes)` 被当作「有载荷」，于是 `alreadyDropped` 虚高、`slice` 提前掏空、`additional` 算成 0，循环空转到 64 轮才抛错。现在三处统一传入同一个 `images`，`replaceOldestRequestImages` 新增可选形参。**只改计数端是不够的**：替换端若不同步改，`lengths[N]` 与「第 N 个可替换块」仍然错位。
  - **附带效果**：`unavailable` 图现在会被判定为「不是可发送的图」，这类请求因此**立即 fail fast**，而不是白白重建 65 次几 MB 的请求体。
  - 测试：`test/kimi-code-body-fit.test.ts` 新增 5 例——不变量（嵌套图、**丢图之前**判定必须与计量一致）、超限请求丢一张即可恢复、顶层图仍被看见（防修复被推到反方向）、`unavailable` 图不算作可丢（防过度递归）、替换名额必须花在真正带字节的图上。**承重已验证**：`git stash push -- src/host/common/request-images.ts src/host/kimi-code/adapter.ts` 后实测 **2 failed**（`expected false to be true`、``expected ['shot'] to deeply equal ['broken']``），还原后全过。
  - 既有两条断言（`:143` 顶层图 `true`、`:153` 丢图后 `false`）**逐字未改仍然成立**——它们此前就与修复后的实现同值，只是从未覆盖真正出问题的那个状态。
  - 验证：`tsc -b --pretty false` 与 `tsc -p test/tsconfig.json` 均 0 错误；全量 `npm test` **2961 passed / 7 skipped, 0 failed**（较基线增 5 例）。
  - **未一并处理的**（与 0.13.2 记下的同一批）：claude / command-code / antigravity 三条线路的计量与替换仍只扫顶层，工具结果里的图对它们的图片预算系统性失明；它们没有布尔门，不会本地抛错，表现为静默超预算后被上游 413/400 拒绝。codex 干净（在构造后的 input 上测量），minimax-code 干净（复用共享递归实现）。

- **[Kimi Code] 四条线路的图片预算让工具结果里的图「隐形」，以及字节上限缺出口 —— 补完 [#51](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/51) 的遗留项**
  - **状态 A 换了一条路存活。** 310590b 关掉的是「`tool-result` 里的图对门禁不可见」那一个实例；但 `dropOldestImagesUntilFits` 在「剩余图片总字节 < 超限缺口」时算出 `additional = 0` 并**原样返回**，调用方无法区分「成功了」与「没进展」，于是下一轮重建出**完全相同**的 body，空转到 `attempt > 64` 才抛出——期间连续构建 65 次几 MB 的请求体。实测可达：图片 1.6 MB + 文本 1.5 MB + schema 0.7 MB = 3.8 MB，缺口 1.7 MB > 图片 1.6 MB。
  - **无进展检测。** 该函数改为返回 `{ options, dropped }`，`dropped === 0` 时立即停止并带着上下文抛错，不再消耗 attempt 预算重建一个不可能改变的请求。
  - **报错文案从两态改为三态。** 判据从「字节构成猜测」换成「循环实际做了什么」：①**有图可丢但丢了也补不上缺口** → 明确说明剩下的图比缺口小，省略全部也装不下（不再声称「Older images are omitted first」）；②**图已全部省略仍超限** → 报出已省略的张数；③**本来就没有图** → 直接排除删图这个无效动作。`BodyFitContext` 是可选第三参，**不传时逐字沿用原文案**，现有 14 条断言一条未改仍通过。
  - **kimi-code 的字节上限补上环境变量出口**，`DSH_KIMI_CODE_MAX_BODY_BYTES` / `DSH_KIMI_CODE_MAX_IMAGE_BYTES`，与 MiniMax / Codex 两条线对齐（resolver 逐字同构：trim → 空串回落 → 非正有限数回落 → floor）。**视频上限不加出口**：三条线对称（minimax 同样是裸常量、codex 无视频），且一个变量管两档会让按 2 MB 场景设的值顺手压垮 64 MiB 视频档。共享常量 `common/request-images.ts` 的值与默认参数**未动**——那 8 处无参调用仍依赖它。
  - **claude / command-code / antigravity 三条线路的工具结果图片重新进入预算。** 三条各自持有私有副本（预算数字不同、缩放策略不同、attachment seam 不同），实测**不能**合并到共享实现：合并会同时替换三条线路的度量口径、缩放策略与取消语义，且有两处行为变化**不会让任何现有用例变红**（用例都不传 images 映射，走 `images === undefined` 分支）——那是最危险的一类。因此逐条把度量和替换改为递归，**零测试期望值变化**。
  - 顺带记录一处**刻意保留**的不一致：claude 的 `countRequestImages`（claude/mapper.ts:885-894）早已递归，而同文件的 `collectRequestImageBytes` 此前不递归——这正是本 bug 的**第五次**复制。统一它会让 `requestImageEdgeLimit` 不再把 `unavailable` 的图计入，而现有测试钉住了「刻意过度计数」的语义（低上限永远不会导致拒绝），故不动。
  - 测试：新增 `test/tool-result-image-budget.test.ts`（13 例，`describe.each` 覆盖三条线路的「计量」「替换名额顺序」「装得下时不动」）、`test/kimi-code-body-limits.test.ts`（6 例，出口生效 / 非法值回落矩阵 / 默认值即 2,097,152 与 1,500,000）、`test/kimi-code-body-fit.test.ts` +4 例（三态文案各一条 + 不传参数时逐字不变）；`test/kimi-code-adapter.test.ts` +1 例（适配器级「无进展即停止」，此前 `KimiCodeAdapter` 的 `options.attachments` 在测试中**从未被注入过**，那段 body-fit 循环零端到端覆盖）。`buildAdapter` 因此新增 `fetchFn` / `attachments` 两个可选参数。
  - **承重已验证**：`git stash push -- ` 七个源文件后实测 **18 failed**（三态文案 3、无进展 1、三线路递归 9、环境出口 5），还原后全过。
  - 验证：`npm run typecheck` 0 错误；全量 `npm test` **2985 passed / 7 skipped, 0 failed**（较 310590b 的 2961 增 24 例）；`npm run build` 干净。
  - **未一并处理的**：`/compact` 的 “could not produce a useful summary” 与真实原因不符。已复核——真实原因**已经落盘**在 `compaction/end.error`，宿主 `ManualCompactionError` 自己也带着 `message` 与 `cause`，是 `command-compact` **既不读 session 也不渲染自己的 error.message**。本插件的 `inject` 里没有 `commands` / `compaction` / `sessions`，也无法重名注册 `compact`（宿主 registry 硬拒）。这是 deepseek-harness 的修复点，不在本仓库能力范围内。

## 0.17.0 - 2026-10-09

- **[Antigravity] 缓存卡片改为只报「整段未命中」并给出它之前的空闲时长**
  - **原来的口径把最有用的信息盖掉了。** 卡片报的是「相比上一次请求，三段前缀里哪一段变了」，而每次发新消息都必然改变 `contents`，于是它**每一次都显示「对话内容变化」**——既报了唯一注定要变的那一项，又把真正花钱的那件事藏了起来。这个口径是我上一版写的，属于设计失误。
  - **现在只在整段未命中时发布归因**（`cachedContentTokenCount === 0`，即整个前缀被重算）。部分命中是对话增长的正常状态，每次新回合都必然带入服务端没见过的 token，`freshTokens > 0` 本身不代表任何东西，因此不再上报。
  - **归因改为「先暂存、后发布」**：请求发出前算出的变化只暂存（`pendingBySession`），等响应报回用量后才决定要不要发布。改动的代价是否为零，只有响应的用量能回答。
  - **新增空闲时长**：记录每个会话上一次**发出请求**的时刻，未命中时一并报出间隔。服务端的缓存按空闲时间过期（实测在 76 秒仍命中、183 秒整段失效），而客户端无法读取那个阈值——这是唯一能在本地观测到它的读数。首次请求没有可比较的前值，因此不填该字段（填 0 会被读成「立刻返回」）。
  - **契约与 UI 同步**：`AntigravityCacheStatsDto.lastDriftCause` → `lastMiss: { cause, idleMs?, at }`；卡片显示「最近一次整段未命中」+「未命中前空闲」，时长按 3m 3s / 45s 这样的人类单位渲染；中英文案与段落说明一并重写。
  - 测试：缓存统计 19 → 22 例（新增「命中时不报」「未命中时发布归因」「记录空闲时长」「首次请求不填空闲」），卡片渲染新增 1 例（全部命中时**不出现**任何未命中行，防止退回「每次都有话说」）。既有断言中 3 处依赖旧口径的已按新契约更新。
  - 验证：`npm run typecheck` 0 错误；全量 `npm test` **2956 passed / 7 skipped, 0 failed**（较基线增 4 例）。

- **[Antigravity] 让 Gemini 路线的请求前缀保持逐字节稳定，并给这条线路补上缓存观测**
  - **Antigravity 用的是 Google 服务端隐式缓存，客户端没有任何开关可拨。** 二进制里 `cachedContents` / `ContextCacheConfig` / `ttl` 这些字段确实存在，但都属于它链进来的官方 Go SDK，不是它的调用面：它实际只 POST `/v1internal:streamGenerateContent`，那层消息里不含任何缓存控制字段。所以唯一能提高命中率的手段，就是**不修改**请求前缀——前缀一旦在某个位置被改写，从该位置往后全部失效。
  - **Gemini 路线一直在把每个 SSE text delta 回放成独立 part。** 这条修复此前只做给了 Claude（见 `docs/antigravity-claude-cache-audit.md`：385 个 delta 回放成 385 个 part，命中率因此掉到 68.84%），Gemini 走的是同一份 delta 却漏了。现在抽出纯函数 `mergeAdjacentTextParts`，两条路线各自调用；Claude 专属的 thinking/signature 配对逻辑原地保留，只对 Claude 生效。合并只针对「仅含 `text` 一个键」的相邻 part，带 signature、`thought: true`、`functionCall` 的边界一律不跨越。
  - **图片预算原本按存储字节度量，而缩放发生在预算之后**，导致一组图在缩放有机会生效之前就已经超限、最旧的图照样被替换成占位文本——图片数量仍然变化，前缀照旧被改写，缩放等于没接上。现在 `requestImageBytes` 度量的是**实际要发送的尺寸**（有缩放目标时取 `min(存储字节, 目标上限)`），这是 `host/common/request-images.ts` 已记录过的同一个陷阱。预算仍保持 Antigravity 自己的 12MB，**没有**借用 Kimi 的 1.5MB。
  - **这条线路此前完全不可观测**：`request-diagnostics` 的指纹是进程内临时 HMAC、不落盘，而且只看顶层 `tools/system/messages`，看不到 Antigravity 嵌套的 `request.contents/systemInstruction/tools`。新增的 `cache-stats.ts` 按会话记录命中率，并对三段前缀各取一个稳定指纹，把冷却归因到 `contents` / `systemInstruction` / `tools` / `session-id` / `none`。哈希走键排序后的稳定序列化，否则两个结构相同、键序不同的请求会被报成假漂移。统计纯内存、按 `sessionId + accountId` 分作用域、256 作用域 LRU。
  - **已知局限写进了文件头，而不是留在报告里**：前缀快照按 session 分区、token 总计按 session+account 分区，两者作用域不同，所以**会话中途 429 换号会被报成 `'none'`**——读者不能据此读成「客户端什么都没变」。账号是否真的分区服务端缓存始终是 **INFERRED, not measured**，也正因如此没有把 `account` 提升成漂移原因：在假设未验证前把它写进契约，等于把假设当事实陈述。`'session-id'` 那个枚举同理，文案用「会话标识变化」而不承诺缓存语义。
  - **账号调度缺省改为 sticky**，且只改缺省：`parseAntigravityPoolData` 会把缺失值补成 `'sequential'` 并写回池文件，所以那里的解析器也必须一起改，否则 `routes.ts` 的回退分支是死代码。**已存盘的显式选择继续生效**，不为存量用户做迁移——这条改动的前提（账号=缓存命名空间）尚未验证，不适合在未证实收益的情况下改变既有行为。共享 core `host/common/account-pool.ts` 的策略语义未动，其他线路不受影响。
  - 设置页新增缓存卡片（命中率、累计 cached/fresh、最近一次漂移原因），中英文案齐备；未测得用量时显示为空而不是画一个 0% 的假仪表。
  - 验证：`npm run typecheck` 0 错误；全量 `npm test` **2952 passed / 7 skipped, 0 failed**。新用例在改动前的实现上实测 **12 failed**（用 `git stash` 单独暂存 `mapper.ts` 复现），改后全过。
  - **本次没有证明命中率提升**：Google 的隐式缓存是服务端的，本机无法做 A/B，`readImageRequest` 的真实缩放产物在测试里全是 mock。改动依据是「前缀逐字节稳定」这一机制，与 68.84% 那次的成因同构，但没有可报的线上数字。

## 0.15.0 - 2026-10-09

- **[思维保护] 推理坍缩守卫补上第二条独立信号：改写型死循环**
  - **原守卫对「换个说法反复说同一件事」是瞎的。** 唯一率信号只看得见**逐字**重复；一段把同一结论用不同措辞重述的流实测只有 0.48，而阈值是 0.85，于是一路跑到输出上限也没人拦。这不是理论问题——归档样本 `paraphrased-loop-reasoning.txt` 就是这种形态。
  - **第二条信号量的是「复述」而非「新颖」。** 把窗口切成句子，逐句与至少 `semanticLag` 句之前的内容做 3-gram Jaccard 相似度并取最大值。**枚举式推理也会重复，但它是相邻重复**——每一项借用上一项的句式；复述信号**忽略相邻性**，这正是区分两者的关键，所以健康的枚举流不会被误伤。
  - **两条路径，低门槛那条在每一步都更严。** 高门槛路径（原规则，未改动）要求唯一率 ≥ 0.85 且复述 ≥ 0.35；低门槛路径（新）允许唯一率低到 0.6，代价是复述门槛抬到 0.45、**外加一道高路径不需要的新颖度上限**（不同句比例 ≤ 0.47），且需要更多次确认（5 次 vs 3 次）。**用更弱的证据换更多、更长的确认。**
  - **确认是连续窗口计数，不是单窗口触发。** 两个信号必须在同一窗口同时过线，且连续 `semanticConfirmations` 次才动手；只有一方过线、或只有单个异常窗口，一律**只记日志不动作**。断流后连击归零，下一次尝试不会继承它没挣到的确认数。
  - **近失也留痕。** 单信号命中有专门的 alone 日志（每种每轮只报一次，避免数百行刷屏），连击在够数前断掉也有 cleared 日志——否则两段短连击在日志里与一段长连击长得一模一样，确认数事后无从推理。
  - 测试：守卫测试 **39 → 80 例**（源文件 480 → 948 行），新增归档样本 fixture 与真实的改写型坍缩样本。
  - 验证：全量 `npm test` 2886 passed / 7 skipped；守卫专项 80 例全通过。

## 0.14.0 - 2026-10-08

- **[Claude] 支持 Claude Haiku 5.5（`claude-haiku-5-5`），并把申报的客户端版本抬到 2.1.293**
  - **能力表新增一行**（`src/host/claude/model-catalog.ts`）：官方 2026-10-07 发布，1M 上下文 / 128K 输出 / 支持图片，档位 `low`–`max`。**固定 id，没有日期后缀也没有别名**，所以不像 4.5 那样成对出现。
  - **每个字段来自官方文档，不是从模型名推的**：这一行与邻居在三个字段上直接冲突——`claude-haiku-4-5` 是 `budget`、可关思考、支持 temperature，5.5 三条全反（自适应思考、档位控制深度、拒绝非默认采样参数）。能力表的地基就是「名字不决定任何字段」，照抄邻居就是这条地基要防的那种错。
  - **不能用 `budget`**：官方迁移指南写明手动预算形式 `{type:"enabled",budget_tokens:N}` 在 5.5 上是 400。照抄 4.5 那一行会发出模型直接拒绝的请求。
  - **也不进 `mid-convo` 分支**：官方默认档位是 `medium`，而 `mid-convo` 在调用方未指定档位时会强制 `effort: high`——等于每次请求都替用户多花一档、多付一档的钱。这与 Opus 5.5 是同一个坑、同一份理由，因此 Haiku 5.5 同样靠 `bindsThinkingToPrefix` 拿到 `block_binding`，而**不**接受强制 effort。测试里钉死 mid-convo 白名单的那条断言也没有收录它。
  - **`canDisableThinking: true`——本表第一个为真的本地新增行**：官方明确 `thinking:{type:"disabled"}` 在 `low`/`medium`/`high` 被接受、在 `xhigh`/`max` 是 400。这条不对称能安全记成一个布尔值，靠的是本线路**发这个 form 的时机**：只有调用方明确要求关闭思考时才发，且此时**不申报任何档位**，请求因此跑在官方默认 `medium` 上——落在被接受的一侧；想用 `xhigh`/`max` 的人一定开着思考，走的是 adaptive form。反过来把「xhigh 以上 400」读成「不能关闭」才是错的——那会把低档位本来可用的开关一起拿走。
  - **与号池相关的一条用户可见后果**：官方写明 Haiku 5.5 的思考块只在产出它的账号（或其关联账号）里有效，换账号回放会被**静默丢弃**——请求成功，模型看不到那段推理。多账号轮换因此表现为「同一段对话里答案质量忽高忽低」而**不报错**。这一条记在能力表的行注释与 README 里，因为它是号池的行为，不是模型的性质。
  - **申报版本 2.1.285 → 2.1.293**：Haiku 5.5 首发于 Claude Code 2.1.293，而 `types.ts` 早就写着「默认版本必须 ≥ 首次提供每个模型的那个发行版」。这不是假设：加这一行时 npm 的 `stable` 标签**仍停在 2.1.285**（插件当时申报的值），`latest` 已经是 2.1.293——不抬版本的结果是照常广告一个每次请求都会被 `claude_code_version_too_old` 拒掉的模型，而本地预检看不出来。该行**没有** `minCliVersion`：没见过上游真的拒它，就不臆造门槛数字（Sonnet 5.5 也是这么处理的）。版本锁另加一条断言，把「≥ 2.1.293」写进测试而不只写进注释。
  - **保真锁同步跟着加**：本机参照目录（pi-ai 0.87.1）里没有这个模型，所以它进 `LOCALLY_CURATED_MODEL_IDS`，并在 `test/claude-model-catalog.test.ts` 里逐字段断言官方文档的值；该文件的三处说明文字（「今天两行」「快照之外还差几行」「两行的理由」）一并改成三行，否则文档会比锁先过期。
  - **新装默认勾选里的 Haiku 槽位换成 5.5**：默认列表每族只放一个当前代模型，所以 `claude-haiku-4-5` 被 `claude-haiku-5-5` 顶掉，长度不变。这是安装期的明确决策而不是静默追加：「未编辑过默认列表」按成员比对，老用户存的旧默认仍按原样生效，不会被这次改动悄悄改写。
  - 验证：`npm run typecheck` 0 错误；`test/claude-model-catalog.test.ts` **26 passed / 0 failed**（本机装有参照目录，15 行转录保真断言与「快照之外恰为这两行」都真的跑了，不是 skip）、`test/claude-mapper.test.ts` 91、`test/claude-adapter.test.ts` 43、`test/claude-routes.test.ts` 21、`test/claude-token-store.test.ts` 45、`test/provider-output-reservation.test.ts` 181 全通过；全量 `npm test` **2826 passed / 11 failed / 7 skipped**，11 个失败全部是 `test/claude-oauth.test.ts` 的 `No bindable loopback port in the probe range.`——本机 bind `127.0.0.1` 直接 `EACCES`（已单独探测确认），与本次改动无关。
- **[Codex] 在 ChatGPT 卡片里导入本机 Codex CLI 的登录（可选）**
  - **重复登录是纯粹的摩擦**：已经在官方 CLI 登录过的用户，登录的正是这个 Provider 服务的那份订阅，却还要再走一次完整的 OAuth。新增 `POST /adopt`，让它点一次就少一整轮登录。
  - **导入得到的是快照，本插件永不再刷新它**：ChatGPT 的 refresh token 会轮换，而 CLI 会在**原地刷新自己的文件**——两个进程刷同一份授权会互相作废，输的一方握着服务端已经作废的令牌，结果是用户**被本插件的好意踢出 Codex CLI**。进程内的单飞解决不了，因为竞态在**进程之间**：两个进程唯一共享的就是那个文件，而按只读规则本插件不能写它。因此快照只在 CLI 还为它作保时可用，**过期是收编这件事的一部分而不是缺陷**。
  - **只读是结构性的，不是承诺**：`codex-adopt.ts` 只按名字从 `node:fs/promises` 导入 `readFile` 与 `stat`，加一次写操作必须先改这行 import（而 import 是评审第一眼看的地方）；测试断言一次读取前后凭据文件的**字节、大小与 mtime 完全不变**。
  - **存在性与内容是两个函数**：`codexCliCredentialPresence()` 只 `stat`，开机即可跑；`readCodexCliCredentials()` 只在你点了导入之后才调用。合成一个「顺手先读一下以防万一」的启动路径，正是会把 opt-in 变成装饰的那种做法。
  - **每条线路只在自己的页面里回答自己的问题**：一开始把这三处做成了总览页上一次跨线路的统一只读扫描（一条统一扫描路由加一个扫描模块），结果那一块替 Claude Code 与 MiniMax Code 回答了它们自己已经回答过的问题，只能挂一句「该供应商在自己的设置页里已有导入入口，请到那里导入」——而用户就在离那一页一步之遥的地方。现在没有跨线路扫描了：Codex CLI 的答案由 `GET /status` 上的 `codexCliSignInAvailable` 给出，Claude 与 MiniMax 继续用各自的既有读取器与各自的导入入口。**「文件在哪」只有一份答案，因为只有各自的读取器拥有它。**
  - **宿主顺带报出它 stat 过的那个路径**：`GET /status` 多带一个 `codexCliSignInPath`（`codexCliCredentialPaths()` 的唯一候选，纯函数、不碰文件系统），有了它「没找到」才可追问「你到底找哪儿了」。**卡片本身不显示它**——卡片上除了按钮不加文字，本条只保证答案在接口上随时可取。
  - **「已检测到」不等于可用**：判断可用必须读取文件，那正是 opt-in 之后才做的事。未识别的形状（文件不存在、不是 JSON、`auth_mode` 不是 `chatgpt`、`tokens` 不是对象、缺 access/refresh token、access token 不是带可用 `exp` 的 JWT）一律给出 `undefined` 而不是异常，卡片报「格式无法识别」；邮箱与套餐来自 id token 自己的声明，没有就不填。`exp` 由秒换算成毫秒——错向时是静默的，而错向另一边会让一枚凭据看起来几个世纪都不过期。
  - **不猜 Kimi Code**：本机 Kimi Code 的凭据文件没有区域 / `oauthHost` / `baseUrl`，插件宁可拒绝也不猜，因此该行不出现，而不是显示成一个「装上就能收编」的承诺。
  - **卡片与号池共同钉住「只借 access token」**：`codexNeedsRefresh` 对 adopted 凭据**恒答否**，刷新钩子本身也直接拒绝（双重挡住是为了让将来漏掉前者的调用者大声失败，而不是悄悄花掉一枚不属于本插件的授权）；过期即退出调度且**不产生任何写入**，摘要标 `removable: false`，删除只能走显式的 `removeImportedAccount`。池文件往返保存该标记，于是重启后也不会把快照当成自持凭据。
  - **导入只是多一行**：不触碰当前存储的登录态；去重键 `accountId ?? email` 让同一账号重复导入时**原地更新**而不是产生重复账号。
  - 客户端只多一个按钮，且只在 **ChatGPT 卡片**里：账号池卡片头部那行「登录」**旁边**的「导入本机 Codex CLI 登录」，用共享卡片的 `renderLoginActions` 插槽，和 Claude 页面那个收编按钮同一套布局——登录保留主按钮样式，导入是次要的那个。这个按钮**不受检测结果影响，永远都在**：一个会自己消失的按钮回答不了「我本机到底登录了没有」，而没有登录时点它也并非无声无息，宿主会回一句明说缘由的错误，并显示在该卡片已有的错误条里。**卡片上不添加任何说明文字**：按钮已经说明了自己的动作，而「有没有」「找到了吗」「去哪儿找的」三段散文正是用户要求移除的「无关文字」（Claude 页面上同样的三段一并移除）。
  - **导入必须能撤销，而撤销的形状由路由决定**：`/adopt/disable` 刻意不接受 `accountId`（池对 adopted 行的删除拒绝是一条**安全**规则，逐条撤销的入口一旦能抵达自持登录就会打破它），于是撤销做成了 ChatGPT 账号池卡片下方的一个**池级**按钮「停止导入全部本机登录」，文案与提示都写明「全部」。导入行被标为 `removable: false`，共享卡片据此隐去 Delete；没有这个按钮时导入就是**单向门**，只能手改 pool 文件才能收回——一个只进不出的功能不算做完。
  - 路由：`POST /adopt`（body `{source:'codex'}`，未知来源返回一句指向真正拥有它的供应商的话，而不是静默无操作）、`POST /adopt/disable`；`GET /status` 另带 `codexCliSignInAvailable` 与 `codexCliSignInPath`。
  - 测试：新增 `test/codex-adopt.test.ts`（19 例）与 `test/codex-local-signin-ui.test.tsx`（6 例），并扩充 `test/codex-account-pool.test.ts`（27 例）与 `test/routes.test.ts`（10 例）。
  - 验证：`npm run typecheck` 与 `npm run build` 均 0 错误；`test/client-registration.test.ts` **16 passed / 0 failed**、`test/codex-import-undo-ui.test.tsx` 6、`test/codex-local-signin-ui.test.tsx` 6、`test/routes.test.ts` 10、`test/codex-account-pool.test.ts` 27、`test/codex-adopt.test.ts` 19 全通过；全量 `npm test` **2823 passed / 11 failed / 7 skipped**，11 个失败全部是 `test/claude-oauth.test.ts` 的 `No bindable loopback port in the probe range.`，在**未改动的工作树上同样复现**，与本功能无关。

## 0.13.2 - 2026-10-08

- **[Kimi Code] 读图请求按「实际发送体积」计量，超限时回收而非直接拒绝**
  - **报错 `Kimi Code rejected the request before sending: the serialized body is N bytes, above the 2097152-byte limit` 的根因是三处计量缺陷叠加，2 MB 网关上限本身没有问题**（那是 Kimi 文档里的真实限制，见其错误参考 `total message size N exceeds limit 2097152`）。
  - **图片按「存储原始字节」计量，但发出去的是「缩放后的请求版本」。** `resolveRequestImages` 会把长边超过 1024px 的图缩到 `REQUEST_IMAGE_VERSION_MAX_BYTES`（256 KiB，与官方 CLI 的 `read_byte_budget` 同量级）后再内联，而预算是拿 `attachment.bytes` 算的。一张 5 MB 截图因此被记成 ~6.7 MB base64，判定超预算 5 MB 被丢弃——可它真正上线时只有 ~350 KB，四张都装得下。官方 CLI 的做法是「送达模型前自动降采样并重新编码，避免供应商因图片过大而报错」，语义相同：**量的必须是送出去的那个版本**。现在先解析、再按解析后的真实 base64 长度计量。
  - **工具结果里的图片从未被计入预算。** `collectRequestImageBytes` 只遍历顶层 block，不递归 `tool-result`，而 `toolResultBlocks` 是会发送那里的图的。重度使用 `read_image` 的会话——也就是这个报错的典型场景——恰好系统性地少算了自己最占地方的图片。计数器现在与 `collectImageRefs` 一致地递归。
  - **超限时只会拒绝，不会回收。** `assertRequestBodyFits` 量完超限就抛 `PROVIDER_ERROR`，而此时再丢一张图很可能就装得下了。现在改为：量真实请求体 → 按需丢最旧的图 → 重新构造 → 直到塞进上限，一张不多丢。已经装得下的请求只序列化一次，字节级不变。丢无可丢时才报错，文本与工具 schema 不会被静默丢弃。
  - **报错区分「图太多」和「文本太多」。** 旧文案一律让用户去压缩会话，于是图片占主导的用户会被引向错误的 remedy。现在报出构成（`images N bytes, tool schemas N bytes, conversation text and system prompt N bytes`），并按主导项给处方：图主导提示少带图，文本主导才提示压缩会话。
  - 测试：新增 `test/kimi-code-body-fit.test.ts`（8 例），逐条锁住上述行为。
  - 验证：`tsc -b --pretty false` 与 `tsc -p test/tsconfig.json` 均 0 错误；全量 `vitest run` 2784 passed / 7 skipped。
  - **未一并处理的**：command-code / claude / antigravity 三条线路各有自己的本地实现，同样存在「按存储字节计量」与「工具结果图片漏算」两个缺陷，但各自预算数字不同，需逐条评估而非照搬。

- **[Codex] 请求级图片总量上限，以及请求路径失败的 cause 链（[#50](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/50)）**
  - **codex 此前是全插件唯一没有请求级图片总量约束的线路。** 历史里的每张图片每轮都会被重新内联，请求体随读图数量单调增长；超过传输层能接受的体积后整轮失败。报告方的现场日志：≤4 MB 稳过、4~5 MB 掉到 3/10；合成复现里 ≥4 MB 全挂（`ERR_HTTP2_STREAM_ERROR: NGHTTP2_ENHANCE_YOUR_CALM`），≤3 MB 全过。这是**概率关系**而非硬阈值——报告者自己也标明了这一点，所以修的是「无上限」，不是「阈值是多少」。
  - 现在按**最旧优先**把超出预算的图片替换为明确的占位文本。**预算在构造好的请求体上执行**，而不是在 `options.messages` 上：图片有两种到达方式，粘贴附件是 `{ type: 'image', attachment }` 块，而工具读取的本地图片是 `![](/describe-image/raw/sha256:…)` 链接、由 `mapUserText` 在构造时才取回并内联；消息块级方案看不到第二种，且共享的 `offloadOldestRequestImages` 也不递归 `tool-result`。在构造后测量是唯一能覆盖全部形态的位置。
  - 预算是**这条线路自己的 2 MiB**，不是照搬：Kimi 的 1.5 MB 按它自己的 2 MB 请求上限定，用在这里会静默删掉本端点能接受的图片；MiniMax 的 16 MB 按 64 MB 请求体定，这里没有那个上限。`DSH_CODEX_MAX_IMAGE_BYTES` 可覆盖，非法值回落到默认而不是让守卫静默失效。
  - **只约束图片部分**：纯文本本身就超出传输层体积的请求仍会被拒绝，图片预算不解决那个问题。
  - `request()` 的 catch 补上 `errorChain()`：此前任何传输层失败都报成同一句 `Codex could not be reached.`，而 DSH 只持久化 `{message, code}`，于是 `NGHTTP2_ENHANCE_YOUR_CALM`、`ECONNRESET`、`UND_ERR_SOCKET` 在界面与日志里无法区分——正是这条让上面的体积问题无法自助定位。现在与 `streamFailure` 的既有做法一致。
  - 测试：新增 `test/codex-image-budget.test.ts`（10 例）。**承重已验证**：撤掉 offload 调用后 40 张图 ~10.7 MB 直接上线并失败；还原成信息量低的报错后 cause 断言失败。
  - 验证：`tsc -b --force` 与 `tsc -p test/tsconfig.json` 均 0 错误；全量 `vitest run` 2776 passed / 7 skipped；`npm run build` 干净。

- **[设置 / UI] 「订阅服务」改为总览卡片 + 逐线路下钻，配额进度移入账号卡片**
  - 概览页替换原横向 TAB 条：每张卡片给出该线路的账号数、连接状态、已启用模型数与启停开关（Ollama 无开关，恒为启用），点卡片进入该线路设置，返回条回到总览。
  - **每个账号的配额进度条画在它自己的账号卡片里。** 此前页面级进度条在轮询/粘性策略下会显示 A 账号的数字，而实际在服务的是 B——同一页面上两个数字互相矛盾。页面级区块只保留没有「按账号进度条」可放的事实。
  - **未测量的额度不再画成 0%。** 缺失与 NaN 一律视为「未测量」并丢弃该窗口：antigravity 此前把未测量的 bucket 强转成 0，而 0 剩余 = 100% 已用，于是服务端从未测量的额度被显示成「已用尽」。
  - 重置倒计时统一为相对时间（分钟/小时/天），同一列不再混用「近处相对、远处日期」两种口径。
  - 删除凭据储存方式的行与提示（那是实现细节，不是用户设置），删除与账号卡片重复的页面级分组/桶进度行与三条冗余连接行。
  - composer 徽标的前缀词「额度」随语言切换（此前各线路写死中文）。
  - 总览卡片的 `N/M 模型` 由各线路**已经持有的目录**回答（打开设置页不触发任何目录抓取）；从未同步过目录的线路报「未知」而不是 0。

- **[重构] 设置页与 host 装配去重（除上面列出的两处外无行为变更）**
  - 10 份内联 `fetchApi` → `common/line-api.ts` 工厂。工厂取的是十份的并集，顺带修掉两个真缺陷：ChatGPT 路由的 `{code, message}` 错误此前被印成 `[object Object]`；`{ok:false, error}` 不带 `value` 键时会被当成正常载荷。
  - 6 支 ComposerQuota → `common/ComposerQuotaBadge.tsx`。回调改走 ref：此前调用方写内联箭头会让 60 秒轮询在每次渲染时重启。ChatGPT 那支结构不同（无点击刷新、类名前缀不同、受 quickQuota 偏好门控），保持独立。
  - 6 份格式化助手与 6 份 context-window 块 → `common/format.ts`、`common/ContextWindowEditor.tsx`。合并时发现 antigravity 的 `formatCapacity` 缺 1K 下限，会把 0 渲染成 `0K`。
  - `src/index.ts` 的 7 段 claim-route 三元组 → `host/common/provider-route.ts`（171 → 42 行）。Ollama 是唯一不监听 `llm/adapters-updated` 的线路，该差异以 `watch: false` 显式保留，而不是被模板抹平。
  - 各线路 locale 命名空间的 `any` 全部类型化；badge 注册的 inject 工厂集中为一处（未做成组件表：那需要按 harness 的 composed-props 内部类型书写，等于新增版本敏感接缝）。
  - claude / minimax 两个巨型 Section 拆为「hook（状态与动作）+ 组件（纯渲染）」两层，hook 返回 `{ state, derived, actions }` 命名形状。
  - 故意保留的重复及原因（Codex 的 `formatDate` 收**秒**、两份 `formatPercent` 舍入不同、一处未被测试覆盖的 antigravity `title` 变化）记在 `docs/settings-hub-redesign.md` §6.3。

- **[MiniMax Code] Files API：超内联上限的媒体改走上传与 mm_file 引用**
  - 新增 `src/host/minimax-code/files-api.ts`。这是让大视频可发送的唯一路径——内联 base64 涨 4/3，
    50 MB 视频编码后约 67 MB，会超出 64 MB 请求体上限。
  - **每项事实均为实测**，因为官方客户端的 `files_api_upload_endpoint` 只是相对路径，照抄会 404：
    - 端点是 `/messages` 的**兄弟** `/mavis/api/v1/llm/v1/files/upload`。挂在 `/messages` 下面会得到
      503 `direct_route_not_configured`，挂到 host 上会得到 404 HTML——两者都不像「路径差一段」。
    - **只发 `Authorization`，不发本线路其它请求都带的 `X-Msh-*` 身份头**。带上去时服务回答
      `{"file":null,…"invalid params"}`，与「表单字段名写错」逐字节相同（我扫了 8 个字段名加空表单，
      全部同一句）。去掉身份头后同样的表单立刻成功。
    - 表单 `purpose` 在前、`file` 在后；取值 `image_understanding` / `video_understanding`。
    - 响应 `file.file_id`，但**失败时 HTTP 是 200**，必须同时检查 `base_resp.status_code === 0`，
      否则会把字面量 `"null"` 当 id 发上线。
    - 引用形态 `mm_file://<id>`，裸 id 会被拒为「非 http(s)」。
  - 四个生命周期职责：TTL 取 12 小时并在过期后重传；缓存 key 含账号，**id 绝不跨账号复用**
    （未验证是否跨账号可读，按不可读处理）；删除因**服务端没有 delete 路由**而做不到，改为靠内容哈希
    去重控制上传量；失败降级为「媒体保持内联、请求继续」，不让优化失败拖垮整轮。
  - 触发点在两个体积 offload 之后，且只上传超过内联上限的媒体。
  - `503 direct_route_not_configured` 单独归类为 `route-not-configured`，与「表单被拒」区分：
    前者是账号没开该路由、重试无用，后者是请求本身的问题。
  - 端到端验证：真实上传取得 `file_id`，以 `mm_file://` 引用发送，messages 返回 200。
  - 测试：新增 `test/minimax-files-api.test.ts`（17 例），其中三例锁定本轮踩过的坑
    （路径是兄弟而非子路径、只发 bearer、非 JSON body 要如实报告而非谎称「无理由拒绝」）。
  - 实测细节与仍未解决的问题记录在 `docs/minimax-files-api-handoff.md`。
  - 验证：`tsc -b --force` 与 `tsc -p test/tsconfig.json` 通过；`vitest run` 2555 passed / 7 skipped；
    `npm run build` 通过。

- **[MiniMax Code] 支持视频输入；把视频子系统提取为两条线路共享**
  - **视频能力（N6）**：M3 与 M3.1 现在声明并支持视频输入，此前只有文档记载、路由没有实现。
    块形状与 base64 取向**均为实测**，未沿用 Kimi 线的猜测：
    - 端点接受 `{ type: 'video', source: { type: 'base64', media_type, data } }`，并会解码后跑 ffprobe 校验；
    - **裸 base64** 正确；`data:` URL 会在第 4 字节被拒（MiniMax 与 Kimi 的取向**相反**）；
    - `video_url`、把视频当 image、document 块三种形状均被明确拒绝；
    - 无可读字节、或模型不支持时，降级为解释性占位文本而不是静默丢弃。
    内联预算 `MAX_REQUEST_VIDEO_BYTES = 16 MB`（base64 涨 4/3，文档的 50 MB 会超出 64 MB 请求体上限）；
    更长的视频需要 Files API，见交接文档。
  - **共享化**：视频的块类型、模态表增强、遍历、字节预算与 base64 编码，从 Kimi 线的 mapper 提取到
    `src/host/common/video.ts` 与 `src/host/common/video-request.ts`。
    必须共享的原因：`ModelModalityMap` / `ContentBlockMap` 的模块增强是全局的，
    两条线路各写一份就是对同一个 `video` 键的重复声明。**wire 形状仍各线自有**——
    两条端点的 base64 取向相反，不能共用编码。
  - **能力表更新**：M3 / M3.1 的 `inputModalities` 加入 `'video'`。
    该字段是 DSH 能力管道（提示准入、模型选择器、子代理委派）会据以行动的声明，
    因此只有在线路真的能编码时才列入。
  - **测试**：新增 `test/video-shared.test.ts`（7 例）覆盖共享层，
    其中一例专门锁定「裸 base64、不加 data URL 前缀」这条与 Kimi 相反的约定；
    更新 minimax review-fixes 的视频用例（此前断言「永不声明 video」，现改为「只在支持它的模型上声明」）。
  - **N4 Files API 未实现**：已写交接文档 `docs/minimax-files-api-handoff.md`，
    记录实测事实、实现清单、四个必须自建的生命周期职责，以及「不该做的事」
    （其中「把 maxAttachments 当内联上限」是本轮已被实测推翻的错误）。
  - **验证**：`tsc -b --force` 与 `tsc -p test/tsconfig.json` 通过；
    `vitest run` 2538 passed / 7 skipped；`npm run build` 通过。

- **[MiniMax Code] 按官方文档更正 thinking 控制字段**
  - **背景**：与官方开源客户端 `MiniMax-AI/minimax-code`（`56221c1`）对照后，逐项核对 MiniMax 官方文档
    `platform.minimax.io/docs/guides/text-generation.md`，发现 thinking 控制字段的形状与文档不符。
  - **thinking 字段更正**（经实测确认）：
    - 文档明确 **Thinking is on by default and needs no configuration**。原实现发送的
      `thinking: {type:'enabled', effort}` 是**从未被文档支持的推断字段**——这也解释了为什么它
      一直「生效」：思考之所以出现是因为模型默认就在思考，与该字段是否被读取无关。
      现**完全不再发送 `thinking` 对象**。
    - 文档的协议对照表规定 Anthropic 兼容面的思考深度字段是**顶层 `output_config.effort`**，
      而非 thinking 对象内部。原实现把 `effort` 放错了层级，服务端不会读取。
    - 文档的 effort 取值只有 `low` / `medium` / `high` / `xhigh` / `max`，且**省略即 max**。
      原实现的 `'default'` 是本地占位值，现不会到达 wire；调用方未指定时整个 `output_config` 字段不出现。
    - 实测确认：用一个需要真实推理的题目，`low` 约 1.1–1.3K 输出 / 11–14s，`max` 4000 输出触顶 /
      51–62s，约 3 倍思考量、4 倍延迟，字段确实被读取。（用简单题目测会得到「无差异」的**假阴性**——
      任何档位下思考量都相同。）
  - **实测纠正一处误判**：曾按「`maxAttachments` 只声明、无人执行」为它新增按数量截断，随后用已登录账号
    实测发现 **M3 带 4/5/8/9/10/12/20/48 张内联图全部返回 200**，订阅端点对内联图片**没有数量上限**。
    该字段来自模型的 **Files API 能力块**（`max_attachments_count`），描述的是**上传路径**，
    而本线路从不走上传——与 `filesApiDocumented` 描述的是同一件事。**按数量截断只会白白丢掉服务
    免费接受的图片，已回退**；字段文档改写为「Files API 的数字，本线路不上传」。
    教训：「声明了却无人执行」不总是 bug，先要确认那个声明描述的是不是自己走的路径。
  - **补齐缺失的请求形状测试**：此前 `thinkingFieldFor` / `body.thinking` / `output_config` 在整个
    测试树中**零命中**——现有的 thinking 回放用例只检查**响应侧**，所以请求体字段写错永远不会被发现，
    这正是该推断字段能长期存活的原因。新增 7 例锁定：任何模型任何档位都不发送 `thinking` 键、
    effort 落在顶层、省略时字段不存在、非法档位不落到 wire。
  - **验证**：`tsc -b --force` 与 `tsc -p test/tsconfig.json` 通过；`vitest run` 2529 passed / 7 skipped；
    `npm run build` 通过。
  - **留待决策 / 实测**：
    - 官方文档规定**省略 effort 即为 max**，而 `max` 档在 4000 输出上限下就已触顶。这意味着
      **未指定档位的请求默认跑在最贵档位**。这是文档定义的行为而非缺陷，但是否把默认降到 `high`
      值得作为产品决策复核。
    - 实测确认 **M3 可以关闭思考**（`effort:'none'` 生效），**M3.1 忽略它并继续思考**，与官方文档一致，
      因此现有的 `toggle` / `forced-effort` 划分保持不变。
    - M3 上下文 512K（本线路，抄自订阅 `config.yaml`）vs 1M（平台文档）口径不同，需约 4 MB 提示才能
      验证，**未获授权前不烧额度**，保持原样。
- **[Kimi Code] 对齐官方客户端的 K 系列模型能力，修复两处正确性缺陷与一处并发归因错误**
  - **背景**：与官方开源客户端 `MoonshotAI/kimi-code`（`21406fb`）逐文件对照后的 11 项差距，分四批落地。
  - **正确性**：
    - tool-call id 原本只做 `slice(0, 64)`——共享 64 字符前缀的两个 id 会被截成同一个，**后续工具结果配错到错误的调用**；且不净化字符，`.` `:` 空格可能让服务端拒绝整个请求。现改为「净化 + 截断 + 碰撞递增后缀」，后缀同样受 64 上限约束。请求侧与流式侧共享同一个 normalizer，保证同一调用在两侧得到同一 id。
    - reasoning 字段名原本硬编码 `reasoning_content`。Kimi 用该名，但新版 vLLM 已改名为 `reasoning` 且请求侧**只认**新名（vllm#38488）——回写旧名会静默丢失每个历史 assistant 轮次的思考链，并触发 "thinking is enabled but reasoning_content is missing"。现按对端实际用过的键回写（覆盖 `reasoning_content` / `reasoning_details` / `reasoning`）。
  - **并发**：前缀稳定性追踪与缓存统计原本是进程级单例，DSH 多会话 / subagent 并行时会互相覆盖，归因指向**另一个会话**的变更——这类错误比没有归因更糟，因为用户会相信它。现按 `sessionId`（漂移）与 `sessionId + accountId`（缓存统计，账号池下每个账号在服务端各有一份缓存）分桶，并有 256 会话 LRU 上限。状态接口新增 `?sessionId=` 参数。
  - **服务端声明驱动**：新增 `supports_thinking_type` 三态（`only` 剔除 `none`、`no` 返回空）、`limit.input` 独立输入上限（prompt 用 `min(window, cap)` 夹，输出仍用完整窗口）、`supports_tool_use`（与「不支持消息级工具」区分开）、`status` 退役模型过滤。设置卡片相应展示「输入上限」「不支持工具」。
  - **成本可见性**：新增缓存过期提示——空闲超过所选 TTL 且上下文足够大时提示下一轮将重新处理的 token 数。判定沿用官方的「缺数据即跳过」原则，宁漏报不误报。`cacheWriteTokens` 保留字段并标注该线路恒为 0。
  - **验证**：`tsc -b --force` 与 `tsc -p test/tsconfig.json` 通过；`vitest run` 2522 passed / 7 skipped（新增 45 例）；`npm run build`、`npm pack --dry-run` 通过。
  - **未做**：Moonshot 开放平台（API Key）线路——它是唯一能触达 `kimi-k*` 真实 K 系列 id 的路径，按决定暂缓。

- **[Kimi Code] 图片超预算时按需缩放而非丢弃，稳定提示缓存前缀**
  - **现象**：一次 UI 走查连续贴入 10 张 1440×1000 截图时，`cacheReadTokens` 四次断崖式下跌（100,864 → 16,384 等），合计约 13.3 万 token 被迫按未命中全价重算。
  - **根本原因**：Kimi 网关对单次请求的**整个消息体**限制 2 MB（官方报错 `total message size N exceeds limit 2097152`），图片 base64 与对话文本、工具 Schema、System Prompt 共享该额度。插件的 `MAX_REQUEST_IMAGE_BYTES`（1.5 MB）超出后，`offloadOldestRequestImages` 从最旧的图开始丢弃。**丢弃张数随每张新图递增，而每次变化都会重写保留前缀，于是下一轮缓存再次失效**——第 4、6、8、10 张图各触发一次，四次全部落在图片注入之后。
  - **修复方案**：
    - `resolveRequestImages` 对长边超过 1024 px 的图片调用 Harness 的 `attachments.readImageRequest` 派生缩小版本（目标 256 KiB 原始字节，约 350 KiB base64，四张可落入 1.5 MB 预算），已在限额内的图片保持原字节不变。存储的原图与会话历史均不作修改。
    - **为何按长边而非累加字节判定**：`readImageRequest` 的 `variantId` 由附件与目标内容寻址，同一张图在每一轮得到同一个 target，字节恒定；若改按累加量动态调整 target，每新增一张图都会改写全部旧图字节，反而造成更频繁的缓存击穿。
    - **降级容错**：派生版本仍超边长时优雅降级为 `[image unavailable]` 占位文本；派生失败同样降级；用户主动取消（Abort）正常透传。
    - `offloadOldestRequestImages` 的丢弃逻辑保留为总量兜底，仅在原图大到缩放也装不下时触发。
  - **测试与验证**：新增 11 项回归测试（长边/竖图缩放、已在限额内逐字节原样发送、十张 QA 图不再触发丢弃、派生超限与失败降级、取消透传）；`npm run typecheck`、`npm test`（2467 passed / 7 skipped）与 `npm run build` 全部通过。
  - **已知限制**：十张 1440×1000 截图缩放后仍超出 1.5 MB 预算，需缩到 1000 px 宽以内（四张以内）方可全量保留；本改动的作用是使省略数量不再随新增图片递增，从而不再反复击穿缓存。

- **[Antigravity] Claude 工具 Schema 兼容降级处理（[#39](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/39)）**
  - **背景与现象**：Claude 对出站工具的 JSON Schema 要求较严苛，包含复杂联合类型时容易报错。
  - **解决方案**：
    - **Schema 折叠降级**：仅针对 Claude 目标，在出站边界折叠 `anyOf` / `oneOf` / `allOf` 与类型联合；优先保留可填写的对象形状，将原始备选形式与约束摘要放入字段描述（Description）中。
    - **枚举合并**：同类型枚举合并时保留空字符串重置值。
    - **覆盖范围**：覆盖调度参数、权限枚举、引用引用（$ref）、数组、根级联合、可空类型及单分支结构。
    - **隔离保障**：此改动为网关兼容降级，不修改原始工具 Schema；Gemini 保持原转换路径；工具端仍严格校验实际参数。
  - **验证**：通过离线序列化请求验证，全量测试通过（2456 passed / 7 skipped）。

- **[通用配置] 网页抓取 Provider 选择与响应上限可配置（[#40](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/40)）**
  - **新增配置项（插件 Config）**：
    - `fetchProvider`: 可选 `auto | plugin | dsh`（默认 `auto` 保持既有行为）。`dsh` 显式优先于代理检测和 Codex 搜索选择；`plugin` 则独立启用插件自身抓取。
    - `fetchMaxBodyChars`: 抓取正文最大字符数（默认 100,000，须为正安全整数）。
    - `fetchMaxResponseBytes`: 最大响应字节数（默认 2,097,152，即 2 MB，须为正安全整数）。
  - **界面与日志**：插件状态接口、设置页及切换日志展示当前配置与上限（日志中自动脱敏代理凭据）；README 补充配置重载说明。
  - **注意事项**：DSH 抓取模式不使用插件设置的上限；工具层另有固定输出限制。测试已固定离线 DNS，不再依赖本机透明代理。

- **[Claude] 修复多图会话因单张宽图导致后续所有轮次永久卡死 400**
  - **报错信息**：`messages.N.content.M.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels`
  - **根本原因**：
    - **Anthropic 接口限制**：单张图片最长边上限为 8000 px；但当单次请求图片**超过 20 张**时，每张图片的最长边不得超过 **2000 px**。
    - **存图与累积**：DSH 归一化存图规则为总像素 2048×2048、最长边 8192，导致常见并排对比截图（如 2904×1272）被原样落盘存储。会话历史不断累加图片，一旦总数 >20 且存在宽图，整轮请求即报 400，且后续轮次及派生（fork）会话均无法自行恢复。
  - **修复方案**：
    - **动态上限决策**：`resolveRequestImages` 预先统计请求包含的图片总数（含重复附件及 `tool-result` 嵌套图片），超过 20 张时将最长边阈值收敛至 2000 px，否则为 8000 px。
    - **精准按需压缩**：仅对超限图片调用 Harness 的 `attachments.readImageRequest` 派生缩小版本；未超限图片保持原字节不变，确保提示缓存（Prompt Cache）前缀稳定。存储的原图及会话历史均不作修改。
    - **降级容错**：若无法获取缩小版本或派生结果依然超限，优雅降级为可见的 `[image unavailable]` 占位文本，避免整轮对话崩溃；用户主动取消（Abort）正常透传。
    - **老版本兼容**：兼容 peer 范围内 0.1.2-alpha.5 起各代 Harness（兼容旧版 `maxPixels` 与新版宽高目标参数，按未取整宽高比计算像素预算）。
  - **测试与验证**：新增 7 项边缘限制回归测试，并通过 34 张真实历史图片（含 3 张 2904×1272 截图）离线回放验证，超限图成功缩至 2000×876，其余 31 张原样发送。

- **[通用机制] 插件内上下文预算自愈恢复机制（400/422 重试）**
  - **适用范围**：Kimi Code、MiniMax Code、Command Code、Claude。
  - **工作机制**：
    - 当模型请求返回 HTTP 400 / 422 且明确报告了自洽的窗口、输入及输出 token 计数时，若当前输入仍能容纳且上游输出预留与实际发送上限一致，插件会自动保留全部完整消息与工具定义，**仅下调输出上限并自动重试一次**（预留 1024 tokens 余量，且至少保留 1024 输出 tokens）。
    - 普通生成请求与压缩摘要请求共用此恢复链路，无需修改 DSH 核心代码，亦不截断历史消息。
  - **边界保障**：显式 `thinking budget` 不满足时不强行重试；鉴权失败、限流、请求体超限、模糊计数及流式错误均维持原样报错。Kimi / MiniMax 的输入估算补齐了推理文本与工具调用参数计算。

- **[设置 / UI] 修复设置页「订阅服务」整页样式丢失（仅标签栏有样式，正文裸奔）**
  - **根本原因**：客户端插件系统的样式归属记账机制存在副作用。当其他模块 Materialize 时，会扫描并认领页面内所有未打标（`style:not([data-plugin])`）的 `<style>` 标签。当那个模块被重载或销毁时，会调用 `removeOwnedStyles` 批量删掉名下标签。本插件原先注入的 7 张独立样式表未打上 `data-plugin` 属性，导致被其他插件误认领并随之被删除，仅留存了聊天区的 `.../main` 样式表。
  - **修复方案**：
    - 新增 `src/client/common/plugin-style.ts` 中的统一安装器 `installPluginStyle(name, css, legacyId?)`。
    - 统一按 `data-plugin-css` 定位，创建或命中时均强制打上本插件的 `data-plugin` 归属标记；CSS 变更时直接更新 `textContent`，`disposer` 设为空操作以将样式表托管给文档生命周期。
    - 自动就地接管旧 bundle 残留在 DOM 中的未打标样式元素，杜绝重复注入和误删。
  - **验证**：新增 `test/client-style-ownership.test.ts` 5 项测试，断言 DOM 中无遗留未标记样式表，且模拟重载清理后能完整恢复。

- **[Ollama] 修复「同步模型列表」报 `Unexpected end of JSON input`（[#36](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/36)）**
  - **根本原因**：
    - 并非 Ollama Cloud 端点或 Token 鉴权问题，而是插件自身的 `/ollama/api` 路由处理器未加全局 `try/catch` 保护。
    - 当底层设置落盘失败抛错时，DSH 内置 Web Server 会返回一个完全没有 Body 的空 HTTP 400 响应（`res.writeHead(400); res.end()`）。前端卡片直接调用 `response.json()` 解析空响应体，触发原生语法解析异常，掩盖了真实的报错原因。
  - **修复方案**：
    - **服务端兜底**：路由处理器全量增加 `try/catch`，统一采用 `{ ok: false, error }` 规范封包返回，并补齐 404 兜底与独立保护。
    - **精细化错误诊断**：新增 `fetchCatalog()`，区分 `auth`（401/403，提供 API Key 链接）、`upstream`（上游其他状态码）、`unreachable`（DNS/TLS/超时）、`malformed`（代理返回 HTML 等非 JSON 格式）；细化区分“未配置 Key”与“所有 Key 均在冷却中”。
    - **客户端安全解析**：前端改用先读文本再解析的策略，遇空响应体或非 JSON 格式时清晰展示 HTTP 状态码与 Content-Type，杜绝原生异常弹窗。
  - **验证**：新增 12 条路由回归测试（包含写入中断断言）及 8 条客户端解析测试，测试全部通过。

- **[通用机制] 上下文超限错误归一化映射以支持 Harness 自动压缩**
  - **改进内容**：
    - 将 MiniMax、Kimi、Codex、Claude、Command Code 与 Antigravity 接入的 HTTP/SSE 上下文超限错误标准归一化为 `CONTEXT_WINDOW_EXCEEDED`。
    - 使得支持溢出自愈的 Harness 能顺利触发会话压缩与历史修剪，而非直接以 Provider 普通错误中断对话。
    - 鉴权、限流、配额不足及输出长度上限等错误保持独立归类；Command Code OpenAI 协议及 Antigravity 流内错误帧不再被静默忽略。

- **[Claude / Command Code] 修复登录时弹出两个一模一样授权页的问题（[#33](https://github.com/Aa728848/dsh-chatgpt-subscription/pull/33)）**
  - **根本原因**：
    - 授权窗口被前端与后端各触发了一次：前端设置卡片在 `/login` 返回后调用 `window.open(authUrl)`；而主机端 `/login` 路由在调用 `beginLogin` 时未显式传入 `openBrowser` 参数，触发了默认逻辑，在宿主机上通过系统命令（`cmd /c start` / `open` / `xdg-open`）再次拉起了浏览器。
  - **修复方案**：
    - 统一采用“仅在前端卡片打开”的交互范式，保留用户界面所在终端的 `window.open`（支持远程访问 GUI），主机端默认将 `openBrowser` 置为空操作，彻底消除双重拉起。
    - 经全线路审计：Antigravity、Codex 均已是单开，本次修复完善了 Claude 与 Command Code 两条线路。

- **[Codex] 修复响应流异常中断被误判为 `UNKNOWN` 导致拒绝重试（[#32](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/32)）**
  - **根本原因**：
    - 底层 Undici 连接在流消费阶段异常断开时抛出无 Code 的 `TypeError: terminated`（真实原因挂载在 `.cause`，如 `ECONNRESET`）。
    - 错误经过适配器边界时被默认归一化为 `code: "UNKNOWN"`，而 Codex 线路声明的可重试集合不包含 `UNKNOWN`，导致 `dsh-llm-retry` 放弃重试，一次网络微小中断即导致整轮任务失败。
  - **修复方案**：
    - 在 `ResponsesClient.stream()` 消费阶段补齐 `catch` 并由 `streamFailure()` 归类：非取消错误一律归类为 `TRANSPORT`，并将完整 Cause 链路提取至 Message（如 `Codex stream failed: terminated: read ECONNRESET`），成功命中可重试策略。
    - 即使流已产生部分 Chunk 也依然按可重试处理（由 DSH 将半截输出结算为已丢弃的 Attempt，重试会重新开启完整尝试，工具调用只在流正常结束时执行，安全无副作用）。
  - **验证**：新增 4 项流异常分类测试，断言 Undici 中断错误能正确识别为 `TRANSPORT` 并触发重试策略。

- **[Antigravity] 修复 Claude 普通文本回放碎片化导致触碰缓存上限**
  - **改进内容**：
    - 修复此前将每个 SSE 文本 Delta 都回放为独立内容块的问题。
    - 回放时仅合并相邻的纯文本 Part，保留签名、工具调用及其他元数据边界（Gemini 逻辑保持不变）。
    - 消除因数百个碎文本块触碰 Claude 20-position 缓存回看限制的问题，优化多轮对话缓存复用率。

- **[Antigravity] 修复 Claude 多轮对话报 `thinking.signature: Field required`**
  - **改进内容**：在请求回放时，自动将连续的思考分片与独立签名合并为结构完整的 Thinking Part；自动剔除缺少签名的残缺分片及跨模型残留 Reasoning，保留正常正文与工具调用。

- **[Antigravity] 新增 Claude Opus 5.5 / Sonnet 5.5 模型支持**
  - **改进内容**：
    - 对齐 `fetchAvailableModels` 实时目录，新增对应 `-low` / `-medium` / `-high` 推理档位路由。
    - 默认上下文窗口与输出上限沿用反重力 Claude 规范（1M / 64K）。用户可在设置中自主勾选启用。

- **[协议复核] 多线路 Provider 报文格式与并发闸门校准**
  - **改进内容**：
    - 校准 Command Code Responses 的真实事件标识、块索引与多模态报文；
    - 规范 Ollama 原生图片/工具参数传递、附件降级机制及工具历史格式；
    - 增强 MiniMax 原生回放的来源隔离与顺序保护；
    - 优化并发闸门控制逻辑，正确处理动态降限、正小数配额与取消竞争；Codex 改用请求本地释放句柄，不再由普通 429 误推断全局并发上限。

- **[思维保护] 修复思维坍塌保护（Reasoning Collapse Guard）构造非法消息导致会话损坏**
  - **问题现象**：触发推理坍塌守卫后，会话卡死且 DSH 提示「是否修复插件根因」。
  - **根本原因**：
    - 守卫构建续跑消息时使用了手写字面量对象 `{ role: 'user', content: [...] }`，缺少 `id` 与 `source` 属性。
    - DSH 在 `session.append` 时进行严格校验，抛出 `lacks an identified message` 及 `has invalid source` 异常，导致会话状态损坏并中断。
  - **修复方案**：改用官方 `createUserMessage()` 工厂函数，并附带本插件专用的 `dsh-chatgpt-subscription` source kind、`form: 'notice'` 标记与摘要信息，确保在全代际 DSH 运行环境中均完全合规。
  - **测试**：新增集成用例，将守卫输出的消息送入真实 `adoptSessionEvent` 校验通过。

- **[压缩策略] 修复输出上限作为固定预留导致自动压缩失效（[#30](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/30) / [#31](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/31)）**
  - **改进内容**：
    - Kimi / MiniMax 不再将动态预算上报为固定的 `defaultMaxTokens`，改为在发送阶段动态计算并对齐上限，避免压缩器误扣固定额度。
    - 其余五条线路对齐 DSH 默认压缩策略，安全过滤过大的默认预留值，解决 Command Code（Kimi-K2.6、Grok 4.5/4.6）因预留过大导致无法触发压缩的问题。

- **[Codex] 对齐官方客户端默认参数：优化 Verbosity 并默认省略推理摘要以节省额度**
  - **背景与取证**：
    - 与官方 Codex CLI 随包模型表（`codex-rs/models-manager/models.json`）及真实会话报文严格核对：官方每个模型均声明 `default_reasoning_summary: "none"`、`default_verbosity: "low"`、`support_verbosity: true`。
  - **问题分析与修复**：
    - **额度浪费修复**：此前未配置时插件发送 `{ summary: 'auto' }`，而推理摘要属于计费输出内容，导致用户每轮对话都在产生额外计费。现修复为：未配置或选“无”时**完全省略 `summary` 字段**（对齐官方 `skip_serializing_if = "Option::is_none"`）；显式选择 `auto` / `concise` / `detailed` 时如实发送。
    - **详细度对齐**：此前未配置时不发送 `text` 字段，服务端会套用默认的 `medium`，导致生成文本比官方更啰嗦。现未配置时按目录默认发送 `low`。
    - **模型能力感知**：新增 `codexCatalogEntryById()`，仅对明确声明支持 `supportsOutputVerbosity` 的模型发送 `text.verbosity` 字段，避免向未知模型注入非法字段。
  - **测试**：新增 5 项官方契约回归测试，锁定默认参数与字段省略逻辑。

- **[Command Code] 同步官方 92 个新模型目录，补齐思考等级与多模态输入**
  - **根本原因**：
    - 插件内置能力表滞后（仅包含 74 个旧模型），而官方 CLI 注册表及实时 `/provider/v1/models` 端点已扩充至 92 个模型。适配器对未知模型采取保守回退策略（纯文本且无思考等级），导致 16 个真实在服模型丢失了图片输入和思考档位选择（如用户反馈的 `deepseek/deepseek-v4.1-flash-fast`，以及 `gpt-6-sol`、`claude-sonnet-5-5`、`xai/grok-4.7`、`z-ai/glm-5.3-flashx` 等）。
  - **修复方案**：
    - **重构能力目录**：完整同步官方注册表（覆盖 85 个实际服务模型），精确补齐上下文窗口、maxTokens 与思考档位；
    - **规范化思考关闭（off -> none）**：读取端将官方注册表的 `off` 映射为 DSH 标准的 `none`；向底层发包时彻底移除 `reasoning` 字段（该线路上游通过省略字段表示关闭思考）；
    - **防止 cross-model 400 报错**：设置页提供全局默认档位，但不同模型支持的档位不同；适配器发包前动态校验模型支持档位，若全局默认档位不被当前模型支持，自动回退到该模型自身的默认档位，杜绝上游拒绝。
  - **测试与验证**：新增实时模型覆盖与 `none` 字段省略断言，全量测试通过。

- **[Codex] 修复对话每轮报 400：移除上游拒收的 `max_output_tokens` 字段（[#29](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/29)）**
  - **根本原因**：
    - 插件在请求未指定 `maxTokens` 时会自动补上模型上限并发送 `max_output_tokens` 字段。然而订阅版 Responses 对话端点会直接拒绝该字段（返回 `400 Unsupported parameter: max_output_tokens`）。
    - 经查阅官方 Codex CLI 源码（`ResponsesApiRequest`），官方客户端在对话时**从不发送**此字段；发它是插件早期的冗余实现。
  - **修复方案**：
    - 在 `buildResponsesPayload()` 中彻底删除 `max_output_tokens` 写入，生成长度交由服务端默认行为决定（与官方 CLI 一致）。
    - 适配器内部仍正常上报 `defaultMaxTokens` 供 DSH 本地用于计算压缩窗口预算（不出进程）。
  - **测试**：重写契约测试，断言对话报文绝不携带 `max_output_tokens` 字段。
  > ⚠️ **历史说明**：更早版本中“修复声明了输出上限却从不发送”的条目已被推翻，确认对话端点不可发送该字段。

- **[Codex] 修复模型选择器在部分套餐（如 Prolite）下显示为空的问题**
  - **根本原因**：
    - 接入实时模型目录后，插件将订阅接口返回的模型与用户勾选的可见模型取交集。
    - 部分订阅套餐（如 Prolite）的 `GET /backend-api/codex/models` 仅返回了代码审查相关的 slug（如 `codex-auto-review`），交集计算后导致列表为空。实际上该账号具备普通对话模型的可用权限。
  - **修复方案**：
    - 订阅目录依然作为可用模型的权威参考；但当交集为空时，**优雅回退至插件内置的模型表**，并按用户勾选进行过滤，确保模型选择器永不意外变空。
  - **测试**：覆盖空目录场景与有效目录场景的边界测试。

- **[MiniMax] 修复请求体 2 MB 本地虚假拦截与图片预算过小问题**
  - **问题现象**：会话进行到约 2 MB 时，插件在本地直接抛错拦截（`request was not sent: the serialized body is ... above the 2097152-byte ceiling`），请求根本未发出。
  - **根本原因**：
    - 插件原实现错误复用了 Kimi 线路的 `MAX_MESSAGE_BODY_BYTES`（2 MB）。2 MB 是 Kimi 网关自身的硬性限制，而 MiniMax 的 Anthropic 兼容端点支持数十 MB 的请求体。
    - MiniMax 允许单张图片 10 MB 原始数据，2 MB 的整包限制会导致单张合法图片即触发本地误拦截。
    - 类似地，图片预算原先也错误借用了 Kimi 的 1.5 MB 预算，导致合法图片被静默替换成了占位文本。
  - **修复方案**：
    - **独立上限**：将请求体上限调整为 MiniMax 自有的 `DEFAULT_MAX_MESSAGE_BODY_BYTES`（64 MB），并支持环境变量 `DSH_MINIMAX_CODE_MAX_BODY_BYTES` 自定义覆盖；
    - **放宽图片预算**：将单图预算调整为本线路自有的 `DEFAULT_MAX_REQUEST_IMAGE_BYTES`（16 MB），装得下 10 MB 单图并留足余量，支持 `DSH_MINIMAX_CODE_MAX_IMAGE_BYTES` 覆盖；
    - **横向审计**：对全仓库 7 条线路的请求体和图片预算进行了严格审计，明确各线路均根据对应网关的真实属性独立定义，避免不合理的跨线路继承。
  - **测试**：新增 7 项映射层测试，验证 >2 MB 真实请求体正常通过，失控请求依然被拦截。

- **[Claude / Kimi] 提示缓存时长（TTL）支持自定义配置（5 分钟 / 1 小时）**
  - **Claude 线路**：
    - 官方 Claude Code 订阅用户在额度内支持 **1 小时** 提示缓存 TTL（超出后降为 5 分钟）。此前插件仅发送默认 5 分钟的 `{ type: 'ephemeral' }`，未能享受到官方的 4 倍缓存窗口。
    - 现默认按订阅身份发送 `ttl: '1h'`，并同步附加授权 Beta 头 `extended-cache-ttl-2025-04-11`。设置页支持切换“跟随官方 / 1 小时 / 5 分钟”。
  - **Kimi Code 线路**：
    - 对齐官方文档，OpenAI 兼容协议支持 `prompt_cache_options`，Anthropic 兼容协议支持顶层 `cache_control`；默认未配置时不发送任何缓存字段。
  - **测试**：新增 11 条缓存 TTL 单元测试，覆盖不同协议与档位校验。

- **[Codex] 跟进上游第三方接入规范（Beta 头、统一 Originator、实时目录与多轮续传）**
  - **补齐 Beta 标头**：出站请求统一携带 `openai-beta: responses=experimental`；
  - **统一 Originator**：收敛各端点的 Originator 标识为单一的 `CODEX_ORIGINATOR`（统一为 `opencode`），避免登录与不同端点识别产生割裂；
  - **实时模型目录**：接入 `GET /backend-api/codex/models` 动态加载，支持 15 分钟单飞缓存与本地磁盘快照持久化，新模型发布无需频繁更新插件代码；未知模型保守回落，不臆造虚假能力；
  - **多轮提示续传**：支持发送 `prompt_cache_key` 并回传响应头 `x-codex-turn-state`，提升服务端前缀缓存命中与多轮对话续接效率；本地维护 LRU 缓存避免内存无界增长。
  - **测试**：新增 19 条测试，覆盖 Wire 标头、Originator 一致性、实时目录与状态回传。

- **[号池架构] 修复所有订阅线路共享号池的读-改-写竞态**
  - **根本原因**：此前各线路对号池的读写未实现跨异步操作的严格锁保护，当多并发请求触发 Token 刷新或设置更新时，后提交的事务容易覆盖先提交的新 Token、账号及冷却状态。
  - **重构要点**：
    - **严格原子事务**：账号增删、备注、主账号切换、冷却标记等操作均在统一锁内完成“读最新 -> 改 -> 写”闭环；
    - **非阻塞整池单飞**：令牌刷新采用按账号/凭据代际的独立单飞控制，网络 I/O 在锁外执行，避免死锁；
    - **条件写保护**：凭据写回严格比对发起时的版本代际，过时刷新结果直接丢弃，杜绝复活已删除账号或覆盖新登录凭据；
    - **落盘验证与记账解耦**：关键 Token 落盘后立即读回校验；最近使用时间等非关键记账失败不阻塞正常请求。
  - **测试**：新增并发冲突回归测试（`test/account-pool-concurrency.test.ts`）。

- **[Claude] 线路健壮性审计修复（综合 8 项）**
  - **账号重新登录写错存储**：修复“按账号重新登录”后将新凭据写入旧单账号文件而非号池行、导致死循环提示重新登录的问题；
  - **刷新令牌解析失败重发**：修复 HTTP 200 但响应体解析异常时重复重试消费型 Refresh Token 导致凭据失效的问题；
  - **登录轮询停滞**：修复卡片在轮询到 `exchanging` 瞬态时提前停止轮询的 Bug；
  - **空文本块防御**：对于纯图片的工具调用结果，自动填充 `(see attached image)` 占位文本，避免因空文本块被 API 拒绝；
  - **孤立代理项字符清洗**：工具输出按字节截断时若在 Emoji 中间断开，`JSON.stringify` 会产生未配对的代理项字符（`\uD83D`）；现统一清洗孤立代理项与 NUL 字符；
  - **403 权限错误误判**：上游返回无权限（如模型未包含在订阅中）时归类为 `PROVIDER_ERROR`，不再错误地将正常账号标记为失效踢出号池；
  - **模型目录分页**：请求模型列表时发送 `limit=1000`，避免默认每页 20 条导致可用模型截断；
  - **结束状态规范化**：`refusal` / `sensitive` 明确映射为错误，`model_context_window_exceeded` 映射为截断（`max-tokens`），杜绝误触发工具调用。

- **[Claude] 修复输出速度（TPS）与首字延迟（TTFT）统计虚高的问题**
  - **根本原因**：
    - DSH 统计 TPS 时将全部思考 Token 计入输出，且计算区间为“首个非空 Delta 到结束”。
    - 插件此前将全部 `thinking_delta` 缓冲到思考块结束才一次性发出，导致思考耗时被完全忽略，首字时钟直到回答阶段才开始计时，统计出的 TPS 达到正常值的 10 倍以上（如显示 1100 tok/s，实际仅 85 tok/s），且思考阶段界面无字白屏。
  - **修复方案**：
    - 思考块开始时即发出 `block-start`，每个 `thinking_delta` 到达时立即发出 `reasoning-delta`，实时流式更新；
    - 思考 Token 统计改用服务端下发的真实 `thinking_tokens` 计数，不再依赖“字符数/4”的粗暴估算。
  - **测试**：新增流式事件逐项断言，实测思考期间流式正常输出。

- **[Claude] 修复新账号使用 Claude Opus 5.5 提示词前缀变化后持续 400 报错**
  - **根本原因**：官方自 2026-08-31 起对 Opus 5.5 等模型强制执行思考前缀校验；一旦系统提示词、工具列表发生变动，必须在请求中显式携带 `block_binding: { prefix_mismatch_behavior: 'drop_block' }`，否则直接报 400。
  - **修复方案**：能力表中标记 `bindsThinkingToPrefix`，在 Adaptive 分支中为该类模型自动携带 `block_binding` 并附带 `anthropic-beta: thinking-binding-controls-2026-08-01` 授权标头。

- **[Claude] 支持 Claude Sonnet 5.5（`claude-sonnet-5-5`）**
  - **修复要点**：
    - 补齐本地能力表策展条目（1M 上下文、128K 输出上限、支持图片、不可关闭思考）；
    - 自动根据模型特征附加 `block_binding` 及相关 Beta 鉴权标头；
    - 申报默认 CLI 版本提升至 `2.1.285`（满足官方 >= 2.1.284 门槛）。

- **[Codex] 新增模型 GPT-6.1 Sol（`gpt-6.1-sol`）**
  - **模型规格**：1,050,000 上下文窗口、128,000 输出上限、支持图文输入；
  - **配置对齐**：归入 `gpt-6` 族 profile，默认思考档位 `medium`，支持 `low` 至 `max`（不支持 `none` / `minimal`）；默认加入可见模型列表。

- **[模型目录] 修复清空缓存后在途请求回写旧数据的竞态**
  - **修复方案**：为 `kimi-code` / `command-code` 模型目录缓存引入 `catalogCacheEpoch` 递增机制。清空缓存时递增 Epoch，在途的异步拉取请求若 Epoch 失配则放弃写入快照与恢复缓存，杜绝旧数据覆盖新状态。

- **[DSH 兼容] 跟进 DeepSeek Harness 0.2.0-rc.2**
  - 更新全部 `@deepseek-ai/dsh-*` 依赖的 peerDependencies 范围（追加 `|| ^0.2.0-rc.2`），更新基线并重新生成 package-lock.json；通过新旧基线多环境回归测试，无破坏性行为改动。

- **[MiniMax] 修复并发刷新导致的令牌失效与每小时频繁掉线**
  - **根本原因**：
    - Access Token 有效期仅 1 小时，续期窗口定在到期前 60 秒内。号池内部缺少并发单飞控制，用量轮询与模型请求容易在同一秒内同时触发刷新。
    - 输掉竞态的调用者收到 `invalid_grant`，导致错误地将正常账号标记为 `authStatus: expired` 永久失效，并在卡片上报“需要重新登录”。
  - **修复方案**：
    - **提前 5 分钟续期**：将刷新前置至到期前 5 分钟（`PRE_EXPIRY_REFRESH_MS`），避开临界失效窗口；
    - **全进程单飞锁**：引入以账号身份为键的单飞刷新注册表，所有并发调用共享同一次刷新事务；
    - **磁盘状态优先**：收到刷新失败时先重新读取磁盘凭据，若已由其他进程或单飞成功刷新，直接采纳新状态，不写入墓碑；
    - **账号行自我修复**：`healStaleAuthFailures` 在读取号池时自动比对并清除历史残留的错误失效标记；
    - **补齐重新登录按钮**：修复设置卡片上重新登录按钮在满足条件时未正确渲染的问题。
  - **测试**：新增 13 条抗并发争用测试（`test/minimax-code-token-contention.test.ts`）。

- **[思维保护] 新增推理坍缩守卫（Reasoning Collapse Guard）：死循环自动熔断与恢复**
  - **背景与现象**：长推理流可能退化为死循环重复短语（如 `Let me call. Go. Calling. Go.`），既不调用工具也不产出结论，一路消耗完上限（实测单会话烧掉 128,000 output tokens）。
  - **工作机制**：
    - **滑动窗口打分**：基于尾部字符的 n-gram 唯一率打分，坍缩流（重复度极高）得分高达 0.98，正常深思通常 <= 0.28，阈值设为 0.85，可在 1.5 KB 处迅速灵敏检测并中断；
    - **多级自愈恢复**：中断后在原会话中创建一条携带系统 Notice 形式的恢复消息，分三级恢复（首次静默续跑 -> 二次提示不要重蹈覆辙 -> 三次终止本轮退出）；
    - **安全无侵入**：接入 Harness 的 `llm/stream` waterfall 接缝（兼容 0.1.2-alpha.5 至最新版本），不改动请求上下文，不修改最大 Token 预算，默认开启且支持配置关闭。
  - **测试**：新增 29 条专项回归测试，通过真实归档坍缩样本与健康思考样本验证。

- **[MiniMax] 新增每日自动签到功能**
  - **功能简介**：自动领取官方桌面端“每日签到”积分（七日循环递增 400~2000 分）。
  - **技术实现**：
    - 完全复用本线路现有的 OAuth 凭据，对齐官方开源 CLI（`MiniMax-AI/minimax-code`）的签到网关与加密签名逻辑；
    - 国内区（`agent.minimaxi.com`）与国际区（`agent.minimax.io`）双区均支持；
    - 设置页增加“每日签到”卡片（支持开关、今日状态展示、连签天数统计与“立即签到”手动补签）；
    - 进程内定时调度，启动即签，每 10 分钟补检，幂等防重；状态落盘于 `minimax-code-checkin.json`。
  - **测试**：新增 22 项测试，覆盖双区端点、签名头算法比对、401 自动续签及跨天重置。

- **[DSH 兼容] 跟进 DeepSeek Harness 0.2.0-rc.1**
  - 更新 peerDependencies 基线，验证全量核心包源码与插槽契约兼容性；重新生成锁文件。

- **[MiniMax] 接入官方客户端用量与配额查询端点**
  - **端点对齐**：对齐官方 CLI 源码，接入 `/v1/api/openplatform/coding_plan/remains` 端点，自动探测并记忆国内/国际区网关；
  - **配额双窗口展示**：解析并独立展示 5 小时滚动窗口与每周窗口的剩余百分比、重置倒计时与使用量；
  - **诚实诊断与状态反馈**：若当前登录凭据受限于平台鉴权策略无法拉取用量，卡片如实提示“请在控制台或官方应用中查看”，杜绝模糊的“暂无数据”或错误归因。
  - **性能与防护**：状态接口轮询仅读取内存缓存，绝不在轮询时阻塞发网，避免卡顿；失败状态记忆 10~30 分钟。
  - **测试**：新增 17 条配额映射与缓存策略测试。

- **[MiniMax] 补齐与兄弟线路对等的号池与模型管理功能**
  - **供应商全局总开关**：关闭时立刻清空对外暴露的模型，彻底停用流量；
  - **模型自主勾选**：支持在设置网格中勾选/全选/取消特定模型，决定对话页可见列表；
  - **上下文窗口自定义覆盖**：每个已启用模型均可自定义容量（如 1M / 512K），支持一键恢复默认；
  - **默认思考深度配置**：支持设置全局默认思考等级，自动兼容模型固有支持范围；
  - **多账号池与桌面态导入**：支持多账号轮询/顺序耗尽调度；支持一键从本地 MiniMax Code 客户端只读导入凭据（桌面账号标记不可删除，续期自动原子回写）。

- **[MiniMax] 新增 MiniMax Code 编程订阅线路（PR #23 审计修复）**
  - **核心特性**：注册 `minimax-code` Provider，支持只读复用 MiniMax Code 桌面端凭据或通过 RFC 8628 设备码登录，请求走 Anthropic Messages 协议与 Bearer 鉴权。
  - **合并审计修复（10 项重要缺陷）**：
    - **① 消除 UI 文案串味**：解除错误的 `t` 函数全局注入，恢复独立的 i18n 字典，杜绝显示为字面键名或出现“使用 ChatGPT 登录”的错误文案；
    - **② 保护官方客户端登录态**：登出操作仅清除插件自有凭据，桌面端凭据标记为 `native: true` 禁止从插件侧撤销注销，防止误踢用户官方客户端；
    - **③ 规范路由挂载前缀**：纠正路由前缀为 `/minimax-code/api`，消除与其他线路的冲突；
    - **④ 修复 401 无法自愈**：遇到 401 时主动触发一次强制令牌续期并重试，自愈后恢复通信；
    - **⑤ 国际区凭据完整支持**：探测全部区域目录，并严格按凭据真实记录的区域决定 Host 端点；
    - **⑥ 消除明文备份凭据泄露隐患**：移除写回时复制出的 `.dsh-bak` 明文文件，改用纯原子重命名；
    - **⑦ 诊断信息安全脱敏**：将此前泄露真实 Token 前缀的报错改为输出 SHA-256 指纹截断；
    - **⑧ 修正虚假的多模态声明**：移除尚未具备解析器的 `video` 输入声明，仅声明实际支持的 `text` / `image`；
    - **⑨ 修复输出上限收敛空跑**：修复上下文夹取时未正确估算输入 Token 导致跳过收敛的缺陷；
    - **⑩ 优化性能**：移除无配额线路空转的 60 秒定时轮询，凭据读取操作合并为单次完成。
  - **测试**：新增 15 项审计回归测试，全量验证通过。

- **[团队协作] 适配 DSH Agent Teams：自适应协作与权限继承**
  - **根本原因**：Agent Teams bundle 在会话作用域内重载了同名的协调工具，顶替了内置的 `tool-subagent-control`，导致子代理回访异常；且 `spawn_teammate` 创建时不携带路由参数。
  - **修复方案**：
    - 将 `spawn_teammate` 纳入 `DEFAULT_SUBAGENT_INHERIT_TOOLS` 继承模式，继承 Lead 路由，防止被授权守卫硬性拒绝；
    - 优化 Preset 提示词，新增 R0.5 协作模式侦测及 R-T Teammate 协作规范，使模型能自适应普通子代理模式与 Agent Teams 协作模式。
  - **测试**：测试断言两种预设形态完全一致，继承权限判定准确。

- **[设置 / UI] 修复客户端样式表在 Fiber 热重载时偶发丢失**
  - **根本原因**：ChatGPT 样式表在卸载时执行 `element.remove()`，而在 Cordis Fiber 重启（如修改配置、HMR）时，新 Fiber 先运行看到旧标签返回空 Disposer，旧 Fiber 随后异步将标签从 DOM 彻底移除，导致样式表永久丢失。
  - **修复方案**：改为主样式表托管模式：标签归全局文档所有，存在则就地更新 `textContent`，Disposer 置为空操作，并在热更新时即时刷新 CSS 规则。

- **[Claude] 修复回复包含内容时 100% 失败报错（`must be losslessly JSON-serializable`）**
  - **问题现象**：每当模型输出文字、思考或工具调用时，整轮对话必定崩溃报错，提示 `Assistant stream chunk must be losslessly JSON-serializable`。
  - **根本原因**：
    - DSH 在会话日志落盘前会对流式 Chunk 进行严格无损 JSON 校验，遇到 `undefined`、非法数字、数组空洞等直接拒收整块消息。
    - 插件在 `mapper.ts` 中将文本块和工具调用的占位显式写为了 `state.replayBlocks[index] = undefined`，或解析参数失败时带入 `undefined`。
  - **修复方案**：
    - 将占位值从 `undefined` 修正为标准 JSON 合法值 `null`；
    - 新增 `jsonSafeValue()` 过滤管道，递归清洗非有限数字、-0、未定义字段及循环引用；
    - 类型系统收紧，将 `replayBlocks` 类型改为 `(Record<string, unknown> | null)[]`，在编译期杜绝 `undefined` 赋值。
  - **验证**：通过真实失败日志回放验证，7 种曾被拦截的流式形态全量测试通过。

- **[调度预设] 修复调度模式 R8 兜底状态卡死、不派发子代理的问题**
  - **根本原因**：
    - 调度模式在触发 R8 兜底（由主模型亲自执行）后，模型容易在对话历史中自我强化这一结论，导致即使当前任务已顺利结束，下一个新任务依然拒绝派发子代理。
  - **修复方案**：
    - **作用域限定**：明确 R8 兜底仅为**单任务级别**，绝非会话级状态；
    - **明确解除与恢复条件**：新任务开始时强制回到 R0 重新分诊，不得沿用兜底假定；触发条件收紧为“同一任务重派两次依然失败”；
    - **针对性解法**：对子代理上限超限（等待结算）和模型白名单拦截（显式指定模型）提供明确的修条件路径。
  - **验证**：Preset 与代码声明通过逐字节一致性校验及反模式拦截断言。

- **[Claude] 修复提示缓存命中率为 0（每次请求均全额计费）**
  - **根本原因**：Anthropic 提示缓存需要请求中携带 `cache_control` 断点，此前适配器虽然实现了标记能力但默认置为 `false`，导致从不发出断点，服务端无法命中缓存。
  - **修复方案**：
    - **默认开启缓存**：改为 Opt-out 机制，默认开启缓存；
    - **精准标记核心断点**：在符合 4 个断点上限的前提下，固定标记三处最关键的位置：System 块末尾、**最后一条 User 消息的最后一个块**（多轮历史复用核心）、最后一个工具定义；
    - **规范标记时机**：在合并连续消息之后进行最终标记，保证断点位置稳定，前缀无动态漂移。
  - **验证**：独立断言请求体断点分布，验证多轮历史复用断点正确生成。

- **[Claude] 修复 Claude Opus 5.5 因上报版本过旧被拒（`claude_code_version_too_old`）**
  - **报错信息**：`Claude Code 2.1.251 does not support this model; version 2.1.280 or newer is required.`
  - **根本原因**：插件向服务端硬编码申报的版本号为 `2.1.251`，而 Opus 5.5 要求客户端版本 >= `2.1.280`。
  - **修复方案**：
    - 申报版本更新为真实已发布的 `2.1.283`（后续推进至 2.1.285）；
    - 能力表引入 `minCliVersion` 门槛字段，发请求前在本地进行预检拦截，版本不满足时给出清晰的可操作提示，不再盲目向服务端发包；
    - 新增自动化测试守卫，确保全表所有模型的版本门槛均严格 <= 当前默认申报版本。

- **[Kimi] 修复设置卡片定期误报 `rejected the stored credential (401)`**
  - **根本原因**：
    - Access Token 有效期仅 900 秒（15 分钟），而前端卡片查询用量时直接携带了号池中已过期的 Access Token，导致上游返回 401 并被误判为“凭据被拒绝”；
    - 单账号镜像文件与号池同时刷新同一枚单次有效的 Refresh Token，引发跨路径轮换冲突，造成账号被误标为失效。
  - **修复方案**：
    - **号池接入实时凭据获取**：卡片用量查询改走号池的 `getFreshCredential()`，在临期前自动续期；
    - **401 强制刷新自愈**：收到 401 时主动发起一次强制续期并重试，只有二次 401 才判定为失效；
    - **解除镜像刷新耦合**：模型目录加载改用号池的活跃凭据，不再触碰单凭据镜像文件，消除竞态。
  - **测试**：新增 9 项凭据自愈与目录加载解耦测试。

- **[Claude] 移除「合规告知 + 确认门禁」限制**
  - **背景与改动**：
    - 彻底移除设置卡片顶部的显式确认告知框、`/claude/api/consent` 路由及主机侧 403 门禁，路由改为无条件自动注册；
    - 兼容用户磁盘已有的 `consent` 历史配置字段，不影响旧配置正常读取；
    - 保持条款风险的客观陈述，使用户开箱即用体验更加顺畅。

- **[Claude] 新增模型 Claude Opus 5.5（`claude-opus-5-5`）**
  - **规格说明**：1M 上下文、128K 输出上限、支持图片输入、思考档位支持 `low` 至 `max`；
  - **特性适配**：
    - 官方不支持关闭思考（显式关闭或设置 budget 均报 400），能力表标记为不可关闭思考；
    - 默认思考档位为 `medium`（避免被静默提升为 `high` 造成额外额度开销）。

- **[架构演进] Claude (订阅) 线路正式上线，替代原 GLM 线路**
  - **变更概述**：移除 `zhipu-coding-plan` Provider，新增 `claude-subscription` Provider，支持以 Claude Pro / Max 订阅的 OAuth 登录态直连 Anthropic Messages 接口（无需 API Key、不按量计费）；设置页相应标签替换为 Claude。
  - **核心架构实现**：
    - **OAuth 认证与安全**：对齐 Claude Code 官方身份块，采用独立随机生成的 PKCE Verifier 与 State，规避敏感参数泄露风险；
    - **思考模式分级处理**：严格支持 `mid-convo`（携带前缀绑定）、`adaptive`、`budget` 及 `none` 四类思考形态；
    - **多轮会话回放**：保留带签名的思考块（Thinking Signature）原样回放，剔除无签名残缺块，保障多轮工具调用稳定；
    - **账号管理与号池**：以稳定的内部 ID 作为路由键，支持多账号轮询与自动重试；支持只读收编本机 Claude Code 的已有登录凭据（快照模式，永不跨进程抢刷）；
    - **额度与用量监控**：双轨兼容已用百分比与统一限流响应头换算，卡片清晰展示用量进度与重置倒计时。

- **[DSH 兼容] 修复启动时报 `fiber state 5` 导致 web 模块未激活警告（[#18](https://github.com/Aa728848/dsh-chatgpt-subscription/issues/18)）**
  - **根本原因**：在具备透明代理/系统代理的环境下，插件在注册 Provider 后立即同步修改了 `web` 配置，导致 `web` 模块触发热重载（卸载中状态，即 Fiber State 5），与宿主 profile 合成审计产生启动时序竞态。
  - **修复方案**：将首次 Provider 状态同步推迟一个宏任务（`setTimeout(applyWebProviders, 0)`），确保其落在宿主审计之后，消除误报警告。

- **[DSH 兼容] 支持 DeepSeek Harness 0.2.0-rc.2 / 0.1.7-rc.2**
  - 对齐多项 Harness 核心组件更新，平滑兼容会话中途变更工具声明、模型选择器硬门槛校验及依赖生态演进。

- **[发布规范] 修复 npm `latest` 发布标签锁定问题**
  - 修正 `package.json` 中固定的 `publishConfig.tag`，确保稳定版本发布时默认进入 `latest` 分发通道，预发布版本显式通过 `--tag alpha` 发布。

- **[测试套件] 修复 Windows 环境下 DPAPI 超时与测试假失败**
  - 将 `vitest.config.ts` 的单测超时时间从 15s 放宽至 60s，并将最大并行 Worker 数限制为 4，彻底解决因子进程高并发争用导致的超时及跨用例 Mock 污染问题，实现全量测试稳定通过。

- **[模型配置] 模型上下文窗口跟随启用开关，并支持单行/批量恢复默认**
  - **按需展示**：上下文窗口配置仅展示当前已勾选启用的模型，未勾选时不产生冗余输入框；
  - **覆盖全量模型**：ChatGPT 标签页放开全部目录模型的上下文覆盖能力；
  - **恢复默认支持**：支持传入 `null` 删除特定模型的覆盖配置以恢复目录默认值；设置页提供单行“恢复默认”及全页“全部恢复默认”便捷操作。

## 0.8.0-alpha.0 - 2026-09-23

- **[发布说明] 0.8.0-alpha.0 预发布**：0.8.0 正式版定稿前作为预发布分发，仅发布至 npm `alpha` 标签，不影响 `latest` 默认安装。

- **[Codex] 新增模型 GPT-6 Sol 与 GPT-6 Luna（`gpt-6-sol`、`gpt-6-luna`）**
  - **规格支持**：支持文本 + 图片输入，默认思考档位 `medium`，订阅侧上下文上限 872K；
  - **族群 Profile 重构**：将 Astra 专属配置泛化为 `gpt-6` 族群共享 Profile，统一处理思考档位（收敛 `none` / `minimal` 至 `low`）；
  - **配置与输出上限**：默认有效上下文提至 384K，输出上限按模型区分（GPT-6 系列提至 128,000，老模型维持 32,768）。

- **[DSH 兼容] 深度适配 DeepSeek Harness 0.1.7-alpha.1（三处破坏性重写）**
  - **会话消息模型适配**：0.1.7 将工具结果改为一等的 `role: "tool"` 消息。新增 `llm-compat.ts` 作为双向兼容垫片，出站前自动归一化，既有 5 条线路的 Mapper 逻辑无缝保持兼容；
  - **设置 API 重构**：0.1.7 废弃 `settings.register`，改为从插件配置动态生成表单。新增 `file-preferences.ts` 支持将设置落盘至独立文件，并无缝自动迁移老用户的 `settings.yaml` 配置；
  - **Agent Preset 运行时注册**：适配 0.1.7 改用包声明行的机制，动态注册 `dispatch` 编排预设，避免老版本加载崩溃。

- **[社区 PR 合并与优化] 合并 PR #12、#14、#15 并修补潜在缺陷**
  - **#12**：macOS 钥匙串在载荷包含本地化字符时安全解码十六进制字节；
  - **#14**：偏好设置 Store 在无 `register` 环境下优雅回退至文件持久化并从文件水合，解决重启后模型开关重置的问题；
  - **#15**：合并多项通用功能优化与稳定性增强。

- **[Kimi Code] 优化模型选择器打开卡顿问题（从 800+ ms 降至 0 ms）**
  - **根本原因**：`loadProviderModels()` 在读取 30 分钟目录缓存之前调用了 `ensureAccessToken()`，而在 Windows 下读取 DPAPI 需要频繁 `spawn("powershell.exe")`。选择器构建时遍历每个模型调用，导致重复启动子进程阻塞主线程。
  - **修复方案**：将 Token 获取逻辑后置至缓存未命中的真实请求分支，命中内存缓存时直接零延迟返回。

- **[调度预设] 修复 0.1.6 环境下 Dispatch 预设挂载失败**
  - 兼容 Harness 0.1.6 对 Workflow 引擎的包名变更（`@deepseek-ai/dsh-workflow-ptc`），补齐多级 Node 依赖寻址。

- **[ChatGPT] 修复对话中执行网页搜索报凭据缺失的问题**
  - 拆分“号池取号”与“服务取凭据”逻辑，确保未被选入模型对话轮换的活跃账号依然能为 `codex-search` 提供合法的只读凭据。

## 0.5.0 - 2026-09-20

- **[号池架构] 全面支持多账号管理与轮换调度（覆盖全部四条线路）**
  - **共享号池内核（`account-pool.ts`）**：引入系统安全存储（DPAPI / Keychain / Secret Service），支持顺序耗尽（Sequential Drain）、轮询调度（Round-Robin）与粘性会话（Sticky Session）三种策略，提供 429 智能冷却与自动接力；
  - **多供应商覆盖**：将 Antigravity 的号池能力推广至 ChatGPT、Command Code 与 Kimi Code；
  - **容错增强**：最后使用时间记账等非关键写失败改为 Best-effort，杜绝因本地记账异常阻断正常取号。

## 0.3.9 - 2026-09-19

- **[多模态] 修复工具结果内嵌图像无法传递给模型的问题（PR #7）**
  - **根本原因**：三条线路此前仅检查消息顶层 Content，导致截图类工具结果内部嵌套的图像块在模型侧全部丢失，模型无法感知图片并容易产生幻觉。
  - **修复方案**：
    - 递归遍历 `tool-result` 中的图像附件；
    - Anthropic 协议支持块数组回传原生图片；OpenAI 协议在连续 Tool 消息段末追加包含 `image_url` 的 User 消息；Gemini 协议通过 `inlineData` 混合并入；
    - 读取失败时优雅降级为明确的 `[image unavailable: ...]` 占位文本。
- **[Antigravity / Kimi] 提示词优化与工具 Schema $ref 展开**：在系统提示词后置注入进度规则；递归内联工具参数的本地 `$ref` 引用。
- **[供应商管理] 支持自由停用供应商与清空模型列表（Issue #8）**：增加“启用此供应商”总开关，支持彻底清空模型以隐藏 Provider，不再挤占界面空间。
- **[Antigravity] 多账号池与双重调度策略上线**：支持管理多个 Google 账号，支持顺序耗尽与基于 LRU 的轮询调度，支持 429 自动冷却换号。

## 0.3.6 - 2026-09-17

- **[调度预设] 随包分发 Dispatch Agent Preset**：内置基于 PTC 模式的复杂任务编排预设（复杂度分诊、任务拆解与子代理指派）；子代理委派强制显式指定 Provider + Model。
- **[网络与代理] 修复透明代理（Fake-IP）环境下 `web_fetch` 失败问题**：
  - 自动识别并接管 Fake-IP（`198.18.0.0/15`）解析，由插件抓取 Provider 自行经由代理发送请求，避免被内置地址过滤硬性拦截；
  - 引入地址安全策略（`fetch-address-policy.ts`），防范私网穿透风险。
- **[多模态] Kimi Code 打通端到端视频输入**：支持视频媒体附件识别与解析，并在超限时采用最旧优先降级策略。
- **[Antigravity] 修复用户上传图片静默丢弃问题（Issue #5）**：正确将图片附件接入 Gemini `inlineData` 报文，杜绝模型回答“未收到图片”；引入 12 MiB 单次请求图片体积上限保护。
- **[Harness 兼容] 开发与测试基线升级至 DSH 0.1.5-rc.2**，重排模型能力展示表格。

## 0.2.15 - 2026-09-11

- 移除对 `@deepseek-ai/dsh-llm` 的冲突模块类型增强；
- 移除 Mapper 中不可达的 `file` 块处理；
- 移除未启用的智能体团队混合模型规则；
- 修复 Antigravity 新账号开通在候选端点全部失败时静默返回成功的缺陷；
- 修复登出时在途配额请求可能回写旧缓存的竞态问题。

## 0.2.14 - 2026-09-10

- 优化 Antigravity 配额自动刷新机制，对齐官方 2.8.0 规范；
- 完善代理探测逻辑，支持 `.env` 兜底识别。

## 0.2.13 - 2026-09-10

- 优化 Antigravity 开通与配额接口，增强网络容错与多平台适配。

## 0.2.12 - 2026-09-10

- Antigravity 登录对齐官方 2.8.0 User-Agent 格式，新增免费层资格校验与开通 LRO 轮询；
- 状态接口按 2 分钟 TTL 自动拉取配额，支持并发去重；
- 依赖版本区间扩展支持 DSH `^0.1.3` 至 `^0.1.5`。

## 0.2.10 - 2026-09-06

- 修复 Antigravity 模型元数据校验失败导致 Provider 整体消失的问题（安全兜底 `defaultEffort`，解决 `gemini-3.1-pro` 触发异常导致选择器丢失的问题，Issue #4）。

## 0.2.9 - 2026-09-06

- 修复在官方 DSH 0.1.2-rc.1 上启动因缺少 `CallId` 导出抛出语法错误的问题（采用 `toToolCallId` 动态兼容垫片，Issue #4）；
- 修复搜索与抓取来源切换在重载时未能正确生效的问题；
- Codex 订阅新增 `gpt-6-astra` 模型，支持 `low` 至 `max` 思考档位；提供独立上下文容量设置。

## 0.1.28 - 2026-08-28

- 新增支持 1.5x 倍速快速模式（Fast Mode / Priority Service Tier），请求注入 `service_tier: 'priority'`；
- 修复偏好设置更新白名单校验，持久化保存快速模式开关。

## 0.1.21 - 2026-08-22

- 适配 DSH `0.1.1-rc.2` 的新循环机制，适配器显式实现 `prepareCall`；
- 全量提升依赖版本至 `^0.1.1-rc.2`，增强无 BOM 的 UTF-8 编码与完整性检查。

## 0.1.20 - 2026-08-22

- 新增独立的子代理全局设置页，支持配置模型、思考深度与上下文预算；
- 支持限制子代理最大嵌套深度（0–3）与并发活动数量；
- 新增 GPT-5.6 系列有效上下文窗口配置（默认 272K，最高 1M）。

## 0.1.12 - 2026-08-20

- 适配 DSH `0.1.0-rc.8`，升级依赖生态与客户端插槽声明。
