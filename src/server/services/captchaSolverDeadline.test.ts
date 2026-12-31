import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('undici', () => ({
  fetch: (...args: unknown[]) => fetchMock(...args),
}));

import { config } from '../config.js';
import {
  clearCaptchaSolverRuntimeState,
  getCachedCfClearance,
  solveCfClearance,
} from './captchaSolverService.js';

function jsonResponse(payload: unknown) {
  return {
    status: 200,
    ok: true,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(payload),
  };
}

describe('captchaSolverService end-to-end deadline and cancellation', () => {
  const originalConfig = {
    enabled: config.captchaSolverEnabled,
    baseUrl: config.captchaSolverBaseUrl,
    token: config.captchaSolverApiToken,
    boundBaseUrl: config.captchaSolverTokenBoundBaseUrl,
    timeoutSec: config.captchaSolverTimeoutSec,
    useSystemProxy: config.captchaSolverUseSystemProxy,
    allowAuthenticatedProxy: config.captchaSolverAllowAuthenticatedProxy,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    clearCaptchaSolverRuntimeState();
    fetchMock.mockReset();
    config.captchaSolverEnabled = true;
    config.captchaSolverBaseUrl = 'https://solver.example.com';
    config.captchaSolverTokenBoundBaseUrl = 'https://solver.example.com';
    config.captchaSolverApiToken = 'deadline-test-token';
    config.captchaSolverTimeoutSec = 10;
    config.captchaSolverUseSystemProxy = false;
    config.captchaSolverAllowAuthenticatedProxy = false;
  });

  afterEach(() => {
    clearCaptchaSolverRuntimeState();
    config.captchaSolverEnabled = originalConfig.enabled;
    config.captchaSolverBaseUrl = originalConfig.baseUrl;
    config.captchaSolverApiToken = originalConfig.token;
    config.captchaSolverTokenBoundBaseUrl = originalConfig.boundBaseUrl;
    config.captchaSolverTimeoutSec = originalConfig.timeoutSec;
    config.captchaSolverUseSystemProxy = originalConfig.useSystemProxy;
    config.captchaSolverAllowAuthenticatedProxy = originalConfig.allowAuthenticatedProxy;
    vi.useRealTimers();
  });

  it('stops polling and reports LOCAL_TIMEOUT when the caller deadline expires after submission', async () => {
    let resultCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/cf_clearance')) {
        return jsonResponse({ errorId: 0, taskId: 'task-deadline' });
      }
      if (url.endsWith('/result')) {
        resultCalls += 1;
        return jsonResponse({ status: 'processing' });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const solvePromise = solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 1_000,
      deadlineMs: Date.now() + 10_500,
    });

    await vi.advanceTimersByTimeAsync(10_500);
    const outcome = await solvePromise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('LOCAL_TIMEOUT');
      expect(outcome.skippedReason).toBe('deadline_insufficient');
    }

    const submits = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/cf_clearance'));
    expect(submits).toHaveLength(1);
    expect(resultCalls).toBeGreaterThan(0);
    expect(resultCalls).toBeLessThanOrEqual(11);

    const callsAtSettle = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock.mock.calls.length).toBe(callsAtSettle);
    expect(getCachedCfClearance('https://target.example/api', 'http://127.0.0.1:7890')).toBeNull();
  });

  it('cancels an in-flight solve via the caller AbortSignal without further polling', async () => {
    let resultCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/cf_clearance')) {
        return jsonResponse({ errorId: 0, taskId: 'task-abort' });
      }
      if (url.endsWith('/result')) {
        resultCalls += 1;
        return jsonResponse({ status: 'processing' });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const controller = new AbortController();
    const solvePromise = solveCfClearance({
      url: 'https://target.example/api',
      proxyUrl: 'http://127.0.0.1:7890',
      pollIntervalMs: 1_000,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(resultCalls).toBeGreaterThanOrEqual(1);
    controller.abort();

    const outcome = await solvePromise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.skippedReason).toBe('cancelled');
    }

    const callsAtSettle = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock.mock.calls.length).toBe(callsAtSettle);
  });
});
