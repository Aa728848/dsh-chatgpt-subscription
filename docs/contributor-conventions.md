# Contributor Conventions

This checklist holds the cross-cutting rules for changing this repository. Read it on demand; command details, test infrastructure, and module layout remain in [Architecture](architecture.md).

## Code and comments

- Use strict TypeScript and ESM imports. Keep changes small and consistent with nearby code: camelCase for functions and variables, PascalCase for React components and classes, and kebab-case for package, plugin, and route identifiers.
- Leave no dead private functions, unused imports, or stale variables after a refactor. Save files without a UTF-8 BOM; Architecture §7 identifies the enforcing test.
- **Comments explain why, not what.** Whenever code changes, review and update every affected comment in the same change. Explain each non-obvious invariant in one to five lines; remove comments that merely restate code and correct stale ones. Preserve comments carrying protocol, compatibility, security, billing, ordering, failure-mode, or tool-directive constraints that are not evident from the code itself.
- Never put change history, issue or PR numbers, version archaeology, plan or workflow status, source or document line numbers, or copied-from provenance in code comments. Keep every comment attached to its actual target, avoid orphan or duplicate blocks, and verify that cleanup changes no code tokens or tool directives.

## Documentation, changelog, and UI copy

- **Keep one source of truth.** Root [README](../README.md) is a concise, user-facing overview: supported lines, shared capabilities, installation, quick start, and documentation links only. Per-line mechanisms, model inventories, quota and billing rules, and upstream-contract caveats belong in [Providers](providers.md). [docs/README.md](README.md) is the full document index; do not enumerate individual line plans in the root README or duplicate internal implementation details, probe logs, and workstream IDs across docs and code comments.
- **Update the document that owns the behavior.** Provider lines and protocols belong in [Providers](providers.md), the [protocol test matrix](provider-protocol-test-matrix.md), and the relevant `docs/*-line-plan.md` for unverified or upstream constants. Route lists and shared capabilities belong in [README](../README.md); configuration, environment, and security in [Configuration](configuration.md) and [Troubleshooting](troubleshooting.md); layout, exports, and shared layers in [Architecture](architecture.md); bundled presets in each `presets/<name>/README.md` plus the matching design document when one exists. Add every new document to [docs/README.md](README.md).
- `docs/archive/` is historical provenance, never authority for current behavior. Append new technical notes only to [its technical changelog](archive/changelog-technical.md).
- **Write the changelog for users.** [docs/CHANGELOG.md](CHANGELOG.md) describes what changed and why it matters in one or two plain-language sentences per item. Keep internal symbols, file paths, protocol fields, test counts, and implementation history out of it; those belong in pull requests, commit messages, or the technical archive.
- **Describe only user-visible effects in the UI.** Settings descriptions and hints use plain language and never expose raw JSON field paths, internal protocol headers, upstream issue numbers, or defensive implementation explanations.
- **Localize every user-visible string in all three languages.** Client namespaces are strongly typed in `src/client/index.tsx` (`LocaleNamespaceMap`); update `zh`, `en`, and `src/client/locales-ru/`. Host-side messages live in `src/host/common/i18n/{zh,en,ru}.ts`, where TypeScript checks the translations against every key in `zh.ts`. Architecture §5 describes the locale wiring.

## Tests and delivery

- Test behavior, contracts, and structural invariants, not exact prose paragraphs, document wording, or full prompt sentences. Tests must never require live credentials or external network access.
- Use concise imperative commit messages with Conventional Commit prefixes: `feat:`, `fix:`, `test:`, `docs:`, `refactor:`, or `chore(release):`.
- Pull requests state the problem, summarize the change, and list verification commands actually run. Include screenshots when changing client UI.
