import { afterEach, describe, expect, it, vi } from 'vitest';
import { consumeSolverSubmissionBudget, runWithControlPlaneDeadline } from './controlPlaneDeadline.js';

describe('control-plane deadlines', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('never expands a zero budget in a nested scope or charges a blocked child to its parent', async () => {
    await runWithControlPlaneDeadline({ timeoutMs: 5000, maxSolverSubmits: 5 }, async () => {
      await runWithControlPlaneDeadline({ timeoutMs: 5000, maxSolverSubmits: 0 }, async () => {
        expect(consumeSolverSubmissionBudget()).toBe(false);
        await runWithControlPlaneDeadline({ timeoutMs: 10000 }, async () => {
          expect(consumeSolverSubmissionBudget()).toBe(false);
        });
      });
      expect(consumeSolverSubmissionBudget()).toBe(true);
      expect(consumeSolverSubmissionBudget()).toBe(false);
    });
  });

  it('rejects on parent cancellation without waiting for uncooperative work', async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const pending = runWithControlPlaneDeadline(
      { timeoutMs: 10000, parentSignal: parent.signal },
      async () => new Promise<never>(() => {}),
    );
    await Promise.resolve();
    parent.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'Operation cancelled' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start queued work after cancellation and preserves deadline errors', async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const work = vi.fn(async () => undefined);
    const pending = runWithControlPlaneDeadline({ timeoutMs: 5000, parentSignal: parent.signal }, work);
    parent.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(work).not.toHaveBeenCalled();
    const expired = runWithControlPlaneDeadline(
      { timeoutMs: 10, timeoutMessage: 'Deadline expired' },
      async () => new Promise<never>(() => {}),
    );
    const assertion = expect(expired).rejects.toThrow('Deadline expired');
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
});
