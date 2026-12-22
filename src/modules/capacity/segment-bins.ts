/**
 * Deterministic route-distance capacity bins and half-open interval overlap math.
 *
 * Why half-open `[start, end)` intervals?
 * If Passenger A rides `[0.0, 0.5]` and Passenger B rides `[0.5, 1.0]`, Passenger A vacates the
 * seat at the midpoint as Passenger B boards. Half-open overlap checks treat those segments as
 * **non-overlapping**, allowing the same physical seat to be sold for both legs.
 */

export const DEFAULT_BIN_SIZE_METERS = 500;
export const MAX_BINS_PER_RIDE = 240;

const BOUNDARY_EPSILON = 1e-12;

export interface CapacityBinSpec {
  segmentIndex: number;
  startFraction: number;
  endFraction: number;
  capacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

export interface SegmentAvailabilityLike {
  segmentIndex: number;
  capacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

/** Deterministic number of bins covering a route of `distanceMeters`. */
export function computeBinCount(
  distanceMeters: number,
  options: { binSizeMeters?: number; maxBins?: number } = {},
): number {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    throw new RangeError('distanceMeters must be a positive finite number');
  }
  const binSize = options.binSizeMeters ?? DEFAULT_BIN_SIZE_METERS;
  const maxBins = options.maxBins ?? MAX_BINS_PER_RIDE;
  if (!Number.isSafeInteger(binSize) || binSize <= 0) {
    throw new RangeError('binSizeMeters must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxBins) || maxBins < 1) {
    throw new RangeError('maxBins must be an integer of at least 1');
  }
  return Math.max(1, Math.min(maxBins, Math.ceil(distanceMeters / binSize)));
}

/** Generates the initial empty capacity bins for a newly published ride. */
export function generateCapacityBins(
  distanceMeters: number,
  capacity: number,
  options: { binSizeMeters?: number; maxBins?: number } = {},
): CapacityBinSpec[] {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError('capacity must be a positive safe integer');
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
 * Returns every sorted `segmentIndex` overlapped by the passenger leg `[pickupFraction, dropFraction]`.
 *
 * Uses half-open interval intersection so adjacent legs sharing only a boundary point (e.g.
 * `[0, 0.5]` and `[0.5, 1.0]`) occupy disjoint bins. A very short segment contained entirely inside
 * a single bin still reserves that bin (never returns empty).
 */
export function findOverlappingSegmentIndexes(
  binCount: number,
  pickupFraction: number,
  dropFraction: number,
): number[] {
  if (!Number.isSafeInteger(binCount) || binCount < 1) {
    throw new RangeError('binCount must be an integer of at least 1');
  }
  if (
    !Number.isFinite(pickupFraction) ||
    !Number.isFinite(dropFraction) ||
    pickupFraction < 0 ||
    dropFraction > 1 ||
    pickupFraction >= dropFraction
  ) {
    throw new RangeError('Expected 0 <= pickupFraction < dropFraction <= 1');
  }

  const indexes: number[] = [];
  for (let i = 0; i < binCount; i += 1) {
    const binStart = i / binCount;
    const binEnd = i === binCount - 1 ? 1 : (i + 1) / binCount;
    if (binStart < dropFraction - BOUNDARY_EPSILON && binEnd > pickupFraction + BOUNDARY_EPSILON) {
      indexes.push(i);
    }
  }

  if (indexes.length === 0) {
    // Sub-epsilon segment strictly inside one bin: map to the bin containing its midpoint.
    const midpoint = (pickupFraction + dropFraction) / 2;
    indexes.push(Math.min(binCount - 1, Math.floor(midpoint * binCount)));
  }
  return indexes;
}

/**
 * True when two sets of reserved bin indexes overlap (meaning both bookings compete for the same
 * seat on at least one route bin).
 */
export function segmentsOverlap(a: readonly number[], b: readonly number[]): boolean {
  const setA = new Set(a);
  return b.some((index) => setA.has(index));
}

/**
 * Bottleneck available seats across the specified bin indexes (`min` over all overlapping bins).
 * Throws if any requested bin index is missing from `segments` (fail closed against partial data).
 */
export function minAvailableSeats(
  segments: readonly SegmentAvailabilityLike[],
  segmentIndexes: readonly number[],
): number {
  if (segmentIndexes.length === 0) {
    throw new RangeError('segmentIndexes must not be empty');
  }
  const byIndex = new Map(segments.map((seg) => [seg.segmentIndex, seg]));
  let min = Infinity;
  for (const index of segmentIndexes) {
    const seg = byIndex.get(index);
    if (!seg) {
      throw new Error(`Missing capacity segment bin ${String(index)}`);
    }
    if (seg.availableSeats < min) min = seg.availableSeats;
  }
  return min;
}

export function canFitSeats(
  segments: readonly SegmentAvailabilityLike[],
  segmentIndexes: readonly number[],
  requestedSeats: number,
): boolean {
  if (!Number.isSafeInteger(requestedSeats) || requestedSeats < 1) return false;
  return minAvailableSeats(segments, segmentIndexes) >= requestedSeats;
}
