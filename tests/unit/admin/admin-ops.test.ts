import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { requirePermission } from '../../../src/middlewares/authorize.js';
import { asId } from '../../../src/types/ids.js';
import { sanitizeAdminBooking } from '../../../src/modules/admin/admin-ops.routes.js';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import {
  computeNextRatingAverage,
  type Review,
  type ReviewDocument,
} from '../../../src/modules/reviews/review.model.js';
import {
  createReviewService,
  type ReviewStore,
} from '../../../src/modules/reviews/review.service.js';

describe('Admin operational APIs safety & RBAC (H02)', () => {
  const adminId = new Types.ObjectId().toHexString();
  const userId = new Types.ObjectId().toHexString();

  it('never leaks rideOtpHash from admin booking operational views', () => {
    const fakeDoc = {
      _id: new Types.ObjectId(),
      bookingCode: 'BK-999',
      rideId: new Types.ObjectId(),
      driverId: new Types.ObjectId(),
      passengerId: new Types.ObjectId(),
      seats: 1,
      status: 'confirmed',
      paymentStatus: 'held',
      fareSnapshot: {} as BookingDocument['fareSnapshot'],
      aboveHoldPaise: 0,
      cancellationFeePaise: 0,
      refundPaise: 0,
      rideOtpHash: 'secret-hmac-otp-hash',
      createdAt: new Date('2026-12-22T11:00:00.000Z'),
      updatedAt: new Date('2026-12-22T11:00:00.000Z'),
    } as unknown as BookingDocument;

    const view = sanitizeAdminBooking(fakeDoc);
    expect(view.bookingCode).toBe('BK-999');
    expect(view).not.toHaveProperty('rideOtpHash');
    expect(JSON.stringify(view)).not.toContain('secret-hmac-otp-hash');
  });

  it('prevents concurrent double-counting when two admins approve the same flagged review', async () => {
    const reviewId = new Types.ObjectId();
    const revieweeId = new Types.ObjectId();
    const stored: ReviewDocument = {
      _id: reviewId,
      bookingId: new Types.ObjectId(),
      rideId: new Types.ObjectId(),
      reviewerId: new Types.ObjectId(),
      revieweeId,
      direction: 'passenger_to_driver',
      rating: 4,
      comment: 'Call 9876543210',
      tags: [],
      moderationStatus: 'flagged',
      createdAt: new Date('2026-12-22T10:00:00.000Z'),
      updatedAt: new Date('2026-12-22T10:00:00.000Z'),
    };
    let count = 0;
    let avg = 0;

    const store: ReviewStore = {
      findBookingById: () => Promise.resolve(null),
      createReview: (doc: Review) => Promise.resolve({ ...stored, ...doc }),
      incrementUserRating: (_id, rating) => {
        const next = computeNextRatingAverage(avg, count, rating);
        avg = next.ratingAvg;
        count = next.ratingCount;
        return Promise.resolve();
      },
      listVisibleByReviewee: () => Promise.resolve({ items: [], total: 0 }),
      findReviewById: () => Promise.resolve({ ...stored }),
      updateModerationStatus: (_id, expectedStatus, status, admId, at) => {
        if (stored.moderationStatus !== expectedStatus) return Promise.resolve(null);
        stored.moderationStatus = status;
        stored.moderatedBy = new Types.ObjectId(admId);
        stored.moderatedAt = at;
        return Promise.resolve({ ...stored });
      },
    };

    const service = createReviewService({ store });
    const [first, second] = await Promise.allSettled([
      service.moderateReview({ reviewId: reviewId.toHexString(), decision: 'visible', adminId }),
      service.moderateReview({ reviewId: reviewId.toHexString(), decision: 'visible', adminId }),
    ]);

    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('rejected');
    if (second.status === 'rejected') {
      expect(second.reason).toMatchObject({ statusCode: 409 });
    }
    expect(count).toBe(1);
    expect(avg).toBe(4);
  });

  it('enforces rides.read, bookings.read, reviews.moderate, and support.read permissions', () => {
    const guards = {
      rides: requirePermission('rides.read'),
      bookings: requirePermission('bookings.read'),
      reviews: requirePermission('reviews.moderate'),
      support: requirePermission('support.read'),
    };
    const call = (guard: ReturnType<typeof requirePermission>, auth: Request['auth']): unknown => {
      let errOut: unknown;
      guard(
        { auth, method: 'GET', path: '/admin/rides' } as unknown as Request,
        {} as Response,
        (err?: unknown) => {
          errOut = err;
        },
      );
      return errOut;
    };

    const passenger: Request['auth'] = {
      kind: 'user',
      userId: asId<'User'>(userId),
      role: 'passenger',
      sessionId: 'sess-1',
    };
    expect(call(guards.rides, passenger)).toMatchObject({ statusCode: 403 });
    expect(call(guards.bookings, passenger)).toMatchObject({ statusCode: 403 });
    expect(call(guards.reviews, passenger)).toMatchObject({ statusCode: 403 });
    expect(call(guards.support, passenger)).toMatchObject({ statusCode: 403 });

    const opsReader: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-reader',
      permissions: new Set(['rides.read', 'bookings.read']),
    };
    expect(call(guards.rides, opsReader)).toBeUndefined();
    expect(call(guards.bookings, opsReader)).toBeUndefined();
    expect(call(guards.reviews, opsReader)).toMatchObject({ statusCode: 403 });
    expect(call(guards.support, opsReader)).toMatchObject({ statusCode: 403 });
  });
});
