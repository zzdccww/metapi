# Human Verification Solver (Yunyan) Integration Design

**Date:** 2026-12-30  
**Status:** Implemented and locally verified v1 design contract (verification results recorded in `.trellis/spec/backend/human-verification-solver.md`); runtime behavior and acceptance checks are owned by that spec  
**Repository:** `yswlww/metapi-evolution`  
**External dependency:** 云验 / Yunyan (`https://cloudflare.pigeonw.com/docs`)

## 1. Purpose

Many upstream AI relay sites protect login, model discovery, balance queries,
or daily check-in with anti-bot challenges: Cloudflare Turnstile, full-page
Cloudflare `cf_clearance` interstitials, and occasionally reCAPTCHA. Metapi
provides an **explicit, opt-in server-side capability** that delegates human
verification solving to an administrator-configured third-party solver provider
(currently Yunyan) when the administrator enables it, authorizes the destination
base URL, and supplies an API token.

When the solver is disabled, unconfigured, not bound to the configured base URL,
blocked by an authorization boundary, out of budget, or fails, Metapi preserves
fail-closed behavior: check-in degrades to `skipped` only for genuine
verification/unsupported conditions, while real service, network, or auth
failures remain `failed` (see the failure classification matrix in the Trellis
spec).

## 2. Scope, Non-Goals, and Provider Reality

### In Scope (v1)

1. **Sub2API check-in Turnstile**: resolve a sitekey from same-origin public
   settings or bounded static HTML, solve once, and retry only the triggering
   check-in endpoint once with `{ turnstile_token }`.
2. **Control-plane Cloudflare `cf_clearance` challenges**: New API / AnyRouter /
   Sub2API / shared control-plane requests (`login`, account verification /
   health / model discovery, balance, check-in, control-plane pricing fetch)
   that hit a Cloudflare challenge on an HTTP(S)-proxied site.
3. **Shared solver client primitives**: HTTP transport, bounded polling, error
   normalization, clearance cache, singleflight, circuit breaker, connectivity
   test. `/recaptcha_v3` and `/recaptcha_enterprise` request helpers exist for
   future callers; no active repository caller uses them yet.
4. **Operational controls**: runtime KV settings (no schema migration), masked
   secrets, URL-bound token authorization, backup exclusion, environment-baseline
   factory reset, third-party data disclosure in the settings UI, and a
   zero-billing `/balance` connectivity test as defined by the provider.

### Explicit Non-Goals

- **No solver use on the data plane**: neither streaming nor non-streaming
  model forwarding under `src/server/proxy-core/**`, nor downstream completion
  paths (inline billing via `proxyBilling` / `modelPricingService`, or
  post-response usage fallback via `proxyUsageFallbackService`), may invoke the
  third-party solver.
- **No provider-neutral claim in v1**: the client speaks the Yunyan HTTP
  protocol (`/cf_clearance`, `/turnstile`, `/result`, `/balance`, error codes,
  `cf_clearance` solution shape). A multi-provider abstraction is a future
  extension, not a current guarantee.
- **No unconditional bypass**: strictly opt-in and default-off (`enabled=false`).
- **No browser automation or upstream script execution**: no `node:vm`, `eval`,
  `new Function`, or headless browser.
- **No database schema migration**: solver preferences live in the existing
  `settings` KV table.
- **No live CAPTCHA solving in automated tests**: tests use local mock servers
  or mocked fetch only.
- **No absolute zero-cost or zero-latency guarantee**: local controls prevent
  unapproved submissions and bound waits, but an already-submitted upstream task
  may still be processed/billed by Yunyan if the caller later aborts; completion
  path pricing and usage fallback still carry bounded network latency.

## 3. System Architecture

```mermaid
flowchart TD
    Admin[Admin Settings UI / Env] -->|settings KV + config| Solver[Yunyan Solver Service]
    Checkin[checkinService business task] --> Deadline[controlPlaneDeadline ALS]
    Accounts[accounts verify/login/health] --> Deadline
    Pricing[control-plane modelPricingService] --> Deadline
    Deadline --> Solver
    Deadline --> Shield[controlPlaneShield]
    Sub2Checkin[Sub2ApiAdapter.checkin] -->|TURNSTILE*| TurnstileResolver[Sitekey Discovery + solveTurnstile]
    Sub2Checkin -->|CF challenge| Shield
    BaseFetch[BasePlatformAdapter.fetchJson] --> Shield
    NewApiShield[newApiShield / NewApiAdapter] --> Shield
    Shield -->|Aliyun acw_sc_v2 first| LocalAliyun[Pure-data solveNewApiAcwScV2]
    Shield -->|CF challenge + HTTP proxy + replay allowed| Solver
    Solver -->|POST /cf_clearance or /turnstile + /result| Yunyan[(Yunyan API)]
    Solver --> Cache[(In-memory cf_clearance cache + singleflight + breaker)]
    TurnstileResolver --> Solver
    DataPlane[proxy-core: streaming + non-streaming forwarding] -.->|no solver| TurnstileResolver
    InlineBilling[proxyBilling -> modelPricingService] -->|allowCaptchaSolver=false| Shield
    UsageFallback[proxyUsageFallbackService] -->|allowCloudflareSolver=false| Shield
```

