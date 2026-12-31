# Human Verification Solver (Yunyan)

**Authority:** This file is the single authoritative runtime behavior and
acceptance contract for the opt-in human verification solver. Architecture
rationale and ADR history live in
`docs/superpowers/specs/2026-12-30-human-verification-solver-design.md`.

## Scope and Trigger

Read this contract before changing opt-in human verification solving,
control-plane Cloudflare clearance handling, solver settings/credential
lifecycle, data-plane solver exclusion, replay safety, or Sub2API Turnstile
check-in:

- `src/server/services/controlPlaneDeadline.ts`
- `src/server/shared/captchaSolverSettings.ts`
- `src/server/services/captchaSolverSettingsService.ts`
- `src/server/services/captchaSolverService.ts`
- `src/server/services/controlPlaneShield.ts`
- `src/server/services/platforms/newApiShield.ts`
- `src/server/services/platforms/base.ts`
- `src/server/services/platforms/newApi.ts`
- `src/server/services/platforms/sub2api.ts`
- `src/server/services/checkinService.ts`
- `src/server/services/siteProxy.ts`
- `src/server/services/proxyUsageFallbackService.ts`
- `src/server/services/modelPricingService.ts`
- `src/server/services/proxyBilling.ts`
- `src/server/services/backupService.ts`
- `src/server/services/factoryResetService.ts`
- `src/server/routes/api/settings.ts`
- `src/server/routes/api/accounts.ts`
- `src/server/runtimeSettingsHydration.ts`
- `src/server/config.ts`
- `src/web/pages/settings/CaptchaSolverSection.tsx`

The capability is **explicit opt-in** and default-off. When disabled,
unconfigured, unauthorized, out of budget, or failing, Metapi preserves
fail-closed behavior with the nuanced failure taxonomy below (check-in
`skipped` only for genuine manual-verification/unsupported cases; service,
network, auth, and tunnel faults stay `failed`).

## Implementation Status

### Legend

- **[Implemented]** — enforced by current code and covered by tests.
- **[Target contract]** — invariant requirements every future change must keep;
  today's code satisfies the stated subset unless listed under Known Limitations.
- **[Known limitation]** — accepted v1 behavior that does not satisfy a stronger
  ideal.
- **[Pending]** — not implemented; future work.

### Summary

| Area | Status | Notes |
| --- | --- | --- |
| KV settings, masking, env defaults, backup exclusion | [Implemented] | No schema migration; token and bound URL excluded from backups. |
| Base-URL token binding, base-URL change refusal, connectivity-test token guard | [Implemented] | `captchaSolverTokenBoundBaseUrl`; new token or explicit clear required on URL change. |
| Production HTTPS + explicit loopback test exception | [Implemented] | `CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP=true` + loopback only. |
| Factory reset semantics | [Implemented] | Restores `buildConfig(process.env)` baseline and clears runtime state; env values return, DB-only values gone. |
| Third-party data allowlist, URL sanitization, auth-proxy opt-in, secret redaction | [Implemented] | Settings UI discloses shared data and warning. |
| Ephemeral verification state isolation & cleanup | [Implemented] | Cookies stripped from persistent return; runtime clear aborts tasks/cache/breaker. |
| Replay safety (safe methods allow, non-idempotent deny with opt-in) | [Implemented] | Only login and daily check-in opt in. |
| Control vs data plane solver exclusion | [Implemented] | Streaming + non-streaming + inline billing + usage fallback exclude solver. |
| Deadlines, abort propagation, per-business-task solver budget | [Implemented with limitation] | Covered for check-in, login, verify/health, pricing, usage fallback; some scheduler/direct balance callers lack an outer ALS deadline (see below). |
| Bounded control-plane response read (10 MiB) + separate scan bounds | [Implemented with limitation] | Control-plane shield bounded; direct non-shield `.text()` reads not globally capped. |
| Yunyan protocol client (`/cf_clearance`, `/turnstile`, `/result`, `/balance`, reCAPTCHA paths) | [Implemented] | Yunyan-specific; reCAPTCHA helpers have no active caller. |
| Multi-provider solver abstraction | [Pending] | Future extension only; not claimed in v1. |
| Async/prewarmed billing to eliminate completion-path network wait | [Pending] | Current worst case ~16s bounded (8s pricing + 8s usage fallback), no solver calls. |
| Shared cache/breaker across multiple Metapi instances | [Pending] | In-process only. |
| Dedicated metrics/alerting for solver failures or spend | [Pending] | Console warn + existing check-in events only. |

### Known Limitations

- **Provider-side billing is not cancellable locally**: abort/deadline/runtime
  clear stops local polling and caching and prevents new submissions, but a task
  already accepted by Yunyan may still be processed/billed. Only locally
  provable guarantees are made (no submission when disabled, unconfigured,
  unauthorized, out of budget, cancelled pre-submit, or deadline-insufficient).
- **Yunyan-specific protocol**: client paths, payloads, error codes, and
  solution parsing match Yunyan; no provider adapter abstraction exists yet.
- **Outer deadline gaps**: check-in, admin login, verify/health/model discovery
  routes, control-plane pricing fetch, and usage fallback establish ALS
  deadlines. Direct scheduler/other-service calls to balance/model refresh may
  still invoke the solver bounded only by configured solver timeout (10–180s)
  and 15s per HTTP attempt.
- **Non-shield reads**: the 10 MiB response read cap applies to
  `controlPlaneShield`; direct upstream reads outside it follow their own
  contracts.
