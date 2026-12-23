---
name: reverse-triage
description: Use first when a reverse artifact is unclassified or the frontier subject does not clearly select a specialized skill; routes unknown formats to read-only intake, checks available engines without installing them, and keeps execution or rebuild work behind explicit authorization.
---

# Reverse triage

Load this skill once when the current frontier subject is unknown, ambiguous, or has no clear specialized route. Then act on the claimed action. Do not read a chain of extra skill files before producing evidence.

## Safety boundary

- Static, read-only inspection is the default and `scope.permissions` starts empty. Do not install engines, run installers, execute the target, attach a debugger, or modify an artifact. Sensitive routes and evidence effects require their exact permission.
- Dynamic execution and rebuild/patching belong to `dynamic-analysis` and `rebuild-verify`. They require explicit operator authorization in the Goal/scope, an authorized route Cell, and any required resource lease.
- Work only on the claimed action inside the authorized roots. A missing claim, authorization, lease, or matching action is a stop condition; record a Question or hand off instead of improvising.

## Use the live action, not the filename

Read `subject` from the frontier action and prefer its metadata over extensions:

| Subject metadata | Route |
| --- | --- |
| `format` is `pe`, `elf`, or `mach-o` | `native-static` |
| `format` is `apk` or `dex` | `managed-mobile` |
| `format` is `unknown`, `zip`, absent, or classification limitations are material | Continue this triage, then route from observed contents |
| `managed` is `true` | Start with managed-code tooling even if native libraries also exist |
| `managed` is `false` | Start with native static tooling |
| `managed` is `unknown` | Do not assume either; use format and imports to decide |

`recommendedSkill` is a routing hint produced by the host. Treat `subject.key`, `subject.label`, `subject.architecture`, and the action's `route` as the authoritative live inputs; never replace them with a guess from the filename.

## Read-only intake

1. Call the live `reverse_board` `tooling` action with its `detect` operation. The report lists locally discoverable providers, operations, transport, version, path, and reasons for unavailability. It does not install anything or open the artifact.
2. Treat MCP engines separately: inspect the live Code Mode tool list and each tool's schema. A provider absent from `tooling detect` can still be available through MCP, and an installed CLI does not prove an MCP server is connected.
3. Inside `code_run`, use only tools that actually exist in this session. Inspect the live list or `code_tools_describe` before using an unfamiliar filesystem, shell, archive, or MCP tool; do not invent shell names or engine flags.
4. Use bounded reads first: hash/identity, container inventory, imports/exports, manifest/entitlements, section or segment names, and small string samples. Keep large output in a file under an authorized root and reference it with `rawOutputPath` instead of pasting it into evidence.
5. Record observed facts, classification limits, open questions, and the chosen next route. Do not create a duplicate Artifact node when the host already indexed the file.

## Evidence fields

Send metadata inside the nested object: `reverse_board({ action: "evidence", claimToken, targetId, evidence: { ... } })`. Top-level `operation` belongs to reverse_board control verbs, not evidence metadata. The evidence object requires `tool`, `command`, and `inputHash`, plus at least one of `outputHash`, bounded `content`, or `rawOutputPath`; `toolVersion` is optional. For enriched evidence also set:

- `provider` and `operation`: the engine and exact operation used.
- `mode`: `static`, `dynamic`, `emulation`, or `rebuild`.
- `effect`: `read-only`, `annotate`, `patch`, `execute`, `external`, or `debug-write`.
- `location`: `{ artifactSha256, space, value, module?, size? }`; spaces are `va`, `rva`, `file-offset`, `managed-token`, `dex-offset`, or `symbol`.
- `coverage`, `limitations`, and `mutation`: what was inspected, what remains unknown, and what changed (omit mutation or use `none` for read-only work). `limitations` is an array of strings; a single string is accepted as one item. `location` is an address, never a filesystem path, and needs `artifactSha256`, `space`, and `value`.

Keep `rawOutputPath` separate from inline `content` and from `outputHash`. The path names the raw result retained under an authorized root for follow-up; inline content must stay bounded. When both are present, the host computes `outputHash` from inline content and `rawOutputHash` from the raw file. A raw-only item may pass `rawOutputPath` alone; if `outputHash` is also supplied it must match the raw bytes with or without a `sha256:` prefix, and both recorded hashes carry the raw-file digest.

## Stop and hand off

Stop when the current route's `stopWhen`, attempt cap, or timebox is reached, when no authorized read-only step remains, or when the next step needs execution or rebuilding. Record the residual uncertainty and hand off the exact next action. Never turn an unverified hypothesis into a Finding and never perform shell-only work outside the graph and call it coverage. Delegated Workers return findings to Steward in their final reply; only Steward calls `report` and `audit`.
