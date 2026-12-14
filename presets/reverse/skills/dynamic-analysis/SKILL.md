---
name: dynamic-analysis
description: Use only for explicitly authorized runtime observation in reverse mode, such as debugger, tracer, emulator, device, or instrumentation work; covers leases, live tool discovery, execute/external effects, bounded capture, and evidence of runtime conditions.
---

# Dynamic analysis

Load this skill only when the operator has explicitly authorized runtime observation and the frontier action selects a dynamic or emulation route. Static-only work does not need it. Do not read a chain of additional references before checking the live preconditions.

## Hard preconditions

Do not start until all of these are true:

1. The Goal/scope contains an explicit authorization reference covering execution of this target and `scope.permissions` includes `target-execute`. Debugger/register/memory writes also need `debugger-write`; external device or service contact needs `network-egress`.
2. A Steward-authorized route Cell and a current claimed action exist for this work. The route declares its required `permissions` and exact `resources`; the claimant holds those permissions and leases in the same Cell.
3. Any required device, emulator, debugger, port, challenge instance, or shared project has an active lease matching `scope.resources`.
4. The action's route states a timebox and stop condition; the run is within its deadline and budget.
5. You can stop the target and clean up without modifying the original artifact.

If any condition is missing, stop and record a Question or hand off. Local file access, a CTF label, or a successful static analysis is not authorization to execute.

## Discover the runtime surface

- Call `reverse_board` `tooling` `detect` for locally discovered engines. It reports installed CLIs and operations, never starts a server or opens a target.
- Inspect the live Code Mode tool list and schemas for MCP-based debuggers, device bridges, emulators, or instrumentation. Do not assume a tool or parameter from documentation.
- Use only tools that exist in this session. A shell command, device bridge, or hooking framework must be invoked through the actual live tool; do not invent names, flags, ports, or a default emulator.
- Never install an engine, driver, agent, hook, or certificate as part of this action.

## Observation workflow

1. Snapshot the target hash, environment, architecture, input, and runtime prerequisites.
2. Start with the least invasive observation that can answer the action: logs, a bounded trace, a breakpoint on a known address, or a narrow hook. Prefer read-only effects; mark `effect: "execute"` when the target runs and `"external"` when a device/service is contacted.
3. Record the exact command/protocol, the tool version, the policy or hook set, and the time window. Keep captures bounded and store large traces in a file under an authorized root referenced by `rawOutputPath`.
4. Mutate one variable per experiment. If behavior depends on a live server, network, account, or device state, record that condition in `limitations` and `coverage`.
5. On crash, hang, out-of-scope behavior, or loss of lease, stop the target, preserve the last safe observation, and hand off. Do not keep retrying a destructive action.

## Evidence contract

Use `mode: "dynamic"` (or `"emulation"` for an emulator) and the actual `provider`, `operation`, `toolVersion`, and `effect: "read-only"`, `"execute"`, `"debug-write"`, or `"external"`. Each non-read-only effect must match the corresponding scope permission.

For `location`, use:

- `va` or `rva` for a runtime/module address, with `module` when the mapping matters.
- `file-offset` for an on-disk capture location.
- `symbol` or `managed-token` when symbol identity is more stable than an address.

Include `inputHash`, `outputHash` or bounded `content`, the exact `command`, reproduction steps, `coverage`, and `limitations`. Set `mutation` to `none` for observation; describe any annotation or state change precisely. Keep `rawOutputPath` inside an authorized root and separate from inline content and output hash. A runtime observation is evidence for the claimed Fact/Experiment/Finding, not automatic verification of another actor's Finding.

## Exit

Release the lease and claim when the observation is complete. Record runtime state, cleanup status, residual risk, and the next safe action. If the next step is patching or rebuilding, hand it to `rebuild-verify`; if static context is missing, hand it to the matching static skill.
