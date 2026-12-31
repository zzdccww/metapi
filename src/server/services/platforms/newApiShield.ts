import type { RequestInit as UndiciRequestInit } from 'undici';
import {
  fetchWithControlPlaneShieldRetry,
  upsertCookieValue,
} from '../controlPlaneShield.js';

export function buildNewApiCookieCandidates(token: string): string[] {
  const trimmed = (token || '').trim();
  if (!trimmed) return [];

  const raw = trimmed.startsWith('Bearer ') ? trimmed.slice(7).trim() : trimmed;
  const candidates: string[] = [];

  if (raw.includes('=')) {
    candidates.push(raw);
  }

  candidates.push(`session=${raw}`);
  candidates.push(`token=${raw}`);

  return Array.from(new Set(candidates));
}

export function hasUsableSessionCookie(cookieHeader: string): boolean {
  if (!cookieHeader) return false;
  const ignored = new Set(['acw_tc', 'acw_sc__v2', 'cdn_sec_tc', 'cf_clearance']);
  const pairs = cookieHeader.split(';').map((part) => part.trim()).filter(Boolean);
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim().toLowerCase();
    if (!name || ignored.has(name)) continue;
    if (
      name === 'session'
      || name === 'token'
      || name === 'auth_token'
      || name === 'access_token'
      || name === 'jwt'
      || name === 'jwt_token'
      || name.includes('session')
      || name.includes('token')
      || name.includes('auth')
    ) {
      return true;
    }
  }
  return false;
}

