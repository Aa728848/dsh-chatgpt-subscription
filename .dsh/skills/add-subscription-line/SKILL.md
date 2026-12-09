---
name: add-subscription-line
description: Use when adding a new subscription line (a new provider id with its own sign-in, account pool, model catalog, quota card and settings page) to this plugin, or when extending an existing line to a second deployment/region. Covers the seam list, the freeze-then-parallel order, the shared-kernel reuse rules, the catalog snapshot codec, the whitelist/fallback id-vocabulary split, tri-state settings migrations, and the traps this repo has already paid for once.
---

# Adding a subscription line

This plugin is a collection of **independent subscription lines** that share one kernel.
A new line is not a feature branch of an existing one: it gets its own provider id, its own
credential store, its own routes, its own settings card, and its own tests. What it must
**reuse** is the kernel (`src/host/common/*`) and the shared client components — never a copy of
another line.

Three worked examples exist in-tree: `glm-coding-plan` (account OAuth → exchange chain → signed
requests), `step-code` (cloud-polled sign-in → OpenAI-compatible chat + a non-public quota endpoint)
and `codearts` (browser OAuth + DPoP → STS → Huawei HMAC signing + credit quota). Their planning
records are `docs/archive/glm-zcode-line-plan.md`, `docs/archive/step-code-line-plan.md` and
`docs/codearts-line-plan.md`.

## 1. Non-negotiables

1. **Never touch another line.** A line's own directory is the only place its behaviour changes.
   Additions to shared files are limited to the registration points in §3, and each is a one-id
   or one-entry append — no logic edits, no reordering.
2. **Append, never insert.** New entries go at the **end** of every list (hub card order,
   composer slot order, `TAB_IDS`, the index.ts wiring blocks, the dispose list, the export tail).
   Inserting in the middle is behaviourally identical but makes the diff unreviewable and moves
   other lines' positions for no reason.
3. **Reuse before writing.** Model checklist, account-pool card, context-window editor, composer
   quota badge, line API reader, credential stores, catalog snapshot, concurrency gate, request
   diagnostics — all already exist. A line that re-implements one of them is a line that will
   drift from it.
4. **State facts you cannot verify as unverified.** Protocol constants get their source URL or
   file:line in a comment, and a value that was guessed gets marked as such. A wrong constant
   presented as fact costs the next person a debugging round.

## 1A. Adding a model or changing its capabilities

This applies to a whole new line and to a single new model in an existing line. **Always follow `.dsh/skills/sync-model-registries/SKILL.md` in full** so the model facts table, capability tier table (`model-capability-tier.ts`), open-model identity & runtime profiles (`open-models/{identity,profiles}.ts`), cache TTL & pruner/signature protection lists (`prompt-cache-policy.ts`, `cache-liveness.ts`, `tool-result-pruner.ts`, `deferred-batch-pruner.ts`), reasoning-seed list (`reasoning-seed-models.ts`), and client vendor grouping (`model-vendors.ts`) stay in sync. A model ID appearing
in a live catalog proves availability, not its architecture, modalities, reasoning ladder, cache
contract, or output ceiling. Verify those fields independently.

### Identity and catalog precedence

1. Use `(provider, wireId)` as the identity key. Classify each row as `exact`, `provider-alias`,
   `dynamic-route`, `stealth`, or `unknown`; dynamic routes and stealth IDs have `canonicalId: null`.