### Component Ownership

| Component | Responsibility |
| --- | --- |
| `src/server/services/controlPlaneDeadline.ts` | Async-local business-task deadline scope (`deadlineMs`, abort `signal`, shared `solverBudget`), abortable helpers, and `DEFAULT_CHECKIN_TASK_TIMEOUT_MS = 240s`. |
| `src/server/services/captchaSolverService.ts` | Yunyan-coupled solver client; URL/body sanitization, auth-proxy guard, bounded polling, error normalization and secret redaction, in-memory `cf_clearance` cache (TTL 20m), singleflight, selective 10m breaker, per-task submission budget, runtime cleanup, `/balance` connectivity test. |
| `src/server/services/controlPlaneShield.ts` | Shared control-plane retry loop: Aliyun `acw_sc_v2` first, Cloudflare challenge detection (excluding origin/tunnel errors), bounded response read (default 10 MiB with `responseTruncated`), separate request vs persistent cookie handling, replay policy, cached clearance application, single CF solve retry, deadline/signal propagation. |
| `src/server/services/platforms/newApiShield.ts` | Pure-data `solveNewApiAcwScV2` with linear challenge parsers; `fetchJsonWithShieldCookieRetry` delegates to `controlPlaneShield`. Ignore-list for ephemeral cookies in session-cookie checks. |
| `src/server/services/platforms/base.ts` | `BasePlatformAdapter.fetchJson` delegates to the shared shield helper while preserving existing `HTTP <status>: <body>` error formatting. |
| `src/server/services/platforms/newApi.ts` | Login/check-in endpoints opt in to challenge replay; check-in runs in a 240s scope with one solver submit; cookie-only login uses only persistent session cookies. |
| `src/server/services/platforms/sub2api.ts` | Check-in endpoints use the shared shield helper with explicit replay opt-in; Turnstile flow runs inside a 240s scope with one solver submit and one retry of the triggering endpoint. |
| `src/server/services/proxyUsageFallbackService.ts` | Data-plane usage fallback: one shared 8s AbortController for all token candidates; shield retries explicitly pass `allowCloudflareSolver: false`. |
| `src/server/services/modelPricingService.ts` | Control-plane pricing fetch uses an 8s shared deadline; accepts `allowCaptchaSolver`; inline data-plane billing sets `allowCaptchaSolver: false` and propagates `allowCloudflareSolver: false`. |
| `src/server/services/proxyBilling.ts` | Inline completion-path billing calls pricing with `allowCaptchaSolver: false`. |
| `src/server/services/siteProxy.ts` | Resolves effective target-site proxy (`resolveEffectiveSiteProxyUrl`) and HTTP(S) eligibility so the egress proxy sent to Yunyan matches the target request. |
| `src/server/routes/api/settings.ts` | Runtime settings read/mask/update with base-URL binding, production HTTPS validation, backup import runtime apply, and `POST /api/settings/captcha-solver/test`. |
| `src/server/runtimeSettingsHydration.ts` | Startup hydration with production-aware URL validation, token/bound mismatch clearing, integer timeout checks, allowlist flags. |
| `src/server/shared/captchaSolverSettings.ts` | Validates solver destinations across environment, startup, management API and backup import. |
| `src/server/services/captchaSolverSettingsService.ts` | Commits solver settings before applying them to the running process. |
| `src/server/services/backupService.ts` | Keeps credentials and consent local and revokes them in the same transaction as a destination change. |
| `src/server/services/factoryResetService.ts` | Resets runtime config to `buildConfig(process.env)` baseline and clears solver runtime state; env-provided solver settings come back, DB-only values do not. |
| `src/web/pages/settings/CaptchaSolverSection.tsx` | Settings card with third-party data disclosure, token re-entry/clear flow on base URL change, authenticated-proxy opt-in warning, and connection test. |

**Contract authority:** this design document owns decision background, tradeoffs,
and ADR history. `.trellis/spec/backend/human-verification-solver.md` is the
single authoritative runtime and acceptance contract; tables there win if this
document and the spec ever drift.

## 4. Cross-Cutting Design Decisions

### 4.1 Third-party Data Sharing Trust Boundary

Enabling the solver authorizes data transfer to a third-party service. The
boundary is enforced in code, not only documented:

- **Data sent**:
  - `POST /cf_clearance`: sanitized target `url` (scheme + host + path only;
    userinfo, query string, and fragment are stripped), normalized HTTP(S)
    `proxy` (only if the target uses one), and `timeout`.
  - `POST /turnstile`: sanitized page `url`, validated `sitekey`, optional
    caller-provided `action` / `cdata`, `timeout`, and optional HTTP(S) `proxy`.
  - `POST /recaptcha_v3` / `/recaptcha_enterprise`: sanitized `url`, validated
    `sitekey`, `action` (where supplied), `timeout`, optional HTTP(S) `proxy`.
  - `POST /result`: opaque solver task `id` only.
  - `POST /balance`: empty JSON body `{}` for the connectivity test.
  - Headers: `Authorization: Bearer <solver token>` and JSON content headers.
    If `captchaSolverUseSystemProxy` is enabled, Metapi routes its own connection
    to the solver through `systemProxyUrl`; that transport proxy is local to the
    Metapi -> solver hop and is never placed in solver JSON bodies.