function parseChallengeArg1(html: string): string | null {
  const match = html.match(/var\s+arg1\s*=\s*['"]([0-9a-fA-F]+)['"]/);
  return match?.[1]?.toUpperCase() || null;
}

function isChallengeIdentifierChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

function skipChallengeWhitespace(html: string, index: number): number {
  let pos = index;
  while (pos < html.length && /\s/.test(html[pos])) pos += 1;
  return pos;
}

function parseChallengeMapping(html: string): number[] | null {
  // Linear scan replacing the former quadratic regex:
  // /for\(var m=\[([^\]]+)\],p=L\(0x115\)/
  const opener = 'for(var m=[';
  const closer = '],p=L(0x115)';
  let searchFrom = 0;
  while (searchFrom < html.length) {
    const startIdx = html.indexOf(opener, searchFrom);
    if (startIdx < 0) return null;
    searchFrom = startIdx + opener.length;
    const listStart = startIdx + opener.length;
    const firstCloseIdx = html.indexOf(']', listStart);
    if (firstCloseIdx < 0) return null;
    if (firstCloseIdx <= listStart || !html.startsWith(closer, firstCloseIdx)) {
      // Every opener before this close shares the same first ']' and cannot match.
      searchFrom = firstCloseIdx + 1;
      continue;
    }

    const values = html.slice(listStart, firstCloseIdx).split(',').map((raw) => {
      const value = raw.trim().toLowerCase();
      if (!value) return Number.NaN;
      if (value.startsWith('0x')) return Number.parseInt(value.slice(2), 16);
      return Number.parseInt(value, 10);
    });

    if (values.some((value) => Number.isNaN(value))) return null;
    return values;
  }
  return null;
}

function parseChallengeStringTable(html: string): string | null {
  // Linear scan replacing the former quadratic regex:
  // /function\s+[\w$]+\(\)\s*\{\s*var\s+[\w$]+\s*=\s*\[([^\]]*)\]/
  const marker = 'function';
  let searchFrom = 0;
  while (searchFrom < html.length) {
    const idx = html.indexOf(marker, searchFrom);
    if (idx < 0) return null;
    searchFrom = idx + marker.length;

    let pos = idx + marker.length;
    const wsStart = pos;
    pos = skipChallengeWhitespace(html, pos);
    if (pos === wsStart) continue;

    const nameStart = pos;
    while (pos < html.length && isChallengeIdentifierChar(html[pos])) pos += 1;
    if (pos === nameStart) continue;

    pos = skipChallengeWhitespace(html, pos);
    if (html[pos] !== '(' || html[pos + 1] !== ')') continue;
    pos += 2;

    pos = skipChallengeWhitespace(html, pos);
    if (html[pos] !== '{') continue;
    pos += 1;

    pos = skipChallengeWhitespace(html, pos);
    if (html.slice(pos, pos + 3) !== 'var') continue;
    pos += 3;

    const varWsStart = pos;
    pos = skipChallengeWhitespace(html, pos);
    if (pos === varWsStart) continue;

    const varNameStart = pos;
    while (pos < html.length && isChallengeIdentifierChar(html[pos])) pos += 1;
    if (pos === varNameStart) continue;

    pos = skipChallengeWhitespace(html, pos);
    if (html[pos] !== '=') continue;
    pos += 1;

    pos = skipChallengeWhitespace(html, pos);
    if (html[pos] !== '[') continue;
    pos += 1;

    const end = html.indexOf(']', pos);
    if (end < 0) return null;
    return html.slice(pos, end);
  }
  return null;
}

const CHALLENGE_STRING_LITERAL_PATTERN = /'([A-Za-z0-9+/=]*)'/g;

// The challenge page ships a string table encoded with a case-swapped base64
// alphabet. Decode it as data only: upstream script is never executed.
function decodeChallengeTableEntry(encoded: string): string | null {
  const standard = encoded.replace(/[a-zA-Z]/g, (ch) => (
    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()
  ));
  try {
    return Buffer.from(standard, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function parseChallengeXorSeed(html: string, expectedLength: number): string | null {
  const table = parseChallengeStringTable(html);
  if (!table || expectedLength <= 0) return null;

  const candidates = new Set<string>();
  for (const match of table.matchAll(CHALLENGE_STRING_LITERAL_PATTERN)) {
    const decoded = decodeChallengeTableEntry(match[1]);
    if (decoded && decoded.length === expectedLength && /^[0-9a-f]+$/i.test(decoded)) {
      candidates.add(decoded.toLowerCase());
    }
  }

  // Fail closed unless exactly one plausible seed is present.
  return candidates.size === 1 ? [...candidates][0] : null;
}

export function solveNewApiAcwScV2(html: string): string | null {
  const arg1 = parseChallengeArg1(html);
  const mapping = parseChallengeMapping(html);
  if (!arg1 || !mapping) return null;
  const xorSeed = parseChallengeXorSeed(html, arg1.length);
  if (!xorSeed) {
    // A recognized challenge (arg1 + mapping) without a unique seed fails closed,
    // which disables the cookie retry. Say so instead of degrading silently.
    console.warn('[new-api-shield] challenge page has no unique XOR seed; failing closed without cookie retry');
    return null;
  }

  const reordered: string[] = [];
  for (let i = 0; i < arg1.length; i += 1) {
    const ch = arg1[i];
    for (let j = 0; j < mapping.length; j += 1) {
      if (mapping[j] === i + 1) {
        reordered[j] = ch;
      }
    }
  }

  const source = reordered.join('');
  let out = '';
  for (let i = 0; i < source.length && i < xorSeed.length; i += 2) {
    const left = Number.parseInt(source.slice(i, i + 2), 16);
    const right = Number.parseInt(xorSeed.slice(i, i + 2), 16);
    if (Number.isNaN(left) || Number.isNaN(right)) return null;
    out += (left ^ right).toString(16).padStart(2, '0');
  }

  return out || null;
}

function isShieldChallenge(contentType: string, text: string): boolean {
  const sample = (text || '').slice(0, 256 * 1024);
  const normalizedType = (contentType || '').toLowerCase();
  if (normalizedType.includes('text/html') && /var\s+arg1\s*=|acw_sc__v2|cdn_sec_tc|<script/i.test(sample)) {
    return true;
  }
  return /var\s+arg1\s*=/.test(sample);
}

export interface NewApiShieldRetryOptions {
  allowChallengeReplay?: boolean;
  allowCloudflareSolver?: boolean;
  deadlineMs?: number;
  signal?: AbortSignal;
  maxResponseBytes?: number;
}

export async function fetchJsonWithShieldCookieRetry<T>(
  url: string,
  options?: UndiciRequestInit,
  shieldOptions?: NewApiShieldRetryOptions,
): Promise<{ data: T | null; cookieHeader: string }> {
  const result = await fetchWithControlPlaneShieldRetry<T>(url, options, {
    maxAttempts: 3,
    allowChallengeReplay: shieldOptions?.allowChallengeReplay,
    allowCloudflareSolver: shieldOptions?.allowCloudflareSolver,
    deadlineMs: shieldOptions?.deadlineMs,
    signal: shieldOptions?.signal,
    maxResponseBytes: shieldOptions?.maxResponseBytes,
    onCustomChallenge: ({ contentType, text, cookieHeader }) => {
      if (!isShieldChallenge(contentType, text)) return null;
      if (!cookieHeader) return null;

      const acwScV2 = solveNewApiAcwScV2(text.slice(0, 256 * 1024));
      if (!acwScV2) return null;

      return {
        retry: true,
        cookieHeader: upsertCookieValue(cookieHeader, 'acw_sc__v2', acwScV2),
      };
    },
  });

  return {
    data: result.jsonParsed ? result.parsed : null,
    cookieHeader: result.cookieHeader,
  };
}
