# Repository Guidelines

## Project Structure & Module Organization

This repository (`@eddyskywalker/dsh-chatgpt-subscription`) is a multi-provider subscription hub and agent runtime enhancement plugin for **DeepSeek Harness (DSH)**. It registers **30 provider lines** (`codex-chatgpt`, `claude-subscription`, `claude-api`, `chatgpt-api`, `kimi-code`, `minimax-code`, `command-code`, `glm-coding-plan`, `step-code`, `cline-pass`, `qoder`, `opendesign`, `workbuddy-subscription`, `qianwen-token-plan`, `relayone`, `ollama`, `antigravity-acp`, `aws-quick`, `opencode-go`, `volcengine-ark`, `copilot`, `qianfan-token-plan`, `longcat`, `xiaomi-mimo`, `tencent-tokenhub`, `alibaba-token-plan`, `opencode-zen`, `codearts`, `grok`, and `sub2api`), bundled agent presets, multimodal tools, prefix-cache guards, and Web UI extensions.

Source lives in `src/`; generated package output lives in `lib/` (git-ignored) and must be refreshed via build rather than edited by hand.

- `src/index.ts`: core host plugin entry, `Config` schema (including `volatile()` settings), provider wiring, global guards, and tool registrations.
- `src/entries/`: sub-entry exports (`progress-updates`, `plan-mode-pipeline`, `plan-mode`, `tool-result-pruner`, `codemode`, `aws-quick-mcp`, `reverse-board`, `supervisor`).
- `src/host/providers/`: all 30 provider lines (`codex-chatgpt/`, `claude/`, `claude-api/`, `chatgpt-api/`, `kimi-code/`, `grok/`, `sub2api/`, etc.) plus shared layers (`_claude-shared/`, `_openai-chat/`, `_shared/`).
- `src/host/runtime/`: host runtime subsystems (`cache-warmup/`, `codemode/`, `dispatch-ledger/`, `progress-updates/`, `widget-board/`, `guards/`, `presets/`, `reverse/`, `event-host.ts`, model optimizations).
- `src/host/infra/`: shared host infrastructure (`storage/`, `network/`, `hub/`).
- `src/host/common/`: shared kernel — account pool, catalog snapshots, HTTP/SSE/JSON helpers, context-overflow / image-budget helpers, same-origin / loopback guards, and 3-language (`zh` / `en` / `ru`) host i18n runtime.
- `src/client/`: Web GUI entry (`src/client/index.tsx`), `providers/` (per-line tabs & composer badges), `features/` (Mermaid, progress updates, subagent settings, codemode), `hub/`, `common/`, and `locales-ru/`.
- `src/shared/`: side-effect-free DTOs and shared wire contracts (including `single-key-contracts.ts`).
- `assets/`: package SVG icons (`icon.svg`, `progress-updates.svg`).
- `config/`: split TypeScript configs (`tsconfig.host.json`, `tsconfig.client.json`) referenced by root `tsconfig.json`.
- `presets/direct/`: bundled `direct` (直通模式) minimalist preset without extra orchestration ceremony.
- `presets/dispatch/`: bundled `dispatch` orchestrator agent preset.
- `presets/explore/`: bundled `explore` (探索模式) preset unifying Supervisor, Worker, and Verifier roles; `supervisor` is mounted only by this preset.
- `presets/reverse/`: bundled `reverse` (逆向模式) preset — a graph/frontier-driven reverse crew; `reverse_board` is mounted only by this preset.
- `widgets/line-flip/`: bundled `dsh-widget-board` quota & account-pool flip card.
- `test/`: offline Vitest suite grouped into `providers/<line>/`, `runtime/`, `client/`, `infra/`, and `pbt/` (property-based tests & `fix-commit-ledger.json`).
- `docs/`: indexed by `docs/README.md` (single index). Core refs (`providers.md`, `configuration.md`, `architecture.md`, `troubleshooting.md`, `provider-protocol-test-matrix.md`, `CHANGELOG.md`), preset runtime docs (`supervisor-preset.md`, `supervisor-runtime.md`, `reverse-preset-plan.md`), recent per-line plans (`*-line-plan.md`), and read-only historical archives (`docs/archive/`, except appending technical notes to `docs/archive/changelog-technical.md`).
- `scripts/`: maintenance utilities, CPU microbenchmarks (`scripts/benchmark.ts`), and live probes (`scripts/probes/`, `scripts/vitest.probe.config.ts`).
- `.dsh/skills/`: repository maintenance skills (`add-subscription-line`, `sync-model-registries`, `maintain-runtime-and-presets`, `dsh-harness-upgrade`, `release-plugin`). Not published with the npm package.

