# Repository Guidelines

`@eddyskywalker/dsh-chatgpt-subscription` is a multi-provider subscription hub and agent runtime enhancement plugin for **DeepSeek Harness (DSH)**. Source lives in `src/`; generated `lib/` output comes from `npm run build` and is never edited by hand. [docs/README.md](docs/README.md) is the documentation index.

## Working baseline

- Use strict TypeScript, ESM imports, and npm. Keep changes small and consistent with nearby code, naming, and structure.
- Keep tests offline and deterministic; never require live credentials or external network access. Run `npm run typecheck` and focused tests while working, then the applicable gates in [Architecture §7](docs/architecture.md#7-开发验证与发版流程). Model or capability changes also require `npm run check:models`.
- Keep credentials host-only and never weaken same-origin, loopback, storage-permission, or SSRF protections. Before changing auth, credential storage, network, or state-changing routes, read [Security & privacy invariants](docs/configuration.md#6-安全与隐私不变量).
- Update the documentation that owns changed behavior; keep each fact in one place. Never present `docs/archive/` as current authority or edit generated output by hand.

## Route the task before editing

| If you are going to … | Read or load first |
| --- | --- |
| Add or extend a subscription line | [.dsh/skills/add-subscription-line/SKILL.md](.dsh/skills/add-subscription-line/SKILL.md) |
| Add a model or alias, or change model capabilities | [.dsh/skills/sync-model-registries/SKILL.md](.dsh/skills/sync-model-registries/SKILL.md) |
| Change runtime guardrails, cache/compaction policy, bundled presets, or the Agent Runtime settings UI | [.dsh/skills/maintain-runtime-and-presets/SKILL.md](.dsh/skills/maintain-runtime-and-presets/SKILL.md) |
| Change a version-sensitive DSH boundary | [.dsh/skills/dsh-harness-upgrade/SKILL.md](.dsh/skills/dsh-harness-upgrade/SKILL.md) and [Architecture §6](docs/architecture.md#6-跨代际-dsh-harness-兼容策略) |
| Inspect module layout, exports, shared layers, commands, or harness compatibility | [Architecture](docs/architecture.md); for provider protocols, quotas, and billing use [Providers](docs/providers.md) |
| Write or change code, tests, comments, docs, changelog entries, or UI copy | [Contributor conventions](docs/contributor-conventions.md) |
| Touch parsing, token/byte budgets, caches, concurrency, streaming, or failure state machines | [Runtime invariants](docs/runtime-invariants.md) |
| Release, bump versions, or archive release notes | [.dsh/skills/release-plugin/SKILL.md](.dsh/skills/release-plugin/SKILL.md) |
