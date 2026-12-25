import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import { toBookingDto } from '../helpers/booking-mapper.helper.js';
import {
  generatePickupOtp,
  hashPickupOtp,
  PICKUP_OTP_DIGITS,
  PICKUP_OTP_MAX_ATTEMPTS,
  PICKUP_OTP_PATTERN,
  PICKUP_OTP_ROTATE_COOLDOWN_SECONDS,
  verifyPickupOtpHash,
} from '../helpers/pickup-otp.helper.js';
import type {
  PickupVerificationDependencies,
  PickupVerificationService,
} from '../interfaces/bookings.interface.js';
import { createPickupVerificationRepository } from '../repositories/booking-lifecycle.repository.js';

/**
 * Manages secure, booking-bound pickup OTP issuance and single-use verification with atomic
 * attempt limits and constant-time HMAC comparison.
 */
export function createPickupVerificationService(
  deps: PickupVerificationDependencies,
): PickupVerificationService {
  const { otpHashSecret } = deps;
  const repository = deps.repository ?? deps.store ?? createPickupVerificationRepository();
  const clock = deps.clock ?? systemClock;
  const generateOtp = deps.generateOtp ?? generatePickupOtp;

  return {
    async issueOtp(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.bookingId, 'bookingId');
      const now = clock.now();

      const existing = await repository.findById(input.bookingId);
      if (!existing || existing.passengerId.toHexString() !== input.passengerId) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      if (existing.status !== 'confirmed') {
        throw new AppError(
          'CONFLICT',
          `Pickup OTP can only be issued for confirmed bookings (current: "${existing.status}")`,
        );
      }

      if (existing.rideOtpIssuedAt) {
        const elapsedSeconds = (now.getTime() - existing.rideOtpIssuedAt.getTime()) / 1_000;
        if (elapsedSeconds < PICKUP_OTP_ROTATE_COOLDOWN_SECONDS) {
          const wait = Math.max(1, Math.ceil(PICKUP_OTP_ROTATE_COOLDOWN_SECONDS - elapsedSeconds));
          throw new AppError('RATE_LIMITED', 'Please wait before requesting a new pickup OTP', {
            retryAfterSeconds: wait,
          });
        }
      }

      const otp = generateOtp();
      if (!PICKUP_OTP_PATTERN.test(otp)) {
        throw new AppError('INTERNAL_ERROR', 'Generated pickup OTP has invalid format');
      }
      const otpHash = hashPickupOtp(input.bookingId, input.passengerId, otp, otpHashSecret);

      const saved = await repository.saveOtpHash({
        bookingId: input.bookingId,
        passengerId: input.passengerId,
        otpHash,
        issuedAt: now,
      });
      if (!saved) {
        throw new AppError('CONFLICT', 'Booking state changed while issuing pickup OTP');
      }

      return {
        bookingId: input.bookingId,
        otp,
        digits: PICKUP_OTP_DIGITS,
        maxAttempts: PICKUP_OTP_MAX_ATTEMPTS,
        issuedAt: now.toISOString(),
      };
    },

    async verifyOtp(input) {
      assertObjectId(input.driverId, 'driverId');
      assertObjectId(input.bookingId, 'bookingId');
      const otp = input.otp.trim();
      if (!PICKUP_OTP_PATTERN.test(otp)) {
        throw new AppError('OTP_INVALID', 'Pickup OTP must be 6 digits');
      }

      const existing = await repository.findById(input.bookingId);
      if (!existing || existing.driverId.toHexString() !== input.driverId) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      if (existing.status === 'picked_up') {
        return { booking: toBookingDto(existing), replayed: true };
      }
      if (existing.status !== 'confirmed') {
        throw new AppError(
          'CONFLICT',
          `Pickup OTP cannot be verified for booking in status "${existing.status}"`,
        );
      }
      if (!existing.rideOtpHash) {
        throw new AppError('OTP_INVALID', 'Pickup OTP has not been issued for this booking');
      }
      if ((existing.rideOtpAttempts ?? 0) >= PICKUP_OTP_MAX_ATTEMPTS) {
        throw new AppError('OTP_LIMIT', 'Maximum pickup OTP verification attempts exceeded');
      }

      const matches = verifyPickupOtpHash(
        input.bookingId,
        existing.passengerId.toHexString(),
        otp,
        existing.rideOtpHash,
        otpHashSecret,
      );

      if (!matches) {
        const attempts = await repository.recordFailedAttempt({
          bookingId: input.bookingId,
          driverId: input.driverId,
          maxAttempts: PICKUP_OTP_MAX_ATTEMPTS,
        });
        if (attempts === null || attempts >= PICKUP_OTP_MAX_ATTEMPTS) {
          throw new AppError('OTP_LIMIT', 'Maximum pickup OTP verification attempts exceeded');
        }
        throw new AppError('OTP_INVALID', 'Invalid pickup OTP', {
          errors: [{ attemptsRemaining: PICKUP_OTP_MAX_ATTEMPTS - attempts }],
        });
      }

      const now = clock.now();
      return repository.runInTransaction(async (session) => {
        const updated = await repository.markPickedUpIfOtpMatches({
          bookingId: input.bookingId,
          driverId: input.driverId,
          expectedOtpHash: existing.rideOtpHash!,
          maxAttempts: PICKUP_OTP_MAX_ATTEMPTS,
          pickedAt: now,
          session,
        });
        if (!updated) {
          const latest = await repository.findById(input.bookingId, session);
          if (latest?.status === 'picked_up') {
            return { booking: toBookingDto(latest), replayed: true };
          }
          throw new AppError('CONFLICT', 'Pickup OTP state changed concurrently; retry');
        }

        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.picked_up',
            aggregateType: 'booking',
            aggregateId: input.bookingId,
            dedupeKey: `booking.picked_up:${input.bookingId}`,
            payload: {
              bookingId: input.bookingId,
              bookingCode: updated.bookingCode,
              rideId: updated.rideId.toHexString(),
              driverId: input.driverId,
              passengerId: updated.passengerId.toHexString(),
              pickedAt: now.toISOString(),
            },
          },
          session,
        );

        return { booking: toBookingDto(updated), replayed: false };
      });
    },
  };
}
