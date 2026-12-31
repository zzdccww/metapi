import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

type DbModule = typeof import('../db/index.js');
type ConfigModule = typeof import('../config.js');
type ServiceModule = typeof import('./factoryResetService.js');
type SolverModule = typeof import('./captchaSolverService.js');

const CAPTCHA_SOLVER_ENV_KEYS = [
  'CAPTCHA_SOLVER_ENABLED',
  'CAPTCHA_SOLVER_BASE_URL',
  'CAPTCHA_SOLVER_API_TOKEN',
  'CAPTCHA_SOLVER_TIMEOUT_SEC',
  'CAPTCHA_SOLVER_USE_SYSTEM_PROXY',
  'CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY',
  'CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP',
] as const;

describe('factoryResetService', () => {
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let config: ConfigModule['config'];
  let performFactoryReset: ServiceModule['performFactoryReset'];
  let solverService: SolverModule;
  let dataDir = '';
  const originalCaptchaEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-factory-reset-service-'));
    process.env.DATA_DIR = dataDir;
    for (const key of CAPTCHA_SOLVER_ENV_KEYS) {
      originalCaptchaEnv.set(key, process.env[key]);
      delete process.env[key];
    }

    await import('../db/migrate.js');
    const dbModule = await import('../db/index.js');
    const configModule = await import('../config.js');
    const serviceModule = await import('./factoryResetService.js');
    const solverModule = await import('./captchaSolverService.js');

    db = dbModule.db;
    schema = dbModule.schema;
    config = configModule.config;
    performFactoryReset = serviceModule.performFactoryReset;
    solverService = solverModule;
  });

  beforeEach(async () => {
    for (const key of CAPTCHA_SOLVER_ENV_KEYS) {
      delete process.env[key];
    }
    solverService.clearCaptchaSolverRuntimeState();
    await db.delete(schema.routeChannels).run();
    await db.delete(schema.tokenModelAvailability).run();
    await db.delete(schema.modelAvailability).run();
    await db.delete(schema.proxyLogs).run();
    await db.delete(schema.proxyVideoTasks).run();
    await db.delete(schema.checkinLogs).run();
    await db.delete(schema.accountTokens).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.tokenRoutes).run();
    await db.delete(schema.sites).run();
    await db.delete(schema.downstreamApiKeys).run();
    await db.delete(schema.events).run();
    await db.delete(schema.settings).run();

    config.authToken = 'external-reset-token';
    config.dbType = 'postgres';
    config.dbUrl = 'postgres://user:pass@127.0.0.1:5432/metapi';
    config.dbSsl = true;
  });

  afterAll(() => {
    delete process.env.DATA_DIR;
    for (const key of CAPTCHA_SOLVER_ENV_KEYS) {
      const original = originalCaptchaEnv.get(key);
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
  });

  it('clears current active data while preserving external runtime connectivity', async () => {
    await db.insert(schema.sites).values({
      name: 'External Runtime Site',
      url: 'https://external.example.com',
      platform: 'new-api',
    }).run();
    await db.insert(schema.settings).values([
      { key: 'auth_token', value: JSON.stringify('external-reset-token') },
      { key: 'db_type', value: JSON.stringify('postgres') },
      { key: 'db_url', value: JSON.stringify('postgres://user:pass@127.0.0.1:5432/metapi') },
      { key: 'db_ssl', value: JSON.stringify(true) },
    ]).run();

    const switchRuntimeDatabase = vi.fn(async () => undefined);
    const runSqliteMigrations = vi.fn(() => undefined);
    const ensureDefaultSitesSeeded = vi.fn(async () => ({
      seeded: 0,
      alreadyMarked: false,
      hadExistingSites: false,
    }));

    await performFactoryReset({
      switchRuntimeDatabase,
      runSqliteMigrations,
      ensureDefaultSitesSeeded,
    });

    expect(switchRuntimeDatabase).toHaveBeenCalledWith('postgres', 'postgres://user:pass@127.0.0.1:5432/metapi', true);
    expect(runSqliteMigrations).not.toHaveBeenCalled();
    expect(ensureDefaultSitesSeeded).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.sites).all()).toHaveLength(0);
    expect(await db.select().from(schema.settings).all()).toEqual([
      { key: 'auth_token', value: JSON.stringify('external-reset-token') },
      { key: 'proxy_token', value: JSON.stringify('change-me-proxy-sk-token') },
      { key: 'system_proxy_url', value: JSON.stringify('') },
      { key: 'db_type', value: JSON.stringify('postgres') },
      { key: 'db_url', value: JSON.stringify('postgres://user:pass@127.0.0.1:5432/metapi') },
      { key: 'db_ssl', value: JSON.stringify(true) },
    ]);
  });

  it('resets captcha solver settings to disabled defaults and clears runtime state when env vars are unset', async () => {
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = 'https://custom-solver.example.com';
    config.captchaSolverApiToken = 'test-token-1234';
    config.captchaSolverTokenBoundBaseUrl = 'https://custom-solver.example.com';
    config.captchaSolverTimeoutSec = 150;
    config.captchaSolverUseSystemProxy = true;
    config.captchaSolverAllowAuthenticatedProxy = true;
    config.captchaSolverAllowInsecureHttp = true;

    await db.insert(schema.settings).values([
      { key: 'captcha_solver_enabled', value: JSON.stringify(true) },
      { key: 'captcha_solver_base_url', value: JSON.stringify('https://custom-solver.example.com') },
      { key: 'captcha_solver_api_token', value: JSON.stringify('test-token-1234') },
      { key: 'captcha_solver_token_bound_base_url', value: JSON.stringify('https://custom-solver.example.com') },
      { key: 'captcha_solver_timeout_sec', value: JSON.stringify(150) },
      { key: 'captcha_solver_use_system_proxy', value: JSON.stringify(true) },
      { key: 'captcha_solver_allow_authenticated_proxy', value: JSON.stringify(true) },
    ]).run();

    solverService.storeCachedCfClearance('https://target.example.com/api', {
      cfClearance: 'reset-me',
      userAgent: 'Mozilla/5.0 Reset UA',
      proxyUrl: 'http://127.0.0.1:7890',
      solvedAtMs: Date.now(),
    });
    expect(solverService.getCachedCfClearance('https://target.example.com', 'http://127.0.0.1:7890')).not.toBeNull();

    const switchRuntimeDatabase = vi.fn(async () => undefined);
    const runSqliteMigrations = vi.fn(() => undefined);
    const ensureDefaultSitesSeeded = vi.fn(async () => ({
      seeded: 0,
      alreadyMarked: false,
      hadExistingSites: false,
    }));

    await performFactoryReset({
      switchRuntimeDatabase,
      runSqliteMigrations,
      ensureDefaultSitesSeeded,
    });

    expect(config.captchaSolverEnabled).toBe(false);
    expect(config.captchaSolverBaseUrl).toBe('https://cloudflare.pigeonw.com');
    expect(config.captchaSolverApiToken).toBe('');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('');
    expect(config.captchaSolverTimeoutSec).toBe(60);
    expect(config.captchaSolverUseSystemProxy).toBe(false);
    expect(config.captchaSolverAllowAuthenticatedProxy).toBe(false);
    expect(config.captchaSolverAllowInsecureHttp).toBe(false);

    expect(solverService.getCachedCfClearance('https://target.example.com', 'http://127.0.0.1:7890')).toBeNull();
    const settingsRows = await db.select().from(schema.settings).all();
    expect(settingsRows.some((row) => row.key.startsWith('captcha_solver_'))).toBe(false);
  });

  it('restores captcha solver settings from environment baseline when env vars are configured', async () => {
    process.env.CAPTCHA_SOLVER_ENABLED = 'true';
    process.env.CAPTCHA_SOLVER_BASE_URL = 'https://env-solver.example.com/';
    process.env.CAPTCHA_SOLVER_API_TOKEN = 'env-solver-token-1234567890';
    process.env.CAPTCHA_SOLVER_TIMEOUT_SEC = '120';
    process.env.CAPTCHA_SOLVER_USE_SYSTEM_PROXY = 'true';
    process.env.CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY = 'true';

    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://db-solver.example.com';
    config.captchaSolverApiToken = 'db-solver-token';
    config.captchaSolverTokenBoundBaseUrl = 'https://db-solver.example.com';
    config.captchaSolverTimeoutSec = 30;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;

    await db.insert(schema.settings).values([
      { key: 'captcha_solver_enabled', value: JSON.stringify(false) },
      { key: 'captcha_solver_base_url', value: JSON.stringify('https://db-solver.example.com') },
    ]).run();

    const switchRuntimeDatabase = vi.fn(async () => undefined);
    const runSqliteMigrations = vi.fn(() => undefined);
    const ensureDefaultSitesSeeded = vi.fn(async () => ({
      seeded: 0,
      alreadyMarked: false,
      hadExistingSites: false,
    }));

    await performFactoryReset({
      switchRuntimeDatabase,
      runSqliteMigrations,
      ensureDefaultSitesSeeded,
    });

    expect(config.captchaSolverEnabled).toBe(true);
    expect(config.captchaSolverBaseUrl).toBe('https://env-solver.example.com');
    expect(config.captchaSolverApiToken).toBe('env-solver-token-1234567890');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('https://env-solver.example.com');
    expect(config.captchaSolverTimeoutSec).toBe(120);
    expect(config.captchaSolverUseSystemProxy).toBe(true);
    expect(config.captchaSolverAllowAuthenticatedProxy).toBe(true);

    const settingsRows = await db.select().from(schema.settings).all();
    expect(settingsRows.some((row) => row.key.startsWith('captcha_solver_'))).toBe(false);
  });
});
