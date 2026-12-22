import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import { BookingModel, type BookingDocument } from './booking.model.js';
import type { BookingView } from './booking.service.js';

export const PICKUP_OTP_DIGITS = 6;
export const PICKUP_OTP_MAX_ATTEMPTS = 5;
export const PICKUP_OTP_ROTATE_COOLDOWN_SECONDS = 30;

const SIX_DIGITS = /^\d{6}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

/** Generates a CSPRNG 6-digit pickup verification code. */
export function generatePickupOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(PICKUP_OTP_DIGITS, '0');
}

/**
 * Computes an HMAC-SHA256 digest bound strictly to `bookingId` and `passengerId` so an OTP
 * from one booking can never be used to verify a different booking.
 */
export function hashPickupOtp(
  bookingId: string,
  passengerId: string,
  otp: string,
  secret: string,
): string {
  return createHmac('sha256', secret)
    .update(`pickup_otp:${bookingId}:${passengerId}:${otp}`)
    .digest('hex');
}

/** Constant-time check against a stored booking-bound HMAC-SHA256 hex digest. */
export function verifyPickupOtpHash(
  bookingId: string,
  passengerId: string,
  otp: string,
  expectedHash: string,
  secret: string,
): boolean {
  if (!secret || !SIX_DIGITS.test(otp) || !HEX_SHA256.test(expectedHash)) return false;
  const computed = hashPickupOtp(bookingId, passengerId, otp, secret);
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface IssuePickupOtpResult {
  bookingId: string;
  otp: string;
  digits: number;
  maxAttempts: number;
  issuedAt: string;
}

export interface VerifyPickupOtpResult {
  booking: BookingView;
  replayed: boolean;
}

export interface PickupVerificationStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findById(bookingId: string, session?: ClientSession): Promise<BookingDocument | null>;
  saveOtpHash(input: {
    bookingId: string;
    passengerId: string;
    otpHash: string;
    issuedAt: Date;
    session?: ClientSession | undefined;
  }): Promise<BookingDocument | null>;
  recordFailedAttempt(input: {
    bookingId: string;
    driverId: string;
    maxAttempts: number;
  }): Promise<number | null>;
  markPickedUpIfOtpMatches(input: {
    bookingId: string;
    driverId: string;
    expectedOtpHash: string;
    maxAttempts: number;
    pickedAt: Date;
    session: ClientSession;
  }): Promise<BookingDocument | null>;
  insertOutboxEventIdempotent(
    input: {
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      dedupeKey: string;
      payload: Record<string, unknown>;
    },
    session: ClientSession,
  ): Promise<void>;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

function toView(doc: BookingDocument): BookingView {
  return {
    id: doc._id.toHexString(),
    bookingCode: doc.bookingCode,
    rideId: doc.rideId.toHexString(),
    driverId: doc.driverId.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    quoteId: doc.quoteId.toHexString(),
    routeVersion: doc.routeVersion,
    seats: doc.seats,
    pickup: {
      address: doc.pickup.address,
      location: [...doc.pickup.location.coordinates],
      snappedLocation: [...doc.pickup.snappedLocation.coordinates],
      routeFraction: doc.pickup.routeFraction,
      offsetMeters: doc.pickup.offsetMeters,
    },
    drop: {
      address: doc.drop.address,
      location: [...doc.drop.location.coordinates],
      snappedLocation: [...doc.drop.snappedLocation.coordinates],
      routeFraction: doc.drop.routeFraction,
      offsetMeters: doc.drop.offsetMeters,
    },
    segmentDistanceMeters: doc.segmentDistanceMeters,
    segmentIndexes: [...doc.segmentIndexes],
    fareSnapshot: {
      ...doc.fareSnapshot,
      calculatedAt: doc.fareSnapshot.calculatedAt.toISOString(),
    },
    walletHoldId: doc.walletHoldId.toHexString(),
    capacityReservationId: doc.capacityReservationId.toHexString(),
    paymentStatus: doc.paymentStatus,
    status: doc.status,
    cancellationFeePaise: doc.cancellationFeePaise,
    refundPaise: doc.refundPaise,
    expiresAt: doc.expiresAt ? doc.expiresAt.toISOString() : null,
    completedAt: doc.completedAt ? doc.completedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

const defaultStore: PickupVerificationStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },
  async findById(bookingId, session) {
    return BookingModel.findById(bookingId)
      .session(session ?? null)
      .lean<BookingDocument>()
      .exec();
  },
  async saveOtpHash({ bookingId, passengerId, otpHash, issuedAt, session }) {
    return BookingModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bookingId),
        passengerId: new Types.ObjectId(passengerId),
        status: 'confirmed',
      },
      {
        $set: {
          rideOtpHash: otpHash,
          rideOtpAttempts: 0,
          rideOtpIssuedAt: issuedAt,
        },
      },
      { ...(session ? { session } : {}), returnDocument: 'after' },
    )
      .lean<BookingDocument>()
      .exec();
  },
  async recordFailedAttempt({ bookingId, driverId, maxAttempts }) {
    const updated = await BookingModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bookingId),
        driverId: new Types.ObjectId(driverId),
        status: 'confirmed',
        rideOtpAttempts: { $lt: maxAttempts },
      },
      { $inc: { rideOtpAttempts: 1 } },
      { returnDocument: 'after' },
    )
      .lean<{ rideOtpAttempts: number }>()
      .exec();
    return updated ? updated.rideOtpAttempts : null;
  },
  async markPickedUpIfOtpMatches({
    bookingId,
    driverId,
    expectedOtpHash,
    maxAttempts,
    pickedAt,
    session,
  }) {
    return BookingModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bookingId),
        driverId: new Types.ObjectId(driverId),
        status: 'confirmed',
        rideOtpHash: expectedOtpHash,
        rideOtpAttempts: { $lt: maxAttempts },
      },
      {
        $set: {
          status: 'picked_up',
          pickedAt,
          rideOtpVerifiedAt: pickedAt,
        },
        $unset: { rideOtpHash: '' },
      },
      { session, returnDocument: 'after' },
    )
      .lean<BookingDocument>()
      .exec();
  },
  async insertOutboxEventIdempotent(input, session) {
    await OutboxEventModel.updateOne(
      { dedupeKey: input.dedupeKey },
      {
        $setOnInsert: {
          eventType: input.eventType,
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          dedupeKey: input.dedupeKey,
          payload: input.payload,
          status: 'pending',
          attempts: 0,
        },
      },
      { upsert: true, session },
    ).exec();
  },
};

