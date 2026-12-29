---
name: dsh-harness-upgrade
description: Use when the DSH harness this plugin supports moves to a new release (a new `@deepseek-ai/dsh*` version, an update to the local harness checkout, or a report that something broke on a newer harness), and whenever adding or changing one of this plugin's compatibility seams.
---

# Keeping this plugin working across DSH generations

This plugin ships **one code base for every supported harness generation**
(0.2.1-alpha.5 through 0.4.1-alpha.1 today; npm baseline `0.4.0-rc.2`, `0.4.1-alpha.1`
supported via peer union and structural probes). Users are
spread across `latest` / `next` / `alpha`, so a new harness release never licenses
dropping an old one: every breaking change gets bridged at a boundary, and both
generations keep passing tests. This skill is the procedure, the seams, and the
traps. Per-release records live beside it in `references/`.

## 1. Establish the truth before reading code

Three different "versions" disagree, and the disagreements are where time is lost:

- **What npm publishes** — `npm view @deepseek-ai/dsh dist-tags` (`latest`, `next`,
  `alpha`). Most users run `latest`, and it is often several releases behind
  `alpha`. The plugin's peer range must cover every generation users run; the
  `devDependencies` pin names the one the suite is built and tested against.
- **What the local harness checkout is** — `git -C C:\Users\A\Documents\deepseek-harness tag --sort=-creatordate | head`
  and `git -C … log --oneline -1`. Release tags are `dsh-v<version>`; `git diff
  dsh-v<old>..dsh-v<new>` is the authoritative delta. Read files at a tag with
  `git show <tag>:<path>`; the checkout's working tree may hold other work.
- **What a machine actually executes** — `dsh --version`, and check whether the
  profile symlinks the harness source instead of installing it:
  `ls -la ~/.dsh/profiles/<name>/node_modules/@deepseek-ai/`. A symlinked package
  runs its **`lib/` build**, which is stale after a `git pull`, so a runtime
  report and the source at the tag can both be true. Verify a claim against the
  published artifact when it matters:
  `npm pack @deepseek-ai/<pkg>@<version>` then grep the extracted `lib/`.

## 2. The seams this plugin owns

Bridge at the narrowest boundary and leave the provider code alone; that is what
keeps generations comparable. Each seam has one file:

| Seam | File | Invariant |
|---|---|---|
| Conversation model | `src/host/common/llm-compat.ts` | The harness request is normalized **once** at the adapter boundary (`responses-client.stream`, each provider's `offloadOldestRequest*` call). Mappers, tests, and fixtures read the canonical vocabulary — the pre-0.1.7 spelling — so mapper logic never forks per generation. On ≥0.2.3 (PR #6941), multi-`TextBlock` `system/message` blocks join with `\n\n`, only leading contiguous `system` messages enter the cached system head (`leadingSystemEndIndex`), and mid-conversation incremental `system` messages stay in-place (native `developer`/`system` or `<system-reminder>` user message). |
| Settings | `src/host/common/settings-compat.ts`, `file-preferences.ts`, `legacy-preferences.ts`, `src/host/providers/codex-chatgpt/preferences.ts` | `settings.register` when the harness still offers it (≤0.1.6); otherwise a plugin-owned JSON document under `$DSH_HOME/storages`, seeded once from the section earlier releases wrote into the harness settings document. Provider stores hydrate from their own model files. |
| Agent presets | `src/host/runtime/presets/agent-preset.ts`, `src/host/runtime/presets/preset-sync.ts`, `src/host/runtime/presets/{direct,reverse}-persona.ts` | Runtime registration when the harness ships the declaration-row package (`@deepseek-ai/dsh-agent-preset`) and an `agentPresets` service; the `$DSH_HOME/.agent-presets` copy below that. Covers all **4 bundled presets** (`dispatch`, `reverse`, `direct`, `swarm`); every edit must keep `presets/<id>/agent.cordis.yml` and the TypeScript mirror byte-aligned and respect the persona budget caps in `.dsh/skills/maintain-runtime-and-presets/SKILL.md`. On ≥0.2.1 (when `@deepseek-ai/dsh-working-directory` resolves), `resolveDispatchPreset` strips `persona.config.suffix` (`Your working directory is {{cwd}}.`) because the `cwd` prompt variable was replaced by the `working-directory` section. When `@deepseek-ai/dsh-tool-subagent-control/list-agents` no longer resolves, `resolveDispatchPreset` omits that standalone row because the main control entry registers the tool; older exports keep it. **Never** a static declaration row in `cordis.patch.yml` (see traps). Before runtime registration, probe DSH's `configEditor.entries()/remove()` and delete profile-inserted legacy rows whose id starts `preset-` and whose package/config id belongs to a bundled or retired plugin preset; serialize this once per registry so the old definition is disposed before `agentPresets.register()` retries in the same startup. |
| Web search provider | `src/host/infra/network/search-provider-switcher.ts` | Unwraps `fiber.config.searchProvider` whether it is a plain string (≤0.2.1-rc.1) or a Cordis `Volatile<string>` wrapper (≥0.2.1-rc.2), preventing unnecessary forced fiber reloads on hot updates. |
| Client services | `src/client/index.tsx` (`export const inject`), `package.json` `dsh.client.inject` | Cordis resolves a service method's own `this.ctx` through a shadow that points back at the **service's** fiber, so a caller declares only what *it* reads — not what the callee reads. Check `packages/client/*/src/client/index.ts` in the harness for the current first-party spelling. |
| Bundle loader & web client discovery | `cordis.patch.yml`, `package.json` `exports`, `src/launcher.ts` | Keep the main loader row on the exact package name, never a subpath: DSH's `dsh-client-modules` filters rows with `exactPackageSpecifier()` before reading `dsh.client`, so `@scope/name/plugin` silently drops the entire browser bundle. Point the package root export at the stable launcher for restart-staged updates, retain `./plugin` as an old-install alias, and expose the old host API separately. |
| Provenance and names | `src/host/providers/codex-chatgpt/codex-images.ts`, `src/host/providers/kimi-code/video-tool.ts`, `src/host/runtime/presets/preset-sync.ts` | Message source kinds are merge-extensible: declare your own (`declare module '@deepseek-ai/dsh-llm/types'` → `MessageSourceMap`, kind `dsh-chatgpt-subscription`) instead of relying on a catch-all. Package renames are reconciled by probing resolution (`import.meta.resolve`), never by hard-coding a harness version. |
| Host transport | `src/host/common/webserver-compat.ts`, `src/host/common/idle-watchdog.ts` | Use the running WebServer's origin API when present, preserve the legacy loopback fallback otherwise, and never await an abandoned stream generator's queued cleanup after its deadline has already settled. |
| Cache warmup and retrieval projection | `src/host/runtime/cache-warmup/install.ts`, `projection.ts`, `retrieval-intent.ts`, `result-tool.ts`, `deferred-batch-pruner.ts` | Pre-history large-output `ref://` projection (`cacheWarmupAllProviders`, default `true`) covers all provider lines; explicit navigation retrieval projection and waiting warmup follow `prompt-cache-policy.ts` / `cache-liveness.ts`. `cache_warmup_result` also hosts `action: "checkpoint"` without adding a new top-level tool. `PostToolDecision` content/value is a mutually exclusive union: original log paths never rewrite `value`; retrieval/PTC may replace it only after a preview actually exists, otherwise return the original decision. PTC wraps Read in `run_code` with a canonical JSON envelope, so handle both that shape and `run_code` itself. Skip reminder-only `user/message` records and runtime context before classifying the latest real user intent. Never rewrite history mid-warm-cache or issue proactive warmup requests on unknown/short TTLs. See `references/cache-warmup-retrieval.md`. |
| Compaction ceiling & cache liveness | `src/host/runtime/compaction-gate.ts`, `src/host/runtime/compaction/pressure.ts`, `src/host/common/cache-liveness.ts`, `src/host/runtime/compact-after-turn/index.ts`, `src/host/runtime/compaction-route/` | `resolveDshCompactionCeiling`, `dshPressureThreshold`, and `pressureBudgetForStep` mirror DSH `compaction-basic` across generations: legacy (`≤0.3.0-rc.5` / `0.4.0-alpha.1`, no numeric `minSummaryTokens`) uses `floor(min(window * 0.8, window - reservedCompletion - 65536))`; `0.4.0-alpha.2+` (numeric `minSummaryTokens` detected by `pressurePolicyOf`) uses `floor(min(window * 0.9, window - 32768))` without deducting output reservation (`retainTail: false` yields `retain = 0`; `retainTail: true` with `retainRatio` still scales `window - reserved`). `pressurePolicyOf` always writes `deductsOutputReservation` explicitly; when the host policy cannot be read, the gate uses the current-generation defaults so meters cannot silently regress to the legacy ceiling. `compaction-policy-guard` raises MiniMax's `headroomTokens` floor to `max(32768, minSummaryRoomTokens(engineMinSummaryTokens))` and clamps Kimi's `minSummaryTokens` only when the engine's global minimum exceeds `headroomTokens`'s fitted output cap. Dual-signal cache liveness (official TTL + observed cache hit rate) coordinates warm-cache compaction route skipping, waiting cache warmup (all effective TTL > 5 min lines), one-shot idle pre-expiry compaction watchdog, and cold-window lossless `deferred-batch-pruner` (excluding thinking-signature-protected lines). |
| Workspace files (`WorkspaceLocation`) | `src/client/providers/minimax-code/workspace-files-compat.ts`, `src/client/providers/minimax-code/video-slots.ts`, `src/client/providers/minimax-code/video-workspace.ts`, `src/client/index.tsx` | Bridges `remote.workspaceFiles.readBytes` and `list` between `≤0.4.0-alpha.1` (`string` path, plus `≤0.1.6` `readAll`) and `≥0.4.0-alpha.2` (`WorkspaceLocation = { path, hostId? }` with absolute paths, PR #10893). Reads `sessions` safely via `ctx.get('sessions')` (`executionWorkingDirectory` / `workingDirectoryHost` / `workingDirectory` / `sessions.list`), caches protocol mode per service in a `WeakMap`, and retries once only on thrown errors or `gateway/bad-request` — never on `workspace-file/too-large`, `not-found`, or `host-not-authorized`. |
| Runtime meter, polling guard & context inspector | `src/host/runtime/meter/`, `src/host/runtime/context-pressure.ts`, `src/host/runtime/guards/polling-loop-guard.ts`, `src/index.ts` (`/context-breakdown`) | Tail-only single-line `[METER]` feedback and empty-polling reminders preserve the frozen system/tool prefix while observing `session/event`, `agent/pre-step`, and `tools/post-execute`. Runtime meter, default anchor estimates, and V4.1 Flash anchors prefer `sessionProjections.getProjections(session, ['contextPressure'])` (`projectedTokens ?? pressureTokens` plus that view's `contextWindow`) over local usage/text estimates; the projection updates through compaction and every committed surface change, while hosts without it retain the fallback. Context breakdown route reads live session summaries via dual-generation `sessions.list()` / `sessions.get()` probes. On `0.4.0-alpha.1` it also surfaces `compaction/summary` `omittedSeqs` (sorted/deduped over the full array for `omittedCount`, stored preview capped at `MAX_CONTEXT_OMITTED_STORED`; client appends `…` whenever `omittedCount > omittedSeqs.length` even for a single `1–256` range) and `toolResultLimits` (read backwards from the tail because `compaction/summary` precedes `compaction/end`), and `requestId`/`traceId` from one real record's `assistant/message`/`assistant/attempt` embedded `stream` `finish` chunk (top-level on success, `reason.failure` on error/aborted) or `turn/end` `reason.error` — never mixed across requests, never read from headers or newly persisted. Older events lacking fields omit the DTO fields and the client keeps the old view. |
| Code Mode execution-scoped sandbox escalation | `src/entries/codemode.ts`, `src/host/runtime/codemode/transport.ts` | `0.4.0-alpha.1` added `sandboxPolicy.registerExecutionMode(token, mode)` and `SandboxPolicyRequest.parent` (absent on `0.3.0-rc.5` and earlier, whose `tool-bash`/`tool-fs` resolve `{ session }` only). Inheritance is available **only** when BOTH `registerExecutionMode` exists AND nested dispatch actually forwards `parent.token` (root pipeline with `prepare`/`dispatch`/`complete` — `executeToolBatch` and bare `tools.execute` fallbacks do not). `runAuthority` awaits pipeline module preload before setting `supportsExecutionModeScope`; transport also requires `exec.token !== undefined` for `scopedModes`. `runAuthority` returns session standing `sandboxPolicy` (for `trackRun` cancellation); when effective `callPolicy.mode` differs from session standing mode, register once on `exec.token` and release in outer `finally` **after** `lane.drain()`. Inner schema `omitSandboxParameters` (local canonical mirror of `ESCALATION_SCHEMA_FIELDS` compared with `isDeepStrictEqual` — keep byte-sync with `@deepseek-ai/dsh-sandbox` on bumps; never strip non-canonical same-name business params) applies only when `runtime.sandboxMode !== undefined` AND inheritance is available, on `resolveCatalog`, post-authority `catalogScope` snapshot, and `code_tools_*` read getters. Declaration carries both `environment: 'bound'` and `host: 'bound'`. On remote `exec.host`, local runtime keeps `standingPolicy` and `stateOwner` (`runtimePolicy`), while `exec.token` still gets `callPolicy`'s mode for remote child inheritance; remote local-sandbox denial uses upstream `remoteDenialGuidance` via `denialGuidanceFor(exec.host, ...)`; approval `reason`/`displayReason` name host/directory (`resolveEscalationHostTarget`, only when strictly wider + approver + agent exist; missing `execHosts` throws upstream-shaped `HOST_UNAVAILABLE`). Without interface or pipeline `parent` forwarding, no override, no extra `parent` resolve, full inner fields, and legacy `escalationGuidance` text. |
| No-answer queue resume (`sessionController.resumeQueue`) | `src/host/runtime/no-answer-resume/index.ts` (contrast `src/host/runtime/reasoning-collapse-guard/index.ts`) | `0.4.0-alpha.1` `sessionController.resumeQueue({ sessionId })` resolves a cold Agent if needed, runs `assertQueueMutable` (ownership fence), and calls `agent.wake()`, which wakes only already-pending inbox items without inserting a message and is a no-op on an empty inbox. Probe `ctx.get('sessionController').resumeQueue` per fire (never cache at install); call it **only** when `agent.inbox` provably has pending input (`hasPending` boolean or non-empty `nextTurn`/`nextStep`), and never manufacture a guidance prompt on that path. Keep legacy `steer` when the method is absent or inbox is empty. If `resumeQueue` rejects/throws or returns `accepted: false`, do **not** fall back to `steer` (would bypass the subagent ownership fence). Hold `state.pending` until the resume action settles and verify `!disposed` + session map identity before and after `whenIdle`. `reasoning-collapse-guard` `breakOff` intentionally stays on `steer` because it must deliver `RESUME_HINT`/`RESUME_HINT_STRICT` (and `resumeQueue` on empty inbox would leave a cancelled run dead). |
| Request metadata | `src/host/common/reasoning-efforts.ts`, `src/host/common/request-images.ts` | Resolved reasoning ladders are least-to-greatest without changing default-effort selection or settings display order; adapter image targets equal the mapper's actual request projection and emit both 0.2.3+ `maxBytes` and legacy `maxImageBytes`/`imageTargetBytes` (plus `maxPixels` when downscaled). |
| Wire and OAuth constants | `src/compat.ts` | Every backend and OAuth value that is not a public third-party contract lives here, so the whole wire surface is reviewable and rollbackable in one file. `CODEX_ORIGINATOR` and `OAUTH_ORIGINATOR` are deliberately ONE identity: the backend keys behaviour off it, and splitting it per endpoint gave a single account three unrelated failure signatures. Each subscription line's provider id and route prefix are re-exported from its frozen shared contract rather than restated here, and `PLUGIN_VERSION` is what `wire-auth.ts` sends as `user-agent`, so it must equal `package.json`'s version (a test asserts it). |
| Credential record seam | `src/host/common/credentials-compat.ts` | The record half of DSH's `ctx.credentials` is written as a local structural shape instead of a type-only import of `@deepseek-ai/dsh-credentials`, because that seam exists only from harness 0.2 while this one code base still installs on 0.1.2-alpha.5. A host carrying the seam satisfies the shape structurally and a host without it falls through to the next backend, so the three methods must keep the seam's own names and argument types, and `KEY_SEGMENT_PATTERN` is copied from the shipped builder rather than invented — a key the seam rejects fails the provider's activation on the next start. |
| Tool-call id brand | `src/host/common/brand-compat.ts` | `toToolCallId` reads the `ToolCallId` brander (or the older `CallId`) off the live `@deepseek-ai/dsh-llm` namespace at call time and falls back to identity, so every mapper still compiles and runs on a generation that ships no brander. The lookup must stay inside the function: a module-level read would freeze whichever generation loaded first and defeat the compatibility it exists for. |
| Forked preset services & cache guards | `src/entries/plan-mode.ts`, `src/entries/tool-result-pruner.ts`, `src/host/runtime/guards/plan-mode-cache-guard.ts`, `src/host/runtime/guards/tool-result-pruner-guard.ts`, `src/host/runtime/guards/ptc-sdk-cache-guard.ts`, `src/host/runtime/guards/compaction-policy-guard.ts` | The `dispatch` preset mounts **this package's** services (`@eddyskywalker/dsh-chatgpt-subscription/plan-mode`, `…/tool-result-pruner`), not the harness ones, because both harness services rebuild the provider's content-prefix cache. Each fork ships as its own subpath export (`./plan-mode`, `./tool-result-pruner`: `package.json` `exports` + `tsdown.config.ts` + `tsconfig.host.json`), so a preset row can name it on every supported generation without a harness package. The plan fork keeps the official behaviour and drops the rebuild: it registers **no** dynamic `plan:policy` system section and registers `exit_plan_mode` **unconditionally** (no `{ when }`), so neither the system prefix nor the tool table changes when Plan Mode is entered or left; the deployment's `section` goes out as a trailing user message instead. The pruner fork is byte-compatible with the official pruner (same marker, same `compaction/prune` shadow-price event, same `surfaceOp: { op: 'replace', startSeq, endSeq }` + `sourceEventSeqs`) except that it skips a provider list (default `['kimi-code']`) whole-session, because rewriting a historical tool result invalidates the provider's content-prefix cache from that point to the end of the conversation; it also mirrors `pruneContent(blocks, limits?)` per-call budgets (validated through `resolveConfig`, never mutating `this.config`) for newer `compaction-basic` summary shortening. The host-side guards extend both to the presets this package does **not** own and must never become a second implementation: each flattens a seam in place and restores exactly what it wrapped on `dispose()`. The plan-mode guard must be installed **before** the official plan-mode row registers its tool (the tool layer has no "edit one registered entry" API), so a late install may only warn; the pruner guard must find the instance in **both** `ctx.reflect.store` and `agent.ctx.get('toolResultPruner')`, because the preset isolates the pruner into its own realm and the host store does not see it. Two of the four guard seams are **not** extensions of those two forks: the PTC SDK cache guard freezes the `tools:sdk` system section (it wraps `tools.definitions(scope, toolSet)` so the step-level `toolSet` is ignored under the protected providers, and reuses the first non-empty `tools:sdk` text per session until the unfiltered tool set changes), and the compaction policy guard rewrites the compaction engine's `config.modelPolicies` (an explicit user policy still wins; then a frozen Kimi Code policy — `retainTokens: 8192`, `thresholdRatio: 0.85`, `headroomTokens: 32768`, `maxTokens: 32768` — adding `retainTail: true` on Kimi candidates only when `config.retainTail` is a boolean; wraps only one region entry for `rolling.region` — `compactRange` when present, otherwise `compactRegion` — and replaces the compaction instruction natively inside `summarize`). All four are installed **exactly once** on the host plane: `src/index.ts` gives each guard its own `ctx.effect` and disposes it when the plugin unloads, because a guard's idempotency is per install, not per context. The forked rows are `OPTIONALLY_ABSENT_PACKAGES` in `src/host/runtime/presets/preset-sync.ts`, and every forked row must exist in **both** copies of the preset (`src/host/runtime/presets/agent-preset.ts` and `presets/dispatch/agent.cordis.yml`) — one edit, two files, or the two sides teach different presets. |

## 3. Procedure for a new harness release

1. `git -C <harness> fetch --tags` and list the tags; pick the previous baseline
   (the version `devDependencies` pins) and the new target.
2. Enumerate what this plugin imports and diff only that surface:
   `grep -rhoE "from '@deepseek-ai/[^']+'" src | sort -u`, then
   `git diff dsh-v<old>..dsh-v<new> -- packages/<area>` per package, and read the
   changed declarations with `git show <tag>:<path>`.
3. Classify every finding: **type-only**, **behavioural** (the plugin keeps
   compiling but produces the wrong wire), or **fatal at boot** (the harness
   refuses to start — treat those as blockers and re-read them twice).
4. Bump the ranges: add the new prerelease **explicitly** to the peer union
   (`|| ^0.1.7-alpha.1` — caret ranges do not cross prerelease tuples), and point
   `devDependencies` at the new baseline.
5. Implement each bridge in its seam file, with the older generation's behaviour
   preserved by construction rather than by a version check.
6. Verify (section 4), record (section 5), then commit and push.

### 3a. The forked preset services and the cache guards

The dispatch preset no longer mounts the harness's plan-mode and tool-result-pruner
services, so **the harness delta that matters is not only in what this plugin
imports** — it is in what the forks copy. Every harness round must diff these four
upstream packages against the last baseline and answer one question per package:
did the official behaviour change in a way the fork has to copy, or in a way the
fork has to stop copying?

```bash
git -C <harness> diff dsh-v<old>..dsh-v<new> -- \
  packages/plan/plan-mode \
  packages/compaction/compaction-tool-result-pruner \
  packages/compaction/compaction-basic \
  packages/core/tools
```

| Upstream package | What the fork copies from it | What to check in the diff |
|---|---|---|
| `packages/plan/plan-mode` | the tool name `exit_plan_mode`, the plan projection key and state machine, the `plan:policy` section name, the `enter_plan_mode` tool result | A **new** dynamic `systemPrompt.section(...)` in the official service is a new prefix rebuild: the fork must not register it, and the plan-mode cache guard must strip it. A **new** `{ when }` on a tool is a second tool-table rebuild: the fork keeps registering `exit_plan_mode` unconditionally and the guard strips the conditional. A change to the plan projection's `stateVersion` is fatal at registration — `sessionProjections.register` refuses a mismatched version, so the fork registers 4 and retries once with the version the "already registered at stateVersion N" error names. |
| `packages/compaction/compaction-tool-result-pruner` | the prune marker, the config keys and their validation, the `compaction/prune` shadow-price event, the `surfaceOp: { op: 'replace', startSeq, endSeq }` replacement and `sourceEventSeqs` | The fork is byte-compatible on purpose, so a change to the marker text, to the `thresholdChars` / `headChars` / `tailChars` validation, to the event name, or to the `surfaceOp` shape must be mirrored in `src/entries/tool-result-pruner.ts` **and** in `test/runtime/tool-result-pruner.test.ts` — that test is the spec comparison, not a convenience. A new key must stay optional: an unknown key must still be rejected. Newer hosts also call `pruneContent(content, limits)` on the session's `toolResultPruner` from `compaction-basic` summary shortening, so the fork must keep the optional `limits` parameter validated through `resolveConfig` without changing `pruneSession` defaults. |
| `packages/compaction/compaction-basic` | the way it reaches the pruner, the default ceiling formula (`thresholdRatio` / `headroomTokens` / `reservedCompletionTokens`), and the budget keys the compaction policy guard rewrites | `compaction-basic` resolves the pruner with `ctx.get('toolResultPruner')` and treats a missing one as "skip the model-free pass" (`if (prune !== undefined)`, `?.`). If the lookup key, the call sites, or that fallback change, the preset's `isolate` list must follow: the pruner instance has to sit in the same realm as the compaction service, and a missing pruner must stay non-fatal. Also check whether DSH changed its default compaction ceiling formula (`floor(min(window * 0.8, window - reserved - 65536))`) or `reservedCompletionTokens` calculation: any change must be mirrored in `resolveDshCompactionCeiling` (`src/host/runtime/compaction-gate.ts`) so dual-watermark soft ratios never drift past DSH's hard ceiling. The compaction policy guard rewrites `config.modelPolicies` of that same service, so a change to the budget keys (`retainRatio`, `thresholdRatio`, `headroomTokens`, `retainTokens`, `maxTokens`, `retainTail`), to the `modelPolicies` shape, or to the `compactIfNeeded` / `compactPressure` / `compactRange` (newer funnel) / `compactRegion` (older funnel, delegates to `compactRange` where both exist) / `compact` / `summarize` entry points is a change the guard has to follow — an explicit user policy still has to win over the guard's frozen one. |
| `packages/core/tools` | the `ToolDefinition` contract the guards patch, and the `definitions(scope, toolSet)` signature the PTC SDK cache guard wraps | `when?: (context) => boolean \| Promise<boolean>` is what the plan-mode cache guard removes from `exit_plan_mode`. A change to the tool-registration signature, to the `when` contract, or to how the tool table is published invalidates that seam: the guard must keep finding the registration point, and a late install must warn instead of pretending to have flattened it. The PTC SDK cache guard needs the same package to keep `definitions(scope, toolSet)`: it ignores the step-level `toolSet` under the protected providers and caches the assembled `tools:sdk` section per session, so a rename or a signature change there is a rebuild the guard has to answer. |

The host-side guards (`src/host/runtime/guards/plan-mode-cache-guard.ts`,
`src/host/runtime/guards/tool-result-pruner-guard.ts`, `src/host/runtime/guards/ptc-sdk-cache-guard.ts`,
`src/host/runtime/guards/compaction-policy-guard.ts`) are the last line of defence, **not** the
implementation. Each one's own header is the authority on what it flattens, and
after every harness bump each must still satisfy three properties: it **changes
nothing** in the harness service it guards beyond the one seam it is responsible
for, it **restores exactly** what it wrapped (`dispose()`), and it is **idempotent
within one install** — a repeated scan or a repeated event must not stack a second
wrapper. Idempotency is *per install*, not *per context*: every guard keeps its own
`WeakSet`/`WeakMap`, so installing the same guard twice on one `ctx` **would**
stack a second wrapper (the plan-mode guard says so in its own header and leaves
the single-install rule to the caller). The host entry therefore installs each
guard **exactly once** — `src/index.ts` gives all four their own `ctx.effect` and
disposes them when the plugin unloads. A guard that starts re-implementing the
service it guards is a second implementation and a second place to drift.

#### 3a-1. Wrapping a Cordis `Service` method: prototype vs. proxy receiver

Every one of the four guards wraps a method **on a Cordis `Service`**, and Cordis
makes that trap easy to fall into. `ctx.get('tools')` hands back a **traceable
proxy** over the service instance, and that proxy's `get` trap binds the method to
the scope it was read from:

```ts
// cordis/src/utils.ts — createTraceable()
const desc = getPropertyDescriptor(target, prop)      // walks the prototype chain
const innerValue = desc.value                          // the RAW prototype method
return createShadowMethod(ctx, innerValue, receiver, shadow)
```

Two consequences decide whether a guard preserves scope:

1. **`tools.register` is not the method.** Reading it off the proxy returns a
   *bound* function whose `this` is the scope the read happened in (the **root**
   scope, for a host-plane guard). Capturing that and calling
   `original.call(tools, …)` forces **every** registration back into the root
   scope. `ToolsService.register` then resolves `scopeOf(this.ctx) === undefined`
   and writes into the **global** tool layer, so the second preset that
   registers the same tool name dies with
   `tool "list_subagent_models" is already registered (for a per-agent variant,
   register through that agent's agent.ctx instead)`.
2. **The raw method lives on the prototype.** `Object.getPrototypeOf(service)`
   gives `Service.prototype`, whose `register` is the unbound implementation.
   Wrapping *that* and calling `original.call(this, …)` forwards the **caller's**
   receiver, so `this.ctx` inside the service stays in the calling preset's or
   agent's scope (`childCtx`), and two child scopes can register the same tool
   name without colliding.

So every guard resolves its method target the same way:

- the method is an **own** property → the target is the instance (this is the
  plain mock object a unit test uses);
- the method lives on the **prototype** → the target is the prototype, the
  captured original is the **unbound** prototype method, and the wrapper calls
  `original.call(this, …)` with the caller's receiver — never the root proxy.

Two traps ride along with the prototype target:

- **A prototype is shared by every instance of that class.** The pruner and the
  compaction engine are provided **per preset realm**, so the same class has
  several instances in one process. Track "already patched" by **(holder, method
  name)**, not by instance, or the second instance stacks a second wrapper; and
  restore the prototype descriptor captured at first patch, not the one the
  second instance saw.
- **Never patch `Object.prototype` / `Function.prototype`.** A plain mock whose
  method sits on `Object.prototype` would otherwise get the wrapper written
  onto every object in the process.

Regression coverage for this rule is **real Cordis**, not mocks: build a
`class FakeToolsService extends Service` on a real `@deepseek-ai/cordis`
`Context`, install the guard on the root, then register the same tool name
through `childA.get('tools')` and `childB.get('tools')` and assert that the
`this.ctx` seen inside `register` is the **calling** scope, not the root, and
that the two registrations do not collide (`test/runtime/plan-mode-fork.test.ts` and
`test/runtime/kimi-cache-guards.test.ts`). A mock-only test cannot catch this: a plain
object has no scope, so the receiver never shows up.

The seam each guard owns, and what a harness bump has to keep answering:

| Guard | The one seam it flattens | What a bump must keep answering |
|---|---|---|
| `src/host/runtime/guards/plan-mode-cache-guard.ts` | the dynamic `plan:policy` and `plan:status` (≥0.2.3) system sections, `{ when }` on `exit_plan_mode` (≤0.2.3-alpha.2), and `tools.include(AgentToolRegistry)` (≥0.2.3-alpha.3) | does the official service still register those dynamic sections, is `plan:status` still the active/inactive signal once `plan:policy` stays non-empty, does `retire: true` stay ignored, and does it still disclose `exit_plan_mode` through `AgentToolRegistry` + `tools.include()` (or `{ when }` on older builds)? |
| `src/host/runtime/guards/team-policy-cache-guard.ts` | dynamic `team:policy` sections and `tools.include(AgentToolRegistry)` for the 4 `team_task_*` tools (≥0.2.3-alpha.3) | does `tool-agent-team` still expose `team_task_*` through `AgentToolRegistry` + `tools.include()`, and does flattening keep original `ToolDefinition` object identity intact? |
| `src/host/runtime/guards/timeline-cache-guard.ts` | dynamic `timeline_tasks` tool description changes (`tools.definitions` on ≤0.2.3-alpha.2; `system-prompt/assemble` freezing `assembly.tools` on ≥0.2.3-alpha.3) | never shallow-clone `tools.getAll()` definitions on ≥0.2.3-alpha.3 (breaks `ToolStep.declares()` identity checks and triggers `UNKNOWN_TOOL`); does `assembly.tools` still carry the rendered tool list? |
| `src/host/runtime/guards/tool-result-pruner-guard.ts` | the pruner instance's `pruneSession` | is the service still called `toolResultPruner`, and is it still reachable from `ctx.reflect.store` **and** from `agent.ctx.get('toolResultPruner')`? |
| `src/host/runtime/guards/ptc-sdk-cache-guard.ts` | `tools.definitions(scope, toolSet)` (≤0.2.3-alpha.2), `tools/change` epoch (≥0.2.3-alpha.3), and the `tools:sdk` system section | does the tool layer expose `definitions` or `tools/change`, and is the PTC section still named `tools:sdk`? |
| `src/host/runtime/guards/compaction-policy-guard.ts` | the compaction engine's `config.modelPolicies` (with `retainTail: true` on Kimi candidates when `config.retainTail` is boolean), `agent/pre-step.modelSelection` observation, `summarize`, and one region entry (`compactRange` if present, else `compactRegion`) | do the budget keys (`retainRatio`, `thresholdRatio`, `headroomTokens`, `retainTokens`, `maxTokens`, `retainTail`) still exist, is `modelPolicies` still resolved by a `find` over `provider`/`model`, and which single region method funnels pressure/overflow/manual compactions without being delegated into a second wrapped one? |

The compaction policy guard is the one guard that deliberately **rewrites** the
guarded service instead of only flattening a rebuild: it replaces the engine's
`config` with a frozen copy whose `modelPolicies` carries a custom `find` (an
explicit user policy wins, then a frozen Kimi Code policy — with `retainTail: true`
only when the engine's original `config.retainTail` is a boolean — then a probe over
the last observed model), and it wraps `compactIfNeeded` / `compactPressure` /
`compact` / `summarize` plus **at most one** region method (`compactRange` when
`resolveMethodTarget` finds it, otherwise `compactRegion`, and only when `rolling`
is configured) to observe the live provider/model, run `rolling.region` once per
compaction (never twice via `compactRegion` -> `compactRange` delegation), and
replace the compaction instruction natively. `dispose()` restores the original
`config` descriptor and the original methods.

The forked rows are the plugin's **own subpath exports**, so they belong to
`OPTIONALLY_ABSENT_PACKAGES` in `src/host/runtime/presets/preset-sync.ts`: a synced preset tree
outlives the plugin version that wrote it, and a stale row naming an export nothing
provides marks the whole preset broken — unselectable and uncopyable — instead of
losing one row. When a forked row is added or renamed, add it to that set in the
same change, and make the edit in **both** copies of the preset.

#### 3a-2. Cordis waterfall events: every listener must call and return `next()`

Four of the seams this plugin owns are **Cordis waterfall events**, not plain
`emit` events. A waterfall listener receives the payload **plus a trailing
`next()`**, and the waterfall's result is the **outermost listener's return
value**:

```ts
// packages/core/agent/src/runtime-types.ts
'agent/pre-step'(this: Scoped<Agent>, payload: {...}, next: () => Promise<PreStepDecision>): Promise<PreStepDecision>
'agent/request'(this: Scoped<Agent>, payload: {...}, next: () => Promise<LlmCallConfig>): Promise<LlmCallConfig>
'agent/request-finish'(this: Scoped<Agent>, payload: RequestFinishPayload, next: () => Promise<RequestFinishAction>): Promise<RequestFinishAction>
```

`system-prompt/assemble` is one as well. `0.4.0-alpha.1` (local source preview)
**replaces** `agent/request-error` with `agent/request-finish` (kept only on
older generations such as `0.3.0-rc.5`): `RequestFinishPayload` carries `config.provider`,
`reason.kind`, and `reason.failure` only on `reason.kind: 'error' | 'aborted'`.
`RequestFinishAction` is `{ kind: 'retry'; beforeResend?: () => Promise<void> } | undefined`;
its JSDoc explicitly allows an owning listener to return `{ kind: 'retry' }` **without**
calling `next()`, or to delegate via `next()`. Upstream `llm-retry` and
`compaction-basic` both migrated onto `agent/request-finish`, so any listener on it
that fails to delegate on non-owned paths silently disables their retries and
overflow recovery too.

A listener that does **not** call `next()` therefore does two things at once:
it vetoes every later listener (including the built-in default behaviour), and
it makes the waterfall resolve to that listener's own return value. A guard
that returns `undefined` there hands the agent loop `undefined`, and the loop
reads it directly:

```ts
// packages/core/agent-loop/src/agent.ts
const decision = await this.dispatch.waterfall('agent/pre-step', payload, () => Promise.resolve({ kind: 'enter', messages }))
if (decision.kind === 'reject') { ... }   // TypeError: Cannot read properties of undefined (reading 'kind')
```

That one line is the whole 0.48.2 hotfix: `agent/pre-step` crashed **every**
turn with `TypeError: Cannot read properties of undefined (reading 'kind')`
because two host-side guards subscribed to it for their side-effect scans and
never delegated.

**The invariant, for every waterfall listener in this plugin** (side-effect and
policy guards; a recovery listener that *owns* a retry is the deliberate exception
in rule 1, and still delegates on every non-recovery path):

1. **Call `next()` on every non-owned path.** A guard's side-effect work belongs inside
   `try { ... } catch {}` — the `catch` must not swallow the delegation. The
   delegation happens *after* the `try`, so a failing scan still delegates. A
   recovery listener (`tool-argument-recovery.ts`) may return `{ kind: 'retry' }`
   *without* `next()` only when it actually owns that retry (upstream
   `agent/request-finish` / `llm-retry` contract); every other path — including
   success finishes and an already-attempted step — must call and return `next()`.
2. **Return `next()`'s result.** A guard may transform the result (the
   plan-mode guard appends a tail message to `decision.messages`), but it must
   never swallow it, and it must never return `undefined` when `next()`
   returned a decision.
3. **Find `next` structurally.** It is the **last** argument and it is a
   function, so read it as
   `const next = args.length > 0 && typeof args[args.length - 1] === 'function' ? args[args.length - 1] as () => unknown : undefined`.
   A variadic listener must not confuse `next` for the payload: every
   structural probe here is `typeof value === 'object'`, which is false for a
   function, so `isRecord` / `readContext` / `observeFrom` already skip it.
4. **Handle the "no `next`" case.** An event dispatched without a trailing
   function (an older harness generation, or a test double) must not throw: the
   listener returns `undefined` in that case.

Every waterfall listener this plugin owns, and whether it delegates:

| Listener | Event | Delegates? |
|---|---|---|
| `src/host/runtime/guards/plan-mode-cache-guard.ts` — `onAssemble` | `system-prompt/assemble` | yes — awaits `next()`, then returns the result |
| `src/host/runtime/guards/plan-mode-cache-guard.ts` — `onPreStep` | `agent/pre-step` | yes — awaits `next()`, then returns the decision |
| `src/host/runtime/guards/ptc-sdk-cache-guard.ts` — `onAssemble` | `system-prompt/assemble` | yes — awaits `next()`, then returns the result |
| `src/host/runtime/guards/tool-result-pruner-guard.ts` — `handleAgentEvent` | `GUARDED_AGENT_EVENTS` (`agent/pre-step`, `agent/request`, `agent/request-error`, `agent/request-finish`) | yes — side-effect scan, then returns `next()` |
| `src/host/runtime/guards/compaction-policy-guard.ts` — `handleAgentEvent` | `GUARDED_AGENT_EVENTS` (`agent/pre-step`, `agent/request`, `agent/request-error`, `agent/request-finish`) | yes — side-effect scan, then returns `next()` |
| `src/host/providers/kimi-code/tool-argument-recovery.ts` — shared `handleRequest` | `agent/request-error`, `agent/request-finish` | yes on every non-recovery path (returns `next()`'s result); returns `{ kind: 'retry' }` without `next()` only when owning the one-per-step Kimi guard-code retry |
| `src/entries/plan-mode.ts` — `subscribePreStep` | `agent/pre-step` | yes — awaits `next()`, then returns the decision |
| `src/host/runtime/meter/index.ts` — `installRuntimeMeter` | `agent/pre-step`, `tools/post-execute` | yes — awaits `next()`, appends tail meter line when due, and returns the decision |
| `src/host/runtime/guards/polling-loop-guard.ts` — `installPollingLoopGuard` | `tools/post-execute` | yes — awaits `next()`, appends empty-polling reminder when triggered, and returns the decision |
| `src/host/runtime/cache-warmup/deferred-batch-pruner.ts` — `installDeferredBatchPruner` | `llm/stream` | yes — serializes cold-window lossless pruning inside the generator before `yield* next()` |

A harness bump must re-check this table: a **new** waterfall event, or an
event that *becomes* a waterfall, turns any listener this plugin adds for it
into the same trap. The regression tests live under the describe block
"瀑布事件的 next() 转交" in `test/runtime/tool-result-pruner.test.ts` and
`test/runtime/kimi-cache-guards.test.ts` (covering both `agent/request-error` and
`agent/request-finish`): they dispatch `(payload, next)` and assert
that the listener calls `next()` and returns its exact result — with
`agent.ctx` present, with `agent.ctx` absent, and with the scan throwing.
`test/providers/kimi-code/kimi-code-tool-argument-recovery.test.ts` pins both
event payloads, shared per-step budget, and `agent/request-finish` recovery.

### 3b. Optional leverage audit (present to the user before adopting)

In addition to breaking changes, check whether the new harness introduces capabilities that can strengthen **prefix-cache stability** or **model execution quality**, and present them as an opt-in checklist before implementing:

- **Prefix-cache levers**: `toolUpdate: 'in-history'` / `systemPromptUpdate: 'in-history'` on provider routes, tool-scope visibility gating & `retirement` notices on plugin system prompt sections (`cache-warmup`, `progress-updates`), new dynamic tool sources that need a cache guard, or **newly added DSH built-in official providers** (audit `DEFAULT_SKIP_PROVIDERS` in `src/entries/tool-result-pruner.ts` and TTL entries in `src/host/common/cache-liveness.ts`).
- **Model/runtime & preset levers**: new persisted `sessionProjections` (e.g., `todos` / `todoReminder.unfinishedTodos` feeding state anchors), new synthetic message `source.form` / `source.kind` values (verify `isRealUserMessage()` whitelist filtering in `retrieval-intent`, `observation-tagger`, and `observation-guard`), updated default retryable codes (`DEFAULT_RETRYABLE_CODES`), or new optional built-in preset tool rows (check all 4 presets + `preset-sync.ts` and follow `.dsh/skills/maintain-runtime-and-presets/SKILL.md` so personas stay within budget).

## 4. Verification recipe

New baseline, in the repo:

```bash
npx tsc -b --force --pretty false && npx tsc -p test/tsconfig.json --pretty false && npx tsc -p scripts/tsconfig.json --noEmit --pretty false
npm run check:models && npm run build && npx vitest run && npm ci --dry-run && npm pack --dry-run
```

`tsc -b` alone is not a check: it replays `lib/*.tsbuildinfo` and returns in
seconds on a stale build (3.2s on this repo, rc.2 round). **`--force` is the only
meaningful typecheck**, and it has to cover the shipped host + client code
(`-b`) and the test tree (`-p test/tsconfig.json`) separately.

`npm ci --dry-run` proves `package.json` and `package-lock.json` are in sync, which
is what CI's `npm ci` needs. `npm pack --dry-run` proves the published file set is
still intact. Moving a baseline usually needs the lockfile **regenerated**, not
incrementally updated — an rc.2-era `dsh-attachment` pins a sibling
`@deepseek-ai/dsh-brand` peer exactly, and `npm install` then dies with
`ERESOLVE` rather than moving that sibling.

Old generation, in a **clean room** — a downgraded tree does not reproduce a
generation's dependency closure and produces fake failures:

```bash
ROOM=/tmp/plugin-old && rm -rf $ROOM && mkdir -p $ROOM
cd <repo> && cp -r src test presets config assets locale lib widgets docs cordis.patch.yml package.json \
  tsconfig.json tsdown.config.ts vitest.config.ts README.md LICENSE $ROOM/
cd $ROOM
node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));\
for(const k of Object.keys(p.devDependencies)){if(k.startsWith('@deepseek-ai/dsh-')){\
p.devDependencies[k]='0.1.5-rc.1';p.peerDependencies[k]+=' || 0.1.5-rc.1'}}\
fs.writeFileSync('package.json',JSON.stringify(p,null,2))"
npm install --no-audit --no-fund      # never --legacy-peer-deps here
npx tsc -b --force --pretty false     # the shipped host + client code
npx vitest run
```

Keep the room outside the repository: Node resolution from a room under the repo can
silently fall through to the root `node_modules` and turn a missing old package into a
mixed-generation false positive. Pin every **reachable transitive DSH sibling** exactly
through `overrides` as well as the direct dependencies; npm's package metadata can
recursively enumerate that closure. Direct pins alone let later prereleases drift in
through caret peers. For 0.1.5-rc.1, the verified vendor closure is `cordis@4.0.2` and
`cordis-plugin-loader@1.0.3`; keep the room's dev/peer invariant when pinning vendors.
If the full run's only failure is a documented generation-bound import (currently the
PTC authorization test on 0.1.5), rerun with exactly that file excluded and record both
results rather than hiding the initial failure or contorting the test.

Run a **third** room for the previous baseline when the round claims "no
behavioural change": pinning the previous generation on the same source and
getting identical file/test counts is direct evidence, where "the suite passed"
alone is not. Pin it **exactly** — `^0.1.7-rc.1` still installs `0.1.7-rc.2`, so a
caret range silently duplicates the baseline room. Any manifest edit in a room
must keep the dev/peer invariant `test/infra/package-integrity.test.ts` enforces
(§6), and the room must keep every real runtime dependency: the clean-room copy
carries `lib/`, so pruning something like `mermaid` "because only a renderer test
uses it" makes `test/providers/codex-chatgpt/routes.test.ts` fail with a 404 that says nothing about the
plugin.

Record the detailed verification numbers from all three runs in `references/<harness-version>.md` (not in `docs/CHANGELOG.md`).

## 5. Recording a round

- **`docs/CHANGELOG.md` (user-facing, concise)**: add 1–3 brief, plain-language bullets under `## Unreleased` stating only what users notice (new compatibility, new capabilities, cache/stability gains). Never dump internal function/class names, package lists, or clean-room test counts into `docs/CHANGELOG.md` — GitHub Releases extract directly from it.
- **`references/<harness-version>.md` (engineering archive)**: copy `references/_template.md` and record the full harness evidence (file paths at the tag), the plugin files that bridge it, the three-generation verification numbers, and anything left unverified. The next upgrade starts by reading the newest file in `references/`.

## 6. Traps learned the hard way

- **`PostToolDecision` is a discriminated content/value union, not two optional fields.** Do not return both. Legacy cache-warmup paths reject every value-carrying decision; only explicit navigation retrieval/PTC may proceed, and if no preview is produced the original decision object must survive.
- **PTC hides nested tools inside `run_code`.** A Read result can be canonical JSON `{ path, offset, lines: [{ number, text }] }` with a structured `value`, not numbered plain text. Validate the complete envelope and increasing line numbers, and keep mixed JSON/source evidence verbatim.
- **The latest `user/message` is not necessarily the user's request.** DSH appends reminder-only records and runtime context. Skip those records and continue backward to the latest real text; returning false at the first empty reminder disables every projection.
- **Projection is not proactive cache creation.** Do not add an extra model request: it spends quota and cannot cache tool results that have not happened. The first real request creates the prefix; projection reduces only later suffixes.
- **Budget fixes must not erase required evidence.** File outlines keep only top-level declarations, paths are optional, and contracts/mixed evidence remain verbatim. Indented locals once produced 27 declarations and a guaranteed `verbatim-budget` fallback.
- **Linked runtime artifacts need their own verification.** A linked profile runs `lib/index.js`, so a new unit test does not prove the running Host loaded it. Rebuild, reload Host for schema/host changes, and refresh the client for bundle changes.
- **A static preset declaration row is fatal.** Harness ≤0.1.6 has no
  `@deepseek-ai/dsh-agent-preset`, and `assertEntriesLoaded`
  (`packages/boot/app-boot/src/index.ts`) throws when any non-disabled entry has no
  fiber — the harness would refuse to start for most users. YAML cannot be made
  conditional on the running generation, so registration is runtime work.
- **Prerelease ranges do not cross tuples.** `^0.1.6-alpha.1` covers `0.1.6-*` but
  not `0.1.7-alpha.1`; every new prerelease family needs its own `||` clause.
- **`npm install` will not move the baseline** while the installed version still
  satisfies the union range. Pin `devDependencies` to the new generation, or the
  suite silently keeps testing the old one.
- **`--legacy-peer-deps` skips peer dependencies**, which shows up later as a
  "Cannot find package" crash inside a *harness* package (`@deepseek-ai/dsh-scope`
  from `dsh-tools`). Never use it in a clean room.
- **Test fixtures built with harness factories are generation-bound.**
  `createToolResultMessage` returns the 0.1.7 `role: "tool"` message on 0.1.7 but
  the legacy `tool-result` block on 0.1.5, so a bridge test that uses it passes on
  one generation and fails on the other. Write the wire shape literally in bridge
  tests.
- **A generation-bound test file is acceptable; a broken seam is not.** One test
  imports a package that only exists from 0.1.7 (`dsh-ptc-runtime`) and cannot load
  in an old clean room — that is a dev-only limitation worth naming, not a reason to
  contort the test.
- **Trust a fix only after reproducing its cause.** A community PR claimed a
  client `inject` root cause; a probe with the real Cordis (sibling fibers, the
  service's own `static inject`) showed callers need only what they read, so the
  patch was harmless but was not the fix. Probe rather than reason from the stack
  trace, and say which of the two the change actually is.
- **`tsc -b` without `--force` is not a check.** It replays `lib/*.tsbuildinfo`
  and returns in seconds on a build made against the previous generation, so a
  baseline bump can look green without ever compiling against the new types. The
  rc.2 round hit this: `npm run typecheck` finished in 3.2s, and the forced run
  was the only real one.
- **The dev/peer invariant is machine-enforced, not a convention.**
  `test/infra/package-integrity.test.ts` splits each peer range on `||` and asserts
  every `devDependencies` range appears in it **verbatim**. Bumping
  `devDependencies` without adding the matching `||` clause to the peer union
  fails the suite — so that clause is required, even when the previous clause
  already covers the new version semantically.
- **A clean room must pin exactly and must not prune runtime dependencies.**
  `^0.1.7-rc.1` installs `0.1.7-rc.2`, so a "previous baseline" room built from a
  caret range is a duplicate of the baseline room and its agreeing numbers prove
  nothing. And since the room carries `lib/`, deleting a real runtime dependency
  (e.g. `mermaid`) to speed the install makes `test/providers/codex-chatgpt/routes.test.ts` fail with a
  404 — a script artifact that reads exactly like a plugin regression.
- **Old generations are the requirement, not the fallback.** Anyone reading a diff
  that "simplifies" a mapper by assuming the new shape has broken the plugin for
  most users.
- **Never bundle `@deepseek-ai/dsh-ptc-runtime` in `tsdown.config.ts`.** `dsh-ptc-runtime-node` validates `PtcImage` and `PtcInspectableValue` using `instanceof` against the host realm's classes; bundling a copy breaks identity checks silently at runtime.
- **On ≥0.2.3, `SystemPrompt` injects `sessionProjections`.** Any test mounting the real `SystemPrompt` service must first mount `@deepseek-ai/dsh-session-projection` via a variable dynamic `import(pkg)` so `<0.2.3` clean-room typechecks do not fail on the absent package.
- **A hand-written message literal is a latent session bug, not a compat shortcut.**
  DSH validates every admitted message in `session.append` via
  `assertMessageEventShape` (`packages/core/session/src/index.ts`): a missing
  `id` throws `lacks an identified message`, a missing `source` throws
  `has invalid source`, and a wrong role throws. A literal
  `{ role: 'user', content }` therefore fails at the first steer. The guard
  shipped that literal behind a comment claiming it avoided a generation-bound
  factory — but `createUserMessage` has existed since 0.1.2-alpha.5, so the
  constraint was misread: the factory is the only thing that satisfies BOTH
  requirements at once. Always build messages with the factory plus this
  package's own `PLUGIN_MESSAGE_SOURCE_KIND`.
  Two traps make this expensive when it happens: (1) the throw is synchronous
  inside `session.append`, so a steer issued after a `cancel` aborts the turn
  the user is already waiting on, and (2) a shape-only assertion passes
  forever. Assert against the real boundary (`adoptSessionEvent`) — and verify
  the new test **fails** when the fix is reverted, or it is not a regression test.
- **Never bare-read uninjected properties on a Cordis `Context` proxy.** Cordis
  throws `cannot get property "<name>" without inject` synchronously even behind
  optional chaining (`ctx?.loader`), which broke both `dispatch_ledger` (#144,
  `allowedRoutes`) and `src/entries/codemode.ts` (v0.91.1, `ctx.loader` /
  `root.loader`). Always read optional host services through `ctx.get(name)`
  inside a `try/catch` helper (`safeProp` / `safeReadProp`).
- **Never shallow-clone `ToolDefinition` objects returned by `tools.getAll()`.**
  Starting in 0.2.3-alpha.3, `ToolStep.declares()` checks tool declarations by
  object identity (`===`). Cloning a `ToolDefinition` to freeze its description
  breaks execution with `UNKNOWN_TOOL`; freeze descriptions on `assembly.tools`
  inside `system-prompt/assemble` instead, and return original references from
  `tools.include` wrappers.
- **Use a positive real-user whitelist (`isRealUserMessage`) instead of only excluding `form === 'notice'`.**
  From 0.2.3-alpha.3, DSH injects `todo-reminder` and `runtime-context` user
  messages with `form: 'snapshot'`. Guards or intent classifiers that only skip
  `notice` treat snapshots as new user turns and prematurely reset runaway or
  read-only spin counters.
- **Use npm exclusively in this repository.** CI runs `npm ci` against
  `package-lock.json`. Never run `pnpm` inside the repo root (it leaves behind
  untracked `pnpm-lock.yaml` / `pnpm-workspace.yaml` files).

## 7. Current state

- `0.4.0-alpha.2` compatibility round (tag `dsh-v0.4.0-alpha.2` / `22f5e5ba5fe4990824a6d5101e75d752763d9ac0`, npm baseline maintained at `0.3.0-rc.5`, `engines.dsh` unchanged at `>=0.2.1-alpha.5 <0.4.1-0`): appended `|| ^0.4.0-alpha.2` on all 21 active DSH peers and `4.2.2-alpha.4`/`1.2.2-alpha.4`/`3.20.2-alpha.4` (exact + caret) on the 3 vendor peers; regenerated `package-lock.json` cleanly (520 entries, 0 `link`/`file:`, 63 `dsh-*` at `0.3.0-rc.5`). Bridged two breaking harness deltas: (1) `compaction-basic` `0.4.0-alpha.2` pressure formula (`floor(min(W * 0.9, W - 32768))`, no output-reservation deduction, numeric `minSummaryTokens` check) in `compaction-gate.ts`, `pressure.ts`, `rolling-compaction.ts`, and `compaction-policy-guard.ts` (MiniMax `headroomTokens` floor `max(32768, minSummaryRoomTokens)` + conditional Kimi `minSummaryTokens` clamp; legacy engines unchanged); (2) `remote.workspaceFiles` explicit absolute `WorkspaceLocation` (`{ path, hostId? }`) in new `workspace-files-compat.ts`, wired into `video-slots.ts`, `video-workspace.ts`, and `src/client/index.tsx` (`WeakMap` mode cache, fallback retry only on thrown/`gateway/bad-request`, never on domain errors like `workspace-file/too-large`). Audited all 14 `v0.4.0-alpha.2` upgrade guides plus new `v0.4.0-alpha.1` guides — no other bridge required. Three-generation verification (all forced typechecks + `npm run build` 0 error): main npm `0.3.0-rc.5` (`check:models`, `npm ci --dry-run`, `npm pack --dry-run` 2353 files / 5.4 MB / 21.9 MB) and exact `0.3.0-rc.4` clean room both pass **734 passed | 3 skipped (737) files, 11282 passed | 15 skipped (11297) tests, 0 failed** (94.99s and 90.71s); exact `0.4.0-alpha.2` npm clean room (70 overrides, 63 `dsh-*` at `0.4.0-alpha.2`, vendor `4.2.2-alpha.4`/`1.2.2-alpha.4`/`3.20.2-alpha.4`) passed **732 passed | 2 failed | 3 skipped (737)** on the full run (the 2 failures were the expected clean-room vendor dev-pin check in `package-integrity.test.ts:122` and `rolling-compaction.test.ts:408` MiniMax 220K prefix cap dropping from 3 to 2 nodes -> `shadowedSeqs` 18), and after syncing the exact `rolling-compaction.test.ts` assertion all three environments passed **53/53** (`tsc -p test/tsconfig.json` 0 error). Both clean rooms were deleted; live `0.4.0-alpha.2` Host browser smoke still pending. Full evidence in `references/0.4.0-alpha.2.md`.
- `0.4.0-alpha.1` optional-enhancements follow-up round (code + offline tests + docs complete, **no manifest or lockfile change**, `engines.dsh` still `>=0.2.1-alpha.5 <0.4.1-0`, npm baseline still `0.3.0-rc.5`): adopted three formerly-unadopted Alpha seams via structural capability probes — Code Mode tree-wide escalation inheritance (`sandboxPolicy.registerExecutionMode` + `parent.token`, released after `lane.drain()`, legacy per-child approval when absent, tool guidance text switched by capability), `sessionController.resumeQueue({ sessionId })` for `no-answer-resume` only when `agent.inbox` has pending work and never manufacturing a prompt on that path (legacy `steer` when interface missing/queue empty, never `steer` after `resumeQueue` failure; `reasoning-collapse-guard` `breakOff` deliberately kept on `steer` for `RESUME_HINT`), and `/context-breakdown` + Context Inspector display of `compaction/summary` `omittedSeqs`/`toolResultLimits` and real `requestId`/`traceId` from `assistant/message`/`assistant/attempt` embedded finish chunks and `turn/end` `reason.error` (never mixed across requests, never read from headers, zh/en/ru). After the independent-review fixes in `references/0.4.0-alpha.1.md` §9.5 (inner schema canonical omission + pipeline `parent` gating, remote `exec.host` local-policy/`stateOwner` isolation + `remoteDenialGuidance` + host-named approval, full `omittedCount` + truncation ellipsis), verification on main npm `0.3.0-rc.5` repo: `npx tsc -b --force --pretty false`, `npx tsc -p test/tsconfig.json --pretty false`, `npx tsc -p scripts/tsconfig.json --noEmit --pretty false` (all 0 error) and `npm run build` pass; full `npm test -- --reporter=dot` is **726 passed | 3 skipped (729) files, 11029 passed | 15 skipped (11044) tests, 0 failed** (80.50s; earlier pre-review-fix main run was 725/11017 plus `npm run typecheck`, `check:models`, `pack --dry-run` 2343 files). Also post-fix exact `0.3.0-rc.4` clean room re-check passed both forced typechecks and 6 focused Code Mode/context test files (**6 passed, 119 passed, 0 failed**, room deleted). Pre-review-fix two-clean-room full suites (`rc.4` and Alpha linked) also passed with **725 passed | 3 skipped (728) files, 11017 passed | 15 skipped (11032) tests, 0 failed** each (80.23s and 83.72s) — they ran before §9.5 review fixes and were not re-run as full suites afterwards. Also smoke-tested read-only against the real Alpha `SandboxPolicyService` `lib/` (`registerExecutionMode`/`resolve` parent precedence + end-to-end `apply` through real `tools.execute`: 1 approval, child modes `workspace-write`, overrides map empty afterwards). Three-generation check (main npm `rc.5` result kept from previous run; two clean rooms built outside repo and deleted afterwards): exact `0.3.0-rc.4` clean room (fresh `npm install` without `--legacy-peer-deps`, 63 installed `dsh-*` all exact `0.3.0-rc.4`, 67 DSH `overrides` + 3 vendor pins, lock 520 entries / 0 `link`/`file:`, vendor `4.2.1`/`1.2.1`/`3.20.1`, peer/dev verbatim invariant kept) and local `0.4.0-alpha.1` linked-SDK clean room (`npm ci` bootstrap then **473** local workspace `@deepseek-ai/*` packages linked via junction, unchanged manifest, `npm run build` passes in the linked room) both pass `npx tsc -b --force --pretty false`, `npx tsc -p test/tsconfig.json --pretty false` (plus scripts tsconfig) and full `npx vitest run --reporter=dot` with **identical counts to main `rc.5`**: **725 passed | 3 skipped (728) files, 11017 passed | 15 skipped (11032) tests, 0 failed** (80.23s and 83.72s). All 473 junctions unlinked individually before recursive room deletion; `deepseek-harness` untouched and clean. Live DSH Host browser verification still pending; full evidence and online checkpoints in `references/0.4.0-alpha.1.md` §9.4.
- Default npm baseline: **0.3.0-rc.5** (`^0.3.0-rc.5` in all 26 non-retired `@deepseek-ai/dsh-*` `devDependencies`; `engines.dsh` `>=0.2.1-alpha.5 <0.4.1-0`; DSH peers keep `0.2.1-alpha.5`..`^0.3.0-rc.4` and append `^0.3.0-rc.5` on overlapping peers plus `^0.4.0-alpha.1` on all 21 peers that carry `^0.3.0-rc.4`; retired `dsh-tool-executor-native` peer unchanged). Vendor `devDependencies` stay Cordis `4.2.1` / Loader `1.2.1` / Schemastery `3.20.1`, with peers adding `4.2.2-alpha.1 || ^4.2.2-alpha.1`, `1.2.2-alpha.1 || ^1.2.2-alpha.1`, `3.20.2-alpha.1 || ^3.20.2-alpha.1`. Target local source preview: **`0.4.0-alpha.1`** at local commit `c6539ebc8944965a06ebcc78df817f79feaea9fb` (release commit `207635ecfcc4178cd6cfc45fec4884c304d8d708`, **no `dsh-v0.4.0-alpha.1` tag**, **not published on npm** — npm `latest` `0.3.0-rc.4`, `next` `0.3.0-rc.5`, `alpha` `0.3.0-alpha.1`). Forced host/client/test/scripts typechecks, `npm run check:models`, `npm ci` and `npm ci --dry-run`, `npm run build` and `npm pack --dry-run` (**2339 files / 5.3 MB**, `21.6 MB` unpacked) all pass on `0.3.0-rc.5`. All three environments reach identical full-suite Vitest results with **0 failed**: **722 passed | 3 skipped (725)** files and **10976 passed | 15 skipped (10991)** tests on (1) npm `0.3.0-rc.5` main repo, (2) exact `0.3.0-rc.4` clean room (`dsh-subscription-rc4-c6539`), and (3) local `0.4.0-alpha.1` linked-SDK clean room (`dsh-subscription-alpha-c6539`, local `c6539ebc894` 469 packages linked, pi-ai `1.11.0` 18-entry snapshot read by the Claude fidelity lock); forced typechecks pass on all three. Still unverified: live DSH Host restart and real-credential requests (see `references/0.4.0-alpha.1.md` §6.2). Details in `references/0.4.0-alpha.1.md`.
- `references/0.4.0-alpha.1.md` covers the local `0.4.0-alpha.1` preview (`c6539ebc894`): `agent/request-error` replaced by `agent/request-finish` (dual-subscribed in Kimi tool-argument recovery with local action types and shared per-step budget, added to `GUARDED_AGENT_EVENTS`), `compaction-basic` `compactRange` funnel + `compactRegion` delegation (wrap only one region entry, `retainTail: true` on Kimi candidates only when `config.retainTail` is boolean), pruner `pruneContent(blocks, limits?)` (`d5833967c9b`) mirrored through `resolveConfig`, the follow-up pi-ai `1.11.0` snapshot (`anthropic.json` 16 -> 18 entries) sync that moved Claude 5.6 (`claude-opus-5-6`, `claude-sonnet-5-6`) out of `LOCALLY_CURATED_MODEL_IDS` into snapshot-transcribed `mid-convo` (`claude` subscription only, `claude-api` untouched), and the Alpha clean-room fixture/contract sync in `rolling-compaction.test.ts` (`surfaceTokens`/`fileRequestText`/`model.current` mock fields, pressure vs summary `resolveModelInfo` accounting, non-recursive `compactRange` verification, answered-tail retention) and `agent-preset.test.ts` (legacy preset sync uses `resolvesFromHere`, not `installDispatchPreset`'s stub). npm `0.3.0-rc.5` does **not** contain those harness deltas, so it is the default npm baseline while peer/engines ranges reach `0.4.0-alpha.1`.
- Previous npm baseline round: **0.3.0-rc.4** (`^0.3.0-rc.4` in `devDependencies`, `peerDependencies` covering `0.2.1-alpha.5` through `^0.3.0-rc.4`, with optional peers `@deepseek-ai/dsh-session-store`, `@deepseek-ai/dsh-tool-registry-native`, and `@deepseek-ai/dsh-tool-executor-native`, Cordis `4.2.1`, Loader `1.2.1`, Schemastery `3.20.1`, and `react@^18.2.0 || ^19.0.0`), aligned with local `dsh-v0.3.0-rc.4` (`22a53e17f6b4c38096bfa655da76c46f2f9887b3`). Forced host/client/test/scripts typecheck, build, lockfile (`npm ci --dry-run`) and package checks pass (`npm pack --dry-run`: **2168 files / 4.9 MB**, `20.1 MB` unpacked). The `0.3.0-rc.4` baseline reaches **667 passed | 3 skipped (670)** files and **10330 passed | 15 skipped (10345)** tests; the exact `0.3.0-rc.3` clean room reaches the same file count and **10327 passed | 15 skipped (10342)** tests, all with **0 failed**. Details are recorded in `references/0.3.0-rc.4.md`.
- `references/0.3.0-rc.4.md` covers `0.3.0-rc.4`: imported and forked packages need no code bridge, the official Bash execution and terminal-card additions require no adoption, vendor versions stay on Cordis `4.2.1` / Loader `1.2.1` / Schemastery `3.20.1`, and both `0.3.0-rc.4` and the exact `0.3.0-rc.3` clean room produced identical test counts.
- `references/0.3.0-rc.3.md` covers `0.3.0-rc.3`: optional native-tool allowlists and working-directory visibility preserve existing behavior by default, forked/guarded upstreams need no code bridge, and the official Chat, blocking-question and Computer Use additions require no adoption. Vendor versions move to Cordis `4.2.1` / Loader `1.2.1` / Schemastery `3.20.1`, with identical new/old-generation test counts.
- `references/0.3.0-rc.2.md` covers `0.3.0-rc.2`: imported and forked packages had only two comment-link edits relative to `0.3.0-rc.1`, so the round was manifest-only; `plugins.item.control` and `pluginNavigation.openItem` were audited and not adopted, vendor versions stayed on Cordis `4.2.0` / Loader `1.2.0` / Schemastery `3.20.0`, and both `0.3.0-rc.2` and the exact `0.3.0-rc.1` clean room produced identical test counts.
- `references/0.3.0-rc.1.md` covers `0.3.0-rc.1`: imported and forked packages were source-identical to `0.3.0-alpha.1`, so the round was manifest-only; the additive Session-panel activity action slot and subagent sidebar row action were audited but not adopted, and the vendor promotion to Cordis `4.2.0` / Loader `1.2.0` / Schemastery `3.20.0` is recorded with identical new/old-generation test counts.
- `references/0.3.0-alpha.1.md` covers `0.3.0-alpha.1`: dual-generation `environment` / `host` tool declarations and parent propagation, `sessionData` state registration and service-bound test data, `sessionActivities` / `sessionPanelActivities` registration with new item text and statuses, unchanged four-preset behavior, and identical new/old-generation verification results.
- Tested baseline retained for the previous round: **0.3.0-rc.3** (`181d6850ad`).
- What 0.1.7 changed, and how each was bridged: `references/0.1.7-alpha.1.md` — the
  two fatal-at-boot rewrites (conversation model, settings API). `references/0.1.7-rc.1.md`
  covers the rc.1 delta: **no behavioural change was needed**, the only seam touched
  is `tool.call.toolview`'s new stage union, and that file also records the
  `dsh-client-ui-chat` type blind spot that hides this seam from `tsc`.
  `references/0.1.7-rc.2.md` covers rc.2: again **no behavioural change needed**, and
  this time with the identical-outcome rc.1 room as evidence. Its live items are two
  changes that are deliberately **not** bridged — the harness now projects new
  `tool-addition`/`tool-removal` blocks per route (`projectToolUpdates` strips them
  for a route that declares no `toolUpdate`, which is every route here), and GUI
  model selection now requires catalog membership (`modelAvailable` in
  `session-controller`, which makes an offline model change fail on the three routes
  whose catalog is remote). Two new capabilities exist and are unadopted:
  `toolUpdate` and the `shell.quota-notice` / `ACCOUNT_QUOTA` surface.
  `references/0.2.0-rc.1.md` covers 0.2.0-rc.1: **no behavioural change needed**
  despite the major-looking version — every imported package is a version bump or an
  internal/additive delta, both slot contracts are byte-identical across the tags,
  and the identical-outcome rc.2 room is the evidence.
  `references/0.2.0-rc.2.md` covers 0.2.0-rc.2: **no behavioural change needed** —
  additive `ask_user_question` timed mode and question row/record types,
  `ui-model-selection` fuzzy search and provider ordering, and internal performance
  memoizations; the identical-outcome 0.2.0-rc.1 clean room is the evidence.
  `references/0.2.1-alpha.5.md` covers 0.2.1-alpha.5: WebServer origin and
  optional-port bridging, detached idle cleanup, least-to-greatest reasoning
  metadata, exact adapter image targets (including old-store `maxPixels`), lazy
  tool arguments, and the PTC test-fixture requirements. It also records the
  stable-vendor peer-closure choice, the old-generation GLM type bridge, and the
  capabilities deliberately left unadopted.
  `references/0.2.1-rc.2.md` covers 0.2.1-rc.1 and 0.2.1-rc.2: `resolveDispatchPreset`
  strips `persona.config.suffix` (`Your working directory is {{cwd}}.`) on ≥0.2.1
  where `@deepseek-ai/dsh-working-directory` replaces the `cwd` template variable,
  `SearchProviderSwitcher` unwraps `Volatile<string>` on `fiber.config.searchProvider`
  introduced in 0.2.1-rc.2, and the Claude model catalog aligns with `pi-ai@1.1.0`.
  `references/0.2.1-rc.3.md` covers rc.3: Conversation View and right-guide pin/More
  customization is additive and needs no runtime bridge. It also records the old-generation
  structural type fixes for volatile config, command contributions, and config forms, the
  exact transitive clean-room closure, and the real npm-rc.3 host/client smoke. A follow-up
  bridges the removed `dsh-tool-subagent-control/list-agents` export in `resolveDispatchPreset`,
  with two failing-first regression cases and a real dispatch-session creation. A final
  evidence review also resolves the `pi-ai@1.3.0` Claude baseline: Opus 5 accepts disabled
  thinking at high or below, Sonnet 4.5 uses its standard 200k window, and the final full
  suite is **4651 passed / 8 skipped / 0 failed**.
  `references/0.2.2-alpha.3.md` covers the standalone PTC executor and batch bridge, why the plan/pruner
  forks remain necessary, model-switch compaction, the subagent parent-route and description changes, official
  Russian locales, the vendor bump, and the exact alpha.3/rc.5/old-generation verification boundaries.
  `references/0.2.2-rc.1.md` covers 0.2.2-rc.1: zero non-`package.json` source delta from 0.2.2-alpha.3, promotion of Cordis `4.1.0` / Loader `1.1.0` / Schemastery `3.19.0`, resolution of the upstream `dsh-tool-pwsh-persistent` npm closure, identical 0.2.2-alpha.3 and 0.2.1-rc.5 clean-room outcomes, and isolated 0.2.2-rc.1 Web Host smoke verification.
  `references/0.2.2-rc.2.md` covers 0.2.2-rc.2 and `master` PTC upgrades: ordered mixed text/image `result.output` (`PtcOutput[]`) alongside legacy `result.logs`, `projectContent(exec, result)` inline image projection on both success and failure, `scoped-repl` default program format recognition plus automatic top-level trailing `return` sanitization, first-class `PtcImage` binding for `read_image`/`cua` with automatic `deferContext` fallback for uninspected images, dual-snapshot sub-call argument normalization, early `trackRun` registration covering approval waits, and client `CodeRunToolView` newline-aware output flattening.
  `references/0.2.2-rc.3.md` covers npm `0.2.2-rc.3` and local `master` (`39163dd30f7`): `LlmError` constructor `BuiltinLlmFailureCode` widening in `src/host/common/llm-compat.ts` across all 19 call sites, `HarnessError`-backed `PlanModeError` / `PlanToolArgsError` / `PlanToolContextUnavailableError` in `src/entry-plan-mode.ts` preserving original messages, `compactionAnsweredRoute` message-source & `agent.model.current()` observation in `src/host/compaction-policy-guard.ts`, and `WebServer.register` / `ptc-runtime` audits alongside `0.2.2-rc.3` / `0.2.2-rc.1` / `0.1.5-rc.1` verification results.
  `references/0.2.3-alpha.2.md` covers npm `0.2.2-rc.5` (`latest`/`next`) and `0.2.3-alpha.2` (`alpha`, local `4b399c39a6`): PR #6941 incremental `system/message` and multi-`TextBlock` `\n\n` cache-prefix protection across all 16 provider lines, plan-mode `plan:status` + persistent `plan:policy` + `stateVersion: 5` + `retire: true` handling across all four cache guards, `ImageRequestTarget` dual-generation byte limits (`maxBytes` + `maxImageBytes` / `imageTargetBytes`), PR #8604 live `ctx.subagentModelSelection` authorization / route audit / dispatch-ledger fallback, Code Mode `PtcImage` / `PtcInspectableValue` host class loading (`neverBundle` `dsh-ptc-runtime`), `substituteProgramImages`, `outputTruncated`, `CODE_RUN_UNAVAILABLE`, and `0.2.3-alpha.2` / `0.2.2-rc.5` / `0.1.5-rc.1` three-generation verification results.
  `references/0.2.3-alpha.3.md` covers `0.2.3-alpha.3` (local `841f76d3c5`, Cordis `4.2.0-alpha.2`, React `19.3.1`): PR #8882 composable root tool registries (`setRoot` / `ToolRegistry` / `ToolStep` / `ToolExecutionPipeline` dual-generation Code Mode bridge and `dsh-tool-registry-{native,ptc}` preset fallback), `tools.include()` dynamic `ToolSource` for `plan-mode-pipeline` and `AgentToolRegistry` wrapping in `plan-mode-cache-guard`, `tools/change` epoch in `ptc-sdk-cache-guard`, `tools.getAll()` fallback in `timeline-cache-guard` and `routeParameterProbe`, `agent/pre-step.modelSelection` observation in `compaction-policy-guard`, PR #9373 subagent `defaultModel` UI and PR #9006 `model/selection` route audit, `INVALID_TOOL_ARGUMENTS` default retryable code across 16 LLM providers, `todo/reminder` & `time-context` snapshot filtering in `retrieval-intent`, and `0.2.3-alpha.3` / `0.2.2-rc.5` / `0.1.5-rc.1` three-generation verification results.
  `references/0.2.3-alpha.4.md` covers `0.2.3-alpha.4` (local `da0d984253`, Cordis `4.2.0-alpha.3`, Loader `1.2.0-alpha.3`, Schemastery `3.20.0-alpha.3`): `dsh-session` split into `dsh-session-store` + `dsh-session-data` (same-origin `createRequire` bridge + cross-generation `evaluateSessionState` in `session-records.ts`, wired into `retrieval-intent.ts`, plus `createTestSession` helper), `remote.models.catalog()` dual-generation bridge in `readSubagentCatalog`, `compaction-basic` shortened directive opening (`SHIPPED_INSTRUCTION_OPENING_V2`), `session-auto-resume` filtering & `turn-settlement` `host-restarted` wait cleanup, experimental SSH `Environment` compatibility (`withToolEnvironment` / `derivesFromTool`, `code_run` `environment: 'bound'` + unified local/remote `parent` propagation via `ToolExecutionPipeline`, `origin`-chain `tools:sdk` matching, `environment: 'independent'` on coordination/planning/discovery + `cline_pass_*` + `minimax_list_voices`), Code Mode `workspace-root/change` & `ptc-runtime/state-lost` / `firstLiveSeq > 0` waterfall reminders, `dispatch` & `reverse` optional preset rows (`tool-schedule`, `tool-document`, `tool-plugin-manager`, builtin `customSkillDirs`, `interrupt: false`, deliberately excluding `dsh-time-context`), `CodeRunToolView` activity summary + `verbose` auto-open, optional `sessionActivities` island sources/icons (3 locales), HTTP 413 `CONTEXT_WINDOW_EXCEEDED` alignment with `pi-ai 1.8.0`, and identical three-generation results (**567 passed | 3 skipped / 8671 passed | 10 skipped**).
  `references/cache-warmup-retrieval.md` is likewise not a harness round: it freezes the cache-warmup state machine, default-on retrieval behavior, PTC/Read JSON and PostToolDecision seams, reminder-only user-event handling, and the runtime/four-request evidence. Latest full run for that work: **310 files passed / 2 skipped; 5166 passed / 9 skipped**, plus **112 focused default-on tests**.
  `references/codex-wire-surface.md` is not a harness round but belongs in this
  list because it rewrites a compatibility seam: the Codex subscription line now
  sends the `openai-beta` gate the backend requires, presents ONE `originator`
  (three divergent values were in use), reads the live `/backend-api/codex/models`
  listing instead of a hardcoded table, and replays `prompt_cache_key` /
  `x-codex-turn-state` for multi-turn continuation. It records which wire values
  are reverse-engineered, so the next round does not "fix" the ones that are
  already correct.
- Harness checkout used for every claim above: `C:\Users\A\Documents\deepseek-harness`.