- **Explicitly prohibited**: account session JWTs/cookies, target-site API
  tokens, passwords, request/response bodies, prompts/completions, sensitive
  query parameters (e.g. `?token=...`, signatures), URL fragments/userinfo,
  logs/diagnostics, and unrelated business data.
- **Authenticated target proxy**: if the effective target HTTP(S) proxy URL
  contains username/password and `captchaSolverAllowAuthenticatedProxy`
  (`CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY`) is false (default), the solver is
  skipped locally with `proxy_auth_not_authorized` without calling Yunyan.
  Sharing authenticated proxies requires explicit opt-in and is surfaced with a
  warning in the settings UI.
- **Redaction**: provider error messages and network errors redact the solver
  API token and URL embedded credentials (`//user:pass@host` becomes `//***@host`).
- **UI disclosure**: the settings card states the exact shared data categories
  and states what Metapi never sends.

### 4.2 Credential and Token Lifecycle

- **Destination**. Only an HTTP(S) origin and an optional path are accepted.
  Reject embedded credentials, query strings, fragments and HTTP redirects.
- **Base-URL binding**: a saved solver token is authorized only for the
  normalized `captcha_solver_base_url` it was saved with
  (`captchaSolverTokenBoundBaseUrl`, persisted as
  `captcha_solver_token_bound_base_url`). `isCaptchaSolverConfigured()` and
  `getAuthorizedCaptchaSolverTokenForBaseUrl()` both require the bound URL to
  equal the effective normalized base URL.
- **Base URL changes**:
  - `PUT /api/settings/runtime` changing the base URL while a token is saved and
    no `captchaSolverApiToken` field is supplied returns `400`
    `TOKEN_BASE_URL_MISMATCH`. The caller must either provide a new token
    (re-binding it) or explicitly pass an empty string (clearing it).
    The settings form discards draft credentials and unchecks proxy sharing
    when the address changes. The new address requires fresh consent.
  - Connectivity test `POST /api/settings/captcha-solver/test` reuses the saved
    token only when the requested/tested base URL matches the bound URL;
    otherwise it returns `400 TOKEN_BASE_URL_MISMATCH` and sends nothing to the
    new host.
- **Backup restore**. Token, binding and authenticated proxy consent never travel
  in preference backups. Ignore the exported enable flag during restore. A
  destination change clears local credentials, revokes sharing and disables the
  feature in the import transaction. Otherwise preserve local authorization.
- **Production HTTPS**. In production the API rejects plain HTTP with
  `INSECURE_BASE_URL`. An invalid environment or stored destination disables
  the feature and clears its active token and sharing consent. The local-test
  exception is `CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP=true` together with a
  loopback host (`localhost`, `127.0.0.0/8`, `::1`), enforced across env
  parsing, API validation, hydration, and backup import.
- **Hydration compatibility**. A legacy saved token with a missing binding key
  requires a valid explicit stored base URL. A mismatched stored binding
  clears token/bound and disables solver. This shim is temporary and spec-owned.
- **Validation semantics are channel-specific**: env timeout clamps to `10..180`
  (default `60`); management API rejects non-integer/out-of-range values with
  `400`; startup hydration and backup-import runtime apply ignore invalid values
  and keep the previous/baseline value. Exact rules live in the Trellis spec.
- **Factory reset restores the environment baseline**: `performFactoryReset()`
  runs `Object.assign(config, buildConfig(process.env))` after clearing DB
  business/settings rows and clears solver runtime state. With no
  `CAPTCHA_SOLVER_*` env vars the solver is disabled/empty; with env vars set,
  those env values (including token bound to the env base URL) become effective
  again. It is not a forced wipe of environment-provided configuration.

### 4.3 Ephemeral Verification State Isolation

- **Hard contract**: ephemeral verification artifacts (`cf_clearance`, Aliyun
  `acw_sc_v2`, `cdn_sec_tc`, `acw_tc` response cookies, solver task ids, polling
  state) are process-memory-only and scoped to the in-flight operation or the
  20m in-memory clearance cache. They must never enter persistent account
  credentials (`accounts.accessToken`, `extraConfig`, `accountTokens`),
  backups, check-in/proxy logs, events, diagnostics, or settings persistence.
- **Code enforcement**: `controlPlaneShield` keeps a separate
  `requestCookieHeader` (in-session cookies + ephemeral clearance used for
  retries) and `persistentCookieHeader` (returned `cookieHeader`, with ephemeral
  cookie names stripped via `stripEphemeralShieldCookies`). `newApiShield` /
  `NewApiAdapter` ignore ephemeral cookie names in `hasUsableSessionCookie`;
  cookie-only login returns only the persistent session cookie.
