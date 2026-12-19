import { readFileSync } from 'node:fs';
import {
  BoundaryError,
  LIMITS,
  normalizeBoundary,
  signedArea,
  type Position,
} from '../../../src/modules/service-areas/boundary.js';
import {
  createServiceAreaSchema,
  locateSchema,
  pointSchema,
  zoneCodeSchema,
} from '../../../src/modules/service-areas/service-area.validation.js';

/** Counter-clockwise square with its lower-left corner at (lng, lat). */
const square = (lng: number, lat: number, size: number): Position[] => [
  [lng, lat],
  [lng + size, lat],
  [lng + size, lat + size],
  [lng, lat + size],
  [lng, lat],
];
const polygon = (...rings: Position[][]) => ({ type: 'Polygon' as const, coordinates: rings });

const issuesOf = (input: unknown, options?: { countryCode?: string }): string[] => {
  try {
    normalizeBoundary(input, options);
  } catch (error) {
    if (error instanceof BoundaryError) return [...error.issues];
    throw error;
  }
  return [];
};

describe('normalizeBoundary: accepted shapes', () => {
  it('accepts a polygon and reports size, bounding box and area', () => {
    const result = normalizeBoundary(polygon(square(72.8, 21.15, 0.1)), { countryCode: 'IN' });
    expect(result.geometry.type).toBe('Polygon');
    expect(result.polygonCount).toBe(1);
    expect(result.vertexCount).toBe(5);
    expect(result.bbox).toEqual([72.8, 21.15, 72.9, 21.25]);
    // 0.1 deg x 0.1 deg near 21.2 N: 11.12 km x 10.36 km
    expect(result.areaKm2).toBeGreaterThan(114);
    expect(result.areaKm2).toBeLessThan(117);
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.warnings).toEqual([]);
  });

  it('accepts a multipolygon and counts every part', () => {
    const result = normalizeBoundary({
      type: 'MultiPolygon',
      coordinates: [[square(72.8, 21.15, 0.05)], [square(72.9, 21.2, 0.05)]],
    });
    expect(result.geometry.type).toBe('MultiPolygon');
    expect(result.polygonCount).toBe(2);
    expect(result.vertexCount).toBe(10);
  });

  it('accepts a polygon with a hole and subtracts the hole from the area', () => {
    const hole = square(72.82, 21.17, 0.02).reverse(); // clockwise
    const solid = normalizeBoundary(polygon(square(72.8, 21.15, 0.1)));
    const holed = normalizeBoundary(polygon(square(72.8, 21.15, 0.1), hole));
    expect(holed.areaKm2).toBeLessThan(solid.areaKm2);
    expect(holed.vertexCount).toBe(10);
  });

  it('rounds coordinates to 7 decimals, so equal shapes get equal hashes', () => {
    const a = normalizeBoundary(polygon(square(72.8, 21.15, 0.1)));
    const noisy = square(72.8000000001, 21.15, 0.1).map(([x, y]) => [x, y + 1e-11] as Position);
    noisy[4] = noisy[0] as Position;
    expect(normalizeBoundary(polygon(noisy)).hash).toBe(a.hash);
  });

  it('gives different shapes different hashes', () => {
    expect(normalizeBoundary(polygon(square(72.8, 21.15, 0.1))).hash).not.toBe(
      normalizeBoundary(polygon(square(72.8, 21.15, 0.11))).hash,
    );
  });
});

describe('normalizeBoundary: corrections', () => {
  it('reverses a clockwise exterior ring to the GeoJSON winding order', () => {
    const clockwise = square(72.8, 21.15, 0.1).reverse();
    const result = normalizeBoundary(polygon(clockwise));
    expect(
      signedArea((result.geometry.coordinates as Position[][])[0] as Position[]),
    ).toBeGreaterThan(0);
    expect(result.warnings.join()).toContain('reversed');
    // Same shape, either way round, gives the same boundary and hash.
    expect(result.hash).toBe(normalizeBoundary(polygon(square(72.8, 21.15, 0.1))).hash);
  });

  it('reverses a counter-clockwise hole', () => {
    const result = normalizeBoundary(polygon(square(72.8, 21.15, 0.1), square(72.82, 21.17, 0.02)));
    const rings = result.geometry.coordinates as Position[][];
    expect(signedArea(rings[0] as Position[])).toBeGreaterThan(0);
    expect(signedArea(rings[1] as Position[])).toBeLessThan(0);
  });

  it('removes repeated vertices and says so', () => {
    const ring = square(72.8, 21.15, 0.1);
    ring.splice(2, 0, ring[1] as Position, ring[1] as Position);
    const result = normalizeBoundary(polygon(ring));
    expect(result.vertexCount).toBe(5);
    expect(result.warnings.join()).toContain('removed 2 repeated vertices');
  });
});