## Harness Compatibility

One codebase supports every DSH harness generation from `0.2.1-alpha.5` through `0.3.0-rc.4` (`peerDependencies` in `package.json`), because users are distributed across npm's `latest`, `next`, and `alpha` dist-tags. The `0.1.x` line is no longer supported: its shims remain in the tree but are unreachable, and a new feature may assume the `0.2.1` row/probe surface. Never simplify an adapter, tool guard, or client slot by assuming only the newest generation's shape. Read `.dsh/skills/dsh-harness-upgrade/SKILL.md` before modifying version-sensitive boundaries, `.dsh/skills/add-subscription-line/SKILL.md` when adding or extending a provider line, and `.dsh/skills/maintain-runtime-and-presets/SKILL.md` when adding or changing runtime guardrails, cache/compaction policies, bundled presets, or the "运行增强" (Agent runtime) settings UI.

## Build, Test, and Development Commands

```powershell
npm run typecheck
```
Runs TypeScript checks across host, client, `test/tsconfig.json`, and `scripts/tsconfig.json`. After changing shared types or harness versions, run `npx tsc -b --force` so stale `.tsbuildinfo` caches do not mask errors.

```powershell
npm run check:models
```
Audits cross-registry model synchronization across `model-facts-data.ts`, `model-capability-tier.ts`, `open-models/{identity,profiles}.ts`, `prompt-cache-policy.ts`, `tool-result-pruner.ts`, `deferred-batch-pruner.ts`, and `reasoning-seed-models.ts` (also enforced in CI and `test/infra/model-registry-sync.test.ts`).

```powershell
npm test
```
Runs the offline Vitest suite with mocked OAuth, SSE streams, quota payloads, DPAPI/keyring stores, and jsdom client behavior. Vitest 4 filters are substring matches (not globs); for compact output use `--reporter=dot`.

```powershell
npm run build
```
Builds TypeScript declarations and bundles `lib/index.js`, sub-entries (`lib/progress-updates.js`, `lib/plan-mode-pipeline.js`, `lib/plan-mode.js`, `lib/tool-result-pruner.js`, `lib/codemode.js`, `lib/aws-quick-mcp.js`, `lib/reverse-board.js`, `lib/supervisor.js`), and `lib/client.js`.

```powershell
node scripts/benchmark.ts --out <file.json>
node scripts/benchmark.ts --compare <baseline.json>
```
Runs the reproducible CPU microbenchmark suite directly via Node native `.ts` execution. Run before and after editing parsing, budgeting, hashing, prefix-cache, SSRF, or replay hot paths.

Use `npm pack --dry-run` when changing package metadata, exports, or published files.

## Releasing

`publishConfig` carries no `tag` on purpose: a stable release lands on `latest` immediately upon publish. Publish prereleases with an explicit `--tag alpha`.

`lib/` is incremental and retains stale `.d.ts` files from deleted sources if not cleaned first. Follow `.dsh/skills/release-plugin/SKILL.md` before publishing so the packed tarball matches a clean build and `src/compat.ts` (`PLUGIN_VERSION`) matches `package.json`. Release notes live in `docs/CHANGELOG.md`.

Releases are published by the CI `Release` workflow. The local release task ends once the version commit, tag, and push have started that workflow; do not wait for green CI or publish locally unless the user explicitly asks for CI troubleshooting or a fallback release.

## Shared Abstractions & Reuse Policy

Reuse existing shared building blocks before introducing local helpers or duplicating per-provider logic:

- **Host kernel & storage**: use `src/host/common/` (`json-utils.ts`, `route-http.ts` including `parseCommonSettingsPatch`, `sse-reader.ts` `readStreamLines`, `cache-stats-tracker.ts`, `scoped-catalog-manager.ts`, `settings-compat.ts` `createRegisteredPreferenceStore`, `same-origin.ts`) and `src/host/infra/storage/platform-token-store.ts` (`createPlatformCredentialStore`, `VerifiedCredentialStore`, `VerifiedJsonSettingsStore`, `serializePathOperation`, `writeAtomicPrivateFile`).
- **Host providers**: build single-key OpenAI-compatible lines on `src/host/providers/_openai-chat/` (`adapter`, `catalog`, `client`, `mapper`, `routes`, `token-store`). Reuse `src/host/providers/_shared/` (`openai-chat-compat-mapper`, `regional-adapter`, `regional-token-store`, `regional-account-pool`, `cli-token-store`, `cli-account-pool`, `oauth-pool-routes`, `device-oauth-routes`, `pooled-api-routes`, `key-pool*`, `opencode-*`, `daily-checkin`, `image-tool-helpers`, `video-tool-helpers`).
- **Host runtime**: reuse `src/host/runtime/event-host.ts` for event subscriptions and tail system-prompt sections, and `src/host/runtime/guards/cache-guard-shared.ts` for prefix-cache guard mechanics.
- **Shared DTOs**: keep `src/shared/` strictly side-effect-free and reuse `src/shared/single-key-contracts.ts` where applicable.
- **Client UI & API**: reuse `src/client/common/` (`line-api.ts` `createLineApi` / `createStrictEnvelopeApi`, `base-line-locales.ts`, `useApiKeyLineSection`, `ApiKeyLineSection`, `ApiKeyComposerQuota`, `useOAuthPoolSection`, `OAuthPoolLineSection`, `usePooledApiSection`, `PooledApiLineSection`, `useSubscriptionPoolSection`, `DeviceOAuthSectionParts`, `KeyPoolLineSection`, `SimplePoolSection`) and `src/client/locales-ru/base-line.ts`.
- **When NOT to abstract**: do not force-merge wire-sensitive Anthropic mappers, heterogeneous quota/signing code, or compact pairs where adding a shared layer increases total line count or obscures protocol behavior. Never break existing module exports or internal adapter spy seams used by tests (e.g., `settings()`, `catalog()`, `primaryAccount()`).

## Coding Style, Documentation & UI Copy Discipline

Use strict TypeScript and ESM imports. Keep changes small and consistent with nearby code: camelCase for functions/variables, PascalCase for React components/classes, and kebab-case for package/plugin/route identifiers.

- **Node type-stripping compatible syntax**: declare class fields explicitly instead of using TypeScript constructor parameter properties (`constructor(private x: T)`), so scripts and probes run cleanly under native Node `.ts` execution. Avoid circular module top-level initialization (use lazy getters/indexes when two modules reference each other).
- **Single source of truth for docs**: keep root `README.md` a concise, user-facing overview: supported lines, shared capabilities, installation, quick start and documentation links only. Per-line mechanisms, model inventories, quota and billing rules, and upstream-contract caveats belong in `docs/providers.md`, not README. Use `docs/README.md` as the full doc index rather than enumerating individual line plans in README. Never duplicate internal implementation details, probe logs, or workstream IDs across docs and code comments.
- **Doc routing & sync**: update the matching doc alongside code changes — provider lines/protocols → `docs/providers.md`, `docs/provider-protocol-test-matrix.md`, `docs/*-line-plan.md` (for unverified/upstream constants); route list or shared capabilities → `README.md`; config/env/security → `docs/configuration.md` & `docs/troubleshooting.md`; layout/exports/shared layers → `docs/architecture.md`; bundled presets → `presets/dispatch/README.md`, `presets/reverse/README.md`, `docs/supervisor-preset.md`, `docs/supervisor-runtime.md`, `docs/reverse-preset-plan.md`. Treat `docs/archive/` as historical provenance only, never as authority for current behavior (append new technical notes only to `docs/archive/changelog-technical.md`).
- **Concise code comments**: whenever code changes, review and update every affected comment in the same change. Explain *why* a non-obvious invariant exists in 1–5 lines. Remove comments that merely restate code, correct stale comments, and preserve protocol, compatibility, security, billing, ordering, failure-mode, and tool-directive constraints that are not evident from the code itself. Never include change history, issue/PR numbers, version archaeology, plan or workflow status, source/document line numbers, or copied-from provenance. Keep every comment attached to its actual target, avoid orphan or duplicate blocks, and verify that comment cleanup changes no code tokens or tool directives.
- **Changelog is user-facing**: `docs/CHANGELOG.md` states what changed and why it matters to users, in 1–2 plain-language sentences per item. Never put internal symbols, file paths, protocol fields, test counts, or implementation history there; keep those in PRs, commit messages, or `docs/archive/changelog-technical.md`.
- **Scope-only UI copy**: settings descriptions and hints should state only the user-visible effect in plain language — never leak raw JSON field paths, internal protocol headers, upstream issue numbers, or defensive implementation explanations into the UI.
- **i18n**: client namespaces are strongly typed in `src/client/index.tsx` (`LocaleNamespaceMap`); update `zh`, `en`, and `src/client/locales-ru/`. Host-side user-visible messages live in `src/host/common/i18n/{zh,en,ru}.ts` (compile-time checked against `keyof typeof zh`).
- **Clean code & BOM-free files**: never leave dead private functions, unused imports, or stale variables behind after refactors. Never save files with a UTF-8 BOM (`test/infra/package-integrity.test.ts` enforces BOM-free files).

