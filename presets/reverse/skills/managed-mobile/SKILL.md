---
name: managed-mobile
description: Use for authorized static analysis of APK, DEX, and managed mobile code in reverse mode; covers package/resource inspection, JADX routing, managed locations, native-library handoff, and evidence limits without installing tools or running the app.
---

# Managed mobile analysis

Load this skill when the frontier subject is an APK, DEX, or another managed mobile package. Act on the claimed action; do not require a separate reading pass over unrelated skills.

## Preconditions

- A current claimed action and an authorized root are required.
- Default to static, read-only inspection. Do not install JADX or SDK components, run the app, launch an emulator, or patch the package.
- Runtime behavior belongs to `dynamic-analysis`; repackaging or patching belongs to `rebuild-verify`. Both need explicit operator authorization, an authorized route, and any required device/emulator lease.
- A ZIP without an Android manifest and DEX is not proof of an APK. Keep the host's `unknown` or `zip` classification limitation visible and route through `reverse-triage`.

## Static workflow

1. Confirm identity and classification: APK versus DEX versus ordinary ZIP, package name, manifest, DEX count, resources, signing metadata, and embedded native libraries.
2. Call `reverse_board` `tooling` `detect` and use JADX only when the report says it is available on `PATH`. Inspect live Code Mode tools for MCP-based mobile tooling; do not infer availability from this skill.
3. Inspect the manifest, exported components, permissions, intents, network security configuration, resources, and entry classes. For DEX, inspect class/method/field references and strings with bounds.
4. Decompile only the classes needed by the current hypothesis. Keep the original DEX APK hash and the decompiled output hash distinct.
5. When native libraries are present, record their paths and hashes and hand the native slice to `native-static`. Do not silently treat a JADX view as coverage of native code.
6. Record facts, dead ends, and the next route. Do not create a duplicate Artifact node when the host indexed the package.

## Evidence contract

Use `provider` (for example JADX or an MCP tool), `operation`, `toolVersion`, and `mode: "static"`. Set `effect: "read-only"`; annotations require `analysis-database-write` in scope and route permissions even when they do not rewrite the package.

Use the managed address spaces deliberately:

- `managed-token` for a numeric class/method/field token; use `symbol` for a non-numeric stable managed identifier.
- `dex-offset` for an offset within a named DEX.
- `file-offset` only for raw package/native-library offsets.
- `symbol` for a named managed or native symbol when no numeric address is stable.

Always include `artifactSha256`, `inputHash`, and `outputHash` (or bounded `content`), plus `coverage` and `limitations` such as collapsed resources, missing debug info, multi-DEX ambiguity, or native code not inspected. Put large decompiler output in a file under an authorized root and reference it with `rawOutputPath`; do not paste it into inline content.

## Stop conditions

Stop when the route timebox/attempt cap is reached, the required managed evidence is captured, JADX or the required MCP tool is unavailable, or the next step needs runtime execution or repackaging. Record a Question or hand off with the exact missing capability and residual risk.
