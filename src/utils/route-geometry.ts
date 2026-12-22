/**
 * Canonical route geometry helpers replacing PostGIS linear-referencing operations
 * (`ST_LineLocatePoint`, `ST_ClosestPoint`, `ST_LineSubstring`).
 *
 * All coordinates follow GeoJSON order: `[longitude, latitude]`.
 * Distances are meters along the WGS-84 sphere.
 */

export type LngLat = readonly [number, number];

export interface GeoJsonLineString {
  type: 'LineString';
  coordinates: [number, number][];
}

export interface RouteIndex {
  readonly points: readonly [number, number][];
  /** Cumulative great-circle distance from the origin at each vertex, in meters. */
  readonly cumulativeMeters: readonly number[];
  readonly totalMeters: number;
}

export interface RouteProjection {
  /** Closest point on the route, in GeoJSON `[longitude, latitude]` order. */
  snappedPoint: [number, number];
  /** Great-circle distance from the query point to `snappedPoint`, in meters. */
  distanceFromRouteMeters: number;
  /** Distance from the route origin along the route to `snappedPoint`, in meters. */
  distanceAlongMeters: number;
  /** Normalised progress along the route, clamped to `[0, 1]`. */
  fraction: number;
  /** 0-based index of the segment `[points[i], points[i + 1]]` holding `snappedPoint`. */
  segmentIndex: number;
}

/** WGS-84 mean Earth radius in meters. */
const EARTH_RADIUS_METERS = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEGREE_LAT = (Math.PI * EARTH_RADIUS_METERS) / 180;

/** Upper bound protecting memory and event loop from malformed/hostile polyline payloads. */
export const MAX_POLYLINE_POINTS = 50_000;
const MAX_POLYLINE_CHARS = 500_000;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function isValidLngLat(point: unknown): point is [number, number] {
  if (!Array.isArray(point) || point.length !== 2) return false;
  const [lng, lat] = point as unknown[];
  return (
    typeof lng === 'number' &&
    typeof lat === 'number' &&
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= -180 &&
    lng <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

function assertValidLngLat(point: unknown, label: string): [number, number] {
  if (!isValidLngLat(point)) {
    throw new Error(`${label} must be finite [longitude, latitude] within valid bounds`);
  }
  return [normalizeZero(point[0]), normalizeZero(point[1])];
}

function assertPrecision(precision: number): number {
  if (!Number.isInteger(precision) || precision < 1 || precision > 8) {
    throw new RangeError('Polyline precision must be an integer between 1 and 8');
  }
  return 10 ** precision;
}

function encodeSignedInt(value: number): string {
  // Bitwise shifts in JS truncate to 32 bits; use safe arithmetic so high precision never wraps silently.
  let encoded = value < 0 ? ~(value * 2) : value * 2;
  if (encoded < 0) encoded = value < 0 ? -value * 2 - 1 : value * 2;
  let result = '';
  while (encoded >= 0x20) {
    result += String.fromCharCode((0x20 | (encoded % 0x20)) + 63);
    encoded = Math.floor(encoded / 0x20);
  }
  result += String.fromCharCode(encoded + 63);
  return result;
}

/**
 * Encodes GeoJSON `[longitude, latitude]` coordinates using Google's Encoded Polyline Algorithm.
 * Default precision is 5 (Google Directions/Routes standard, ~1 m resolution).
 */
export function encodePolyline(points: readonly LngLat[], precision = 5): string {
  const factor = assertPrecision(precision);
  if (points.length > MAX_POLYLINE_POINTS) {
    throw new RangeError(`Polyline cannot exceed ${String(MAX_POLYLINE_POINTS)} points`);
  }
  let prevLat = 0;
  let prevLng = 0;
  let out = '';

  for (const point of points) {
    const [lng, lat] = assertValidLngLat(point, 'Polyline point');
    const scaledLat = Math.round(lat * factor);
    const scaledLng = Math.round(lng * factor);
    out += encodeSignedInt(scaledLat - prevLat) + encodeSignedInt(scaledLng - prevLng);
    prevLat = scaledLat;
    prevLng = scaledLng;
  }
  return out;
}

/**
 * Decodes a Google Encoded Polyline string into GeoJSON `[longitude, latitude]` pairs.
 * Throws on invalid characters, truncated encodings, out-of-range coordinates, or oversized inputs.
 */
export function decodePolyline(encoded: string, precision = 5): [number, number][] {
  if (typeof encoded !== 'string') throw new Error('Polyline must be a string');
  if (encoded.length === 0) return [];
  if (encoded.length > MAX_POLYLINE_CHARS) {
    throw new RangeError(`Polyline string exceeds ${String(MAX_POLYLINE_CHARS)} characters`);
  }
  const factor = assertPrecision(precision);

  const decodeValue = (state: { index: number }): number => {
    let result = 0;
    let shift = 0;
    let chunk: number;
    do {
      if (state.index >= encoded.length) {
        throw new Error('Malformed polyline: unexpected end of string');
      }
      const code = encoded.charCodeAt(state.index);
      state.index += 1;
      if (code < 63 || code > 126) {
        throw new Error('Malformed polyline: invalid character');
      }
      chunk = code - 63;
      result += (chunk & 0x1f) * 2 ** shift;
      shift += 5;
      if (shift > 53) {
        throw new Error('Malformed polyline: value overflow');
      }
    } while (chunk >= 0x20);
    return result % 2 === 1 ? -(Math.floor(result / 2) + 1) : result / 2;
  };

  const state = { index: 0 };
  const points: [number, number][] = [];
  let lat = 0;
  let lng = 0;

  while (state.index < encoded.length) {
    lat += decodeValue(state);
    lng += decodeValue(state);
    const point: [number, number] = [normalizeZero(lng / factor), normalizeZero(lat / factor)];
    if (!isValidLngLat(point)) {
      throw new Error('Malformed polyline: decoded coordinate out of range');
    }
    points.push(point);
    if (points.length > MAX_POLYLINE_POINTS) {
      throw new RangeError(`Polyline exceeds ${String(MAX_POLYLINE_POINTS)} points`);
    }
  }
  return points;
}

/** Great-circle distance between two GeoJSON `[longitude, latitude]` points, in meters. */
export function haversineDistanceMeters(a: LngLat, b: LngLat): number {
  const [lng1, lat1] = assertValidLngLat(a, 'Point a');
  const [lng2, lat2] = assertValidLngLat(b, 'Point b');
  if (lng1 === lng2 && lat1 === lat2) return 0;

  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * sinHalfLng * sinHalfLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.max(0, Math.sqrt(h))));
}