- **Cleanup**: `clearCaptchaSolverRuntimeState()` increments a runtime
  generation, aborts active solver runtime controllers/tasks, clears the
  in-memory clearance cache and singleflight entries, and resets the circuit
  breaker. It runs when solver settings are saved/changed (disable, base URL,
  token, timeout, proxy flags), when backup import applies solver settings, and
  on factory reset. Cancelled/deadline-stopped solves never cache results.

### 4.4 Control Plane vs Data Plane

- **Control Plane** = non-inference management/orchestration operations: admin
  login, account `verify-token` / health / session verification, balance queries,
  scheduled/manual check-in, model catalog discovery, control-plane pricing
  metadata fetches, settings/backup/factory reset.
- **Data Plane** = every downstream inference request under
  `src/server/proxy-core/**`, including **both streaming and non-streaming**
  model forwarding, plus completion-path inline billing
  (`proxyBilling` -> `modelPricingService`) and post-response usage fallback
  (`proxyUsageFallbackService`), because those run to complete the downstream
  request/logging lifecycle.
- **Solver exclusion is explicit on the data plane**:
  `proxyUsageFallbackService` passes `allowCloudflareSolver: false` on every
  shield-cookie call; `proxyBilling` passes `allowCaptchaSolver: false`, which
  `modelPricingService` maps to `allowCloudflareSolver: false` (and local Aliyun
  parsing remains available). `controlPlaneShield` with
  `allowCloudflareSolver: false` neither pre-applies cached clearance nor calls
  the solver.
- **Honest latency contract**: streaming and non-streaming forwarding do not add
  solver latency. However, completion-path inline pricing fetch and usage
  fallback are on the downstream critical path and each has an 8s shared
  deadline (`PRICING_FETCH_TIMEOUT_MS = 8000`; single `AbortController` with
  `SELF_LOG_FETCH_TIMEOUT_MS = 8000` shared across all token candidates), so a
  worst-case cache-miss/hanging completion can still add up to about 16s of
  bounded network wait without solver spend. Strict zero added latency is not
  claimed; making pricing/billing asynchronous would be a future change.

### 4.5 Replay Safety

`BasePlatformAdapter.fetchJson` and `fetchJsonWithShieldCookieRetry` are generic
transports also used by side-effecting endpoints. `controlPlaneShield` therefore
derives replay permission from the HTTP method:

- `GET`, `HEAD`, `OPTIONS` may replay after a recognized challenge (bounded by
  `maxAttempts` and at most one solver submission).
- `POST`, `PUT`, `PATCH`, `DELETE` must not replay by default. A challenge
  returns `challengeBlocked: true` without replaying and without calling the
  solver.
- Only endpoints with explicit business justification opt in with
  `allowChallengeReplay: true`: New API login (pre-origin/pre-session challenge)
  and daily check-in endpoints in New API / Sub2API (business-idempotent;
  pre-origin challenge rejects before mutation).
- A pre-applied cached clearance on the first attempt is not a replay; if that
  first attempt still gets challenged and replay is not allowed, Metapi fails
  closed rather than solving and replaying.

### 4.6 Deadlines, Cancellation, Business Task Budget, and Cost Accounting

- **Business Task** is the accounting unit (not a single HTTP request or a
  single `adapter.checkin()` call). A check-in task includes proactive Sub2API
  refresh, the initial `adapter.checkin()`, and any single auto-relogin or
  managed-401 retry. A verify/login/pricing/usage operation is one task.
- `runWithControlPlaneDeadline()` propagates an AsyncLocalStorage scope with an
  absolute `deadlineMs`, an abort `signal`, and a shared `solverBudget`
  (`maxSolverSubmits`, default 1 per task). Nested scopes inherit the outer
  budget and take `min(deadline)`.
- **Deadlines**: check-in (service + adapters) 240s; admin login (login + auto
  token discovery) 240s; account verify/health/model discovery 10s; control-plane
  pricing fetch 8s; data-plane usage fallback 8s shared; solver HTTP attempt
  timeout 15s capped by remaining deadline; solver polling bounded by
  `min(configured wait, caller deadline)` with abortable sleeps.
- **Cost guard before submission**: `initSolverExecution()` rejects locally
  (returns `LOCAL_TIMEOUT` / `deadline_insufficient`, no Yunyan call) when the
  caller is cancelled, the deadline already expired, or remaining time is less
  than the configured solver `timeoutSec` (10–180s). This is why 8s/10s control
  paths generally never submit to Yunyan.
- **Submission budget**: every `solveCfClearance` / `solveTurnstile` /
  `solveRecaptcha` call consumes the task budget before `POST`. A second submit
  in the same business task fails with `SOLVER_BUDGET_EXHAUSTED`
  (`solve_budget_exhausted`).
- **Resource release and billing caveat**: abort/deadline propagation stops
  local polling/sleeps, clears singleflight/streams, and discards late results.
  It does **not** prove Yunyan never charges an already-accepted task. Only
  locally provable guarantees are stated: no Yunyan call when disabled,
  unconfigured, unauthorized, out of budget, deadline-insufficient, or cancelled
  before submit, and a `/balance` connectivity test does not consume billing
  units per provider contract. Absolute "zero cost" or "at most once across all
  scopes" claims are intentionally avoided.

