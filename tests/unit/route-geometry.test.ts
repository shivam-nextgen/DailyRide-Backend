import {
  buildRouteIndex,
  decodePolyline,
  encodePolyline,
  haversineDistanceMeters,
  pointAtFraction,
  pointsToLineString,
  projectPointOntoRoute,
  routeLengthMeters,
  sliceRouteByFraction,
  type LngLat,
} from '../../src/utils/route-geometry.js';

describe('polyline encode/decode', () => {
  // Official reference example from Google Encoded Polyline Algorithm documentation:
  // (38.5, -120.2), (40.7, -120.95), (43.252, -126.453) -> GeoJSON [lng, lat]
  const referencePoints: LngLat[] = [
    [-120.2, 38.5],
    [-120.95, 40.7],
    [-126.453, 43.252],
  ];
  const referenceEncoded = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';

  it('matches Google official reference encoding and decoding', () => {
    expect(encodePolyline(referencePoints)).toBe(referenceEncoded);
    expect(decodePolyline(referenceEncoded)).toEqual(referencePoints);
  });

  it('handles empty inputs cleanly', () => {
    expect(encodePolyline([])).toBe('');
    expect(decodePolyline('')).toEqual([]);
  });

  it('round-trips arbitrary deterministic India routes within precision tolerance (property check)', () => {
    // Deterministic LCG PRNG so tests never flake.
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };

    for (let trial = 0; trial < 25; trial += 1) {
      const length = 2 + Math.floor(rand() * 15);
      const pts: [number, number][] = [];
      let lng = 72.7 + rand() * 0.3;
      let lat = 21.1 + rand() * 0.3;
      for (let i = 0; i < length; i += 1) {
        pts.push([lng, lat]);
        lng += (rand() - 0.5) * 0.05;
        lat += (rand() - 0.5) * 0.05;
      }
      const decoded = decodePolyline(encodePolyline(pts, 5), 5);
      expect(decoded).toHaveLength(pts.length);
      for (let i = 0; i < pts.length; i += 1) {
        expect(Math.abs(decoded[i]![0] - pts[i]![0])).toBeLessThanOrEqual(5.1e-6);
        expect(Math.abs(decoded[i]![1] - pts[i]![1])).toBeLessThanOrEqual(5.1e-6);
      }
    }
  });

  it('supports precision 6', () => {
    const pts: LngLat[] = [
      [72.840712, 21.204913],
      [72.771123, 21.141845],
    ];
    expect(decodePolyline(encodePolyline(pts, 6), 6)).toEqual(pts);
  });

  it('rejects malformed, truncated, invalid-char, and out-of-range polylines', () => {
    expect(() => decodePolyline('_p~iF')).toThrow(/unexpected end/);
    expect(() => decodePolyline('!invalid')).toThrow(/invalid character/);
    expect(() => encodePolyline([[181, 21]])).toThrow(/valid bounds/);
    expect(() => encodePolyline([[72, -91]])).toThrow(/valid bounds/);
    expect(() => encodePolyline([[Number.NaN, 21]])).toThrow(/valid bounds/);
    expect(() => encodePolyline([], 0)).toThrow(RangeError);
    expect(() => decodePolyline('abc', 9)).toThrow(RangeError);
  });
});

describe('distances and GeoJSON LineString', () => {
  it('returns 0 for identical points and reasonable Surat distance', () => {
    const station: LngLat = [72.8407, 21.2049];
    const airport: LngLat = [72.7418, 21.1141];
    expect(haversineDistanceMeters(station, station)).toBe(0);
    // ~14.4 km straight-line across Surat.
    const dist = haversineDistanceMeters(station, airport);
    expect(dist).toBeGreaterThan(14_000);
    expect(dist).toBeLessThan(15_000);
  });

  it('strips consecutive duplicates and rejects degenerate LineStrings', () => {
    const line = pointsToLineString([
      [72.8, 21.2],
      [72.8, 21.2],
      [72.79, 21.19],
      [72.79, 21.19],
    ]);
    expect(line).toEqual({
      type: 'LineString',
      coordinates: [
        [72.8, 21.2],
        [72.79, 21.19],
      ],
    });
    expect(() => pointsToLineString([[72.8, 21.2]])).toThrow(/at least 2 distinct/);
    expect(() =>
      pointsToLineString([
        [72.8, 21.2],
        [72.8, 21.2],
      ]),
    ).toThrow(/at least 2 distinct/);
  });

  it('computes routeLengthMeters consistently with buildRouteIndex', () => {
    const route: LngLat[] = [
      [72.8407, 21.2049],
      [72.7933, 21.1959],
      [72.7711, 21.1418],
      [72.7418, 21.1141],
    ];
    expect(routeLengthMeters(route)).toBeCloseTo(buildRouteIndex(route).totalMeters, 6);
    expect(routeLengthMeters([])).toBe(0);
    expect(routeLengthMeters([[72.8, 21.2]])).toBe(0);
  });
});