2. Resolve **live > snapshot > bundled > conservative fallback**. Keep the wire ID, display name,
   upstream key, resolved version, source, and `asOf` separate. If a display name and an upstream key
   are proved equivalent (for example Qoder's DeepSeek names), test both identity matching and
   reasoning replay across those names.
3. Never normalize away `:free`, `-free`, `-highspeed`, `-ultraspeed`, `1017`, `1019`, or a point
   version to inherit another row. `k3` in one provider is not a global alias. Unknown point versions
   and adversarial suffixes must return unknown rather than inherit the nearest known profile.
4. A surprising release date is a reason to verify the official source, not to reject a new model.
   Record the date as metadata; do not treat it as a substitute for the model card or API contract.

### Field evidence checklist

Add the route's facts to `src/host/common/model-facts-data.ts`, using the constructors in
`model-facts.ts`. Every populated field needs a non-empty source. Use `not-disclosed` when the vendor
does not publish a contract, `not-applicable` when the field is explicitly not applicable (for example
"no independent text output limit"), and `conflicting` only when sources genuinely disagree.

| Field group | What must remain separate |
|---|---|
| Context | model context, provider/endpoint context, max input, native vs extended context, hosted API vs self-hosted weights |
| Output | hard ceiling, default/recommended output, local request cap, visible output vs reasoning, input+output shared totals |
| Reasoning | legal values, route-specific default, whether thinking can be disabled, preserved thinking and signature/encrypted replay |
| Modalities/tools | native model input vs endpoint bridge, image/video/audio/PDF, tools, structured-output guarantee |
| Cache | automatic vs explicit, cache key/affinity, TTL, breakpoints, read/write usage; KV offload is not prompt caching |
| Release status | open-weight positioning vs actual downloadable weight files, GA vs Preview, license and release date |

Do not invent `false` for an unpublished capability when the DTO needs a tri-state. If a legacy DTO
only has a boolean, fail closed and record the richer fact in the evidence table instead of changing
the public contract in the middle of a line addition.

### Runtime tactics are a separate opt-in

`src/host/runtime/open-models/identity.ts` selects a family; it does not prove that a prompt or guard
works. State anchors, cache warmup, observation headers, collapse/spin detection, ANSI cleanup and
discipline text are independent tactics. Preserve verified existing tactics when correcting an identity
mapping, but do not enable a new tactic solely from sparse/sliding/linear attention. Keep unknown and
dynamic models on the generic path. DeepSeek V4.1 Flash remains isolated to its dedicated module.

### Model-specific test gate

Before acceptance, add positive and negative coverage for:

- exact/namespace/provider-scoped IDs, unknown point versions, and adversarial suffixes;
- free/highspeed/date variants and cross-provider non-inheritance;
- legal/illegal reasoning values and route-specific defaults;
- native modalities vs working endpoint bridges;
- request fields, output reservations, automatic/explicit cache behavior;
- replay equivalence across proven aliases and rejection after a real model switch;
- live > snapshot > bundled precedence and an unknown live ID fallback.

Run `npm run check:models`, `test/infra/model-registry-sync.test.ts`, `test/infra/model-facts.test.ts`, and `test/runtime/open-models-optimizations.test.ts` in addition
to the line's own catalog/mapper tests. A green catalog test alone is not evidence of runtime quality;
online A/B remains a separate, explicitly reported measurement step. If the new line also introduces
runtime guardrails, cache/compaction policies, preset changes, or settings under the 「运行增强」
(Agent runtime) page, follow `.dsh/skills/maintain-runtime-and-presets/SKILL.md`.

## 2. Freeze the contract first, then work in parallel

The single biggest scheduling decision: **types and constants go first, alone, and get frozen**.
Everything else depends on their names. Get the names wrong and every parallel worker returns
conflict-ridden work.

```
Wave 1  src/shared/<line>-contracts.ts + src/host/providers/<line>/{types,model-catalog,token-store}.ts
        -> the ONLY wave that runs alone. Freeze every export name here.
Wave 2  A: client/oauth/adopt/account-pool   B: mapper/cache-stats   C: client UI (**)
        -> three workers, disjoint file sets, all importing the frozen names.
Wave 3  adapter + routes + src/index.ts wiring + the shared registration points.
Wave 4  hub card / brand mark / client slots / existing count assertions / README / CHANGELOG.
Tests   contract guards and mapper/cache guards can run beside Wave 2; UI tests beside Wave 3.
```

(*) **File sets must be disjoint.** When a worker needs a constant another wave still owns, do not
let it copy the value — either wait, or let it import once the owner has landed. A duplicated
constant is two sources of truth for one upstream fact.

(**) **UI workers must not invent protocol.** They read the frozen DTOs. Capabilities are never
inferred from a model name — the host sends a `hint`/capability field and the card renders it.

## 3. The registration points (the complete list)

Miss one and the feature is silently absent — there is no error, just a line that does not work.

| File | What to add | If missed |
|---|---|---|
| `src/index.ts` | imports; store/pool construction; adapter + `claimProviderRoute` + `register<Line>Routes`; hub summary entry; dispose; export tail | the line does not exist at all |
| `src/shared/contracts.ts` | the provider id in the id vocabulary **and** in `LINE_PROXY_PROVIDER_IDS` | the shared proxy section cannot be used by the line; ids drift from the vocabulary |
| `src/host/common/model-request-control.ts` | one id in `CONTROLLED_PROVIDERS` | no concurrency gate / queueing |
| `src/host/common/request-diagnostics.ts` | one id in `DIAGNOSTIC_PROVIDERS` | no `[provider-diagnostics]` logs |
| `src/host/common/prompt-cache-policy.ts` | one `PROMPT_CACHE_POLICIES` entry (mode, scope, TTL, static prefix, affinity, hint) | the line silently loses prefix-cache protection: no warmup, no hint, no affinity — and nothing errors |
| `src/host/common/cache-liveness.ts` | official provider TTL / multi-upstream gateway membership (`MULTI_UPSTREAM_GATEWAYS`) / model baseline TTL when applicable | idle expiry watchdog, wait warmup, warm-cache compaction route protection, and deferred pruning cannot detect cache liveness accurately |
| `src/host/common/model-facts-data.ts` | one route-scoped record per model/alias/dynamic route, with per-field evidence | capabilities are guessed from a familiar name, and defaults/limits drift across routes |
| `src/host/common/model-capability-tier.ts` | exact IDs (`EXACT_MODEL_TIERS`) or provider-scoped aliases (`PROVIDER_SCOPED_TIERS`) for every concrete model (never dynamic/stealth routes) | adaptive A/B guardrails and dual-watermark soft ratios silently fall back to generic defaults; `npm run check:models` fails |
| `src/host/runtime/open-models/identity.ts` & `profiles.ts` | for open-weight or profiled models: exact IDs or provider-scoped aliases plus a matching `OPEN_MODEL_PROFILES` entry | unknown versions inherit tactics, or a real model misses its intended profile; `npm run check:models` fails |
| `src/host/runtime/guards/ptc-sdk-cache-guard.ts`, `timeline-cache-guard.ts` | the id in each guard's provider list | cache-mutating tool results are no longer protected on this line |
| `src/entries/tool-result-pruner.ts` & `src/host/runtime/cache-warmup/deferred-batch-pruner.ts` | the id in `DEFAULT_SKIP_PROVIDERS` (and `THINKING_SIGNATURE_PROTECTED_PROVIDERS` if upstream validates thinking signatures) | pruned tool results break the line's replay / stable-prefix or thinking-signature assumptions; `npm run check:models` fails |
| `src/client/common/model-vendors.ts` | vendor prefix/family rule when introducing a new model vendor | new models fall into `Other` in the grouped model checklist; `model-registry-sync.test.ts` fails |
| `src/client/hub/providers.tsx` | one `HUB_PROVIDERS` entry | no card, no settings page |
| `src/client/hub/brand-icons.tsx` | `HubProviderId` union + `PROVIDER_BRANDS` entry carrying the vendor's **official** mark (§6.7) | blank/generic tile, or a monogram next to real vendor artwork |
| `src/client/features/session-quota/adapters.ts` | the line's quota sources (what the session panel may read) | the line contributes nothing to the session quota panel |
| `src/client/index.tsx` | import, `LocaleNamespaceMap`, `locale.register`, style install, `conversation.input.right` slot | no badge, untyped locale keys |
| `src/client/locales-ru/<line>.ts` + `locales-ru/index.ts` + `locales-ru/hub.ts` | the Russian dictionary **and both registrations** | the Russian UI falls back to English for this line |
| `src/host/common/i18n/zh.ts`, `en.ts`, `ru.ts` | host-side user-visible message keys (`zh` is the compile-time source of truth) | host messages stay hard-coded English, outside the type check |
| existing count assertions | one item in each: `test/client/client-registration.test.ts`, `test/client/russian-locale.test.tsx`, `test/runtime/dsh-023-compat.test.ts`, `test/runtime/timeline-cache-guard.test.ts`, `test/runtime/kimi-cache-guards.test.ts`, `test/runtime/open-models-optimizations.test.ts`, `test/runtime/tool-result-pruner.test.ts` | the suite stays green while the line is half-registered |

Route mounting is **unconditional** even when the line loses the route claim: the card is how a user
signs in the first time, so gating it on winning the route leaves a contested id unconfigurable.

**Find the list for your own line instead of trusting this table.** Run

```bash
grep -rn '<existing-line-id>' src test docs --include=*.ts --include=*.tsx \
  | grep -v '/providers/<existing-line-id>/' | cut -d: -f1 | sort | uniq -c | sort -rn
```

Every file that comes back and that you have not appended to is a registration point you missed. This
command is how the rows above were found; the next line will add rows this table does not have yet.

## 4. Reuse map: what to take, not rebuild

| Need | Use | Do not |
|---|---|---|
| Account pool, rotation, cooldown | `src/host/common/account-pool.ts` (`AccountPoolCore`) or `src/host/providers/_shared/{regional,cli}-account-pool.ts`, `key-pool*.ts`, `endpoint-key-pool.ts` | re-implement rotation |
| Credential & settings storage | `src/host/infra/storage/platform-token-store.ts` (`createPlatformCredentialStore`, `VerifiedCredentialStore`, `VerifiedJsonSettingsStore`, `serializePathOperation`, `writeAtomicPrivateFile`) | write plaintext or non-atomic files |
| Single-key OpenAI-compatible line | `src/host/providers/_openai-chat/{adapter,catalog,client,mapper,routes,token-store}.ts` + `src/shared/single-key-contracts.ts` | copy another line's files |
| Shared host provider helpers | `src/host/providers/_shared/` (`openai-chat-compat-mapper`, `gateway-chat-mapper`, `opencode-*`, `regional-*`, `cli-*`, `oauth-pool-routes`, `device-oauth-routes`, `pooled-api-routes`, `key-pool-routes`, `scoped-remote-compaction`, `daily-checkin`, `{image,video}-tool-helpers`) | duplicate route or mapper boilerplate |
| HTTP routes, SSE lines, JSON, cache stats | `src/host/common/{route-http,sse-reader,json-utils,cache-stats-tracker,scoped-catalog-manager}.ts` (`parseCommonSettingsPatch`, `readStreamLines`) | use per-chunk `buffer.split('\n')` or hand-roll JSON/origin guards |
| Same-origin & loopback guards | `src/host/common/same-origin.ts` (`isSameOriginMutation`, `bearerTokenMatches`, `isLoopbackAuthority`, `isLoopbackOrigin`) | weaken host matching or allow empty bearer tokens |
| Runtime hooks & cache guards | `src/host/runtime/event-host.ts`, `src/host/runtime/guards/cache-guard-shared.ts` | copy event subscription or method-patch wrappers |
| Model list UI | `src/client/common/ModelChecklist.tsx` | hand-roll rows |
| Account card, pool & single-key sections | `src/client/common/` (`AccountPoolSection`, `ApiKeyLineSection` + `useApiKeyLineSection`, `OAuthPoolLineSection` + `useOAuthPoolSection`, `PooledApiLineSection` + `usePooledApiSection`, `useSubscriptionPoolSection`, `DeviceOAuthSectionParts`, `KeyPoolLineSection`, `SimplePoolSection`) | fork the card or repeat form state |
| Shared base client locales | `src/client/common/base-line-locales.ts` & `src/client/locales-ru/base-line.ts` | re-translate identical strings |
| Composer badge | `src/client/common/ComposerQuotaBadge.tsx` / `ApiKeyComposerQuota.tsx` + a testable `selectBadgeFacts` | add a bespoke badge |
| Route reader (client) | `src/client/common/line-api.ts` (`createLineApi` / `createStrictEnvelopeApi`) | hand-roll envelope handling |
| Directory disk snapshot | `src/host/common/catalog-snapshot.ts` | invent a cache file |
| Context window editor | `src/client/common/ContextWindowEditor.tsx` | custom inputs |

Note: do not force-merge wire-sensitive Anthropic mappers, heterogeneous quota/signing code, or compact pairs where adding a wrapper increases total lines. Declare class fields explicitly instead of TypeScript constructor parameter properties so native Node `.ts` type-stripping works cleanly.

Client and host each keep a **hand-written route table**, mirrored by comment. They must be checked
against each other at the end of the integration wave: a mismatch surfaces as a 404 at runtime.

## 5. Traps this repo has already paid for

### 5.1 A sign-in opens the authorization page exactly once

The settings card calls `window.open` on the authorize URL. If the host also opens it from
`/login/start`, every sign-in shows two identical pages. **The host must answer the URL and launch
nothing** (default the route's `openBrowser` to a no-op; keep a named exported opener for
deployments that want the host to launch). `test/infra/login-opens-browser-once.test.ts` pins this for
Claude, Command Code and GLM — add your line to it rather than repeating the bug.

### 5.2 "Process has not started a flow" is not "not signed in"

A flow state machine is process-local: after a host restart it is `idle` while the pool still holds
accounts. Rendering "no sign-in started yet" next to a populated account list is a lie the user
sees immediately. Render **three states**: `idle` + accounts → "the pool already holds N";
`idle` + empty pool → "not signed in yet"; everything else unchanged. Never fabricate `complete`.

### 5.3 A 200 response can still carry no credential

Check the **shape**, not just the status. One upstream answered
`{"accessToken":{"raw":"…"},"refreshToken":{"raw":"…"}}` while the reader only accepted a string,
so a perfectly good HTTP 200 was reported as "no token". Read nested objects, and when a token is a
pair, note which half carries the claim you need to echo back in a header.

### 5.4 Discriminate on payload shape, not on a version field

When an endpoint serves two generations of payload, decide from what the payload **contains**. A
version/`plan_family`-style field can lag the shape change, and trusting it renders the wrong UI
(e.g. a window-based meter for an account that is actually on a credit pool).

### 5.5 Zero is not "unknown"

Absent means "not known yet"; a transmitted `0` means "measured as zero". A hit rate whose
denominator is 0 must render a placeholder, never `0%`. The same rule applies to a cost column on a
line whose upstream publishes no prices: show tokens, or show nothing — never a fabricated amount.

### 5.6 Schema defaults can erase a tri-state

If a settings schema normalizes a missing array to `[]`, "unset" and "empty" become the same value.
A multi-select list wants **three** states — unset, empty, explicit — and `z.array()` can only hold
two. Declare the third explicitly (`z.union([z.array(z.string()), z.const(null)]).default(null)`)
rather than writing a comment that the runtime does not honour.

**Never take "unset means no filter, so the shipped default is `[]`" as the easy way out.** That
advice reads fine until someone wants "none selected" to mean none, at which point the same `[]`
means the opposite and §5.11 becomes mandatory.

The client half of this is easy to miss: the shared checklist's "clear all" used to disable itself
once the count reached zero, which is exactly the state a broken tri-state produces — the button
looked inert rather than wrong, and the bug stayed invisible. A control that disables itself in a
suspicious state hides that state.

### 5.7 Do not restructure the DOM a test selects through

See §6.6 — it is stated once, with the UI rules it belongs to. Moving a control out of its container
to make a row prettier breaks the tests, and the fix is the markup, not the test.

### 5.8 The shared kernel is append-only

`model-request-control.ts` owns a single-line literal array; `request-diagnostics.ts` a union list.
Appending an id rewrites that one line — that is not "editing someone else's logic". Anything beyond
an append means the change belongs in your own directory instead.

### 5.9 A catalog snapshot must be written and read by the same codec

`common/catalog-snapshot.ts` persists whatever you hand it and parses it back with the function you
hand it. Those two are the whole contract, and nothing checks that they are inverses. Qoder's snapshot
wrote raw upstream records (`{ key, display_name, context_config }`) and read them back with the
parser for the **live listing envelope** (`{ chat: [...] }`), so every snapshot parsed to `[]`, was
judged "no usable snapshot", and was discarded. The file was always present and always correct; the
rehydration path had simply never once succeeded, which made every cold start begin from the bundled
table.

Write the pair together and test them as a pair. `persistedQoderModelRecord` /
`parsePersistedQoderModelEntries` in `src/host/providers/qoder/model-catalog.ts` is the shape to copy.

**Write the test with the production serializer, never with hand-written JSON.** A hand-built fixture
proves that the fixture round-trips; it cannot prove that what the writer emits is what the reader
accepts. The hand-written version passed while the real path was broken.

### 5.10 A whitelist and a fallback table are not the same id vocabulary

The user's checked-model list is captured against the **live catalog** (ids derived from upstream
`display_name`). The shipped fallback table mirrors a vendor's static list. For the same model the two
can disagree, and nothing makes them agree:

