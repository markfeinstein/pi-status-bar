# Provider usage on stock Pi

The default preset displays one available reading, preferring a provider account report when supported. Run `/status-bar usage` to see all current readings or check usage without displaying the segment. It reads supported account APIs and listens for subsequent rate-limit reports until the active model, layout, or session changes. For passive-only routes, **send a prompt** to receive limits, then run the command. The detail view is a snapshot, not a continuously updating dialog.

To turn off the segment and its automatic account reads, add `"provider_usage"` to `statusBar.disabledSegments`. To show it in a different preset, add it to a `statusBar.layout` array in Pi's `settings.json` and `/reload`. For example, to replace just the secondary group:

```json
{ "statusBar": { "layout": { "secondary": ["provider_usage"] } } }
```

Append to an existing array instead if you want to keep its contents. Subscription quota is pinned to the right edge of the main bar regardless of which group enables it. Other readouts follow the normal wrapping, clipping, and pill rules. `disabledSegments` applies to both. The command also works when a segment doesn't fit.

The quota chip shows **percent remaining** (for example, `Quota 18% left`). In a narrow terminal it may drop the `Quota` prefix, but it always labels the percentage as `left`. The automatic reset countdown follows the chip when it warns. It compares recent percentage-point burn with the remaining percentage points divided by the time to reset: amber above that budget and red at 1.5× or when exhausted. It needs at least three spaced samples spanning two minutes in the same reset window and uses up to 15 minutes of in-memory history. Until then it warns at 80% used. An exhausted window wins; otherwise the window projected to run out farthest ahead of its reset wins. A positive manual-reset credit count appears when reported and when space allows; the footer never redeems a credit.

`API req 24 ↻18s` means 24 more requests before a reported reset in 18 seconds. `tok`, `in tok`, `out tok` and `project tok` are rate-limit units, **not** session counts. `Plan codex 5h 20%` is remaining subscription capacity in a five-hour window, not 20% of the model's context. `Manual resets` is the reported count, including an explicit zero. Balance and spend labels show remaining currency/credits, not time or tokens. `?` means the provider supplied a reset but no remaining value. No timestamp means no countdown. After a reset passes, the window disappears until another report; the detail view explains the expiry. No usable report means no segment.

## Sources and coverage

Inventory: installed stock **Pi 1.11.0**, `pi-ai`'s `providers/all.js` (`getBuiltinProviders`, `getAllBuiltinModels`, `builtinProviders`), individual `providers/*.js` auth declarations, `api/*.js`, Pi's `docs/{providers,subscriptions,extensions}.md` and `dist/core/sdk.js`. This describes the active chat model, not background classification, embeddings, media generation or aggregate billing. Provider availability can depend on Pi configuration. The repository's 0.85 development types lack the newer raw stream hook.