- **Ephemeral cookie stripping uses an allowlist**: `cf_clearance`,
  `acw_sc_v2`, `cdn_sec_tc`, `acw_tc`. New ephemeral cookie names must be added
  to the stripping/ignored sets.
- **In-process cache/singleflight/breaker** are not coordinated across
  processes/instances.
- **Legacy hydration shim** applies only to a missing binding key with a valid
  explicit base URL in the same database. Never infer consent from a fallback
  address. Remove this compatibility rule after legacy data has been migrated.

## Configuration Contract

Persist preferences in the existing `settings` KV table (no schema migration)
with environment defaults in `src/server/config.ts` and startup hydration in
`src/server/runtimeSettingsHydration.ts`:

| Setting key | Env default | Runtime field | Default | Handling |
| --- | --- | --- | --- | --- |
| `captcha_solver_enabled` | `CAPTCHA_SOLVER_ENABLED` | `captchaSolverEnabled` | `false` | Boolean; enabling requires a token bound to the effective base URL. |
| `captcha_solver_base_url` | `CAPTCHA_SOLVER_BASE_URL` | `captchaSolverBaseUrl` | `https://cloudflare.pigeonw.com` | Normalized http(s) URL without trailing slashes; production forbids `http:` except explicit loopback test flag. |
| `captcha_solver_api_token` | `CAPTCHA_SOLVER_API_TOKEN` | `captchaSolverApiToken` | `""` | Masked as `captchaSolverApiTokenMasked`; excluded from backups; never returned raw. |
| `captcha_solver_token_bound_base_url` | derived from `CAPTCHA_SOLVER_BASE_URL` when env token present | `captchaSolverTokenBoundBaseUrl` | `""` | Excluded from backups; returned in GET runtime; must equal normalized effective base URL for token use. |
| `captcha_solver_timeout_sec` | `CAPTCHA_SOLVER_TIMEOUT_SEC` | `captchaSolverTimeoutSec` | `60` | Env: parsed/truncated, clamped `10..180` (default 60). API: non-integer/out-of-range -> `400`. Hydration/import: invalid ignored (prior/baseline retained). |
| `captcha_solver_use_system_proxy` | `CAPTCHA_SOLVER_USE_SYSTEM_PROXY` | `captchaSolverUseSystemProxy` | `false` | Boolean; applies only to Metapi -> Yunyan transport. |
| `captcha_solver_allow_authenticated_proxy` | `CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY` | `captchaSolverAllowAuthenticatedProxy` | `false` | Boolean; explicit opt-in to share target HTTP(S) proxy URL containing username/password to solver. |

Additional environment-only operator flag (not a KV setting and not editable via
runtime settings API):

- `CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP`: default `false`. When true, allows
  `http://` solver base URL in production **only** for loopback hosts
  (`localhost`, `127.0.0.0/8`, `::1`).

### Validation Channel Semantics

Use `parseCaptchaSolverBaseUrl` for all four channels. Reject embedded
credentials, query strings and fragments. An omitted or blank environment
value selects the default. An explicitly invalid address cannot authorize
credentials for that default. Requests to the configured provider reject
redirects.

| Channel | Base URL | Timeout |
| --- | --- | --- |
| Env (`buildConfig`) | An invalid address leaves the default URL for display and clears the environment token, binding, enable flag and sharing consent. | Clamped to `10..180` integer seconds (default `60`). |
| Management API (`PUT /api/settings/runtime`, `POST /api/settings/captcha-solver/test`) | `400` with `INVALID_BASE_URL` or `INSECURE_BASE_URL`. | `PUT` rejects non-finite/non-integer/out-of-range (`<10` or `>180`) with `400`. |
| Startup hydration (`applyRuntimeSettings`) | An invalid saved address retains the baseline address and clears active credentials, enablement and proxy sharing. | Non-number/non-integer/out-of-range ignored (baseline kept). |
| Backup import | Skip invalid addresses before writing any associated setting. | Accept only numeric integers in `10..180`. Skip invalid rows before persistence. |

### Token and Base-URL Binding Lifecycle

1. Saving a non-empty `captchaSolverApiToken` via `PUT /api/settings/runtime`
   binds it to the effective normalized `captcha_solver_base_url` and persists
   `captcha_solver_token_bound_base_url`. Commit the supplied solver settings
   in one transaction before publishing them to the running process. If a write
   fails, roll back the solver settings and retain the previous in-memory
   configuration. Return HTTP 500 with a generic error that omits database
   details and credentials.
2. Changing the base URL while a saved token exists and `captchaSolverApiToken`
   is omitted returns `400 TOKEN_BASE_URL_MISMATCH`; no change is applied.
   Supplying a new token re-binds to the new URL; supplying `""` clears token and
   bound URL (if enabled remains true, validation rejects with `400`).
   Changing the URL resets proxy sharing unless the administrator explicitly
   grants it for the new address. The settings form clears the draft token and
   unchecks sharing when the destination changes.
3. `POST /api/settings/captcha-solver/test`:
   - Uses an explicitly provided `apiToken` if present.
   - Otherwise reuses the saved token only when the target base URL matches the
     bound URL; mismatch returns `400 TOKEN_BASE_URL_MISMATCH` and makes zero
     requests to the new host.
   - Calls `POST /balance` with `{}`. A valid response must include a finite,
     nonnegative numeric balance. Only a successful test with the currently
     bound destination and token resets the breaker. Testing a draft credential
     does not change the saved credential's breaker.
