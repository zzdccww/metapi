import { fetch, type RequestInit as UndiciRequestInit } from 'undici';
import {
  getCachedCfClearance,
  invalidateCachedCfClearance,
  isCaptchaSolverConfigured,
  solveCfClearance,
} from './captchaSolverService.js';
import {
  combineAbortSignals,
  createAbortError,
  getControlPlaneDeadlineScope,
} from './controlPlaneDeadline.js';
import {
  isHttpSiteProxyUrl,
  resolveEffectiveSiteProxyUrl,
  withSiteProxyRequestInit,
} from './siteProxy.js';

export const SHIELD_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

const CLOUDFLARE_DETECTION_SAMPLE_BYTES = 64 * 1024;
const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_CONTROL_PLANE_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const EPHEMERAL_SHIELD_COOKIE_NAMES = new Set([
  'cf_clearance',
  'acw_sc__v2',
  'cdn_sec_tc',
  'acw_tc',
]);

export interface ControlPlaneHeaderLike {
  get(name: string): string | null;
  getSetCookie?: () => string[];
}

export interface ControlPlaneFetchResult<T> {
  status: number;
  ok: boolean;
  contentType: string;
  rawText: string;
  parsed: T | null;
  jsonParsed: boolean;
  cookieHeader: string;
  challengeBlocked: boolean;
  responseTruncated: boolean;
  shieldSolved?: 'aliyun' | 'cloudflare';
}

export interface CustomChallengeContext {
  contentType: string;
  text: string;
  cookieHeader: string;
  headers: Record<string, string>;
  attempt: number;
}

export interface ControlPlaneCustomChallengeOutcome {
  retry?: boolean;
  cookieHeader?: string;
  headers?: Record<string, string>;
}

export interface ControlPlaneShieldOptions {
  maxAttempts?: number;
  perAttemptTimeoutMs?: number;
  maxResponseBytes?: number;
  useSiteProxy?: boolean;
  allowChallengeReplay?: boolean;
  allowCloudflareSolver?: boolean;
  deadlineMs?: number;
  signal?: AbortSignal;
  onCustomChallenge?: (
    ctx: CustomChallengeContext,
  ) => ControlPlaneCustomChallengeOutcome | null;
}

export function normalizeControlPlaneHeaders(
  headers?: UndiciRequestInit['headers'],
): Record<string, string> {
  const output: Record<string, string> = {};
  if (!headers) return output;

  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      output[String(key)] = String(value);
    }
    return output;
  }

  const maybeIterable = headers as { forEach?: (fn: (value: string, key: string) => void) => void };
  if (typeof maybeIterable.forEach === 'function') {
    maybeIterable.forEach((value, key) => {
      output[key] = value;
    });
    return output;
  }

  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    output[key] = String(value);
  }
  return output;
}

export function upsertCookieValue(cookieHeader: string, name: string, value: string): string {
  const parts = (cookieHeader || '').split(';').map((part) => part.trim()).filter(Boolean);
  let replaced = false;
  const next = parts.map((part) => {
    const eq = part.indexOf('=');
    if (eq < 0) return part;
    const key = part.slice(0, eq).trim();
    if (key !== name) return part;
    replaced = true;
    return `${name}=${value}`;
  });
  if (!replaced) next.push(`${name}=${value}`);
  return next.join('; ');
}

export function mergeSetCookiePairs(cookieHeader: string, setCookieHeaders: string[]): string {
  let merged = cookieHeader || '';
  for (const raw of setCookieHeaders) {
    if (!raw) continue;
    const firstPair = raw.split(';')[0]?.trim();
    if (!firstPair) continue;
    const eq = firstPair.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPair.slice(0, eq).trim();
    const value = firstPair.slice(eq + 1);
    merged = upsertCookieValue(merged, name, value);
  }
  return merged;
}

export function stripEphemeralShieldCookies(cookieHeader: string): string {
  if (!cookieHeader) return '';
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => {
      const eq = part.indexOf('=');
      if (eq <= 0) return true;
      const name = part.slice(0, eq).trim().toLowerCase();
      return !EPHEMERAL_SHIELD_COOKIE_NAMES.has(name);
    })
    .join('; ');
}

export function collectControlPlaneSetCookieHeaders(headers: ControlPlaneHeaderLike): string[] {
  const getSetCookie = headers.getSetCookie;
  if (typeof getSetCookie === 'function') {
    return getSetCookie.call(headers) || [];
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) {
      delete headers[key];
    }
  }
}

export function applyCfClearanceToHeaders(
  headers: Record<string, string>,
  solution: { cfClearance: string; userAgent: string },
): Record<string, string> {
  const next: Record<string, string> = { ...headers };
  const existingCookie = next.Cookie || next.cookie || '';
  deleteHeaderCaseInsensitive(next, 'cookie');
  next.Cookie = upsertCookieValue(existingCookie, 'cf_clearance', solution.cfClearance);
  deleteHeaderCaseInsensitive(next, 'user-agent');
  next['User-Agent'] = solution.userAgent;
  return next;
}