## Performance, Runtime & Defensive Invariants

- **Hot paths & streaming**: stream SSE via `readStreamLines` instead of per-chunk `buffer.split('\n')`. Avoid unbounded regexes on large or attacker-controlled payloads (prevent backtracking/ReDoS); slice or pre-filter before running regexes or `JSON.parse`, use zero-copy index scans for large base64 data URLs, and avoid redundant hashing during replay. When caching derived values in a `WeakMap` keyed by mutable objects, validate source-field equality (e.g., `cached.raw === raw`) to prevent stale hits.
- **Bounded traversal & guaranteed termination**: guard recursive traversals over external or nested inputs (error chains, JSON Schema `$ref`, nested `tool-result` blocks) with cycle detection or explicit depth/node budgets. Every `while` loop that shrinks byte or character budgets must guarantee strict decrease on every iteration (drop empty blocks rather than spinning on serialization overhead).
- **Numeric & accounting bounds**: reject `NaN`, `±Infinity`, and non-positive or unsafe integers at config/sizing boundaries (e.g., image target edges, cooldowns, context overrides, pruner limits). Clamp derived `inputTokens` to `>= 0`.
- **Idempotency & state-machine conservation**: `closeStream` and duplicate terminal/settlement events must be idempotent, terminal run states must remain irreversible, and aggregate totals must conserve their bucket sums. Ignore late `data`/`end` events after aborting an oversized request body.
- **Per-attempt attribution & failover**: snapshot mutable loop state (such as `const attemptModel = currentModel`) at the start of each attempt before fallback handlers mutate it so timing and diagnostics attribute failures to the model actually tried. Keep post-refresh usability checks inside account-pool failover paths so concurrent deletions or auth failures rotate cleanly.
- **Testable clocks & lightweight cleanup**: read system time lazily (`options.now ?? (() => Date.now())`) in singleton coordinators so fake timers work without leaking real-clock references. Clear Windows DPAPI credential files directly via `fs.unlink` rather than spawning a shell subprocess.

## Model Identity & Capability Changes

Use `.dsh/skills/sync-model-registries/SKILL.md` (and `.dsh/skills/add-subscription-line/SKILL.md` when adding a line) whenever adding a model, adding an alias, or changing model capabilities. The following invariants apply to every provider:

- **Synchronize all model registries together.** Adding or updating any concrete model must update all applicable registries in the same change — `src/host/common/model-facts-data.ts`, `src/host/common/model-capability-tier.ts` (exact/scoped capability tiers), `src/host/runtime/open-models/{identity,profiles}.ts` (open-weight/profiled runtime families & profiles), `src/host/common/{prompt-cache-policy,cache-liveness}.ts`, `src/entries/tool-result-pruner.ts`, `src/host/runtime/cache-warmup/deferred-batch-pruner.ts`, `src/shared/reasoning-seed-models.ts` (when verified), and `src/client/common/model-vendors.ts` — and pass `npm run check:models` and `test/infra/model-registry-sync.test.ts`.

