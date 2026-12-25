import { jest } from '@jest/globals';
import type { Types } from 'mongoose';
import {
  createAuthService,
  type AuthRepository,
  type OtpVerificationRecord,
} from '@/modules/auth/index.js';
import { InMemoryRateLimiter } from '@/services/rate-limiter.js';
import type { SmsProvider } from '@/services/sms/sms-provider.js';

function createMemoryAuthRepository(): AuthRepository {
  let latest: (OtpVerificationRecord & { _id: Types.ObjectId; createdAt: Date }) | null = null;

  return {
    findLatestCreatedAt() {
      return Promise.resolve(latest ? { createdAt: latest.createdAt } : null);
    },
    replaceActiveOtpTransactionally(input) {
      input.assertCooldownCleared(latest?.createdAt);
      latest = {
        _id: input.recordId,
        mobile: input.key.mobile,
        purpose: input.key.purpose,
        appRole: input.key.appRole,
        otpHash: input.otpHash,
        expiresAt: input.expiresAt,
        attempts: 0,
        isUsed: false,
        createdAt: input.now,
      };
      return Promise.resolve();
    },
    deleteOtpById(recordId) {
      if (latest && latest._id.equals(recordId)) latest = null;
      return Promise.resolve();
    },
    findLiveOtpWithHash(key) {
      if (
        !latest ||
        latest.isUsed ||
        latest.mobile !== key.mobile ||
        latest.appRole !== key.appRole
      ) {
        return Promise.resolve(null);
      }
      return Promise.resolve(latest);
    },
    markOtpUsed(recordId, usedAt) {
      if (latest && latest._id.equals(recordId)) {
        latest.isUsed = true;
        latest.usedAt = usedAt;
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    },
    incrementAttemptIfLive(input) {
      if (!latest || !latest._id.equals(input.recordId) || latest.isUsed) {
        return Promise.resolve(null);
      }
      latest.attempts += 1;
      return Promise.resolve(latest);
    },
  };
}

describe('temporary OTP send bypass', () => {
  it('bypasses external SMS/Evolution API send and returns the generated OTP in response', async () => {
    const sendOtp = jest.fn<SmsProvider['sendOtp']>(() =>
      Promise.reject(new Error('Evolution API down')),
    );
    const sms: SmsProvider = { name: 'evolution', sendOtp };
    const auth = createAuthService({
      sms,
      limiter: new InMemoryRateLimiter(),
      repository: createMemoryAuthRepository(),
      config: {
        otpTtlMinutes: 5,
        maxAttempts: 3,
        resendSeconds: 30,
        sendLimitPerHour: 5,
        hashSecret: 'test-otp-hash-secret-0123456789abcdef',
      },
    });

    const sent = await auth.requestOtp({ mobile: '+919876543210', appRole: 'passenger' });

    expect(sendOtp).not.toHaveBeenCalled();
    expect(sent.expiresInSeconds).toBe(300);
    expect(sent.resendAfterSeconds).toBe(30);
    expect(sent.otp).toMatch(/^\d{6}$/);

    const verified = await auth.verifyOtp({
      mobile: '+919876543210',
      appRole: 'passenger',
      otp: sent.otp!,
    });
    expect(verified).toEqual({ mobile: '+919876543210', appRole: 'passenger' });
  });
});
