# Repository Guidelines

## Project Structure & Module Organization

This repository (`@eddyskywalker/dsh-chatgpt-subscription`) is a multi-provider subscription hub and agent runtime enhancement plugin for **DeepSeek Harness (DSH)**. It registers **28 provider lines** (`codex-chatgpt`, `claude-subscription`, `claude-api`, `chatgpt-api`, `kimi-code`, `minimax-code`, `command-code`, `glm-coding-plan`, `step-code`, `cline-pass`, `qoder`, `opendesign`, `workbuddy-subscription`, `qianwen-token-plan`, `relayone`, `ollama`, `antigravity-acp`, `aws-quick`, `opencode-go`, `volcengine-ark`, `copilot`, `qianfan-token-plan`, `longcat`, `xiaomi-mimo`, `tencent-tokenhub`, `alibaba-token-plan`, `opencode-zen`, and `codearts`), bundled agent presets, multimodal tools, prefix-cache guards, and Web UI extensions.

Source lives in `src/`; generated package output lives in `lib/` (git-ignored) and must be refreshed via build rather than edited by hand.

- `src/index.ts`: core host plugin entry, `Config` schema (including `volatile()` settings), provider wiring, global guards, and tool registrations.
- `src/entries/`: sub-entry exports (`progress-updates`, `plan-mode-pipeline`, `plan-mode`, `tool-result-pruner`, `codemode`, `aws-quick-mcp`, `reverse-board`).
- `src/host/providers/`: all 28 provider lines (`codex-chatgpt/`, `claude/`, `claude-api/`, `chatgpt-api/`, `kimi-code/`, etc.) plus `_claude-shared/`.
- `src/host/runtime/`: host runtime subsystems (`cache-warmup/`, `codemode/`, `dispatch-ledger/`, `progress-updates/`, `widget-board/`, `guards/`, `presets/`, `reverse/`, model optimizations).
- `src/host/infra/`: shared host infrastructure (`storage/`, `network/`, `hub/`).
- `src/host/common/`: shared kernel — account pool, catalog snapshots, context-overflow / image-budget helpers, and 3-language (`zh` / `en` / `ru`) host i18n runtime.
- `src/client/`: Web GUI entry (`src/client/index.tsx`), `providers/` (per-line tabs & composer badges), `features/` (Mermaid, progress updates, subagent settings, codemode), `hub/`, `common/`, and `locales-ru/`.
- `src/shared/`: side-effect-free DTOs and shared wire contracts.
- `assets/`: package SVG icons (`icon.svg`, `progress-updates.svg`).
- `config/`: split TypeScript configs (`tsconfig.host.json`, `tsconfig.client.json`) referenced by root `tsconfig.json`.
- `presets/dispatch/`: bundled `dispatch` orchestrator agent preset.
- `presets/reverse/`: bundled `reverse` (逆向模式) preset — a graph/frontier-driven reverse crew; `reverse_board` is mounted only by this preset.
- `widgets/line-flip/`: bundled `dsh-widget-board` quota & account-pool flip card.
- `test/`: offline Vitest suite grouped into `providers/<line>/`, `runtime/`, `client/`, and `infra/`.
- `docs/`: core reference docs (`README.md`, `providers.md`, `configuration.md`, `architecture.md`, `troubleshooting.md`, `CHANGELOG.md`) and historical engineering archives (`docs/archive/`).
- `scripts/`: maintenance utilities and live probes (`scripts/probes/`, `scripts/vitest.probe.config.ts`).
- `.dsh/skills/`: repository maintenance skills (`add-subscription-line`, `dsh-harness-upgrade`, `release-plugin`, `diagnose-windows-sandbox-acl`). Not published with the npm package.

## Harness Compatibility

One codebase supports every DSH harness generation from `0.2.1-alpha.5` through `0.2.3-alpha.4` (`peerDependencies` in `package.json`), because users are distributed across npm's `latest`, `next`, and `alpha` dist-tags. The `0.1.x` line is no longer supported: its shims remain in the tree but are unreachable, and a new feature may assume the `0.2.1` row/probe surface. Never simplify an adapter, tool guard, or client slot by assuming only the newest generation's shape. Read `.dsh/skills/dsh-harness-upgrade/SKILL.md` before modifying version-sensitive boundaries, and `.dsh/skills/add-subscription-line/SKILL.md` when adding or extending a provider line.

## Build, Test, and Development Commands

```powershell
npm run typecheck
```
Runs TypeScript checks across host, client, `test/tsconfig.json`, and `scripts/tsconfig.json`. After changing shared types or harness versions, run `npx tsc -b --force` so stale `.tsbuildinfo` caches do not mask errors.

```powershell
npm test
```
Runs the offline Vitest suite with mocked OAuth, SSE streams, quota payloads, DPAPI/keyring stores, and jsdom client behavior.

```powershell
npm run build
```
Builds TypeScript declarations and bundles `lib/index.js`, sub-entries (`lib/progress-updates.js`, `lib/plan-mode-pipeline.js`, `lib/plan-mode.js`, `lib/tool-result-pruner.js`, `lib/codemode.js`, `lib/aws-quick-mcp.js`), and `lib/client.js`.

Use `npm pack --dry-run` when changing package metadata, exports, or published files.

## Releasing

`publishConfig` carries no `tag` on purpose: a stable release lands on `latest` immediately upon publish. Publish prereleases with an explicit `--tag alpha`.

