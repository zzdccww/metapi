import { detectPlatformByUrlHint, parseHttpUrlCandidate } from '../../../shared/platformIdentity.js';
import {
  ApiTokenInfo,
  BasePlatformAdapter,
  CheckinResult,
  BalanceInfo,
  CreateApiTokenOptions,
  SubscriptionPlanSummary,
  SubscriptionSummary,
  type SiteAnnouncement,
  UserInfo,
} from './base.js';
import { resolveEffectiveSiteProxyUrl } from '../siteProxy.js';
import { fetchWithControlPlaneShieldRetry } from '../controlPlaneShield.js';
import {
  DEFAULT_CHECKIN_TASK_TIMEOUT_MS,
  runWithControlPlaneDeadline,
} from '../controlPlaneDeadline.js';
import {
  extractTurnstileSiteKeyFromHtml,
  isCaptchaSolverConfigured,
  solveTurnstile,
} from '../captchaSolverService.js';
import { stripTrailingSlashes } from '../urlNormalization.js';
import {
  isAlreadyCheckedInMessage,
  isManualVerificationRequiredMessage,
  isUnsupportedCheckinMessage,
} from '../checkinMessageClassification.js';

const SUB2API_NATIVE_CHECKIN_ENDPOINTS = [
  '/api/v1/user/checkin',
  '/api/v1/check-in',
  '/api/v1/user/daily-checkin/claim',
  '/api/v1/checkin',
] as const;

const SUB2API_MENU_PLUGIN_CHECKIN_ENDPOINTS: Readonly<Record<string, string>> = {
  '/checkin': '/api/checkin',
  '/perks': '/perks/api/checkin',
  '/claim': '/claim/api/daily',
};

const SUB2API_CHECKIN_TIMEOUT_MS = 15_000;
const SUB2API_TURNSTILE_PAGE_MAX_BYTES = 256 * 1024;
const SUB2API_PLUGIN_PAGE_PATHS: Readonly<Record<string, string>> = {
  '/api/checkin': '/checkin/',
  '/perks/api/checkin': '/perks/',
  '/claim/api/daily': '/claim/',
};
const SUB2API_PUBLIC_SETTINGS_TIMEOUT_MS = 10_000;
const SUB2API_CHECKIN_UNSUPPORTED_MESSAGE = 'Check-in is not supported by Sub2API';