function dedupeConsecutive(points: readonly LngLat[]): [number, number][] {
  const cleaned: [number, number][] = [];
  for (const raw of points) {
    const point = assertValidLngLat(raw, 'Route point');
    const prev = cleaned[cleaned.length - 1];
    if (prev && Math.abs(prev[0] - point[0]) <= 1e-12 && Math.abs(prev[1] - point[1]) <= 1e-12) {
      continue;
    }
    cleaned.push(point);
  }
  return cleaned;
}

/**
 * Converts a point list into a valid GeoJSON `LineString` suitable for MongoDB `2dsphere` indexes.
 * Strips consecutive duplicate vertices and rejects degenerate routes with fewer than 2 distinct points.
 */
export function pointsToLineString(points: readonly LngLat[]): GeoJsonLineString {
  const coordinates = dedupeConsecutive(points);
  if (coordinates.length < 2) {
    throw new Error('A route LineString requires at least 2 distinct points');
  }
  return { type: 'LineString', coordinates };
}

/**
 * Precomputes cumulative along-route distances so repeated projections against the same candidate
 * route avoid redundant Haversine calls.
 */
export function buildRouteIndex(points: readonly LngLat[]): RouteIndex {
  const cleaned = dedupeConsecutive(points);
  if (cleaned.length < 2) {
    throw new Error('A route requires at least 2 distinct points');
  }
  const cumulativeMeters: number[] = [0];
  let total = 0;
  for (let i = 1; i < cleaned.length; i += 1) {
    total += haversineDistanceMeters(cleaned[i - 1]!, cleaned[i]!);
    cumulativeMeters.push(total);
  }
  if (total === 0) {
    throw new Error('A route must have positive length');
  }
  return { points: cleaned, cumulativeMeters, totalMeters: total };
}

function ensureRouteIndex(route: RouteIndex | readonly LngLat[]): RouteIndex {
  return Array.isArray(route) ? buildRouteIndex(route) : (route as RouteIndex);
}

/** Total great-circle length of a route in meters. */
export function routeLengthMeters(points: readonly LngLat[]): number {
  if (points.length < 2) return 0;
  let total = 0;
  let prev = assertValidLngLat(points[0], 'Route point');
  for (let i = 1; i < points.length; i += 1) {
    const curr = assertValidLngLat(points[i], 'Route point');
    total += haversineDistanceMeters(prev, curr);
    prev = curr;
  }
  return total;
}

/**
 * Projects a GeoJSON `[longitude, latitude]` point onto the closest position along a route.
 * Uses a local tangent-plane projection per segment for speed and sub-centimeter accuracy at city
 * and intercity scales, then measures final snap distance with exact Haversine math.
 */
