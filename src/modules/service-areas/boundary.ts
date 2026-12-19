import { createHash } from 'node:crypto';

/**
 * Validation and normalisation of service-area boundaries (GeoJSON Polygon or MultiPolygon,
 * coordinates `[longitude, latitude]`).
 *
 * What is checked here: structure, coordinate ranges, closed rings, a sane size, and that the
 * shape lies inside its country (which catches swapped latitude/longitude). What is NOT checked
 * here: self-intersection and overlapping polygons. MongoDB's 2dsphere index rejects those when the
 * boundary is stored (see service-area.service.ts), and that check is the authoritative one.
 *
 * MongoDB treats polygon edges as geodesics (great circles), not straight lines on a flat map. For a
 * dense boundary such as a city outline the difference is centimetres. Tests and callers must not
 * rely on points lying exactly on a long straight edge.
 */

export type Position = [number, number];
export type Ring = Position[];
export interface BoundaryGeometry {
  type: 'Polygon' | 'MultiPolygon';
  coordinates: Ring[] | Ring[][];
}

export interface NormalizedBoundary {
  geometry: BoundaryGeometry;
  polygonCount: number;
  vertexCount: number;
  /** `[minLongitude, minLatitude, maxLongitude, maxLatitude]` */
  bbox: [number, number, number, number];
  /** Approximate area in square kilometres (flat-earth estimate, good to about 1% at city scale). */
  areaKm2: number;
  /** SHA-256 of the normalised geometry. Equal hashes mean the same boundary. */
  hash: string;
  /** Things that were corrected rather than rejected, for example a reversed ring. */
  warnings: string[];
}