4. `isCaptchaSolverConfigured()` requires `enabled === true`, non-empty token,
   valid base URL, and `captchaSolverTokenBoundBaseUrl` equal to the normalized
   effective base URL.
5. `clearCaptchaSolverRuntimeState()` is called when solver settings are saved
   or changed (enable/disable, base URL, token, timeout, proxy flags), when
   backup import applies solver settings, and on factory reset.
6. Hydration:
   - Stored token + matching stored bound -> token accepted.
   - Stored token with a missing binding key (legacy) requires a valid stored
     base URL. An empty or invalid binding does not qualify.
   - Stored token + mismatched bound -> token and bound cleared, solver disabled.
   - `enabled=true` without a valid bound token after hydration -> forced false.
7. Backup:
   - Exclude `captcha_solver_api_token`, `captcha_solver_token_bound_base_url`
     and `captcha_solver_allow_authenticated_proxy` from export and import.
     Ignore `captcha_solver_enabled` on import regardless of row order.
   - File and WebDAV imports preserve local consent and credentials for the
     same normalized address. Commit a changed address, cleared token and
     binding, disabled solver and revoked proxy sharing in the same transaction.
8. Factory reset:
   - Clears business/settings DB rows and resets config via
     `buildConfig(process.env)`, preserving infrastructure fields
     (`authToken`, `proxyToken`, `systemProxyUrl`, external DB runtime) and
     calling `clearCaptchaSolverRuntimeState()`.
   - With no `CAPTCHA_SOLVER_*` env vars: disabled, empty token/bound, default
     URL (`https://cloudflare.pigeonw.com`), timeout 60, proxy flags false.
   - With env vars configured: solver returns to env baseline (including env
     token bound to env base URL). DB-only solver rows do not survive.

## Third-Party Data Boundary

### Data Sent to the Solver [Implemented]

| Endpoint | Body fields (allowlisted) | Purpose |
| --- | --- | --- |
| `POST /cf_clearance` | `url` (sanitized scheme+host+path), `proxy` (normalized HTTP(S) only), `timeout` | Solve Cloudflare full-page clearance for target origin/path. |
| `POST /turnstile` | `url` (sanitized page URL), `sitekey` (validated), optional `action`, optional `cdata`, `timeout`, optional `proxy` | Solve Turnstile token (and optionally combined `cf_clearance`). |
| `POST /recaptcha_v3` / `POST /recaptcha_enterprise` | `url` (sanitized), `sitekey` (validated), `action` (if provided), `timeout`, optional `proxy` | Future caller support; no active caller in v1. |
| `POST /result` | `id` (opaque task id) | Poll task status/solution. |
| `POST /balance` | `{}` | Connectivity/balance test; no task submission (provider documents it as non-billing; not independently verified). |

Request headers: `Content-Type: application/json`, `Accept: application/json`,
`Authorization: Bearer <solver token>`. JSON bodies never carry the API token or
transport proxy credentials. When `captchaSolverUseSystemProxy=true`, Metapi uses
`systemProxyUrl` only for its own local HTTP connection to the solver; that
proxy URL is never inserted into solver JSON payloads.

### Explicitly Prohibited Data

Metapi must never send to the solver:

- Target-site session JWTs, cookies, refresh tokens, passwords, or target API
  keys/Authorization headers.
- Request/response bodies, prompts, completions, or customer business data.
- URL query parameters, fragments, or embedded userinfo (stripped by
  `sanitizeTargetUrlForSolver`).
- Logs, diagnostics, account rows, site configuration beyond the allowlisted
  fields above, or unrelated settings.

### Egress Proxy and Authenticated Proxy Rules

- Effective target proxy resolved by `resolveEffectiveSiteProxyUrl(url)`:
  `accountProxyOverride` (ALS) > `site.proxyUrl` >
  (`site.useSystemProxy` ? `system_proxy_url` : `null`).
- `cf_clearance` requires an HTTP(S) egress proxy; direct or SOCKS proxies skip
  locally without calling Yunyan (`ERROR_PROXY_REQUIRED` /
  `proxy_required` / `unsupported_proxy`).
- `turnstile` passes `proxy` only when effective proxy is HTTP(S); direct/SOCKS
  omits `proxy` (provider may return `ERROR_PROXY_REQUIRED` with no charge).
- If the effective HTTP(S) proxy URL contains username/password:
  - Default (`captchaSolverAllowAuthenticatedProxy=false`): skip locally with
    `ERROR_PROXY_REQUIRED` / `skippedReason: 'proxy_auth_not_authorized'`; zero
    solver requests.
  - Opt-in (`true`): proxy URL is included in the solver payload. Settings UI
    displays a warning explaining credential sharing; public docs disclose it.
- Provider/network errors are sanitized: API token occurrences and URL
  credentials (`//user:pass@` -> `//***@`) are redacted before logging or return.

## Solver Client Contract [Implemented]

`src/server/services/captchaSolverService.ts` owns:

1. **Transport**: POST JSON only; never place proxy credentials or tokens in
   query strings. Each HTTP attempt timeout is
   `min(15_000ms, remaining caller deadline)` (`CAPTCHA_SOLVER_HTTP_TIMEOUT_MS`).
2. **Task lifecycle**: consume business-task submission budget before submit;
   require provider task id; poll `/result` with abortable sleep
   (`pollIntervalMs`, default 1s) until `status === 'ready'` or non-processing
   error, bounded by `min(now + configuredWaitMs, caller deadline)`.
