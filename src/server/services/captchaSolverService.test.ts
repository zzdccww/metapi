import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect as connectSocket, type AddressInfo } from 'node:net';
import { config } from '../config.js';
import {
  clearCaptchaSolverRuntimeState,
  extractTurnstileSiteKeyFromHtml,
  getAuthorizedCaptchaSolverTokenForBaseUrl,
  getCachedCfClearance,
  getCaptchaSolverCircuitState,
  invalidateCachedCfClearance,
  isCaptchaSolverConfigured,
  isCaptchaSolverTokenBoundToBaseUrl,
  normalizeCaptchaSolverBaseUrl,
  resetCaptchaSolverCircuit,
  sanitizeTargetUrlForSolver,
  solveCfClearance,
  solveRecaptcha,
  solveTurnstile,
  storeCachedCfClearance,
  testCaptchaSolverConnection,
  validateCaptchaSolverBaseUrl,
} from './captchaSolverService.js';
import { runWithControlPlaneDeadline } from './controlPlaneDeadline.js';

type RecordedRequest = {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, any>;
};

function startHttpServer(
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

function startHttpProxyServer(): Promise<{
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

describe('captchaSolverService', () => {
  let mockServer: { server: ReturnType<typeof createServer>; baseUrl: string; close: () => Promise<void> } | null = null;
  let proxyServer: {
    server: ReturnType<typeof createServer>;
    baseUrl: string;
    close: () => Promise<void>;
    getHits: () => number;
  } | null = null;

  const originalConfig = {
    enabled: config.captchaSolverEnabled,
    baseUrl: config.captchaSolverBaseUrl,
    apiToken: config.captchaSolverApiToken,
    timeoutSec: config.captchaSolverTimeoutSec,
    useSystemProxy: config.captchaSolverUseSystemProxy,
    tokenBoundBaseUrl: config.captchaSolverTokenBoundBaseUrl,
    allowAuthenticatedProxy: config.captchaSolverAllowAuthenticatedProxy,
    allowInsecureHttp: config.captchaSolverAllowInsecureHttp,
    systemProxyUrl: config.systemProxyUrl,
  };

  beforeEach(() => {
    clearCaptchaSolverRuntimeState();
    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://cloudflare.pigeonw.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;
    config.captchaSolverTimeoutSec = 60;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;
    config.captchaSolverAllowInsecureHttp = false;
    config.captchaSolverTokenBoundBaseUrl = '';
    config.systemProxyUrl = '';
  });

  afterEach(async () => {
    clearCaptchaSolverRuntimeState();
    config.captchaSolverEnabled = originalConfig.enabled;
    config.captchaSolverBaseUrl = originalConfig.baseUrl;
    config.captchaSolverApiToken = originalConfig.apiToken;
    config.captchaSolverTimeoutSec = originalConfig.timeoutSec;
    config.captchaSolverUseSystemProxy = originalConfig.useSystemProxy;
    config.captchaSolverAllowAuthenticatedProxy = originalConfig.allowAuthenticatedProxy;
    config.captchaSolverAllowInsecureHttp = originalConfig.allowInsecureHttp;
    config.captchaSolverTokenBoundBaseUrl = originalConfig.tokenBoundBaseUrl;
    config.systemProxyUrl = originalConfig.systemProxyUrl;

    if (mockServer) {
      const s = mockServer;
      mockServer = null;
      await s.close();
    }
    if (proxyServer) {
      const p = proxyServer;
      proxyServer = null;
      await p.close();
    }
  });

  it('normalizes base URL and checks configuration state', () => {
    expect(normalizeCaptchaSolverBaseUrl('')).toBe('https://cloudflare.pigeonw.com');
    expect(normalizeCaptchaSolverBaseUrl('http://127.0.0.1:8080///')).toBe('http://127.0.0.1:8080');
    expect(normalizeCaptchaSolverBaseUrl('socks5://127.0.0.1:1080')).toBe('');
    expect(normalizeCaptchaSolverBaseUrl('not-a-url')).toBe('');

    expect(isCaptchaSolverConfigured()).toBe(false);
    config.captchaSolverEnabled = true;
    expect(isCaptchaSolverConfigured()).toBe(false);
    config.captchaSolverApiToken = 'secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;
    expect(isCaptchaSolverConfigured()).toBe(true);
  });

  it('extracts Turnstile sitekey from static HTML with linear scanning and bounded input', () => {
    expect(extractTurnstileSiteKeyFromHtml('<div class="cf-turnstile" data-sitekey="0x4AAAAAAA_abc-12345"></div>'))
      .toBe('0x4AAAAAAA_abc-12345');
    expect(extractTurnstileSiteKeyFromHtml("<script>turnstile.render('#el', { sitekey: '6LcTestKey_12345' })</script>"))
      .toBe('6LcTestKey_12345');
    expect(extractTurnstileSiteKeyFromHtml('{"sitekey":"0x4AAAAAAJsonKey"}'))
      .toBe('0x4AAAAAAJsonKey');
    expect(extractTurnstileSiteKeyFromHtml('<div data-sitekey="undefined"></div>')).toBeNull();
    expect(extractTurnstileSiteKeyFromHtml('<div data-sitekey="short"></div>')).toBeNull();

    const padding = 'a'.repeat(256 * 1024);
    expect(extractTurnstileSiteKeyFromHtml(`${padding}<div data-sitekey="0x4AAAAAAAfterLimit"></div>`)).toBeNull();
  });

  it('skips cf_clearance when solver is disabled or proxy is missing/SOCKS without calling Yunyan', async () => {
    const recorded: RecordedRequest[] = [];
    mockServer = await startHttpServer((req, res, body) => {
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: body ? JSON.parse(body) : {} });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorId: 0 }));
    });
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;

    const disabled = await solveCfClearance({ url: 'https://target.example/api', proxyUrl: 'http://127.0.0.1:7890' });
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) {
      expect(disabled.code).toBe('NOT_CONFIGURED');
      expect(disabled.skippedReason).toBe('not_configured');
    }

    config.captchaSolverEnabled = true;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;

    const direct = await solveCfClearance({ url: 'https://target.example/api', proxyUrl: null });
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.code).toBe('ERROR_PROXY_REQUIRED');
      expect(direct.skippedReason).toBe('proxy_required');
    }

    const socks = await solveCfClearance({ url: 'https://target.example/api', proxyUrl: 'socks5://127.0.0.1:1080' });
    expect(socks.ok).toBe(false);
    if (!socks.ok) {
      expect(socks.code).toBe('ERROR_PROXY_REQUIRED');
      expect(socks.skippedReason).toBe('unsupported_proxy');
    }

    expect(recorded).toHaveLength(0);
  });

  it('solves cf_clearance, caches by (origin, proxy), coalesces concurrent calls, and invalidates on demand', async () => {
    const recorded: RecordedRequest[] = [];
    let pollCount = 0;
    mockServer = await startHttpServer((req, res, body) => {
      const parsed = body ? JSON.parse(body) : {};
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: parsed });
      if (req.url === '/cf_clearance') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-cf-1' }));
        return;
      }
      if (req.url === '/result') {
        pollCount += 1;
        if (pollCount === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'processing' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: {
            cf_clearance: { name: 'cf_clearance', value: 'cf-cookie-value-1', domain: '.target.example', path: '/' },
            user_agent: 'Mozilla/5.0 YunyanUA/1.0',
          },
          billing_units: 1,
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;

    const [first, second] = await Promise.all([
      solveCfClearance({
        url: 'https://target.example/v1/models',
        proxyUrl: 'http://127.0.0.1:7890',
        pollIntervalMs: 5,
      }),
      solveCfClearance({
        url: 'https://target.example/api/v1/auth/me',
        proxyUrl: 'http://127.0.0.1:7890',
        pollIntervalMs: 5,
      }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok) {
      expect(first.solution.cfClearance).toBe('cf-cookie-value-1');
      expect(first.solution.userAgent).toBe('Mozilla/5.0 YunyanUA/1.0');
    }

    const submits = recorded.filter((item) => item.url === '/cf_clearance');
    expect(submits).toHaveLength(1);
    expect(submits[0].headers.authorization).toBe('Bearer solver-secret-token');
    expect(submits[0].body.url).toBe('https://target.example/v1/models');
    expect(submits[0].body.proxy).toBe('http://127.0.0.1:7890');
    expect(submits[0].body.timeout).toBe(60);

    const cached = await solveCfClearance({
      url: 'https://target.example/other',
      proxyUrl: 'http://127.0.0.1:7890',
    });
    expect(cached.ok).toBe(true);
    if (cached.ok) expect(cached.fromCache).toBe(true);
    expect(recorded.filter((item) => item.url === '/cf_clearance')).toHaveLength(1);

    // Different proxy misses cache.
    expect(getCachedCfClearance('https://target.example/other', 'http://127.0.0.1:7891')).toBeNull();

    invalidateCachedCfClearance('https://target.example/other', 'http://127.0.0.1:7890');
    expect(getCachedCfClearance('https://target.example/other', 'http://127.0.0.1:7890')).toBeNull();
  });

  it('returns LOCAL_TIMEOUT after bounded polling without infinite loops', async () => {
    let resultCalls = 0;
    mockServer = await startHttpServer((req, res) => {
      if (req.url === '/cf_clearance') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-slow' }));
        return;
      }
      if (req.url === '/result') {
        resultCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'processing' }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;

    const outcome = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
      maxWaitMs: 30,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('LOCAL_TIMEOUT');
    }
    expect(resultCalls).toBeGreaterThan(0);
    expect(resultCalls).toBeLessThan(20);
  });

  it('maps 402 ERROR_ZERO_BALANCE to a 10-minute circuit breaker and resets via balance test', async () => {
    let balanceMode: 'zero' | 'ok' = 'zero';
    mockServer = await startHttpServer((req, res) => {
      if (req.url === '/cf_clearance') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 402, errorCode: 'ERROR_ZERO_BALANCE', errorDescription: '额度不足' }));
        return;
      }
      if (req.url === '/balance') {
        if (balanceMode === 'zero') {
          res.writeHead(402, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errorId: 402, errorCode: 'ERROR_ZERO_BALANCE', errorDescription: '额度不足' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          balance: 950,
          quota_total: 1000,
          quota_used: 50,
          daily_limit: 0,
          daily_used: 12,
          rpm_limit: 30,
          concurrency_limit: 5,
          in_flight: 1,
          expires_at: null,
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;

    const failed = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe('ERROR_ZERO_BALANCE');
    expect(getCaptchaSolverCircuitState().open).toBe(true);

    const opened = await solveTurnstile({
      url: 'https://target.example/',
      sitekey: '0x4AAAAAAASiteKey1',
      pollIntervalMs: 5,
    });
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.code).toBe('CIRCUIT_OPEN');
      expect(opened.skippedReason).toBe('circuit_open');
    }

    balanceMode = 'ok';
    expect((await testCaptchaSolverConnection({ apiToken: 'draft-value' })).ok).toBe(true);
    expect(getCaptchaSolverCircuitState().open).toBe(true);
    const balanceResult = await testCaptchaSolverConnection();
    expect(balanceResult.ok).toBe(true);
    if (balanceResult.ok) {
      expect(balanceResult.balance.balance).toBe(950);
      expect(balanceResult.balance.dailyUsed).toBe(12);
    }
    expect(getCaptchaSolverCircuitState().open).toBe(false);
  });

  it('solves Turnstile with proxy (caching combined cf_clearance) and without proxy (omitting proxy)', async () => {
    const recorded: RecordedRequest[] = [];
    let taskCounter = 0;
    mockServer = await startHttpServer((req, res, body) => {
      const parsed = body ? JSON.parse(body) : {};
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: parsed });
      if (req.url === '/turnstile') {
        taskCounter += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: `task-ts-${taskCounter}` }));
        return;
      }
      if (req.url === '/result') {
        if (parsed.id === 'task-ts-1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            errorId: 0,
            status: 'ready',
            solution: {
              token: 'turnstile-token-combined',
              cf_clearance: { value: 'combined-cf-cookie' },
              user_agent: 'Mozilla/5.0 CombinedUA',
            },
            billing_units: 2,
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: { token: 'turnstile-token-direct' },
          billing_units: 1,
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;

    const combined = await solveTurnstile({
      url: 'https://target.example/',
      sitekey: '0x4AAAAAAASiteKey1',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(combined.ok).toBe(true);
    if (combined.ok) {
      expect(combined.solution.token).toBe('turnstile-token-combined');
      expect(combined.solution.cfClearance?.cfClearance).toBe('combined-cf-cookie');
    }
    expect(getCachedCfClearance('https://target.example/any', 'http://127.0.0.1:7890')?.userAgent)
      .toBe('Mozilla/5.0 CombinedUA');

    const direct = await solveTurnstile({
      url: 'https://target.example/',
      sitekey: '0x4AAAAAAASiteKey1',
      proxyUrl: 'socks5://127.0.0.1:1080',
      pollIntervalMs: 5,
    });
    expect(direct.ok).toBe(true);
    if (direct.ok) expect(direct.solution.token).toBe('turnstile-token-direct');

    const submits = recorded.filter((item) => item.url === '/turnstile');
    expect(submits).toHaveLength(2);
    expect(submits[0].body.proxy).toBe('http://127.0.0.1:7890');
    expect(submits[1].body.proxy).toBeUndefined();
  });

  it('supports reCAPTCHA v3 / enterprise endpoints and sanitizes token leaks', async () => {
    const recorded: RecordedRequest[] = [];
    mockServer = await startHttpServer((req, res, body) => {
      const parsed = body ? JSON.parse(body) : {};
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: parsed });
      if (req.url === '/recaptcha_v3' || req.url === '/recaptcha_enterprise') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-rc' }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, status: 'ready', solution: { token: 'rc-token-1' } }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'super-secret-token-xyz';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;

    const v3 = await solveRecaptcha({
      version: 'v3',
      url: 'https://target.example/login',
      sitekey: '6LcTestKey_12345',
      action: 'login',
      pollIntervalMs: 5,
    });
    expect(v3.ok).toBe(true);
    if (v3.ok) expect(v3.solution.token).toBe('rc-token-1');
    expect(recorded.find((item) => item.url === '/recaptcha_v3')?.body.action).toBe('login');

    // Error message must not leak API token.
    mockServer = await startHttpServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorId: 400, errorCode: 'ERROR_WRONG_PAGEURL', errorDescription: 'bad token super-secret-token-xyz' }));
    });
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    const failed = await solveRecaptcha({
      version: 'enterprise',
      url: 'https://target.example/login',
      sitekey: '6LcTestKey_12345',
      action: 'login',
      pollIntervalMs: 5,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe('ERROR_WRONG_PAGEURL');
      expect(failed.message).not.toContain('super-secret-token-xyz');
    }
  });

  it('uses system proxy only for solver transport when captchaSolverUseSystemProxy is enabled', async () => {
    const balanceRecorded: RecordedRequest[] = [];
    mockServer = await startHttpServer((req, res) => {
      if (req.url?.endsWith('/balance')) {
        balanceRecorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: {} });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          balance: 10,
          quota_total: 20,
          quota_used: 10,
          daily_limit: 100,
          daily_used: 1,
          rpm_limit: 30,
          concurrency_limit: 5,
          in_flight: 0,
          expires_at: null,
        }));
        return;
      }
      res.writeHead(404).end();
    });

    const proxy = await startHttpProxyServer();
    proxyServer = proxy;

    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTokenBoundBaseUrl = config.captchaSolverBaseUrl;
    config.systemProxyUrl = proxy.baseUrl;
    config.captchaSolverUseSystemProxy = true;

    const result = await testCaptchaSolverConnection();
    expect(result.ok).toBe(true);
    expect(proxy.getHits()).toBeGreaterThanOrEqual(1);
    expect(balanceRecorded).toHaveLength(1);
  });

  it('evicts expired cache entries and respects invalidating helper', async () => {
    storeCachedCfClearance('https://target.example/', {
      cfClearance: 'cached-val',
      userAgent: 'UA',
      proxyUrl: 'http://127.0.0.1:7890',
      solvedAtMs: Date.now(),
    });
    expect(getCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890')?.cfClearance).toBe('cached-val');
    invalidateCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890');
    expect(getCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890')).toBeNull();
    resetCaptchaSolverCircuit();
  });

  it('expires cached cf_clearance naturally after the 20m TTL minus skew without manual invalidation', () => {
    vi.useFakeTimers();
    try {
      const start = Date.parse('2026-12-30T00:00:00.000Z');
      vi.setSystemTime(start);
      storeCachedCfClearance('https://target.example/', {
        cfClearance: 'ttl-cached-value',
        userAgent: 'UA-TTL',
        proxyUrl: 'http://127.0.0.1:7890',
        solvedAtMs: Date.now(),
      });
      const ttlMs = 20 * 60 * 1000;
      const skewMs = 30 * 1000;

      vi.setSystemTime(start + ttlMs - skewMs - 1);
      expect(getCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890')?.cfClearance)
        .toBe('ttl-cached-value');

      vi.setSystemTime(start + ttlMs - skewMs);
      expect(getCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes 429 ERROR_DAILY_LIMIT breaker from ordinary rate and concurrency limits', async () => {
    type Mode = 'daily' | 'rate' | 'concurrency';
    let mode: Mode = 'daily';
    let submits = 0;
    mockServer = await startHttpServer((req, res) => {
      if (req.url !== '/cf_clearance') {
        res.writeHead(404).end();
        return;
      }
      submits += 1;
      const configByMode: Record<Mode, { code: string; description: string }> = {
        daily: { code: 'ERROR_DAILY_LIMIT', description: 'daily limit reached' },
        rate: { code: 'ERROR_RATE_LIMIT', description: 'rate limit reached' },
        concurrency: { code: 'ERROR_CONCURRENCY_LIMIT', description: 'concurrency limit reached' },
      };
      const selected = configByMode[mode];
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        errorId: 429,
        errorCode: selected.code,
        errorDescription: selected.description,
      }));
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';

    const daily = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(daily.ok).toBe(false);
    if (!daily.ok) expect(daily.code).toBe('ERROR_DAILY_LIMIT');
    expect(getCaptchaSolverCircuitState().open).toBe(true);
    expect(submits).toBe(1);

    resetCaptchaSolverCircuit();
    mode = 'rate';
    const rate = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(rate.ok).toBe(false);
    if (!rate.ok) expect(rate.code).toBe('ERROR_RATE_LIMIT');
    expect(getCaptchaSolverCircuitState().open).toBe(false);
    expect(submits).toBe(2);

    mode = 'concurrency';
    const concurrency = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(concurrency.ok).toBe(false);
    if (!concurrency.ok) expect(concurrency.code).toBe('ERROR_CONCURRENCY_LIMIT');
    expect(getCaptchaSolverCircuitState().open).toBe(false);
    expect(submits).toBe(3);
  });

  it('sanitizes target URLs and sends only allowlisted fields to the third-party solver', async () => {
    const recorded: RecordedRequest[] = [];
    mockServer = await startHttpServer((req, res, body) => {
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: body ? JSON.parse(body) : {} });
      if (req.url === '/cf_clearance') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-sanitized' }));
        return;
      }
      if (req.url === '/turnstile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-turnstile-sanitized' }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: {
            cf_clearance: { value: 'sanitized-clearance' },
            user_agent: 'Mozilla/5.0 SanitizedUA',
            token: 'sanitized-turnstile-token',
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';

    expect(sanitizeTargetUrlForSolver('https://user:pass@target.example/v1/models?token=secret&x=1#frag'))
      .toBe('https://target.example/v1/models');

    const cf = await solveCfClearance({
      url: 'https://user:pass@target.example/v1/models?token=secret&x=1#frag',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(cf.ok).toBe(true);
    const cfSubmit = recorded.find((item) => item.url === '/cf_clearance');
    expect(cfSubmit?.body).toEqual({
      url: 'https://target.example/v1/models',
      proxy: 'http://127.0.0.1:7890',
      timeout: 60,
    });
    expect(JSON.stringify(cfSubmit?.body)).not.toContain('secret');
    expect(JSON.stringify(cfSubmit?.body)).not.toContain('user:pass');

    const turnstile = await solveTurnstile({
      url: 'https://target.example/checkin?signature=abc#section',
      sitekey: '0x4AAAAAAASiteKey1',
      action: 'checkin',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 5,
    });
    expect(turnstile.ok).toBe(true);
    const turnstileSubmit = recorded.find((item) => item.url === '/turnstile');
    expect(turnstileSubmit?.body).toEqual({
      url: 'https://target.example/checkin',
      sitekey: '0x4AAAAAAASiteKey1',
      action: 'checkin',
      timeout: 60,
      proxy: 'http://127.0.0.1:7890',
    });
  });

  it('requires explicit authorization before sharing authenticated HTTP(S) proxies with the solver', async () => {
    const recorded: RecordedRequest[] = [];
    mockServer = await startHttpServer((req, res, body) => {
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: body ? JSON.parse(body) : {} });
      if (req.url === '/cf_clearance' || req.url === '/turnstile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-auth-proxy' }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: {
            cf_clearance: { value: 'auth-proxy-cookie' },
            user_agent: 'Mozilla/5.0 AuthProxyUA',
            token: 'auth-proxy-token',
          },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverAllowAuthenticatedProxy = false;
    const authenticatedProxy = 'http://proxyuser:proxypass@127.0.0.1:7890';

    const deniedCf = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: authenticatedProxy,
      pollIntervalMs: 5,
    });
    expect(deniedCf.ok).toBe(false);
    if (!deniedCf.ok) {
      expect(deniedCf.code).toBe('ERROR_PROXY_REQUIRED');
      expect(deniedCf.skippedReason).toBe('proxy_auth_not_authorized');
    }
    const deniedTurnstile = await solveTurnstile({
      url: 'https://target.example/',
      sitekey: '0x4AAAAAAASiteKey1',
      proxyUrl: authenticatedProxy,
      pollIntervalMs: 5,
    });
    expect(deniedTurnstile.ok).toBe(false);
    if (!deniedTurnstile.ok) {
      expect(deniedTurnstile.skippedReason).toBe('proxy_auth_not_authorized');
    }
    expect(recorded).toHaveLength(0);

    config.captchaSolverAllowAuthenticatedProxy = true;
    const allowed = await solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: authenticatedProxy,
      pollIntervalMs: 5,
    });
    expect(allowed.ok).toBe(true);
    const submit = recorded.find((item) => item.url === '/cf_clearance');
    expect(submit?.body.proxy).toBe(authenticatedProxy);
  });

  it('redacts API tokens and URL credentials from provider error messages', async () => {
    mockServer = await startHttpServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        errorId: 400,
        errorCode: 'ERROR_WRONG_PAGEURL',
        errorDescription: 'bad request token solver-secret-token via http://proxyuser:proxypass@127.0.0.1:7890',
      }));
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';

    const failed = await solveTurnstile({
      url: 'https://target.example/',
      sitekey: '0x4AAAAAAASiteKey1',
      pollIntervalMs: 5,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.message).not.toContain('solver-secret-token');
      expect(failed.message).not.toContain('proxyuser');
      expect(failed.message).not.toContain('proxypass');
      expect(failed.message).toContain('http://***@');
    }
  });

  it('enforces one solver submission per business task and skips when caller deadline is insufficient', async () => {
    let submits = 0;
    mockServer = await startHttpServer((req, res) => {
      if (req.url === '/turnstile') {
        submits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: `task-budget-${submits}` }));
        return;
      }
      if (req.url === '/result') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          errorId: 0,
          status: 'ready',
          solution: { token: 'budget-token' },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';
    config.captchaSolverTimeoutSec = 60;

    const taskOutcome = await runWithControlPlaneDeadline(
      { timeoutMs: 120_000, maxSolverSubmits: 1 },
      async () => {
        const first = await solveTurnstile({
          url: 'https://target.example/',
          sitekey: '0x4AAAAAAASiteKey1',
          pollIntervalMs: 5,
        });
        const second = await solveTurnstile({
          url: 'https://target.example/',
          sitekey: '0x4AAAAAAASiteKey1',
          pollIntervalMs: 5,
        });
        return { first, second };
      },
    );
    expect(taskOutcome.first.ok).toBe(true);
    expect(taskOutcome.second.ok).toBe(false);
    if (!taskOutcome.second.ok) {
      expect(taskOutcome.second.code).toBe('SOLVER_BUDGET_EXHAUSTED');
      expect(taskOutcome.second.skippedReason).toBe('solve_budget_exhausted');
    }
    expect(submits).toBe(1);

    const shortDeadline = await runWithControlPlaneDeadline(
      { timeoutMs: 5_000, maxSolverSubmits: 1 },
      () => solveTurnstile({
        url: 'https://target.example/',
        sitekey: '0x4AAAAAAASiteKey1',
        pollIntervalMs: 5,
      }),
    );
    expect(shortDeadline.ok).toBe(false);
    if (!shortDeadline.ok) {
      expect(shortDeadline.code).toBe('LOCAL_TIMEOUT');
      expect(shortDeadline.skippedReason).toBe('deadline_insufficient');
    }
    expect(submits).toBe(1);
  });

  it('aborts in-flight polling and stops caching results when runtime state is cleared', async () => {
    let polls = 0;
    mockServer = await startHttpServer((req, res) => {
      if (req.url === '/cf_clearance') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errorId: 0, taskId: 'task-clear-abort' }));
        return;
      }
      if (req.url === '/result') {
        polls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'processing' }));
        return;
      }
      res.writeHead(404).end();
    });
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';

    const solvePromise = solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 15,
      maxWaitMs: 5_000,
    });
    const waitUntil = Date.now() + 1_500;
    while (polls < 1 && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(polls).toBeGreaterThanOrEqual(1);

    clearCaptchaSolverRuntimeState();
    const outcome = await solvePromise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.skippedReason).toBe('cancelled');
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    const pollsAfterSettled = polls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(polls).toBe(pollsAfterSettled);
    expect(getCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890')).toBeNull();
  });

  it('enforces production HTTPS with an explicit loopback test exception and validates token binding', () => {
    expect(validateCaptchaSolverBaseUrl('https://solver.example.com', {
      nodeEnv: 'production',
      allowInsecureHttp: false,
    })).toEqual({ ok: true, value: 'https://solver.example.com' });

    const insecureRemote = validateCaptchaSolverBaseUrl('http://solver.example.com', {
      nodeEnv: 'production',
      allowInsecureHttp: false,
    });
    expect(insecureRemote.ok).toBe(false);
    if (!insecureRemote.ok) expect(insecureRemote.code).toBe('INSECURE_BASE_URL');

    const insecureLoopback = validateCaptchaSolverBaseUrl('http://127.0.0.1:8080/', {
      nodeEnv: 'production',
      allowInsecureHttp: false,
    });
    expect(insecureLoopback.ok).toBe(false);

    const loopbackException = validateCaptchaSolverBaseUrl('http://127.0.0.1:8080/', {
      nodeEnv: 'production',
      allowInsecureHttp: true,
    });
    expect(loopbackException).toEqual({ ok: true, value: 'http://127.0.0.1:8080' });

    const nonLoopbackException = validateCaptchaSolverBaseUrl('http://192.168.1.5:8080', {
      nodeEnv: 'production',
      allowInsecureHttp: true,
    });
    expect(nonLoopbackException.ok).toBe(false);

    config.captchaSolverBaseUrl = 'https://a.example.com';
    config.captchaSolverApiToken = 'bound-token';
    config.captchaSolverTokenBoundBaseUrl = 'https://b.example.com';
    expect(isCaptchaSolverTokenBoundToBaseUrl('https://a.example.com')).toBe(false);
    expect(getAuthorizedCaptchaSolverTokenForBaseUrl('https://a.example.com')).toBeNull();
    expect(getAuthorizedCaptchaSolverTokenForBaseUrl('https://b.example.com')).toBe('bound-token');

    config.captchaSolverTokenBoundBaseUrl = 'https://a.example.com';
    expect(isCaptchaSolverTokenBoundToBaseUrl('https://a.example.com')).toBe(true);
    expect(getAuthorizedCaptchaSolverTokenForBaseUrl('https://a.example.com')).toBe('bound-token');
  });

  it('refuses to reuse a saved solver token against a different connectivity test base URL', async () => {
    const recorded: RecordedRequest[] = [];
    mockServer = await startHttpServer((req, res) => {
      recorded.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: {} });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorId: 0, balance: 10, quota_total: 20 }));
    });
    config.captchaSolverBaseUrl = mockServer.baseUrl;
    config.captchaSolverTokenBoundBaseUrl = mockServer.baseUrl;
    config.captchaSolverApiToken = 'solver-secret-token';

    const mismatch = await testCaptchaSolverConnection({
      baseUrl: 'https://untrusted.example.com',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.code).toBe('TOKEN_BASE_URL_MISMATCH');
    expect(recorded).toHaveLength(0);

    const sameTarget = await testCaptchaSolverConnection();
    expect(sameTarget.ok).toBe(true);
    expect(recorded).toHaveLength(1);
  });
});