### 4.7 Bounded Response Reads vs Bounded Scans

These are distinct limits and must not be conflated:

- **Response read bound**: `controlPlaneShield` always reads response bodies
  through `readResponseTextBoundedWithMeta()` with default limit 10 MiB
  (`DEFAULT_CONTROL_PLANE_MAX_RESPONSE_BYTES`), cancels the stream once the limit
  is reached, truncates the stored text, and surfaces `responseTruncated: true`.
  Truncated results fail closed without parsing or replay. Other direct `fetch().text()`
  calls outside the shield path (e.g. some proxy/data-plane paths) are not
  globally capped by this mechanism and remain governed by their own contracts.
- **Detection/parse scan bounds**: Cloudflare challenge detection scans only the
  first 64 KiB of body text; HTML Turnstile sitekey extraction caps input at
  256 KiB (`SUB2API_TURNSTILE_PAGE_MAX_BYTES` also bounds the page fetch). The
  Aliyun challenge parsers in `newApiShield.ts` were converted from quadratic
  regexes to linear scanners and are covered by an adversarial linear-time test;
  the historical quadratic risk recorded in the upstream-response-safety spec is
  fixed for that parser family.
- Never execute upstream scripts (`node:vm`, `eval`, `new Function` banned).

### 4.8 Failure Classification Summary

Fail-closed does not mean every failure is "manual verification". The full
matrix is authoritative in the Trellis spec; key distinctions are:

- Genuine Turnstile/manual-verification messages from Sub2API (solver disabled,
  missing sitekey, or solver failure) degrade to check-in `skipped`
  (`manual_turnstile_required`, health `degraded`, no failure alert).
- Unsupported endpoints/disabled check-in degrade to `skipped`
  (`checkin_not_supported`, health `degraded`).
- Ordinary HTTP 403, upstream 5xx, network timeout, token expiry, and check-in
  business-task timeout are `failed` (health `unhealthy`, normal failure alerts;
  token expiry triggers `reportTokenExpired`).
- Cloudflare Tunnel / Error 1033 / Argo Tunnel pages are classified as
  `cloudflare_tunnel_unavailable` (network category), never as solvable
  challenges, never as `shieldBlocked` login challenges, and never trigger the
  solver.
- Cloudflare challenge failures are `cloudflare_challenge`; `challengeBlocked`
  on a shielded call fails closed.

## 5. Architecture Decision Records

### ADR-001: Opt-in Capability with Fail-Closed Degradation and Nuanced Taxonomy

- **Context**: Some sites need automated Turnstile/Cloudflare handling for
  unattended check-in and balance maintenance, while most deployments must not
  be forced through a third-party solver or have real outages mislabeled as
  human verification.
- **Alternatives**: (a) always-on solver; (b) disable all challenge handling;
  (c) default-off solver with fail-closed behavior and distinguish verification
  from service/network/auth failures.
- **Decision**: Default-off explicit capability; when unavailable/failing,
  preserve existing behavior with the full nuanced failure matrix owned by the
  Trellis spec. Do not collapse tunnel/service/403/timeout failures into
  `manual_turnstile_required` or `shieldBlocked`.
- **Consequences**: Safe default, administrator-visible opt-in, predictable
  degradation; extra classification logic and tests are required.
- **Status**: Accepted and implemented in v1.

### ADR-002: Zero Schema Migration via KV Settings and Environment-Baseline Factory Reset

- **Context**: Solver configuration needs to survive restarts and be editable at
  runtime without introducing database migrations across SQLite/MySQL/Postgres.
  Operators also expect factory reset behavior to be predictable with env vars.
- **Alternatives**: (a) dedicated DB table + migration; (b) KV settings only;
  (c) KV settings plus force-clearing env values on reset.
- **Decision**: Store preferences in the existing `settings` KV table with
  environment defaults in `config.ts` and startup hydration. Factory reset
  clears business/settings rows and resets runtime config via
  `buildConfig(process.env)`, preserving environment-provided values and clearing
  runtime cache; it does not override env vars.
- **Consequences**: No schema change; public docs must state env-baseline reset
  semantics (updated in `configuration.md` / `upstream-integration.md`).
- **Status**: Accepted and implemented in v1.

### ADR-003: Strict Egress-Proxy Binding and Direct/SOCKS Skip for `cf_clearance`

- **Context**: Yunyan binds `cf_clearance` to solving egress IP and returned
  `User-Agent`, and supports only HTTP/HTTPS proxies.
- **Alternatives**: (a) solve direct or through SOCKS and hope the cookie works;
  (b) require an HTTP(S) target proxy for `cf_clearance`, pass the same normalized
  proxy on follow-up requests, and separate the Metapi->Yunyan transport proxy.
- **Decision**: Require an HTTP(S) effective target proxy for `/cf_clearance`;
  skip direct/SOCKS without calling Yunyan (`proxy_required` /
  `unsupported_proxy`). `solveTurnstile` passes the proxy only when HTTP(S).
  `captchaSolverUseSystemProxy` controls only the Metapi->Yunyan transport.