export interface PickupVerificationDependencies {
  otpHashSecret: string;
  store?: PickupVerificationStore;
  clock?: Clock;
  generateOtp?: () => string;
}

export interface PickupVerificationService {
  issueOtp(input: { passengerId: string; bookingId: string }): Promise<IssuePickupOtpResult>;
  verifyOtp(input: {
    driverId: string;
    bookingId: string;
    otp: string;
  }): Promise<VerifyPickupOtpResult>;
}

/**
 * Manages secure, booking-bound pickup OTP issuance and single-use verification with atomic
 * attempt limits and constant-time HMAC comparison.
 */
export function createPickupVerificationService(
  deps: PickupVerificationDependencies,
): PickupVerificationService {
  const { otpHashSecret } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;
  const generateOtp = deps.generateOtp ?? generatePickupOtp;

  return {
    async issueOtp(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.bookingId, 'bookingId');
      const now = clock.now();

      const existing = await store.findById(input.bookingId);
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
      if (!SIX_DIGITS.test(otp)) {
        throw new AppError('INTERNAL_ERROR', 'Generated pickup OTP has invalid format');
      }
      const otpHash = hashPickupOtp(input.bookingId, input.passengerId, otp, otpHashSecret);

      const saved = await store.saveOtpHash({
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
      if (!SIX_DIGITS.test(otp)) {
        throw new AppError('OTP_INVALID', 'Pickup OTP must be 6 digits');
      }

      const existing = await store.findById(input.bookingId);
      if (!existing || existing.driverId.toHexString() !== input.driverId) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      if (existing.status === 'picked_up') {
        return { booking: toView(existing), replayed: true };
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
        const attempts = await store.recordFailedAttempt({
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
      return store.runInTransaction(async (session) => {
        const updated = await store.markPickedUpIfOtpMatches({
          bookingId: input.bookingId,
          driverId: input.driverId,
          expectedOtpHash: existing.rideOtpHash!,
          maxAttempts: PICKUP_OTP_MAX_ATTEMPTS,
          pickedAt: now,
          session,
        });
        if (!updated) {
          const latest = await store.findById(input.bookingId, session);
          if (latest?.status === 'picked_up') {
            return { booking: toView(latest), replayed: true };
          }
          throw new AppError('CONFLICT', 'Pickup OTP state changed concurrently; retry');
        }

        await store.insertOutboxEventIdempotent(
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

        return { booking: toView(updated), replayed: false };
      });
    },
  };
}