function normalizeBaseUrl(baseUrl: string): string {
  return stripTrailingSlashes(baseUrl || '');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Sub2API adapter.
 *
 * Sub2API uses JWT-based auth with endpoints under /api/v1/*.
 * It does NOT support password login.
 * Check-in supports common Sub2API native endpoints and same-origin custom-menu
 * check-in plugins, gracefully reporting unsupported when unavailable.
 * Balance is derived from a USD amount returned by /api/v1/auth/me.
 */
export class Sub2ApiAdapter extends BasePlatformAdapter {
  readonly platformName = 'sub2api';

  private roundCurrency(value: number): number {
    return Math.round(value * 1_000_000) / 1_000_000;
  }

  private parsePositiveInteger(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
    if (typeof raw === 'string') {
      const parsed = Number.parseInt(raw.trim(), 10);
      if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    }
    return undefined;
  }

  private parseNonNegativeInteger(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
    if (typeof raw === 'string') {
      const parsed = Number.parseInt(raw.trim(), 10);
      if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
    }
    return undefined;
  }

  private parseNonNegativeNumber(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return this.roundCurrency(raw);
    }
    if (typeof raw === 'string') {
      const parsed = Number(raw.trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        return this.roundCurrency(parsed);
      }
    }
    return undefined;
  }

  private parseDateTime(raw: unknown): string | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      const ms = raw > 10_000_000_000 ? raw : raw * 1000;
      return new Date(ms).toISOString();
    }
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric > 10_000_000_000 ? numeric : numeric * 1000;
      return new Date(ms).toISOString();
    }

    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    return undefined;
  }

  private parseSubscriptionItem(raw: unknown): SubscriptionPlanSummary | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const item = raw as Record<string, unknown>;
    const group = item.group && typeof item.group === 'object' && !Array.isArray(item.group)
      ? item.group as Record<string, unknown>
      : null;

    const normalized: SubscriptionPlanSummary = {};

    const id = this.parsePositiveInteger(item.id);
    if (id) normalized.id = id;

    const groupId = this.parsePositiveInteger(item.group_id ?? item.groupId ?? group?.id);
    if (groupId) normalized.groupId = groupId;

    const groupNameCandidates = [
      item.group_name,
      item.groupName,
      item.name,
      item.title,
      group?.name,
      group?.title,
    ];
    for (const candidate of groupNameCandidates) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (!trimmed) continue;
      normalized.groupName = trimmed;
      break;
    }

    if (typeof item.status === 'string' && item.status.trim()) {
      normalized.status = item.status.trim();
    }

    const expiresAt = this.parseDateTime(
      item.expires_at
      ?? item.expiresAt
      ?? item.expired_at
      ?? item.expiredAt
      ?? item.end_at
      ?? item.endAt
      ?? item.end_time
      ?? item.endTime
      ?? item.current_period_end
      ?? item.currentPeriodEnd,
    );
    if (expiresAt) normalized.expiresAt = expiresAt;

    const dailyUsedUsd = this.parseNonNegativeNumber(item.daily_used_usd ?? item.dailyUsedUsd);
    if (dailyUsedUsd !== undefined) normalized.dailyUsedUsd = dailyUsedUsd;

    const dailyLimitUsd = this.parseNonNegativeNumber(item.daily_limit_usd ?? item.dailyLimitUsd);
    if (dailyLimitUsd !== undefined) normalized.dailyLimitUsd = dailyLimitUsd;

    const weeklyUsedUsd = this.parseNonNegativeNumber(item.weekly_used_usd ?? item.weeklyUsedUsd);
    if (weeklyUsedUsd !== undefined) normalized.weeklyUsedUsd = weeklyUsedUsd;

    const weeklyLimitUsd = this.parseNonNegativeNumber(item.weekly_limit_usd ?? item.weeklyLimitUsd);
    if (weeklyLimitUsd !== undefined) normalized.weeklyLimitUsd = weeklyLimitUsd;

    const monthlyUsedUsd = this.parseNonNegativeNumber(
      item.monthly_used_usd
      ?? item.monthlyUsedUsd
      ?? item.used_usd
      ?? item.usedUsd
      ?? item.total_used_usd
      ?? item.totalUsedUsd,
    );
    if (monthlyUsedUsd !== undefined) normalized.monthlyUsedUsd = monthlyUsedUsd;

    const monthlyLimitUsd = this.parseNonNegativeNumber(
      item.monthly_limit_usd
      ?? item.monthlyLimitUsd
      ?? item.limit_usd
      ?? item.limitUsd
      ?? item.total_limit_usd
      ?? item.totalLimitUsd,
    );
    if (monthlyLimitUsd !== undefined) normalized.monthlyLimitUsd = monthlyLimitUsd;

    return Object.keys(normalized).length > 0 ? normalized : null;
  }

  private parseSubscriptionItems(raw: unknown): SubscriptionPlanSummary[] {
    const rawItems = (() => {
      if (Array.isArray(raw)) return raw;
      if (raw && typeof raw === 'object') {
        const body = raw as Record<string, unknown>;
        if (Array.isArray(body.subscriptions)) return body.subscriptions;
        if (Array.isArray(body.items)) return body.items;
        if (Array.isArray(body.list)) return body.list;
        if (Array.isArray(body.data)) return body.data;
      }
      return [];
    })();

    return rawItems
      .map((item) => this.parseSubscriptionItem(item))
      .filter((item): item is SubscriptionPlanSummary => !!item);
  }

  private buildSubscriptionSummary(payload: unknown): SubscriptionSummary {
    const body = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : {};
    const subscriptions = this.parseSubscriptionItems(payload);
    const activeCount = this.parseNonNegativeInteger(body.active_count ?? body.activeCount);
    const totalUsedUsd = this.parseNonNegativeNumber(body.total_used_usd ?? body.totalUsedUsd);
    const inferredUsedUsd = subscriptions.reduce((sum, item) => sum + (item.monthlyUsedUsd || 0), 0);

    return {
      activeCount: activeCount ?? subscriptions.length,
      totalUsedUsd: totalUsedUsd ?? this.roundCurrency(inferredUsedUsd),
      subscriptions,
    };
  }

  private async fetchSubscriptionSummary(baseUrl: string, accessToken: string): Promise<SubscriptionSummary | undefined> {
    const headers = this.buildAuthHeader(accessToken);
    const summaryEndpoint = '/api/v1/subscriptions/summary';

    try {
      const res = await this.fetchJson<any>(`${baseUrl}${summaryEndpoint}`, { headers });
      const data = this.parseSub2ApiEnvelope<any>(res, summaryEndpoint);
      return this.buildSubscriptionSummary(data);
    } catch {}

    const fallbackEndpoints = ['/api/v1/subscriptions/active'];
    for (const endpoint of fallbackEndpoints) {
      try {
        const res = await this.fetchJson<any>(`${baseUrl}${endpoint}`, { headers });
        const data = this.parseSub2ApiEnvelope<any>(res, endpoint);
        return this.buildSubscriptionSummary(data);
      } catch {}
    }

    return undefined;
  }

  private stripBearerPrefix(value?: string | null): string {
    const trimmed = (value || '').trim();
    if (!trimmed) return '';
    return trimmed.replace(/^bearer\s+/i, '').trim();
  }

  private normalizeTokenKeyForCompare(value?: string | null): string {
    return this.stripBearerPrefix(value);
  }

  private buildAuthHeader(accessToken: string): Record<string, string> {
    const normalized = this.stripBearerPrefix(accessToken);
    return { Authorization: `Bearer ${normalized}` };
  }

  private parseTokenEnabled(status: unknown): boolean {
    if (typeof status === 'boolean') return status;
    if (typeof status === 'number') return status === 1;
    if (typeof status !== 'string') return true;
    const normalized = status.trim().toLowerCase();
    if (!normalized) return true;
    if (['inactive', 'disabled', 'false', '0', 'off'].includes(normalized)) return false;
    if (['active', 'enabled', 'true', '1', 'on'].includes(normalized)) return true;
    return true;
  }

  private parseTokenItems(payload: any): Array<{ id: number; key: string; name: string; enabled: boolean; tokenGroup: string | null }> {
    const source = payload?.data ?? payload;
    const rawItems = (() => {
      if (Array.isArray(source)) return source;
      if (Array.isArray(source?.items)) return source.items;
      if (Array.isArray(source?.list)) return source.list;
      if (Array.isArray(source?.data)) return source.data;
      return [];
    })();

    const items: Array<{ id: number; key: string; name: string; enabled: boolean; tokenGroup: string | null }> = [];
    for (const item of rawItems) {
      const key = typeof item?.key === 'string' ? item.key.trim() : '';
      if (!key) continue;
      const id = Number.parseInt(String(item?.id), 10);
      if (!Number.isFinite(id) || id <= 0) continue;
      const name = typeof item?.name === 'string' && item.name.trim()
        ? item.name.trim()
        : `token-${id}`;
      const tokenGroup = (() => {
        const fromNumeric = Number.parseInt(String(item?.group_id ?? item?.groupId ?? ''), 10);
        if (Number.isFinite(fromNumeric) && fromNumeric > 0) return String(fromNumeric);
        const fromText = typeof item?.group_name === 'string'
          ? item.group_name.trim()
          : (typeof item?.group === 'string' ? item.group.trim() : '');
        return fromText || null;
      })();
      items.push({
        id,
        key,
        name,
        enabled: this.parseTokenEnabled(item?.status),
        tokenGroup,
      });
    }
    return items;
  }

  private parseGroupItems(payload: any): string[] {
    const source = payload?.data ?? payload;
    const rawItems = (() => {
      if (Array.isArray(source)) return source;
      if (Array.isArray(source?.items)) return source.items;
      if (Array.isArray(source?.list)) return source.list;
      if (Array.isArray(source?.groups)) return source.groups;
      if (Array.isArray(source?.data)) return source.data;
      return [];
    })();

    const groups: string[] = [];
    for (const item of rawItems) {
      if (item == null) continue;
      if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
        groups.push(String(Math.trunc(item)));
        continue;
      }
      if (typeof item === 'string') {
        const normalized = item.trim();
        if (normalized) groups.push(normalized);
        continue;
      }
      if (typeof item !== 'object') continue;

      const numericCandidates = [
        (item as any).group_id,
        (item as any).groupId,
        (item as any).id,
        (item as any).value,
      ];
      let picked = '';
      for (const candidate of numericCandidates) {
        const parsed = Number.parseInt(String(candidate), 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          picked = String(parsed);
          break;
        }
      }
      if (picked) {
        groups.push(picked);
        continue;
      }

      const textCandidates = [
        (item as any).name,
        (item as any).group_name,
        (item as any).groupName,
        (item as any).title,
        (item as any).label,
        (item as any).code,
      ];
      for (const candidate of textCandidates) {
        if (typeof candidate !== 'string') continue;
        const normalized = candidate.trim();
        if (!normalized) continue;
        groups.push(normalized);
        break;
      }
    }

    return Array.from(new Set(groups));
  }

  private async listGroups(baseUrl: string, accessToken: string): Promise<string[]> {
    const endpoints = [
      '/api/v1/groups/available',
      '/api/v1/groups?page=1&page_size=100',
      '/api/v1/groups',
      '/api/v1/group?page=1&page_size=100',
      '/api/v1/group',
    ];

    const headers = this.buildAuthHeader(accessToken);
    for (const endpoint of endpoints) {
      try {
        const res = await this.fetchJson<any>(`${baseUrl}${endpoint}`, {
          headers,
        });
        const parsed = (() => {
          try {
            return this.parseSub2ApiEnvelope<any>(res, endpoint);
          } catch {
            return res;
          }
        })();
        const groups = this.parseGroupItems(parsed);
        if (groups.length > 0) return groups;
      } catch {}
    }

    return [];
  }

  private parseGroupIdsFromTokenPayload(payload: any): string[] {
    const source = payload?.data ?? payload;
    const rawItems = (() => {
      if (Array.isArray(source)) return source;
      if (Array.isArray(source?.items)) return source.items;
      if (Array.isArray(source?.list)) return source.list;
      if (Array.isArray(source?.data)) return source.data;
      return [];
    })();

    const groups: string[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const groupId = Number.parseInt(String((item as any).group_id ?? (item as any).groupId ?? ''), 10);
      if (!Number.isFinite(groupId) || groupId <= 0) continue;
      groups.push(String(groupId));
    }
    return Array.from(new Set(groups));
  }

  private async inferGroupsFromKeys(baseUrl: string, accessToken: string): Promise<string[]> {
    const endpoints = [
      '/api/v1/keys?page=1&page_size=100',
      '/api/v1/api-keys?page=1&page_size=100',
    ];

    const headers = this.buildAuthHeader(accessToken);
    for (const endpoint of endpoints) {
      try {
        const res = await this.fetchJson<any>(`${baseUrl}${endpoint}`, {
          headers,
        });
        const parsed = (() => {
          try {
            return this.parseSub2ApiEnvelope<any>(res, endpoint);
          } catch {
            return res;
          }
        })();
        const groups = this.parseGroupIdsFromTokenPayload(parsed);
        if (groups.length > 0) return groups;
      } catch {}
    }

    return [];
  }

  private extractModelIds(payload: any): string[] {
    const source = payload?.data ?? payload;
    const rawModels = (() => {
      if (Array.isArray(source)) return source;
      if (Array.isArray(source?.items)) return source.items;
      if (Array.isArray(source?.models)) return source.models;
      return [];
    })();

    const models = rawModels
      .map((item: any) => (typeof item === 'string' ? item : item?.id ?? item?.name))
      .map((value: unknown) => String(value || '').trim())
      .map((value: string) => value.replace(/^models\//i, ''))
      .filter(Boolean);
    return Array.from(new Set(models));
  }

  private resolveModelEndpoints(baseUrl: string): string[] {
    const normalizedBase = normalizeBaseUrl(baseUrl);
    if (!normalizedBase) return [];
    if (/\/models$/i.test(normalizedBase)) return [normalizedBase];
    if (/\/(?:antigravity\/)?v\d+(?:\.\d+)?(?:beta)?$/i.test(normalizedBase)) {
      return [`${normalizedBase}/models`];
    }
    if (/\/antigravity$/i.test(normalizedBase)) {
      return [
        `${normalizedBase}/v1/models`,
        `${normalizedBase}/v1beta/models`,
      ];
    }
    return [
      `${normalizedBase}/v1/models`,
      `${normalizedBase}/api/v1/models`,
      `${normalizedBase}/v1beta/models`,
      `${normalizedBase}/antigravity/v1beta/models`,
    ];
  }

  private resolveManagementBaseUrl(baseUrl: string): string {
    let normalizedBase = normalizeBaseUrl(baseUrl);
    if (!normalizedBase) return normalizedBase;

    const suffixes = [
      '/models',
      '/antigravity',
      '/antigravity/v1beta',
      '/antigravity/v1',
      '/api/v1',
      '/v1beta',
      '/v1',
    ];

    let changed = true;
    while (changed) {
      changed = false;
      for (const suffix of suffixes) {
        if (!normalizedBase.toLowerCase().endsWith(suffix)) continue;
        const trimmed = normalizeBaseUrl(normalizedBase.slice(0, -suffix.length));
        if (!trimmed || trimmed === normalizedBase) continue;
        normalizedBase = trimmed;
        changed = true;
        break;
      }
    }

    return normalizedBase;
  }

  private async listApiKeys(baseUrl: string, accessToken: string): Promise<Array<{ id: number; key: string; name: string; enabled: boolean; tokenGroup: string | null }>> {
    const endpoints = [
      '/api/v1/keys?page=1&page_size=100',
      '/api/v1/api-keys?page=1&page_size=100',
    ];

    const headers = this.buildAuthHeader(accessToken);
    for (const endpoint of endpoints) {
      try {
        const res = await this.fetchJson<any>(`${baseUrl}${endpoint}`, {
          headers,
        });
        const data = this.parseSub2ApiEnvelope<any>(res, endpoint);
        const items = this.parseTokenItems(data);
        if (items.length > 0) return items;
      } catch {}
    }

    return [];
  }

  private async fetchModelsByToken(baseUrl: string, token: string): Promise<string[]> {
    const authToken = this.normalizeTokenKeyForCompare(token);
    if (!authToken) return [];

    for (const url of this.resolveModelEndpoints(baseUrl)) {
      try {
        const res = await this.fetchJson<any>(url, {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        const models = this.extractModelIds(res);
        if (models.length > 0) return models;
      } catch {}
    }

    return [];
  }

  private resolveExpiresInDays(expiredTime?: number): number | undefined {
    if (!Number.isFinite(expiredTime)) return undefined;
    const raw = Math.trunc(expiredTime as number);
    if (raw <= 0) return undefined;
    const expiresAtMs = raw > 10_000_000_000 ? raw : raw * 1000;
    const deltaMs = expiresAtMs - Date.now();
    const days = Math.max(1, Math.ceil(deltaMs / (24 * 60 * 60 * 1000)));
    return Number.isFinite(days) ? Math.min(days, 3650) : undefined;
  }

  async detect(url: string): Promise<boolean> {
    const parsed = parseHttpUrlCandidate(url);
    if (!parsed) return false;
    if (detectPlatformByUrlHint(url) === this.platformName) return true;

    const base = normalizeBaseUrl(parsed.toString());
    const { fetch } = await import('undici');
    const probeEndpoint = async (path: string) => {
      try {
        return await fetch(`${base}${path}`, {
          method: 'GET',
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        return null;
      }
    };

    const matchSub2ApiErrorEnvelope = async (res: {
      headers: { get(name: string): string | null };
      json: () => Promise<unknown>;
    } | null): Promise<boolean> => {
      if (!res) return false;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('application/json')) return false;
      const body = await res.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return false;
      const rawCode = body.code;
      const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
      const message = typeof body.message === 'string' ? body.message.trim().toLowerCase() : '';

      if (code === 'UNAUTHORIZED' || code === 'API_KEY_REQUIRED') return true;
      if (
        message.includes('authorization header is required')
        || message.includes('api key is required')
      ) {
        return true;
      }

      // Some Sub2API variants return numeric success envelope for authorized calls.
      if (typeof rawCode === 'number' && rawCode === 0) {
        return Object.prototype.hasOwnProperty.call(body, 'data');
      }

      return false;
    };

    const authProbe = await probeEndpoint('/api/v1/auth/me');
    if (await matchSub2ApiErrorEnvelope(authProbe)) return true;

    const modelsProbe = await probeEndpoint('/v1/models');
    if (await matchSub2ApiErrorEnvelope(modelsProbe)) return true;

    // Last fallback: many Sub2API UIs expose an identifying title on root.
    const rootProbe = await probeEndpoint('/');
    if (!rootProbe) return false;
    const rootType = rootProbe.headers.get('content-type') || '';
    if (!rootType.toLowerCase().includes('text/html')) return false;
    const rootText = await rootProbe.text().catch(() => '');
    return /<title>\s*sub2api\b/i.test(rootText);
  }

  /**
   * Parse the Sub2API { code, message, data } envelope.
   * code === 0 means success; anything else is an error.
   */
  private parseSub2ApiEnvelope<T>(body: any, endpoint: string): T {
    if (!body || typeof body !== 'object') {
      throw new Error(`Invalid response from ${endpoint}`);
    }
    if (typeof body.code !== 'number') {
      throw new Error(`Invalid response format from ${endpoint}`);
    }
    if (body.code !== 0) {
      const message = typeof body.message === 'string' && body.message.trim()
        ? body.message.trim()
        : `Error code ${body.code} from ${endpoint}`;
      throw new Error(message);
    }
    if (body.data === undefined) {
      throw new Error(`Missing data in response from ${endpoint}`);
    }
    return body.data as T;
  }

  /**
   * Extract display name: prefer username, fall back to email local part.
   */
  private getDisplayName(username?: string, email?: string): string {
    const name = (username || '').trim();
    if (name) return name;
    const mail = (email || '').trim();
    if (!mail) return '';
    const atIndex = mail.indexOf('@');
    return atIndex > 0 ? mail.slice(0, atIndex) : mail;
  }

  /**
   * Fetch user data from /api/v1/auth/me.
   */
  private async fetchAuthMe(baseUrl: string, accessToken: string): Promise<{
    id: number;
    username: string;
    email: string;
    balance: number;
  }> {
    const endpoint = '/api/v1/auth/me';
    const res = await this.fetchJson<any>(`${baseUrl}${endpoint}`, {
      headers: this.buildAuthHeader(accessToken),
    });
    const data = this.parseSub2ApiEnvelope<any>(res, endpoint);

    const id = typeof data.id === 'number' ? data.id
      : typeof data.id === 'string' ? Number.parseInt(data.id, 10)
      : NaN;
    if (!Number.isFinite(id) || id <= 0) {
      throw new Error(`Invalid user ID in response from ${endpoint}`);
    }

    const balance = typeof data.balance === 'number' ? data.balance
      : typeof data.balance === 'string' ? Number.parseFloat(data.balance)
      : 0;

    return {
      id,
      username: typeof data.username === 'string' ? data.username : '',
      email: typeof data.email === 'string' ? data.email : '',
      balance: Number.isFinite(balance) ? balance : 0,
    };
  }

  /**
   * Convert USD balance to internal quota unit.
   * Uses the same conversion factor as all-api-hub (500000 per USD).
   */
  private usdToQuota(balanceUsd: number): number {
    return Math.round(Math.max(0, balanceUsd) * 500000);
  }

  // --- Login: Not supported (JWT only) ---
  override async login(
    _baseUrl: string,
    _username: string,
    _password: string,
  ): Promise<{ success: false; message: string }> {
    return { success: false, message: 'Sub2API uses JWT authentication; login is not supported' };
  }

  // --- User Info ---
  override async getUserInfo(baseUrl: string, accessToken: string): Promise<UserInfo | null> {
    try {
      const user = await this.fetchAuthMe(baseUrl, accessToken);
      return {
        username: this.getDisplayName(user.username, user.email),
        email: user.email || undefined,
      };
    } catch {
      return null;
    }
  }

  private parseJsonObjectSafe(rawText: string): Record<string, unknown> | null {
    const trimmed = (rawText || '').trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private looksLikeHtmlResponse(contentType: string, rawText: string): boolean {
    if (contentType.toLowerCase().includes('text/html')) return true;
    const trimmed = rawText.trimStart().toLowerCase();
    return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
  }

  private formatHttpStatusError(status: number, rawText: string, fallback: string): string {
    const normalized = rawText.replace(/\s+/g, ' ').trim();
    const snippet = normalized
      ? (normalized.length > 200 ? `${normalized.slice(0, 197)}...` : normalized)
      : fallback;
    return `HTTP ${status}: ${snippet}`;
  }

  private extractCheckinMessageFromRecord(payload: Record<string, unknown>): string {
    const nestedError = isPlainRecord(payload.error) ? payload.error : null;
    const nestedData = isPlainRecord(payload.data) ? payload.data : null;
    const candidates = [
      payload.message,
      typeof payload.error === 'string' ? payload.error : undefined,
      nestedError?.message,
      payload.msg,
      payload.detail,
      nestedData?.message,
      payload.reason,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
    return '';
  }

  private parseCheckinRewardValue(raw: unknown): string | undefined {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return String(this.roundCurrency(raw));
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const cleaned = trimmed.replace(/^[$¥+\s]+/, '').replace(/,/g, '');
      const parsed = Number(cleaned);
      if (Number.isFinite(parsed) && parsed > 0) {
        return String(this.roundCurrency(parsed));
      }
    }
    return undefined;
  }

  private extractCheckinReward(
    data: Record<string, unknown>,
    payload: Record<string, unknown>,
  ): string | undefined {
    const nestedStatus = isPlainRecord(data.status) ? data.status : null;
    const sources = nestedStatus ? [data, payload, nestedStatus] : [data, payload];
    const keys = [
      'reward_amount',
      'rewardAmount',
      'reward_usd',
      'rewardUsd',
      'reward',
      'reward_today',
      'rewardToday',
      'today_reward',
      'todayReward',
      'amount_usd',
      'amountUsd',
      'amount',
      'bonus_amount',
      'bonusAmount',
      'bonus',
      'award',
    ];
    for (const source of sources) {
      for (const key of keys) {
        const parsed = this.parseCheckinRewardValue(source[key]);
        if (parsed) return parsed;
      }
    }
    return undefined;
  }

  private async requestCheckinEndpoint(
    url: string,
    accessToken: string,
    extraBody?: Record<string, unknown>,
  ): Promise<{
    status: number;
    contentType: string;
    rawText: string;
    payload: Record<string, unknown> | null;
  }> {
    const bodyPayload = extraBody && Object.keys(extraBody).length > 0 ? extraBody : {};
    const result = await fetchWithControlPlaneShieldRetry<unknown>(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...this.buildAuthHeader(accessToken),
      },
      body: JSON.stringify(bodyPayload),
    }, {
      maxAttempts: 3,
      perAttemptTimeoutMs: SUB2API_CHECKIN_TIMEOUT_MS,
      // Daily check-in is business-idempotent and edge challenges reject the
      // request before reaching the origin; replay only after challenge solving.
      allowChallengeReplay: true,
    });
    if (result.responseTruncated) throw new Error('Check-in response exceeded the size limit');
    return {
      status: result.status,
      contentType: result.contentType,
      rawText: result.rawText,
      payload: this.parseJsonObjectSafe(result.rawText),
    };
  }

  private evaluateCheckinResponse(
    endpoint: string,
    res: {
      status: number;
      contentType: string;
      rawText: string;
      payload: Record<string, unknown> | null;
    },
  ): { action: 'continue' } | { action: 'return'; result: CheckinResult } {
    const { status, contentType, rawText, payload } = res;

    if (status === 404 || status === 405) {
      return { action: 'continue' };
    }

    if (!payload) {
      if (status === 401) {
        return {
          action: 'return',
          result: { success: false, message: this.formatHttpStatusError(401, rawText, 'unauthorized') },
        };
      }
      if (status === 409) {
        return {
          action: 'return',
          result: { success: false, message: '本轮已签到' },
        };
      }
      if (status === 403) {
        return {
          action: 'return',
          result: { success: false, message: this.formatHttpStatusError(403, rawText, 'forbidden') },
        };
      }
      if (status >= 500) {
        return {
          action: 'return',
          result: { success: false, message: this.formatHttpStatusError(status, rawText, 'upstream error') },
        };
      }
      if (status >= 400 && !this.looksLikeHtmlResponse(contentType, rawText) && rawText.trim()) {
        return {
          action: 'return',
          result: { success: false, message: this.formatHttpStatusError(status, rawText, 'check-in failed') },
        };
      }
      return { action: 'continue' };
    }

    const numericCode = typeof payload.code === 'number' && Number.isFinite(payload.code)
      ? payload.code
      : null;
    const stringCode = typeof payload.code === 'string' ? payload.code.trim() : '';
    const reason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
    const reasonUpper = reason.toUpperCase();
    const codeUpper = stringCode.toUpperCase();

    const isUnauthorized = (
      status === 401 ||
      numericCode === 401 ||
      codeUpper === 'UNAUTHORIZED' ||
      codeUpper === 'UNAUTHENTICATED'
    );
    if (isUnauthorized) {
      const detail = this.extractCheckinMessageFromRecord(payload) || 'unauthorized';
      const message = /\b401\b/i.test(detail) ? detail : `HTTP 401: ${detail}`;
      return { action: 'return', result: { success: false, message } };
    }

    const isExplicitFailure = (
      status >= 400 ||
      (numericCode !== null && numericCode !== 0) ||
      (stringCode !== '' && !/^(0|ok|success)$/i.test(stringCode)) ||
      payload.success === false ||
      (typeof payload.error === 'string' && payload.error.trim().length > 0) ||
      isPlainRecord(payload.error)
    );

    if (isExplicitFailure) {
      let detail = this.extractCheckinMessageFromRecord(payload);

      if (reasonUpper.includes('TURNSTILE') || codeUpper.includes('TURNSTILE')) {
        if (!isManualVerificationRequiredMessage(detail)) {
          detail = detail
            ? `${detail} (Turnstile verification required)`
            : 'Turnstile verification required';
        }
        return { action: 'return', result: { success: false, message: detail } };
      }

      if (reasonUpper === 'CHECKIN_DISABLED' || codeUpper === 'CHECKIN_DISABLED') {
        if (!detail) {
          detail = 'Check-in is disabled';
        } else if (!isUnsupportedCheckinMessage(detail)) {
          detail = `${detail} (CHECKIN_DISABLED)`;
        }
        return { action: 'return', result: { success: false, message: detail } };
      }

      if (
        numericCode === 404 ||
        numericCode === 405 ||
        codeUpper === 'NOT_FOUND' ||
        codeUpper === 'METHOD_NOT_ALLOWED'
      ) {
        return { action: 'continue' };
      }

      if (
        reasonUpper === 'CHECKIN_ALREADY_CLAIMED' ||
        codeUpper === 'CHECKIN_ALREADY_CLAIMED' ||
        codeUpper === 'ALREADY_CHECKED_IN' ||
        codeUpper === 'ALREADY_CLAIMED'
      ) {
        if (!detail) {
          detail = '今日已签到';
        } else if (!isAlreadyCheckedInMessage(detail)) {
          detail = `${detail} (already claimed)`;
        }
        return { action: 'return', result: { success: false, message: detail } };
      }

      if (status === 409 || numericCode === 409) {
        if (!detail || /^conflict$/i.test(detail)) {
          detail = '本轮已签到';
        }
        return { action: 'return', result: { success: false, message: detail } };
      }

      if (!detail) {
        detail = status >= 400
          ? `HTTP ${status}: check-in failed`
          : (numericCode !== null ? `Error code ${numericCode} from ${endpoint}` : 'Check-in failed');
      } else if (status >= 500 && !/\b5\d\d\b/.test(detail)) {
        detail = `HTTP ${status}: ${detail}`;
      }

      return { action: 'return', result: { success: false, message: detail } };
    }

    const data = isPlainRecord(payload.data) ? payload.data : payload;
    const alreadyCheckedIn = (
      data.already_checked_in === true ||
      data.alreadyCheckedIn === true ||
      data.already_claimed === true ||
      data.alreadyClaimed === true ||
      data.claimed === false ||
      payload.already_checked_in === true ||
      payload.alreadyCheckedIn === true ||
      payload.already_claimed === true ||
      payload.alreadyClaimed === true ||
      payload.claimed === false
    );
    if (alreadyCheckedIn) {
      const upstreamMsg = this.extractCheckinMessageFromRecord(payload);
      const message = upstreamMsg && isAlreadyCheckedInMessage(upstreamMsg)
        ? upstreamMsg
        : '今日已签到';
      return { action: 'return', result: { success: true, message } };
    }

    const reward = this.extractCheckinReward(data, payload);
    const streak = this.parsePositiveInteger(data.streak ?? payload.streak);
    const capped = (
      data.capped === true ||
      payload.capped === true ||
      data.full === true ||
      payload.full === true
    );
    const rawUpstreamMessage = this.extractCheckinMessageFromRecord(payload);

    let message = '签到成功';
    if (rawUpstreamMessage && !/^(ok|success|succeeded)$/i.test(rawUpstreamMessage)) {
      message = rawUpstreamMessage;
    } else if (capped && !reward) {
      message = '签到成功（已达额度上限）';
    } else if (reward && streak) {
      message = `签到成功（连续 ${streak} 天）`;
    }

    return {
      action: 'return',
      result: {
        success: true,
        message,
        ...(reward ? { reward } : {}),
      },
    };
  }

  private async fetchSub2ApiPublicSettings(baseUrl: string): Promise<Record<string, unknown> | null> {
    try {
      const settingsUrl = `${baseUrl}/api/v1/settings/public`;
      const result = await fetchWithControlPlaneShieldRetry<unknown>(settingsUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      }, {
        maxAttempts: 3,
        perAttemptTimeoutMs: SUB2API_PUBLIC_SETTINGS_TIMEOUT_MS,
      });
      if (!result.ok || !isPlainRecord(result.parsed)) return null;
      return isPlainRecord(result.parsed.data) ? result.parsed.data : result.parsed;
    } catch {
      return null;
    }
  }

  private async discoverPluginCheckinEndpoints(baseUrl: string, baseOrigin: string): Promise<string[]> {
    const settingsData = await this.fetchSub2ApiPublicSettings(baseUrl);
    if (!settingsData) return [];
    const rawItems = Array.isArray(settingsData.custom_menu_items)
      ? settingsData.custom_menu_items
      : [];
    if (rawItems.length === 0) return [];

    const sortedItems = rawItems
      .filter((item): item is Record<string, unknown> => isPlainRecord(item))
      .slice()
      .sort((left, right) => {
        const leftOrder = typeof left.sort_order === 'number' && Number.isFinite(left.sort_order)
          ? left.sort_order
          : Number.MAX_SAFE_INTEGER;
        const rightOrder = typeof right.sort_order === 'number' && Number.isFinite(right.sort_order)
          ? right.sort_order
          : Number.MAX_SAFE_INTEGER;
        return leftOrder - rightOrder;
      });

    const endpoints: string[] = [];
    const seen = new Set<string>();
    for (const item of sortedItems) {
      if (typeof item.visibility === 'string' && item.visibility.trim().toLowerCase() === 'admin') {
        continue;
      }
      const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
      if (!rawUrl) continue;

      let parsedItemUrl: URL;
      try {
        parsedItemUrl = new URL(rawUrl, `${baseUrl}/`);
      } catch {
        continue;
      }

      if (
        (parsedItemUrl.protocol !== 'http:' && parsedItemUrl.protocol !== 'https:') ||
        parsedItemUrl.origin !== baseOrigin
      ) {
        continue;
      }

      const normalizedPath = parsedItemUrl.pathname
        .replace(/\/index\.html?$/i, '')
        .replace(/\/+$/, '')
        .toLowerCase() || '/';
      const pluginEndpoint = SUB2API_MENU_PLUGIN_CHECKIN_ENDPOINTS[normalizedPath];
      if (!pluginEndpoint || seen.has(pluginEndpoint)) continue;
      seen.add(pluginEndpoint);
      endpoints.push(pluginEndpoint);
    }

    return endpoints;
  }

  private normalizeTurnstileSiteKey(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length < 8 || trimmed.length > 128) return null;
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(trimmed)) return null;
    const lowered = trimmed.toLowerCase();
    if (lowered === 'undefined' || lowered === 'sitekey' || lowered === 'site_key') return null;
    return trimmed;
  }

  private extractTurnstileSiteKeyFromPublicSettings(settingsData: Record<string, unknown>): string | null {
    const nestedTurnstile = isPlainRecord(settingsData.turnstile) ? settingsData.turnstile : null;
    const nestedSecurity = isPlainRecord(settingsData.security) ? settingsData.security : null;
    const nestedSecurityTurnstile = nestedSecurity && isPlainRecord(nestedSecurity.turnstile)
      ? nestedSecurity.turnstile
      : null;
    const candidates: unknown[] = [
      settingsData.turnstile_site_key,
      settingsData.turnstileSiteKey,
      settingsData.cf_turnstile_site_key,
      settingsData.cfTurnstileSiteKey,
      settingsData.turnstile_sitekey,
      settingsData.turnstileSitekey,
      nestedTurnstile?.site_key,
      nestedTurnstile?.siteKey,
      nestedTurnstile?.sitekey,
      nestedSecurity?.turnstile_site_key,
      nestedSecurity?.turnstileSiteKey,
      nestedSecurityTurnstile?.site_key,
      nestedSecurityTurnstile?.siteKey,
      nestedSecurityTurnstile?.sitekey,
    ];
    for (const candidate of candidates) {
      const normalized = this.normalizeTurnstileSiteKey(candidate);
      if (normalized) return normalized;
    }
    return null;
  }

  private async fetchTurnstileSiteKeyFromHtmlPage(
    url: string,
  ): Promise<{ sitekey: string; pageUrl: string } | null> {
    try {
      const result = await fetchWithControlPlaneShieldRetry<unknown>(url, {
        method: 'GET',
        headers: { Accept: 'text/html,application/xhtml+xml' },
      }, {
        maxAttempts: 3,
        perAttemptTimeoutMs: SUB2API_PUBLIC_SETTINGS_TIMEOUT_MS,
        maxResponseBytes: SUB2API_TURNSTILE_PAGE_MAX_BYTES,
      });
      if (!result.ok) return null;
      const sitekey = extractTurnstileSiteKeyFromHtml(result.rawText);
      return sitekey ? { sitekey, pageUrl: url } : null;
    } catch {
      return null;
    }
  }

  private async resolveSub2ApiTurnstileSiteKey(
    baseUrl: string,
    pageUrl: string,
  ): Promise<{ sitekey: string; pageUrl: string } | null> {
    const settingsData = await this.fetchSub2ApiPublicSettings(baseUrl);
    if (settingsData) {
      const fromSettings = this.extractTurnstileSiteKeyFromPublicSettings(settingsData);
      if (fromSettings) {
        return { sitekey: fromSettings, pageUrl };
      }
    }
    const fromPage = await this.fetchTurnstileSiteKeyFromHtmlPage(pageUrl);
    if (fromPage) return fromPage;
    const rootUrl = `${baseUrl}/`;
    if (rootUrl !== pageUrl) {
      const fromRoot = await this.fetchTurnstileSiteKeyFromHtmlPage(rootUrl);
      if (fromRoot) return fromRoot;
    }
    return null;
  }

  private async trySolveTurnstileCheckin(input: {
    normalizedBase: string;
    endpoint: string;
    pagePath: string;
    accessToken: string;
  }): Promise<CheckinResult | null> {
    if (!isCaptchaSolverConfigured()) return null;
    const endpointUrl = `${input.normalizedBase}${input.endpoint}`;
    const baseWithSlash = input.normalizedBase.endsWith('/')
      ? input.normalizedBase
      : `${input.normalizedBase}/`;
    let pageUrl: string;
    try {
      pageUrl = new URL(input.pagePath.replace(/^\/+/, ''), baseWithSlash).toString();
    } catch {
      return null;
    }

    try {
      const sitekeyInfo = await this.resolveSub2ApiTurnstileSiteKey(input.normalizedBase, pageUrl);
      if (!sitekeyInfo) {
        console.warn(`[sub2api-checkin] turnstile sitekey not found for origin ${new URL(input.normalizedBase).origin}`);
        return null;
      }
      const proxyUrl = await resolveEffectiveSiteProxyUrl(endpointUrl);
      const solved = await solveTurnstile({
        url: sitekeyInfo.pageUrl,
        sitekey: sitekeyInfo.sitekey,
        proxyUrl,
      });
      if (!solved.ok) {
        return null;
      }
      const retryRes = await this.requestCheckinEndpoint(endpointUrl, input.accessToken, {
        turnstile_token: solved.solution.token,
      });
      const evaluatedRetry = this.evaluateCheckinResponse(input.endpoint, retryRes);
      if (evaluatedRetry.action === 'return') {
        return evaluatedRetry.result;
      }
      return null;
    } catch (err: any) {
      console.warn(`[sub2api-checkin] turnstile retry failed: ${err?.message || 'unknown error'}`);
      return null;
    }
  }

  // --- Check-in: Native Sub2API endpoints + menu-declared same-origin plugins ---
  async checkin(
    baseUrl: string,
    accessToken: string,
  ): Promise<CheckinResult> {
    try {
      return await runWithControlPlaneDeadline(
        {
          timeoutMs: DEFAULT_CHECKIN_TASK_TIMEOUT_MS,
          maxSolverSubmits: 1,
          timeoutMessage: 'Check-in task timed out',
        },
        () => this.runCheckinWithinDeadline(baseUrl, accessToken),
      );
    } catch (err: any) {
      return { success: false, message: err?.message || 'Check-in request failed' };
    }
  }

  private async runCheckinWithinDeadline(
    baseUrl: string,
    accessToken: string,
  ): Promise<CheckinResult> {
    const managementBase = this.resolveManagementBaseUrl(baseUrl);
    const parsedBase = parseHttpUrlCandidate(managementBase);
    if (!parsedBase) {
      return { success: false, message: SUB2API_CHECKIN_UNSUPPORTED_MESSAGE };
    }
    const normalizedBase = normalizeBaseUrl(parsedBase.toString());

    let turnstileAttempted = false;
    const probeEndpoint = async (
      endpoint: string,
    ): Promise<{ action: 'continue' } | { action: 'return'; result: CheckinResult }> => {
      try {
        const res = await this.requestCheckinEndpoint(`${normalizedBase}${endpoint}`, accessToken);
        const evaluated = this.evaluateCheckinResponse(endpoint, res);
        if (
          evaluated.action === 'return'
          && !evaluated.result.success
          && isManualVerificationRequiredMessage(evaluated.result.message)
          && !turnstileAttempted
          && isCaptchaSolverConfigured()
        ) {
          turnstileAttempted = true;
          const pagePath = SUB2API_PLUGIN_PAGE_PATHS[endpoint] || '/';
          const retryResult = await this.trySolveTurnstileCheckin({
            normalizedBase,
            endpoint,
            pagePath,
            accessToken,
          });
          if (retryResult) {
            return { action: 'return', result: retryResult };
          }
        }
        return evaluated;
      } catch (err: any) {
        return {
          action: 'return',
          result: {
            success: false,
            message: err?.message || 'Check-in request failed',
          },
        };
      }
    };

    for (const endpoint of SUB2API_NATIVE_CHECKIN_ENDPOINTS) {
      const evaluated = await probeEndpoint(endpoint);
      if (evaluated.action === 'return') {
        return evaluated.result;
      }
    }

    const pluginEndpoints = await this.discoverPluginCheckinEndpoints(normalizedBase, parsedBase.origin);
    for (const endpoint of pluginEndpoints) {
      const evaluated = await probeEndpoint(endpoint);
      if (evaluated.action === 'return') {
        return evaluated.result;
      }
    }

    return { success: false, message: SUB2API_CHECKIN_UNSUPPORTED_MESSAGE };
  }

  // --- Balance ---
  async getBalance(baseUrl: string, accessToken: string): Promise<BalanceInfo> {
    const normalizedBase = normalizeBaseUrl(baseUrl);
    const [user, subscriptionSummary] = await Promise.all([
      this.fetchAuthMe(normalizedBase, accessToken),
      this.fetchSubscriptionSummary(normalizedBase, accessToken),
    ]);
    const quotaValue = this.usdToQuota(user.balance);
    // Sub2API only provides current balance, no usage breakdown
    return {
      balance: quotaValue / 500000,
      used: 0,
      quota: quotaValue / 500000,
      subscriptionSummary,
    };
  }

  // --- Models: Standard OpenAI-compatible endpoint ---
  async getModels(baseUrl: string, apiToken: string): Promise<string[]> {
    const normalizedBase = normalizeBaseUrl(baseUrl);
    const managementBase = this.resolveManagementBaseUrl(normalizedBase);
    const directModels = await this.fetchModelsByToken(normalizedBase, apiToken);
    if (directModels.length > 0) return directModels;

    // Session JWT cannot access /v1/models directly; discover a user key first.
    const discoveredApiToken = await this.getApiToken(managementBase, apiToken);
    if (!discoveredApiToken) return [];
    if (this.normalizeTokenKeyForCompare(discoveredApiToken) === this.normalizeTokenKeyForCompare(apiToken)) {
      return [];
    }
    return this.fetchModelsByToken(normalizedBase, discoveredApiToken);
  }

  override async getSiteAnnouncements(baseUrl: string, accessToken: string): Promise<SiteAnnouncement[]> {
    try {
      const endpoint = '/api/v1/announcements?page=1&page_size=100';
      const res = await this.fetchJson<any>(`${normalizeBaseUrl(baseUrl)}${endpoint}`, {
        headers: this.buildAuthHeader(accessToken),
      });
      const data = this.parseSub2ApiEnvelope<any>(res, endpoint);
      const rawItems = Array.isArray(data)
        ? data
        : (Array.isArray(data?.items) ? data.items : []);
      const rows: SiteAnnouncement[] = [];
      for (const item of rawItems) {
        const id = Number.parseInt(String(item?.id), 10);
        if (!Number.isFinite(id) || id <= 0) continue;
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        const content = typeof item?.content === 'string' ? item.content.trim() : '';
        if (!title && !content) continue;
        rows.push({
          sourceKey: `announcement:${id}`,
          title: title || `Announcement ${id}`,
          content: content || title,
          level: 'info',
          startsAt: typeof item?.starts_at === 'string' ? item.starts_at : undefined,
          endsAt: typeof item?.ends_at === 'string' ? item.ends_at : undefined,
          upstreamCreatedAt: typeof item?.created_at === 'string' ? item.created_at : undefined,
          upstreamUpdatedAt: typeof item?.updated_at === 'string' ? item.updated_at : undefined,
          rawPayload: item,
        });
      }
      return rows;
    } catch {
      return [];
    }
  }

  override async getApiTokens(baseUrl: string, accessToken: string): Promise<ApiTokenInfo[]> {
    try {
      const keys = await this.listApiKeys(normalizeBaseUrl(baseUrl), accessToken);
      return keys.map((item) => {
        const tokenInfo: ApiTokenInfo = {
          name: item.name,
          key: item.key,
          enabled: item.enabled,
        };
        if (item.tokenGroup) tokenInfo.tokenGroup = item.tokenGroup;
        return tokenInfo;
      });
    } catch {
      return [];
    }
  }

  override async getApiToken(baseUrl: string, accessToken: string): Promise<string | null> {
    const tokens = await this.getApiTokens(baseUrl, accessToken);
    return tokens.find((token) => token.enabled !== false)?.key || tokens[0]?.key || null;
  }

  override async getUserGroups(baseUrl: string, accessToken: string): Promise<string[]> {
    const normalizedBase = normalizeBaseUrl(baseUrl);
    const directGroups = await this.listGroups(normalizedBase, accessToken);
    if (directGroups.length > 0) return directGroups;

    const inferredFromKeys = await this.inferGroupsFromKeys(normalizedBase, accessToken);
    if (inferredFromKeys.length > 0) return inferredFromKeys;

    return ['default'];
  }

  override async createApiToken(
    baseUrl: string,
    accessToken: string,
    _platformUserId?: number,
    options?: CreateApiTokenOptions,
  ): Promise<boolean> {
    const normalizedBase = normalizeBaseUrl(baseUrl);
    const payload: Record<string, unknown> = {
      name: (options?.name || '').trim() || 'metapi',
    };

    const groupId = Number.parseInt((options?.group || '').trim(), 10);
    if (Number.isFinite(groupId) && groupId > 0) {
      payload.group_id = groupId;
    }

    const expiresInDays = this.resolveExpiresInDays(options?.expiredTime);
    if (expiresInDays) {
      payload.expires_in_days = expiresInDays;
    }

    if (options?.unlimitedQuota === false && Number.isFinite(options.remainQuota)) {
      payload.quota = Math.max(0, Number(options.remainQuota));
    }

    const endpoints = ['/api/v1/keys', '/api/v1/api-keys'];
    const headers = this.buildAuthHeader(accessToken);
    for (const endpoint of endpoints) {
      try {
        const res = await this.fetchJson<any>(`${normalizedBase}${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        this.parseSub2ApiEnvelope<any>(res, endpoint);
        return true;
      } catch {}
    }

    return false;
  }

  override async deleteApiToken(
    baseUrl: string,
    accessToken: string,
    tokenKey: string,
  ): Promise<boolean> {
    const targetKey = this.normalizeTokenKeyForCompare(tokenKey);
    if (!targetKey) return false;

    const normalizedBase = normalizeBaseUrl(baseUrl);
    let tokenId: number | null = null;
    try {
      const items = await this.listApiKeys(normalizedBase, accessToken);
      tokenId = items.find((item) => this.normalizeTokenKeyForCompare(item.key) === targetKey)?.id || null;
    } catch {
      return false;
    }

    // Upstream key already absent means local deletion is safe.
    if (!tokenId) return true;

    const endpoints = [
      `/api/v1/keys/${tokenId}`,
      `/api/v1/api-keys/${tokenId}`,
    ];
    const headers = this.buildAuthHeader(accessToken);
    for (const endpoint of endpoints) {
      try {
        const res = await this.fetchJson<any>(`${normalizedBase}${endpoint}`, {
          method: 'DELETE',
          headers,
        });
        this.parseSub2ApiEnvelope<any>(res, endpoint);
        return true;
      } catch {}
    }

    return false;
  }
}