3. **Error codes**: known provider codes plus local codes:
   - Known: `ERROR_KEY_DOES_NOT_EXIST`, `ERROR_KEY_DENIED_ACCESS`,
     `ERROR_ACCOUNT_EXPIRED`, `ERROR_ZERO_BALANCE`, `ERROR_DAILY_LIMIT`,
     `ERROR_RATE_LIMIT`, `ERROR_CONCURRENCY_LIMIT`,
     `ERROR_NO_SLOT_AVAILABLE`, `ERROR_SERVICE_UNAVAILABLE`,
     `ERROR_WRONG_PAGEURL`, `ERROR_WRONG_CAPTCHA_ID`,
     `ERROR_PROXY_REQUIRED`, `ERROR_CF_CLEARANCE_FAILED`, `ERROR_TIMEOUT`,
     `ERROR_CAPTCHA_UNSOLVABLE`.
   - Local/contract: `NOT_CONFIGURED`, `INVALID_URL`, `INVALID_SITEKEY`,
     `UNKNOWN_ERROR`, `CIRCUIT_OPEN`, `NETWORK_ERROR`, `LOCAL_TIMEOUT`,
     `CANCELLED`, `INVALID_RESPONSE`, `SOLVER_BUDGET_EXHAUSTED`,
     `TOKEN_BASE_URL_MISMATCH`, `INSECURE_BASE_URL`, `INVALID_BASE_URL`.
   - HTTP fallbacks: `402` -> `ERROR_ZERO_BALANCE`; `429` -> code containing
     `DAILY` => `ERROR_DAILY_LIMIT`, containing `CONCURRENCY` =>
     `ERROR_CONCURRENCY_LIMIT`, otherwise `ERROR_RATE_LIMIT`; `503` ->
     `ERROR_SERVICE_UNAVAILABLE`; `401` -> `ERROR_KEY_DOES_NOT_EXIST`; `403` ->
     `ERROR_KEY_DENIED_ACCESS`.
4. **Circuit breaker**: open for 10 minutes only on `ERROR_ZERO_BALANCE`
   (`402`) or `ERROR_DAILY_LIMIT` (`429` daily limit). Ordinary rate limit
   (`ERROR_RATE_LIMIT`), concurrency limit, no slot, service unavailable, and
   network errors do not open the breaker. Saving settings or successful
   `/balance` test for the active credential resets it.
5. **In-memory `cf_clearance` cache & singleflight**:
   - Key `${origin}|${normalizedHttpProxyUrl}`.
   - TTL 20 minutes minus 30s expiry skew; max 200 entries (oldest evicted,
     expired entries swept on write); natural time expiry honored.
   - Concurrent `solveCfClearance` for same key share one in-flight promise.
   - `invalidateCachedCfClearance(url, proxyUrl)` removes stale entry.
   - Results are cached only when context is not cancelled; ledger cleanup
     deletes only its own flight entry.
6. **Runtime cleanup**: `clearCaptchaSolverRuntimeState()` bumps generation,
   aborts the current runtime AbortController (cancelling in-flight polls/sleeps),
   clears cache and in-flight maps, and resets breaker. Cancelled calls report
   `CANCELLED` with `skippedReason: 'cancelled'` and do not cache.

## Ephemeral Verification State Isolation [Implemented]

Hard contract:

1. Ephemeral verification artifacts — `cf_clearance`, Aliyun `acw_sc_v2` /
   `cdn_sec_tc` / `acw_tc` challenge cookies, solver task ids, polling state —
   live only in process memory during an operation or in the 20m in-memory
   clearance cache.
2. They must never be persisted in account credentials (`accounts.accessToken`,
   `extraConfig`, `accountTokens`), backups, logs, events, diagnostics, or
   settings; API responses for login/verification must not return them as
   durable credentials.
3. Enforcement:
   - `controlPlaneShield` separates `requestCookieHeader` (in-session response
     cookies + solved clearance for retries) from `persistentCookieHeader`
     (returned `cookieHeader`). `stripEphemeralShieldCookies` removes allowlisted
     ephemeral names before return or merge into persistent headers.
   - `hasUsableSessionCookie` in `newApiShield.ts` and `newApi.ts` ignores
     `cf_clearance`, `acw_sc_v2`, `cdn_sec_tc`, `acw_tc`; cookie-only New API
     login returns and persists only persistent session cookies (tested).
4. Cleanup triggers:
   - Disabling solver or changing solver settings/token/base URL/timeout/proxy
     flags via `PUT /api/settings/runtime`.
   - Backup import applying solver settings.
   - Factory reset.
   - In-flight solver tasks are aborted via runtime signal; polling stops and
     late results are not cached. Already-submitted provider tasks may still be
     processed/billed by Yunyan (see Known Limitations).

## Control-Plane Shield Contract

`src/server/services/controlPlaneShield.ts` is the shared control-plane retry
loop wrapping `withSiteProxyRequestInit` and bounded response reads:

1. **Priority and flow**:
   - Pre-apply cached `cf_clearance` + matching `user_agent` on first attempt
     only when `allowCloudflareSolver !== false`, solver is configured, and
     effective proxy is HTTP(S). Pre-applying cached clearance to first attempt
     is not a replay.
   - Custom challenge handler (Aliyun `acw_sc_v2`) runs first for free local
     parsing; if handler requests retry, replay policy is checked (if not
     allowed -> `challengeBlocked: true` without replay).
   - Cloudflare challenge detection and solver invocation run only when
     `allowCloudflareSolver !== false`, `allowChallengeReplay` is true, and
     solver configured; at most one `solveCfClearance` + follow-up retry.
   - If pre-applied cached clearance still hits a CF challenge, evict cache
     entry, solve once, retry once. If challenge persists or budget/solve fails,
     fail closed (`challengeBlocked: true`).