export class BoundaryError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid boundary: ${issues.join('; ')}`);
    this.name = 'BoundaryError';
  }
}

export const LIMITS = {
  maxVertices: 100_000,
  minAreaKm2: 0.01,
  maxAreaKm2: 25_000, // zones stay city-sized, never one polygon for a whole country
  maxSpanDegrees: 5,
  coordinateDecimals: 7, // about 1 cm
} as const;

/** Rough `[minLng, minLat, maxLng, maxLat]` of countries we operate in. A zone must fall inside. */
export const COUNTRY_BOUNDS: Readonly<Record<string, readonly [number, number, number, number]>> = {
  IN: [68, 6, 98, 38],
};

const EARTH_KM_PER_DEGREE = 111.195;

function isPosition(value: unknown): value is Position {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1])
  );
}

/** Signed area of a ring in square degrees. Positive means counter-clockwise. */
export function signedArea(ring: readonly Position[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    const [x1, y1] = ring[i] as Position;
    const [x2, y2] = ring[i + 1] as Position;
    sum += x1 * y2 - x2 * y1;
  }
  return sum / 2;
}

const round = (value: number): number => {
  const factor = 10 ** LIMITS.coordinateDecimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
};

function cleanRing(raw: unknown, where: string, issues: string[], warnings: string[]): Ring | null {
  if (!Array.isArray(raw)) {
    issues.push(`${where}: a ring must be an array of positions`);
    return null;
  }
  const ring: Ring = [];
  for (const [index, position] of raw.entries()) {
    if (!isPosition(position)) {
      issues.push(
        `${where}: position ${String(index)} must be [longitude, latitude] as finite numbers`,
      );
      return null;
    }
    const [lng, lat] = position;
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
      issues.push(
        `${where}: position ${String(index)} is outside the valid longitude/latitude range`,
      );
      return null;
    }
    const next: Position = [round(lng), round(lat)];
    const last = ring[ring.length - 1];
    if (last && last[0] === next[0] && last[1] === next[1]) continue; // drop repeated vertex
    ring.push(next);
  }
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (ring.length < 4 || !first || !last) {
    issues.push(`${where}: a ring needs at least 4 distinct positions including the closing one`);
    return null;
  }
  if (first[0] !== last[0] || first[1] !== last[1]) {
    issues.push(`${where}: the ring is not closed (first and last positions differ)`);
    return null;
  }
  if (ring.length < raw.length) {
    warnings.push(`${where}: removed ${String(raw.length - ring.length)} repeated vertices`);
  }
  return ring;
}

/**
 * Validates a boundary and returns it in canonical form: rounded to 7 decimals, repeated vertices
 * removed, exterior rings counter-clockwise and holes clockwise (RFC 7946). Throws BoundaryError
 * listing every problem found.
 */
export function normalizeBoundary(
  input: unknown,
  options: { countryCode?: string } = {},
): NormalizedBoundary {
  const issues: string[] = [];
  const warnings: string[] = [];

  if (typeof input !== 'object' || input === null)
    throw new BoundaryError(['boundary must be a GeoJSON geometry']);
  const { type, coordinates } = input as { type?: unknown; coordinates?: unknown };
  if (type !== 'Polygon' && type !== 'MultiPolygon') {
    throw new BoundaryError(['boundary type must be Polygon or MultiPolygon']);
  }
  if (!Array.isArray(coordinates) || coordinates.length === 0) {
    throw new BoundaryError(['boundary needs coordinates']);
  }

  const rawPolygons: unknown[] = type === 'Polygon' ? [coordinates] : coordinates;
  const polygons: Ring[][] = [];

  rawPolygons.forEach((rawPolygon, p) => {
    const label = type === 'Polygon' ? 'polygon' : `polygon ${String(p)}`;
    if (!Array.isArray(rawPolygon) || rawPolygon.length === 0) {
      issues.push(`${label}: needs at least an exterior ring`);
      return;
    }
    const rings: Ring[] = [];
    rawPolygon.forEach((rawRing: unknown, r) => {
      const where = r === 0 ? `${label} exterior ring` : `${label} hole ${String(r)}`;
      const ring = cleanRing(rawRing, where, issues, warnings);
      if (!ring) return;
      const area = signedArea(ring);
      if (area === 0) {
        issues.push(`${where}: the ring has no area`);
        return;
      }
      const wantCounterClockwise = r === 0;
      if (area > 0 !== wantCounterClockwise) {
        ring.reverse();
        warnings.push(`${where}: reversed to the GeoJSON winding order`);
      }
      rings.push(ring);
    });
    polygons.push(rings);
  });

  if (issues.length > 0) throw new BoundaryError(issues);

  let vertexCount = 0;
  let areaDeg2 = 0;
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const rings of polygons) {
    rings.forEach((ring, r) => {
      vertexCount += ring.length;
      areaDeg2 += r === 0 ? Math.abs(signedArea(ring)) : -Math.abs(signedArea(ring));
      for (const [lng, lat] of ring) {
        bbox[0] = Math.min(bbox[0], lng);
        bbox[1] = Math.min(bbox[1], lat);
        bbox[2] = Math.max(bbox[2], lng);
        bbox[3] = Math.max(bbox[3], lat);
      }
    });
  }

  const meanLat = (bbox[1] + bbox[3]) / 2;
  const areaKm2 =
    Math.round(areaDeg2 * EARTH_KM_PER_DEGREE ** 2 * Math.cos((meanLat * Math.PI) / 180) * 100) /
    100;

  if (vertexCount > LIMITS.maxVertices) {
    issues.push(
      `boundary has ${String(vertexCount)} vertices; the limit is ${String(LIMITS.maxVertices)}`,
    );
  }
  if (areaKm2 < LIMITS.minAreaKm2)
    issues.push(`boundary area ${String(areaKm2)} km2 is below the minimum`);
  if (areaKm2 > LIMITS.maxAreaKm2) {
    issues.push(
      `boundary area ${String(areaKm2)} km2 is above ${String(LIMITS.maxAreaKm2)} km2; use bounded, city-sized zones`,
    );
  }
  if (bbox[2] - bbox[0] > LIMITS.maxSpanDegrees || bbox[3] - bbox[1] > LIMITS.maxSpanDegrees) {
    issues.push(
      `boundary spans more than ${String(LIMITS.maxSpanDegrees)} degrees; use bounded zones`,
    );
  }

  const country = options.countryCode ? COUNTRY_BOUNDS[options.countryCode] : undefined;
  if (
    country &&
    (bbox[0] < country[0] || bbox[1] < country[1] || bbox[2] > country[2] || bbox[3] > country[3])
  ) {
    issues.push(
      `boundary lies outside ${String(options.countryCode)} (check that coordinates are [longitude, latitude], not [latitude, longitude])`,
    );
  }
  if (issues.length > 0) throw new BoundaryError(issues);

  const geometry: BoundaryGeometry =
    type === 'Polygon'
      ? { type: 'Polygon', coordinates: polygons[0] as Ring[] }
      : { type: 'MultiPolygon', coordinates: polygons };

  return {
    geometry,
    polygonCount: polygons.length,
    vertexCount,
    bbox,
    areaKm2,
    hash: createHash('sha256').update(JSON.stringify(geometry)).digest('hex'),
    warnings,
  };
}
