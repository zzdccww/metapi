import { fetch, type RequestInit as UndiciRequestInit } from 'undici';
import { config } from '../config.js';
import {
  isHttpSiteProxyUrl,
  normalizeSiteProxyUrl,
  withExplicitProxyRequestInit,
} from './siteProxy.js';
import {
  combineAbortSignals,
  consumeSolverSubmissionBudget,
  createAbortError,
  getControlPlaneDeadlineScope,
} from './controlPlaneDeadline.js';

import {
  DEFAULT_CAPTCHA_SOLVER_BASE_URL,
  parseCaptchaSolverBaseUrl,
  type CaptchaSolverBaseUrlValidation,
} from '../shared/captchaSolverSettings.js';

export { DEFAULT_CAPTCHA_SOLVER_BASE_URL, isLoopbackCaptchaSolverHost, type CaptchaSolverBaseUrlValidation } from '../shared/captchaSolverSettings.js';
export const CAPTCHA_SOLVER_MIN_TIMEOUT_SEC = 10;
export const CAPTCHA_SOLVER_MAX_TIMEOUT_SEC = 180;
export const CAPTCHA_SOLVER_DEFAULT_TIMEOUT_SEC = 60;
const CAPTCHA_SOLVER_HTTP_TIMEOUT_MS = 15_000;
const CAPTCHA_SOLVER_DEFAULT_POLL_INTERVAL_MS = 1_000;
const CF_CLEARANCE_CACHE_TTL_MS = 20 * 60 * 1000;
const CF_CLEARANCE_EXPIRY_SKEW_MS = 30 * 1000;
const CF_CLEARANCE_CACHE_MAX_ENTRIES = 200;
const CIRCUIT_BREAKER_MS = 10 * 60 * 1000;

export type CaptchaSolverKnownErrorCode =
  | 'ERROR_KEY_DOES_NOT_EXIST'
  | 'ERROR_KEY_DENIED_ACCESS'
  | 'ERROR_ACCOUNT_EXPIRED'
  | 'ERROR_ZERO_BALANCE'
  | 'ERROR_DAILY_LIMIT'
  | 'ERROR_RATE_LIMIT'
  | 'ERROR_CONCURRENCY_LIMIT'
  | 'ERROR_NO_SLOT_AVAILABLE'
  | 'ERROR_SERVICE_UNAVAILABLE'
  | 'ERROR_WRONG_PAGEURL'
  | 'ERROR_WRONG_CAPTCHA_ID'
  | 'ERROR_PROXY_REQUIRED'
  | 'ERROR_CF_CLEARANCE_FAILED'
  | 'ERROR_TIMEOUT'
  | 'ERROR_CAPTCHA_UNSOLVABLE';

export type CaptchaSolverErrorCode =
  | CaptchaSolverKnownErrorCode
  | 'NOT_CONFIGURED'
  | 'INVALID_BASE_URL'
  | 'INSECURE_BASE_URL'
  | 'INVALID_URL'
  | 'INVALID_SITEKEY'
  | 'CIRCUIT_OPEN'
  | 'NETWORK_ERROR'
  | 'LOCAL_TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'UNKNOWN_ERROR'
  | 'TOKEN_BASE_URL_MISMATCH'
  | 'SOLVER_BUDGET_EXHAUSTED'
  | 'CANCELLED';

export type CaptchaSolverSkipReason =
  | 'not_configured'
  | 'proxy_required'
  | 'unsupported_proxy'
  | 'proxy_auth_not_authorized'
  | 'circuit_open'
  | 'invalid_url'
  | 'invalid_sitekey'
  | 'solve_budget_exhausted'
  | 'deadline_insufficient'
  | 'cancelled';

export interface CfClearanceSolution {
  cfClearance: string;
  userAgent: string;
  domain?: string;
  path?: string;
  proxyUrl: string;
  solvedAtMs: number;
}

export interface TurnstileSolution {
  token: string;
  cfClearance?: CfClearanceSolution;
}

export interface RecaptchaSolution {
  token: string;
}

export type CaptchaSolverFailure = {
  ok: false;
  code: CaptchaSolverErrorCode;
  message: string;
  skippedReason?: CaptchaSolverSkipReason;
};

export type CaptchaSolverOutcome<T> =
  | { ok: true; solution: T; fromCache?: boolean }
  | CaptchaSolverFailure;

export interface CaptchaSolverBalanceInfo {
  balance: number;
  quotaTotal: number;
  quotaUsed: number;
  dailyLimit: number;
  dailyUsed: number;
  rpmLimit: number;
  concurrencyLimit: number;
  inFlight: number;
  expiresAt: string | null;
}

export type CaptchaSolverBalanceResult =
  | { ok: true; balance: CaptchaSolverBalanceInfo }
  | { ok: false; code: CaptchaSolverErrorCode; message: string };