`lib/` is incremental and retains stale `.d.ts` files from deleted sources if not cleaned first. Follow `.dsh/skills/release-plugin/SKILL.md` before publishing so the packed tarball matches a clean build and `src/compat.ts` (`PLUGIN_VERSION`) matches `package.json`. Release notes live in `docs/CHANGELOG.md`.

Releases are published by the CI `Release` workflow. The local release task ends once the version commit, tag, and push have started that workflow; do not wait for green CI or publish locally unless the user explicitly asks for CI troubleshooting or a fallback release.

## Coding Style, Documentation & UI Copy Discipline

Use strict TypeScript and ESM imports. Keep changes small and consistent with nearby code: camelCase for functions/variables, PascalCase for React components/classes, and kebab-case for package/plugin/route identifiers.

- **Single source of truth for docs**: keep root `README.md` concise and user-facing. Never duplicate internal implementation details, probe logs, or workstream IDs across docs and code comments.
- **Concise code comments**: whenever code changes, review and update every affected comment in the same change. Explain *why* a non-obvious invariant exists in 1–5 lines. Remove comments that merely restate code, correct stale comments, and preserve protocol, compatibility, security, billing, ordering, failure-mode, and tool-directive constraints that are not evident from the code itself. Never include change history, issue/PR numbers, version archaeology, plan or workflow status, source/document line numbers, or copied-from provenance. Keep every comment attached to its actual target, avoid orphan or duplicate blocks, and verify that comment cleanup changes no code tokens or tool directives.
- **Changelog is user-facing**: `docs/CHANGELOG.md` states what changed and why it matters to users, in 1–2 plain-language sentences per item. Never put internal symbols, file paths, protocol fields, test counts, or implementation history there; keep those in PRs, commit messages, or `docs/archive/changelog-technical.md`.
- **Scope-only UI copy**: settings descriptions and hints should state only the user-visible effect in plain language — never leak raw JSON field paths, internal protocol headers, upstream issue numbers, or defensive implementation explanations into the UI.
- **i18n**: client namespaces are strongly typed in `src/client/index.tsx` (`LocaleNamespaceMap`); update `zh`, `en`, and `src/client/locales-ru/`. Host-side user-visible messages live in `src/host/common/i18n/{zh,en,ru}.ts` (compile-time checked against `keyof typeof zh`).
- **BOM-free files**: never save files with a UTF-8 BOM (`test/infra/package-integrity.test.ts` enforces BOM-free files).

## Model Identity & Capability Changes

Use `.dsh/skills/add-subscription-line/SKILL.md` when adding a line, adding a model, or changing model capabilities. The following invariants apply to every provider:

- **Identity is route-scoped.** Resolve `(provider, wireId)` with exact IDs and explicit provider aliases. Never infer capabilities from a broad prefix, strip `:free`/date/highspeed suffixes to inherit a row, or assign a fixed canonical model to `Auto`, `latest`, product tiers, or stealth IDs. A display name and an upstream key may be mapped only when the provider proves they are the same model.
- **Evidence is per field.** Add route facts in `src/host/common/model-facts-data.ts` with source and `asOf`. Use `confirmed`, `conflicting`, `not-disclosed`, and `not-applicable` honestly: undisclosed is neither supported nor rejected, and an open-weight announcement is not proof that weight files are downloadable. Do not reject a real new model merely because a date looks surprising; verify the live official source.
- **Budgets stay separate.** Do not conflate model context, provider context, max input, max output, default output, local request caps, input-plus-output totals, or self-hosted weight configs. Keep managed API and local-weight facts in separate notes/records.
- **Capabilities need contracts.** Reasoning ladders/defaults, thinking disablement, native modalities, tools, structured output, and thinking/signature replay need model-and-route evidence. Native model modality and an endpoint's image/video bridge are different facts; preserve an existing working bridge instead of silently deleting it.
- **Architecture is not a runtime experiment result.** `open-models/identity.ts` selects a family; state anchors, cache guards, observation headers, collapse/spin guards, and prompt text remain separate tactics. Do not enable a tactic solely because a model has sparse/sliding/linear attention; keep unknown models on the conservative generic path.
- **Test identity and wire behavior together.** Cover exact/namespace/provider aliases, unknown point versions, adversarial suffixes, free/highspeed variants, live > snapshot > bundled precedence, legal reasoning values, replay equivalence and cross-model rejection. Add positive proof for every newly enabled capability and negative proof for every forbidden inheritance.

## Testing Guidelines

Tests live under `test/{providers,runtime,client,infra}/`; browser tests declare `// @vitest-environment jsdom`. Test behavior, contracts, and structural invariants rather than exact prose paragraphs, doc wording, or full prompt sentences. Tests must never require live credentials or external network access.

## Commit & Pull Request Guidelines

Use concise imperative commit messages with Conventional Commit prefixes (`feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `chore(release):`). Pull requests should include a problem statement, summary of changes, verification commands run, and screenshots when modifying client UI.

## Security & Configuration Invariants

Keep all credentials host-only. Never log raw tokens/keys, include secrets in web DTOs, weaken `isSameOriginMutation` (`Origin` + `Host`) checks on state-changing routes, or write/delete files belonging to external CLIs (`codex`, `claude`, `zcode`, `stepcode`, `qodercli`, `minimax`, `codebuddy`). Preserve Windows CurrentUser DPAPI, macOS Keychain, Linux Secret Service / `0600` owner-only permissions, and SSRF protections on local media and web fetching.