- **Consequences**: Avoids wasted credits on IP-mismatched solves; sites using
  direct or SOCKS connectivity skip deterministic `cf_clearance` solving.
- **Status**: Accepted and implemented in v1.

### ADR-004: In-Memory `cf_clearance` Cache, Singleflight, and Selective Circuit Breaker

- **Context**: Scheduled check-in/balance batches can request the same origin
  concurrently, and repeated failures can burn paid balance or hammer Yunyan.
- **Alternatives**: (a) no cache/breaker; (b) global breaker on any 429/5xx;
  (c) per-`(origin, proxy)` 20m cache with singleflight plus a 10m breaker only
  for exhausted balance/daily quota.
- **Decision**: Cache keyed by `${origin}|${normalizedHttpProxyUrl}` with 20m TTL
  minus 30s skew, max 200 entries, in-flight promise coalescing, and manual
  invalidation on stale clearances. Open a 10m in-process breaker only on
  `402 ERROR_ZERO_BALANCE` or `429 ERROR_DAILY_LIMIT`; ordinary
  `429 ERROR_RATE_LIMIT`, `ERROR_CONCURRENCY_LIMIT`, `ERROR_NO_SLOT_AVAILABLE`,
  and `503` do not open the 10m breaker. Saving solver settings or a successful
  `/balance` test with the active token and destination resets the breaker.
  Reject missing or malformed balances. A numeric zero is valid.
- **Consequences**: Reduces duplicate spend and quota-storm loops without
  freezing on transient rate/concurrency limits; cache is per process, so
  multi-instance deployments do not share entries.
- **Status**: Accepted and implemented in v1.

### ADR-005: Pure-Data Sitekey Discovery and Linear Bounded Parsing

- **Context**: Upstream HTML/JS is attacker-controlled; executing scripts is
  banned and unbounded backtracking regexes can stall the event loop.
- **Alternatives**: (a) execute challenge scripts in a sandbox; (b) unbounded
  regex parsing, (c) static JSON/HTML extraction with bounded linear scans,
  or (d) storing per-site settings through a schema migration.
- **Decision**: Discover Turnstile sitekeys from `/api/v1/settings/public` JSON
  first, then bounded 256 KiB static HTML scanning with linear scans and strict
  sitekey validation. Challenge detection scans 64 KiB; response reads are capped
  separately by `controlPlaneShield` (default 10 MiB). `newApiShield.ts` Aliyun
  parsers are implemented as linear scanners.
- **Consequences**: No script execution and no per-site schema; sitekey discovery
  may fail on sites hiding keys behind runtime scripts, degrading safely to
  `skipped`.
- **Status**: Accepted and implemented in v1; direct non-shield reads outside
  `controlPlaneShield` remain outside this response cap.

### ADR-006: Control Plane vs Data Plane Boundary with Bounded Completion-Path Overhead

- **Context**: Earlier design framed only streaming forwarding as the data
  plane, but non-streaming model forwarding and post-response billing/usage
  fallback also sit on the downstream request completion path.
- **Alternatives**: (a) define data plane as streaming only; (b) define by
  business path including both streaming and non-streaming forwarding plus
  inline billing/usage fallback, and prove solver exclusion explicitly; (c)
  remove all post-response lookups from the completion path (large refactor).
- **Decision**: Define data plane by downstream inference lifecycle, including
  both streaming and non-streaming forwarding plus inline billing and usage
  fallback. Exclude the solver from data-plane shield paths via explicit
  `allowCloudflareSolver: false` / `allowCaptchaSolver: false`. Bound completion
  path network work with shared 8s deadlines; acknowledge up to ~16s worst-case
  cache-miss completion overhead without claiming full latency isolation.
- **Consequences**: No third-party solver spend/latency on data plane; honest
  latency documentation; future optimization (async billing / prewarmed pricing)
  remains possible.
- **Status**: Accepted and implemented for solver exclusion and bounded waits.

### ADR-007: Replay-Safe Shared Shield Retry

- **Context**: `BasePlatformAdapter.fetchJson` and
  `fetchJsonWithShieldCookieRetry` are shared by both reads and side-effecting
  operations (token create/delete, check-in, login). Blind retry after challenge
  solving can duplicate side effects.
- **Alternatives**: (a) no replay for all methods (breaks recoverable GETs and
  opted-in login/check-in); (b) replay all methods; (c) method-based default
  deny for non-idempotent methods with explicit opt-in for justified endpoints.
- **Decision**: GET/HEAD/OPTIONS default replay allowed; POST/PUT/PATCH/DELETE
  default forbidden (`challengeBlocked: true`, no solver call), with explicit
  `allowChallengeReplay: true` only on New API login and daily check-in endpoints.
  Cached clearance pre-application on the first attempt is not a replay; failed
  first attempt on a non-opted-in method fails closed. Retry budget is bounded
  and max one CF solve per outbound call.
- **Consequences**: Prevents duplicate mutations; new side-effecting endpoints
  stay safe by default; opt-in sites require explicit justification and tests.
- **Status**: Accepted and implemented in v1.