| live catalog (what the user ticked) | bundled fallback |
|---|---|
| `DeepSeek-Flash` | `DeepSeek-V4-Flash` |
| `Qwen3.8-Flash` | `Qwen3.8-Max` / `Qwen3.7-Plus` |

So **never filter the fallback table through the whitelist.** On a cold start there is no live catalog,
the intersection is empty, `listModels` returns zero models, and the harness drops the entire provider
group — the line vanishes from the model picker with no error anywhere. Filter only when the catalog is
live; treat the fallback as an unfiltered placeholder. An explicit "everything off" (`[]`) still wins
in both phases, because that intent does not depend on a vocabulary.

Grep for it before you ship: `listModels`, the settings-card enabled flags, and the hub model counts
must all read one shared rule (`convergeQoderSelection`), not three private ones.

### 5.11 Changing a default that is already on disk is a migration, not an edit

If the old shipped default was `[]` and you change `[]` to mean "all off", every existing install
reads its stored default as a deliberate choice and ends up with **zero models**. The old Qoder
`defaultQoderModelSettings()` returned `[...DEFAULT_VISIBLE_MODEL_IDS]` and that constant was `[]`, so
this was true for literally every user.

Ship a version marker in the same document (`selectionVersion`), treat "no marker" as the old
semantics, rewrite once, and write the marker back. Three rules:

