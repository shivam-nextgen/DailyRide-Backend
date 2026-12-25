/** Default segment bin length (500 m). */
export const DEFAULT_BIN_SIZE_METERS = 500;
/** Hard cap on bins per ride so intercity rides remain bounded and fast to update atomically. */
export const MAX_BINS_PER_RIDE = 200;

/** Specification for a single contiguous route capacity bin. */
export interface CapacityBinSpec {
  segmentIndex: number;
  startFraction: number;
  endFraction: number;
  capacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

/** Minimal segment fields needed to compute seat availability across overlapping bins. */
export interface SegmentAvailabilityLike {
  segmentIndex: number;
  availableSeats: number;
}

/**
 * Chooses a bounded bin count in `[1, maxBins]` for a ride distance.
 * Ensures every ride is partitioned cleanly from fraction `0` to `1`.
 */
export function computeBinCount(
  distanceMeters: number,
  options?: { binSizeMeters?: number; maxBins?: number },
): number {
  const binSizeMeters = options?.binSizeMeters ?? DEFAULT_BIN_SIZE_METERS;
  const maxBins = options?.maxBins ?? MAX_BINS_PER_RIDE;
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    throw new RangeError(`distanceMeters must be positive, got ${String(distanceMeters)}`);
  }
  if (!Number.isFinite(binSizeMeters) || binSizeMeters <= 0) {
    throw new RangeError(`binSizeMeters must be positive, got ${String(binSizeMeters)}`);
  }
  if (!Number.isInteger(maxBins) || maxBins < 1) {
    throw new RangeError(`maxBins must be an integer >= 1, got ${String(maxBins)}`);
  }
  return Math.max(1, Math.min(maxBins, Math.ceil(distanceMeters / binSizeMeters)));
}

/**
 * Partitions `[0, 1]` into contiguous `binCount` bins (`endFraction` of bin `i` equals
 * `startFraction` of bin `i + 1`, with the final bin ending at exact `1`).
 */
export function generateCapacityBins(
  distanceMeters: number,
  capacity: number,
  options?: { binSizeMeters?: number; maxBins?: number },
): CapacityBinSpec[] {
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new RangeError(`capacity must be an integer >= 1, got ${String(capacity)}`);
  }
  const binCount = computeBinCount(distanceMeters, options);
  const bins: CapacityBinSpec[] = [];
  for (let i = 0; i < binCount; i += 1) {
    bins.push({
      segmentIndex: i,
      startFraction: i / binCount,
      endFraction: i === binCount - 1 ? 1 : (i + 1) / binCount,
      capacity,
      occupiedSeats: 0,
      availableSeats: capacity,
    });
  }
  return bins;
}

/**
 * Computes the sorted, contiguous list of segment bin indexes overlapping `[pickupFraction, dropFraction)`.
 *
 * Uses half-open interval intersection: a drop at the exact boundary of bin `k`
 * (`fraction === k / binCount`) does NOT occupy bin `k`, allowing back-to-back handoff bookings
 * `[0, 0.5]` and `[0.5, 1.0]` to share the same seat cleanly.
 */
export function findOverlappingSegmentIndexes(
  binCount: number,
  pickupFraction: number,
  dropFraction: number,
): number[] {
  if (!Number.isInteger(binCount) || binCount < 1) {
    throw new RangeError(`binCount must be an integer >= 1, got ${String(binCount)}`);
  }
  if (
    !Number.isFinite(pickupFraction) ||
    !Number.isFinite(dropFraction) ||
    pickupFraction < 0 ||
    dropFraction > 1 ||
    pickupFraction >= dropFraction
  ) {
    throw new RangeError(
      `Invalid route fractions [${String(pickupFraction)}, ${String(dropFraction)}]`,
    );
  }

  // Tiny epsilon prevents floating-point representation boundaries from spuriously touching adjacent bins.
  const eps = 1e-12;
  const firstIndex = Math.max(
    0,
    Math.min(binCount - 1, Math.floor((pickupFraction + eps) * binCount)),
  );
  const lastIndex = Math.max(
    firstIndex,
    Math.min(binCount - 1, Math.ceil((dropFraction - eps) * binCount) - 1),
  );

  const indexes: number[] = [];
  for (let i = firstIndex; i <= lastIndex; i += 1) {
    indexes.push(i);
  }
  return indexes;
}

/** Returns true iff two sorted segment index lists share at least one segment bin. */
export function segmentsOverlap(
  aSegmentIndexes: readonly number[],
  bSegmentIndexes: readonly number[],
): boolean {
  const bSet = new Set(bSegmentIndexes);
  for (const idx of aSegmentIndexes) {
    if (bSet.has(idx)) return true;
  }
  return false;
}

/**
 * Returns the minimum `availableSeats` across all requested `segmentIndexes`.
 * Throws if any requested segment index is missing (fail closed).
 */
export function minAvailableSeats(
  segments: readonly SegmentAvailabilityLike[],
  segmentIndexes: readonly number[],
): number {
  if (segmentIndexes.length === 0) return 0;
  const byIndex = new Map<number, number>();
  for (const seg of segments) {
    byIndex.set(seg.segmentIndex, seg.availableSeats);
  }
  let min = Number.POSITIVE_INFINITY;
  for (const idx of segmentIndexes) {
    const seats = byIndex.get(idx);
    if (seats === undefined) {
      throw new Error(`Missing capacity segment bin ${String(idx)}`);
    }
    if (seats < min) min = seats;
  }
  return min === Number.POSITIVE_INFINITY ? 0 : min;
}

/** Returns true iff all `segmentIndexes` can accommodate `requestedSeats`. */
export function canFitSeats(
  segments: readonly SegmentAvailabilityLike[],
  segmentIndexes: readonly number[],
  requestedSeats: number,
): boolean {
  if (!Number.isInteger(requestedSeats) || requestedSeats < 1) return false;
  return minAvailableSeats(segments, segmentIndexes) >= requestedSeats;
}
