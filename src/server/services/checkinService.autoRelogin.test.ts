import { beforeEach, describe, expect, it, vi } from 'vitest';

const adapterMock = {
  checkin: vi.fn(),
  login: vi.fn(),
};

const notifyMock = vi.fn();
const reportTokenExpiredMock = vi.fn();
const refreshBalanceMock = vi.fn();
const decryptPasswordMock = vi.fn();

const selectAllMock = vi.fn();
const selectGetMock = vi.fn();
const insertValuesMock = vi.fn();
const updateSetMock = vi.fn();
const undiciFetchMock = vi.fn();

type RewardBalanceFreshnessChecker = (
  balance: unknown,
  lastBalanceRefresh: unknown,
  checkinStartedAt: number,
) => boolean;

async function getRewardBalanceFreshnessChecker(): Promise<RewardBalanceFreshnessChecker | undefined> {
  const service = await import('./checkinService.js') as typeof import('./checkinService.js') & {
    isCheckinRewardBalanceFresh?: RewardBalanceFreshnessChecker;
  };
  return service.isCheckinRewardBalanceFresh;
}

async function getRewardBalanceFreshnessWindow(): Promise<number | undefined> {
  const service = await import('./checkinService.js') as typeof import('./checkinService.js') & {
    CHECKIN_REWARD_BALANCE_FRESHNESS_MS?: number;
  };
  return service.CHECKIN_REWARD_BALANCE_FRESHNESS_MS;
}

vi.mock('../db/index.js', () => {
  const selectChain = {
    all: () => selectAllMock(),
    get: () => selectGetMock(),
    where: () => selectChain,
    innerJoin: () => selectChain,
    from: () => selectChain,
  };

  const insertChain = {
    run: () => ({}),
    values: (...args: unknown[]) => {
      insertValuesMock(...args);
      return insertChain;
    },
  };

  const updateWhereChain = {
    run: () => ({ changes: 1 }),
  };

  const updateSetChain = {
    where: () => updateWhereChain,
  };

  return {
    db: {
      select: () => selectChain,
      insert: () => insertChain,
      update: () => ({
        set: (updates: Record<string, unknown>) => {
          updateSetMock(updates);
          return updateSetChain;
        },
      }),
    },
    schema: {
      accounts: { id: 'id', siteId: 'siteId', checkinEnabled: 'checkinEnabled', status: 'status' },
      sites: { id: 'id' },
      checkinLogs: {},
      events: {},
    },
  };
});

vi.mock('./platforms/index.js', () => ({
  getAdapter: () => adapterMock,
}));

vi.mock('./notifyService.js', () => ({
  sendNotification: (...args: unknown[]) => notifyMock(...args),
}));

vi.mock('./alertService.js', () => ({
  reportTokenExpired: (...args: unknown[]) => reportTokenExpiredMock(...args),
}));

vi.mock('./balanceService.js', () => ({
  refreshBalance: (...args: unknown[]) => refreshBalanceMock(...args),
}));

vi.mock('./accountCredentialService.js', () => ({
  decryptAccountPassword: (...args: unknown[]) => decryptPasswordMock(...args),
}));

vi.mock('undici', () => ({
  fetch: (...args: unknown[]) => undiciFetchMock(...args),
}));

