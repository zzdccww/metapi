# Sub2API Automatic Check-in

## Scope and Trigger

Read this contract before changing Sub2API check-in probing, custom-menu plugin
discovery, Sub2API session refresh during check-in, or shared check-in status
classification:

- `src/server/services/platforms/sub2api.ts`
- `src/server/services/checkinService.ts`
- `src/server/services/checkinMessageClassification.ts`
- `src/server/services/failureReasonService.ts`

Upstream Sub2API does not ship a single canonical check-in route; community
deployments implement either native `/api/v1/*` check-in endpoints or
same-origin plugins exposed via `custom_menu_items`. See the 10-site read-only
probe evidence and rationale in
[sub2api-checkin-probing.md](../../research/sub2api-checkin-probing.md).

## Signatures and Ownership

- `Sub2ApiAdapter.checkin(baseUrl, accessToken)` in
  `src/server/services/platforms/sub2api.ts` owns upstream check-in probing,
  same-origin plugin discovery, dual-format response parsing, and reward
  extraction:
  - `SUB2API_NATIVE_CHECKIN_ENDPOINTS` defines the ordered native endpoint list.
  - `SUB2API_MENU_PLUGIN_CHECKIN_ENDPOINTS` maps normalized same-origin menu
    paths to plugin POST endpoints.
  - `discoverPluginCheckinEndpoints(baseUrl, baseOrigin)` queries
    `GET /api/v1/settings/public` and filters `custom_menu_items`.
  - `requestCheckinEndpoint(url, accessToken)` issues proxied POST requests via
    `withSiteProxyRequestInit`.
  - `evaluateCheckinResponse(endpoint, res)` owns short-circuit decisions and
    dual-format JSON (`{ code, message, data }` envelope and direct JSON)
    normalization.
- `checkinAccount()` in `src/server/services/checkinService.ts` owns Sub2API
  managed JWT renewal (proactive and reactive `401` retry) through
  `refreshSub2ApiManagedSessionSingleflight`, matching `balanceService.ts`.
- `src/server/services/checkinMessageClassification.ts` is the single source of
  truth for check-in message classification (`isAlreadyCheckedInMessage`,
  `isUnsupportedCheckinMessage`, `isManualVerificationRequiredMessage`).
  `Sub2ApiAdapter`, `checkinService.ts`, and `failureReasonService.ts` must all
  delegate to it rather than maintaining separate keyword lists.

## Probing and Discovery Contracts

### 1. Native Endpoint Order

`Sub2ApiAdapter.checkin()` resolves the management base URL and probes
`SUB2API_NATIVE_CHECKIN_ENDPOINTS` sequentially with `POST`, `Bearer` auth,
`body: '{}'`, and a 15 s timeout (`SUB2API_CHECKIN_TIMEOUT_MS`):

1. `/api/v1/user/checkin`
2. `/api/v1/check-in`
3. `/api/v1/user/daily-checkin/claim`
4. `/api/v1/checkin`

### 2. Menu-Driven Same-Origin Plugin Discovery

Only when all native endpoints fall through does `Sub2ApiAdapter.checkin()` call
`discoverPluginCheckinEndpoints()` against `GET /api/v1/settings/public` (10 s
timeout, `SUB2API_PUBLIC_SETTINGS_TIMEOUT_MS`):

- Sort `custom_menu_items` by finite `sort_order` ascending.
- Skip items with `visibility` equal to `'admin'` (case-insensitive).
- Resolve `item.url` relative to `${baseUrl}/` and require `http:` or `https:`
  and strict `parsedItemUrl.origin === baseOrigin`.
- Normalize the pathname (strip trailing `/index.html?` and slashes, lowercase)
  and map only explicit known entries:
  - `/checkin` -> `/api/checkin`
  - `/perks` -> `/perks/api/checkin`
  - `/claim` -> `/claim/api/daily`
- Deduplicate mapped endpoints before issuing `POST` requests.

Do not blindly probe unannounced plugin endpoints when `custom_menu_items` does
not declare them, and never forward session JWTs to a different origin.

### 3. Short-Circuit Rules

Fall through to the next candidate endpoint **only** when the upstream response
indicates the route does not exist:

- HTTP `404` or `405`
- JSON payload with `code` equal to `404`, `405`, `'NOT_FOUND'`, or
  `'METHOD_NOT_ALLOWED'`
- Non-JSON body (such as an SPA HTML fallback page) on non-error or HTML 4xx
  responses

Immediately short-circuit and return (do not probe remaining endpoints) on:

- Success or already-checked-in (`already_checked_in`, `alreadyCheckedIn`,
  `already_claimed`, `alreadyClaimed`, `claimed === false`,
  `CHECKIN_ALREADY_CLAIMED`, `ALREADY_CHECKED_IN`, `ALREADY_CLAIMED`)
- `401` / `UNAUTHORIZED` / `UNAUTHENTICATED` (normalized to include `HTTP 401`
  so `checkinService.ts` can trigger managed refresh or token-expired alerts)
- `403`, `409` (defaults bare conflict to `'本轮已签到'`), or `>= 500`
- `TURNSTILE*` reason/code (normalized to match
  `isManualVerificationRequiredMessage`)
- `CHECKIN_DISABLED` reason/code (normalized to match
  `isUnsupportedCheckinMessage`)
- Request throw / timeout

If no native or declared plugin endpoint responds, return
`{ success: false, message: 'Check-in is not supported by Sub2API' }`.

## Security and Upstream Data Safety