2. **Cloudflare detection** excludes origin/tunnel errors (`Cloudflare Tunnel
   error`, `Error 1033`, `Argo Tunnel error`) and scans only the first 64 KiB
   (`CLOUDFLARE_DETECTION_SAMPLE_BYTES`) plus headers (`cf-mitigated: challenge`,
   `cf_chl_opt`, `__cf_chl_`, `/cdn-cgi/challenge-platform/`, `Just a moment...`,
   `Attention Required! | Cloudflare`, etc.).
3. **Bounded read**: every response body is read via
   `readResponseTextBoundedWithMeta` with default cap
   `DEFAULT_CONTROL_PLANE_MAX_RESPONSE_BYTES = 10 MiB`; the stream is cancelled
   at the cap, stored text is truncated, and `responseTruncated: true` is
   surfaced. Return `ok: false`, skip JSON parsing and stop before replay,
   even when the prefix parses as valid JSON.
4. **Deadline/abort**: combines request signal, shield option signal, and ALS
   scope signal; each attempt timeout is `min(perAttemptTimeoutMs, remaining
   deadline)`; abort errors release streams/signals in `finally`.

### Replay Safety Matrix

| Operation class | Default `allowChallengeReplay` | Behavior on challenge | Explicit opt-in endpoints |
| --- | --- | --- | --- |
| `GET`, `HEAD`, `OPTIONS` | `true` | May retry after Aliyun local solve or one CF solve | Default for all reads (model discovery, balance/self-log GETs, verify reads) |
| `POST`, `PUT`, `PATCH`, `DELETE` | `false` | Fail closed with `challengeBlocked: true`; **no replay and no solver call** | `NewApiAdapter.login` (`POST /api/user/login`), New API check-in POSTs (`/api/user/checkin`, `/api/user/sign_in`, cookie check-in), `Sub2ApiAdapter` check-in POSTs (`requestCheckinEndpoint`) |

- Non-opted-in side-effecting calls (e.g., token creation/deletion in
  `newApi.ts`) inherit the default deny and must not add the opt-in unless a
  business-idempotency or pre-origin rejection rationale is documented and tested.
- Retry attempt budget: `maxAttempts` default 3 (clamped 1..5), and at most one
  CF solve per outbound control-plane call.

### Bounded Read vs Scan Bounds

| Limit | Value | Scope |
| --- | --- | --- |
| Control-plane response read cap | 10 MiB default (`maxResponseBytes` configurable per caller), `responseTruncated` flag | `controlPlaneShield` all bodies |
| Cloudflare challenge detection scan | 64 KiB (`CLOUDFLARE_DETECTION_SAMPLE_BYTES`) | `isCloudflareChallengeResponse` |
| Turnstile sitekey HTML scan | 256 KiB (`extractTurnstileSiteKeyFromHtml` slice; Sub2API page fetch `maxResponseBytes = 256 KiB`) | Sub2API Turnstile sitekey fallback |
| Aliyun parser scans (`newApiShield.ts`) | Linear scanners (no quadratic regexes); adversarial repeated-openers test passes in linear time | `parseChallengeMapping`, `parseChallengeStringTable` |
| Direct non-shield upstream reads | Not globally capped by the 10 MiB shield cap | Governed by existing upstream-response-safety/proxy contracts |

See [Upstream Response Safety](./upstream-response-safety.md) for data-only
parsing and no-`node:vm` rules.

## Data Plane Boundary, Deadlines, and Cost Accounting

### Control Plane vs Data Plane

- **Control Plane**: admin login, account verify-token/health/session refresh,
  balance, check-in, model catalog discovery, control-plane pricing fetch,
  settings/backup/factory reset.
- **Data Plane**: all downstream inference under `src/server/proxy-core/**`
  including **both streaming and non-streaming model forwarding**, plus
  completion-path inline billing (`proxyBilling` -> `modelPricingService`) and
  post-response usage fallback (`proxyUsageFallbackService`).
- Solver is **excluded** from Data Plane:
  - `proxyUsageFallbackService` passes `allowCloudflareSolver: false` on every
    `fetchJsonWithShieldCookieRetry` call.
  - `proxyBilling` sets `allowCaptchaSolver: false`; `modelPricingService`
    propagates it as `allowCloudflareSolver: false` to shield retries.
  - With `allowCloudflareSolver: false`, `controlPlaneShield` does not pre-apply
    cached `cf_clearance` and does not call the solver (local Aliyun parsing may
    still run for free).
- **Latency contract**: no solver latency on streaming/non-streaming forwarding.
  Completion-path inline pricing fetch has an 8s shared deadline
  (`PRICING_FETCH_TIMEOUT_MS = 8000`, max 1 solver submit historically but
  normally skipped by cost guard) and usage fallback has one shared 8s
  `AbortController` across all token candidates (`SELF_LOG_FETCH_TIMEOUT_MS =
  8000`). Worst-case cache-miss/hanging completion can add ~16s of bounded
  network wait with zero solver spend; full zero-latency isolation is not
  claimed.

### Business Task Deadlines and Budget