1. **The migration must be idempotent.** The marker is what stops a genuine all-off from being flipped
   back on the next read.
2. **The marker's schema default must be the OLD version, not the current one.** A register-backed
   backend that defaults it to the current version declares stale documents as already-migrated —
   the same upgrade-breaks-everyone bug, just on the other storage path.
3. **Both backends must share one parser.** Qoder had a file store and a `settings.register` scope
   with separate value-shaping code; fixing one left the other broken.

The decision is worth an explicit note in `docs/CHANGELOG.md`: users need to know their previous selection
was reinterpreted, not lost.

### 5.12 A refresh that changes the catalog must announce it, and a cold start must not wait

Two halves of one user-visible symptom ("the line is missing / stale until I open the settings page"):

- **Announce.** Updating the in-process catalog does nothing for a picker that has already read a
  snapshot. Emit `llm/adapters-updated` — but **only when the catalog actually changed**. Emitting on
  every 60-second status poll rebuilds the picker continuously. Compare an id-sequence fingerprint
  before and after; compare the array by content, because a cache hit returns the *same array* and a
  reference comparison never sees a change.
- **Warm.** Do not let the first read wait on the network. Rehydrate the persisted snapshot at startup
  (a local read, milliseconds) and let the upstream refresh run behind it. `void warm...().catch(() => undefined)`
  — never `await` it in plugin setup, and never let its failure bubble into plugin loading.

