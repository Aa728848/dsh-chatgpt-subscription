# Runtime & Defensive Implementation Invariants

Read this checklist before editing parsing, token or byte budgets, caches, concurrency, streaming, failure state machines, or other runtime hot paths. It complements the architecture descriptions in [Architecture §4](architecture.md#4-agent-编排缓存守卫与流可靠性) and the task-specific maintenance skills.

## Streaming and hot paths

- **Stream SSE with `readStreamLines`**, never per-chunk `buffer.split('\n')`. Avoid unbounded regexes on large or attacker-controlled payloads to prevent backtracking and ReDoS; slice or pre-filter before running regexes or `JSON.parse`, use zero-copy index scans for large base64 data URLs, and avoid redundant hashing during replay. When caching derived values in a `WeakMap` keyed by mutable objects, validate source-field equality (for example `cached.raw === raw`) so stale entries cannot hit.
- **Bound every traversal and guarantee termination.** Guard recursive traversals over external or nested inputs—error chains, JSON Schema `$ref`, nested `tool-result` blocks—with cycle detection or explicit depth and node budgets. Every `while` loop that shrinks a byte or character budget must strictly decrease on every iteration; drop empty blocks rather than spinning on serialization overhead.

## Numeric, state-machine, and failure invariants

- **Validate numeric boundaries.** Reject `NaN`, `±Infinity`, and non-positive or unsafe integers at config and sizing boundaries, such as image target edges, cooldowns, context overrides, and pruner limits. Clamp derived `inputTokens` to at least zero.
- **Make settlement idempotent and irreversible.** `closeStream` and duplicate terminal or settlement events must be idempotent; terminal run states must remain irreversible. Ignore late `data` and `end` events after aborting an oversized request body. Aggregate totals must conserve their bucket sums.
- **Attribute every attempt accurately.** Snapshot mutable loop state, such as `const attemptModel = currentModel`, at the start of each attempt before fallback handlers can mutate it, so timing and diagnostics name the model that was actually tried. Keep post-refresh usability checks inside account-pool failover paths so concurrent deletions or authentication failures rotate cleanly.
- **Keep clocks injectable and cleanup lightweight.** Read system time lazily in singleton coordinators (`options.now ?? (() => Date.now())`) so fake timers work without leaking real-clock references. Clear Windows DPAPI credential files with `fs.unlink` directly instead of spawning a shell subprocess.