Accounting unit is the **Business Task** (not single HTTP request or single
`adapter.checkin()` call). `runWithControlPlaneDeadline()` stores
`{ deadlineMs, signal, solverBudget }` in AsyncLocalStorage; nested scopes
share the outer submission limit and take the earlier deadline. An explicit
zero budget also blocks descendants. Parent cancellation rejects the scope
immediately and prevents queued callbacks from starting. Work already in
progress must observe the signal to stop.

| Business task / operation | Deadline | Solver budget | Notes |
| --- | --- | --- | --- |
| Check-in (`checkinService.checkinAccount`, NewApi/Sub2Api adapters) | 240s (`DEFAULT_CHECKIN_TASK_TIMEOUT_MS`) | max 1 submit shared across proactive refresh + initial checkin + auto-relogin / managed 401 retry | Timeout -> failed `Check-in task timed out`. |
| Admin login route (`POST /api/accounts/login`) | 240s | max 1 submit | Covers `adapter.login`, auto token fetch, and post-login convergence. |
| Account verify-token / health / model discovery | 10s (`ACCOUNT_VERIFY_TIMEOUT_MS`, `ACCOUNT_HEALTH_REFRESH_TIMEOUT_MS`) | max 1 submit | Diagnostics direct fetch 2.5s separate. Remaining < configured solver timeout (min 10s) normally skips solver with `deadline_insufficient`. |
| Control-plane pricing fetch (`modelPricingService`) | 8s (`PRICING_FETCH_TIMEOUT_MS`) | max 1 submit | Inline billing sets `allowCaptchaSolver: false`. |
| Data-plane usage fallback (`proxyUsageFallbackService`) | 8s shared (`SELF_LOG_FETCH_TIMEOUT_MS`) | none (`allowCloudflareSolver: false`) | Single AbortController across all token candidates; abort breaks loop. |
| Solver HTTP attempt | 15s (`CAPTCHA_SOLVER_HTTP_TIMEOUT_MS`) capped by remaining | n/a | Applied to `/cf_clearance`, `/turnstile`, `/recaptcha_*`, `/result`, `/balance`. |
| Solver task wait | `min(configured wait, caller deadline)` | n/a | Abortable sleep; stops on cancel/deadline/runtime clear. |

### Cost Guard and Local vs Provider Billing [Implemented with limitation]

- Before submission, `initSolverExecution()` rejects without calling Yunyan if
  cancelled, deadline expired, or `remainingMs < configuredTimeoutSec * 1000`
  (`LOCAL_TIMEOUT` with `skippedReason: 'deadline_insufficient'`).
- Submission budget is consumed immediately before `POST`; a second submit in
  the same business task fails `SOLVER_BUDGET_EXHAUSTED`.
- Locally provable guarantees:
  - Zero Yunyan calls when disabled, unconfigured, token not bound, circuit
    open, proxy missing/SOCKS/unauthorized, cancelled pre-submit, or
    deadline-insufficient.
  - `/balance` connectivity test submits no task (provider documents non-billing; not independently verified).
  - Within a business task, at most one solver task submission.
- Not guaranteed: zero provider billing for an already-accepted task if the
  local caller later times out, aborts, or clears runtime state. Avoid absolute
  "zero cost" claims.

## Sub2API Turnstile Check-In and Failure Classification

### Turnstile Check-In Contract [Implemented]

When `Sub2ApiAdapter.checkin()` detects `TURNSTILE*` / manual verification:

1. If solver disabled/unconfigured/misinbound: return message matching
   `isManualVerificationRequiredMessage` -> `checkinService` marks `skipped`
   (`manual_turnstile_required`), health `degraded`, no failure alert.
2. If enabled:
   - Resolve sitekey from `GET /api/v1/settings/public` explicit JSON fields
     (`turnstile_site_key`, `turnstileSiteKey`, `cf_turnstile_site_key`,
     `cfTurnstileSiteKey`, `turnstile_sitekey`, nested `turnstile.site_key`,
     `security.turnstile.*`).
   - Fallback: same-origin page fetch bounded to 256 KiB through
     `controlPlaneShield`, then linear static HTML scan (`data-sitekey` /
     `sitekey` literals); never execute scripts.
   - Validate sitekey shape `/^[A-Za-z0-9_-]{8,128}$/` and deny-list
     (`undefined`, `sitekey`, `site_key`, `placeholder`, `default`); invalid or
     missing -> degrade to skipped without calling Yunyan.
   - Call `solveTurnstile` once for site page URL with effective HTTP(S) proxy
     if available (no proxy omitted); consumes shared task budget.
   - Retry only the triggering endpoint once with JSON body
     `{ turnstile_token: token }`.
   - Never solve a second time in the same `checkin()` call; if retry still
     requires Turnstile, degrade to `skipped`/`manual_turnstile_required`.

### Full Failure Classification Matrix

Applies to check-in flows (Sub2API and shared `checkinService`). Health state,
events, notifications, and failure reasons must follow this table; do not
collapse unrelated failures into manual verification or `shieldBlocked`.

