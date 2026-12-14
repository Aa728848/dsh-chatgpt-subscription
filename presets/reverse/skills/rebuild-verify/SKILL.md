---
name: rebuild-verify
description: Use for explicitly authorized patch, rebuild, repackage, or instrumentation work in reverse mode, and for independent verification of the resulting behavior; covers leases, mutation evidence, reproducible builds, binary comparison, and acceptance boundaries.
---

# Rebuild and verify

Load this skill only when the operator has explicitly authorized modification or rebuilding and the frontier action selects a rebuild/patch route. Verification of an existing Finding can use the same discipline without starting a rebuild.

## Preconditions

- Explicit operator authorization must cover modification and execution of the target; a static-analysis goal is not enough. `scope.permissions` must include `target-patch` for modification and `target-execute` for validation runs, plus `analysis-database-write`, `debugger-write`, or `network-egress` when those effects are used. The route declares the same permissions and exact required resources.
- Work only from a current claimed action in an authorized route Cell, with a lease for any shared build, device, emulator, port, or challenge resource.
- Preserve the original artifact. Copy it into an authorized work path and record its SHA-256 before modifying anything.
- Do not auto-install compilers, patchers, signers, hooking frameworks, or dependencies. Use only available, authorized tools.

## Rebuild workflow

1. Before invoking a build, signer, patcher, or comparison tool, inspect the live Code Mode tool list and schema; use only tools that exist in this session and never invent a command, flag, or default toolchain.
2. Capture the original hash, build inputs, toolchain versions, and the exact mutation. State whether the patch changes code, metadata, resources, or only annotations.
3. Make the smallest reproducible change. Keep a patch/diff and a deterministic build command; avoid hidden environment state and network dependence.
4. Rebuild or repackage in an isolated path. Verify that the result is structurally valid and that no unauthorized target was touched.
5. Run only the authorized validation needed by the route. Record the environment, inputs, observed behavior, and capture location.
6. Compare original and result: changed ranges, hashes, imports/exports, signatures, permissions, and runtime behavior. Explain every unexpected difference.
7. Write evidence against the claimed node/edge, then hand the result to an independent verifier when acceptance depends on behavior. Do not self-verify a Finding and do not call shell-only success graph acceptance.

## Evidence contract

Use the actual `provider`, `operation`, `toolVersion`, and:

- `mode: "rebuild"` for a rebuild, repackage, or patch operation.
- `effect: "patch"` for artifact modification, `"execute"` for running a rebuilt target, and `"read-only"` for comparison-only verification.
- `mutation`: a concise description of the exact change and the path/hash of its patch or diff; use `none` for comparison-only evidence.
- `location`: the `va`, `rva`, `file-offset`, `managed-token`, `dex-offset`, or `symbol` affected, with `artifactSha256` and optional `module`/`size`.
- `inputHash`, `outputHash`, bounded `content`, `coverage`, and `limitations` covering build reproducibility, changed assumptions, and untested paths.
- `rawOutputPath` for full build logs, diffs, or comparison dumps kept under an authorized root; keep the inline summary small and keep the raw path distinct from `outputHash`.

For independent verification, use the Finding's verify claim and another actor as required by the graph. Record whether the original behavior was reproduced, the rebuilt behavior was observed, and which acceptance criteria the evidence actually supports.

## Stop conditions

Stop at the route timebox/attempt cap, on a non-reproducible build, on any unleased shared resource, or when the next mutation would exceed the authorized scope. Preserve the last good artifact and logs, release leases, and hand off with residual risk. Never silently ship a patched artifact or declare a verified finding from a build that only succeeded locally.