describe('normalizeBoundary: rejected input', () => {
  it.each([
    ['null', null],
    ['a string', 'POLYGON((0 0))'],
    ['a Point', { type: 'Point', coordinates: [72.8, 21.1] }],
    [
      'a LineString',
      {
        type: 'LineString',
        coordinates: [
          [72.8, 21.1],
          [72.9, 21.2],
        ],
      },
    ],
    [
      'a Feature (unwrap it first)',
      { type: 'Feature', geometry: polygon(square(72.8, 21.15, 0.1)) },
    ],
    ['no coordinates', { type: 'Polygon' }],
    ['empty coordinates', { type: 'Polygon', coordinates: [] }],
  ])('rejects %s', (_label, input) => {
    expect(issuesOf(input).length).toBeGreaterThan(0);
  });

  it('rejects an unclosed ring', () => {
    expect(issuesOf(polygon(square(72.8, 21.15, 0.1).slice(0, 4)))).toEqual([
      'polygon exterior ring: the ring is not closed (first and last positions differ)',
    ]);
  });

  it('rejects a ring with too few positions', () => {
    const triangleWithoutBody: Position[] = [
      [72.8, 21.15],
      [72.9, 21.15],
      [72.8, 21.15],
    ];
    expect(issuesOf(polygon(triangleWithoutBody))[0]).toContain('at least 4 distinct positions');
  });

  it('rejects a ring with no area (all points on one line)', () => {
    const flat: Position[] = [
      [72.8, 21.15],
      [72.85, 21.15],
      [72.9, 21.15],
      [72.8, 21.15],
    ];
    expect(issuesOf(polygon(flat))[0]).toContain('no area');
  });

  it.each([
    ['a third (altitude) value', [72.8, 21.15, 10]],
    ['strings', ['72.8', '21.15']],
    ['NaN', [Number.NaN, 21.15]],
    ['Infinity', [Number.POSITIVE_INFINITY, 21.15]],
    ['a single number', [72.8]],
  ])('rejects a position with %s', (_label, position) => {
    const ring = square(72.8, 21.15, 0.1) as unknown[];
    ring[1] = position;
    expect(issuesOf(polygon(ring as Position[]))[0]).toContain('must be [longitude, latitude]');
  });

  it.each([
    ['longitude above 180', [181, 21.15]],
    ['longitude below -180', [-181, 21.15]],
    ['latitude above 90', [72.8, 91]],
    ['latitude below -90', [72.8, -91]],
  ])('rejects %s', (_label, position) => {
    const ring = square(72.8, 21.15, 0.1);
    ring[1] = position as Position;
    expect(issuesOf(polygon(ring))[0]).toContain('outside the valid longitude/latitude range');
  });

  it('reports every problem at once, not just the first', () => {
    const open = square(72.8, 21.15, 0.1).slice(0, 4);
    const bad = square(72.8, 21.15, 0.1);
    bad[2] = [200, 21.2];
    expect(issuesOf({ type: 'MultiPolygon', coordinates: [[open], [bad]] })).toHaveLength(2);
  });
});

