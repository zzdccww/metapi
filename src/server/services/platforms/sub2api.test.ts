import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { config } from '../../config.js';
import { clearCaptchaSolverRuntimeState } from '../captchaSolverService.js';
import { isManualVerificationRequiredMessage } from '../checkinMessageClassification.js';
import { Sub2ApiAdapter } from './sub2api.js';

describe('Sub2ApiAdapter', () => {
  let server: ReturnType<typeof createServer> | undefined;
  let solverServer: ReturnType<typeof createServer> | undefined;
  let solverBaseUrl = '';
  let baseUrl: string;
  let adapter: Sub2ApiAdapter;
  const originalSolverConfig = {
    enabled: config.captchaSolverEnabled,
    baseUrl: config.captchaSolverBaseUrl,
    apiToken: config.captchaSolverApiToken,
    timeoutSec: config.captchaSolverTimeoutSec,
    useSystemProxy: config.captchaSolverUseSystemProxy,
    allowAuthenticatedProxy: config.captchaSolverAllowAuthenticatedProxy,
    tokenBoundBaseUrl: config.captchaSolverTokenBoundBaseUrl,
  };

  beforeEach(() => {
    clearCaptchaSolverRuntimeState();
    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://cloudflare.pigeonw.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTimeoutSec = 60;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;
    config.captchaSolverTokenBoundBaseUrl = '';
    adapter = new Sub2ApiAdapter();
  });

  afterEach(async () => {
    clearCaptchaSolverRuntimeState();
    config.captchaSolverEnabled = originalSolverConfig.enabled;
    config.captchaSolverBaseUrl = originalSolverConfig.baseUrl;
    config.captchaSolverApiToken = originalSolverConfig.apiToken;
    config.captchaSolverTimeoutSec = originalSolverConfig.timeoutSec;
    config.captchaSolverUseSystemProxy = originalSolverConfig.useSystemProxy;
    config.captchaSolverAllowAuthenticatedProxy = originalSolverConfig.allowAuthenticatedProxy;
    config.captchaSolverTokenBoundBaseUrl = originalSolverConfig.tokenBoundBaseUrl;
    for (const current of [server, solverServer]) {
      if (!current) continue;
      await new Promise<void>((resolve, reject) => {
        current.close((err?: Error) => (err ? reject(err) : resolve()));
      });
    }
    server = undefined;
    solverServer = undefined;
  });

  function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
    return new Promise<void>((resolve) => {
      server = createServer(handler);
      server.listen(0, '127.0.0.1', () => {
        const addr = server!.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }

  function startSolverServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
    return new Promise<void>((resolve) => {
      solverServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          handler(req, res, Buffer.concat(chunks).toString('utf8'));
        });
      });
      solverServer.listen(0, '127.0.0.1', () => {
        const addr = solverServer!.address() as AddressInfo;
        solverBaseUrl = `http://127.0.0.1:${addr.port}`;
        config.captchaSolverEnabled = true;
        config.captchaSolverBaseUrl = solverBaseUrl;
        config.captchaSolverTokenBoundBaseUrl = solverBaseUrl;
        config.captchaSolverApiToken = 'test-yunyan-token';
        resolve();
      });
    });
  }

  it('detects sub2api from URL', async () => {
    await startServer((_req, res) => { res.writeHead(404).end(); });
    expect(await adapter.detect('https://sub2api.example.com')).toBe(true);
    expect(await adapter.detect(baseUrl)).toBe(false);
  });

  it('detects sub2api by auth/me unauthorized envelope even without sub2api domain', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'UNAUTHORIZED',
          message: 'Authorization header is required',
        }));
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'API_KEY_REQUIRED',
          message: 'API key is required',
        }));
        return;
      }
      res.writeHead(404).end();
    });

    expect(await adapter.detect(baseUrl)).toBe(true);
  });

  it('does not mis-detect generic json 401 responses', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me' || req.url === '/v1/models') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Not Sub2</title></head><body></body></html>');
    });

    expect(await adapter.detect(baseUrl)).toBe(false);
  });

  it('returns unsupported for checkin when no native or plugin endpoints exist', async () => {
    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/settings/public') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { custom_menu_items: [] },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, message: 'not found' }));
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result.success).toBe(false);
    expect(result.message).toContain('not supported');
    expect(requestedUrls).toEqual([
      'POST /api/v1/user/checkin',
      'POST /api/v1/check-in',
      'POST /api/v1/user/daily-checkin/claim',
      'POST /api/v1/checkin',
      'GET /api/v1/settings/public',
    ]);
  });

  it('checks in via native /api/v1/user/checkin and short-circuits remaining probes', async () => {
    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/user/checkin' && req.method === 'POST') {
        expect(req.headers.authorization).toBe('Bearer jwt-token');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            amount: 2.5,
            status: { claimed_today: true, amount: 2.5, total_count: 3, total_amount: 7.5 },
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(`${baseUrl}/v1`, 'Bearer jwt-token');
    expect(result).toEqual({
      success: true,
      message: '签到成功',
      reward: '2.5',
    });
    expect(requestedUrls).toEqual(['POST /api/v1/user/checkin']);
  });

  it('short-circuits CHECKIN_ALREADY_CLAIMED on /api/v1/user/checkin', async () => {
    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/user/checkin' && req.method === 'POST') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 400,
          reason: 'CHECKIN_ALREADY_CLAIMED',
          message: 'already claimed today',
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result).toEqual({
      success: false,
      message: 'already claimed today',
    });
    expect(requestedUrls).toEqual(['POST /api/v1/user/checkin']);
  });

  it('checks in via /api/v1/check-in and handles already_checked_in flag', async () => {
    let attempt = 0;
    await startServer((req, res) => {
      if (req.url === '/api/v1/check-in' && req.method === 'POST') {
        attempt += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (attempt === 1) {
          res.end(JSON.stringify({
            code: 0,
            message: 'ok',
            data: { already_checked_in: false, reward_amount: 1.75 },
          }));
        } else {
          res.end(JSON.stringify({
            code: 0,
            message: 'ok',
            data: { already_checked_in: true, reward_amount: 0 },
          }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '签到成功',
      reward: '1.75',
    });
    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '今日已签到',
    });
  });

  it('checks in via /api/v1/user/daily-checkin/claim even when earlier routes return SPA HTML', async () => {
    let attempt = 0;
    await startServer((req, res) => {
      if (req.url === '/api/v1/user/daily-checkin/claim' && req.method === 'POST') {
        attempt += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: attempt === 1
            ? { claimed: true, reward: 3 }
            : { claimed: false, reward: 3 },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>SPA</body></html>');
    });

    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '签到成功',
      reward: '3',
    });
    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '今日已签到',
    });
  });

  it('short-circuits Turnstile requirement on /api/v1/checkin with clear Turnstile hint', async () => {
    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/checkin' && req.method === 'POST') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 400,
          reason: 'TURNSTILE_REQUIRED',
          message: '请完成人机验证',
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result).toEqual({
      success: false,
      message: '请完成人机验证 (Turnstile verification required)',
    });
    expect(requestedUrls).toEqual([
      'POST /api/v1/user/checkin',
      'POST /api/v1/check-in',
      'POST /api/v1/user/daily-checkin/claim',
      'POST /api/v1/checkin',
    ]);
  });

  it('short-circuits 401 unauthorized without probing remaining endpoints', async () => {
    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/user/checkin' && req.method === 'POST') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'UNAUTHORIZED',
          message: 'token expired',
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'expired-jwt');
    expect(result).toEqual({
      success: false,
      message: 'HTTP 401: token expired',
    });
    expect(requestedUrls).toEqual(['POST /api/v1/user/checkin']);
  });

  it('discovers and executes same-origin /checkin/ menu plugin (envelope + 409 conflict)', async () => {
    let attempt = 0;
    await startServer((req, res) => {
      if (req.url === '/api/v1/settings/public') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: {
            custom_menu_items: [
              { id: 'daily-checkin', url: `${baseUrl}/checkin/`, visibility: 'user', sort_order: 10 },
            ],
          },
        }));
        return;
      }
      if (req.url === '/api/checkin' && req.method === 'POST') {
        attempt += 1;
        if (attempt === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, data: { amount: 20 } }));
        } else {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 409, message: '本轮已签到' }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '签到成功',
      reward: '20',
    });
    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: false,
      message: '本轮已签到',
    });
  });

  it('discovers and executes same-origin /perks/ plugin (direct JSON + capped zero amount)', async () => {
    let attempt = 0;
    await startServer((req, res) => {
      if (req.url === '/api/v1/settings/public') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: {
            custom_menu_items: [
              { id: 'perks', url: '/perks/', visibility: 'user', sort_order: 0 },
            ],
          },
        }));
        return;
      }
      if (req.url === '/perks/api/checkin' && req.method === 'POST') {
        attempt += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (attempt === 1) {
          res.end(JSON.stringify({ amount: 3.5, streak: 4 }));
        } else {
          res.end(JSON.stringify({ amount: 0, capped: true, cap: 50, streak: 5 }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '签到成功（连续 4 天）',
      reward: '3.5',
    });
    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '签到成功（已达额度上限）',
    });
  });

  it('discovers and executes same-origin /claim/ plugin and ignores cross-origin or admin menu items', async () => {
    let attempt = 0;
    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/settings/public') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: {
            custom_menu_items: [
              { id: 'external', url: 'https://evil.example/checkin/', visibility: 'user', sort_order: 0 },
              { id: 'admin-only', url: `${baseUrl}/perks/`, visibility: 'admin', sort_order: 1 },
              { id: 'claim', url: `${baseUrl}/claim/`, visibility: 'user', sort_order: 2 },
            ],
          },
        }));
        return;
      }
      if (req.url === '/claim/api/daily' && req.method === 'POST') {
        attempt += 1;
        if (attempt === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ amount: 1.25 }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '今日已领取' }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: true,
      message: '签到成功',
      reward: '1.25',
    });
    expect(requestedUrls).not.toContain('POST /api/checkin');
    expect(requestedUrls).not.toContain('POST /perks/api/checkin');

    expect(await adapter.checkin(baseUrl, 'jwt-token')).toEqual({
      success: false,
      message: '今日已领取',
    });
  });

  it('fetches balance from /api/v1/auth/me', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 1, username: 'testuser', email: 'test@example.com', balance: 12.5 },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const balance = await adapter.getBalance(baseUrl, 'jwt-token');
    expect(balance.balance).toBeGreaterThan(0);
    expect(balance.used).toBe(0);
  });

  it('includes subscription summary from /api/v1/subscriptions/summary when available', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 1, username: 'testuser', email: 'test@example.com', balance: 12.5 },
        }));
        return;
      }
      if (req.url === '/api/v1/subscriptions/summary') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            active_count: 1,
            total_used_usd: 3.75,
            subscriptions: [
              {
                id: 3,
                group_name: 'Pro',
                status: 'active',
                expires_at: '2026-04-01T00:00:00Z',
                monthly_used_usd: 3.75,
                monthly_limit_usd: 20,
              },
            ],
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const balance = await adapter.getBalance(baseUrl, 'jwt-token');
    expect(balance.subscriptionSummary).toEqual({
      activeCount: 1,
      totalUsedUsd: 3.75,
      subscriptions: [
        {
          id: 3,
          groupName: 'Pro',
          status: 'active',
          expiresAt: '2026-04-01T00:00:00.000Z',
          monthlyUsedUsd: 3.75,
          monthlyLimitUsd: 20,
        },
      ],
    });
  });

  it('falls back to active subscriptions when summary endpoint is unavailable', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 1, username: 'testuser', email: 'test@example.com', balance: 12.5 },
        }));
        return;
      }
      if (req.url === '/api/v1/subscriptions/summary') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 404, message: 'not found' }));
        return;
      }
      if (req.url === '/api/v1/subscriptions/active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: [
            {
              id: 9,
              group_name: 'Fallback',
              expires_at: '2026-05-01T00:00:00Z',
              monthly_used_usd: 2.5,
              monthly_limit_usd: 15,
            },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const balance = await adapter.getBalance(baseUrl, 'jwt-token');
    expect(balance.subscriptionSummary).toEqual({
      activeCount: 1,
      totalUsedUsd: 2.5,
      subscriptions: [
        {
          id: 9,
          groupName: 'Fallback',
          expiresAt: '2026-05-01T00:00:00.000Z',
          monthlyUsedUsd: 2.5,
          monthlyLimitUsd: 15,
        },
      ],
    });
  });

  it('fetches user info from /api/v1/auth/me', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 1, username: 'testuser', email: 'test@example.com', balance: 5.0 },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const userInfo = await adapter.getUserInfo(baseUrl, 'jwt-token');
    expect(userInfo).not.toBeNull();
    expect(userInfo!.username).toBe('testuser');
  });

  it('falls back to email local part when username is empty', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 1, username: '', email: 'alice@example.com', balance: 0 },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const userInfo = await adapter.getUserInfo(baseUrl, 'jwt-token');
    expect(userInfo!.username).toBe('alice');
  });

  it('fetches models via /v1/models', async () => {
    await startServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [{ id: 'gpt-4o' }, { id: 'claude-3-opus' }],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(baseUrl, 'jwt-token');
    expect(models).toEqual(['gpt-4o', 'claude-3-opus']);
  });

  it('fetches gemini models via /v1beta/models when ai base url already targets gemini endpoint', async () => {
    await startServer((req, res) => {
      if (req.url === '/v1beta/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash' },
            { name: 'models/gemini-2.5-pro' },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(`${baseUrl}/v1beta`, 'gemini-key');
    expect(models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
  });

  it('falls back to /v1beta/models when openai-compatible model endpoints are unavailable', async () => {
    await startServer((req, res) => {
      if (req.url === '/v1/models' || req.url === '/api/v1/models') {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/v1beta/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash-lite' },
            { name: 'models/gemini-3-pro-preview' },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(baseUrl, 'gemini-key');
    expect(models).toEqual(['gemini-2.5-flash-lite', 'gemini-3-pro-preview']);
  });

  it('uses the api/v1 model endpoint directly when the ai base already includes /api/v1', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [{ id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(`${baseUrl}/api/v1`, 'jwt-token');
    expect(models).toEqual(['gpt-4o-mini', 'claude-3-5-sonnet']);
  });

  it('fetches models via api key discovered from /api/v1/keys when JWT cannot call /v1/models directly', async () => {
    await startServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (req.url === '/v1/models' && auth === 'Bearer jwt-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 'API_KEY_REQUIRED',
          message: 'API key is required',
        }));
        return;
      }
      if (req.url === '/api/v1/keys?page=1&page_size=100' && auth === 'Bearer jwt-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 1, key: 'sk-sub2-active', name: 'default', status: 'active' },
              { id: 2, key: 'sk-sub2-disabled', name: 'old', status: 'inactive' },
            ],
          },
        }));
        return;
      }
      if (req.url === '/v1/models' && auth === 'Bearer sk-sub2-active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(baseUrl, 'jwt-token');
    expect(models).toEqual(['gpt-4o-mini', 'claude-3-5-sonnet']);
  });

  it('discovers an api key for gemini /v1beta/models when session JWT cannot call the endpoint directly', async () => {
    await startServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (req.url === '/v1beta/models' && auth === 'Bearer jwt-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            code: 401,
            message: 'API key is required',
            status: 'UNAUTHENTICATED',
          },
        }));
        return;
      }
      if (req.url === '/api/v1/keys?page=1&page_size=100' && auth === 'Bearer jwt-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 1, key: 'sk-sub2-gemini', name: 'gemini', status: 'active' },
            ],
          },
        }));
        return;
      }
      if (req.url === '/v1beta/models' && auth === 'Bearer sk-sub2-gemini') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash' },
            { name: 'models/gemini-3.1-pro-preview' },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(`${baseUrl}/v1beta`, 'jwt-token');
    expect(models).toEqual(['gemini-2.5-flash', 'gemini-3.1-pro-preview']);
  });

  it('strips a bare antigravity suffix before listing api keys for jwt fallback', async () => {
    await startServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (req.url === '/antigravity/v1beta/models' && auth === 'Bearer jwt-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            code: 401,
            message: 'API key is required',
            status: 'UNAUTHENTICATED',
          },
        }));
        return;
      }
      if (req.url === '/api/v1/keys?page=1&page_size=100' && auth === 'Bearer jwt-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 1, key: 'sk-sub2-antigravity', name: 'gemini', status: 'active' },
            ],
          },
        }));
        return;
      }
      if (req.url === '/antigravity/v1beta/models' && auth === 'Bearer sk-sub2-antigravity') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash' },
            { name: 'models/gemini-2.5-pro' },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const models = await adapter.getModels(`${baseUrl}/antigravity`, 'jwt-token');
    expect(models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
  });

  it('handles non-zero code as error in /api/v1/auth/me', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 401,
          message: 'token expired',
          data: null,
        }));
        return;
      }
      res.writeHead(404).end();
    });

    await expect(adapter.getBalance(baseUrl, 'expired-token')).rejects.toThrow();
  });

  it('login returns unsupported', async () => {
    const result = await adapter.login('http://localhost', 'user', 'pass');
    expect(result.success).toBe(false);
  });

  it('accepts bearer-prefixed access tokens when verifying session tokens', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/auth/me') {
        const auth = req.headers.authorization || '';
        if (auth !== 'Bearer jwt-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 401, message: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 1, username: 'testuser', email: 'test@example.com', balance: 5.0 },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.verifyToken(baseUrl, 'Bearer jwt-token');
    expect(result.tokenType).toBe('session');
    expect(result.userInfo?.username).toBe('testuser');
  });

  it('lists api keys when access token includes Bearer prefix', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/keys?page=1&page_size=100') {
        const auth = req.headers.authorization || '';
        if (auth !== 'Bearer jwt-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 401, message: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 11, key: 'sk-active', name: 'default', status: 'active' },
            ],
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const tokens = await adapter.getApiTokens(baseUrl, 'Bearer jwt-token');
    expect(tokens).toEqual([{ key: 'sk-active', name: 'default', enabled: true }]);
  });

  it('lists api keys from /api/v1/keys and picks active key as default api token', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/keys?page=1&page_size=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 10, key: 'sk-disabled', name: 'old', status: 'inactive' },
              { id: 11, key: 'sk-active', name: 'default', status: 'active' },
            ],
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const tokens = await adapter.getApiTokens(baseUrl, 'jwt-token');
    expect(tokens).toEqual([
      { key: 'sk-disabled', name: 'old', enabled: false },
      { key: 'sk-active', name: 'default', enabled: true },
    ]);
    expect(await adapter.getApiToken(baseUrl, 'jwt-token')).toBe('sk-active');
  });

  it('fetches user groups from /api/v1/groups', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/groups?page=1&page_size=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 1, name: 'default' },
              { id: 2, name: 'vip' },
            ],
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const groups = await adapter.getUserGroups(baseUrl, 'jwt-token');
    expect(groups).toEqual(['1', '2']);
  });

  it('fetches user groups from /api/v1/groups/available', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/groups/available') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: [
            { id: 5, name: 'basic' },
            { id: 6, name: 'pro' },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const groups = await adapter.getUserGroups(baseUrl, 'jwt-token');
    expect(groups).toEqual(['5', '6']);
  });

  it('falls back to infer groups from /api/v1/keys when group endpoint is unavailable', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/groups?page=1&page_size=100') {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/api/v1/groups') {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/api/v1/group?page=1&page_size=100') {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/api/v1/group') {
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/api/v1/keys?page=1&page_size=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 11, key: 'sk-1', group_id: 7, status: 'active' },
              { id: 12, key: 'sk-2', group_id: 7, status: 'inactive' },
              { id: 13, key: 'sk-3', group_id: 9, status: 'active' },
            ],
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const groups = await adapter.getUserGroups(baseUrl, 'jwt-token');
    expect(groups).toEqual(['7', '9']);
  });

  it('creates api key via /api/v1/keys', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/keys' && req.method === 'POST') {
        let rawBody = '';
        req.on('data', (chunk) => { rawBody += chunk; });
        req.on('end', () => {
          const body = JSON.parse(rawBody || '{}');
          expect(body.name).toBe('metapi-e2e');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            code: 0,
            message: 'success',
            data: {
              id: 1,
              key: 'sk-created',
              name: body.name,
            },
          }));
        });
        return;
      }
      res.writeHead(404).end();
    });

    const created = await adapter.createApiToken(baseUrl, 'jwt-token', undefined, { name: 'metapi-e2e' });
    expect(created).toBe(true);
  });

  it('deletes api key by key value via /api/v1/keys/:id', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/keys?page=1&page_size=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              { id: 31, key: 'sk-delete-me', name: 'to-delete', status: 'active' },
            ],
          },
        }));
        return;
      }
      if (req.url === '/api/v1/keys/31' && req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: { id: 31 },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const deleted = await adapter.deleteApiToken(baseUrl, 'jwt-token', 'sk-delete-me');
    expect(deleted).toBe(true);
  });

  it('normalizes announcements from /api/v1/announcements', async () => {
    await startServer((req, res) => {
      if (req.url === '/api/v1/announcements?page=1&page_size=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            items: [
              {
                id: 11,
                title: 'Maintenance',
                content: 'Window starts at 10:00',
                starts_at: '2026-03-20T10:00:00Z',
                ends_at: '2026-03-20T12:00:00Z',
                created_at: '2026-03-20T09:00:00Z',
                updated_at: '2026-03-20T09:30:00Z',
              },
              {
                id: 12,
                title: 'New model online',
                content: 'gpt-4.1 is available',
                read_at: '2026-03-20T12:05:00Z',
                created_at: '2026-03-20T12:00:00Z',
                updated_at: '2026-03-20T12:01:00Z',
              },
            ],
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const rows = await adapter.getSiteAnnouncements(baseUrl, 'jwt-token');

    expect(rows).toEqual([
      {
        sourceKey: 'announcement:11',
        title: 'Maintenance',
        content: 'Window starts at 10:00',
        level: 'info',
        startsAt: '2026-03-20T10:00:00Z',
        endsAt: '2026-03-20T12:00:00Z',
        upstreamCreatedAt: '2026-03-20T09:00:00Z',
        upstreamUpdatedAt: '2026-03-20T09:30:00Z',
        rawPayload: {
          id: 11,
          title: 'Maintenance',
          content: 'Window starts at 10:00',
          starts_at: '2026-03-20T10:00:00Z',
          ends_at: '2026-03-20T12:00:00Z',
          created_at: '2026-03-20T09:00:00Z',
          updated_at: '2026-03-20T09:30:00Z',
        },
      },
      {
        sourceKey: 'announcement:12',
        title: 'New model online',
        content: 'gpt-4.1 is available',
        level: 'info',
        upstreamCreatedAt: '2026-03-20T12:00:00Z',
        upstreamUpdatedAt: '2026-03-20T12:01:00Z',
        rawPayload: {
          id: 12,
          title: 'New model online',
          content: 'gpt-4.1 is available',
          read_at: '2026-03-20T12:05:00Z',
          created_at: '2026-03-20T12:00:00Z',
          updated_at: '2026-03-20T12:01:00Z',
        },
      },
    ]);
  });
  it('solves Turnstile via settings/public sitekey and retries same endpoint once with turnstile_token', async () => {
    const checkinBodies: Array<Record<string, unknown>> = [];
    const solverSubmits: Array<Record<string, unknown>> = [];
    await startSolverServer((req, res, body) => {
      const parsed = body ? JSON.parse(body) : {};
      if (req.url === '/turnstile') {
        solverSubmits.push(parsed);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-turnstile-1' }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: { token: 'solved-turnstile-token' },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const requestedUrls: string[] = [];
    await startServer((req, res) => {
      requestedUrls.push(`${req.method} ${req.url}`);
      if (req.url === '/api/v1/settings/public' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: { turnstile_site_key: '0x4AAAAAAASiteKey1', custom_menu_items: [] },
        }));
        return;
      }
      if (req.url === '/api/v1/checkin' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          checkinBodies.push(body);
          if (body.turnstile_token === 'solved-turnstile-token') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 0, data: { amount: 2.5 } }));
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            code: 400,
            reason: 'TURNSTILE_REQUIRED',
            message: '请完成人机验证',
          }));
        });
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result).toEqual({
      success: true,
      message: '签到成功',
      reward: '2.5',
    });
    expect(checkinBodies).toEqual([
      {},
      { turnstile_token: 'solved-turnstile-token' },
    ]);
    expect(solverSubmits).toHaveLength(1);
    expect(solverSubmits[0]).toMatchObject({
      url: `${baseUrl}/`,
      sitekey: '0x4AAAAAAASiteKey1',
      timeout: 60,
    });
    expect(requestedUrls).toEqual([
      'POST /api/v1/user/checkin',
      'POST /api/v1/check-in',
      'POST /api/v1/user/daily-checkin/claim',
      'POST /api/v1/checkin',
      'GET /api/v1/settings/public',
      'POST /api/v1/checkin',
    ]);
  });

  it('extracts Turnstile sitekey from bounded static HTML when settings/public omits it', async () => {
    const solverSubmits: Array<Record<string, unknown>> = [];
    await startSolverServer((req, res, body) => {
      const parsed = body ? JSON.parse(body) : {};
      if (req.url === '/turnstile') {
        solverSubmits.push(parsed);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-html-key' }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: { token: 'html-sitekey-token' },
        }));
        return;
      }
      res.writeHead(404).end();
    });

    await startServer((req, res) => {
      if (req.url === '/api/v1/settings/public' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { custom_menu_items: [] } }));
        return;
      }
      if (req.url === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><div class="cf-turnstile" data-sitekey="0x4AAAAAAAHtmlKey123"></div></body></html>');
        return;
      }
      if (req.url === '/api/v1/checkin' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (body.turnstile_token === 'html-sitekey-token') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 0, data: { amount: 1 } }));
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 400, reason: 'TURNSTILE_REQUIRED', message: '请完成人机验证' }));
        });
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result).toEqual({ success: true, message: '签到成功', reward: '1' });
    expect(solverSubmits).toHaveLength(1);
    expect(solverSubmits[0]).toMatchObject({
      sitekey: '0x4AAAAAAAHtmlKey123',
      url: `${baseUrl}/`,
    });
  });

  it('degrades without calling solver when Turnstile sitekey cannot be found', async () => {
    let solverSubmitCount = 0;
    await startSolverServer((req, res) => {
      if (req.url === '/turnstile') solverSubmitCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorId: 0, taskId: 'should-not-happen' }));
    });

    await startServer((req, res) => {
      if (req.url === '/api/v1/settings/public' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { custom_menu_items: [] } }));
        return;
      }
      if (req.url === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><p>no turnstile widget here</p></body></html>');
        return;
      }
      if (req.url === '/api/v1/checkin' && req.method === 'POST') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 400, reason: 'TURNSTILE_REQUIRED', message: '请完成人机验证' }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result.success).toBe(false);
    expect(isManualVerificationRequiredMessage(result.message)).toBe(true);
    expect(solverSubmitCount).toBe(0);
  });

  it('solves Turnstile at most once when retry still requires Turnstile', async () => {
    let solverSubmitCount = 0;
    let checkinCalls = 0;
    await startSolverServer((req, res) => {
      if (req.url === '/turnstile') {
        solverSubmitCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-still-required' }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, status: 'ready', solution: { token: 'token-once' } }));
        return;
      }
      res.writeHead(404).end();
    });

    await startServer((req, res) => {
      if (req.url === '/api/v1/settings/public' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { turnstile_site_key: '0x4AAAAAAASiteKey2' } }));
        return;
      }
      if (req.url === '/api/v1/checkin' && req.method === 'POST') {
        checkinCalls += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 400, reason: 'TURNSTILE_REQUIRED', message: '请完成人机验证' }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result.success).toBe(false);
    expect(isManualVerificationRequiredMessage(result.message)).toBe(true);
    expect(solverSubmitCount).toBe(1);
    expect(checkinCalls).toBe(2);
  });

  it('degrades cleanly when Turnstile solver returns an error', async () => {
    let checkinCalls = 0;
    await startSolverServer((req, res) => {
      if (req.url === '/turnstile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 1,
          errorCode: 'ERROR_CAPTCHA_UNSOLVABLE',
          errorDescription: 'captcha failed',
        }));
        return;
      }
      res.writeHead(404).end();
    });

    await startServer((req, res) => {
      if (req.url === '/api/v1/settings/public' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { turnstile_site_key: '0x4AAAAAAASiteKey3' } }));
        return;
      }
      if (req.url === '/api/v1/checkin' && req.method === 'POST') {
        checkinCalls += 1;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 400, reason: 'TURNSTILE_REQUIRED', message: '请完成人机验证' }));
        return;
      }
      res.writeHead(404).end();
    });

    const result = await adapter.checkin(baseUrl, 'jwt-token');
    expect(result.success).toBe(false);
    expect(isManualVerificationRequiredMessage(result.message)).toBe(true);
    expect(checkinCalls).toBe(1);
  });
});
