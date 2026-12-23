import { Types } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { RateLimiter } from '../../services/rate-limiter.js';
import type { SmsProvider } from '../../services/sms/sms-provider.js';
import type { UserRole } from '../../types/enums.js';
import { addMinutes, systemClock, type Clock } from '../../utils/date.js';
import { OtpVerificationModel } from './auth.model.js';
import { generateOtp, hashOtp, otpMatches, type OtpBinding } from './otp.js';

/**
 * Login by one-time password.
 *
 * Request: a 6-digit code is generated, stored only as a keyed hash (see otp.ts), and sent by SMS.
 * - One live code per number and role. A new code replaces the old one.
 * - Resend cooldown: a new code cannot be requested within OTP_RESEND_SECONDS of the previous request.
 * - Hourly limit: at most OTP_SEND_LIMIT_PER_HOUR codes per number, counted in a store shared by all instances.
 * - If the SMS cannot be delivered the stored code is removed and the hourly slot is refunded, so failed
 *   sends do not consume the user's hourly allowance.
 *
 * Verify: a code is valid for OTP_TTL_MIN minutes, allows OTP_MAX_ATTEMPTS guesses in total, and works once.
 * Guesses are counted with an atomic conditional update, so parallel requests cannot exceed the limit, and
 * two requests carrying the right code cannot both succeed.
 */

const PURPOSE = 'login' as const;
const DUPLICATE_KEY = 11000;
const HOUR_SECONDS = 3600;

export interface AuthConfig {
  otpTtlMinutes: number;
  maxAttempts: number;
  resendSeconds: number;
  sendLimitPerHour: number;
  hashSecret: string;
}

export interface AuthDependencies {
  sms: SmsProvider;
  limiter: RateLimiter;
  config: AuthConfig;
  clock?: Clock;
}

export interface OtpRequestResult {
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

export interface OtpVerification {
  mobile: string;
  appRole: UserRole;
}

export interface AuthService {
  requestOtp(input: { mobile: string; appRole: UserRole }): Promise<OtpRequestResult>;
  verifyOtp(input: { mobile: string; appRole: UserRole; otp: string }): Promise<OtpVerification>;
}

const invalidOrExpired = (): AppError =>
  new AppError('OTP_INVALID', 'The code is invalid or has expired. Request a new code.');

export function createAuthService(deps: AuthDependencies): AuthService {
  const { sms, limiter, config } = deps;
  const clock = deps.clock ?? systemClock;

  function cooldownError(secondsLeft: number): AppError {
    const retryAfterSeconds = Math.max(1, Math.ceil(secondsLeft));
    return new AppError('OTP_LIMIT', 'Please wait before requesting another code.', {
      errors: [{ retryAfterSeconds }],
      retryAfterSeconds,
    });
  }

  /** Seconds left in the resend cooldown, or 0 when a new code may be requested. */
  function cooldownLeft(lastRequestAt: Date | undefined, now: Date): number {
    if (!lastRequestAt || config.resendSeconds === 0) return 0;
    return Math.max(0, config.resendSeconds - (now.getTime() - lastRequestAt.getTime()) / 1000);
  }

  /** Returns an hourly OTP allowance slot when storage or SMS delivery fails (best-effort). */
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

      // 1. Cheap early refusal for an obvious repeat, before spending an hourly allowance on it.
      const recent = await OtpVerificationModel.findOne(key)
        .sort({ createdAt: -1 })
        .select('createdAt')
        .lean();
      const early = cooldownLeft(recent?.createdAt, now);
      if (early > 0) throw cooldownError(early);

      // 2. Hourly limit per number. Fails closed: SMS costs money, so a broken counter must not mean "unlimited".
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
          {
            retryAfterSeconds: 5,
          },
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

      // 3. Store the new code, replacing the old one. The unique index on live codes settles races.
      const recordId = new Types.ObjectId();
      const otp = generateOtp();
      const binding: OtpBinding = {
        mobile,
        purpose: PURPOSE,
        appRole,
        recordId: recordId.toHexString(),
      };
      try {
        await inTransaction(async (session) => {
          const latest = await OtpVerificationModel.findOne(key)
            .sort({ createdAt: -1 })
            .select('createdAt')
            .session(session)
            .lean();
          const left = cooldownLeft(latest?.createdAt, now);
          if (left > 0) throw cooldownError(left);

          await OtpVerificationModel.updateMany(
            { ...key, isUsed: false },
            { $set: { isUsed: true, usedAt: now } },
            { session },
          );
          await OtpVerificationModel.create(
            [
              {
                _id: recordId,
                ...key,
                otpHash: hashOtp(config.hashSecret, otp, binding),
                expiresAt: addMinutes(now, config.otpTtlMinutes),
                attempts: 0,
                isUsed: false,
                createdAt: now,
              },
            ],
            { session },
          );
        });
      } catch (error) {
        // The code was never stored or sent, so return the reserved hourly slot.
        await refundHourlySlot(mobile);
        // Another request stored a code at the same moment: treat it as the cooldown.
        if ((error as { code?: number }).code === DUPLICATE_KEY)
          throw cooldownError(config.resendSeconds);
        throw error;
      }

      // 4. Send it. If delivery fails, remove the code AND refund the hourly slot so failed sends
      //    never lock the user out of their hourly allowance.
      try {
        await sms.sendOtp({
          mobile,
          otp,
          purpose: PURPOSE,
          ttlMinutes: config.otpTtlMinutes,
          messageId: recordId.toHexString(),
        });
      } catch (error) {
        await OtpVerificationModel.deleteOne({ _id: recordId }).catch((deleteError: unknown) => {
          getLogger().warn({ err: deleteError }, 'Could not remove an OTP that failed to send');
        });
        await refundHourlySlot(mobile);
        throw error;
      }

      getLogger().info({ mobile, appRole }, 'OTP sent');
      return {
        expiresInSeconds: config.otpTtlMinutes * 60,
        resendAfterSeconds: config.resendSeconds,
      };
    },