Put the automatic refresh **behind** the status answer (`QuotaRefresh.start`, not `run`) and call it
with `force: false` so the catalog TTL and in-flight deduplication still apply. A status route that
awaits a network catalog read turns a 60-second poll into a load test.

One more thing worth copying: have the warm-up **return the post-rehydration fingerprint**. If the
caller computes its own baseline first, it gets the pre-rehydration (empty) catalog, concludes the
catalog always changed, and emits unconditionally on every start.

### 5.13 A snapshot codec with no caller is an empty catalog

§5.9 says the writer and the reader must be one pair. It is not enough: the pair must also have a
**production caller**. A line can ship `serialize<Line>CatalogSnapshot` / `parse<Line>CatalogSnapshot`,
test them green against each other, and still hand the adapter an empty catalog, because nothing ever
calls the writer at startup and nothing feeds the parser's output back into the adapter's model list.
Every unit test passes; the line appears in the picker with zero models.

The guard is a caller, not a test: at plugin setup, rehydrate (local read, never awaited behind a
network fetch — §5.12) and assert in a test that the adapter's catalog is non-empty after
rehydration, using a snapshot the production writer produced.

### 5.14 A shared widget's number can be the complement of yours

`common/ComposerQuotaBadge.tsx`'s `quotaLevel()` judges the **remaining** percentage. A line that
tracks **used** percentages passes them straight through and gets the polarity exactly backwards: 96%
used renders `normal` while 3% used renders `danger`. Nothing throws, and a reader who only looks at
the finished card sees plausible colours.

When a line feeds a shared widget, state in the line which quantity the widget expects, convert at the
boundary, and assert **both** ends of the scale (3% used → normal, 96% used → danger). Do not "fix" the
shared widget's semantics to match one caller.

### 5.15 The host fetch wrapper takes `(url, init)`, not a `Request`

The DSH host wraps `fetch` and normalizes its first argument as a URL. Passing a `Request` object
fails with `Failed to parse URL from [object Request]`, and the failure can hit quota, catalog and
chat at the same time when they share one signed transport. Build a `Request` only for the signer if
it needs `Headers`, then send the original URL plus a plain init:

```ts
const signed = new Request(url, { method, headers, body })
sign(signed, body, credentials)
const init: RequestInit = {
  method,
  headers: Object.fromEntries(signed.headers.entries()),
  body,
}
return fetch(url, init)
```

Assert in the transport test that the input is a string/URL and **not** `instanceof Request`. Cover
the quota/catalog helper as well as chat; a shared helper that breaks all three is one bug with three
symptoms. This is a runtime-wrapper contract, not a TypeScript error, so only an integration test or
a real route catches it.

### 5.16 Concurrency limits belong to the account, not the conversation

CodeArts counts concurrent sessions per account (3) by `x-ot-session-id`. A line that derives that id
from the conversation opens a new slot for every chat; after three conversations the upstream returns
`TM.00001041` and every request looks broken. `Chat-Id` / `Session-Id` may stay conversation-scoped for
cache affinity, but the upstream concurrency identity must be stable per credential.

Rules:

- Derive `x-ot-session-id` (and the matching `user-session-id`) from stable account fields — domain,
  user id/name, or the DPoP key — never from a per-turn or per-conversation id.
- Send it on **every** signed request, including catalog and quota reads; mark it before signing if
  the gateway signs extra headers.
- Test same credentials → same id, different account → different id.
- Classify `TM.00001041` (HTTP 400 or an SSE error frame) as a retryable limit with a readable
  message. Do not leave it as a `PROVIDER_ERROR` that dumps raw gateway JSON into the chat.
- A stable id prevents future slots; it does not instantly free slots already held by other IDE
  sessions. Tell the user to close those sessions or wait for the release window.

### 5.17 A bare alias and its dated variant have different capabilities

`deepseek-v4.1-flash` is the 131K text alias; `deepseek-v4.1-flash-1017` is the 1M image variant.
Treating the bare alias as 1M both overstates the context budget and invites an upstream multimodal
rejection. This is the §1A identity rule applied to a fallback table: every row needs its own
context, output and modality values, and a suffix must not inherit from its neighbour (or vice versa).