describe('normalizeBoundary: size and country limits', () => {
  it('catches latitude and longitude written the wrong way round (India)', () => {
    const swapped = square(21.15, 72.8, 0.1); // [lat, lng] order
    expect(issuesOf(polygon(swapped), { countryCode: 'IN' })[0]).toContain('outside IN');
    expect(issuesOf(polygon(swapped))).toEqual([]); // without a country there is nothing to compare with
  });

  it('rejects a zone outside the country, even if it is valid elsewhere', () => {
    expect(issuesOf(polygon(square(-0.1, 51.5, 0.1)), { countryCode: 'IN' })[0]).toContain(
      'outside IN',
    );
  });

  it('rejects an area that is too small', () => {
    expect(issuesOf(polygon(square(72.8, 21.15, 0.0001)))[0]).toContain('below the minimum');
  });

  it('rejects an area that is too large, and one spanning too many degrees', () => {
    const huge = issuesOf(polygon(square(72, 21, 3)));
    expect(huge.some((issue) => issue.includes('above'))).toBe(true);
    const wide = issuesOf(polygon(square(70, 20, LIMITS.maxSpanDegrees + 1)));
    expect(wide.some((issue) => issue.includes('spans more than'))).toBe(true);
  });

  it('rejects a boundary with too many vertices', () => {
    const points: Position[] = [];
    const count = LIMITS.maxVertices + 10;
    for (let i = 0; i < count; i += 1) {
      const angle = (2 * Math.PI * i) / count;
      points.push([72.85 + 0.1 * Math.cos(angle), 21.2 + 0.1 * Math.sin(angle)]);
    }
    points.push(points[0] as Position);
    expect(issuesOf(polygon(points)).some((issue) => issue.includes('vertices; the limit'))).toBe(
      true,
    );
  });
});

describe('the Surat boundary file in the repository', () => {
  const file = JSON.parse(readFileSync('data/service-areas/IN-GJ-SUR-MAIN.geojson', 'utf8')) as {
    type: string;
    properties: Record<string, unknown>;
    geometry: unknown;
  };

  it('is a Feature naming its city and zone', () => {
    expect(file.type).toBe('Feature');
    expect(file.properties).toMatchObject({
      countryCode: 'IN',
      stateCode: 'GJ',
      cityCode: 'SUR',
      zoneCode: 'MAIN',
    });
    expect(file.properties['source']).toEqual(expect.stringContaining('SURAT.geojson'));
  });

  it('is already normalised: valid, no corrections needed, and the stored hash matches', () => {
    const result = normalizeBoundary(file.geometry, { countryCode: 'IN' });
    expect(result.warnings).toEqual([]);
    expect(result.hash).toBe(file.properties['boundaryHash']);
    expect(result.polygonCount).toBe(3);
    expect(result.areaKm2).toBeGreaterThan(400);
    expect(result.areaKm2).toBeLessThan(430);
    expect(result.bbox[0]).toBeGreaterThan(72.6);
    expect(result.bbox[2]).toBeLessThan(73.1);
    expect(result.bbox[1]).toBeGreaterThan(21);
    expect(result.bbox[3]).toBeLessThan(21.4);
  });
});

describe('input schemas', () => {
  it('normalises zone codes', () => {
    expect(zoneCodeSchema.parse(' main ')).toBe('MAIN');
    expect(zoneCodeSchema.parse('south_ext')).toBe('SOUTH_EXT');
    for (const bad of ['', 'M', '1MAIN', 'MAIN ZONE', 'A'.repeat(17)]) {
      expect(zoneCodeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts points as [longitude, latitude] within range', () => {
    expect(pointSchema.parse([72.83, 21.17])).toEqual([72.83, 21.17]);
    for (const bad of [
      [72.83],
      [72.83, 21.17, 5],
      [181, 0],
      [0, 91],
      ['72', '21'],
      [Number.NaN, 0],
      null,
    ]) {
      expect(pointSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('locate needs a point and accepts an optional city id, nothing else', () => {
    expect(locateSchema.safeParse({ point: [72.83, 21.17] }).success).toBe(true);
    expect(
      locateSchema.safeParse({ point: [72.83, 21.17], cityId: '507f1f77bcf86cd799439011' }).success,
    ).toBe(true);
    expect(locateSchema.safeParse({ point: [72.83, 21.17], cityId: 'nope' }).success).toBe(false);
    expect(locateSchema.safeParse({ point: [72.83, 21.17], extra: 1 }).success).toBe(false);
  });

  it('create needs a city id, zone code, name and boundary, and rejects unknown fields', () => {
    const base = {
      cityId: '507f1f77bcf86cd799439011',
      zoneCode: 'main',
      name: 'Zone',
      boundary: {},
    };
    expect(createServiceAreaSchema.parse(base).zoneCode).toBe('MAIN');
    expect(createServiceAreaSchema.safeParse({ ...base, status: 'active' }).success).toBe(false);
    expect(createServiceAreaSchema.safeParse({ ...base, name: '' }).success).toBe(false);
    expect(createServiceAreaSchema.safeParse({ ...base, cityId: 'x' }).success).toBe(false);
  });
});
