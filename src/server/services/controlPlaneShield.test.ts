import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect as connectSocket, type AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type DbModule = typeof import('../db/index.js');
type ConfigModule = typeof import('../config.js');
type DrizzleModule = typeof import('drizzle-orm');
type SolverModule = typeof import('./captchaSolverService.js');
type ShieldModule = typeof import('./controlPlaneShield.js');
type SiteProxyModule = typeof import('./siteProxy.js');
type BasePlatformModule = typeof import('./platforms/base.js');

function createMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ server: ReturnType<typeof createServer>; baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        baseUrl,
        close: () => new Promise<void>((done, reject) => {
          server.close((err?: Error) => (err ? reject(err) : done()));
        }),
      });
    });
  });
}

function createMockProxyServer(): Promise<{
  server: ReturnType<typeof createServer>;
  baseUrl: string;
  close: () => Promise<void>;
  getHits: () => number;
}> {
  return new Promise((resolve) => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const target = new URL(req.url || '');
        const upstreamReq = httpRequest(
          {
            hostname: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: req.method,
            headers: req.headers,
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        upstreamReq.on('error', () => res.writeHead(502).end());
        upstreamReq.end(Buffer.concat(chunks));
      });
    });
    server.on('connect', (req, clientSocket, head) => {
      hits += 1;
      const [host, portText] = (req.url || '').split(':');
      const port = Number(portText) || 80;
      const upstreamSocket = connectSocket(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });
      upstreamSocket.on('error', () => clientSocket.end());
      clientSocket.on('error', () => upstreamSocket.end());
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getHits: () => hits,
        close: () => new Promise<void>((done, reject) => {
          server.close((err?: Error) => (err ? reject(err) : done()));
        }),
      });
    });
  });
}