- **K**: Pi API-key/token mode (stored, environment, command, runtime or configured key as supported). **O**: provider sign-in/OAuth. All modes in a row have the same coverage unless split out.
- **C**, **R**, **A**, **G**: HTTP OpenAI-compatible Chat Completions, Responses, Anthropic Messages and Google generative-ai respectively. Other HTTP APIs are named. **H**: `after_provider_response` on HTTP, including retries/errors, *only if returned and forwarded*. Parses [OpenAI](https://developers.openai.com/api/docs/guides/rate-limits/) / [Groq](https://console.groq.com/docs/rate-limits) `x-ratelimit-{remaining,reset}-{requests,tokens,project-tokens}` (durations like `1m2s`) and [Anthropic](https://platform.claude.com/docs/en/api/rate-limits) `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{remaining,reset}` (RFC 3339). No guessing units for bare numeric reset headers, or treating `Retry-After` as capacity. **H only** means conditional API limits; no supported subscription, manual resets, balance or spend read. It is not a claim that the provider emits those fields.
- **S**: `provider_stream_event` when forwarded, checked against provider/API/model. Recognizes documented [Realtime `rate_limits.updated`](https://developers.openai.com/api/reference/resources/realtime/server-events#rate_limits.updated) requests/tokens, remaining and `reset_seconds` on compatible transports. Available as a fallback throughout the table, **not** an expectation that stock Responses, Codex or Gemini emits Realtime events. Normal usage messages count consumption, not quota. For the Codex Responses route, also recognizes Codex’s in-band `codex.rate_limits` snapshots (see below). WebSockets do not depend on H.
- **None**: no supported source in the normal chat path. A gateway/extension that forwards H/S can add coverage. Only the specifically named additional reads below are made. No admin credentials, browser, cookies or dashboard access.

| Provider ID | Auth | Chat transport | Available source / limitation |
|---|---|---|---|
| `openai` | K | R | H: request, token, project token; not billing |
| `openai` | O (direct ChatGPT) | R | H + optional experimental ChatGPT shared-plan quota via a separate Codex login (below) |
| `openai-codex` | O | Codex Responses SSE / WebSocket | In-band plan windows and credits when reported; automatic ChatGPT plan fallback or optional App Server; H on HTTP only |
| `anthropic` | K, auth/OAuth token, O, workload identity | A | H: request, token, input and output token limits; not Claude subscription windows |
| `azure` | K | Azure Responses / C | H only; no Azure management APIs |
| `groq` | K | C | H: requests and tokens may have different windows |
| `deepseek` | K | C | H + [GET /user/balance](https://api-docs.deepseek.com/api/get-user-balance) `balance_infos[].total_balance` by currency |
| `moonshotai`, `moonshotai-cn` | K | C | H + GET `/v1/users/me/balance` `data.available_balance` ([USD](https://platform.moonshot.ai/docs/api/balance), [CNY](https://platform.moonshot.cn/docs/api/balance)) |
| `openrouter` | K, O | A / C | H + [GET /api/v1/key](https://openrouter.ai/docs/api/reference/limits) `limit_remaining`, budget `remaining_usd` and `resets_at` when present; not management-key account credits |
| `vercel-ai-gateway` | K | A | H + [GET /v1/credits](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance) team balance; not provider plan usage |
| `amazon-bedrock` | bearer, AWS profile, IAM/session keys, SDK role/identity chain | Bedrock ConverseStream (Smithy HTTP) | H only; no CloudWatch or Service Quotas reads |
| `google` | K | G | None: Google SDK path doesn't forward successful headers; usage metadata isn't remaining quota |
| `google-vertex` | K, ADC | Vertex SDK | None: same header gap; no Cloud Monitoring reads |
| `google-ai-ultra` | O | Google Interactions | H only; no plan window |
| `github-copilot` | K, O (including Enterprise) | A / C / R | H only; no premium request allowance read |
| `kimi-coding` | K, O | C | H only; no membership windows |
| `meta`, `xai` | K, O | R | H only; no Muse / SuperGrok subscription read |
| `radius` | K, O | pi-messages | H only; Pi's credit pool identifies plan vs PAYG, not quantity |
| `cloudflare-ai-gateway` | gateway K + managed/BYOK upstream | A / C / R | H only; gateway or upstream scope as reported |
| `cloudflare-workers-ai` | K + account | C | H only |
| `fireworks` | K | A / C | H only |
| `mistral` | K | Mistral Conversations | H only |
| `minimax`, `minimax-cn` | K | A | H only |
| `opencode`, `opencode-go` | K | A / C / R / G | H except G; no Zen balance or Go plan windows |
| `ant-ling`, `baseten`, `cerebras`, `huggingface`, `nvidia`, `together`, `xiaomi` | K | C | H only |
| `qwen-token-plan`, `qwen-token-plan-cn`, `qwen-token-plan-individual`, `qwen-token-plan-individual-cn` | plan K | C | H only; no team/personal plan windows |
| `xiaomi-token-plan-ams`, `xiaomi-token-plan-cn`, `xiaomi-token-plan-sgp` | plan K | C | H only; no regional plan windows |
| `zai`, `zai-coding-cn` | plan K | C | H only; no GLM plan windows |
| `typesafe` | K | classifier only | None: no active chat transport |
| `models.json`, proxies, local servers, extension providers, other IDs/modes | K, O, custom, anonymous | any | H/S if Pi forwards the hooks and can resolve the route. No arbitrary account URL. Virtual routes without attributable model events cannot reliably report underlying accounts. |

### Direct ChatGPT sign-in versus Codex

The direct OAuth token authorizes inference and model catalog reads, not the quota lookup. To opt in, set `PI_STATUS_BAR_OPENAI_COMPANION=1` in the environment that launches Pi and run `/login openai-codex` with the **same ChatGPT account and workspace** as `/login openai`. Keep your `openai` model selected. Without opt-in, a usable companion login, and a matching app registration, no companion quota is shown. No Codex executable is needed for this mode.

Like [other Pi extensions](https://github.com/narumiruna/pi-extensions/blob/main/packages/pi-usage/docs/providers/openai.md#companion-setup-and-settings), the companion uses two **undocumented, read-only** ChatGPT endpoints: `GET https://chatgpt.com/backend-api/wham/usage/chatpass/apps` and `GET https://chatgpt.com/backend-api/wham/usage`. They may stop working without notice. Only the Codex access token and its account routing ID go to `chatgpt.com`; neither the direct token nor a refresh token is sent. URLs are fixed and redirects are rejected. The direct token's client ID must match exactly one app registration before the plan read. This is a registration check, not independent proof the logins belong to the same account or workspace.

The status bar shows one **shared plan** window as percent used. `/status-bar usage` shows both reported plan windows and any matched **app reset times** separately. It does not interpret app caps or app percentages as remaining quota. Compare against [ChatGPT usage settings](https://chatgpt.com/settings/usage) if the numbers disagree. Unset the environment variable and restart Pi to disable companion reads.

### Codex setup

No executable or setting is required for Codex quota. A fresh [`codex.rate_limits` event](https://github.com/openai/codex/commit/df000da917952024edd14cb624af8d1e1740a2b5) takes priority. Otherwise the bar gets plan windows from the same [read-only usage endpoint used by Codex](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs): `GET https://chatgpt.com/backend-api/wham/usage`. This undocumented endpoint may change. The fallback only sends the active Pi Codex OAuth access token and account routing ID, to this fixed ChatGPT URL with redirects blocked, and is gated to the unmodified official Codex route. It never reads or consumes manual reset credits. The results are cached and not re-fetched while a stream or cached plan is fresh. Set `PI_STATUS_BAR_CODEX_USAGE=0` and restart Pi for passive-only quota (with no executable configured).

For optional App Server reads instead, set `PI_STATUS_BAR_CODEX_BIN` to the **absolute path of a trusted official Codex executable** supporting [App Server external ChatGPT tokens and `account/rateLimits/read`](https://developers.openai.com/codex/app-server/), then start Pi and select `openai-codex` with Pi OAuth. This extra opt-in authorizes that binary to receive Pi's current access token via local stdio. No executable is discovered on PATH automatically. Without this setting, an account claim, a compatible server or successful external authentication, no Codex account data is shown.

Each read uses an isolated temporary home, Codex home and working directory. It initializes experimental external-token mode, uses `account/login/start` with Pi's token and its own `chatgpt_account_id`, then requires the `chatgptAuthTokens` result before the read. It never uses an existing CLI login, matches by email, answers token refresh requests or consumes reset credits. Pi owns token renewal. `rateLimitsByLimitId` and the legacy `rateLimits` supply primary/secondary `usedPercent`, `windowDurationMins`, `resetsAt` and optional numeric credit balance. Additional buckets retain their IDs; they need not all apply to the selected model. Only `rateLimitResetCredits.availableCount` counts earned resets, never the length of the optional credit list.

### Lifecycle and limits

Enabling the segment starts background reads for supported built-in endpoints using Pi's resolved auth. HTTPS destinations are fixed, redirects rejected and alternate bases/auth-header overrides excluded. Command-only use does not start periodic account reads. Reads are coalesced, at most once per minute on success per active scope, with a 10-second timeout and exponential error backoff up to five minutes. The segment updates countdowns locally each second. Reports expire after five minutes. No network call in rendering and no awaited quota request in a model hook.

One in-memory cache entry covers the active provider, API, model, endpoint and a fingerprint of resolved auth, headers and routing environment. Model/session changes evict it; Pi auth-file changes invalidate it without reading the file. The extension rechecks resolved identity on requests, before publishing responses, on command and periodically while configured. No stored usage history, raw header logs or credential logs. Pi has no universal account-change event or HTTP request ID: invisible changes behind a stable proxy key, ambient SDK identity or concurrent indistinguishable HTTP routes cannot be identified by these hooks. Reload Pi after changing such routes. If a custom provider multiplexes accounts it should expose distinct Pi scopes and forward only attributable reports.