Pin the fallback row in a test (`contextWindow`, `maxOutputTokens`, `supportsImages`). If the UI says
"conservative budget" while showing the larger variant's number, the fallback table is lying.

## 6. UI coherence: a new line must look like it belongs to the set

A line whose card has its own layout language reads as a different product bolted on. Every card in
this plugin is the **same shape**: a title row (heading + action buttons), one quiet line, the
content, then an optional collapsed "more" block. Match it; do not invent a second one.

### 6.1 The card skeleton

| Part | Rule |
|---|---|
| Section container | `<section className="dsha-group">` with a `<div className="dsha-grouphead">` holding `<h3>` + actions. Never a bespoke wrapper. |
| Actions in the heading | At most **two** buttons. `.dsha-grouphead` is `justify-content:space-between`; a third wraps and breaks the row. If you need more entry points, demote one to a preference (a `<select>` in a `.dsha-pref-row`) or move it into the content. |
| Login entries | Live in the **account card's heading row**, through `AccountPoolSection`'s `renderLoginActions`. There is **no separate "Sign-in" section** — a second section for the same job is the single most common way a new card looks heavier than the rest. |
| Sign-in progress | Temporary content: render the `pending` / `complete` / `error` block **only when it exists**. At `idle` it must contribute zero height, so the resting card is just "heading + list". |
| Empty state | One `.dsha-empty` line. |
| Extra explanation | `<details className="dsh-...-details">` collapsed under the content, never a fourth grey paragraph under the heading. |

### 6.2 Typography and density

- **One quiet line under a heading at most.** If two or three sentences are needed, one stays and the
  rest move into the collapsed block or beside the control they explain. "Shorter" and "collapsed"
  are allowed; "deleted" is not — these sentences usually say *why a number is missing*.
- **A row value never wraps.** `.dsha-value` is single-line. If it would wrap, the sentence does not
  belong in that row — move it out rather than shrinking the font.
- **Test before adding a sentence**: does it change what the user should do, believe, or expect? If
  not, it belongs in the collapsed block, not on the card.
- Amounts that the upstream does not publish are **never fabricated**: show tokens, or show nothing.
  A `0` produced by an unpublished price is worse than an empty cell.

### 6.3 Reuse the shared visual vocabulary

Model rows (`common/ModelChecklist.tsx`), account cards and their quota bars
(`common/AccountPoolSection.tsx` + `common/styles.ts`), the composer badge
(`common/ComposerQuotaBadge.tsx`), the context-window editor, and the `.dsha-*` primitives are
already themed. A new line adds **only** its own prefixed classes (`.dsh<abbrev>-*`) for what nothing
else has, and declares no shared class twice.

### 6.4 Do not duplicate one fact in two places

If the checked-model list already shows a model's capabilities, do not render a second capability
block underneath. A duplicated fact costs height, drifts apart, and reads as two features. Keep the
single most useful presentation and delete the other.

### 6.5 Pin the shape with an assertion

A screenshot is not a guard. Assert the structural facts your card depends on — e.g. that the removed
section is gone (`expect(node.textContent).not.toContain(<heading>)`), that the heading row holds
exactly two buttons, that a `0`-denominator rate renders the placeholder and not `0%`. Without an
assertion the next person adds the section back.

### 6.6 Changing a card the tests select through

UI tests here locate controls by class and container (`x.querySelector('.dshglm-paste button[aria-expanded]')`).
Restructuring the markup to "look tidier" can break them, and the correct response is to **fix the
markup** (keep the control inside the container the test names) rather than relax the test. Read that
line's test file before restyling its card.

### 6.7 Use the vendor's official mark, not a letter

Every card in this set carries the vendor's real artwork; a monogram tile reads as an unfinished
placeholder next to them. Fetch the vendor's own icon (usually the `<link rel="icon">` target on their
home page), inline it as a data URI on `ProviderBrand.image` with `fit`, and record the provenance in
the entry: the URL, the fetch date, the byte count and the sha256.

Three rules, learned the hard way:

1. **Never infer the icon from a URL's response size.** Qoder's `/favIcon.svg` answered with the whole
   HTML page (73 KB), and an earlier note concluded "the icon is 73 KB, too large to inline". A size
   that large for an SVG is a symptom of the request returning something that is not the icon: check
   the `Content-Type` / the first bytes, and follow the `<link rel="icon">` the page actually uses.
2. **Delete the old monogram, do not keep it as a fallback.** A leftover `monogram` string in the entry
   makes it ambiguous which one is the brand, and a future reader will "restore" it.
3. **Pin it with an assertion**, e.g. the card renders a data URI and no longer contains
   `dsh-hub-brand-mono`. A screenshot cannot stop the next person from reverting to a letter.

If the vendor really ships no usable mark, say so in a comment with what you looked at — that is a
different statement from "a letter looks fine here".

### 6.8 The grouped model selector is the default look, not an upgrade

`common/ModelChecklist.tsx` has two modes. Without `groupByVendor` it renders the compact flat list;
with it, the split view used by the other subscription cards: search, All/Enabled tabs, vendor column,
per-vendor counts and batch select/clear. A new line that only passes `items` technically works but
looks like a different product next to the established picker.

Pass `groupByVendor` and implement `onToggleGroup` with the shared `nextGroupSelection`. Let the
shared vendor rules derive groups from model ids; do not hand-write a second vendor map. Assert the
split view (`dsh-mcl-is-split`), the search input, at least two vendor tabs, and a whole-group toggle.
A flat list is a UI regression even when every model toggles correctly.