export interface SolveCfClearanceInput {
  url: string;
  proxyUrl?: string | null;
  timeoutSec?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface SolveTurnstileInput {
  url: string;
  sitekey: string;
  action?: string;
  cdata?: string;
  proxyUrl?: string | null;
  timeoutSec?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface SolveRecaptchaInput {
  version: 'v3' | 'enterprise';
  url: string;
  sitekey: string;
  action: string;
  proxyUrl?: string | null;
  timeoutSec?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface TestCaptchaSolverConnectionInput {
  baseUrl?: string;
  apiToken?: string;
  useSystemProxy?: boolean;
}

const KNOWN_ERROR_CODES = new Set<string>([
  'ERROR_KEY_DOES_NOT_EXIST',
  'ERROR_KEY_DENIED_ACCESS',
  'ERROR_ACCOUNT_EXPIRED',
  'ERROR_ZERO_BALANCE',
  'ERROR_DAILY_LIMIT',
  'ERROR_RATE_LIMIT',
  'ERROR_CONCURRENCY_LIMIT',
  'ERROR_NO_SLOT_AVAILABLE',
  'ERROR_SERVICE_UNAVAILABLE',
  'ERROR_WRONG_PAGEURL',
  'ERROR_WRONG_CAPTCHA_ID',
  'ERROR_PROXY_REQUIRED',
  'ERROR_CF_CLEARANCE_FAILED',
  'ERROR_TIMEOUT',
  'ERROR_CAPTCHA_UNSOLVABLE',
]);

const SITEKEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

const cfClearanceCache = new Map<string, CfClearanceSolution>();
const inFlightCfClearance = new Map<string, Promise<CaptchaSolverOutcome<CfClearanceSolution>>>();

let circuitOpenUntilMs = 0;
let circuitOpenCode: CaptchaSolverErrorCode = 'UNKNOWN_ERROR';
let circuitOpenMessage = '';
let runtimeStateGeneration = 0;
let runtimeAbortController = new AbortController();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clampTimeoutSec(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return CAPTCHA_SOLVER_DEFAULT_TIMEOUT_SEC;
  return Math.min(
    CAPTCHA_SOLVER_MAX_TIMEOUT_SEC,
    Math.max(CAPTCHA_SOLVER_MIN_TIMEOUT_SEC, Math.trunc(parsed)),
  );
}

function parsePositiveNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function redactSecrets(text: string, secret: string | undefined): string {
  let redacted = text;
  const trimmedSecret = (secret || '').trim();
  if (trimmedSecret && redacted.includes(trimmedSecret)) {
    redacted = redacted.split(trimmedSecret).join('***');
  }
  // Never surface username/password material from URL-like provider errors.
  return redacted.replace(/\/\/[^/\s@]+@/g, '//***@');
}

function sanitizeMessage(raw: unknown, apiToken: string): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return 'Captcha solver request failed';
  const redacted = redactSecrets(text, apiToken);
  return redacted.length > 240 ? `${redacted.slice(0, 237)}...` : redacted;
}

function normalizeBoundCaptchaSolverBaseUrl(input: unknown): string {
  const result = parseCaptchaSolverBaseUrl(input, config);
  return result.ok ? result.value : '';
}

export function validateCaptchaSolverBaseUrl(
  input: unknown,
  options?: { nodeEnv?: string; allowInsecureHttp?: boolean },
): CaptchaSolverBaseUrlValidation {
  const useDefault = input == null || (typeof input === 'string' && !input.trim());
  return parseCaptchaSolverBaseUrl(useDefault ? DEFAULT_CAPTCHA_SOLVER_BASE_URL : input, {
    nodeEnv: options?.nodeEnv ?? config.nodeEnv,
    captchaSolverAllowInsecureHttp: options?.allowInsecureHttp ?? config.captchaSolverAllowInsecureHttp,
  });
}

export function normalizeCaptchaSolverBaseUrl(input: unknown): string {
  const result = validateCaptchaSolverBaseUrl(input);
  return result.ok ? result.value : '';
}

export function isCaptchaSolverTokenBoundToBaseUrl(baseUrl: string): boolean {
  const normalizedBase = normalizeCaptchaSolverBaseUrl(baseUrl);
  const normalizedBound = normalizeBoundCaptchaSolverBaseUrl(config.captchaSolverTokenBoundBaseUrl);
  return Boolean(normalizedBase && normalizedBound && normalizedBase === normalizedBound);
}

export function getAuthorizedCaptchaSolverTokenForBaseUrl(baseUrl: string): string | null {
  const token = (config.captchaSolverApiToken || '').trim();
  if (!token) return null;
  const normalizedTarget = normalizeCaptchaSolverBaseUrl(baseUrl);
  const normalizedBound = normalizeBoundCaptchaSolverBaseUrl(config.captchaSolverTokenBoundBaseUrl);
  if (!normalizedTarget || !normalizedBound || normalizedTarget !== normalizedBound) {
    return null;
  }
  return token;
}

export function sanitizeTargetUrlForSolver(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Third-party trust boundary: never forward userinfo, query parameters, or fragments.
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function proxyUrlHasCredentials(proxyUrl: string | null | undefined): boolean {
  const normalized = normalizeSiteProxyUrl(proxyUrl);
  if (!normalized) return false;
  try {
    const parsed = new URL(normalized);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

const SITEKEY_DENY_LIST = new Set([
  'undefined',
  'sitekey',
  'site_key',
  'placeholder',
  'default',
]);

function normalizeSiteKeyCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || SITEKEY_DENY_LIST.has(trimmed.toLowerCase())) return null;
  if (!SITEKEY_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function extractTurnstileSiteKeyFromHtml(html: string): string | null {
  const bounded = (html || '').slice(0, 256 * 1024);
  if (!bounded) return null;
  const lowered = bounded.toLowerCase();

  // 1. data-sitekey="..." or data-sitekey='...' or data-sitekey=...
  {
    const marker = 'data-sitekey';
    let searchFrom = 0;
    while (searchFrom < lowered.length) {
      const idx = lowered.indexOf(marker, searchFrom);
      if (idx < 0) break;
      searchFrom = idx + marker.length;
      let cursor = searchFrom;
      while (cursor < bounded.length && /\s/.test(bounded[cursor])) cursor += 1;
      if (bounded[cursor] !== '=') continue;
      cursor += 1;
      while (cursor < bounded.length && /\s/.test(bounded[cursor])) cursor += 1;
      const quote = bounded[cursor];
      if (quote === '"' || quote === '\'' || quote === '`') {
        cursor += 1;
        const end = bounded.indexOf(quote, cursor);
        if (end > cursor) {
          const candidate = normalizeSiteKeyCandidate(bounded.slice(cursor, end));
          if (candidate) return candidate;
        }
      } else {
        const end = cursor + 129;
        let tokenEnd = cursor;
        while (tokenEnd < bounded.length && tokenEnd < end && /[A-Za-z0-9_-]/.test(bounded[tokenEnd])) {
          tokenEnd += 1;
        }
        if (tokenEnd > cursor) {
          const candidate = normalizeSiteKeyCandidate(bounded.slice(cursor, tokenEnd));
          if (candidate) return candidate;
        }
      }
    }
  }

  // 2. Static literal: sitekey: "...", "sitekey": "...", sitekey = '...'
  {
    const marker = 'sitekey';
    let searchFrom = 0;
    while (searchFrom < lowered.length) {
      const idx = lowered.indexOf(marker, searchFrom);
      if (idx < 0) break;
      searchFrom = idx + marker.length;

      const prevChar = idx > 0 ? bounded[idx - 1] : '';
      if (prevChar && /[A-Za-z0-9_$]/.test(prevChar)) continue;
      let afterMarker = searchFrom;
      if (bounded[afterMarker] && /[A-Za-z0-9_$]/.test(bounded[afterMarker])) continue;

      // Skip optional closing quote from JSON object key (e.g. "sitekey": "...").
      if (afterMarker < bounded.length && (bounded[afterMarker] === '"' || bounded[afterMarker] === '\'')) {
        afterMarker += 1;
      }
      while (afterMarker < bounded.length && /\s/.test(bounded[afterMarker])) afterMarker += 1;
      if (bounded[afterMarker] !== ':' && bounded[afterMarker] !== '=') continue;
      afterMarker += 1;
      while (afterMarker < bounded.length && /\s/.test(bounded[afterMarker])) afterMarker += 1;

      const quote = bounded[afterMarker];
      if (quote !== '"' && quote !== '\'' && quote !== '`') continue;
      const start = afterMarker + 1;
      const maxEnd = Math.min(bounded.length, start + 129);
      const end = bounded.indexOf(quote, start);
      if (end <= start || end > maxEnd) continue;
      const candidate = normalizeSiteKeyCandidate(bounded.slice(start, end));
      if (candidate) return candidate;
    }
  }

  return null;
}

export function getConfiguredCaptchaSolverBaseUrl(): string {
  const normalized = normalizeCaptchaSolverBaseUrl(config.captchaSolverBaseUrl);
  return normalized || DEFAULT_CAPTCHA_SOLVER_BASE_URL;
}

export function isCaptchaSolverConfigured(): boolean {
  if (!config.captchaSolverEnabled) return false;
  const baseUrl = normalizeCaptchaSolverBaseUrl(config.captchaSolverBaseUrl);
  if (!baseUrl) return false;
  if (!isCaptchaSolverTokenBoundToBaseUrl(baseUrl)) return false;
  return Boolean((config.captchaSolverApiToken || '').trim());
}

function isCircuitOpen(nowMs = Date.now()): boolean {
  if (!circuitOpenUntilMs) return false;
  if (nowMs >= circuitOpenUntilMs) {
    circuitOpenUntilMs = 0;
    return false;
  }
  return true;
}

function openCircuit(code: CaptchaSolverErrorCode, message: string): void {
  circuitOpenUntilMs = Date.now() + CIRCUIT_BREAKER_MS;
  circuitOpenCode = code;
  circuitOpenMessage = message;
}

export function resetCaptchaSolverCircuit(): void {
  circuitOpenUntilMs = 0;
  circuitOpenCode = 'UNKNOWN_ERROR';
  circuitOpenMessage = '';
}

export function getCaptchaSolverCircuitState(): { open: boolean; untilMs: number; code: CaptchaSolverErrorCode; message: string } {
  const open = isCircuitOpen();
  return {
    open,
    untilMs: open ? circuitOpenUntilMs : 0,
    code: open ? circuitOpenCode : 'UNKNOWN_ERROR',
    message: open ? circuitOpenMessage : '',
  };
}

export function clearCaptchaSolverRuntimeState(): void {
  runtimeStateGeneration += 1;
  const previousAbortController = runtimeAbortController;
  runtimeAbortController = new AbortController();
  previousAbortController.abort(createAbortError('Captcha solver runtime state cleared'));
  cfClearanceCache.clear();
  inFlightCfClearance.clear();
  resetCaptchaSolverCircuit();
}

function parseOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildCfCacheKey(url: string, proxyUrl: string | null | undefined): string | null {
  const origin = parseOrigin(url);
  const normalizedProxy = normalizeSiteProxyUrl(proxyUrl);
  if (!origin || !normalizedProxy || !isHttpSiteProxyUrl(normalizedProxy)) return null;
  return `${origin}|${normalizedProxy}`;
}

export function getCachedCfClearance(url: string, proxyUrl?: string | null): CfClearanceSolution | null {
  const key = buildCfCacheKey(url, proxyUrl);
  if (!key) return null;
  const cached = cfClearanceCache.get(key);
  if (!cached) return null;
  const expiresAt = cached.solvedAtMs + CF_CLEARANCE_CACHE_TTL_MS - CF_CLEARANCE_EXPIRY_SKEW_MS;
  if (Date.now() >= expiresAt) {
    cfClearanceCache.delete(key);
    return null;
  }
  return cached;
}

export function storeCachedCfClearance(url: string, solution: CfClearanceSolution): void {
  cacheCfClearanceForUrl(url, solution);
}

function cacheCfClearanceForUrl(url: string, solution: CfClearanceSolution): void {
  const key = buildCfCacheKey(url, solution.proxyUrl);
  if (!key) return;
  const now = Date.now();
  for (const [existingKey, entry] of cfClearanceCache) {
    if (now >= entry.solvedAtMs + CF_CLEARANCE_CACHE_TTL_MS - CF_CLEARANCE_EXPIRY_SKEW_MS) {
      cfClearanceCache.delete(existingKey);
    }
  }
  cfClearanceCache.delete(key);
  while (cfClearanceCache.size >= CF_CLEARANCE_CACHE_MAX_ENTRIES) {
    const oldestKey = cfClearanceCache.keys().next().value;
    if (!oldestKey) break;
    cfClearanceCache.delete(oldestKey);
  }
  cfClearanceCache.set(key, solution);
}

export function invalidateCachedCfClearance(url: string, proxyUrl?: string | null): void {
  const key = buildCfCacheKey(url, proxyUrl);
  if (!key) return;
  cfClearanceCache.delete(key);
}

function isProviderErrorPayload(payload: unknown, httpStatus: number): boolean {
  if (httpStatus >= 400) return true;
  if (!isPlainRecord(payload)) return false;
  const errorId = payload.errorId;
  if (typeof errorId === 'number' && errorId !== 0) return true;
  if (typeof errorId === 'string' && errorId.trim() && errorId.trim() !== '0') return true;
  const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode.trim() : '';
  if (errorCode) return true;
  const status = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
  if (status === 'error' || status === 'failed') return true;
  return false;
}

function normalizeProviderError(
  payload: unknown,
  httpStatus: number,
  apiToken: string,
): { code: CaptchaSolverErrorCode; message: string } {
  const record = isPlainRecord(payload) ? payload : {};
  const rawCode = [
    record.errorCode,
    record.error_code,
    record.code,
  ].find((value) => typeof value === 'string' && value.trim().length > 0);
  const candidateCode = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const rawMessage = [
    record.errorDescription,
    record.error_description,
    record.message,
    record.msg,
    record.error,
  ].find((value) => typeof value === 'string' && value.trim().length > 0);
  const message = sanitizeMessage(rawMessage, apiToken);

  if (candidateCode && KNOWN_ERROR_CODES.has(candidateCode)) {
    return { code: candidateCode as CaptchaSolverKnownErrorCode, message };
  }
  if (httpStatus === 402) return { code: 'ERROR_ZERO_BALANCE', message };
  if (httpStatus === 429) {
    if (candidateCode.includes('DAILY')) return { code: 'ERROR_DAILY_LIMIT', message };
    if (candidateCode.includes('CONCURRENCY')) return { code: 'ERROR_CONCURRENCY_LIMIT', message };
    return { code: 'ERROR_RATE_LIMIT', message };
  }
  if (httpStatus === 503) return { code: 'ERROR_SERVICE_UNAVAILABLE', message };
  if (httpStatus === 401) return { code: 'ERROR_KEY_DOES_NOT_EXIST', message };
  if (httpStatus === 403) return { code: 'ERROR_KEY_DENIED_ACCESS', message };
  if (candidateCode && candidateCode.startsWith('ERROR_')) {
    return { code: 'UNKNOWN_ERROR', message: `${candidateCode}: ${message}` };
  }
  return { code: 'UNKNOWN_ERROR', message };
}

function maybeOpenCircuitFromError(code: CaptchaSolverErrorCode, message: string): void {
  if (code === 'ERROR_ZERO_BALANCE' || code === 'ERROR_DAILY_LIMIT') {
    openCircuit(code, message);
  }
}

function buildSolverFetchInit(
  useSystemProxy: boolean,
  options: UndiciRequestInit,
): UndiciRequestInit {
  const systemProxyUrl = useSystemProxy
    ? normalizeSiteProxyUrl(config.systemProxyUrl)
    : null;
  if (!systemProxyUrl) return options;
  return withExplicitProxyRequestInit(systemProxyUrl, options);
}

async function postSolverJson(input: {
  baseUrl: string;
  apiToken: string;
  useSystemProxy: boolean;
  path: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  deadlineMs?: number;
}): Promise<
  | { ok: true; status: number; payload: unknown }
  | { ok: false; code: CaptchaSolverErrorCode; message: string }
> {
  const remainingMs = input.deadlineMs !== undefined
    ? input.deadlineMs - Date.now()
    : CAPTCHA_SOLVER_HTTP_TIMEOUT_MS;
  if (remainingMs <= 0) {
    return { ok: false, code: 'LOCAL_TIMEOUT', message: 'Captcha solver request deadline exceeded' };
  }
  const httpTimeoutMs = Math.max(1, Math.min(CAPTCHA_SOLVER_HTTP_TIMEOUT_MS, Math.trunc(remainingMs)));
  const combinedSignal = combineAbortSignals([
    input.signal,
    AbortSignal.timeout(httpTimeoutMs),
  ]);
  const url = `${input.baseUrl}${input.path}`;
  const init: UndiciRequestInit = {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${input.apiToken}`,
    },
    body: JSON.stringify(input.body),
    signal: combinedSignal.signal,
  };
  const requestInit = buildSolverFetchInit(input.useSystemProxy, init);

  let response: Awaited<ReturnType<typeof fetch>>;
  let rawText = '';
  try {
    response = await fetch(url, requestInit);
    rawText = await response.text();
  } catch (err: any) {
    const raw = typeof err?.message === 'string' ? err.message : 'network error';
    const isTimeout = err?.name === 'TimeoutError'
      || err?.name === 'AbortError'
      || err?.code === 'UND_ERR_CONNECT_TIMEOUT'
      || err?.code === 'ABORT_ERR';
    if (input.signal?.aborted) {
      return {
        ok: false,
        code: 'CANCELLED',
        message: sanitizeMessage(raw || 'Captcha solver request cancelled', input.apiToken),
      };
    }
    return {
      ok: false,
      code: isTimeout ? 'LOCAL_TIMEOUT' : 'NETWORK_ERROR',
      message: sanitizeMessage(raw, input.apiToken),
    };
  } finally {
    combinedSignal.cleanup();
  }

  let payload: unknown = null;
  if (rawText.trim()) {
    try {
      payload = JSON.parse(rawText) as unknown;
    } catch {
      payload = null;
    }
  }

  if (isProviderErrorPayload(payload, response.status)) {
    return {
      ok: false,
      ...normalizeProviderError(payload, response.status, input.apiToken),
    };
  }
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      message: `Unexpected non-JSON response from captcha solver (${input.path})`,
    };
  }
  return { ok: true, status: response.status, payload };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : createAbortError('aborted'));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason instanceof Error ? signal.reason : createAbortError('aborted'));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function extractTaskId(payload: unknown): string | null {
  if (!isPlainRecord(payload)) return null;
  const candidates = [payload.taskId, payload.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return null;
}

function extractCfClearanceValue(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (isPlainRecord(raw)) {
    if (typeof raw.value === 'string' && raw.value.trim()) return raw.value.trim();
  }
  return null;
}

function extractCfClearanceSolution(
  payload: unknown,
  proxyUrl: string,
): CfClearanceSolution | null {
  if (!isPlainRecord(payload)) return null;
  const solution = isPlainRecord(payload.solution) ? payload.solution : null;
  if (!solution) return null;

  const clearanceValue = extractCfClearanceValue(solution.cf_clearance ?? solution.cfClearance);
  const userAgent = typeof solution.user_agent === 'string'
    ? solution.user_agent.trim()
    : (typeof solution.userAgent === 'string' ? solution.userAgent.trim() : '');
  if (!clearanceValue || !userAgent) return null;

  const cookieObj = isPlainRecord(solution.cf_clearance) ? solution.cf_clearance : null;
  const domain = cookieObj && typeof cookieObj.domain === 'string' ? cookieObj.domain.trim() || undefined : undefined;
  const path = cookieObj && typeof cookieObj.path === 'string' ? cookieObj.path.trim() || undefined : undefined;

  return {
    cfClearance: clearanceValue,
    userAgent,
    domain,
    path,
    proxyUrl,
    solvedAtMs: Date.now(),
  };
}

interface SolverExecutionContext {
  baseUrl: string;
  apiToken: string;
  useSystemProxy: boolean;
  timeoutSec: number;
  effectiveDeadlineMs: number | null;
  signal: AbortSignal;
  cleanup: () => void;
  isCancelled: () => boolean;
  isDeadlineExceeded: () => boolean;
  consumeSubmitBudget: () => boolean;
}

type SolverExecutionInit =
  | { ok: true; context: SolverExecutionContext }
  | { ok: false; failure: CaptchaSolverFailure };

function initSolverExecution(input: {
  timeoutSec?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
}): SolverExecutionInit {
  const scope = getControlPlaneDeadlineScope();
  const runtimeGeneration = runtimeStateGeneration;
  const runtimeSignal = runtimeAbortController.signal;
  const combined = combineAbortSignals([runtimeSignal, input.signal, scope?.signal]);
  const deadlineCandidates = [input.deadlineMs, scope?.deadlineMs]
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const effectiveDeadlineMs = deadlineCandidates.length > 0
    ? Math.min(...deadlineCandidates)
    : null;
  const isDeadlineExceeded = () => (
    effectiveDeadlineMs !== null && Date.now() >= effectiveDeadlineMs
  );
  const isCancelled = () => (
    runtimeGeneration !== runtimeStateGeneration
    || runtimeSignal.aborted
    || Boolean(input.signal?.aborted)
    || Boolean(scope?.signal.aborted && !isDeadlineExceeded())
  );

  if (isCancelled()) {
    combined.cleanup();
    return {
      ok: false,
      failure: {
        ok: false,
        code: 'CANCELLED',
        skippedReason: 'cancelled',
        message: 'Captcha solver task cancelled',
      },
    };
  }
  if (isDeadlineExceeded()) {
    combined.cleanup();
    return {
      ok: false,
      failure: {
        ok: false,
        code: 'LOCAL_TIMEOUT',
        skippedReason: 'deadline_insufficient',
        message: 'Captcha solver caller deadline already exceeded',
      },
    };
  }

  const timeoutSec = clampTimeoutSec(input.timeoutSec ?? config.captchaSolverTimeoutSec);
  if (effectiveDeadlineMs !== null && (effectiveDeadlineMs - Date.now()) < timeoutSec * 1000) {
    combined.cleanup();
    return {
      ok: false,
      failure: {
        ok: false,
        code: 'LOCAL_TIMEOUT',
        skippedReason: 'deadline_insufficient',
        message: 'Caller deadline is shorter than the configured captcha solver timeout',
      },
    };
  }

  return {
    ok: true,
    context: {
      baseUrl: getConfiguredCaptchaSolverBaseUrl(),
      apiToken: config.captchaSolverApiToken.trim(),
      useSystemProxy: config.captchaSolverUseSystemProxy,
      timeoutSec,
      effectiveDeadlineMs,
      signal: combined.signal,
      cleanup: combined.cleanup,
      isCancelled,
      isDeadlineExceeded,
      consumeSubmitBudget: () => consumeSolverSubmissionBudget(scope),
    },
  };
}

function normalizeExecutionFailure<T>(
  context: SolverExecutionContext,
  failure: CaptchaSolverFailure,
): CaptchaSolverOutcome<T> {
  if (context.isCancelled()) {
    return {
      ok: false,
      code: 'CANCELLED',
      skippedReason: 'cancelled',
      message: failure.message || 'Captcha solver task cancelled',
    };
  }
  if (context.isDeadlineExceeded() || failure.code === 'LOCAL_TIMEOUT') {
    return {
      ...failure,
      code: 'LOCAL_TIMEOUT',
      skippedReason: failure.skippedReason ?? 'deadline_insufficient',
    };
  }
  return failure;
}

function buildTaskPollDeadlineMs(context: SolverExecutionContext, maxWaitMs: number): number {
  const localDeadlineMs = Date.now() + Math.max(1, Math.trunc(maxWaitMs));
  return context.effectiveDeadlineMs !== null
    ? Math.min(localDeadlineMs, context.effectiveDeadlineMs)
    : localDeadlineMs;
}

async function pollTaskUntilSettled(input: {
  baseUrl: string;
  apiToken: string;
  useSystemProxy: boolean;
  taskId: string;
  deadlineMs: number;
  pollIntervalMs: number;
  context: SolverExecutionContext;
}): Promise<
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; code: CaptchaSolverErrorCode; message: string }
> {
  const intervalMs = Math.max(1, Math.trunc(input.pollIntervalMs || CAPTCHA_SOLVER_DEFAULT_POLL_INTERVAL_MS));

  while (Date.now() < input.deadlineMs) {
    if (input.context.isCancelled()) {
      return { ok: false, code: 'CANCELLED', message: 'Captcha solver task cancelled' };
    }
    if (input.context.isDeadlineExceeded()) {
      return { ok: false, code: 'LOCAL_TIMEOUT', message: 'Timed out waiting for captcha solver result' };
    }
    try {
      await sleep(
        Math.min(intervalMs, Math.max(1, input.deadlineMs - Date.now())),
        input.context.signal,
      );
    } catch {
      if (input.context.isCancelled()) {
        return { ok: false, code: 'CANCELLED', message: 'Captcha solver task cancelled' };
      }
      return { ok: false, code: 'LOCAL_TIMEOUT', message: 'Timed out waiting for captcha solver result' };
    }
    if (input.context.isCancelled()) {
      return { ok: false, code: 'CANCELLED', message: 'Captcha solver task cancelled' };
    }
    if (Date.now() > input.deadlineMs) break;

    const result = await postSolverJson({
      baseUrl: input.baseUrl,
      apiToken: input.apiToken,
      useSystemProxy: input.useSystemProxy,
      path: '/result',
      body: { id: input.taskId },
      signal: input.context.signal,
      deadlineMs: input.deadlineMs,
    });
    if (!result.ok) {
      if (result.code !== 'CANCELLED') {
        maybeOpenCircuitFromError(result.code, result.message);
      }
      const normalized = normalizeExecutionFailure<Record<string, unknown>>(input.context, result);
      return normalized.ok
        ? { ok: true, payload: normalized.solution as unknown as Record<string, unknown> }
        : normalized;
    }

    const payload = result.payload as Record<string, unknown>;
    const status = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
    if (status === 'processing' || status === 'pending' || status === 'queued') {
      continue;
    }
    if (status !== 'ready') {
      return {
        ok: false,
        code: 'INVALID_RESPONSE',
        message: `Unexpected captcha solver task status: ${status || 'unknown'}`,
      };
    }
    return { ok: true, payload };
  }

  return {
    ok: false,
    code: 'LOCAL_TIMEOUT',
    message: 'Timed out waiting for captcha solver result',
  };
}

function buildSolverSubmitBudgetFailure(): CaptchaSolverFailure {
  return {
    ok: false,
    code: 'SOLVER_BUDGET_EXHAUSTED',
    skippedReason: 'solve_budget_exhausted',
    message: 'Captcha solver submission budget already consumed for this business task',
  };
}

export async function testCaptchaSolverConnection(
  override?: TestCaptchaSolverConnectionInput,
): Promise<CaptchaSolverBalanceResult> {
  const rawBaseUrl = override?.baseUrl !== undefined ? override.baseUrl : config.captchaSolverBaseUrl;
  const validation = validateCaptchaSolverBaseUrl(rawBaseUrl);
  if (!validation.ok) {
    return { ok: false, code: validation.code, message: validation.message };
  }
  const baseUrl = validation.value;

  let apiToken: string;
  if (override?.apiToken !== undefined) {
    apiToken = override.apiToken.trim();
  } else {
    const authorizedToken = getAuthorizedCaptchaSolverTokenForBaseUrl(baseUrl);
    if (!authorizedToken) {
      const hasSavedToken = Boolean((config.captchaSolverApiToken || '').trim());
      if (hasSavedToken) {
        return {
          ok: false,
          code: 'TOKEN_BASE_URL_MISMATCH',
          message: '求解器 API 地址与已保存 Token 的授权地址不一致，请重新填写 API Token',
        };
      }
      return { ok: false, code: 'NOT_CONFIGURED', message: '请先填写求解器 API Token' };
    }
    apiToken = authorizedToken;
  }
  const useSystemProxy = override?.useSystemProxy !== undefined
    ? override.useSystemProxy
    : config.captchaSolverUseSystemProxy;

  if (!apiToken) {
    return { ok: false, code: 'NOT_CONFIGURED', message: '请先填写求解器 API Token' };
  }

  const result = await postSolverJson({
    baseUrl,
    apiToken,
    useSystemProxy,
    path: '/balance',
    body: {},
  });
  if (!result.ok) {
    return { ok: false, code: result.code, message: result.message };
  }

  const payload = result.payload as Record<string, unknown>;
  const amount = payload.balance;
  if (
    (typeof amount !== 'number' && !(typeof amount === 'string' && amount.trim()))
    || !Number.isFinite(Number(amount)) || Number(amount) < 0
  ) {
    return { ok: false, code: 'INVALID_RESPONSE', message: '求解器未返回有效余额' };
  }
  const balance: CaptchaSolverBalanceInfo = {
    balance: Number(amount),
    quotaTotal: parsePositiveNumber(payload.quota_total, 0),
    quotaUsed: parsePositiveNumber(payload.quota_used, 0),
    dailyLimit: parsePositiveNumber(payload.daily_limit, 0),
    dailyUsed: parsePositiveNumber(payload.daily_used, 0),
    rpmLimit: parsePositiveNumber(payload.rpm_limit, 0),
    concurrencyLimit: parsePositiveNumber(payload.concurrency_limit, 0),
    inFlight: parsePositiveNumber(payload.in_flight, 0),
    expiresAt: typeof payload.expires_at === 'string' ? payload.expires_at : null,
  };
  if (apiToken === getAuthorizedCaptchaSolverTokenForBaseUrl(baseUrl)) {
    resetCaptchaSolverCircuit();
  }
  return { ok: true, balance };
}

export async function solveCfClearance(
  input: SolveCfClearanceInput,
): Promise<CaptchaSolverOutcome<CfClearanceSolution>> {
  const origin = parseOrigin(input.url);
  const sanitizedUrl = sanitizeTargetUrlForSolver(input.url);
  if (!origin || !sanitizedUrl) {
    return { ok: false, code: 'INVALID_URL', skippedReason: 'invalid_url', message: 'Invalid target URL for cf_clearance solving' };
  }
  if (!isCaptchaSolverConfigured()) {
    return { ok: false, code: 'NOT_CONFIGURED', skippedReason: 'not_configured', message: 'Captcha solver is not configured' };
  }
  if (isCircuitOpen()) {
    return {
      ok: false,
      code: 'CIRCUIT_OPEN',
      skippedReason: 'circuit_open',
      message: `Captcha solver circuit open: ${circuitOpenCode} (${circuitOpenMessage})`,
    };
  }

  const normalizedProxy = normalizeSiteProxyUrl(input.proxyUrl);
  if (!normalizedProxy) {
    return {
      ok: false,
      code: 'ERROR_PROXY_REQUIRED',
      skippedReason: 'proxy_required',
      message: 'cf_clearance solving requires an HTTP(S) proxy for the target site',
    };
  }
  if (!isHttpSiteProxyUrl(normalizedProxy)) {
    return {
      ok: false,
      code: 'ERROR_PROXY_REQUIRED',
      skippedReason: 'unsupported_proxy',
      message: 'cf_clearance solving requires an HTTP(S) proxy; SOCKS proxies are unsupported',
    };
  }
  if (proxyUrlHasCredentials(normalizedProxy) && !config.captchaSolverAllowAuthenticatedProxy) {
    return {
      ok: false,
      code: 'ERROR_PROXY_REQUIRED',
      skippedReason: 'proxy_auth_not_authorized',
      message: 'Resolved proxy contains credentials; enable captcha_solver_allow_authenticated_proxy to authorize sharing it with the third-party solver',
    };
  }

  const cached = getCachedCfClearance(input.url, normalizedProxy);
  if (cached) {
    return { ok: true, solution: cached, fromCache: true };
  }

  const cacheKey = `${origin}|${normalizedProxy}`;
  const existingFlight = inFlightCfClearance.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const initialized = initSolverExecution({
    timeoutSec: input.timeoutSec,
    deadlineMs: input.deadlineMs,
    signal: input.signal,
  });
  if (!initialized.ok) {
    return initialized.failure;
  }
  const context = initialized.context;

  const flight = (async (): Promise<CaptchaSolverOutcome<CfClearanceSolution>> => {
    try {
      if (context.isCancelled()) {
        return normalizeExecutionFailure(context, {
          ok: false,
          code: 'CANCELLED',
          skippedReason: 'cancelled',
          message: 'Captcha solver task cancelled',
        });
      }
      if (context.isDeadlineExceeded()) {
        return normalizeExecutionFailure(context, {
          ok: false,
          code: 'LOCAL_TIMEOUT',
          skippedReason: 'deadline_insufficient',
          message: 'Captcha solver caller deadline exceeded',
        });
      }
      if (!context.consumeSubmitBudget()) {
        return buildSolverSubmitBudgetFailure();
      }

      const submitted = await postSolverJson({
        baseUrl: context.baseUrl,
        apiToken: context.apiToken,
        useSystemProxy: context.useSystemProxy,
        path: '/cf_clearance',
        body: {
          url: sanitizedUrl,
          proxy: normalizedProxy,
          timeout: context.timeoutSec,
        },
        signal: context.signal,
        deadlineMs: context.effectiveDeadlineMs ?? undefined,
      });
      if (!submitted.ok) {
        if (submitted.code !== 'CANCELLED') {
          maybeOpenCircuitFromError(submitted.code, submitted.message);
        }
        return normalizeExecutionFailure(context, submitted);
      }

      const taskId = extractTaskId(submitted.payload);
      if (!taskId) {
        return { ok: false, code: 'INVALID_RESPONSE', message: 'Captcha solver did not return a taskId' };
      }

      const configuredWaitMs = input.maxWaitMs !== undefined
        ? Math.max(1, Math.trunc(input.maxWaitMs))
        : context.timeoutSec * 1000;
      const settled = await pollTaskUntilSettled({
        baseUrl: context.baseUrl,
        apiToken: context.apiToken,
        useSystemProxy: context.useSystemProxy,
        taskId,
        deadlineMs: buildTaskPollDeadlineMs(context, configuredWaitMs),
        pollIntervalMs: input.pollIntervalMs ?? CAPTCHA_SOLVER_DEFAULT_POLL_INTERVAL_MS,
        context,
      });
      if (!settled.ok) {
        if (settled.code !== 'CANCELLED') {
          maybeOpenCircuitFromError(settled.code, settled.message);
        }
        return normalizeExecutionFailure(context, settled);
      }

      const solution = extractCfClearanceSolution(settled.payload, normalizedProxy);
      if (!solution) {
        return { ok: false, code: 'INVALID_RESPONSE', message: 'Captcha solver returned incomplete cf_clearance solution' };
      }
      if (!context.isCancelled()) {
        cacheCfClearanceForUrl(input.url, solution);
      }
      return { ok: true, solution };
    } finally {
      context.cleanup();
    }
  })();

  inFlightCfClearance.set(cacheKey, flight);
  try {
    const outcome = await flight;
    if (!outcome.ok && outcome.code !== 'CANCELLED') {
      console.warn(`[captcha-solver] cf_clearance solve failed for ${origin}: ${outcome.code}`);
    }
    return outcome;
  } finally {
    if (inFlightCfClearance.get(cacheKey) === flight) {
      inFlightCfClearance.delete(cacheKey);
    }
  }
}

export async function solveTurnstile(
  input: SolveTurnstileInput,
): Promise<CaptchaSolverOutcome<TurnstileSolution>> {
  const origin = parseOrigin(input.url);
  const sanitizedUrl = sanitizeTargetUrlForSolver(input.url);
  if (!origin || !sanitizedUrl) {
    return { ok: false, code: 'INVALID_URL', skippedReason: 'invalid_url', message: 'Invalid target URL for Turnstile solving' };
  }
  const sitekey = (input.sitekey || '').trim();
  if (!SITEKEY_PATTERN.test(sitekey)) {
    return { ok: false, code: 'INVALID_SITEKEY', skippedReason: 'invalid_sitekey', message: 'Invalid Turnstile sitekey' };
  }
  if (!isCaptchaSolverConfigured()) {
    return { ok: false, code: 'NOT_CONFIGURED', skippedReason: 'not_configured', message: 'Captcha solver is not configured' };
  }
  if (isCircuitOpen()) {
    return {
      ok: false,
      code: 'CIRCUIT_OPEN',
      skippedReason: 'circuit_open',
      message: `Captcha solver circuit open: ${circuitOpenCode} (${circuitOpenMessage})`,
    };
  }

  const normalizedProxy = normalizeSiteProxyUrl(input.proxyUrl);
  const httpProxy = isHttpSiteProxyUrl(normalizedProxy) ? normalizedProxy : null;
  if (httpProxy && proxyUrlHasCredentials(httpProxy) && !config.captchaSolverAllowAuthenticatedProxy) {
    return {
      ok: false,
      code: 'ERROR_PROXY_REQUIRED',
      skippedReason: 'proxy_auth_not_authorized',
      message: 'Resolved proxy contains credentials; enable captcha_solver_allow_authenticated_proxy to authorize sharing it with the third-party solver',
    };
  }

  const initialized = initSolverExecution({
    timeoutSec: input.timeoutSec,
    deadlineMs: input.deadlineMs,
    signal: input.signal,
  });
  if (!initialized.ok) {
    return initialized.failure;
  }
  const context = initialized.context;

  try {
    if (!context.consumeSubmitBudget()) {
      return buildSolverSubmitBudgetFailure();
    }

    const submitBody: Record<string, unknown> = {
      url: sanitizedUrl,
      sitekey,
      timeout: context.timeoutSec,
    };
    if (input.action?.trim()) submitBody.action = input.action.trim();
    if (input.cdata?.trim()) submitBody.cdata = input.cdata.trim();
    if (httpProxy) submitBody.proxy = httpProxy;

    const submitted = await postSolverJson({
      baseUrl: context.baseUrl,
      apiToken: context.apiToken,
      useSystemProxy: context.useSystemProxy,
      path: '/turnstile',
      body: submitBody,
      signal: context.signal,
      deadlineMs: context.effectiveDeadlineMs ?? undefined,
    });
    if (!submitted.ok) {
      if (submitted.code !== 'CANCELLED') {
        maybeOpenCircuitFromError(submitted.code, submitted.message);
      }
      const failure = normalizeExecutionFailure<TurnstileSolution>(context, submitted);
      if (!failure.ok && failure.code !== 'CANCELLED') {
        console.warn(`[captcha-solver] turnstile submit failed for ${origin}: ${failure.code}`);
      }
      return failure;
    }

    const taskId = extractTaskId(submitted.payload);
    if (!taskId) {
      return { ok: false, code: 'INVALID_RESPONSE', message: 'Captcha solver did not return a taskId' };
    }

    const configuredWaitMs = input.maxWaitMs !== undefined
      ? Math.max(1, Math.trunc(input.maxWaitMs))
      : context.timeoutSec * 1000;
    const settled = await pollTaskUntilSettled({
      baseUrl: context.baseUrl,
      apiToken: context.apiToken,
      useSystemProxy: context.useSystemProxy,
      taskId,
      deadlineMs: buildTaskPollDeadlineMs(context, configuredWaitMs),
      pollIntervalMs: input.pollIntervalMs ?? CAPTCHA_SOLVER_DEFAULT_POLL_INTERVAL_MS,
      context,
    });
    if (!settled.ok) {
      if (settled.code !== 'CANCELLED') {
        maybeOpenCircuitFromError(settled.code, settled.message);
      }
      const failure = normalizeExecutionFailure<TurnstileSolution>(context, settled);
      if (!failure.ok && failure.code !== 'CANCELLED') {
        console.warn(`[captcha-solver] turnstile poll failed for ${origin}: ${failure.code}`);
      }
      return failure;
    }

    const solutionRecord = isPlainRecord(settled.payload.solution) ? settled.payload.solution : null;
    const token = typeof solutionRecord?.token === 'string' ? solutionRecord.token.trim() : '';
    if (!token) {
      return { ok: false, code: 'INVALID_RESPONSE', message: 'Captcha solver returned empty Turnstile token' };
    }

    let cfClearance: CfClearanceSolution | undefined;
    if (httpProxy && !context.isCancelled()) {
      const extractedClearance = extractCfClearanceSolution(settled.payload, httpProxy);
      if (extractedClearance) {
        cfClearance = extractedClearance;
        cacheCfClearanceForUrl(input.url, extractedClearance);
      }
    }

    return {
      ok: true,
      solution: {
        token,
        ...(cfClearance ? { cfClearance } : {}),
      },
    };
  } finally {
    context.cleanup();
  }
}

export async function solveRecaptcha(
  input: SolveRecaptchaInput,
): Promise<CaptchaSolverOutcome<RecaptchaSolution>> {
  const origin = parseOrigin(input.url);
  const sanitizedUrl = sanitizeTargetUrlForSolver(input.url);
  if (!origin || !sanitizedUrl) {
    return { ok: false, code: 'INVALID_URL', skippedReason: 'invalid_url', message: 'Invalid target URL for reCAPTCHA solving' };
  }
  const sitekey = (input.sitekey || '').trim();
  if (!SITEKEY_PATTERN.test(sitekey)) {
    return { ok: false, code: 'INVALID_SITEKEY', skippedReason: 'invalid_sitekey', message: 'Invalid reCAPTCHA sitekey' };
  }
  if (!isCaptchaSolverConfigured()) {
    return { ok: false, code: 'NOT_CONFIGURED', skippedReason: 'not_configured', message: 'Captcha solver is not configured' };
  }
  if (isCircuitOpen()) {
    return {
      ok: false,
      code: 'CIRCUIT_OPEN',
      skippedReason: 'circuit_open',
      message: `Captcha solver circuit open: ${circuitOpenCode} (${circuitOpenMessage})`,
    };
  }

  const normalizedProxy = normalizeSiteProxyUrl(input.proxyUrl);
  const httpProxy = isHttpSiteProxyUrl(normalizedProxy) ? normalizedProxy : null;
  if (httpProxy && proxyUrlHasCredentials(httpProxy) && !config.captchaSolverAllowAuthenticatedProxy) {
    return {
      ok: false,
      code: 'ERROR_PROXY_REQUIRED',
      skippedReason: 'proxy_auth_not_authorized',
      message: 'Resolved proxy contains credentials; enable captcha_solver_allow_authenticated_proxy to authorize sharing it with the third-party solver',
    };
  }

  const initialized = initSolverExecution({
    timeoutSec: input.timeoutSec,
    deadlineMs: input.deadlineMs,
    signal: input.signal,
  });
  if (!initialized.ok) {
    return initialized.failure;
  }
  const context = initialized.context;

  try {
    if (!context.consumeSubmitBudget()) {
      return buildSolverSubmitBudgetFailure();
    }
    const submitBody: Record<string, unknown> = {
      url: sanitizedUrl,
      sitekey,
      action: input.action,
      timeout: context.timeoutSec,
    };
    if (httpProxy) submitBody.proxy = httpProxy;

    const submitted = await postSolverJson({
      baseUrl: context.baseUrl,
      apiToken: context.apiToken,
      useSystemProxy: context.useSystemProxy,
      path: input.version === 'enterprise' ? '/recaptcha_enterprise' : '/recaptcha_v3',
      body: submitBody,
      signal: context.signal,
      deadlineMs: context.effectiveDeadlineMs ?? undefined,
    });
    if (!submitted.ok) {
      if (submitted.code !== 'CANCELLED') {
        maybeOpenCircuitFromError(submitted.code, submitted.message);
      }
      return normalizeExecutionFailure(context, submitted);
    }

    const taskId = extractTaskId(submitted.payload);
    if (!taskId) {
      return { ok: false, code: 'INVALID_RESPONSE', message: 'Captcha solver did not return a taskId' };
    }

    const configuredWaitMs = input.maxWaitMs !== undefined
      ? Math.max(1, Math.trunc(input.maxWaitMs))
      : context.timeoutSec * 1000;
    const settled = await pollTaskUntilSettled({
      baseUrl: context.baseUrl,
      apiToken: context.apiToken,
      useSystemProxy: context.useSystemProxy,
      taskId,
      deadlineMs: buildTaskPollDeadlineMs(context, configuredWaitMs),
      pollIntervalMs: input.pollIntervalMs ?? CAPTCHA_SOLVER_DEFAULT_POLL_INTERVAL_MS,
      context,
    });
    if (!settled.ok) {
      if (settled.code !== 'CANCELLED') {
        maybeOpenCircuitFromError(settled.code, settled.message);
      }
      return normalizeExecutionFailure(context, settled);
    }

    const solutionRecord = isPlainRecord(settled.payload.solution) ? settled.payload.solution : null;
    const token = typeof solutionRecord?.token === 'string' ? solutionRecord.token.trim() : '';
    if (!token) {
      return { ok: false, code: 'INVALID_RESPONSE', message: 'Captcha solver returned empty reCAPTCHA token' };
    }
    return { ok: true, solution: { token } };
  } finally {
    context.cleanup();
  }
}
