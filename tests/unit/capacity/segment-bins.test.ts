import { Types } from 'mongoose';
import {
  CapacityReservationModel,
  RideCapacitySegmentModel,
} from '../../../src/modules/capacity/capacity.model.js';
import {
  canFitSeats,
  computeBinCount,
  findOverlappingSegmentIndexes,
  generateCapacityBins,
  MAX_BINS_PER_RIDE,
  minAvailableSeats,
  segmentsOverlap,
} from '../../../src/modules/capacity/segment-bins.js';

describe('capacity bin generation', () => {
  it('computes bin counts deterministically and caps very long routes', () => {
    expect(computeBinCount(400)).toBe(1);
    expect(computeBinCount(500)).toBe(1);
    expect(computeBinCount(501)).toBe(2);
    expect(computeBinCount(2_000, { binSizeMeters: 500 })).toBe(4);
    expect(computeBinCount(500_000)).toBe(MAX_BINS_PER_RIDE);
  });

  it('generates contiguous bins covering [0, 1] exactly', () => {
    const bins = generateCapacityBins(2_000, 3, { binSizeMeters: 500 });
    expect(bins).toHaveLength(4);
    expect(bins[0]?.startFraction).toBe(0);
    expect(bins[bins.length - 1]?.endFraction).toBe(1);
    for (let i = 0; i < bins.length; i += 1) {
      expect(bins[i]?.segmentIndex).toBe(i);
      expect(bins[i]?.capacity).toBe(3);
      expect(bins[i]?.occupiedSeats).toBe(0);
      expect(bins[i]?.availableSeats).toBe(3);
      if (i > 0) expect(bins[i]?.startFraction).toBe(bins[i - 1]?.endFraction);
    }
  });
});

describe('overlapping vs non-overlapping segments', () => {
  it('treats adjacent segments meeting at a bin boundary as NON-overlapping', () => {
    const firstLeg = findOverlappingSegmentIndexes(4, 0, 0.5);
    const secondLeg = findOverlappingSegmentIndexes(4, 0.5, 1);
    expect(firstLeg).toEqual([0, 1]);
    expect(secondLeg).toEqual([2, 3]);
    expect(segmentsOverlap(firstLeg, secondLeg)).toBe(false);
  });

  it('detects overlap for partially overlapping segments', () => {
    const a = findOverlappingSegmentIndexes(4, 0, 0.6); // bins 0, 1, 2
    const b = findOverlappingSegmentIndexes(4, 0.4, 1); // bins 1, 2, 3
    expect(a).toEqual([0, 1, 2]);
    expect(b).toEqual([1, 2, 3]);
    expect(segmentsOverlap(a, b)).toBe(true);
  });

  it('reserves the enclosing bin for a tiny segment inside one bin', () => {
    expect(findOverlappingSegmentIndexes(4, 0.1, 0.12)).toEqual([0]);
    expect(findOverlappingSegmentIndexes(4, 0, 1)).toEqual([0, 1, 2, 3]);
  });

  it('computes bottleneck availability strictly over overlapping bins', () => {
    const bins = generateCapacityBins(2_000, 1, { binSizeMeters: 500 }); // Bike: 1 passenger
    // Passenger A occupies [0, 0.5] -> bins 0 and 1 are full.
    bins[0]!.occupiedSeats = 1;
    bins[0]!.availableSeats = 0;
    bins[1]!.occupiedSeats = 1;
    bins[1]!.availableSeats = 0;

    // Non-overlapping Passenger B on [0.5, 1.0] still sees 1 seat available.
    const legB = findOverlappingSegmentIndexes(4, 0.5, 1);
    expect(minAvailableSeats(bins, legB)).toBe(1);
    expect(canFitSeats(bins, legB, 1)).toBe(true);
    expect(canFitSeats(bins, legB, 2)).toBe(false);

    // Overlapping Passenger C on [0.25, 0.75] sees 0 seats available.
    const legC = findOverlappingSegmentIndexes(4, 0.25, 0.75);
    expect(minAvailableSeats(bins, legC)).toBe(0);
    expect(canFitSeats(bins, legC, 1)).toBe(false);
  });

  it('fails closed on missing bin indexes and invalid fractions', () => {
    const bins = generateCapacityBins(1_000, 2, { binSizeMeters: 500 });
    expect(() => minAvailableSeats(bins, [0, 99])).toThrow(/Missing capacity segment bin 99/);
    expect(() => findOverlappingSegmentIndexes(4, 0.5, 0.5)).toThrow(RangeError);
    expect(() => findOverlappingSegmentIndexes(4, 0.7, 0.3)).toThrow(RangeError);
    expect(() => findOverlappingSegmentIndexes(4, -0.1, 0.5)).toThrow(RangeError);
  });
});

describe('capacity Mongoose models', () => {
  it('enforces occupiedSeats + availableSeats === capacity on RideCapacitySegmentModel', async () => {
    const valid = new RideCapacitySegmentModel({
      rideId: new Types.ObjectId(),
      segmentIndex: 0,
      startFraction: 0,
      endFraction: 0.5,
      capacity: 4,
      occupiedSeats: 1,
      availableSeats: 3,
    });
    await expect(valid.validate()).resolves.toBeUndefined();

    const invalid = new RideCapacitySegmentModel({
      rideId: new Types.ObjectId(),
      segmentIndex: 0,
      startFraction: 0,
      endFraction: 0.5,
      capacity: 4,
      occupiedSeats: 2,
      availableSeats: 3,
    });
    await expect(invalid.validate()).rejects.toThrow(/must equal capacity/);
  });

  it('requires non-empty segmentIndexes on CapacityReservationModel', async () => {
    const invalid = new CapacityReservationModel({
      rideId: new Types.ObjectId(),
      bookingId: new Types.ObjectId(),
      passengerId: new Types.ObjectId(),
      seats: 1,
      segmentIndexes: [],
    });
    await expect(invalid.validate()).rejects.toThrow(/non-empty array/);
  });
});