## 7. Verification

The line is done when all of these pass, and the recorded baseline is unchanged except for your
line's own additions:

```powershell
npm run typecheck                                # host + client + test + scripts (use `npx tsc -b --force` after shared type edits)
npm run check:models                             # verify cross-registry sync across facts, capability tiers, profiles, cache policies & pruner guards
npx vitest run --reporter=dot                    # full offline suite (including test/pbt/ and model-registry-sync.test.ts)
npm run build
npm pack --dry-run                               # verify the line and its types ship cleanly
git diff --numstat src/host/common/ src/client/common/   # must show only append-only hunks
```

When touching parsing, budgeting, hashing, prefix-cache, SSRF, or replay hot paths, compare before/after with `node scripts/benchmark.ts --out <file.json>` and `--compare <baseline.json>`. For `fix:` regressions or subtle state-machine invariants, prefer adding a deterministic property test under `test/pbt/` via `test/pbt/fast-pbt.ts` (fixed seed, injected/fake clocks).

Record the **baseline counts** before starting (`test files / tests passed`) and compare after; a
line that adds features while dropping tests is a regression that looks like progress.

Three verification habits this repo paid for the hard way:

- **Prove the guard can fail.** Flip the implementation back to the broken version and watch the new
  test go red before you accept it as green. A regression test that passes against both versions is
  decoration. (`expected 0 to be greater than 0` was the Qoder cold-start guard failing correctly.)
- **Run the real artifact, not a reconstruction.** Where a file someone else wrote is involved (a
  persisted snapshot, a credentials file, a settings document), test against a real one or one written
  by the production writer. Hand-built fixtures pass while the real path is broken.
- **Re-read the response, do not just start the process.** After fixing a host-side bug, restart the
  host and check the actual payload (`curl` the route, read the JSON) for a field only the new code
  emits. A rebuilt bundle is not a loaded bundle, and "it works now" without that check is a guess.

For a visual change, the durable guard is an assertion, not a screenshot: assert that the removed
section is gone (`expect(node.textContent).not.toContain(<heading>)`), so the next person cannot
reintroduce it silently.

## 8. What to write down

- `docs/<line>-line-plan.md` — the evidence for every upstream constant (URL or `file:line`), the
  decisions taken, and a **risks / left-unverified** section.
- `README.md` — a line in the overview table, a section stating what the line can and cannot do,
  and any licensing or non-public-endpoint risk in plain language.
- `docs/CHANGELOG.md` — one concise, plain-language, user-facing entry under `## Unreleased` (no internal symbols, file paths, or test counts; keep technical details in `docs/archive/changelog-technical.md`).
- `docs/provider-protocol-test-matrix.md` — a row for the line.
- The plan's "left unverified" list is the first thing the next person should read. Keep it honest.

## 10. Cache parameters are per-vendor facts, not a house style

Every OpenAI-compatible gateway looks the same in a `curl` and differs entirely in how it caches. Do
not reason from "they are all OpenAI-compatible" — a line that sends the wrong shape is silently
ignored at best and a 400 at worst, and neither shows up in a unit test you wrote from memory.

Check the vendor's own documentation before choosing, and record the URL and date in the line plan:

| vendor | what its docs actually say |
|---|---|
| Volcengine Ark | implicit cache is automatic; Chat/Responses take an optional `prompt_cache_key` that only adds **routing affinity** (≤15 req/min per value, must be an unreadable internal id). Explicit cache exists **only** on the Responses API (`caching.type`, needs pricing enabled). Read hits from `usage.prompt_tokens_details.cached_tokens`; an HTTP 200 or a response id is **not** evidence of a hit. |
| Tencent TokenHub | OpenAI protocol: **top-level** `prompt_cache_options: {mode:"implicit", ttl:"5m"\|"1h"}`. Anthropic protocol: **top-level** `cache_control`. The same marker placed inside a `messages` content block is **ignored** — the most common silent failure on this vendor. Write/read counts live in `prompt_tokens_details.cache_write_tokens` and `cached_tokens`. |
| Alibaba Bailian | explicit cache via `cache_control: {type:"ephemeral"}` in content blocks: at most **4 markers**, each cache block ≥ **1024 tokens**, TTL 5 minutes and reset on hit; explicit and implicit are mutually exclusive. |
| Baidu Qianfan | prefix cache is a **separate endpoint** (`POST /v2/caching`, `mode: common_prefix`, `ttl` 3600–604800s), returning a cache id — not a request field. Whether a plan/package endpoint offers it at all is a different question from whether the public API does. |

Rules that follow:

1. **A cache switch behind `mode === 'explicit'` is dead code unless something can set that mode.** If
   the only surface is a plugin config file, the feature exists for nobody: put the toggle on the card
   (default off for anything unverified) *and* honour the config override.
2. **Report writes separately from hits.** A vendor that returns `cache_write_tokens` (or
   `cache_creation_input_tokens`) is telling you about a cost, not a win; folding writes into the hit
   rate makes the number meaningless.
3. **Degrade on an explicit rejection, not on a guess.** When a plan endpoint may not share the public
   API's field support, send the field, and on a 400/422 that names *that field* retry once without it
   and remember the answer for the process. Match on the field name only — a context-overflow 400 must
   never be mistaken for a cache disagreement.
4. **"Not verified" is a legitimate deliverable.** A plan endpoint that documents no cache parameters
   gets prefix stability and hit accounting only, and the line plan says so in one sentence. Inventing a
   plausible field is the one option that is always wrong.

## 9. Line shapes beyond the first template

Most new lines are one of five shapes. Pick the shape first: it decides the credential model and the
quota card, which are the two things that are expensive to change later.

