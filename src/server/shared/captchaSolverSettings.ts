export const DEFAULT_CAPTCHA_SOLVER_BASE_URL = 'https://cloudflare.pigeonw.com';

export type CaptchaSolverBaseUrlValidation =
  | { ok: true; value: string }
  | { ok: false; code: 'INVALID_BASE_URL' | 'INSECURE_BASE_URL'; message: string };

export function isLoopbackCaptchaSolverHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

// The caller decides whether an omitted value selects the default. A binding
// or a saved setting must never acquire an implicit destination.
export function parseCaptchaSolverBaseUrl(
  input: unknown,
  policy: { nodeEnv: string; captchaSolverAllowInsecureHttp: boolean },
): CaptchaSolverBaseUrlValidation {
  const invalid = {
    ok: false,
    code: 'INVALID_BASE_URL',
    message: '请填写有效的 HTTP(S) 求解器地址，不能包含用户名、密码、查询参数或片段',
  } as const;
  if (typeof input !== 'string' || !input.trim()) return invalid;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return invalid;
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.username || url.password || url.href.includes('?') || url.href.includes('#')
  ) return invalid;
  if (
    policy.nodeEnv === 'production' && url.protocol === 'http:'
    && !(policy.captchaSolverAllowInsecureHttp && isLoopbackCaptchaSolverHost(url.hostname))
  ) {
    return {
      ok: false,
      code: 'INSECURE_BASE_URL',
      message: '生产环境要求求解器 API 使用 HTTPS（本地回环测试需显式设置 CAPTCHA_SOLVER_ALLOW_INSECURE_HTTP=true）',
    };
  }
  return { ok: true, value: url.href.replace(/\/+$/, '') };
}
