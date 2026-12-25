import { Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { addMinutes, systemClock } from '@/utils/date.js';
import { generateOtp, hashOtp, otpMatches, type OtpBinding } from '../helpers/otp.helper.js';
import type { AuthDependencies, AuthService } from '../interfaces/auth.interface.js';
import { createAuthRepository } from '../repositories/auth.repository.js';

const PURPOSE = 'login' as const;
const HOUR_SECONDS = 3600;

const invalidOrExpired = (): AppError =>
  new AppError('OTP_INVALID', 'The code is invalid or has expired. Request a new code.');

/**
 * Creates the OTP request and verification service enforcing per-number hourly limits, resend
 * cooldowns, SMS failure refunds, and atomic single-use guess counting.
 */
export function createAuthService(deps: AuthDependencies): AuthService {
  const { sms, limiter, config } = deps;
  // Kept referenced while external SMS/WhatsApp delivery is temporarily bypassed below.
  void sms;
  const repository = deps.repository ?? createAuthRepository();
  const clock = deps.clock ?? systemClock;

  function cooldownError(secondsLeft: number): AppError {
    const retryAfterSeconds = Math.max(1, Math.ceil(secondsLeft));
    return new AppError('OTP_LIMIT', 'Please wait before requesting another code.', {
      errors: [{ retryAfterSeconds }],
      retryAfterSeconds,
    });
  }

  function cooldownLeft(lastRequestAt: Date | undefined, now: Date): number {
    if (!lastRequestAt || config.resendSeconds === 0) return 0;
    return Math.max(0, config.resendSeconds - (now.getTime() - lastRequestAt.getTime()) / 1000);
  }

  async function refundHourlySlot(mobile: string): Promise<void> {
    if (!limiter.refund) return;
    await limiter.refund(`otp-send:${mobile}`).catch((refundError: unknown) => {
      getLogger().warn({ err: refundError }, 'Could not refund OTP hourly rate-limit slot');
    });
  }

  return {
    async requestOtp({ mobile, appRole }) {
      const key = { mobile, purpose: PURPOSE, appRole };
      const now = clock.now();

      // 1. Cheap early refusal for an obvious repeat before spending an hourly allowance on it.
      const recent = await repository.findLatestCreatedAt(key);
      const early = cooldownLeft(recent?.createdAt, now);
      if (early > 0) throw cooldownError(early);

      // 2. Hourly limit per number (fails closed when the rate-limiter store is unavailable).
      let allowance;
      try {
        allowance = await limiter.consume(`otp-send:${mobile}`, {
          limit: config.sendLimitPerHour,
          windowSeconds: HOUR_SECONDS,
        });
      } catch (error) {
        getLogger().warn({ err: error }, 'OTP rate limit store unavailable');
        throw new AppError(
          'SERVICE_UNAVAILABLE',
          'Service temporarily unavailable. Please try again shortly.',
          { retryAfterSeconds: 5 },
        );
      }
      if (!allowance.allowed) {
        throw new AppError(
          'OTP_LIMIT',
          'Too many codes were requested for this number. Try again later.',
          {
            errors: [{ retryAfterSeconds: allowance.retryAfterSeconds }],
            retryAfterSeconds: allowance.retryAfterSeconds,
          },
        );
      }

      // 3. Transactionally supersede any prior live OTP and store the new hashed code.
      const recordId = new Types.ObjectId();
      const otp = generateOtp();
      const binding: OtpBinding = {
        mobile,
        purpose: PURPOSE,
        appRole,
        recordId: recordId.toHexString(),
      };
      try {
        await repository.replaceActiveOtpTransactionally({
          key,
          recordId,
          otpHash: hashOtp(config.hashSecret, otp, binding),
          expiresAt: addMinutes(now, config.otpTtlMinutes),
          now,
          assertCooldownCleared(lastCreatedAt) {
            const left = cooldownLeft(lastCreatedAt, now);
            if (left > 0) throw cooldownError(left);
          },
        });
      } catch (error) {
        await refundHourlySlot(mobile);
        if (isDuplicateKeyError(error)) throw cooldownError(config.resendSeconds);
        throw error;
      }

      // 4. TEMPORARY BYPASS: Evolution API WhatsApp OTP sending is currently failing.
      // Commented out so login keeps working until Evolution API is restored; do not delete.
      /*
      // Deliver SMS; remove the stored record and refund the hourly slot if delivery fails.
      try {
        await sms.sendOtp({
          mobile,
          otp,
          purpose: PURPOSE,
          ttlMinutes: config.otpTtlMinutes,
          messageId: recordId.toHexString(),
        });
      } catch (error) {
        await repository.deleteOtpById(recordId).catch((deleteError: unknown) => {
          getLogger().warn({ err: deleteError }, 'Could not remove an OTP that failed to send');
        });
        await refundHourlySlot(mobile);
        throw error;
      }
      */

      getLogger().info({ mobile, appRole }, 'OTP generated (Evolution/SMS delivery bypassed)');
      return {
        expiresInSeconds: config.otpTtlMinutes * 60,
        resendAfterSeconds: config.resendSeconds,
        // TEMPORARY BYPASS: expose generated OTP in send-otp response while Evolution API is down.
        otp,
      };
    },

    async verifyOtp({ mobile, appRole, otp }) {
      const key = { mobile, purpose: PURPOSE, appRole };
      const now = clock.now();

      const record = await repository.findLiveOtpWithHash(key);
      if (!record) throw invalidOrExpired();

      if (record.expiresAt.getTime() <= now.getTime()) {
        await repository.markOtpUsed(record._id, now);
        throw new AppError('OTP_EXPIRED', 'The code has expired. Request a new code.');
      }

      const id = record._id;
      const counted = await repository.incrementAttemptIfLive({
        recordId: id,
        now,
        maxAttempts: config.maxAttempts,
      });
      if (!counted) {
        throw new AppError('OTP_LIMIT', 'Too many incorrect attempts. Request a new code.', {
          retryAfterSeconds: config.resendSeconds,
        });
      }

      const binding: OtpBinding = { mobile, purpose: PURPOSE, appRole, recordId: id.toHexString() };
      if (!otpMatches(config.hashSecret, otp, binding, counted.otpHash)) {
        const remaining = config.maxAttempts - counted.attempts;
        if (remaining <= 0) {
          await repository.markOtpUsed(id, now);
          getLogger().warn({ mobile, appRole }, 'OTP locked after too many wrong attempts');
          throw new AppError('OTP_LIMIT', 'Too many incorrect attempts. Request a new code.', {
            retryAfterSeconds: config.resendSeconds,
          });
        }
        throw new AppError('OTP_INVALID', 'The code is incorrect.', {
          errors: [{ attemptsRemaining: remaining }],
        });
      }

      const modifiedCount = await repository.markOtpUsed(id, now);
      if (modifiedCount !== 1) throw invalidOrExpired();

      getLogger().info({ mobile, appRole }, 'OTP verified');
      return { mobile, appRole };
    },
  };
}
