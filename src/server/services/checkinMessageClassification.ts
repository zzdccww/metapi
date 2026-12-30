const ALREADY_CHECKED_IN_KEYWORDS = [
  'already checked in',
  'already signed',
  'already sign in',
  'already claimed',
  'checkin_already_claimed',
  '今日已签到',
  '今天已签到',
  '今天已经签到',
  '今日已经签到',
  '已经签到',
  '已签到',
  '重复签到',
  '签到过',
  '今日已领',
  '今天已领',
  '今日已经领',
  '今天已经领',
  '已经领取',
  '已领取过',
  '已领过',
  '本轮已领',
  '本周期已领',
  '重复领取',
] as const;

const UNSUPPORTED_CHECKIN_KEYWORDS = [
  'invalid url (post /api/user/checkin)',
  'checkin endpoint not found',
  '签到端点不存在',
  '站点不支持签到',
  'check-in is not supported',
  'checkin is not supported',
  'does not support checkin',
  'not support checkin',
  'checkin_disabled',
  'check-in is disabled',
  'checkin is disabled',
  'check-in disabled',
  'checkin disabled',
  '签到功能未开启',
  '未开启签到',
  '签到未开启',
  '签到已关闭',
  '签到功能已关闭',
] as const;

const MANUAL_TURNSTILE_CONTEXT_KEYWORDS = [
  'token',
  'verify',
  'verification',
  'required',
  'challenge',
  'captcha',
  'check',
  'manual',
  'failed',
  'invalid',
  '校验',
  '验证',
  '失败',
  '无效',
  '缺少',
  '为空',
] as const;

function includesAny(text: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => text.includes(keyword));
}

export function isAlreadyCheckedInMessage(message?: string | null): boolean {
  if (!message) return false;
  const normalized = message.trim().toLowerCase();
  if (!normalized) return false;
  return includesAny(normalized, ALREADY_CHECKED_IN_KEYWORDS);
}

export function isUnsupportedCheckinMessage(message?: string | null): boolean {
  if (!message) return false;
  const normalized = message.trim().toLowerCase();
  if (!normalized) return false;
  return (
    (normalized.includes('http 404') && normalized.includes('/api/user/checkin')) ||
    includesAny(normalized, UNSUPPORTED_CHECKIN_KEYWORDS)
  );
}

export function isManualVerificationRequiredMessage(message?: string | null): boolean {
  if (!message) return false;
  const normalized = message.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.includes('turnstile token 为空') ||
    (normalized.includes('turnstile') && includesAny(normalized, MANUAL_TURNSTILE_CONTEXT_KEYWORDS))
  );
}