describe('controlPlaneShield', () => {
  let dataDir = '';
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let config: ConfigModule['config'];
  let sqlTag: DrizzleModule['sql'];
  let solverService: SolverModule;
  let shield: ShieldModule;
  let siteProxy: SiteProxyModule;
  let basePlatformModule: BasePlatformModule;

  let siteServer: Awaited<ReturnType<typeof createMockServer>> | null = null;
  let proxyServer: Awaited<ReturnType<typeof createMockProxyServer>> | null = null;
  let yunyanServer: Awaited<ReturnType<typeof createMockServer>> | null = null;
  let yunyanSubmits = 0;
  let yunyanPollReady = true;

  let originalConfig: {
    enabled: boolean;
    baseUrl: string;
    apiToken: string;
    timeoutSec: number;
    useSystemProxy: boolean;
    allowAuthenticatedProxy: boolean;
    tokenBoundBaseUrl: string;
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-control-plane-shield-'));
    process.env.DATA_DIR = dataDir;

    await import('../db/migrate.js');
    const dbModule = await import('../db/index.js');
    const configModule = await import('../config.js');
    const drizzle = await import('drizzle-orm');
    solverService = await import('./captchaSolverService.js');
    shield = await import('./controlPlaneShield.js');
    siteProxy = await import('./siteProxy.js');
    basePlatformModule = await import('./platforms/base.js');

    db = dbModule.db;
    schema = dbModule.schema;
    config = configModule.config;
    sqlTag = drizzle.sql;

    originalConfig = {
      enabled: config.captchaSolverEnabled,
      baseUrl: config.captchaSolverBaseUrl,
      apiToken: config.captchaSolverApiToken,
      timeoutSec: config.captchaSolverTimeoutSec,
      useSystemProxy: config.captchaSolverUseSystemProxy,
      allowAuthenticatedProxy: config.captchaSolverAllowAuthenticatedProxy,
      tokenBoundBaseUrl: config.captchaSolverTokenBoundBaseUrl,
    };
  });

  afterAll(() => {
    delete process.env.DATA_DIR;
  });

  beforeEach(async () => {
    solverService.clearCaptchaSolverRuntimeState();
    siteProxy.invalidateSiteProxyCache();
    await db.delete(schema.sites).run();
    yunyanSubmits = 0;
    yunyanPollReady = true;

    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://cloudflare.pigeonw.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTimeoutSec = 60;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;
    config.captchaSolverTokenBoundBaseUrl = '';
  });

  afterEach(async () => {
    solverService.clearCaptchaSolverRuntimeState();
    siteProxy.invalidateSiteProxyCache();
    config.captchaSolverEnabled = originalConfig.enabled;
    config.captchaSolverBaseUrl = originalConfig.baseUrl;
    config.captchaSolverApiToken = originalConfig.apiToken;
    config.captchaSolverTimeoutSec = originalConfig.timeoutSec;
    config.captchaSolverUseSystemProxy = originalConfig.useSystemProxy;
    config.captchaSolverAllowAuthenticatedProxy = originalConfig.allowAuthenticatedProxy;
    config.captchaSolverTokenBoundBaseUrl = originalConfig.tokenBoundBaseUrl;

    for (const ref of [siteServer, proxyServer, yunyanServer]) {
      if (ref) await ref.close();
    }
    siteServer = null;
    proxyServer = null;
    yunyanServer = null;
  });

  async function startYunyanMock(cookieValue = 'cf-clearance-ok', userAgent = 'Mozilla/5.0 YunyanUA/1.0') {
    yunyanServer = await createMockServer((req, res) => {
      if (req.url === '/cf_clearance') {
        yunyanSubmits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: `task-control-${yunyanSubmits}` }));
        return;
      }
      if (req.url === '/result') {
        if (!yunyanPollReady) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'processing' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: {
            cf_clearance: { value: cookieValue, domain: '127.0.0.1', path: '/' },
            user_agent: userAgent,
          },
          billing_units: 1,
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = yunyanServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = yunyanServer.baseUrl;
    config.captchaSolverApiToken = 'test-yunyan-token';
    return yunyanServer;
  }

  it('detects Cloudflare challenges and excludes origin Tunnel errors', () => {
    const headers = (map: Record<string, string>) => ({
      get: (name: string) => map[name.toLowerCase()] ?? null,
    });

    expect(shield.isCloudflareChallengeResponse(headers({ 'cf-mitigated': 'challenge' }), 'text/html', '<html></html>')).toBe(true);
    expect(shield.isCloudflareChallengeResponse(headers({}), 'text/html', '<title>Just a moment...</title>')).toBe(true);
    expect(shield.isCloudflareChallengeResponse(headers({}), 'text/html', '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>')).toBe(true);
    expect(shield.isCloudflareChallengeResponse(headers({}), 'text/html', 'window._cf_chl_opt = {}')).toBe(true);

    expect(shield.isCloudflareChallengeResponse(headers({}), 'text/html', 'Cloudflare Tunnel error Error 1033')).toBe(false);
    expect(shield.isCloudflareChallengeResponse(headers({}), 'application/json', '{"ok":true}')).toBe(false);
  });

  it('applies cf_clearance cookie and User-Agent while preserving existing headers', () => {
    const applied = shield.applyCfClearanceToHeaders(
      { Authorization: 'Bearer abc', Cookie: 'session=xyz', 'user-agent': 'OldUA' },
      { cfClearance: 'cf123', userAgent: 'NewUA' },
    );
    expect(applied.Authorization).toBe('Bearer abc');
    expect(applied.Cookie).toBe('session=xyz; cf_clearance=cf123');
    expect(applied['User-Agent']).toBe('NewUA');
    expect(applied['user-agent']).toBeUndefined();
  });

  it('returns challengeBlocked without calling Yunyan when solver is disabled', async () => {
    let siteHits = 0;
    siteServer = await createMockServer((_req, res) => {
      siteHits += 1;
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<!doctype html><html><head><title>Just a moment...</title></head><body>/cdn-cgi/challenge-platform/</body></html>');
    });
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, use_system_proxy)
      VALUES ('cf-site', ${siteServer.baseUrl}, 'sub2api', 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const result = await shield.fetchWithControlPlaneShieldRetry(`${siteServer.baseUrl}/api/v1/auth/me`, {
      method: 'GET',
    });
    expect(result.ok).toBe(false);
    expect(result.challengeBlocked).toBe(true);
    expect(result.jsonParsed).toBe(false);
    expect(result.rawText).toContain('Just a moment');
    expect(siteHits).toBe(1);
    expect(yunyanSubmits).toBe(0);
  });

  it('skips cf_clearance on direct requests with no HTTP(S) proxy even when solver is enabled', async () => {
    const yunyan = await startYunyanMock();
    siteServer = await createMockServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<!doctype html><html><title>Just a moment...</title></html>');
    });
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, use_system_proxy)
      VALUES ('cf-site', ${siteServer.baseUrl}, 'sub2api', 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const result = await shield.fetchWithControlPlaneShieldRetry(`${siteServer.baseUrl}/api/v1/auth/me`, {
      method: 'GET',
    });
    expect(result.challengeBlocked).toBe(true);
    expect(yunyanSubmits).toBe(0);
    expect(yunyan.baseUrl).toBeTruthy();
  });

  it('solves cf_clearance through matching HTTP proxy, retries once, and reuses cached clearance', async () => {
    await startYunyanMock('cf-cookie-ok', 'Mozilla/5.0 YunyanUA/2.0');
    const seenBySite: Array<{ cookie?: string; ua?: string }> = [];

    siteServer = await createMockServer((req, res) => {
      seenBySite.push({
        cookie: req.headers.cookie,
        ua: req.headers['user-agent'],
      });
      const hasCookie = (req.headers.cookie || '').includes('cf_clearance=cf-cookie-ok');
      const hasUa = req.headers['user-agent'] === 'Mozilla/5.0 YunyanUA/2.0';
      if (hasCookie && hasUa) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { ok: true } }));
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<!doctype html><html><title>Just a moment...</title></html>');
    });

    proxyServer = await createMockProxyServer();

    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('cf-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const first = await shield.fetchWithControlPlaneShieldRetry<{ code: number }>(`${siteServer.baseUrl}/api/v1/auth/me`, {
      method: 'GET',
      headers: { Authorization: 'Bearer jwt-1' },
    });
    expect(first.ok).toBe(true);
    expect(first.parsed).toEqual({ code: 0, data: { ok: true } });
    expect(yunyanSubmits).toBe(1);
    expect(proxyServer.getHits()).toBeGreaterThanOrEqual(1);
    expect(seenBySite.length).toBe(2);
    expect(seenBySite[0].cookie || '').not.toContain('cf_clearance=cf-cookie-ok');
    expect(seenBySite[1].cookie).toContain('cf_clearance=cf-cookie-ok');
    expect(seenBySite[1].ua).toBe('Mozilla/5.0 YunyanUA/2.0');

    const second = await shield.fetchWithControlPlaneShieldRetry(`${siteServer.baseUrl}/api/v1/auth/me`, {
      method: 'GET',
    });
    expect(second.ok).toBe(true);
    expect(yunyanSubmits).toBe(1);
    expect(seenBySite.length).toBe(3);
  });

  it('evicts stale cached clearance, re-solves once, and enforces single solve retry budget', async () => {
    await startYunyanMock('fresh-cookie', 'Mozilla/5.0 FreshUA');
    let allowFresh = true;
    siteServer = await createMockServer((req, res) => {
      const hasFresh = (req.headers.cookie || '').includes('cf_clearance=fresh-cookie')
        && req.headers['user-agent'] === 'Mozilla/5.0 FreshUA';
      if (allowFresh && hasFresh) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<html><title>Just a moment...</title></html>');
    });

    proxyServer = await createMockProxyServer();

    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('cf-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    solverService.storeCachedCfClearance(`${siteServer.baseUrl}/api/v1/auth/me`, {
      cfClearance: 'stale-cookie',
      userAgent: 'Mozilla/5.0 StaleUA',
      proxyUrl: proxyServer.baseUrl,
      solvedAtMs: Date.now(),
    });

    const recovered = await shield.fetchWithControlPlaneShieldRetry(`${siteServer.baseUrl}/api/v1/auth/me`, {
      method: 'GET',
    });
    expect(recovered.ok).toBe(true);
    expect(yunyanSubmits).toBe(1);

    allowFresh = false;
    solverService.clearCaptchaSolverRuntimeState();
    yunyanSubmits = 0;

    const blocked = await shield.fetchWithControlPlaneShieldRetry(`${siteServer.baseUrl}/api/v1/auth/me`, {
      method: 'GET',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.challengeBlocked).toBe(true);
    expect(yunyanSubmits).toBe(1);
  });

  it('does not treat Cloudflare Tunnel outage pages as solvable challenges', async () => {
    const yunyan = await startYunyanMock();
    siteServer = await createMockServer((_req, res) => {
      res.writeHead(530, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><head><title>Cloudflare Tunnel error | Error 1033</title></head></html>');
    });
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, use_system_proxy)
      VALUES ('tunnel-site', ${siteServer.baseUrl}, 'new-api', 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const result = await shield.fetchWithControlPlaneShieldRetry(`${siteServer.baseUrl}/api/status`, {
      method: 'GET',
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(530);
    expect(result.challengeBlocked).toBe(false);
    expect(result.rawText).toContain('Cloudflare Tunnel error');
    expect(yunyanSubmits).toBe(0);
    expect(yunyan.baseUrl).toBeTruthy();
  });

  it('BasePlatformAdapter.fetchJson uses shared shield retry and preserves HTTP error formatting', async () => {
    await startYunyanMock('base-cf-cookie', 'Mozilla/5.0 BaseUA');
    siteServer = await createMockServer((req, res) => {
      if (req.url === '/api/v1/fail') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 401, message: 'expired' }));
        return;
      }
      if ((req.headers.cookie || '').includes('cf_clearance=base-cf-cookie')
        && req.headers['user-agent'] === 'Mozilla/5.0 BaseUA') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { recovered: true } }));
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<html><title>Just a moment...</title></html>');
    });
    proxyServer = await createMockProxyServer();
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('base-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    class TestAdapter extends basePlatformModule.BasePlatformAdapter {
      readonly platformName = 'test';
      async detect() { return true; }
      async checkin() { return { success: false, message: '' }; }
      async getBalance() { return { balance: 0, used: 0, quota: 0 }; }
      async getModels() { return []; }
      callFetchJson<T>(url: string, options?: any) { return this.fetchJson<T>(url, options); }
    }

    const adapter = new TestAdapter();
    const recovered = await adapter.callFetchJson<{ code: number; data: { recovered: boolean } }>(
      `${siteServer.baseUrl}/api/v1/auth/me`,
    );
    expect(recovered).toEqual({ code: 0, data: { recovered: true } });
    expect(yunyanSubmits).toBe(1);

    await expect(adapter.callFetchJson(`${siteServer.baseUrl}/api/v1/fail`))
      .rejects.toThrow('HTTP 401: {"code":401,"message":"expired"}');
  });

  it('does not replay non-idempotent POST/DELETE requests after a Cloudflare challenge unless explicitly opted in', async () => {
    await startYunyanMock('cf-replay-cookie', 'Mozilla/5.0 ReplayUA');
    let siteHits = 0;
    siteServer = await createMockServer((req, res) => {
      siteHits += 1;
      const hasClearance = (req.headers.cookie || '').includes('cf_clearance=cf-replay-cookie')
        && req.headers['user-agent'] === 'Mozilla/5.0 ReplayUA';
      if (hasClearance) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<html><title>Just a moment...</title></html>');
    });
    proxyServer = await createMockProxyServer();
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('replay-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const postResult = await shield.fetchWithControlPlaneShieldRetry<{ ok: boolean }>(
      `${siteServer.baseUrl}/api/v1/keys`,
      { method: 'POST', body: '{}' },
    );
    expect(postResult.ok).toBe(false);
    expect(postResult.challengeBlocked).toBe(true);
    expect(siteHits).toBe(1);
    expect(yunyanSubmits).toBe(0);

    siteHits = 0;
    const deleteResult = await shield.fetchWithControlPlaneShieldRetry<{ ok: boolean }>(
      `${siteServer.baseUrl}/api/v1/keys/1`,
      { method: 'DELETE' },
    );
    expect(deleteResult.challengeBlocked).toBe(true);
    expect(siteHits).toBe(1);
    expect(yunyanSubmits).toBe(0);

    siteHits = 0;
    const optedIn = await shield.fetchWithControlPlaneShieldRetry<{ ok: boolean }>(
      `${siteServer.baseUrl}/api/v1/keys`,
      { method: 'POST', body: '{}' },
      { allowChallengeReplay: true },
    );
    expect(optedIn.ok).toBe(true);
    expect(optedIn.parsed).toEqual({ ok: true });
    expect(siteHits).toBe(2);
    expect(yunyanSubmits).toBe(1);
  });

  it('applies cached clearance to the first attempt of a non-idempotent request without replaying', async () => {
    await startYunyanMock('cf-cache-first', 'Mozilla/5.0 CacheFirstUA');
    let siteHits = 0;
    siteServer = await createMockServer((req, res) => {
      siteHits += 1;
      const hasClearance = (req.headers.cookie || '').includes('cf_clearance=cf-cache-first')
        && req.headers['user-agent'] === 'Mozilla/5.0 CacheFirstUA';
      if (hasClearance) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<html><title>Just a moment...</title></html>');
    });
    proxyServer = await createMockProxyServer();
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('cache-first-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();
    solverService.storeCachedCfClearance(`${siteServer.baseUrl}/api/v1/keys`, {
      cfClearance: 'cf-cache-first',
      userAgent: 'Mozilla/5.0 CacheFirstUA',
      proxyUrl: proxyServer.baseUrl,
      solvedAtMs: Date.now(),
    });

    const result = await shield.fetchWithControlPlaneShieldRetry<{ ok: boolean }>(
      `${siteServer.baseUrl}/api/v1/keys`,
      { method: 'POST', body: '{}' },
    );
    expect(result.ok).toBe(true);
    expect(result.parsed).toEqual({ ok: true });
    expect(siteHits).toBe(1);
    expect(yunyanSubmits).toBe(0);
  });

  it('skips solver and cached clearance when allowCloudflareSolver is false for data-plane callers', async () => {
    await startYunyanMock('cf-data-plane', 'Mozilla/5.0 DataPlaneUA');
    let siteHits = 0;
    let seenCookie = '';
    siteServer = await createMockServer((req, res) => {
      siteHits += 1;
      seenCookie = String(req.headers.cookie || '');
      res.writeHead(403, { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<html><title>Just a moment...</title></html>');
    });
    proxyServer = await createMockProxyServer();
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('data-plane-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();
    solverService.storeCachedCfClearance(`${siteServer.baseUrl}/api/log/self`, {
      cfClearance: 'cf-data-plane',
      userAgent: 'Mozilla/5.0 DataPlaneUA',
      proxyUrl: proxyServer.baseUrl,
      solvedAtMs: Date.now(),
    });

    const result = await shield.fetchWithControlPlaneShieldRetry(
      `${siteServer.baseUrl}/api/log/self`,
      { method: 'GET' },
      { allowCloudflareSolver: false },
    );
    expect(result.challengeBlocked).toBe(true);
    expect(siteHits).toBe(1);
    expect(seenCookie).not.toContain('cf_clearance=cf-data-plane');
    expect(yunyanSubmits).toBe(0);
  });

  it('strips ephemeral verification cookies from returned cookieHeader while still sending them during retries', async () => {
    await startYunyanMock('cf-ephemeral', 'Mozilla/5.0 EphemeralUA');
    siteServer = await createMockServer((req, res) => {
      const cookie = String(req.headers.cookie || '');
      const hasClearance = cookie.includes('cf_clearance=cf-ephemeral')
        && req.headers['user-agent'] === 'Mozilla/5.0 EphemeralUA';
      if (hasClearance) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': [
            'session=persistent-session; Path=/',
            'cf_clearance=server-cf; Path=/',
          ],
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(403, {
        'Content-Type': 'text/html; charset=utf-8',
        'cf-mitigated': 'challenge',
        'Set-Cookie': 'cdn_sec_tc=shield-cookie; Path=/',
      });
      res.end('<html><title>Just a moment...</title></html>');
    });
    proxyServer = await createMockProxyServer();
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, proxy_url, use_system_proxy)
      VALUES ('ephemeral-site', ${siteServer.baseUrl}, 'sub2api', ${proxyServer.baseUrl}, 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const result = await shield.fetchWithControlPlaneShieldRetry(
      `${siteServer.baseUrl}/api/v1/auth/me`,
      { method: 'GET' },
    );
    expect(result.ok).toBe(true);
    expect(result.cookieHeader).toContain('session=persistent-session');
    expect(result.cookieHeader).not.toContain('cf_clearance');
    expect(result.cookieHeader).not.toContain('cdn_sec_tc');
  });

  it('bounds response reads and reports truncation when maxResponseBytes is exceeded', async () => {
    siteServer = await createMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(200));
    });
    await db.run(sqlTag`
      INSERT INTO sites (name, url, platform, use_system_proxy)
      VALUES ('bounded-site', ${siteServer.baseUrl}, 'new-api', 0)
    `);
    siteProxy.invalidateSiteProxyCache();

    const result = await shield.fetchWithControlPlaneShieldRetry(
      `${siteServer.baseUrl}/api/status`,
      { method: 'GET' },
      { maxResponseBytes: 32 },
    );
    expect(result.responseTruncated).toBe(true);
    expect(result.rawText.length).toBe(32);
    expect(result.jsonParsed).toBe(false);
  });

  it('rejects even a valid JSON prefix of an oversized response without replaying it', async () => {
    const prefix = JSON.stringify({ success: true });
    let calls = 0;
    siteServer = await createMockServer((_req, res) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(prefix + ' extra');
    });
    const result = await shield.fetchWithControlPlaneShieldRetry(siteServer.baseUrl, {}, {
      maxResponseBytes: Buffer.byteLength(prefix),
      useSiteProxy: false,
    });
    expect(result).toMatchObject({ ok: false, responseTruncated: true, parsed: null, jsonParsed: false });
    expect(calls).toBe(1);
  });
});
