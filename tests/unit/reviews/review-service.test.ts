import { Types } from 'mongoose';
import {
  computeNextRatingAverage,
  evaluateReviewModeration,
  REVIEW_WINDOW_MS,
  type Review,
  type ReviewDocument,
} from '../../../src/modules/reviews/review.model.js';
import {
  createReviewService,
  type ReviewBookingLookup,
  type ReviewStore,
} from '../../../src/modules/reviews/review.service.js';

function createWorld() {
  const bookings = new Map<string, ReviewBookingLookup>();
  const reviews: ReviewDocument[] = [];
  const ratings = new Map<string, { avg: number; count: number }>();

  const store: ReviewStore = {
    findBookingById: (id) => Promise.resolve(bookings.get(id) ?? null),
    createReview: (doc: Review) => {
      const dup = reviews.find(
        (r) => r.bookingId.equals(doc.bookingId) && r.reviewerId.equals(doc.reviewerId),
      );
      if (dup) {
        return Promise.reject(Object.assign(new Error('dup key'), { code: 11000 }));
      }
      const created: ReviewDocument = {
        ...doc,
        _id: new Types.ObjectId(),
        createdAt: new Date('2026-12-22T10:00:00.000Z'),
        updatedAt: new Date('2026-12-22T10:00:00.000Z'),
      };
      reviews.push(created);
      return Promise.resolve(created);
    },
    incrementUserRating: (userId, rating) => {
      const curr = ratings.get(userId) ?? { avg: 0, count: 0 };
      const next = computeNextRatingAverage(curr.avg, curr.count, rating);
      ratings.set(userId, { avg: next.ratingAvg, count: next.ratingCount });
      return Promise.resolve();
    },
    listVisibleByReviewee: (revieweeId, skip, limit) => {
      const filtered = reviews.filter(
        (r) => r.revieweeId.toHexString() === revieweeId && r.moderationStatus === 'visible',
      );
      return Promise.resolve({
        items: filtered.slice(skip, skip + limit),
        total: filtered.length,
      });
    },
    findReviewById: (id) =>
      Promise.resolve(reviews.find((r) => r._id.toHexString() === id) ?? null),
    updateModerationStatus: (reviewId, expectedStatus, status, adminId, moderatedAt, reason) => {
      const found = reviews.find(
        (r) => r._id.toHexString() === reviewId && r.moderationStatus === expectedStatus,
      );
      if (!found) return Promise.resolve(null);
      found.moderationStatus = status;
      found.moderatedBy = new Types.ObjectId(adminId);
      found.moderatedAt = moderatedAt;
      if (reason) found.moderationReason = reason;
      return Promise.resolve(found);
    },
  };

  return { bookings, reviews, ratings, store };
}

describe('Reviews & moderation (G08)', () => {
  const now = new Date('2026-12-22T10:00:00.000Z');
  const bookingId = new Types.ObjectId().toHexString();
  const rideId = new Types.ObjectId().toHexString();
  const passengerId = new Types.ObjectId().toHexString();
  const driverId = new Types.ObjectId().toHexString();
  const strangerId = new Types.ObjectId().toHexString();
  const adminId = new Types.ObjectId().toHexString();

  it('allows one review per participant on a completed ride and updates rating averages accurately', async () => {
    const world = createWorld();
    world.bookings.set(bookingId, {
      _id: bookingId,
      rideId,
      passengerId,
      driverId,
      status: 'completed',
      completedAt: new Date(now.getTime() - 3600_000),
    });
    const service = createReviewService({ store: world.store, clock: () => now });

    const r1 = await service.submitReview({
      bookingId,
      reviewerId: passengerId,
      rating: 5,
      comment: 'Smooth ride through Athwa Gate!',
      tags: ['safe_driving', 'polite'],
    });
    expect(r1.direction).toBe('passenger_to_driver');
    expect(r1.moderationStatus).toBe('visible');
    expect(world.ratings.get(driverId)).toEqual({ avg: 5, count: 1 });

    // Duplicate review from same participant is rejected.
    await expect(
      service.submitReview({ bookingId, reviewerId: passengerId, rating: 4 }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Driver can review the passenger once in the opposite direction.
    const r2 = await service.submitReview({ bookingId, reviewerId: driverId, rating: 4 });
    expect(r2.direction).toBe('driver_to_passenger');
    expect(world.ratings.get(passengerId)).toEqual({ avg: 4, count: 1 });

    // Public list omits reviewerId/bookingId/rideId.
    const page = await service.listUserReviews({ revieweeId: driverId, page: 1, limit: 10 });
    expect(page.total).toBe(1);
    expect(page.items[0]).not.toHaveProperty('reviewerId');
    expect(page.items[0]).not.toHaveProperty('bookingId');
  });

  it('rejects non-completed rides, expired review windows, and unrelated third parties', async () => {
    const world = createWorld();
    const service = createReviewService({ store: world.store, clock: () => now });

    world.bookings.set(bookingId, {
      _id: bookingId,
      rideId,
      passengerId,
      driverId,
      status: 'picked_up',
    });
    await expect(
      service.submitReview({ bookingId, reviewerId: passengerId, rating: 5 }),
    ).rejects.toMatchObject({ statusCode: 409 });

    world.bookings.set(bookingId, {
      _id: bookingId,
      rideId,
      passengerId,
      driverId,
      status: 'completed',
      completedAt: new Date(now.getTime() - REVIEW_WINDOW_MS - 1_000),
    });
    await expect(
      service.submitReview({ bookingId, reviewerId: passengerId, rating: 5 }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // IDOR probe returns uniform 404.
    await expect(
      service.submitReview({ bookingId, reviewerId: strangerId, rating: 1 }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('flags spam links, contact info, and abuse; excludes flagged reviews until admin approval', async () => {
    expect(evaluateReviewModeration('Visit https://spam.example')).toEqual({
      status: 'flagged',
      reason: 'contains_external_link',
    });
    expect(evaluateReviewModeration('Call me at +91 98765 43210')).toEqual({
      status: 'flagged',
      reason: 'contains_contact_info',
    });
    expect(evaluateReviewModeration('Email me test@example.com')).toEqual({
      status: 'flagged',
      reason: 'contains_contact_info',
    });
    expect(evaluateReviewModeration('Total scam driver')).toEqual({
      status: 'flagged',
      reason: 'contains_abusive_language',
    });

    const world = createWorld();
    world.bookings.set(bookingId, {
      _id: bookingId,
      rideId,
      passengerId,
      driverId,
      status: 'completed',
      completedAt: new Date(now.getTime() - 10_000),
    });
    const service = createReviewService({ store: world.store, clock: () => now });

    const flagged = await service.submitReview({
      bookingId,
      reviewerId: passengerId,
      rating: 1,
      comment: 'Call 9876543210 now',
    });
    expect(flagged.moderationStatus).toBe('flagged');
    expect(world.ratings.get(driverId)).toBeUndefined();
    expect((await service.listUserReviews({ revieweeId: driverId })).total).toBe(0);

    // Admin approving a flagged review publishes it and counts its rating exactly once.
    const approved = await service.moderateReview({
      reviewId: flagged.id,
      decision: 'visible',
      adminId,
    });
    expect(approved.moderationStatus).toBe('visible');
    expect(world.ratings.get(driverId)).toEqual({ avg: 1, count: 1 });
    expect((await service.listUserReviews({ revieweeId: driverId })).total).toBe(1);
  });
});