export function isCloudflareChallengeResponse(
  headers: { get(name: string): string | null },
  contentType: string,
  text: string,
): boolean {
  const body = (text || '').slice(0, CLOUDFLARE_DETECTION_SAMPLE_BYTES);
  const loweredBody = body.toLowerCase();

  // Never treat Cloudflare Tunnel/origin outage pages as solvable challenges.
  if (
    loweredBody.includes('cloudflare tunnel error')
    || loweredBody.includes('argo tunnel error')
    || loweredBody.includes('error 1033')
  ) {
    return false;
  }

  if ((headers.get('cf-mitigated') || '').trim().toLowerCase() === 'challenge') {
    return true;
  }

  const ct = (contentType || '').toLowerCase();
  const looksHtmlOrScript = ct.includes('text/html')
    || ct.includes('text/plain')
    || loweredBody.includes('<html')
    || loweredBody.includes('<!doctype')
    || loweredBody.includes('<script');
  if (!looksHtmlOrScript) return false;

  return (
    loweredBody.includes('cf_chl_opt')
    || loweredBody.includes('__cf_chl_')
    || loweredBody.includes('/cdn-cgi/challenge-platform/')
    || loweredBody.includes('just a moment...')
    || loweredBody.includes('attention required! | cloudflare')
    || loweredBody.includes('checking if the site connection is secure')
  );
}

