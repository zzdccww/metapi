import { afterEach, describe, expect, it } from 'vitest';

import { buildConfig, config } from './config.js';
import { applyRuntimeSettings } from './runtimeSettingsHydration.js';
import { assertSafeAdminCredentials, DEFAULT_ADMIN_TOKEN } from './shared/adminCredentials.js';

const originalConfig = structuredClone(config);

afterEach(() => {
  Object.assign(config, structuredClone(originalConfig));
});

describe('applyRuntimeSettings', () => {
  it.each([
    'http://solver.example.com',
    'https://solver.example.com/?key=private',
    'https://user@solver.example.com/',
    'https://solver.example.com/#fragment',
    'invalid',
  ])('does not bind credentials to a fallback when an explicit solver URL is rejected (%s)', (url) => {
    const baseline = buildConfig({
      NODE_ENV: 'production',
      CAPTCHA_SOLVER_BASE_URL: url,
      CAPTCHA_SOLVER_ENABLED: 'true',
      CAPTCHA_SOLVER_API_TOKEN: 'local-test-value',
      CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY: 'true',
    });
    expect(baseline).toMatchObject({
      captchaSolverBaseUrl: 'https://cloudflare.pigeonw.com',
      captchaSolverEnabled: false,
      captchaSolverApiToken: '',
      captchaSolverTokenBoundBaseUrl: '',
      captchaSolverAllowAuthenticatedProxy: false,
    });
    Object.assign(config, baseline);
    applyRuntimeSettings(new Map([
      ['captcha_solver_base_url', JSON.stringify(url)],
      ['captcha_solver_api_token', JSON.stringify('legacy-value')],
      ['captcha_solver_enabled', 'true'],
      ['captcha_solver_allow_authenticated_proxy', 'true'],
    ]));
    expect(config).toMatchObject({
      captchaSolverBaseUrl: baseline.captchaSolverBaseUrl,
      captchaSolverEnabled: false,
      captchaSolverApiToken: '',
      captchaSolverTokenBoundBaseUrl: '',
      captchaSolverAllowAuthenticatedProxy: false,
    });
  });

  it('clears stale environment bindings when the saved solver destination differs', () => {
    Object.assign(config, buildConfig({
      CAPTCHA_SOLVER_API_TOKEN: 'local-test-value',
      CAPTCHA_SOLVER_ENABLED: 'true',
      CAPTCHA_SOLVER_ALLOW_AUTHENTICATED_PROXY: 'true',
    }));
    applyRuntimeSettings(new Map([
      ['captcha_solver_base_url', JSON.stringify('https://other.example.com')],
    ]));
    expect(config).toMatchObject({
      captchaSolverEnabled: false,
      captchaSolverApiToken: '',
      captchaSolverTokenBoundBaseUrl: '',
      captchaSolverAllowAuthenticatedProxy: false,
    });
  });

  it('validates effective saved credentials after hydration instead of requiring AUTH_TOKEN', () => {
    Object.assign(config, { authToken: DEFAULT_ADMIN_TOKEN, nodeEnv: 'production', isDesktop: false, listenHost: '0.0.0.0' });
    expect(() => assertSafeAdminCredentials(config)).toThrow('non-default');
    applyRuntimeSettings(new Map([['auth_token', JSON.stringify('persisted-private-token')]]));
    expect(() => assertSafeAdminCredentials(config)).not.toThrow();
    for (const savedToken of ['', '   ']) {
      applyRuntimeSettings(new Map([['auth_token', JSON.stringify(savedToken)]]));
      expect(() => assertSafeAdminCredentials(config)).toThrow('blank');
    }
  });
  it('hydrates persisted runtime settings that should survive restarts', () => {
    config.disableCrossProtocolFallback = false;
    config.responsesCompactFallbackToResponsesEnabled = false;
    config.webhookEnabled = true;
    config.barkEnabled = true;
    config.serverChanEnabled = true;
    config.globalAllowedModels = [];

    applyRuntimeSettings(new Map([
      ['disable_cross_protocol_fallback', JSON.stringify(true)],
      ['responses_compact_fallback_to_responses_enabled', JSON.stringify(true)],
      ['webhook_enabled', JSON.stringify(false)],
      ['bark_enabled', JSON.stringify(false)],
      ['serverchan_enabled', JSON.stringify(false)],
      ['global_allowed_models', JSON.stringify(['gpt-5.4', ' claude-3.7-sonnet '])],
    ]));

    expect(config.disableCrossProtocolFallback).toBe(true);
    expect(config.responsesCompactFallbackToResponsesEnabled).toBe(true);
    expect(config.webhookEnabled).toBe(false);
    expect(config.barkEnabled).toBe(false);
    expect(config.serverChanEnabled).toBe(false);
    expect(config.globalAllowedModels).toEqual(['gpt-5.4', 'claude-3.7-sonnet']);
  });

  it('normalizes smtpPort to a positive integer during hydration', () => {
    config.smtpPort = 587;

    applyRuntimeSettings(new Map([
      ['smtp_port', JSON.stringify(587.9)],
    ]));

    expect(config.smtpPort).toBe(587);
  });

  it('hydrates legacy double-encoded global model allowlist values', () => {
    config.globalAllowedModels = [];

    applyRuntimeSettings(new Map([
      ['global_allowed_models', JSON.stringify(JSON.stringify(['model-alpha', ' model-beta ', 'model-gamma']))],
    ]));

    expect(config.globalAllowedModels).toEqual(['model-alpha', 'model-beta', 'model-gamma']);
  });
  it('hydrates valid captcha solver settings and binds legacy unbound tokens to the stored base URL', () => {
    config.nodeEnv = 'test';
    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://cloudflare.pigeonw.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTokenBoundBaseUrl = '';
    config.captchaSolverTimeoutSec = 60;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;

    applyRuntimeSettings(new Map([
      ['captcha_solver_enabled', JSON.stringify(true)],
      ['captcha_solver_base_url', JSON.stringify('https://solver.example.com/')],
      ['captcha_solver_api_token', JSON.stringify('solver-token-123')],
      ['captcha_solver_timeout_sec', JSON.stringify(120)],
      ['captcha_solver_use_system_proxy', JSON.stringify(true)],
      ['captcha_solver_allow_authenticated_proxy', JSON.stringify(true)],
    ]));

    expect(config.captchaSolverEnabled).toBe(true);
    expect(config.captchaSolverBaseUrl).toBe('https://solver.example.com');
    expect(config.captchaSolverApiToken).toBe('solver-token-123');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('https://solver.example.com');
    expect(config.captchaSolverTimeoutSec).toBe(120);
    expect(config.captchaSolverUseSystemProxy).toBe(true);
    expect(config.captchaSolverAllowAuthenticatedProxy).toBe(true);

    // Legacy rows without a bound URL bind to the stored base URL on hydration.
    config.captchaSolverEnabled = false;
    config.captchaSolverBaseUrl = 'https://cloudflare.pigeonw.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTokenBoundBaseUrl = '';
    applyRuntimeSettings(new Map([
      ['captcha_solver_enabled', JSON.stringify(true)],
      ['captcha_solver_base_url', JSON.stringify('https://legacy.example.com/')],
      ['captcha_solver_api_token', JSON.stringify('legacy-token')],
    ]));
    expect(config.captchaSolverBaseUrl).toBe('https://legacy.example.com');
    expect(config.captchaSolverApiToken).toBe('legacy-token');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('https://legacy.example.com');
    expect(config.captchaSolverEnabled).toBe(true);
  });

  it('ignores invalid or non-integer captcha solver timeouts during hydration', () => {
    config.captchaSolverTimeoutSec = 60;

    for (const invalid of [60.5, 9, 181, 0, -10, 'abc', null]) {
      applyRuntimeSettings(new Map([
        ['captcha_solver_timeout_sec', JSON.stringify(invalid)],
      ]));
      expect(config.captchaSolverTimeoutSec).toBe(60);
    }
  });

  it('rejects insecure captcha solver base URLs in production and clears mismatched token bindings', () => {
    config.nodeEnv = 'production';
    config.captchaSolverAllowInsecureHttp = false;
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = 'https://default-solver.example.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTokenBoundBaseUrl = '';

    applyRuntimeSettings(new Map([
      ['captcha_solver_base_url', JSON.stringify('http://remote-solver.example.com')],
    ]));
    expect(config.captchaSolverBaseUrl).toBe('https://default-solver.example.com');
    expect(config.captchaSolverEnabled).toBe(false);

    config.captchaSolverAllowInsecureHttp = true;
    applyRuntimeSettings(new Map([
      ['captcha_solver_base_url', JSON.stringify('http://127.0.0.1:9999')],
    ]));
    expect(config.captchaSolverBaseUrl).toBe('http://127.0.0.1:9999');

    config.nodeEnv = 'test';
    config.captchaSolverAllowInsecureHttp = false;
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = 'https://solver-b.example.com';
    config.captchaSolverApiToken = '';
    config.captchaSolverTokenBoundBaseUrl = '';
    applyRuntimeSettings(new Map([
      ['captcha_solver_base_url', JSON.stringify('https://solver-b.example.com')],
      ['captcha_solver_api_token', JSON.stringify('stored-token')],
      ['captcha_solver_token_bound_base_url', JSON.stringify('https://solver-a.example.com')],
    ]));
    expect(config.captchaSolverApiToken).toBe('');
    expect(config.captchaSolverTokenBoundBaseUrl).toBe('');
    expect(config.captchaSolverEnabled).toBe(false);
  });
});
