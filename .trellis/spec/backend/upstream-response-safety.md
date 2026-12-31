# Upstream Response Safety

## Scope and Trigger

Read this contract before parsing, decoding, or otherwise interpreting a body
that came from a configured upstream site: platform adapters under
`src/server/services/platforms/**`, pricing and quota probes, and any new
anti-bot or challenge handling. An upstream response body is attacker-controlled
data even when the host is configured by an administrator: the operator may
configure a hostile site, a site may be compromised, and the transport may be a
site proxy outside operator control.

The rule exists because the fork previously executed challenge script through
`node:vm` with a contextified host object. `node:vm` is not a security sandbox;
with any host object in the context, `this.constructor.constructor('return process')()`
reaches the host `process`, which is remote code execution in the server process.
Both call paths were reachable from unattended schedulers, so no administrator
interaction was required.

## Signatures and Ownership

- `solveNewApiAcwScV2(html: string): string | null` in
  `src/server/services/platforms/newApiShield.ts` owns challenge solving. It is
  the single implementation; `NewApiAdapter.solveAcwScV2` delegates to it and
  must not re-implement parsing.
- `parseChallengeArg1`, `parseChallengeMapping`, `parseChallengeStringTable`,
  `parseChallengeXorSeed` and `decodeChallengeTableEntry` are private to that
  module. Do not export them or copy them into an adapter.
- `fetchJsonWithShieldCookieRetry(url, options, shieldOptions?)` owns the shared
  shield cookie retry loop: challenge detection, `Set-Cookie` merging, replay
  policy, and the bounded retry count. It delegates the actual multi-shield loop
  to `src/server/services/controlPlaneShield.ts`, which tries
  `solveNewApiAcwScV2` first and then opt-in Cloudflare `cf_clearance` solving
  (see [human-verification-solver.md](./human-verification-solver.md)).
  `NewApiAdapter.fetchJsonRawWithCookie` delegates to the same shared helper.
- `controlPlaneShield.ts` always reads response bodies through
  `readResponseTextBoundedWithMeta()` with a default 10 MiB cap
  (`DEFAULT_CONTROL_PLANE_MAX_RESPONSE_BYTES`), cancels the stream at the limit,
  and reports `responseTruncated: true`. This response-read bound is separate
  from detection/parse scan bounds.
- Any new Turnstile sitekey or Cloudflare challenge detection over upstream
  HTML must limit scanned length (e.g. 256 KB for sitekey extraction, 64 KB for
  challenge detection) and use linear scans without quadratic regexes or script
  execution. `extractTurnstileSiteKeyFromHtml` in `captchaSolverService.ts` and
  `isCloudflareChallengeResponse` in `controlPlaneShield.ts` enforce these caps.

## Parsing Contracts

Never execute upstream-supplied script. `node:vm` is banned in
`src/server/**` non-test source and the ban is executable: rule
`no-node-vm-execution` in `scripts/dev/repo-drift-check.ts` reports a violation
for static `from 'node:vm'`, dynamic `import('node:vm')` and `require('vm')`
forms, in the bare or `node:`-prefixed spelling. The same prohibition applies to
`eval`, `new Function`, and to handing a response body to any other interpreter.
Extract the values you need with explicit parsing and reimplement the
transformation in TypeScript.

Fail closed. If the structure is unrecognized, or the data is ambiguous, return
`null` and let the caller skip the optimistic retry. Specifically, the XOR seed
is accepted only when exactly one decoded table entry has the expected length
and matches `/^[0-9a-f]+$/i`; two plausible candidates must yield `null` rather
than letting the first match win. A recognized challenge (`arg1` and mapping
present) that cannot produce a unique seed emits exactly one `console.warn` so
the degradation is visible; that warning must not include response content. An
unrecognized page returns `null` silently.

