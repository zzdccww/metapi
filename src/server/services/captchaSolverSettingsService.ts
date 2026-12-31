import { config } from '../config.js';
import { db } from '../db/index.js';
import { upsertSetting } from '../db/upsertSetting.js';
import { clearCaptchaSolverRuntimeState } from './captchaSolverService.js';

const solverKeys = {
  captchaSolverBaseUrl: 'captcha_solver_base_url',
  captchaSolverApiToken: 'captcha_solver_api_token',
  captchaSolverTokenBoundBaseUrl: 'captcha_solver_token_bound_base_url',
  captchaSolverEnabled: 'captcha_solver_enabled',
  captchaSolverTimeoutSec: 'captcha_solver_timeout_sec',
  captchaSolverUseSystemProxy: 'captcha_solver_use_system_proxy',
  captchaSolverAllowAuthenticatedProxy: 'captcha_solver_allow_authenticated_proxy',
} as const;

type SolverField = keyof typeof solverKeys;
type SolverPatch = Partial<Pick<typeof config, SolverField>>;

export async function saveCaptchaSolverSettings(patch: SolverPatch): Promise<void> {
  // Keep token, binding and consent in the same commit. Omitted values can
  // come from the environment and should not be copied into the database.
  const changes = (Object.keys(patch) as SolverField[]).filter((key) => patch[key] !== undefined);
  if (!changes.length) return;
  try {
    await db.transaction(async (tx) => {
      for (const key of changes) await upsertSetting(solverKeys[key], patch[key], tx);
    });
  } catch {
    // Database errors can include the bound parameter values.
    throw new Error('求解器设置保存失败，请检查数据库状态');
  }
  Object.assign(config, Object.fromEntries(changes.map((key) => [key, patch[key]])));
  clearCaptchaSolverRuntimeState();
}
