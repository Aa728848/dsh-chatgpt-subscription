---
name: native-static
description: Use for authorized static inspection of PE, ELF, and Mach-O artifacts in reverse mode; covers engine discovery, symbols, imports, xrefs, decompilation, address-space evidence, and limitations without executing or modifying the target.
---

# Native static analysis

Load this skill when the frontier subject is a native executable, library, object, or firmware component and the claimed action is static. Do not read every available reference before acting; use the live action and tool schemas below.

## Preconditions

- A current claimed action and an authorized artifact root are required. Prefer read-only operations.
- Do not execute the target, run its installer, attach a debugger, or patch memory. Dynamic work belongs to `dynamic-analysis`; patching or rebuilding belongs to `rebuild-verify`.
- Do not install Ghidra, IDA, Binary Ninja, radare2, plugins, or decompiler extensions. Use what is already available.

## Select an engine from live discovery

Call `reverse_board` with the `tooling` action and `detect` operation. The report distinguishes:

- `ghidra`: installation discovered through `GHIDRA_INSTALL_DIR`, with headless import/decompile/disassemble/xref/call-graph operations.
- `ida`: installation discovered through `IDADIR`, with headless import/decompile/disassemble/xref/call-graph operations.
- `binary-ninja`: installation discovered through `BINARY_NINJA_INSTALL_DIR`, with decompile/IL/disassemble/xref/call-graph operations.
- `radare2`: executable discovered on `PATH`, with inspect/disassemble/xref/search/read-bytes operations.

The report is read-only and may omit MCP-only engines. Inspect the live Code Mode tools and schemas for MCP servers; never infer an MCP connection from a skill or an installed CLI. Pick the narrowest available operation that answers the current action, and record the actual provider, operation, and version.

## Static workflow

1. Confirm identity from the action subject: file hash, `format`, `architecture`, `endianness`, and any classification limitations.
2. Inventory the image: headers, sections/segments, imports, exports, entry points, symbols, relocations, resources, and embedded strings with bounds.
3. Follow only the references needed by the current hypothesis: xrefs to imports, validation routines, dispatch tables, crypto constants, or error strings.
4. Decompile or disassemble at the smallest useful scope. Keep addresses and module names stable so another actor can reproduce the result.
5. Record facts and limitations, then propose the next route or stop. Use one factor per experiment; a failed route is useful evidence when it is recorded.
6. For managed PE (`managed: true`), keep native entry points in this route and hand the managed layer to an authorized managed-code route. Do not treat native inspection as coverage of .NET metadata or IL; record a Question when no managed engine is available.

## Evidence contract

Write evidence against the claimed node or edge with:

- `provider`, `operation`, `toolVersion`, and `mode: "static"`.
- `effect: "read-only"` for inspection. Use `"annotate"` only when `analysis-database-write` is explicitly granted in scope and route permissions and any required project lease is held.
- `location` with the exact address space: `va`, `rva`, `file-offset`, or `symbol`; include `module` for mapped images and `size` when known.
- `command` and reproduction steps sufficient for another actor to repeat the read.
- `inputHash` for the analyzed artifact and `outputHash` for the produced listing/decompilation.
- `coverage` for what was actually inspected, `limitations` for missing symbols, unresolved indirect calls, truncated ranges, or unsupported formats.
- `rawOutputPath` for large listings or decompiler dumps kept under an authorized root. Keep inline `content` small and do not confuse the raw path with the output hash.

## Stop conditions

Stop at the route timebox/attempt cap, when the required evidence is captured, when the engine is unavailable, or when the next step would execute or modify the target. Record a Question or hand off with the exact missing capability. Do not claim a Finding is verified from one static observation; preserve the producer/verifier separation.