    async verifyOtp({ mobile, appRole, otp }) {
      const key = { mobile, purpose: PURPOSE, appRole };
      const now = clock.now();

      // The live code for this number and role, if any.
      const record = await OtpVerificationModel.findOne({ ...key, isUsed: false })
        .select('+otpHash')
        .lean();
      if (!record) throw invalidOrExpired();

      if (record.expiresAt.getTime() <= now.getTime()) {
        await OtpVerificationModel.updateOne(
          { _id: (record as { _id: unknown })._id, isUsed: false },
          { $set: { isUsed: true, usedAt: now } },
        );
        throw new AppError('OTP_EXPIRED', 'The code has expired. Request a new code.');
      }

      // Count this guess first, atomically. Only a record that is still live and under the limit is counted,
      // so parallel guesses can never add up to more than OTP_MAX_ATTEMPTS.
      const id = (record as { _id: Types.ObjectId })._id;
      const counted = await OtpVerificationModel.findOneAndUpdate(
        { _id: id, isUsed: false, expiresAt: { $gt: now }, attempts: { $lt: config.maxAttempts } },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' },
      )
        .select('+otpHash')
        .lean();
      if (!counted) {
        throw new AppError('OTP_LIMIT', 'Too many incorrect attempts. Request a new code.', {
          retryAfterSeconds: config.resendSeconds,
        });
      }

      const binding: OtpBinding = { mobile, purpose: PURPOSE, appRole, recordId: id.toHexString() };
      if (!otpMatches(config.hashSecret, otp, binding, counted.otpHash)) {
        const remaining = config.maxAttempts - counted.attempts;
        if (remaining <= 0) {
          await OtpVerificationModel.updateOne(
            { _id: id, isUsed: false },
            { $set: { isUsed: true, usedAt: now } },
          );
          getLogger().warn({ mobile, appRole }, 'OTP locked after too many wrong attempts');
          throw new AppError('OTP_LIMIT', 'Too many incorrect attempts. Request a new code.', {
            retryAfterSeconds: config.resendSeconds,
          });
        }
        throw new AppError('OTP_INVALID', 'The code is incorrect.', {
          errors: [{ attemptsRemaining: remaining }],
        });
      }

      // Single use: of several requests carrying the right code, exactly one wins this update.
      const claimed = await OtpVerificationModel.updateOne(
        { _id: id, isUsed: false },
        { $set: { isUsed: true, usedAt: now } },
      );
      if (claimed.modifiedCount !== 1) throw invalidOrExpired();

      getLogger().info({ mobile, appRole }, 'OTP verified');
      return { mobile, appRole };
    },
  };
}