export function projectPointOntoRoute(
  point: LngLat,
  route: RouteIndex | readonly LngLat[],
): RouteProjection {
  const [pLng, pLat] = assertValidLngLat(point, 'Query point');
  const index = ensureRouteIndex(route);
  const { points, cumulativeMeters, totalMeters } = index;

  let bestDistance = Infinity;
  let bestSnapped: [number, number] = [points[0]![0], points[0]![1]];
  let bestAlong = 0;
  let bestSegmentIndex = 0;

  for (let i = 0; i < points.length - 1; i += 1) {
    const [aLng, aLat] = points[i]!;
    const [bLng, bLat] = points[i + 1]!;
    const segLen = cumulativeMeters[i + 1]! - cumulativeMeters[i]!;
    if (segLen === 0) continue;

    // Local tangent-plane coordinates centered at segment start `A`.
    const midLatRad = ((aLat + bLat) / 2) * DEG_TO_RAD;
    const metersPerDegLng = METERS_PER_DEGREE_LAT * Math.max(1e-6, Math.cos(midLatRad));

    // Handle longitude wrapping across the antimeridian cleanly.
    let dLngAB = bLng - aLng;
    if (dLngAB > 180) dLngAB -= 360;
    if (dLngAB < -180) dLngAB += 360;
    let dLngAP = pLng - aLng;
    if (dLngAP > 180) dLngAP -= 360;
    if (dLngAP < -180) dLngAP += 360;

    const abX = dLngAB * metersPerDegLng;
    const abY = (bLat - aLat) * METERS_PER_DEGREE_LAT;
    const abLenSq = abX * abX + abY * abY;

    let t = 0;
    if (abLenSq > 0) {
      const apX = dLngAP * metersPerDegLng;
      const apY = (pLat - aLat) * METERS_PER_DEGREE_LAT;
      t = (apX * abX + apY * abY) / abLenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    let snappedLng = aLng + dLngAB * t;
    if (snappedLng > 180) snappedLng -= 360;
    if (snappedLng < -180) snappedLng += 360;
    const snappedLat = aLat + (bLat - aLat) * t;
    const snapped: [number, number] = [normalizeZero(snappedLng), normalizeZero(snappedLat)];
    const dist = haversineDistanceMeters([pLng, pLat], snapped);

    if (dist < bestDistance) {
      bestDistance = dist;
      bestSnapped = snapped;
      bestAlong = cumulativeMeters[i]! + segLen * t;
      bestSegmentIndex = i;
    }
  }

  const fraction = Math.min(1, Math.max(0, bestAlong / totalMeters));
  return {
    snappedPoint: bestSnapped,
    distanceFromRouteMeters: bestDistance,
    distanceAlongMeters: bestAlong,
    fraction,
    segmentIndex: bestSegmentIndex,
  };
}

/** Returns the interpolated GeoJSON coordinate at normalised route progress `fraction` in `[0, 1]`. */
export function pointAtFraction(
  route: RouteIndex | readonly LngLat[],
  fraction: number,
): [number, number] {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new RangeError('fraction must be a finite number between 0 and 1');
  }
  const index = ensureRouteIndex(route);
  const { points, cumulativeMeters, totalMeters } = index;
  if (fraction === 0) return [points[0]![0], points[0]![1]];
  if (fraction === 1) {
    const last = points[points.length - 1]!;
    return [last[0], last[1]];
  }
  const target = fraction * totalMeters;
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = cumulativeMeters[i]!;
    const end = cumulativeMeters[i + 1]!;
    if (target <= end && end > start) {
      const t = (target - start) / (end - start);
      const [aLng, aLat] = points[i]!;
      const [bLng, bLat] = points[i + 1]!;
      let dLng = bLng - aLng;
      if (dLng > 180) dLng -= 360;
      if (dLng < -180) dLng += 360;
      let lng = aLng + dLng * t;
      if (lng > 180) lng -= 360;
      if (lng < -180) lng += 360;
      return [normalizeZero(lng), normalizeZero(aLat + (bLat - aLat) * t)];
    }
  }
  const last = points[points.length - 1]!;
  return [last[0], last[1]];
}

/** Extracts the sub-route between `[startFraction, endFraction]` (`0 <= start < end <= 1`). */
export function sliceRouteByFraction(
  route: RouteIndex | readonly LngLat[],
  startFraction: number,
  endFraction: number,
): [number, number][] {
  if (
    !Number.isFinite(startFraction) ||
    !Number.isFinite(endFraction) ||
    startFraction < 0 ||
    endFraction > 1 ||
    startFraction >= endFraction
  ) {
    throw new RangeError('Expected 0 <= startFraction < endFraction <= 1');
  }
  const index = ensureRouteIndex(route);
  const { points, cumulativeMeters, totalMeters } = index;
  const startMeters = startFraction * totalMeters;
  const endMeters = endFraction * totalMeters;

  const slice: [number, number][] = [pointAtFraction(index, startFraction)];
  for (let i = 1; i < points.length - 1; i += 1) {
    const d = cumulativeMeters[i]!;
    if (d > startMeters && d < endMeters) {
      slice.push([points[i]![0], points[i]![1]]);
    }
  }
  slice.push(pointAtFraction(index, endFraction));
  return dedupeConsecutive(slice);
}