### 9.1 The quota lives on the account's cloud control plane

Several plan products never tell the inference key what the plan has used; they answer only the
account's own cloud credentials (an AccessKey pair, a SecretId/SecretKey, an AK/Secret), over a signed
control-plane call:

| vendor | control plane | action / shape |
|---|---|---|
| Volcengine Ark | `open.volcengineapi.com`, `ark`, `2024-01-01` | `GetCodingPlanUsage` / `GetAFPUsage`, HMAC-SHA256 signed request |
| Tencent TokenHub | `tokenhub.tencentcloudapi.com`, `2026-03-22` | `DescribeTokenPlanList` / `DescribeTokenPlan`, TC3-HMAC-SHA256 |
| Alibaba / Bailian | `GenerateCLIAccessToken` then the console gateway | ACS3-HMAC-SHA256, then a bearer console token |

Rules: the inference key and the account key are **separate credential fields**; the account key never
enters a DTO, a status payload or a log. Without it the quota route returns `null` and the card shows a
placeholder — never `0`. Put the signing in a pure function and test its **structure** (canonical
request, signed headers, derived scope, determinism, a changed key changes the signature); without an
official test vector, do not claim the signature matches the vendor's. Cache any exchange token by
(credential, region) with an expiry.

### 9.2 There is no quota API at all

Some products publish usage only inside a web console session (Baidu Qianfan is one). Do **not** invent
a meter: ship `quotaSupported: false` as a literal, render one sentence saying where the number lives
instead, and pin it with a test asserting the progress-bar class is absent. A bar at 0% is a lie; a
sentence is not.

### 9.3 The line works with no credential

A keyless line (free tier with an optional key) must be expressible in the credential store, or the
adapter will demand a key it does not need. Model it as "usable, zero credentials" rather than storing a
fake empty string, and let the card say so. Its catalog may still be live: a keyless `/models` route is
the cheapest way to keep a fallback table honest.

### 9.4 One vendor, several deployments

Two regions, two plans, three consoles — one provider id, one settings enum, one **table** of
deployments. Switching a deployment changes a table lookup, never a branch: if you find yourself writing
`if (deployment === 'cn') … else …` in three files, the table is in the wrong place. Keys usually carry
no deployment, so the deployment is user state, not credential state — and the quota card follows it.

### 9.5 One line, several wire protocols

A catalog that names the shape per model (`chat-completions` / `responses` / `messages`) is the only
correct source of that decision — never the model name, never a hard-coded family list. Route by the
**declared shape**, reuse the parsers already in the tree (`codex-chatgpt`'s Responses stream,
`relayone`'s Anthropic state machine) instead of writing a third SSE reader, and fall back to another
shape only on an explicit "this shape is not served here" answer (`404`/`405`/`415`/`400`/`422` with
that meaning) — a context-overflow `400` must never be retried on another protocol.

### 9.6 Parallel fan-out: workers own directories, the Lead owns the append points

When several lines land at once: each worker owns `src/host/providers/<id>/**`,
`src/shared/<id>-contracts.ts`, `src/client/providers/<id>/**`, `test/providers/<id>/**` and its plan
doc — and nothing else. Shared files (§3) are edited in **one** integration pass by the Lead after the
workers finish. Give N workers the shared files and they serialize on the same append points, every diff
conflicts, and the count assertions end up appended twice.

Two consequences worth planning for:

- A worker cannot prove its line works end-to-end; it proves the unit surface (mapper, catalog codec,
  settings migration, card rendering) and hands over a **registration list**. The integration pass is
  where "it runs" first becomes true.
- The integration pass runs the full suite against the recorded baseline (`test files / tests passed`).
  A line that adds features while the total drops is a regression that looks like progress.

## 11. Worked case: CodeArts OAuth + signed STS + credit pool (2026-12)

This line exercised every seam at once: browser OAuth with PKCE + DPoP, STS temporary credentials,
Huawei `SDK-HMAC-SHA256`, a dynamic model catalog, a credit quota endpoint, a multi-account pool and
the shared settings card. The sequence that worked:

1. **Collect evidence before writing code.** Read the official CodeArts custom-model docs, the
   `dsh-codearts` reference and CodeArts2API's reverse-engineering notes. Record each endpoint, header
   and signing rule in `docs/<line>-line-plan.md`, including which parts remain unverified.
2. **Freeze the DTOs and constants first.** Shared status/login/account/model types, provider id,
   route prefix and fallback ids. Parallel UI work then never invents its own vocabulary.
3. **Land the host transport before the card.** OAuth, STS refresh, signing, catalog, quota, mapper
   and adapter. Use the real `fetch` signature the host exposes (§5.15), not a `Request` object.
4. **Make the UI the same object as its siblings.** Hub card, account card, grouped selector (§6.8),
   context editor, composer badge, official mark and three locales. Count assertions are part of the
   registration, not cleanup.
5. **Drive the failure loop from real symptoms.** `[object Request]` → use URL + init; 1M context on
   the bare V4.1 Flash alias → use 131K for the text alias and reserve 1M for `-1017`; `TM.00001041`
   → stable account-scoped `x-ot-session-id` and a readable limit error.
6. **Re-run the artifact, not just the unit suite.** After rebuilding, reload the plugin and check the
   actual settings card/quota route. A green suite did not catch any of the three runtime-contract
   failures above; the user's screenshot did.

The reusable lesson: treat the host fetch contract, upstream session identity and fallback-model
aliases as **runtime contracts**. Unit tests prove the shape you wrote; they do not prove the wrapper
or the gateway accepted it.