### ADR-008: Third-Party Data Sharing Trust Boundary and Authenticated Proxy Authorization

- **Context**: Sending URLs or proxies to a third party can leak query secrets,
  embedded userinfo, proxy credentials, or unrelated business data. Logs-only
  redaction is insufficient without controlling what leaves Metapi.
- **Alternatives**: (a) forward full request URLs/proxies and rely on provider
  policy; (b) sanitize URL and allowlist fields, deny authenticated proxies by
  default with explicit administrator opt-in and UI disclosure; (c) local solver
  only (out of scope).
- **Decision**: Enforce the boundary in `captchaSolverService`: strip URL
  userinfo/query/fragment, allowlist per-endpoint body fields, reject
  authenticated HTTP(S) target proxies unless
  `captchaSolverAllowAuthenticatedProxy` is explicitly enabled, never send
  session/target credentials or bodies, redact secrets from errors/logs, and
  display the sharing scope and proxy warnings in the settings UI.
- **Consequences**: Prevents accidental secret disclosure; operators using
  authenticated target proxies must opt in knowingly; solver URLs requiring query
  parameters will not work by design.
- **Status**: Accepted and implemented in v1.

### ADR-009: URL-Bound API Tokens, Production HTTPS, and Secure Backup/Reset Lifecycle

- **Context**: Editing or testing against a different base URL, restoring a
  backup, or running in production over plain HTTP could silently send a saved
  paid credential to an unauthorized endpoint.
- **Alternatives**: (a) keep token global and allow any base URL; (b) bind token
  to normalized base URL, require re-entry/clear on URL change, exclude
  token+bound from backups, clear token on conflicting backup restore, require
  HTTPS in production with explicit loopback test exception.
- **Decision**: Implement base-URL token binding, validation on PUT/test,
  backup exclusion of token+bound with clearing on base-URL change, production
  HTTPS validation with `CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP` loopback-only
  exception, hydration mismatch clearing, and env-baseline factory reset.
- **Consequences**: Stronger credential isolation; operators must re-enter a
  token after URL change or restore across different URLs; local HTTP testing
  needs the explicit env flag on loopback.
- **Status**: Accepted and implemented in v1.

### ADR-010: Ephemeral Verification State Isolation and Cleanup

- **Context**: Previously a cookie-only New API login path could persist full
  response cookies (including shield clearance) as account `accessToken`, mixing
  ephemeral challenge artifacts with durable credentials.
- **Alternatives**: (a) store full cookies (status quo bug); (b) allowlist-strip
  ephemeral cookies from returned/persisted credentials and keep challenge
  cookies in request memory only; (c) block cookie-only login entirely (breaks
  supported flows).
- **Decision**: Separate request-session cookies from persistent cookies in
  `controlPlaneShield`; strip ephemeral names from returned `cookieHeader`; make
  session-cookie checks ignore ephemeral names; cookie-only login stores only
  persistent session cookies; clear runtime cache/singleflight/abort in-flight
  solver tasks on disable/reset/rotation; never persist ephemeral state to
  backups/logs/diagnostics.
- **Consequences**: Durable account credentials stay clean and restorable;
  stripping is allowlist-based (`cf_clearance`, `acw_sc_v2`, `cdn_sec_tc`,
  `acw_tc`) and new ephemeral cookie names must be added to the list; upstream
  tasks already submitted before local abort may still be processed by Yunyan.
- **Status**: Accepted and implemented in v1.

### ADR-011: End-to-End Deadlines, Cancellation Propagation, and Per-Business-Task Budget

- **Context**: Earlier text mixed timeout scopes (10s verify, 8s usage fallback,
  60s default / 180s max solver timeout) and implied "at most once / zero cost"
  without a unified accounting unit; `Promise.race` timeouts did not ensure
  in-flight work stopped.
- **Alternatives**: (a) rely on `Promise.race` timeouts and per-request limits;
  (b) propagate an AsyncLocalStorage deadline/abort/budget scope across business
  tasks and solver calls, refusing submission when remaining deadline is less
  than configured solver timeout.
- **Decision**: Define Business Task as accounting unit and max 1 solver
  submission per task via ALS budget; set 240s check-in/login, 10s verify/health,
  8s pricing/usage deadlines; bound solver HTTP to 15s capped by remaining
  deadline; abort sleeps/polls on deadline/cancel/runtime clear; discard late
  results; document that provider-side billing of already-submitted tasks cannot
  be undone locally.
- **Consequences**: Predictable bounds and no unapproved/duplicate submissions;
  short control paths skip solver (`deadline_insufficient`) rather than risk
  overrun; documentation states only locally enforceable guarantees.
- **Status**: Accepted and implemented in v1.

## 6. Domain Glossary

