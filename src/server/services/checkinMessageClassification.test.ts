import { describe, expect, it } from 'vitest';
import {
  isAlreadyCheckedInMessage,
  isManualVerificationRequiredMessage,
  isUnsupportedCheckinMessage,
} from './checkinMessageClassification.js';

describe('checkinMessageClassification', () => {
  it('recognizes already-checked-in and already-claimed phrases across languages', () => {
    expect(isAlreadyCheckedInMessage('Already checked in today')).toBe(true);
    expect(isAlreadyCheckedInMessage('CHECKIN_ALREADY_CLAIMED')).toBe(true);
    expect(isAlreadyCheckedInMessage('already claimed today')).toBe(true);
    expect(isAlreadyCheckedInMessage('本轮已签到')).toBe(true);
    expect(isAlreadyCheckedInMessage('今日已领取')).toBe(true);
    expect(isAlreadyCheckedInMessage('签到成功')).toBe(false);
    expect(isAlreadyCheckedInMessage('')).toBe(false);
    expect(isAlreadyCheckedInMessage(null)).toBe(false);
  });

  it('recognizes unsupported and disabled check-in phrases', () => {
    expect(isUnsupportedCheckinMessage('Check-in is not supported by Sub2API')).toBe(true);
    expect(isUnsupportedCheckinMessage('Check-in is disabled')).toBe(true);
    expect(isUnsupportedCheckinMessage('feature unavailable (CHECKIN_DISABLED)')).toBe(true);
    expect(isUnsupportedCheckinMessage('签到功能未开启')).toBe(true);
    expect(isUnsupportedCheckinMessage('HTTP 404: /api/user/checkin')).toBe(true);
    expect(isUnsupportedCheckinMessage('HTTP 500: upstream error')).toBe(false);
  });

  it('recognizes Turnstile manual verification prompts without matching unrelated text', () => {
    expect(isManualVerificationRequiredMessage('Turnstile token 为空')).toBe(true);
    expect(isManualVerificationRequiredMessage('Turnstile verification required')).toBe(true);
    expect(isManualVerificationRequiredMessage('Invalid turnstile token')).toBe(true);
    expect(isManualVerificationRequiredMessage('站点开启了 Turnstile 校验，需要人工签到')).toBe(true);
    expect(isManualVerificationRequiredMessage('turnstile')).toBe(false);
    expect(isManualVerificationRequiredMessage('HTTP 401: invalid token')).toBe(false);
  });
});