describe('checkinService auto relogin', () => {
  it('allows balance-delta reward inference at exactly the 10-minute freshness boundary', async () => {
    const isFresh = await getRewardBalanceFreshnessChecker();
    const freshnessWindow = await getRewardBalanceFreshnessWindow();
    const checkinStartedAt = 1_000_000_000;

    expect(isFresh).toBeTypeOf('function');
    expect(freshnessWindow).toBe(10 * 60 * 1000);
    expect(isFresh?.(10, new Date(checkinStartedAt - freshnessWindow!).toISOString(), checkinStartedAt)).toBe(true);
    expect(isFresh?.(10, new Date(checkinStartedAt - freshnessWindow! - 1).toISOString(), checkinStartedAt)).toBe(false);
  });

  it('evaluates explicit-offset balance refresh timestamps as absolute time', async () => {
    const isFresh = await getRewardBalanceFreshnessChecker();
    const checkinStartedAt = Date.parse('2026-08-28T10:10:00.000Z');

    expect(isFresh?.(10, '2026-08-28T12:00:00.000+02:00', checkinStartedAt)).toBe(true);
  });

  it('rejects missing, invalid, and future balance refresh timestamps for reward inference', async () => {
    const isFresh = await getRewardBalanceFreshnessChecker();
    const checkinStartedAt = 1_000_000_000;

    expect(isFresh?.(10, undefined, checkinStartedAt)).toBe(false);
    expect(isFresh?.(10, 'not-a-date', checkinStartedAt)).toBe(false);
    expect(isFresh?.(10, new Date(checkinStartedAt + 1).toISOString(), checkinStartedAt)).toBe(false);
    expect(isFresh?.(Number.NaN, new Date(checkinStartedAt).toISOString(), checkinStartedAt)).toBe(false);
  });

  beforeEach(() => {
    adapterMock.checkin.mockReset();
    adapterMock.login.mockReset();
    notifyMock.mockReset();
    reportTokenExpiredMock.mockReset();
    refreshBalanceMock.mockReset();
    decryptPasswordMock.mockReset();
    selectAllMock.mockReset();
    selectGetMock.mockReset();
    insertValuesMock.mockReset();
    updateSetMock.mockReset();
    undiciFetchMock.mockReset();
  });

  it('retries checkin with the authoritative login ID and preserves merged auto-relogin config', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 1,
          username: 'linuxdo_7659',
          accessToken: 'expired-token',
          status: 'active',
          updatedAt: '2026-08-28T00:00:00.000Z',
          extraConfig: JSON.stringify({
            credentialMode: 'session',
            proxyUrl: 'http://proxy.example:8080',
            oauth: { provider: 'legacy-provider' },
            sub2apiAuth: { refreshToken: 'keep-me' },
            unrelated: 'preserve-me',
            autoRelogin: { username: 'linuxdo_7659', passwordCipher: 'cipher' },
          }),
        },
        sites: {
          id: 3,
          name: 'kfc',
          url: 'https://kfc-api.sxxe.net',
          platform: 'new-api',
        },
      },
    ]);
    selectGetMock.mockImplementation(() => selectAllMock()[0]?.accounts ?? null);

    adapterMock.checkin
      .mockResolvedValueOnce({ success: false, message: '无权进行此操作，未登录且未提供 access token' })
      .mockResolvedValueOnce({ success: true, message: 'checked in' });
    decryptPasswordMock.mockReturnValue('plain-password');
    adapterMock.login.mockResolvedValue({ success: true, accessToken: 'fresh-token', platformUserId: 80310 });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(1);

    expect(result.success).toBe(true);
    expect(adapterMock.login).toHaveBeenCalledTimes(1);
    expect(adapterMock.checkin).toHaveBeenCalledTimes(2);
    expect(adapterMock.checkin.mock.calls[0][1]).toBe('expired-token');
    expect(adapterMock.checkin.mock.calls[1][1]).toBe('fresh-token');
    expect(adapterMock.checkin.mock.calls[0][2]).toBe(7659);
    expect(adapterMock.checkin.mock.calls[1][2]).toBe(80310);
    const reloginUpdate = updateSetMock.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((updates) => updates.accessToken === 'fresh-token');
    expect(reloginUpdate).toEqual(expect.objectContaining({ accessToken: 'fresh-token' }));
    const mergedConfig = JSON.parse(String(reloginUpdate?.extraConfig));
    expect(mergedConfig).toEqual(expect.objectContaining({
      platformUserId: 80310,
      credentialMode: 'session',
      proxyUrl: 'http://proxy.example:8080',
      oauth: { provider: 'legacy-provider' },
      sub2apiAuth: { refreshToken: 'keep-me' },
      unrelated: 'preserve-me',
      autoRelogin: { username: 'linuxdo_7659', passwordCipher: 'cipher' },
    }));
  });

  it('passes guessed platform user id when config does not include it', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 2,
          username: 'linuxdo_11494',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 4,
          name: 'wong',
          url: 'https://wzw.pp.ua',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: true, message: 'checked in' });

    const { checkinAccount } = await import('./checkinService.js');
    await checkinAccount(2);

    expect(adapterMock.checkin).toHaveBeenCalledTimes(1);
    expect(adapterMock.checkin.mock.calls[0][2]).toBe(11494);
  });

  it('keeps the prior safe fallback ID when login returns no authoritative ID', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 3,
          username: 'linuxdo_7659',
          accessToken: 'expired-token',
          status: 'active',
          updatedAt: '2026-08-28T00:00:00.000Z',
          extraConfig: JSON.stringify({
            autoRelogin: { username: 'linuxdo_7659', passwordCipher: 'cipher' },
          }),
        },
        sites: {
          id: 5,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);
    selectGetMock.mockImplementation(() => selectAllMock()[0]?.accounts ?? null);

    adapterMock.checkin
      .mockResolvedValueOnce({ success: false, message: 'access token expired' })
      .mockResolvedValueOnce({ success: true, message: 'checked in' });
    decryptPasswordMock.mockReturnValue('plain-password');
    adapterMock.login.mockResolvedValue({ success: true, accessToken: 'fresh-token' });

    const { checkinAccount } = await import('./checkinService.js');
    await checkinAccount(3);

    expect(adapterMock.checkin.mock.calls[1][2]).toBe(7659);
  });

  it('keeps successful checkin as success when message is 签到成功', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 12,
          username: 'linuxdo_5566',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 12,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: true, message: '签到成功' });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(12);

    expect(result.success).toBe(true);
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.status).toBe('success');
  });

  it('infers reward from balance delta when checkin reward text is empty', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 13,
          username: 'linuxdo_7788',
          accessToken: 'token',
          status: 'active',
          balance: 10,
          lastBalanceRefresh: new Date().toISOString(),
          extraConfig: null,
        },
        sites: {
          id: 13,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: true, message: 'checkin success' });
    refreshBalanceMock.mockResolvedValue({ balance: 12.5, used: 0, quota: 12.5 });

    const { checkinAccount } = await import('./checkinService.js');
    await checkinAccount(13);

    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Number(firstInsertPayload?.reward)).toBeCloseTo(2.5, 6);
    expect(refreshBalanceMock).toHaveBeenCalledTimes(1);
  });

  it('does not infer a reward from a stale balance after a successful checkin', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 19,
          username: 'stale-user',
          accessToken: 'token',
          status: 'active',
          balance: 10,
          lastBalanceRefresh: new Date(Date.now() - 10 * 60 * 1000 - 1).toISOString(),
          extraConfig: null,
        },
        sites: {
          id: 19,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: true, message: 'checkin success' });
    refreshBalanceMock.mockResolvedValue({ balance: 12.5, used: 0, quota: 12.5 });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(19);

    expect(result.success).toBe(true);
    expect(refreshBalanceMock).toHaveBeenCalledTimes(1);
    expect(refreshBalanceMock).toHaveBeenCalledWith(19);
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.reward).toBeUndefined();
  });

  it('preserves a direct provider reward even when the cached balance is stale', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 20,
          username: 'direct-reward-user',
          accessToken: 'token',
          status: 'active',
          balance: 10,
          lastBalanceRefresh: new Date(Date.now() - 10 * 60 * 1000 - 1).toISOString(),
          extraConfig: null,
        },
        sites: {
          id: 20,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: true, message: 'checkin success', reward: '3.25' });
    refreshBalanceMock.mockResolvedValue({ balance: 12.5, used: 0, quota: 12.5 });

    const { checkinAccount } = await import('./checkinService.js');
    await checkinAccount(20);

    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.reward).toBe('3.25');
  });

  it('treats already checked in responses as successful checkins', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 9,
          username: 'linuxdo_9999',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 9,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: false, message: '今天已经签到过啦' });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(9);

    expect(result.success).toBe(true);
    expect(result.status).toBe('success');
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.status).toBe('success');
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('does not advance lastCheckinAt for already checked in responses in interval mode', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 16,
          username: 'interval-user',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 16,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: false, message: '今天已经签到过啦' });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(16, { scheduleMode: 'interval' });

    expect(result.success).toBe(true);
    expect(result.status).toBe('success');
    expect(updateSetMock).not.toHaveBeenCalledWith(expect.objectContaining({ lastCheckinAt: expect.any(String) }));
  });

  it('advances lastCheckinAt when interval mode gets a direct success', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 17,
          username: 'interval-success',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 17,
          name: 'demo',
          url: 'https://example.com',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({ success: true, message: '签到成功' });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(17, { scheduleMode: 'interval' });

    expect(result.success).toBe(true);
    expect(updateSetMock).toHaveBeenCalledWith(expect.objectContaining({ lastCheckinAt: expect.any(String) }));
  });

  it('treats unsupported checkin endpoint responses as skipped', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 10,
          username: 'linuxdo_131936',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 10,
          name: 'anyrouter',
          url: 'https://anyrouter.top',
          platform: 'anyrouter',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({
      success: false,
      message: 'HTTP 404: {"error":{"message":"Invalid URL (POST /api/user/checkin)"}}',
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(10);

    expect(result.success).toBe(true);
    expect(result.status).toBe('skipped');
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.status).toBe('skipped');
    expect(refreshBalanceMock).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('skips account updates when unsupported checkin responses do not change account state', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 18,
          username: 'plain-user',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 18,
          name: 'done-hub',
          url: 'https://done.example.com',
          platform: 'donehub',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({
      success: false,
      message: 'checkin endpoint not found',
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(18);

    expect(result.success).toBe(true);
    expect(result.status).toBe('skipped');
    expect(updateSetMock).not.toHaveBeenCalled();
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.status).toBe('skipped');
  });

  it('treats sub2api checkin unsupported message as skipped', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 15,
          username: 'sub2_user',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 15,
          name: 'sub2',
          url: 'https://sub2.example.com',
          platform: 'sub2api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({
      success: false,
      message: 'Check-in is not supported by Sub2API',
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(15);

    expect(result.success).toBe(true);
    expect(result.status).toBe('skipped');
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.status).toBe('skipped');
    expect(refreshBalanceMock).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('treats turnstile-required responses as skipped', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 14,
          username: 'linuxdo_10277',
          accessToken: 'token',
          status: 'active',
          extraConfig: null,
        },
        sites: {
          id: 14,
          name: 'run-anytime',
          url: 'https://runanytime.hxi.me',
          platform: 'new-api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValue({
      success: false,
      message: 'Turnstile token 为空',
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(14);

    expect(result.success).toBe(true);
    expect(result.status).toBe('skipped');
    const firstInsertPayload = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstInsertPayload?.status).toBe('skipped');
    expect(firstInsertPayload?.message).toBe('站点开启了 Turnstile 校验，需要人工签到');
    expect(refreshBalanceMock).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('proactively refreshes sub2api managed token before checkin when near expiry', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 21,
          username: 'sub2-proactive',
          accessToken: 'expiring-jwt',
          status: 'active',
          extraConfig: JSON.stringify({
            sub2apiAuth: {
              refreshToken: 'refresh-token-1',
              tokenExpiresAt: Date.now() + 30_000,
            },
          }),
        },
        sites: {
          id: 21,
          name: 'sub2-site',
          url: 'https://sub2.example.com',
          platform: 'sub2api',
        },
      },
    ]);

    undiciFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        code: 0,
        message: 'success',
        data: {
          access_token: 'fresh-jwt',
          refresh_token: 'refresh-token-2',
          expires_in: 3600,
        },
      }),
    });
    adapterMock.checkin.mockResolvedValueOnce({ success: true, message: '签到成功', reward: '2.5' });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(21);

    expect(result.success).toBe(true);
    expect(result.status).toBe('success');
    expect(adapterMock.checkin).toHaveBeenCalledTimes(1);
    expect(adapterMock.checkin.mock.calls[0]?.[1]).toBe('fresh-jwt');
    expect(adapterMock.login).not.toHaveBeenCalled();
    expect(reportTokenExpiredMock).not.toHaveBeenCalled();
    expect(updateSetMock.mock.calls.some((call) => call[0]?.accessToken === 'fresh-jwt')).toBe(true);
  });

  it('retries sub2api checkin once via managed refresh token on 401 unauthorized', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 22,
          username: 'sub2-retry',
          accessToken: 'expired-jwt',
          status: 'active',
          extraConfig: JSON.stringify({
            sub2apiAuth: {
              refreshToken: 'refresh-token-a',
            },
          }),
        },
        sites: {
          id: 22,
          name: 'sub2-site',
          url: 'https://sub2.example.com',
          platform: 'sub2api',
        },
      },
    ]);

    adapterMock.checkin
      .mockResolvedValueOnce({ success: false, message: 'HTTP 401: token expired' })
      .mockResolvedValueOnce({ success: true, message: '签到成功', reward: '1.5' });
    undiciFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        code: 0,
        message: 'success',
        data: {
          access_token: 'refreshed-jwt',
          refresh_token: 'refresh-token-b',
          expires_in: 3600,
        },
      }),
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(22);

    expect(result.success).toBe(true);
    expect(result.status).toBe('success');
    expect(adapterMock.checkin).toHaveBeenCalledTimes(2);
    expect(adapterMock.checkin.mock.calls[0]?.[1]).toBe('expired-jwt');
    expect(adapterMock.checkin.mock.calls[1]?.[1]).toBe('refreshed-jwt');
    expect(adapterMock.login).not.toHaveBeenCalled();
    expect(reportTokenExpiredMock).not.toHaveBeenCalled();
  });

  it('surfaces refresh failure and reports token expired when sub2api managed refresh fails', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 23,
          username: 'sub2-refresh-fail',
          accessToken: 'expired-jwt',
          status: 'active',
          extraConfig: JSON.stringify({
            sub2apiAuth: {
              refreshToken: 'bad-refresh-token',
            },
          }),
        },
        sites: {
          id: 23,
          name: 'sub2-site',
          url: 'https://sub2.example.com',
          platform: 'sub2api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValueOnce({ success: false, message: 'HTTP 401: unauthorized' });
    undiciFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({
        code: 401,
        message: 'invalid refresh token',
        reason: 'REFRESH_TOKEN_INVALID',
      }),
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(23);

    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.message).toContain('sub2api token refresh failed: HTTP 401: invalid refresh token (REFRESH_TOKEN_INVALID)');
    expect(adapterMock.login).not.toHaveBeenCalled();
    expect(reportTokenExpiredMock).toHaveBeenCalledTimes(1);
  });

  it('treats sub2api already-claimed, disabled, and english turnstile messages accurately', async () => {
    const cases = [
      { id: 24, message: '今日已领取', expectedStatus: 'success', scheduleMode: 'interval' as const },
      { id: 25, message: 'already claimed today', expectedStatus: 'success', scheduleMode: 'interval' as const },
      { id: 26, message: 'Check-in is disabled', expectedStatus: 'skipped', scheduleMode: 'cron' as const },
      { id: 27, message: 'Turnstile verification required', expectedStatus: 'skipped', scheduleMode: 'cron' as const },
    ];

    const { checkinAccount } = await import('./checkinService.js');
    for (const item of cases) {
      selectAllMock.mockReturnValue([
        {
          accounts: {
            id: item.id,
            username: `sub2-${item.id}`,
            accessToken: 'jwt',
            status: 'active',
            extraConfig: null,
          },
          sites: {
            id: item.id,
            name: 'sub2-site',
            url: 'https://sub2.example.com',
            platform: 'sub2api',
          },
        },
      ]);
      updateSetMock.mockClear();
      notifyMock.mockClear();
      adapterMock.checkin.mockResolvedValueOnce({ success: false, message: item.message });

      const result = await checkinAccount(item.id, { scheduleMode: item.scheduleMode });
      expect(result.success).toBe(true);
      expect(result.status).toBe(item.expectedStatus);
      expect(notifyMock).not.toHaveBeenCalled();
      if (item.scheduleMode === 'interval') {
        expect(updateSetMock).not.toHaveBeenCalledWith(expect.objectContaining({ lastCheckinAt: expect.any(String) }));
      }
    }
  });

  it('does not trigger managed token refresh on invalid turnstile token errors', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 28,
          username: 'sub2-turnstile',
          accessToken: 'jwt-valid',
          status: 'active',
          extraConfig: JSON.stringify({
            sub2apiAuth: {
              refreshToken: 'refresh-unused',
              tokenExpiresAt: Date.now() + 2 * 60 * 60 * 1000,
            },
          }),
        },
        sites: {
          id: 28,
          name: 'sub2-turnstile-site',
          url: 'https://sub2.example.com',
          platform: 'sub2api',
        },
      },
    ]);

    adapterMock.checkin.mockResolvedValueOnce({
      success: false,
      message: 'Invalid turnstile token',
    });

    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(28);

    expect(result.success).toBe(true);
    expect(result.status).toBe('skipped');
    expect(undiciFetchMock).not.toHaveBeenCalled();
    expect(adapterMock.checkin).toHaveBeenCalledTimes(1);
    expect(reportTokenExpiredMock).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('runs checkin and auto-relogin retry inside one deadline scope with a shared single solver submit budget', async () => {
    selectAllMock.mockReturnValue([
      {
        accounts: {
          id: 29,
          username: 'linuxdo_7659',
          accessToken: 'expired-token',
          status: 'active',
          updatedAt: '2026-08-28T00:00:00.000Z',
          extraConfig: JSON.stringify({
            autoRelogin: { username: 'linuxdo_7659', passwordCipher: 'cipher' },
          }),
        },
        sites: {
          id: 29,
          name: 'deadline-site',
          url: 'https://deadline.example.com',
          platform: 'new-api',
        },
      },
    ]);
    selectGetMock.mockImplementation(() => selectAllMock()[0]?.accounts ?? null);

    const { getControlPlaneDeadlineScope, consumeSolverSubmissionBudget } = await import('./controlPlaneDeadline.js');
    const observedScopes: Array<ReturnType<typeof getControlPlaneDeadlineScope>> = [];
    adapterMock.checkin
      .mockImplementationOnce(async () => {
        observedScopes.push(getControlPlaneDeadlineScope());
        return { success: false, message: 'access token expired' };
      })
      .mockImplementationOnce(async () => {
        observedScopes.push(getControlPlaneDeadlineScope());
        return { success: true, message: 'checked in' };
      });
    decryptPasswordMock.mockReturnValue('plain-password');
    adapterMock.login.mockResolvedValue({ success: true, accessToken: 'fresh-token' });

    const before = Date.now();
    const { checkinAccount } = await import('./checkinService.js');
    const result = await checkinAccount(29);

    expect(result.success).toBe(true);
    expect(observedScopes).toHaveLength(2);
    const firstScope = observedScopes[0];
    const secondScope = observedScopes[1];
    expect(firstScope).toBeDefined();
    expect(secondScope).toBeDefined();
    expect(firstScope!.solverBudget).toBe(secondScope!.solverBudget);
    expect(firstScope!.solverBudget.maxSubmits).toBe(1);
    expect(firstScope!.solverBudget.used).toBe(0);
    expect(consumeSolverSubmissionBudget(firstScope)).toBe(true);
    expect(consumeSolverSubmissionBudget(secondScope)).toBe(false);
    expect(firstScope!.deadlineMs).toBeGreaterThanOrEqual(before + 239_000);
    expect(firstScope!.deadlineMs).toBeLessThanOrEqual(Date.now() + 240_000);
  });
});
