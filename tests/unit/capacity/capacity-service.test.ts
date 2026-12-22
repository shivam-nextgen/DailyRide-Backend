import { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../../src/errors/app-error.js';
import type {
  CapacityReservationDocument,
  RideCapacitySegmentDocument,
} from '../../../src/modules/capacity/capacity.model.js';
import {
  createCapacityService,
  type CapacityStore,
} from '../../../src/modules/capacity/capacity.service.js';

interface MemoryState {
  segments: RideCapacitySegmentDocument[];
  reservations: CapacityReservationDocument[];
}

function cloneState(state: MemoryState): MemoryState {
  return {
    segments: state.segments.map((s) => ({
      ...s,
      _id: new Types.ObjectId(s._id),
      rideId: new Types.ObjectId(s.rideId),
      createdAt: new Date(s.createdAt),
      updatedAt: new Date(s.updatedAt),
    })),
    reservations: state.reservations.map((r) => ({
      ...r,
      _id: new Types.ObjectId(r._id),
      rideId: new Types.ObjectId(r.rideId),
      bookingId: new Types.ObjectId(r.bookingId),
      passengerId: new Types.ObjectId(r.passengerId),
      segmentIndexes: [...r.segmentIndexes],
      ...(r.releasedAt ? { releasedAt: new Date(r.releasedAt) } : {}),
      createdAt: new Date(r.createdAt),
      updatedAt: new Date(r.updatedAt),
    })),
  };
}

/**
 * Serialized transactional in-memory store that faithfully models MongoDB transaction rollback
 * and conditional atomic updates (including yielding before writes to simulate interleaving).
 */
function createInMemoryCapacityStore(): { store: CapacityStore; state: MemoryState } {
  const state: MemoryState = { segments: [], reservations: [] };
  const sessionStates = new WeakMap<object, MemoryState>();
  let txQueue = Promise.resolve();

  function activeState(session?: ClientSession): MemoryState {
    if (session && sessionStates.has(session)) {
      return sessionStates.get(session)!;
    }
    return state;
  }

  const store: CapacityStore = {
    async runInTransaction(work, outerSession) {
      if (outerSession) return work(outerSession);

      // Queue transactions sequentially with full snapshot rollback on error.
      const run = txQueue.then(async () => {
        const fakeSession = {} as ClientSession;
        const working = cloneState(state);
        sessionStates.set(fakeSession, working);
        try {
          const result = await work(fakeSession);
          state.segments = working.segments;
          state.reservations = working.reservations;
          return result;
        } finally {
          sessionStates.delete(fakeSession);
        }
      });
      txQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    listSegments(rideId, session) {
      const target = activeState(session);
      const docs = target.segments
        .filter((s) => s.rideId.toHexString() === rideId)
        .sort((a, b) => a.segmentIndex - b.segmentIndex);
      return Promise.resolve(docs.map((s) => ({ ...s })));
    },

    listSegmentsByRideIds(rideIds, session) {
      const idSet = new Set(rideIds);
      const target = activeState(session);
      const docs = target.segments
        .filter((s) => idSet.has(s.rideId.toHexString()))
        .sort((a, b) => {
          const idCmp = a.rideId.toHexString().localeCompare(b.rideId.toHexString());
          return idCmp !== 0 ? idCmp : a.segmentIndex - b.segmentIndex;
        });
      return Promise.resolve(docs.map((s) => ({ ...s })));
    },

    insertSegments(rideId, bins, session) {
      const target = activeState(session);
      const now = new Date();
      for (const bin of bins) {
        const dup = target.segments.some(
          (s) => s.rideId.toHexString() === rideId && s.segmentIndex === bin.segmentIndex,
        );
        if (dup) {
          return Promise.reject(Object.assign(new Error('duplicate segment'), { code: 11000 }));
        }
        target.segments.push({
          _id: new Types.ObjectId(),
          rideId: new Types.ObjectId(rideId),
          segmentIndex: bin.segmentIndex,
          startFraction: bin.startFraction,
          endFraction: bin.endFraction,
          capacity: bin.capacity,
          occupiedSeats: bin.occupiedSeats,
          availableSeats: bin.availableSeats,
          createdAt: now,
          updatedAt: now,
        });
      }
      return Promise.resolve();
    },

    decrementSegmentSeats({ rideId, segmentIndex, seats, session }) {
      const target = activeState(session);
      const seg = target.segments.find(
        (s) =>
          s.rideId.toHexString() === rideId &&
          s.segmentIndex === segmentIndex &&
          s.availableSeats >= seats,
      );
      if (!seg) return Promise.resolve(false);
      seg.occupiedSeats += seats;
      seg.availableSeats -= seats;
      seg.updatedAt = new Date();
      return Promise.resolve(true);
    },

    incrementSegmentSeats({ rideId, segmentIndex, seats, session }) {
      const target = activeState(session);
      const seg = target.segments.find(
        (s) =>
          s.rideId.toHexString() === rideId &&
          s.segmentIndex === segmentIndex &&
          s.occupiedSeats >= seats,
      );
      if (!seg) return Promise.resolve(false);
      seg.occupiedSeats -= seats;
      seg.availableSeats += seats;
      seg.updatedAt = new Date();
      return Promise.resolve(true);
    },

    findReservationByBookingId(bookingId, session) {
      const target = activeState(session);
      const found = target.reservations.find((r) => r.bookingId.toHexString() === bookingId);
      return Promise.resolve(
        found ? { ...found, segmentIndexes: [...found.segmentIndexes] } : null,
      );
    },

    createReservation(input, session) {
      const target = activeState(session);
      const dup = target.reservations.some((r) => r.bookingId.toHexString() === input.bookingId);
      if (dup) {
        return Promise.reject(Object.assign(new Error('duplicate bookingId'), { code: 11000 }));
      }
      const now = new Date();
      const doc: CapacityReservationDocument = {
        _id: new Types.ObjectId(),
        rideId: new Types.ObjectId(input.rideId),
        bookingId: new Types.ObjectId(input.bookingId),
        passengerId: new Types.ObjectId(input.passengerId),
        seats: input.seats,
        segmentIndexes: [...input.segmentIndexes],
        status: input.status,
        createdAt: now,
        updatedAt: now,
      };
      target.reservations.push(doc);
      return Promise.resolve({ ...doc, segmentIndexes: [...doc.segmentIndexes] });
    },

    transitionReservationStatus({ bookingId, fromStatuses, toStatus, releasedAt, session }) {
      const target = activeState(session);
      const found = target.reservations.find(
        (r) => r.bookingId.toHexString() === bookingId && fromStatuses.includes(r.status),
      );
      if (!found) return Promise.resolve(null);
      found.status = toStatus;
      if (releasedAt) found.releasedAt = releasedAt;
      found.updatedAt = new Date();
      return Promise.resolve({ ...found, segmentIndexes: [...found.segmentIndexes] });
    },
  };

  return { store, state };
}

const newId = () => new Types.ObjectId().toHexString();
const fixedClock = { now: () => new Date('2026-06-01T10:00:00.000Z') };

describe('capacity service — atomic segment reservation', () => {
  it('initializes ride bins idempotently and rejects mismatched re-init', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();

    const first = await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 3,
      binSizeMeters: 500,
    });
    expect(first).toEqual({ created: true, binCount: 4 });

    const replay = await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 3,
      binSizeMeters: 500,
    });
    expect(replay).toEqual({ created: false, binCount: 4 });

    await expect(
      service.initializeRideSegments({
        rideId,
        distanceMeters: 2_000,
        capacity: 4,
        binSizeMeters: 500,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('allows non-overlapping legs to share the same single seat (e.g. Bike)', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();
    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    const legA = await service.reserveSegments({
      rideId,
      bookingId: newId(),
      passengerId: newId(),
      seats: 1,
      pickupFraction: 0,
      dropFraction: 0.5,
    });
    const legB = await service.reserveSegments({
      rideId,
      bookingId: newId(),
      passengerId: newId(),
      seats: 1,
      pickupFraction: 0.5,
      dropFraction: 1,
    });

    expect(legA.segmentIndexes).toEqual([0, 1]);
    expect(legB.segmentIndexes).toEqual([2, 3]);
    const bins = await service.getSegments(rideId);
    expect(bins.every((b) => b.occupiedSeats === 1 && b.availableSeats === 0)).toBe(true);
  });

  it('rolls back earlier bin decrements when a later overlapping bin is full', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();
    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    // Occupy only bin 3 ([0.75, 1.0]).
    await service.reserveSegments({
      rideId,
      bookingId: newId(),
      passengerId: newId(),
      seats: 1,
      pickupFraction: 0.75,
      dropFraction: 1,
    });

    // Attempting [0, 1] must fail on bin 3 and roll back bins 0, 1, 2.
    await expect(
      service.reserveSegments({
        rideId,
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0,
        dropFraction: 1,
      }),
    ).rejects.toMatchObject({ code: 'SEGMENT_CAPACITY_UNAVAILABLE', statusCode: 409 });

    const bins = await service.getSegments(rideId);
    expect(bins[0]).toMatchObject({ occupiedSeats: 0, availableSeats: 1 });
    expect(bins[1]).toMatchObject({ occupiedSeats: 0, availableSeats: 1 });
    expect(bins[2]).toMatchObject({ occupiedSeats: 0, availableSeats: 1 });
    expect(bins[3]).toMatchObject({ occupiedSeats: 1, availableSeats: 0 });
  });

  it('never oversells under concurrent final-seat attempts', async () => {
    const { store, state } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();
    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        service.reserveSegments({
          rideId,
          bookingId: newId(),
          passengerId: newId(),
          seats: 1,
          pickupFraction: 0.25,
          dropFraction: 0.75,
        }),
      ),
    );

    const winners = attempts.filter((a) => a.status === 'fulfilled');
    const losers = attempts.filter((a) => a.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);
    for (const loser of losers) {
      expect(loser.reason).toBeInstanceOf(AppError);
      expect((loser.reason as AppError).code).toBe('SEGMENT_CAPACITY_UNAVAILABLE');
    }
    expect(state.reservations).toHaveLength(1);
    const bins = await service.getSegments(rideId);
    expect(bins[0]?.availableSeats).toBe(1);
    expect(bins[1]?.availableSeats).toBe(0);
    expect(bins[2]?.availableSeats).toBe(0);
    expect(bins[3]?.availableSeats).toBe(1);
  });

  it('replays identical bookingId idempotently and rejects mismatched params or released booking', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();
    const bookingId = newId();
    const passengerId = newId();
    await service.initializeRideSegments({
      rideId,
      distanceMeters: 2_000,
      capacity: 2,
      binSizeMeters: 500,
    });

    const first = await service.reserveSegments({
      rideId,
      bookingId,
      passengerId,
      seats: 1,
      pickupFraction: 0,
      dropFraction: 0.5,
    });
    expect(first.replayed).toBe(false);

    const replay = await service.reserveSegments({
      rideId,
      bookingId,
      passengerId,
      seats: 1,
      pickupFraction: 0,
      dropFraction: 0.5,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.reservation.id).toBe(first.reservation.id);

    const bins = await service.getSegments(rideId);
    expect(bins[0]?.occupiedSeats).toBe(1);

    await expect(
      service.reserveSegments({
        rideId,
        bookingId,
        passengerId,
        seats: 2,
        pickupFraction: 0,
        dropFraction: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    await service.releaseReservation({ bookingId });
    await expect(
      service.reserveSegments({
        rideId,
        bookingId,
        passengerId,
        seats: 1,
        pickupFraction: 0,
        dropFraction: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('confirms held reservations idempotently and never double-releases seats', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();
    const bookingId = newId();
    await service.initializeRideSegments({
      rideId,
      distanceMeters: 1_500,
      capacity: 2,
      binSizeMeters: 500,
    });

    await service.reserveSegments({
      rideId,
      bookingId,
      passengerId: newId(),
      seats: 2,
      pickupFraction: 0,
      dropFraction: 1,
    });

    const c1 = await service.confirmReservation({ bookingId });
    expect(c1).toMatchObject({ confirmed: true, alreadyConfirmed: false });
    const c2 = await service.confirmReservation({ bookingId });
    expect(c2).toMatchObject({ confirmed: false, alreadyConfirmed: true });

    const r1 = await service.releaseReservation({ bookingId });
    expect(r1).toMatchObject({ outcome: 'released', released: true, alreadyReleased: false });
    expect(r1.reservation?.releasedAt).toBe('2026-06-01T10:00:00.000Z');

    const r2 = await service.releaseReservation({ bookingId });
    expect(r2).toMatchObject({
      outcome: 'already_released',
      released: false,
      alreadyReleased: true,
    });

    const bins = await service.getSegments(rideId);
    expect(bins.every((b) => b.occupiedSeats === 0 && b.availableSeats === 2)).toBe(true);

    await expect(service.confirmReservation({ bookingId })).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });
  });

  it('releaseExpiredHolds releases only held reservations and leaves confirmed ones intact', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideId = newId();
    const heldBookingId = newId();
    const confirmedBookingId = newId();
    const unknownBookingId = newId();

    await service.initializeRideSegments({
      rideId,
      distanceMeters: 1_000,
      capacity: 2,
      binSizeMeters: 500,
    });

    await service.reserveSegments({
      rideId,
      bookingId: heldBookingId,
      passengerId: newId(),
      seats: 1,
      pickupFraction: 0,
      dropFraction: 1,
    });
    await service.reserveSegments({
      rideId,
      bookingId: confirmedBookingId,
      passengerId: newId(),
      seats: 1,
      pickupFraction: 0,
      dropFraction: 1,
    });
    await service.confirmReservation({ bookingId: confirmedBookingId });

    const summary = await service.releaseExpiredHolds({
      bookingIds: [heldBookingId, confirmedBookingId, unknownBookingId, heldBookingId],
    });
    expect(summary.releasedBookingIds).toEqual([heldBookingId]);
    expect(summary.skippedBookingIds).toEqual([confirmedBookingId, unknownBookingId]);
    expect(summary.failed).toEqual([]);

    const bins = await service.getSegments(rideId);
    expect(bins.every((b) => b.occupiedSeats === 1 && b.availableSeats === 1)).toBe(true);
  });

  it('rejects reservation on uninitialized ride and invalid inputs', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });

    await expect(
      service.reserveSegments({
        rideId: newId(),
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0,
        dropFraction: 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    await expect(
      service.reserveSegments({
        rideId: 'bad-id',
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0,
        dropFraction: 1,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      service.reserveSegments({
        rideId: newId(),
        bookingId: newId(),
        passengerId: newId(),
        seats: 0,
        pickupFraction: 0,
        dropFraction: 1,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      service.reserveSegments({
        rideId: newId(),
        bookingId: newId(),
        passengerId: newId(),
        seats: 1,
        pickupFraction: 0.7,
        dropFraction: 0.3,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });
  });

  it('batches segment lookups for multiple rides in one call', async () => {
    const { store } = createInMemoryCapacityStore();
    const service = createCapacityService({ store, clock: fixedClock });
    const rideA = newId();
    const rideB = newId();
    const missingRide = newId();

    await service.initializeRideSegments({
      rideId: rideA,
      distanceMeters: 1_000,
      capacity: 3,
      binSizeMeters: 500,
    });
    await service.initializeRideSegments({
      rideId: rideB,
      distanceMeters: 1_500,
      capacity: 1,
      binSizeMeters: 500,
    });

    const grouped = await service.getSegmentsByRideIds([rideA, rideB, missingRide, rideA]);
    expect(grouped.size).toBe(2);
    expect(grouped.get(rideA)?.map((s) => s.segmentIndex)).toEqual([0, 1]);
    expect(grouped.get(rideB)?.map((s) => s.segmentIndex)).toEqual([0, 1, 2]);
    expect(grouped.has(missingRide)).toBe(false);
  });
});
