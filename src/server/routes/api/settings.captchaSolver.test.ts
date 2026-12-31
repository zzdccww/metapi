import Fastify, { type FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resetRequestRateLimitStore } from '../../middleware/requestRateLimit.js';

type DbModule = typeof import('../../db/index.js');
type ConfigModule = typeof import('../../config.js');
type BackupModule = typeof import('../../services/backupService.js');
type SolverModule = typeof import('../../services/captchaSolverService.js');

function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done, reject) => {
          server.close((err?: Error) => (err ? reject(err) : done()));
        }),
      });
    });
  });
}

describe('captcha solver runtime settings and test route', () => {
  let app: FastifyInstance;
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let config: ConfigModule['config'];
  let backupService: BackupModule;
  let solverService: SolverModule;
  let dataDir = '';
  let mockServer: { baseUrl: string; close: () => Promise<void> } | null = null;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-settings-captcha-'));
    process.env.DATA_DIR = dataDir;

    await import('../../db/migrate.js');
    const dbModule = await import('../../db/index.js');
    const configModule = await import('../../config.js');
    const settingsRoutesModule = await import('./settings.js');
    backupService = await import('../../services/backupService.js');
    solverService = await import('../../services/captchaSolverService.js');

    db = dbModule.db;
    schema = dbModule.schema;
    config = configModule.config;

    app = Fastify();
    await app.register(settingsRoutesModule.settingsRoutes);
  });

  beforeEach(async () => {
    resetRequestRateLimitStore();
    solverService.clearCaptchaSolverRuntimeState();
    await db.delete(schema.events).run();
    await db.delete(schema.settings).run();

    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://cloudflare.pigeonw.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTimeoutSec = 60;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;
    config.captchaSolverAllowInsecureHttp = false;
    config.captchaSolverTokenBoundBaseUrl = '';
    config.nodeEnv = 'test';
    config.systemProxyUrl = '';
  });

  afterEach(async () => {
    solverService.clearCaptchaSolverRuntimeState();
    if (mockServer) {
      const s = mockServer;
      mockServer = null;
      await s.close();
    }
  });

  afterAll(async () => {
    await app.close();
    delete process.env.DATA_DIR;
  });

  it('returns default solver config in GET /api/settings/runtime', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/settings/runtime' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.captchaSolverEnabled).toBe(false);
    expect(body.captchaSolverBaseUrl).toBe('https://cloudflare.pigeonw.com');
    expect(body.captchaSolverApiTokenMasked).toBe('');
    expect(body.captchaSolverTokenBoundBaseUrl).toBe('');
    expect(body.captchaSolverTimeoutSec).toBe(60);
    expect(body.captchaSolverUseSystemProxy).toBe(false);
    expect(body.captchaSolverAllowAuthenticatedProxy).toBe(false);
  });

  it('saves, masks, preserves, and explicitly clears captcha solver settings', async () => {
    const rawToken = 'yn_secret_token_1234567890';
    const saveResponse = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverBaseUrl: 'http://127.0.0.1:9999/',
        captchaSolverApiToken: rawToken,
        captchaSolverTimeoutSec: 90,
        captchaSolverUseSystemProxy: true,
      },
    });
    expect(saveResponse.statusCode).toBe(200);
    const saveBody = saveResponse.json();
    expect(saveBody.captchaSolverEnabled).toBe(true);
    expect(saveBody.captchaSolverBaseUrl).toBe('http://127.0.0.1:9999');
    expect(saveBody.captchaSolverApiTokenMasked).toBe('yn_s****7890');
    expect(saveBody.captchaSolverApiToken).toBeUndefined();
    expect(JSON.stringify(saveBody)).not.toContain(rawToken);
    expect(saveBody.captchaSolverTimeoutSec).toBe(90);
    expect(saveBody.captchaSolverUseSystemProxy).toBe(true);

    // Omitting token keeps the saved token.
    const updateResponse = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverTimeoutSec: 120 },
    });
    expect(updateResponse.statusCode).toBe(200);
    expect(config.captchaSolverApiToken).toBe(rawToken);
    expect(updateResponse.json().captchaSolverTimeoutSec).toBe(120);

    // Explicit empty string clears the token when disabling solver.
    const clearResponse = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: false,
        captchaSolverApiToken: '',
      },
    });
    expect(clearResponse.statusCode).toBe(200);
    expect(clearResponse.json().captchaSolverEnabled).toBe(false);
    expect(clearResponse.json().captchaSolverApiTokenMasked).toBe('');
    expect(config.captchaSolverApiToken).toBe('');
  });

  it('rejects enabling without token and invalid timeout or base URL', async () => {
    const noToken = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverEnabled: true },
    });
    expect(noToken.statusCode).toBe(400);
    expect(noToken.json().message).toContain('API Token');

    const badTimeout = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverTimeoutSec: 5 },
    });
    expect(badTimeout.statusCode).toBe(400);

    const tooLargeTimeout = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverTimeoutSec: 181 },
    });
    expect(tooLargeTimeout.statusCode).toBe(400);

    const badBaseUrl = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverBaseUrl: 'ftp://cloudflare.pigeonw.com' },
    });
    expect(badBaseUrl.statusCode).toBe(400);
  });

  it('tests solver connection against /balance and maps 402 errors without exposing token', async () => {
    let mode: 'ok' | 'zero' = 'ok';
    mockServer = await startMockServer((req, res) => {
      expect(req.url).toBe('/balance');
      expect(req.headers.authorization).toBe('Bearer test-token-1234');
      if (mode === 'zero') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 402,
          errorCode: 'ERROR_ZERO_BALANCE',
          errorDescription: 'token test-token-1234 insufficient',
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        errorId: 0,
        balance: 950,
        quota_total: 1000,
        quota_used: 50,
        daily_limit: 100,
        daily_used: 12,
        rpm_limit: 30,
        concurrency_limit: 5,
        in_flight: 1,
        expires_at: null,
      }));
    });

    const okResponse = await app.inject({
      method: 'POST',
      url: '/api/settings/captcha-solver/test',
      payload: {
        baseUrl: mockServer.baseUrl,
        apiToken: 'test-token-1234',
      },
    });
    expect(okResponse.statusCode).toBe(200);
    const okBody = okResponse.json();
    expect(okBody).toMatchObject({
      success: true,
      balance: 950,
      quotaTotal: 1000,
      dailyUsed: 12,
    });

    mode = 'zero';
    const zeroResponse = await app.inject({
      method: 'POST',
      url: '/api/settings/captcha-solver/test',
      payload: {
        baseUrl: mockServer.baseUrl,
        apiToken: 'test-token-1234',
      },
    });
    expect(zeroResponse.statusCode).toBe(400);
    const zeroBody = zeroResponse.json();
    expect(zeroBody.success).toBe(false);
    expect(zeroBody.code).toBe('ERROR_ZERO_BALANCE');
    expect(JSON.stringify(zeroBody)).not.toContain('test-token-1234');
  });

  it('rejects redirects and missing balances while accepting a real zero balance', async () => {
    let redirected = false;
    let mode = 'redirect';
    mockServer = await startMockServer((req, res) => {
      if (req.url !== '/balance') redirected = true;
      if (req.url === '/balance' && mode === 'redirect') {
        res.writeHead(307, { Location: '/elsewhere' }).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mode === 'missing' ? {} : { balance: 0 }));
    });
    const testBalance = () => app.inject({
      method: 'POST', url: '/api/settings/captcha-solver/test',
      payload: { baseUrl: mockServer!.baseUrl, apiToken: 'temporary' },
    });
    expect((await testBalance()).statusCode).toBe(400);
    expect(redirected).toBe(false);
    mode = 'missing';
    expect((await testBalance()).json().code).toBe('INVALID_RESPONSE');
    mode = 'zero';
    expect((await testBalance()).json()).toMatchObject({ success: true, balance: 0 });
  });

  it('excludes captcha_solver_api_token from preference backups', async () => {
    const saveResponse = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverApiToken: 'secret-backup-token',
      },
    });
    expect(saveResponse.statusCode).toBe(200);

    const backup = await backupService.exportBackup('preferences');
    const settings = backup.preferences?.settings || [];
    const keys = settings.map((item) => item.key);
    expect(keys).toContain('captcha_solver_enabled');
    expect(keys).not.toContain('captcha_solver_api_token');
    expect(keys).not.toContain('captcha_solver_token_bound_base_url');
    expect(keys).not.toContain('captcha_solver_allow_authenticated_proxy');
  });

  it('binds saved tokens to the authorized base URL and refuses silent reuse after base URL changes', async () => {
    const baseA = 'https://solver-a.example.com';
    const rawTokenA = 'yn_token_a_1234567890';
    const rawTokenB = 'yn_token_b_0987654321';

    const saveA = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverBaseUrl: baseA,
        captchaSolverApiToken: rawTokenA,
        captchaSolverAllowAuthenticatedProxy: true,
      },
    });
    expect(saveA.statusCode).toBe(200);
    expect(saveA.json().captchaSolverTokenBoundBaseUrl).toBe(baseA);
    expect(config.captchaSolverTokenBoundBaseUrl).toBe(baseA);

    let mockRequests = 0;
    mockServer = await startMockServer((req, res) => {
      mockRequests += 1;
      expect(req.headers.authorization).toBe(`Bearer ${rawTokenB}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorId: 0, balance: 88 }));
    });

    // Changing base URL without supplying a token must be rejected.
    const silentChange = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverBaseUrl: mockServer.baseUrl },
    });
    expect(silentChange.statusCode).toBe(400);
    expect(silentChange.json().code).toBe('TOKEN_BASE_URL_MISMATCH');
    expect(config.captchaSolverBaseUrl).toBe(baseA);
    expect(config.captchaSolverApiToken).toBe(rawTokenA);
    expect(config.captchaSolverEnabled).toBe(true);

    // Testing a different URL must not send the saved token to the new host.
    const mismatchedTest = await app.inject({
      method: 'POST',
      url: '/api/settings/captcha-solver/test',
      payload: { baseUrl: mockServer.baseUrl },
    });
    expect(mismatchedTest.statusCode).toBe(400);
    expect(mismatchedTest.json().code).toBe('TOKEN_BASE_URL_MISMATCH');
    expect(mockRequests).toBe(0);

    // Explicit token against the new URL is allowed.
    const explicitTest = await app.inject({
      method: 'POST',
      url: '/api/settings/captcha-solver/test',
      payload: { baseUrl: mockServer.baseUrl, apiToken: rawTokenB },
    });
    expect(explicitTest.statusCode).toBe(200);
    expect(explicitTest.json()).toMatchObject({ success: true, balance: 88 });
    expect(mockRequests).toBe(1);

    // Saving the new URL with an explicit token re-binds it.
    const saveB = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverBaseUrl: mockServer.baseUrl,
        captchaSolverApiToken: rawTokenB,
      },
    });
    expect(saveB.statusCode).toBe(200);
    expect(saveB.json().captchaSolverBaseUrl).toBe(mockServer.baseUrl);
    expect(saveB.json().captchaSolverTokenBoundBaseUrl).toBe(mockServer.baseUrl);
    expect(config.captchaSolverApiToken).toBe(rawTokenB);
    expect(config.captchaSolverAllowAuthenticatedProxy).toBe(false);
    expect(config.captchaSolverTokenBoundBaseUrl).toBe(mockServer.baseUrl);

    // Explicitly clearing the token and disabling drops the bound URL.
    const clearB = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: false,
        captchaSolverBaseUrl: 'https://solver-c.example.com',
        captchaSolverApiToken: '',
      },
    });
    expect(clearB.statusCode).toBe(200);
    expect(clearB.json().captchaSolverBaseUrl).toBe('https://solver-c.example.com');
    expect(clearB.json().captchaSolverTokenBoundBaseUrl).toBe('');
    expect(clearB.json().captchaSolverApiTokenMasked).toBe('');
    expect(clearB.json().captchaSolverEnabled).toBe(false);
    expect(config.captchaSolverApiToken).toBe('');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('');
  });

  it('requires HTTPS in production except an explicit loopback test exception', async () => {
    config.nodeEnv = 'production';
    config.captchaSolverAllowInsecureHttp = false;

    const remoteHttp = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverBaseUrl: 'http://solver.remote.example.com' },
    });
    expect(remoteHttp.statusCode).toBe(400);
    expect(remoteHttp.json().code).toBe('INSECURE_BASE_URL');

    const loopbackHttp = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverBaseUrl: 'http://127.0.0.1:9999' },
    });
    expect(loopbackHttp.statusCode).toBe(400);
    expect(loopbackHttp.json().code).toBe('INSECURE_BASE_URL');

    const loopbackTest = await app.inject({
      method: 'POST',
      url: '/api/settings/captcha-solver/test',
      payload: { baseUrl: 'http://127.0.0.1:9999', apiToken: 'token-123' },
    });
    expect(loopbackTest.statusCode).toBe(400);
    expect(loopbackTest.json().code).toBe('INSECURE_BASE_URL');

    config.captchaSolverAllowInsecureHttp = true;
    const allowedLoopback = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverBaseUrl: 'http://127.0.0.1:9999' },
    });
    expect(allowedLoopback.statusCode).toBe(200);
    expect(allowedLoopback.json().captchaSolverBaseUrl).toBe('http://127.0.0.1:9999');

    const stillRejectedRemote = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverBaseUrl: 'http://solver.remote.example.com' },
    });
    expect(stillRejectedRemote.statusCode).toBe(400);
    expect(stillRejectedRemote.json().code).toBe('INSECURE_BASE_URL');
  });

  it('rolls back the complete solver settings change before publishing a failed save', async () => {
    const original = {
      captchaSolverEnabled: true,
      captchaSolverBaseUrl: 'https://first.example.com',
      captchaSolverApiToken: 'original-value',
      captchaSolverAllowAuthenticatedProxy: true,
    };
    const saved = await app.inject({ method: 'PUT', url: '/api/settings/runtime', payload: original });
    expect(saved.statusCode).toBe(200);
    const snapshot = () => db.select().from(schema.settings).orderBy(schema.settings.key).all();
    const initialRows = await snapshot();
    await db.run(sql.raw(`
      CREATE TRIGGER fail_solver_token_save BEFORE UPDATE ON settings
      WHEN NEW.key = 'captcha_solver_api_token'
      BEGIN
        SELECT RAISE(ABORT, 'forced failure when persisting token');
      END
    `));
    try {
      const failed = await app.inject({
        method: 'PUT', url: '/api/settings/runtime',
        payload: {
          captchaSolverBaseUrl: 'https://second.example.com',
          captchaSolverApiToken: 'discarded-value',
        },
      });
      expect(failed.statusCode).toBe(500);
      expect(failed.body).not.toContain('discarded-value');
      expect(failed.body).not.toContain('forced failure');
      expect(config).toMatchObject({ ...original, captchaSolverTokenBoundBaseUrl: original.captchaSolverBaseUrl });
      expect(await snapshot()).toEqual(initialRows);
    } finally {
      await db.run(sql.raw('DROP TRIGGER IF EXISTS fail_solver_token_save'));
    }
  });

  it('keeps authorization local and ignores invalid solver preferences before persisting a restore', async () => {
    const baseUrl = 'https://local.example.com';
    const saved = await app.inject({
      method: 'PUT', url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: false,
        captchaSolverBaseUrl: baseUrl,
        captchaSolverApiToken: 'local-only',
        captchaSolverAllowAuthenticatedProxy: false,
        captchaSolverTimeoutSec: 70,
      },
    });
    expect(saved.statusCode).toBe(200);
    const restored = await app.inject({
      method: 'POST', url: '/api/settings/backup/import',
      payload: {
        data: {
          timestamp: Date.now(),
          type: 'preferences',
          preferences: { settings: [
            { key: 'captcha_solver_base_url', value: baseUrl + '/' },
            { key: 'captcha_solver_enabled', value: true },
            { key: 'captcha_solver_allow_authenticated_proxy', value: true },
            { key: 'captcha_solver_timeout_sec', value: '90' },
          ] },
        },
      },
    });
    expect(restored.statusCode).toBe(200);
    expect(config).toMatchObject({
      captchaSolverEnabled: false,
      captchaSolverAllowAuthenticatedProxy: false,
      captchaSolverTimeoutSec: 70,
    });
    const rows = await db.select().from(schema.settings).all();
    const stored = new Map(rows.map((row) => [row.key, row.value]));
    expect(stored.get('captcha_solver_enabled')).toBe('false');
    expect(stored.get('captcha_solver_allow_authenticated_proxy')).toBe('false');
    expect(stored.get('captcha_solver_timeout_sec')).toBe('70');
  });

  it('rejects solver base URLs containing private components on both routes', async () => {
    for (const baseUrl of ['https://user@solver.example.com', 'https://solver.example.com/?key=private', 'https://solver.example.com/#private']) {
      for (const response of [
        await app.inject({ method: 'PUT', url: '/api/settings/runtime', payload: { captchaSolverBaseUrl: baseUrl } }),
        await app.inject({ method: 'POST', url: '/api/settings/captcha-solver/test', payload: { baseUrl } }),
      ]) {
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('INVALID_BASE_URL');
      }
    }
  });

  it('clears saved credentials when backup import changes solver base URL and ignores injected credentials', async () => {
    const baseA = 'https://solver-a.example.com';
    const baseB = 'https://solver-b.example.com';
    const localToken = 'local-token-1234567890';

    const saveA = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverBaseUrl: baseA,
        captchaSolverApiToken: localToken,
        captchaSolverAllowAuthenticatedProxy: true,
      },
    });
    expect(saveA.statusCode).toBe(200);

    const importDifferentBase = await app.inject({
      method: 'POST',
      url: '/api/settings/backup/import',
      payload: {
        data: {
          version: '2.1',
          timestamp: Date.now(),
          type: 'preferences',
          preferences: {
            settings: [
              { key: 'captcha_solver_base_url', value: baseB },
              { key: 'captcha_solver_allow_authenticated_proxy', value: true },
              { key: 'captcha_solver_enabled', value: true },
              { key: 'captcha_solver_api_token', value: 'injected-token' },
              { key: 'captcha_solver_token_bound_base_url', value: baseB },
              { key: 'captcha_solver_timeout_sec', value: 120 },
            ],
          },
        },
      },
    });
    expect(importDifferentBase.statusCode).toBe(200);
    expect(config.captchaSolverBaseUrl).toBe(baseB);
    expect(config.captchaSolverAllowAuthenticatedProxy).toBe(false);
    expect(config.captchaSolverApiToken).toBe('');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('');
    expect(config.captchaSolverEnabled).toBe(false);
    expect(config.captchaSolverTimeoutSec).toBe(120);

    const storedRows = await db.select().from(schema.settings).all();
    const storedMap = new Map(storedRows.map((row) => [row.key, row.value]));
    expect(storedMap.get('captcha_solver_api_token')).toBe(JSON.stringify(''));
    expect(storedMap.get('captcha_solver_token_bound_base_url')).toBe(JSON.stringify(''));
    expect(storedMap.get('captcha_solver_allow_authenticated_proxy')).toBe('false');
    expect(storedMap.get('captcha_solver_enabled')).toBe('false');
    expect(JSON.stringify(storedRows)).not.toContain('injected-token');

    // Re-save on base A, then import a backup with the same base URL: local token and enabled survive.
    const resaveA = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverBaseUrl: baseA,
        captchaSolverApiToken: localToken,
      },
    });
    expect(resaveA.statusCode).toBe(200);

    const importSameBase = await app.inject({
      method: 'POST',
      url: '/api/settings/backup/import',
      payload: {
        data: {
          version: '2.1',
          timestamp: Date.now(),
          type: 'preferences',
          preferences: {
            settings: [
              { key: 'captcha_solver_base_url', value: baseA },
              { key: 'captcha_solver_enabled', value: true },
              { key: 'captcha_solver_api_token', value: 'injected-token' },
              { key: 'captcha_solver_token_bound_base_url', value: baseB },
            ],
          },
        },
      },
    });
    expect(importSameBase.statusCode).toBe(200);
    expect(config.captchaSolverBaseUrl).toBe(baseA);
    expect(config.captchaSolverApiToken).toBe(localToken);
    expect(config.captchaSolverTokenBoundBaseUrl).toBe(baseA);
    expect(config.captchaSolverEnabled).toBe(true);
  });

  it('clears solver runtime cache on disable and persists authenticated proxy authorization', async () => {
    const save = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverBaseUrl: 'https://cloudflare.pigeonw.com',
        captchaSolverApiToken: 'token-runtime-clear-1234',
      },
    });
    expect(save.statusCode).toBe(200);

    solverService.storeCachedCfClearance('https://target.example.com/v1/models', {
      cfClearance: 'cached-clearance-cookie',
      userAgent: 'Mozilla/5.0 Test UA',
      proxyUrl: 'http://127.0.0.1:7890',
      solvedAtMs: Date.now(),
    });
    expect(solverService.getCachedCfClearance('https://target.example.com', 'http://127.0.0.1:7890')).not.toBeNull();

    const disable = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: false,
        captchaSolverAllowAuthenticatedProxy: true,
      },
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json().captchaSolverEnabled).toBe(false);
    expect(disable.json().captchaSolverAllowAuthenticatedProxy).toBe(true);
    expect(config.captchaSolverAllowAuthenticatedProxy).toBe(true);
    expect(solverService.getCachedCfClearance('https://target.example.com', 'http://127.0.0.1:7890')).toBeNull();

    const runtime = await app.inject({ method: 'GET', url: '/api/settings/runtime' });
    expect(runtime.statusCode).toBe(200);
    expect(runtime.json().captchaSolverAllowAuthenticatedProxy).toBe(true);
  });
  it('aborts in-flight solver tasks and skips caching when disabled via runtime settings', async () => {
    let submitCount = 0;
    let resultPollCount = 0;
    let resolveSubmit!: () => void;
    const submitSeen = new Promise<void>((resolve) => {
      resolveSubmit = resolve;
    });
    mockServer = await startMockServer((req, res) => {
      if (req.url === '/cf_clearance') {
        submitCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-inflight-disable' }));
        resolveSubmit();
        return;
      }
      if (req.url === '/result') {
        resultPollCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, status: 'processing' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const save = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: {
        captchaSolverEnabled: true,
        captchaSolverBaseUrl: mockServer.baseUrl,
        captchaSolverApiToken: 'token-inflight-1234567890',
      },
    });
    expect(save.statusCode).toBe(200);

    const pending = solverService.solveCfClearance({
      url: 'https://target.example/checkin',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 25,
    });
    await submitSeen;

    const disable = await app.inject({
      method: 'PUT',
      url: '/api/settings/runtime',
      payload: { captchaSolverEnabled: false },
    });
    expect(disable.statusCode).toBe(200);

    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.skippedReason).toBe('cancelled');
    }
    expect(submitCount).toBe(1);
    expect(solverService.getCachedCfClearance('https://target.example/checkin', 'http://127.0.0.1:7890')).toBeNull();

    const pollsAtResolution = resultPollCount;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(resultPollCount).toBe(pollsAtResolution);
  });
});
