import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_CHECKIN_TASK_TIMEOUT_MS = 240_000;
export const DEFAULT_SOLVER_SUBMIT_BUDGET_PER_TASK = 1;

export interface SolverSubmissionBudget {
  maxSubmits: number;
  used: number;
}

export interface ControlPlaneDeadlineScope {
  deadlineMs: number;
  signal: AbortSignal;
  solverBudget: SolverSubmissionBudget;
}

export interface RunWithControlPlaneDeadlineOptions {
  timeoutMs: number;
  timeoutMessage?: string | (() => string);
  maxSolverSubmits?: number;
  parentSignal?: AbortSignal;
}

const deadlineStorage = new AsyncLocalStorage<ControlPlaneDeadlineScope>();

export function getControlPlaneDeadlineScope(): ControlPlaneDeadlineScope | undefined {
  return deadlineStorage.getStore();
}

export function consumeSolverSubmissionBudget(
  scope: ControlPlaneDeadlineScope | undefined = deadlineStorage.getStore(),
): boolean {
  if (!scope) return true;
  if (scope.signal.aborted || Date.now() >= scope.deadlineMs) return false;
  if (scope.solverBudget.used >= scope.solverBudget.maxSubmits) return false;
  scope.solverBudget.used += 1;
  return true;
}

export function createAbortError(message: string, cause?: unknown): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  if (cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = cause;
  }
  return error;
}

export function combineAbortSignals(
  signals: Array<AbortSignal | undefined | null>,
): { signal: AbortSignal; cleanup: () => void } {
  const active = signals.filter((signal): signal is AbortSignal => !!signal);
  if (active.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => {} };
  }
  if (active.length === 1) {
    return { signal: active[0], cleanup: () => {} };
  }

  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };

  for (const source of active) {
    if (source.aborted) {
      abortFrom(source);
      break;
    }
    const listener = () => abortFrom(source);
    source.addEventListener('abort', listener, { once: true });
    cleanups.push(() => source.removeEventListener('abort', listener));
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

export async function runWithControlPlaneDeadline<T>(
  options: RunWithControlPlaneDeadlineOptions,
  fn: (scope: ControlPlaneDeadlineScope) => Promise<T>,
): Promise<T> {
  const outer = deadlineStorage.getStore();
  const requestedTimeoutMs = Math.max(0, Math.trunc(options.timeoutMs));
  const requestedDeadlineMs = Date.now() + requestedTimeoutMs;
  const deadlineMs = Math.min(
    outer?.deadlineMs ?? Number.POSITIVE_INFINITY,
    requestedDeadlineMs,
  );
  const requestedBudget = options.maxSolverSubmits ?? DEFAULT_SOLVER_SUBMIT_BUDGET_PER_TASK;
  const solverBudget: SolverSubmissionBudget = requestedBudget >= 1
    ? outer?.solverBudget ?? { maxSubmits: DEFAULT_SOLVER_SUBMIT_BUDGET_PER_TASK, used: 0 }
    : { maxSubmits: 0, used: 0 };

  const resolveTimeoutMessage = () => (
    typeof options.timeoutMessage === 'function'
      ? options.timeoutMessage()
      : (options.timeoutMessage
        ?? `operation timed out after ${Math.max(1, Math.round(requestedTimeoutMs / 1000))}s`)
  );

  const controller = new AbortController();
  const { signal, cleanup } = combineAbortSignals([controller.signal, options.parentSignal, outer?.signal]);
  const scope: ControlPlaneDeadlineScope = {
    deadlineMs,
    signal,
    solverBudget,
  };
  const abortError = () => controller.signal.aborted
    ? controller.signal.reason
    : createAbortError('Operation cancelled', signal.reason);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const remainingMs = deadlineMs - Date.now();
    if (signal.aborted) throw abortError();
    if (!(remainingMs > 0)) throw createAbortError(resolveTimeoutMessage());
    return await deadlineStorage.run(scope, async () => {
      let onAbort: () => void;
      const cancellation = new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
      timer = setTimeout(() => {
        controller.abort(createAbortError(resolveTimeoutMessage()));
      }, remainingMs);
      const work = Promise.resolve().then(() => {
        if (signal.aborted) throw abortError();
        return fn(scope);
      });
      try {
        return await Promise.race([work, cancellation]);
      } finally {
        signal.removeEventListener('abort', onAbort!);
      }
    });
  } finally {
    if (timer) clearTimeout(timer);
    cleanup();
  }
}