| Upstream / task condition | Adapter / task result | `checkinService` status | Runtime health | Alerts / events | `failureReasonService` code |
| --- | --- | --- | --- | --- | --- |
| Reward granted / capped zero reward | `{ success: true, message, reward? }` | `success` | `healthy` | Event `checkin success` (info); no failure alert | `unknown_error` with status `success` -> rendered `执行成功` |
| Already checked in / claimed / 409 recognized | `success: true` or `false` with recognized phrase | `success` | `healthy` (reason 今日已签到) | Refreshes balance; no failure alert; event info; `lastCheckinAt` not advanced in interval mode | `already_checked_in` |
| Site disabled | early return `site disabled` | `skipped` | `disabled` | Event `checkin skipped` (info); no failure alert | `site_disabled` |
| No endpoint / `CHECKIN_DISABLED` / HTTP 404/405 unsupported | unsupported message | `skipped` | `degraded` | Event `checkin skipped` (info); no failure alert | `checkin_not_supported` |
| Turnstile/manual verification required (solver off, missing sitekey, or solver failure) | Turnstile message matching `isManualVerificationRequiredMessage` | `skipped` | `degraded` | Normalized log message `站点开启了 Turnstile 校验，需要人工签到`; info event; no failure alert | `manual_turnstile_required` |
| Cloudflare full-page challenge blocked | challenge failure message recognized by `isCloudflareChallenge` | `failed` | `unhealthy` | Warning `Cloudflare challenge` + error `checkin failed` | `cloudflare_challenge` |
| Cloudflare Tunnel / Error 1033 / Argo Tunnel / unable to resolve | tunnel failure message | `failed` | `unhealthy` | Error `checkin failed` | `cloudflare_tunnel_unavailable` (category `network`; never shield/manual; solver not invoked) |
| HTTP 401 / token expired / unauthorized | failure message; manager/auto relogin gets at most one retry inside same task | `failed` | `unhealthy` | `reportTokenExpired` + error `checkin failed` | `token_expired` |
| Plain HTTP 403 (non-challenge) | failure message | `failed` | `unhealthy` | Error `checkin failed` | `unknown_error` (or matching category if message indicates token/challenge; not manual verification by mere 403) |
| Upstream 5xx / service unavailable | failure message | `failed` | `unhealthy` | Error `checkin failed` | `upstream_error` (if `httpStatus >= 500` or message contains `http 5`/`upstream`/`internal server error`) |
| Network timeout / overall 240s check-in task timeout | failure message / `Check-in task timed out` | `failed` | `unhealthy` | Error `checkin failed` | `network_timeout` |
| Solver circuit open / budget exhausted / deadline insufficient | solver skips or returns error; `cf_clearance` -> `challengeBlocked`; Turnstile -> degrade to manual message | `failed` for CF challenge; `skipped` for Turnstile degradation | per resulting status | per resulting status | `cloudflare_challenge` or `manual_turnstile_required` |

Login failure classification: `normalizeLoginFailure` maps HTML/script anti-bot
challenge evidence to `shieldBlocked: true` with shield message, but must not
classify `Cloudflare Tunnel error` / `Error 1033` as shield-blocked.

## Required Tests and Verification

All automated tests MUST use local mock HTTP servers or mocked fetch only; never
call live CAPTCHA/solver targets.

### Required Vitest Suites

- `src/server/services/controlPlaneDeadline.test.ts` covers cancellation before
  and after callback start, timer cleanup and zero-budget nesting.
- `src/web/pages/settings/CaptchaSolverSection.test.tsx` covers draft token
  and consent reset and blocking tests of a token marked for removal.
- `src/server/services/captchaSolverService.test.ts` — configuration, URL/body
  sanitization allowlist, auth-proxy deny/opt-in, token/base binding, production
  HTTPS + loopback exception, connectivity test mismatch guard, solve flows,
  bounded polling, full 429 classification (daily limit breaker vs ordinary
  rate/concurrency), **natural TTL expiry with fake timers**, cache eviction,
  singleflight, error redaction, budget + deadline-insufficient cost guard,
  runtime clear abort in-flight.
- `src/server/services/captchaSolverDeadline.test.ts` — post-submit deadline
  timeout stops polling (`LOCAL_TIMEOUT`); caller AbortSignal cancellation stops
  polling (`CANCELLED`) with no further `/result` requests.
- `src/server/services/controlPlaneShield.test.ts` — Aliyun-first, CF detection
  (excluding tunnel), cached clearance, stale eviction + single solve, direct/
  SOCKS skip, **non-idempotent POST/DELETE no replay + explicit opt-in**, cached
  clearance first attempt on POST, `allowCloudflareSolver:false` skips cache and
  solver, **ephemeral cookies stripped from returned cookieHeader while still
  sent on retries**, **bounded read truncation (`responseTruncated`)**.
- `src/server/services/platforms/newApiShield.test.ts` — data-only parsing, no
  script exec, fail-closed seed, **linear-time adversarial repeated openers**.
- `src/server/services/platforms/newApi.test.ts` — includes cookie-only login
  returning only persistent session cookies (no `cf_clearance`/Aliyun cookies).
- `src/server/services/platforms/sub2api.test.ts` — Turnstile disabled/enabled,
  sitekey JSON/HTML fallback, missing sitekey degradation, solver failure
  degradation, single solve/retry.
- `src/server/routes/api/settings.captchaSolver.test.ts` — runtime read/mask/
  update, timeout/base URL validation, **token/base URL binding + silent reuse
  refusal + connectivity mismatch (zero requests to new host)**, **production
  HTTPS/loopback rule**, **backup export excludes token+bound**, **backup import
  base-URL change clears token/bound and disables while injecting ignored**,
  **disable clears runtime cache and aborts an in-flight solver task
  (`CANCELLED`, stops polling, no late cache)**, authenticated-proxy consent
  persistence, and `/balance` testing. A forced SQLite write failure verifies
  transaction rollback, preservation of the in-memory settings, and error
  redaction.