- **Identity is route-scoped.** Resolve `(provider, wireId)` with exact IDs and explicit provider aliases. Never infer capabilities from a broad prefix, strip `:free`/date/highspeed suffixes to inherit a row, or assign a fixed canonical model to `Auto`, `latest`, product tiers, or stealth IDs. A display name and an upstream key may be mapped only when the provider proves they are the same model.
- **Evidence is per field.** Add route facts in `src/host/common/model-facts-data.ts` with source and `asOf`. Use `confirmed`, `conflicting`, `not-disclosed`, and `not-applicable` honestly: undisclosed is neither supported nor rejected, and an open-weight announcement is not proof that weight files are downloadable. Do not reject a real new model merely because a date looks surprising; verify the live official source.
- **Budgets stay separate.** Do not conflate model context, provider context, max input, max output, default output, local request caps, input-plus-output totals, or self-hosted weight configs. Keep managed API and local-weight facts in separate notes/records.
- **Capabilities need contracts.** Reasoning ladders/defaults, thinking disablement, native modalities, tools, structured output, and thinking/signature replay need model-and-route evidence. Native model modality and an endpoint's image/video bridge are different facts; preserve an existing working bridge instead of silently deleting it.
- **Architecture is not a runtime experiment result.** `open-models/identity.ts` selects a family; state anchors, cache guards, observation headers, collapse/spin guards, and prompt text remain separate tactics. Do not enable a tactic solely because a model has sparse/sliding/linear attention; keep unknown models on the conservative generic path.
- **Test identity and wire behavior together.** Cover exact/namespace/provider aliases, unknown point versions, adversarial suffixes, free/highspeed variants, live > snapshot > bundled precedence, legal reasoning values, replay equivalence and cross-model rejection. Add positive proof for every newly enabled capability and negative proof for every forbidden inheritance.

## Testing Guidelines

- Tests live under `test/{providers,runtime,client,infra,pbt}/`; browser tests declare `// @vitest-environment jsdom`.
- Test behavior, contracts, and structural invariants rather than exact prose paragraphs, doc wording, or full prompt sentences. Tests must never require live credentials or external network access.
- **Property-based regression discipline**: when fixing a bug (`fix:`) or invariant edge case, prefer adding a deterministic property or bounded state-machine test under `test/pbt/` using the zero-dependency `test/pbt/fast-pbt.ts` runner (fixed seed, shrinking enabled). If updating `test/pbt/fix-commit-ledger.json`, record coverage honestly (never map a partial unit test as end-to-end coverage; `test/pbt/ledger-integrity.test.ts` enforces ledger consistency). Never add real long `setTimeout` waits in `test/pbt/`; use injected clocks or fake timers so the full PBT suite finishes within a few seconds.

## Commit & Pull Request Guidelines

Use concise imperative commit messages with Conventional Commit prefixes (`feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `chore(release):`). Pull requests should include a problem statement, summary of changes, verification commands run, and screenshots when modifying client UI.

## Security & Configuration Invariants

Keep all credentials host-only. Never log raw tokens/keys, include secrets in web DTOs, weaken `isSameOriginMutation` (`Origin` + `Host`, exact host match without permissive default-port stripping) checks on state-changing routes, or write/delete files belonging to external CLIs (`codex`, `claude`, `zcode`, `stepcode`, `qodercli`, `minimax`, `codebuddy`). Always reject empty expected bearer tokens (`bearerTokenMatches`), enforce `isLoopbackAuthority` / `isLoopbackOrigin` and `timingSafeEqual` on local bridges, serialize concurrent reads/writes per resolved path with atomic writes, and preserve Windows CurrentUser DPAPI, macOS Keychain, Linux Secret Service / `0600` owner-only permissions (including local state and check-in files), and SSRF protections on local media and web fetching.