describe('projectPointOntoRoute', () => {
  const suratRoute: LngLat[] = [
    [72.84, 21.2],
    [72.79, 21.2],
    [72.74, 21.2],
  ];

  it('projects origin, midpoint, and destination exactly', () => {
    const index = buildRouteIndex(suratRoute);

    const atStart = projectPointOntoRoute(suratRoute[0]!, index);
    expect(atStart.fraction).toBe(0);
    expect(atStart.distanceFromRouteMeters).toBe(0);
    expect(atStart.segmentIndex).toBe(0);

    const atMid = projectPointOntoRoute(suratRoute[1]!, index);
    expect(atMid.fraction).toBeCloseTo(0.5, 4);
    expect(atMid.distanceFromRouteMeters).toBeLessThan(0.01);

    const atEnd = projectPointOntoRoute(suratRoute[2]!, index);
    expect(atEnd.fraction).toBeCloseTo(1, 6);
    expect(atEnd.distanceFromRouteMeters).toBe(0);
  });

  it('clamps points beyond start/end to origin/destination', () => {
    const before = projectPointOntoRoute([72.9, 21.2], suratRoute);
    expect(before.fraction).toBe(0);
    expect(before.snappedPoint).toEqual([72.84, 21.2]);

    const after = projectPointOntoRoute([72.7, 21.2], suratRoute);
    expect(after.fraction).toBe(1);
    expect(after.snappedPoint).toEqual([72.74, 21.2]);
  });

  it('measures perpendicular offset accurately and preserves forward order', () => {
    // Shift north by ~0.001 degree (~111 m) near the middle of segment 0.
    const pickup = projectPointOntoRoute([72.815, 21.201], suratRoute);
    const drop = projectPointOntoRoute([72.765, 21.199], suratRoute);
    expect(pickup.distanceFromRouteMeters).toBeGreaterThan(105);
    expect(pickup.distanceFromRouteMeters).toBeLessThan(118);
    expect(drop.distanceFromRouteMeters).toBeGreaterThan(105);
    expect(drop.distanceFromRouteMeters).toBeLessThan(118);
    expect(pickup.fraction).toBeLessThan(drop.fraction);
    expect(pickup.fraction).toBeCloseTo(0.25, 2);
    expect(drop.fraction).toBeCloseTo(0.75, 2);
  });

  it('handles self-crossing / loop routes deterministically without NaN', () => {
    const loop: LngLat[] = [
      [72.8, 21.18],
      [72.82, 21.18],
      [72.82, 21.2],
      [72.8, 21.2],
      [72.8, 21.18],
    ];
    const proj = projectPointOntoRoute([72.8, 21.18], loop);
    expect(Number.isFinite(proj.fraction)).toBe(true);
    expect(proj.distanceFromRouteMeters).toBe(0);
    expect(proj.fraction).toBe(0);
    expect(proj.segmentIndex).toBe(0);
  });

  it('handles routes crossing the antimeridian (±180° longitude)', () => {
    const pacificRoute: LngLat[] = [
      [179.99, 0],
      [-179.99, 0],
    ];
    const proj = projectPointOntoRoute([180, 0], pacificRoute);
    expect(proj.fraction).toBeCloseTo(0.5, 4);
    expect(proj.distanceFromRouteMeters).toBeLessThan(1);
  });

  it('rejects invalid query coordinates or degenerate routes', () => {
    expect(() => projectPointOntoRoute([200, 21], suratRoute)).toThrow(/valid bounds/);
    expect(() => buildRouteIndex([[72.8, 21.2]])).toThrow(/at least 2 distinct/);
  });
});

describe('pointAtFraction and sliceRouteByFraction', () => {
  const route: LngLat[] = [
    [72.84, 21.2],
    [72.79, 21.2],
    [72.74, 21.2],
  ];

  it('interpolates points accurately and slices sub-routes cleanly', () => {
    const index = buildRouteIndex(route);
    expect(pointAtFraction(index, 0)).toEqual([72.84, 21.2]);
    expect(pointAtFraction(index, 1)).toEqual([72.74, 21.2]);
    const mid = pointAtFraction(index, 0.5);
    expect(mid[0]).toBeCloseTo(72.79, 4);
    expect(mid[1]).toBeCloseTo(21.2, 4);

    const sliced = sliceRouteByFraction(index, 0.25, 0.75);
    expect(sliced.length).toBeGreaterThanOrEqual(3);
    expect(routeLengthMeters(sliced)).toBeCloseTo(index.totalMeters * 0.5, 0);
  });

  it('rejects out-of-range fractions', () => {
    expect(() => pointAtFraction(route, -0.1)).toThrow(RangeError);
    expect(() => pointAtFraction(route, 1.1)).toThrow(RangeError);
    expect(() => sliceRouteByFraction(route, 0.6, 0.4)).toThrow(RangeError);
    expect(() => sliceRouteByFraction(route, 0.5, 0.5)).toThrow(RangeError);
  });
});