- `src/server/services/factoryResetService.test.ts` — **env-unset reset defaults
  + cache/DB clearing** and **env-set baseline restoration**.
- `src/server/routes/api/settings.factory-reset.test.ts` — reset endpoint
  preserves infrastructure and clears business data.
- `src/server/runtimeSettingsHydration.test.ts` — solver settings hydration,
  legacy unbound token binding, mismatched bound clearing/disabling, invalid
  timeout ignore, production insecure URL ignore/loopback flag.
- `src/server/services/backupService.test.ts` and
  `src/server/routes/api/settings.backup-webdav.test.ts` — backup exclusion and
  import behavior.
- `src/server/routes/api/accounts.login-shield.test.ts` — HTML shield detection
  plus **tunnel error not classified as shieldBlocked**.
- `src/server/routes/api/accounts.verifyTokenShield.test.ts` — verification
  shield detection/resilience.
- `src/server/services/checkinService.autoRelogin.test.ts` — check-in tasks run
  in one **240s deadline scope with shared single solver submit budget** across
  initial attempt and auto-relogin retry; unsupported/manual/turnstile status.
- `src/server/services/failureReasonService.test.ts` — tunnel, manual
  verification, token expired, upstream 5xx, already checked in, unsupported.
- `src/server/services/proxyUsageFallbackService.sub2api.test.ts` and
  `src/server/services/proxyUsageFallbackService.test.ts` — data-plane shield
  cookie retry passes `allowCloudflareSolver: false`; 8s shared signal.
- `src/server/services/proxyBilling.test.ts` — inline billing passes
  `allowCaptchaSolver: false`.
- `src/server/services/modelPricingService.anyrouter.test.ts` and
  `src/server/services/modelPricingService.test.ts` — pricing flows unaffected.
- `src/server/services/checkinMessageClassification.test.ts` — shared phrase
  classification.

### Commands (must all pass before claiming full acceptance)

- `npx vitest run` for every suite listed above
- `npm run repo:drift-check`
- `npm run typecheck`
- `npm run build:server`
- `npm run build:web`
- `npm run docs:build` (plus verify VitePress output contains no broken
  `.trellis` link; repository docs must reference `.trellis` paths as inline
  code, not relative Markdown links)

### Verification Status (2026-12-30)

Verified locally after implementation and documentation revisions:

- Related Vitest suite passed with 371 tests across 30 files, including the
  solver settings rollback and error-redaction regression.
- `npm run typecheck`: passed (web, web tests, server, desktop).
- `npm run repo:drift-check`: passed (0 violations; 3 pre-existing tracked debt
  entries in `proxy-core` route imports were not introduced by this work).
- `npm run build:server`: passed.
- `npm run build:web`: passed.
- `npm run docs:build`: passed; built `docs/.vitepress/dist` HTML contains zero
  anchor links to `.trellis` (the design doc references `.trellis` paths only as
  inline code text).

Verification status is recorded only after these checks actually pass; do not
mark acceptance complete based on documentation edits alone.

## Wrong and Correct

```typescript
// Wrong: calling Yunyan /cf_clearance without an HTTP(S) proxy, sharing an
// authenticated proxy by default, or forwarding URL query secrets.
await solveCfClearance({
  url: 'https://user:pass@target.example/api?token=secret',
  proxyUrl: 'socks5://127.0.0.1:1080',
});

// Correct: sanitize URL, guard proxy type and credentials before any network call.
const sanitizedUrl = sanitizeTargetUrlForSolver(input.url);
if (!sanitizedUrl) return invalidUrlFailure();
if (!isHttpSiteProxyUrl(normalizedProxy)) return skip('unsupported_proxy');
if (proxyUrlHasCredentials(normalizedProxy) && !config.captchaSolverAllowAuthenticatedProxy) {
  return skip('proxy_auth_not_authorized');
}
```

```typescript
// Wrong: letting generic shield retries replay side-effecting POST/DELETE calls
// or letting data-plane billing invoke the third-party solver.
await fetchWithControlPlaneShieldRetry(url, { method: 'POST', body });
await estimateProxyCost(input); // data plane

// Correct: non-idempotent methods default deny; only justified endpoints opt in;
// data-plane callers explicitly disable the solver.
await fetchWithControlPlaneShieldRetry(checkinUrl, { method: 'POST', body }, {
  allowChallengeReplay: true,
});
await estimateProxyCost({ ...input, allowCaptchaSolver: false });
```

```typescript
// Wrong: saving a token globally, reusing it against a changed base URL, or
// persisting ephemeral clearance cookies with account credentials.
config.captchaSolverApiToken = newToken; // no bound base URL
return { accessToken: fullCookieHeaderIncludingCfClearance };

// Correct: bind token to normalized base URL, reject silent URL changes, and
// strip ephemeral cookies before returning credentials.
config.captchaSolverTokenBoundBaseUrl = nextBaseUrl;
const persistentCookieHeader = stripEphemeralShieldCookies(requestCookieHeader);
return { accessToken: persistentCookieHeader };
```

```typescript
// Wrong: bounding local polling with Promise.race while leaving a task running
// or calling solver again after budget is consumed.
await Promise.race([solve(), sleep(10_000)]);

// Correct: propagate deadline/signal/budget through ALS; reject before submit
// when remaining deadline < configured timeout; abort polling on cancel.
const initialized = initSolverExecution({ timeoutSec, deadlineMs, signal });
if (!initialized.ok) return initialized.failure;
if (!initialized.context.consumeSubmitBudget()) return budgetExhausted();
```