| Term | Definition |
| --- | --- |
| **Human Verification Solver** | Opt-in Metapi capability that delegates CAPTCHA/Cloudflare challenge solving to an external solver API when explicitly enabled and authorized. |
| **Yunyan (云验)** | External solver API at `https://cloudflare.pigeonw.com` whose HTTP protocol is the only provider implemented in v1. |
| **Egress Proxy** | HTTP/HTTPS proxy through which Metapi reaches the target upstream site; bound to `cf_clearance` IP/User-Agent. |
| **Solver Transport Proxy** | Optional system proxy used only for the Metapi -> Yunyan connection (`captchaSolverUseSystemProxy`); never inserted into solver JSON payloads. |
| **Control Plane** | Non-inference management/orchestration operations: login, verify-token, health, balance, check-in, model discovery, control-plane pricing metadata, settings/backup/reset. |
| **Data Plane** | Downstream inference request lifecycle under `src/server/proxy-core/**`, covering both streaming and non-streaming model forwarding plus completion-path inline billing and post-response usage fallback. Solver is excluded. |
| **Business Task** | One user/admin/scheduled operation counted as a unit for deadlines and solver budget (e.g., a check-in including proactive refresh, initial attempt, and any single auto-relogin retry). |
| **Deadline** | Absolute epoch time (`deadlineMs`) propagated via AsyncLocalStorage `runWithControlPlaneDeadline`; nested tasks take the minimum deadline and share one solver budget. |
| **Ephemeral Verification State** | Short-lived challenge artifacts (`cf_clearance`, `acw_sc_v2`, `cdn_sec_tc`, `acw_tc`, solver task ids/polling state) kept only in process memory and never persisted, backed up, logged, or returned as durable credentials. |
| **Fail-closed** | When a challenge cannot be safely handled or authorization is missing, Metapi skips or fails the operation with a diagnostic instead of guessing, replaying unsafely, or bypassing policy. |
| **ChallengeBlocked** | `challengeBlocked: true` result flag from `controlPlaneShield` when a challenge could not or must not be replayed/solved. |
| **ShieldBlocked** | API diagnostic (`shieldBlocked: true`) returned for anti-bot blocked login/verification flows; not used for Cloudflare Tunnel or ordinary service errors. |
| **Replay Policy** | Rule set deciding whether an outbound request may be resent after challenge handling: safe methods default allow; non-idempotent methods default deny with explicit per-endpoint opt-in. |
| **Singleflight** | In-process deduplication sharing one in-flight Promise among concurrent callers for the same clearance cache key. |
| **Circuit Breaker** | A 10-minute cooldown for balance or daily quota exhaustion. Saving settings or successfully testing the active credentials resets it. |
| **Third-Party Data Boundary** | Enforced set of fields Metapi may send to the solver (sanitized URL, sitekey/action/cdata when applicable, timeout, optional authorized proxy, task id, auth header) and explicit denylist of credentials/bodies/query secrets/business data. |
| **Provider-neutral (future)** | Not a v1 property; v1 directly targets the Yunyan protocol. A multi-provider abstraction is future work. |

## 7. Verification and Acceptance

The authoritative required test list and commands live in
`.trellis/spec/backend/human-verification-solver.md` under **Required Tests and
Verification**. No document or change should be marked as accepted until that
list passes, including the cases added in the design review:

- `settings.captchaSolver.test.ts` covering token/base-URL binding, base URL
  change refusal,
  connectivity-test token mismatch, production HTTPS/loopback exception, backup
  import credential clearing, backup exclusion of token+bound, cache clear on
  disable, authenticated-proxy persistence, and settings rollback with a
  redacted response on a database write failure.
- `factoryResetService.test.ts` covering both env-unset (disabled/default/empty,
  cache/runtime cleared, DB rows removed) and env-set baseline restoration.
- `captchaSolverService.test.ts` covering natural TTL expiry with fake timers,
  full 429 classification (`ERROR_DAILY_LIMIT` opens breaker;
  `ERROR_RATE_LIMIT` / `ERROR_CONCURRENCY_LIMIT` do not), URL/body allowlisting,
  authenticated-proxy deny/opt-in, error redaction, budget/deadline cost guard,
  runtime clear abort, token binding, and connectivity mismatch.
- `captchaSolverDeadline.test.ts` covering post-submit deadline timeout and
  caller AbortSignal cancellation stopping polling.
- `controlPlaneShield.test.ts` covering non-idempotent no-replay + opt-in,
  cached clearance first attempt, `allowCloudflareSolver:false`, ephemeral
  cookie stripping, and bounded read truncation.
- `newApiShield.test.ts` linear-time adversarial parser regression, and
  `newApi.test.ts` cookie-only login returning only persistent session cookies.
- `accounts.login-shield.test.ts` tunnel failure not classed as `shieldBlocked`,
  `accounts.verifyTokenShield.test.ts`, `sub2api.test.ts`,
  `checkinService.autoRelogin.test.ts` (single shared budget scope),
  `proxyUsageFallbackService*.test.ts` and `proxyBilling.test.ts` (data-plane
  solver opt-out), `runtimeSettingsHydration.test.ts`, `backupService.test.ts`,
  and `failureReasonService.test.ts`.

Repository checks (must all pass before claiming full acceptance):

- `npm run repo:drift-check`
- `npm run typecheck`
- `npm run build:server`
- `npm run build:web`
- `npm run docs:build` (verify no broken `.trellis` links exist in the VitePress
  output)
- Focused Vitest suites listed in the Trellis spec.