export async function fetchWithControlPlaneShieldRetry<T>(
  url: string,
  options?: UndiciRequestInit,
  shieldOptions?: ControlPlaneShieldOptions,
): Promise<ControlPlaneFetchResult<T>> {
  const maxAttempts = Math.max(1, Math.min(5, Math.trunc(shieldOptions?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)));
  const useSiteProxy = shieldOptions?.useSiteProxy !== false;
  const method = String(options?.method || 'GET').toUpperCase();
  const defaultReplayAllowed = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const allowChallengeReplay = shieldOptions?.allowChallengeReplay ?? defaultReplayAllowed;
  const allowCloudflareSolver = shieldOptions?.allowCloudflareSolver !== false;
  const maxResponseBytes = Math.max(
    1,
    Math.trunc(shieldOptions?.maxResponseBytes ?? DEFAULT_CONTROL_PLANE_MAX_RESPONSE_BYTES),
  );

  const scope = getControlPlaneDeadlineScope();
  const deadlineCandidates = [shieldOptions?.deadlineMs, scope?.deadlineMs]
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const deadlineMs = deadlineCandidates.length > 0 ? Math.min(...deadlineCandidates) : null;
  const externalAbort = combineAbortSignals([
    options?.signal,
    shieldOptions?.signal,
    scope?.signal,
  ]);

  let baseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': SHIELD_USER_AGENT,
    ...normalizeControlPlaneHeaders(options?.headers),
  };

  const initialCookie = baseHeaders.Cookie || baseHeaders.cookie || '';
  deleteHeaderCaseInsensitive(baseHeaders, 'cookie');
  let requestCookieHeader = initialCookie;
  let persistentCookieHeader = stripEphemeralShieldCookies(initialCookie);

  const effectiveProxyUrl = useSiteProxy
    ? await resolveEffectiveSiteProxyUrl(url)
    : null;

  let usedCachedClearance = false;
  let cfSolveAttempted = false;
  let ephemeralCf: { cfClearance: string; userAgent: string } | null = null;
  let shieldSolved: 'aliyun' | 'cloudflare' | undefined;

  if (
    allowCloudflareSolver
    && isCaptchaSolverConfigured()
    && isHttpSiteProxyUrl(effectiveProxyUrl)
  ) {
    const cached = getCachedCfClearance(url, effectiveProxyUrl);
    if (cached) {
      ephemeralCf = { cfClearance: cached.cfClearance, userAgent: cached.userAgent };
      usedCachedClearance = true;
    }
  }

  let lastResult: ControlPlaneFetchResult<T> = {
    status: 0,
    ok: false,
    contentType: '',
    rawText: '',
    parsed: null,
    jsonParsed: false,
    cookieHeader: persistentCookieHeader,
    challengeBlocked: false,
    responseTruncated: false,
  };

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (externalAbort.signal.aborted) {
        if (deadlineMs !== null && Date.now() >= deadlineMs) {
          throw createAbortError('control-plane operation timed out');
        }
        throw createAbortError('control-plane request aborted', externalAbort.signal.reason);
      }
      if (deadlineMs !== null && Date.now() >= deadlineMs) {
        throw createAbortError('control-plane operation timed out');
      }

      let requestHeaders: Record<string, string> = { ...baseHeaders };
      deleteHeaderCaseInsensitive(requestHeaders, 'cookie');
      if (requestCookieHeader) requestHeaders.Cookie = requestCookieHeader;
      if (ephemeralCf) {
        requestHeaders = applyCfClearanceToHeaders(requestHeaders, ephemeralCf);
      }

      const remainingMs = deadlineMs !== null
        ? Math.max(0, deadlineMs - Date.now())
        : null;
      const timeoutCandidates = [shieldOptions?.perAttemptTimeoutMs, remainingMs]
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
      const attemptTimeoutMs = timeoutCandidates.length > 0 ? Math.min(...timeoutCandidates) : null;
      const attemptAbort = combineAbortSignals([
        externalAbort.signal,
        attemptTimeoutMs !== null ? AbortSignal.timeout(Math.max(1, Math.trunc(attemptTimeoutMs))) : null,
      ]);

      const requestOptions: UndiciRequestInit = {
        ...options,
        body: options?.body ?? undefined,
        headers: requestHeaders,
        signal: attemptAbort.signal,
      };
      const proxiedRequestOptions = useSiteProxy
        ? await withSiteProxyRequestInit(url, requestOptions)
        : requestOptions;

      let response: Awaited<ReturnType<typeof fetch>>;
      let rawText = '';
      let responseTruncated = false;
      let contentType = '';
      let parsed: T | null = null;
      let jsonParsed = false;
      try {
        response = await fetch(url, proxiedRequestOptions);
        contentType = response.headers.get('content-type') || '';
        const bounded = await readResponseTextBoundedWithMeta(response, maxResponseBytes);
        rawText = bounded.text;
        responseTruncated = bounded.truncated;
      } finally {
        attemptAbort.cleanup();
      }

      const setCookieHeaders = collectControlPlaneSetCookieHeaders(response.headers);
      requestCookieHeader = mergeSetCookiePairs(requestCookieHeader, setCookieHeaders);
      persistentCookieHeader = stripEphemeralShieldCookies(
        mergeSetCookiePairs(persistentCookieHeader, setCookieHeaders),
      );

      if (!responseTruncated && rawText.trim()) {
        try {
          parsed = JSON.parse(rawText) as T;
          jsonParsed = true;
        } catch {
          jsonParsed = false;
        }
      }

      lastResult = {
        status: response.status,
        ok: response.ok && !responseTruncated,
        contentType,
        rawText,
        parsed,
        jsonParsed,
        cookieHeader: persistentCookieHeader,
        challengeBlocked: false,
        responseTruncated,
        ...(shieldSolved ? { shieldSolved } : {}),
      };

      // A prefix may be syntactically valid JSON. Never interpret incomplete
      // data as a successful response or as permission to retry a request.
      if (responseTruncated || jsonParsed) {
        return lastResult;
      }

      if (shieldOptions?.onCustomChallenge) {
        const customOutcome = shieldOptions.onCustomChallenge({
          contentType,
          text: rawText,
          cookieHeader: requestCookieHeader,
          headers: { ...requestHeaders },
          attempt,
        });
        if (customOutcome?.retry) {
          if (!allowChallengeReplay) {
            return { ...lastResult, challengeBlocked: true };
          }
          if (attempt + 1 >= maxAttempts) {
            return lastResult;
          }
          if (customOutcome.headers) {
            baseHeaders = { ...baseHeaders, ...customOutcome.headers };
            deleteHeaderCaseInsensitive(baseHeaders, 'cookie');
          }
          if (customOutcome.cookieHeader !== undefined) {
            requestCookieHeader = customOutcome.cookieHeader;
          }
          shieldSolved = 'aliyun';
          continue;
        }
      }

      if (!isCloudflareChallengeResponse(response.headers, contentType, rawText)) {
        return lastResult;
      }

      if (cfSolveAttempted) {
        return { ...lastResult, challengeBlocked: true };
      }

      if (!allowCloudflareSolver || !allowChallengeReplay || !isCaptchaSolverConfigured()) {
        return { ...lastResult, challengeBlocked: true };
      }

      if (usedCachedClearance) {
        invalidateCachedCfClearance(url, effectiveProxyUrl);
        usedCachedClearance = false;
        ephemeralCf = null;
      }

      const solved = await solveCfClearance({
        url,
        proxyUrl: effectiveProxyUrl,
        deadlineMs: deadlineMs ?? undefined,
        signal: externalAbort.signal,
      });
      if (!solved.ok) {
        return { ...lastResult, challengeBlocked: true };
      }

      ephemeralCf = {
        cfClearance: solved.solution.cfClearance,
        userAgent: solved.solution.userAgent,
      };
      cfSolveAttempted = true;
      shieldSolved = 'cloudflare';
    }

    return lastResult;
  } finally {
    externalAbort.cleanup();
  }
}

async function readResponseTextBoundedWithMeta(
  response: { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null; text: () => Promise<string> },
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const limit = Math.max(1, Math.trunc(maxBytes));
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (total + value.byteLength > limit) {
          const remaining = limit - total;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            total = limit;
          }
          truncated = true;
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors on already-closed streams.
      }
    }
    return {
      text: Buffer.concat(chunks).toString('utf8'),
      truncated,
    };
  }
  const text = await response.text().catch(() => '');
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= limit) {
    return { text, truncated: false };
  }
  return { text: bytes.subarray(0, limit).toString('utf8'), truncated: true };
}

export async function readResponseTextBounded(
  response: { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null; text: () => Promise<string> },
  maxBytes: number,
): Promise<string> {
  const result = await readResponseTextBoundedWithMeta(response, maxBytes);
  return result.text;
}