- Follow [Upstream Response Safety](./upstream-response-safety.md): parse JSON
  strictly as data (`parseJsonObjectSafe` via `JSON.parse`), never evaluate
  upstream HTML/JS, and keep HTML checks linear.
- Enforce same-origin and non-admin checks on `custom_menu_items` so hostile or
  third-party menu entries (e.g., external shop links observed on live sites)
  cannot exfiltrate the account's `Authorization: Bearer` token.
- Never attempt to solve or bypass Cloudflare Turnstile or any CAPTCHA. Sites
  requiring Turnstile must degrade cleanly to `skipped`
  (`manual_turnstile_required`).

## Managed JWT Refresh and Reward Invariant

### Managed JWT Singleflight Refresh

In `checkinAccount()` (`src/server/services/checkinService.ts`):

1. **Proactive refresh**: When `isSub2ApiPlatform(site.platform)` and the
   account stores a managed `refreshToken` whose `tokenExpiresAt` satisfies
   `isManagedSub2ApiTokenDue()`, call `refreshSub2ApiManagedSessionSingleflight`
   before calling `adapter.checkin()`. If proactive refresh throws, continue
   with the current access token so reactive handling still runs if needed.
2. **Reactive `401` retry**: `shouldAttemptAutoRelogin()` includes `'unauthorized'`
   while excluding already-checked-in, unsupported, and Turnstile messages. On
   failure matching `shouldAttemptAutoRelogin()`, if a Sub2API managed
   `refreshToken` exists, run `refreshSub2ApiManagedSessionSingleflight` once
   and retry `adapter.checkin()` once. If refresh throws, propagate its message
   so `reportTokenExpired()` alerts when `isTokenExpiredError()` matches.

### Reward-Parser Coupling Invariant

Both `checkinService.ts` and `accountsOverviewService.ts` fall back to
`parseCheckinRewardAmount(log.message)` whenever `log.reward` is empty.
Therefore, synthetic check-in messages constructed by `Sub2ApiAdapter` **must
never embed bare numbers when `reward` is absent**:

- Emit `签到成功（连续 ${streak} 天）` only when `reward` is present.
- Emit `'签到成功（已达额度上限）'` (no numeric cap or streak digits) when
  `capped`/`full` is true and `reward` is absent.

## Classification and Degradation Matrix

| Upstream condition | `Sub2ApiAdapter.checkin()` result | `checkinService` status | `failureReasonService` code |
| --- | --- | --- | --- |
| Reward granted | `{ success: true, message, reward }` | `success` | `unknown_error` (`status: 'success'` -> `执行成功`) |
| Capped / zero reward | `{ success: true, message: '签到成功（已达额度上限）' }` | `success` | `unknown_error` (`status: 'success'` -> `执行成功`) |
| Already checked in / claimed / `409` | `success: true` or `false` with recognized phrase | `success` (refreshes balance; does not alert) | `already_checked_in` |
| No endpoint / `CHECKIN_DISABLED` | `{ success: false, message }` matching unsupported | `skipped` (health `degraded`, no failure alert) | `checkin_not_supported` |
| `TURNSTILE*` / manual challenge | `{ success: false, message }` matching Turnstile | `skipped` (health `degraded`, no failure alert) | `manual_turnstile_required` |
| `401` with valid `refresh_token` | `HTTP 401: ...` -> singleflight refresh + 1 retry | Result of retry | `token_expired` (if retry fails) |
| `403` / `>= 500` / network error | `{ success: false, message }` | `failed` (alerts normally) | `upstream_error` / `network_timeout` / `unknown_error` |

## Required Tests and Verification

When modifying this boundary, run:

- `npx vitest run src/server/services/platforms/sub2api.test.ts` (covers all 4
  native endpoints, all 3 menu plugins, short-circuiting, `401`, `409`,
  Turnstile, `CHECKIN_ALREADY_CLAIMED`, capped zero-reward, cross-origin/admin
  menu exclusion, and unsupported degradation)
- `npx vitest run src/server/services/checkinMessageClassification.test.ts src/server/services/checkinService.autoRelogin.test.ts src/server/services/failureReasonService.test.ts src/server/services/balanceService.autoRelogin.test.ts src/server/services/sub2apiRefreshSingleflight.test.ts`
- `npx vitest run scripts/dev/repo-drift-check.test.ts`
- `npm run repo:drift-check`
- `npm run typecheck`
- `npm run build:server`

Note: Automated tests validate behavior against local mock HTTP servers. Live
check-in smoke testing against real Sub2API sites is separate and should be
performed after deployment.

## Wrong and Correct

```typescript
// Wrong: leaking Bearer JWT to arbitrary custom_menu_items URLs.
const targetUrl = new URL(item.url, `${baseUrl}/`).toString();
await fetch(targetUrl, { headers: { Authorization: `Bearer ${token}` } });

// Correct: enforce http/https, strict same-origin, non-admin visibility, and explicit path mapping.
if (
  (parsedItemUrl.protocol !== 'http:' && parsedItemUrl.protocol !== 'https:') ||
  parsedItemUrl.origin !== baseOrigin
) {
  continue;
}
const pluginEndpoint = SUB2API_MENU_PLUGIN_CHECKIN_ENDPOINTS[normalizedPath];
```

```typescript
// Wrong: bare streak digits in message when reward is absent get misparsed as USD reward.
const message = streak ? `签到成功（连续 ${streak} 天）` : '签到成功';

// Correct: only attach streak when reward is populated; use digit-free text for capped zero-reward.
if (capped && !reward) {
  message = '签到成功（已达额度上限）';
} else if (reward && streak) {
  message = `签到成功（连续 ${streak} 天）`;
}
```