Treat regex cost and read size over a body as attacker-chosen. Historically
both the string-table pattern and the mapping pattern in `newApiShield.ts` were
quadratic when a body repeated an unterminated array opener (measured on Node
25: 64 KB cost 0.35 s + 0.44 s and 1 MB cost 65 s + 107 s, blocking the event
loop). That historical quadratic risk is now **fixed for those parsers**: both
were replaced with linear scanners (`parseChallengeStringTable`,
`parseChallengeMapping`) and `newApiShield.test.ts` includes an adversarial
repeated-openers test that completes in linear time without backtracking stalls.
Do not reintroduce regexes with nested/overlapping quantifiers over upstream
bodies. Response read limits and scan limits are separate: `controlPlaneShield`
bounds body reads (default 10 MiB, `responseTruncated: true`), challenge
detection scans the first 64 KB, and Turnstile sitekey extraction scans at most
256 KB. Direct upstream `.text()` reads outside `controlPlaneShield` are not
globally capped by that mechanism and must follow their own bounded-read
contracts.

Keep protocol handling honest. Do not widen a parser to accept shapes you have
not seen in a real page, and do not treat a successful parse as proof the
upstream is benign.

## Validation Matrix

| Upstream body condition | Required result |
| --- | --- |
| Recognized challenge, one plausible seed | Solved token, no script execution |
| Script injected anywhere in the page | Never evaluated; no global side effect |
| `arg1` or mapping absent | `null`, no further parsing |
| String table empty or seed ambiguous | `null` plus one warning, no retry |
| Repeated unterminated array openers (adversarial) | Linear-time scan, fail closed (`null`), no event-loop stall |
| Shield response body exceeds `maxResponseBytes` | Cancel the stream, set `responseTruncated: true` and `ok: false`. Do not parse a prefix as JSON or authorize replay. |
| Valid JSON body | Returned to the caller unchanged |

## Good, Base, and Bad Cases

- Base: a 4.3 KB challenge page solves to its expected cookie value.
- Good: the same page with an injected marker that escapes a vm realm
  (`this.constructor.constructor('return globalThis')()`) fails closed and never
  sets the host marker. A plain `globalThis.marker = true` is not sufficient
  evidence: inside a `node:vm` context it only writes to the sandbox global.
- Bad: passing the page to `runInContext` with a context containing any host
  function. The sandbox boundary does not exist and the process is lost.
- Bad: adding a new upstream scan with quadratic regexes or unbounded response
  reads. The historical `newApiShield.ts` quadratic parsers are fixed and
  regression-tested, but new code must remain linear/bounded; direct reads
  outside `controlPlaneShield` still need their own caps.

## Required Tests

A change to challenge parsing needs a test that proves data-only handling, not
just the happy path. See `src/server/services/platforms/newApiShield.test.ts`:
it mocks `node:vm` to record `createContext` / `runInContext` calls and asserts
the log stays empty, injects a host-realm escape marker to prove no evaluation,
asserts the warning count on the fail-closed seed paths, and includes an
adversarial repeated-openers linear-time regression. `controlPlaneShield.test.ts`
covers bounded response read truncation (`responseTruncated`), challenge
detection excluding tunnel errors, and ephemeral cookie stripping.

Verify a new test fails against the old implementation before trusting it. When
this spec was written, reverting the two sources failed every test in the file,
including `expected true to be undefined` for the host marker — the escape is
reproducible from the suite, not only from the audit write-up. Note the shape of
that marker: a plain `globalThis.marker = true` inside a `node:vm` context writes
only to the sandbox global, so a test using it would have passed against the
vulnerable build and proved nothing.

Run `npm run typecheck:server`, the focused adapter suites
(`newApiShield.test.ts`, `newApi.test.ts`, `controlPlaneShield.test.ts`,
`captchaSolverService.test.ts`,
`modelPricingService.anyrouter.test.ts`), `scripts/dev/repo-drift-check.test.ts`
and `npm run repo:drift-check` after touching this boundary. When the fix is a
security repair, also confirm the built artifact carries it: `dist/` is rebuilt
from source by `docker/Dockerfile`, so a checkout change protects nothing until
the image is rebuilt and redeployed.

## Wrong and Correct

```typescript
// Wrong: node:vm with a host object in the context is not a sandbox.
const context = createContext({ decodeURIComponent });
runInContext(extractedScript, context);

// Correct: decode the data the page carries, reimplement the transform here.
const seed = parseChallengeXorSeed(html, arg1.length);
if (!seed) return null;
```
