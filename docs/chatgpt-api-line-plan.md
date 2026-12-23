# ChatGPT API line plan

## Scope

`chatgpt-api` is an independent OpenAI Platform line. It does not read `codex-chatgpt`
accounts, does not use the ChatGPT subscription backend, and never sends subscription
routing headers. Each account owns its API key and Base URL; requests go to
`<baseUrl>/v1/responses` with `Authorization: Bearer <key>`.

## Evidence

- Compaction guide: https://developers.openai.com/api/docs/guides/compaction
  - server-side compaction is enabled with `context_management` and `compact_threshold`;
  - the response stream carries an encrypted `compaction` item;
  - stateless input-array chaining appends output items, including the compaction item;
  - `store=false` keeps compaction compatible with zero data retention.
- Responses create reference: https://developers.openai.com/api/reference/resources/responses/methods/create
  - `context_management` is an array of `{ type, compact_threshold }`; `compaction` is the
    currently supported type and the minimum threshold is 1000.
- The existing `parseResponsesStream` reader in `codex-chatgpt` is reused rather than
  copied (the same cross-line parser reuse already used by `relayone`).

## Request shape

- `model`, `input`, `stream: true`, `store: false`
- `instructions` for the leading system prompt plus shared GPT engineering guidance
- function tools, `tool_choice: auto`, `parallel_tool_calls: true`
- `max_output_tokens` when DSH sets a cap
- `reasoning: { effort, summary? }` from the session choice or the line default;
  GPT-6.3 Astra and GPT-6.2 Astra/Sol expose `low` through `max` (no `none`), including the highest `max` tier.
  GPT-6.3 Astra additionally exposes `persistent` as the final picker level; it sends
  `reasoning: { experimental: { persistent: { deadline: "24h" } } }`, `background: true`,
  and the hosted `clock` tool, and omits both `reasoning.effort` and `max_output_tokens`.
  Its SSE stream resumes the same background response with `GET /v1/responses/{id}?stream=true&starting_after=<last non-keepalive sequence_number>` (at most 8 reconnects), never re-posts after a response ID exists, and best-effort cancels an unfinished job when the local consumer aborts, times out, or cannot resume.
- `text: { verbosity }` only for models whose catalog entry declares support
- `service_tier: priority` only when the user enables priority processing
- Stable prefix: GPT-6.2+ places leading instructions in the first `developer` input
  message, because top-level `instructions` are appended after `input` and billed uncached
  on those models. Earlier models keep the top-level field.
- `prompt_cache_options.ttl` (`30m` / `12h`) on GPT-5.6+; deprecated
  `prompt_cache_retention: '24h'` only on the documented older model set. `auto` sends
  neither field and leaves the model/org default in place.
- `prompt_cache_key` on models before GPT-5.6, where it is the documented routing control;
  GPT-5.6+ routes cache automatically and the key is omitted.
- A session is pinned to the account that last served it; the mapping is persisted under
  `storages/chatgpt-api-affinity.json`, so a host restart still prefers the account holding
  that session's cache. The file stores only SHA-256 session hashes and pool account ids,
  never credentials. Rotation only moves after that account is ineligible or fails.
- The settings card aggregates `usage.input_tokens_details.cached_tokens` and
  `cache_write_tokens` into a cache hit-rate panel. Requests with no cached-token field are
  reported as unmeasured, not as a 0% hit.
- `include: ['reasoning.encrypted_content']`
- `context_management: [{ type: 'compaction', compact_threshold: 90% of the window }]`

## Replay and failure rules

- The adapter marks every finish envelope with `response.provider = 'chatgpt-api'`.
- The mapper replays output items, including encrypted reasoning and compaction items,
  only from that provider marker. Switching to another line cannot replay them.
- The latest compaction item replaces earlier wire input; DSH keeps the full transcript.
- A 400 that names `context_management` or compaction is retried once without the field;
  the refusal is latched for this process. Other 400s are never retried on another account.
- 401/403 marks the account invalid, 408/429/5xx puts it on cooldown, and only then does
  the request move to another pooled account.

## Left unverified

- No live OpenAI API key was available in this workspace. All protocol tests are offline
  mocks; real server-side compaction, observed cache hit rates, priority processing entitlement
  and exact model context windows need a live key. The hit-rate panel reports what the API
  returns, but only a live run can establish the real percentages.
- No live key was available to exercise the Persistent reasoning beta. The request shape
  follows the published guide and offline mapper tests only; real 24-hour background work,
  clock-item replay, and billing remain unverified.
- `/v1/models` returns ids but no context or capability metadata. Known ids inherit the
  shipped table; unknown ids use conservative defaults (128K context, 16K output) and the
  user can override the context window in the card.
- The exact billing behavior of server-side compaction is not asserted by this line.
