import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { runWithActor, type Actor } from '../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { seedCatalog } from '../../src/modules/catalog/catalog.seed.js';
import * as catalog from '../../src/modules/catalog/catalog.service.js';
import { ServiceAreaModel } from '../../src/modules/service-areas/service-area.model.js';
import { seedServiceAreas } from '../../src/modules/service-areas/service-area.seed.js';
import * as areas from '../../src/modules/service-areas/service-area.service.js';
import { assertSafeTestDatabase, useTestDatabase } from '../support/database.js';

jest.setTimeout(180_000);

const testDb = useTestDatabase();
beforeAll(async () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error('not connected');
  await applyIndexMigrations(db);
});

const ADMIN: Actor = { type: 'admin', id: '507f1f77bcf86cd799439011', ip: '203.0.113.9' };
const asAdmin = <T>(work: () => Promise<T>): Promise<T> => runWithActor(ADMIN, work);

const SURAT_FILE = 'data/service-areas/IN-GJ-SUR-MAIN.geojson';
const surat = JSON.parse(readFileSync(SURAT_FILE, 'utf8')) as {
  geometry: unknown;
  properties: { boundaryHash: string };
};

type Point = [number, number];
/** Counter-clockwise square with its lower-left corner at (lng, lat). */
const square = (lng: number, lat: number, size: number) => ({
  type: 'Polygon',
  coordinates: [
    [
      [lng, lat],
      [lng + size, lat],
      [lng + size, lat + size],
      [lng, lat + size],
      [lng, lat],
    ],
  ],
});

/** Surat (active) from the catalog seed, created fresh for each test. */
async function suratCity() {
  await seedCatalog();
  return catalog.getCityByCode('IN', 'GJ', 'SUR');
}

async function liveSurat() {
  const city = await suratCity();
  const draft = await asAdmin(() =>
    areas.createServiceAreaDraft({
      cityId: city.id,
      zoneCode: 'MAIN',
      name: 'Surat',
      boundary: surat.geometry,
    }),
  );
  await asAdmin(() => areas.activateServiceArea(draft.id));
  return { city, areaId: draft.id };
}

const locate = (point: Point, cityId?: string) =>
  areas.locateServiceArea({ point, ...(cityId ? { cityId } : {}) });

describe('creating versions', () => {
  it('stores the real Surat boundary (3 parts, 11 thousand vertices) as version 1 draft', async () => {
    const city = await suratCity();
    const draft = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'main',
        name: 'Surat',
        boundary: surat.geometry,
        source: 'SURAT.geojson',
      }),
    );
    expect(draft).toMatchObject({
      cityId: city.id,
      countryCode: 'IN',
      stateCode: 'GJ',
      cityCode: 'SUR',
      zoneCode: 'MAIN',
      version: 1,
      status: 'draft',
      polygonCount: 3,
      boundaryHash: surat.properties.boundaryHash,
      source: 'SURAT.geojson',
    });
    expect(draft.vertexCount).toBeGreaterThan(11_000);
    expect(draft.areaKm2).toBeGreaterThan(400);
    expect(draft.boundary.type).toBe('MultiPolygon');
    expect(draft).not.toHaveProperty('_id');
    expect(draft).not.toHaveProperty('__v');
  });

  it('records an audit entry with a fingerprint, not the coordinates', async () => {
    const city = await suratCity();
    await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'Surat',
        boundary: surat.geometry,
      }),
    );
    const entry = await AuditLogModel.findOne({ action: 'service_area.draft_created' }).lean();
    expect(entry).toMatchObject({
      actorType: 'admin',
      actorId: ADMIN.id,
      entity: 'serviceArea',
      newValue: {
        city: 'IN-GJ-SUR',
        zoneCode: 'MAIN',
        version: 1,
        polygons: 3,
        boundaryHash: surat.properties.boundaryHash,
      },
    });
    expect(JSON.stringify(entry).length).toBeLessThan(2000);
  });

  it('numbers versions per zone and refuses an identical boundary', async () => {
    const city = await suratCity();
    const create = (zoneCode: string, boundary: unknown) =>
      asAdmin(() =>
        areas.createServiceAreaDraft({ cityId: city.id, zoneCode, name: zoneCode, boundary }),
      );

    expect((await create('MAIN', square(72.8, 21.15, 0.1))).version).toBe(1);
    expect((await create('MAIN', square(72.8, 21.15, 0.11))).version).toBe(2);
    expect((await create('AIRPORT', square(72.74, 21.11, 0.02))).version).toBe(1); // zones count separately
    await expect(create('MAIN', square(72.8, 21.15, 0.1))).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('identical to version 1') as string,
    });
    expect(await ServiceAreaModel.countDocuments()).toBe(3);
  });

  it('rejects an unknown city and a boundary outside India (swapped latitude and longitude)', async () => {
    const city = await suratCity();
    await expect(
      asAdmin(() =>
        areas.createServiceAreaDraft({
          cityId: '507f1f77bcf86cd799439099',
          zoneCode: 'MAIN',
          name: 'X',
          boundary: square(72.8, 21.15, 0.1),
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', errors: [{ path: 'cityId' }] });

    const swapped = asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'X',
        boundary: square(21.15, 72.8, 0.1),
      }),
    );
    await expect(swapped).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      errors: [{ path: 'boundary' }],
    });
    await expect(swapped).rejects.toMatchObject({
      errors: [{ message: expect.stringContaining('outside IN') as string }],
    });
    expect(await ServiceAreaModel.countDocuments()).toBe(0);
  });

  it('rejects a self-intersecting polygon through MongoDB geometry validation', async () => {
    const city = await suratCity();
    // Edges cross at (1, 0) in lobe units, and the net area is not zero, so only MongoDB can tell it is invalid.
    const scale = (x: number, y: number): Point => [72.8 + x * 0.01, 21.15 + y * 0.01];
    const figure = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [4, 0],
          [4, 4],
          [1, 4],
          [1, -2],
          [0, -2],
          [0, 0],
        ].map(([x, y]) => scale(x as number, y as number)),
      ],
    };
    const attempt = asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'Bad',
        boundary: figure,
      }),
    );
    await expect(attempt).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Boundary geometry is invalid',
    });
    await expect(attempt).rejects.toMatchObject({ errors: [{ path: 'boundary' }] });
    expect(await ServiceAreaModel.countDocuments()).toBe(0);
    expect(await AuditLogModel.countDocuments({ action: 'service_area.draft_created' })).toBe(0);
  });

  it('refuses to write without an audit actor, and stores nothing', async () => {
    const city = await suratCity();
    await expect(
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'X',
        boundary: square(72.8, 21.15, 0.1),
      }),
    ).rejects.toThrow(/No audit actor/);
    expect(await ServiceAreaModel.countDocuments()).toBe(0);
  });

  it('keeps the boundary, its fingerprint and the version locked once stored', async () => {
    const city = await suratCity();
    const draft = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'X',
        boundary: square(72.8, 21.15, 0.1),
      }),
    );
    const attempts = [
      ServiceAreaModel.updateOne(
        { _id: draft.id },
        { $set: { boundary: square(72.9, 21.2, 0.1) } },
      ),
      ServiceAreaModel.updateOne({ _id: draft.id }, { $set: { 'boundary.coordinates': [] } }),
      ServiceAreaModel.updateOne({ _id: draft.id }, { $set: { version: 9 } }),
      ServiceAreaModel.updateOne({ _id: draft.id }, { $set: { boundaryHash: 'f'.repeat(64) } }),
      ServiceAreaModel.updateMany({}, { $unset: { zoneCode: 1 } }),
      ServiceAreaModel.replaceOne({ _id: draft.id }, { name: 'replaced' }),
    ];
    for (const attempt of attempts) await expect(attempt).rejects.toThrow(/locked/);

    const stored = await areas.getServiceArea(draft.id, { includeBoundary: true });
    expect(stored).toMatchObject({ version: 1, zoneCode: 'MAIN', boundary: { type: 'Polygon' } });
    expect(JSON.stringify((stored as { boundary: unknown }).boundary)).toContain('72.8');
    expect((stored as { boundaryHash: string }).boundaryHash).not.toBe('f'.repeat(64));
  });

  it('still allows the fields that are meant to change', async () => {
    const city = await suratCity();
    const draft = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'X',
        boundary: square(72.8, 21.15, 0.1),
      }),
    );
    await ServiceAreaModel.updateOne(
      { _id: draft.id },
      { $set: { name: 'Renamed', notes: 'checked' } },
    );
    expect(await areas.getServiceArea(draft.id)).toMatchObject({
      name: 'Renamed',
      notes: 'checked',
    });
  });
});
describe('activation, retirement and history', () => {
  it('activates a draft and retires the previous live version in the same step', async () => {
    const city = await suratCity();
    const make = (size: number) =>
      asAdmin(() =>
        areas.createServiceAreaDraft({
          cityId: city.id,
          zoneCode: 'MAIN',
          name: 'Surat',
          boundary: square(72.8, 21.15, size),
        }),
      );
    const v1 = await make(0.1);
    const v2 = await make(0.12);

    const live1 = await asAdmin(() => areas.activateServiceArea(v1.id));
    expect(live1).toMatchObject({ version: 1, status: 'active' });
    expect(live1.effectiveFrom).toBeInstanceOf(Date);

    const live2 = await asAdmin(() => areas.activateServiceArea(v2.id));
    expect(live2).toMatchObject({ version: 2, status: 'active' });
    const old = await areas.getServiceArea(v1.id);
    expect(old).toMatchObject({ status: 'retired' });
    expect(old.effectiveTo).toBeInstanceOf(Date);
    expect(await ServiceAreaModel.countDocuments({ status: 'active' })).toBe(1);

    const entry = await AuditLogModel.findOne({
      action: 'service_area.activated',
      entityId: v2.id,
    }).lean();
    expect(entry).toMatchObject({
      oldValue: { status: 'draft', liveVersion: 1 },
      newValue: { status: 'active', version: 2 },
    });
  });

  it('can roll back to an older version', async () => {
    const city = await suratCity();
    const v1 = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'S',
        boundary: square(72.8, 21.15, 0.1),
      }),
    );
    const v2 = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'S',
        boundary: square(72.8, 21.15, 0.12),
      }),
    );
    await asAdmin(() => areas.activateServiceArea(v1.id));
    await asAdmin(() => areas.activateServiceArea(v2.id));
    await asAdmin(() => areas.activateServiceArea(v1.id)); // back to v1
    expect((await areas.getServiceArea(v1.id)).status).toBe('active');
    expect((await areas.getServiceArea(v2.id)).status).toBe('retired');
    expect(await ServiceAreaModel.countDocuments({ status: 'active' })).toBe(1);
  });

  it('activating something already live does nothing and writes no audit entry', async () => {
    const { areaId } = await liveSurat();
    const before = await AuditLogModel.countDocuments();
    expect((await asAdmin(() => areas.activateServiceArea(areaId))).status).toBe('active');
    expect(await AuditLogModel.countDocuments()).toBe(before);
  });

  it('will not go live while the city is inactive', async () => {
    const { city, areaId } = await liveSurat();
    const second = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'S',
        boundary: square(72.8, 21.15, 0.1),
      }),
    );
    await asAdmin(() => areas.retireServiceArea(areaId));
    await asAdmin(() => catalog.setCityStatus(city.id, 'inactive'));
    await expect(asAdmin(() => areas.activateServiceArea(second.id))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect((await areas.getServiceArea(second.id)).status).toBe('draft');
  });

  it('retires the live version; the zone then serves nothing', async () => {
    const { areaId } = await liveSurat();
    const retired = await asAdmin(() => areas.retireServiceArea(areaId));
    expect(retired.status).toBe('retired');
    expect(await locate([72.8419, 21.2049])).toEqual([]);
    expect((await asAdmin(() => areas.retireServiceArea(areaId))).status).toBe('retired'); // repeat is harmless
  });

  it('refuses to retire a draft, and answers NOT_FOUND for unknown or malformed ids', async () => {
    const city = await suratCity();
    const draft = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'S',
        boundary: square(72.8, 21.15, 0.1),
      }),
    );
    await expect(asAdmin(() => areas.retireServiceArea(draft.id))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    for (const id of ['507f1f77bcf86cd799439099', 'nope', '']) {
      await expect(areas.getServiceArea(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(asAdmin(() => areas.activateServiceArea(id))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
  });

  it('ends with exactly one live version when two versions are activated at the same moment', async () => {
    const city = await suratCity();
    const make = (size: number) =>
      asAdmin(() =>
        areas.createServiceAreaDraft({
          cityId: city.id,
          zoneCode: 'MAIN',
          name: 'S',
          boundary: square(72.8, 21.15, size),
        }),
      );
    const [v1, v2, v3] = [await make(0.1), await make(0.11), await make(0.12)];
    await asAdmin(() => areas.activateServiceArea(v1.id));

    const results = await Promise.allSettled([
      asAdmin(() => areas.activateServiceArea(v2.id)),
      asAdmin(() => areas.activateServiceArea(v3.id)),
    ]);
    expect(await ServiceAreaModel.countDocuments({ status: 'active' })).toBe(1);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'CONFLICT' });
    }
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
  });

  it('lists versions without boundaries, newest first, with filters and pagination', async () => {
    const city = await suratCity();
    for (const size of [0.1, 0.11, 0.12]) {
      await asAdmin(() =>
        areas.createServiceAreaDraft({
          cityId: city.id,
          zoneCode: 'MAIN',
          name: 'S',
          boundary: square(72.8, 21.15, size),
        }),
      );
    }
    await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'AIRPORT',
        name: 'A',
        boundary: square(72.74, 21.11, 0.02),
      }),
    );

    const all = await areas.listServiceAreas({});
    expect(all.items.map((a) => `${a.zoneCode} v${String(a.version)}`)).toEqual([
      'AIRPORT v1',
      'MAIN v3',
      'MAIN v2',
      'MAIN v1',
    ]);
    expect(all.items.every((item) => !('boundary' in item))).toBe(true);
    expect(all.pagination).toMatchObject({ total: 4, totalPages: 1 });

    expect((await areas.listServiceAreas({ zoneCode: 'main' })).items).toHaveLength(3);
    expect((await areas.listServiceAreas({ status: 'active' })).items).toEqual([]);
    expect(
      (await areas.listServiceAreas({ limit: '2', page: '2' })).items.map((a) => a.version),
    ).toEqual([2, 1]);
  });
});

describe('locating a point: inside, outside and on the boundary', () => {
  const lng = 72.8;
  const lat = 21.15;
  const size = 0.02; // a 2.2 km square
  const oneMetre = 1 / 111_195; // degrees

  beforeEach(async () => {
    const city = await suratCity();
    const draft = await asAdmin(() =>
      areas.createServiceAreaDraft({
        cityId: city.id,
        zoneCode: 'MAIN',
        name: 'Square',
        boundary: square(lng, lat, size),
      }),
    );
    await asAdmin(() => areas.activateServiceArea(draft.id));
  });

  it('finds the zone for a point in the middle and returns metadata only', async () => {
    const [match] = await locate([lng + size / 2, lat + size / 2]);
    expect(match).toMatchObject({
      zoneCode: 'MAIN',
      cityCode: 'SUR',
      version: 1,
      status: 'active',
    });
    expect(match).not.toHaveProperty('boundary');
  });

  it('treats a point exactly on a corner as inside', async () => {
    for (const corner of [
      [lng, lat],
      [lng + size, lat],
      [lng + size, lat + size],
      [lng, lat + size],
    ] as Point[]) {
      expect(await locate(corner)).toHaveLength(1);
    }
  });

  it('is inside one metre in from each edge and outside one metre beyond it', async () => {
    const mid = (a: number) => a + size / 2;
    const inside: Point[] = [
      [mid(lng), lat + oneMetre],
      [mid(lng), lat + size - oneMetre],
      [lng + oneMetre, mid(lat)],
      [lng + size - oneMetre, mid(lat)],
    ];
    const outside: Point[] = [
      [mid(lng), lat - oneMetre],
      [mid(lng), lat + size + oneMetre],
      [lng - oneMetre, mid(lat)],
      [lng + size + oneMetre, mid(lat)],
    ];
    for (const point of inside) expect(await locate(point)).toHaveLength(1);
    for (const point of outside) expect(await locate(point)).toEqual([]);
  });

  it('is outside for far-away points, the poles and the antimeridian', async () => {
    for (const point of [
      [72.8777, 19.076],
      [0, 0],
      [-72.8, -21.15],
      [180, 0],
      [72.81, 90],
    ] as Point[]) {
      expect(await locate(point)).toEqual([]);
    }
  });

  it('rejects malformed points', async () => {
    for (const point of [[72.8], [72.8, 21.15, 1], [181, 0], [0, 91], ['a', 'b'], null]) {
      await expect(areas.locateServiceArea({ point })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    }
  });

  it('does not match a draft or retired zone', async () => {
    await ServiceAreaModel.collection.updateMany({}, { $set: { status: 'retired' } });
    expect(await locate([lng + size / 2, lat + size / 2])).toEqual([]);
  });
});

describe('locating a point with the real Surat boundary', () => {
  beforeEach(async () => {
    await liveSurat();
  });

  it.each([
    ['Surat Railway Station', [72.8419, 21.2049]],
    ['Adajan', [72.7933, 21.1959]],
    ['Vesu', [72.77, 21.14]],
    ['Varachha', [72.859, 21.209]],
    ['Katargam', [72.83, 21.225]],
    ['Sachin', [72.835, 21.09]],
    ['Surat Airport', [72.7418, 21.1141]],
  ] as [string, Point][])('%s is inside Surat', async (_name, point) => {
    expect(await locate(point)).toHaveLength(1);
  });

  it.each([
    ['Navsari', [72.9279, 20.9467]],
    ['Mumbai', [72.8777, 19.076]],
    ['Ahmedabad', [72.5714, 23.0225]],
    ['Bardoli', [73.1124, 21.1214]],
    ['Kim', [72.94, 21.37]],
    ['Hazira', [72.65, 21.11]],
  ] as [string, Point][])('%s is outside Surat', async (_name, point) => {
    expect(await locate(point)).toEqual([]);
  });

  it('every vertex of the boundary counts as inside', async () => {
    const coordinates = (surat.geometry as { coordinates: Point[][][] }).coordinates;
    const sample: Point[] = coordinates.flatMap((part) =>
      (part[0] as Point[]).filter((_p, i) => i % 400 === 0),
    );
    expect(sample.length).toBeGreaterThan(20);
    for (const vertex of sample) expect(await locate(vertex)).toHaveLength(1);
  });

  it('uses the 2dsphere index, not a collection scan', async () => {
    const plan = await ServiceAreaModel.find({
      status: 'active',
      boundary: { $geoIntersects: { $geometry: { type: 'Point', coordinates: [72.84, 21.2] } } },
    })
      .select('-boundary')
      .explain('queryPlanner');
    const text = JSON.stringify(plan);
    expect(text).toContain('boundary_2dsphere');
    expect(text).not.toContain('COLLSCAN');
  });
});

describe('several cities', () => {
  it('returns the zone of the city a point belongs to, and honours a city filter', async () => {
    const surat = await suratCity();
    await asAdmin(async () => {
      await catalog.createState({
        countryCode: 'IN',
        stateCode: 'MH',
        name: 'Maharashtra',
        status: 'active',
      });
    });
    const mumbai = await asAdmin(() =>
      catalog.createCity({
        countryCode: 'IN',
        stateCode: 'MH',
        cityCode: 'MUM',
        name: 'Mumbai',
        status: 'active',
      }),
    );
    const make = async (cityId: string, boundary: unknown) => {
      const draft = await asAdmin(() =>
        areas.createServiceAreaDraft({ cityId, zoneCode: 'MAIN', name: 'Zone', boundary }),
      );
      await asAdmin(() => areas.activateServiceArea(draft.id));
    };
    await make(surat.id, square(72.8, 21.15, 0.1));
    await make(mumbai.id, square(72.85, 19.0, 0.1));

    expect((await locate([72.85, 21.2])).map((m) => m.cityCode)).toEqual(['SUR']);
    expect((await locate([72.9, 19.05])).map((m) => m.cityCode)).toEqual(['MUM']);
    expect(await locate([72.85, 20.0])).toEqual([]);
    expect(await locate([72.85, 21.2], mumbai.id)).toEqual([]); // inside Surat, but only Mumbai was asked for
  });

  it('lists every live zone that contains a point when zones of two cities overlap', async () => {
    const surat = await suratCity();
    await asAdmin(() =>
      catalog.createState({
        countryCode: 'IN',
        stateCode: 'MH',
        name: 'Maharashtra',
        status: 'active',
      }),
    );
    const other = await asAdmin(() =>
      catalog.createCity({
        countryCode: 'IN',
        stateCode: 'MH',
        cityCode: 'NAV',
        name: 'Overlap',
        status: 'active',
      }),
    );
    for (const [cityId, size] of [
      [surat.id, 0.1],
      [other.id, 0.2],
    ] as const) {
      const draft = await asAdmin(() =>
        areas.createServiceAreaDraft({
          cityId,
          zoneCode: 'MAIN',
          name: 'Z',
          boundary: square(72.8, 21.15, size),
        }),
      );
      await asAdmin(() => areas.activateServiceArea(draft.id));
    }
    expect((await locate([72.85, 21.2])).map((m) => m.cityCode)).toEqual(['NAV', 'SUR']);
  });
});

describe('seedServiceAreas', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dailyride-areas-'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const writeFeature = (boundary: unknown, properties: object = {}) =>
    writeFileSync(
      join(directory, 'IN-GJ-SUR-TEST.geojson'),
      JSON.stringify({
        type: 'Feature',
        properties: {
          countryCode: 'IN',
          stateCode: 'GJ',
          cityCode: 'SUR',
          zoneCode: 'TEST',
          name: 'Test zone',
          ...properties,
        },
        geometry: boundary,
      }),
    );

  it('loads the repository boundary file for Surat and makes it live', async () => {
    await suratCity();
    const result = await seedServiceAreas('data/service-areas');
    expect(result).toEqual({ created: ['IN-GJ-SUR/MAIN v1'], unchanged: [] });
    const [match] = await locate([72.8419, 21.2049]);
    expect(match).toMatchObject({
      zoneCode: 'MAIN',
      version: 1,
      boundaryHash: surat.properties.boundaryHash,
    });
    const audit = await AuditLogModel.find({ actorId: 'seed' }).lean();
    expect(audit.map((a) => a.action).sort()).toEqual(
      expect.arrayContaining(['service_area.activated', 'service_area.draft_created']),
    );
  });

  it('is idempotent, and a changed boundary becomes the next version while keeping the history', async () => {
    await suratCity();
    writeFeature(square(72.8, 21.15, 0.1));
    expect((await seedServiceAreas(directory)).created).toEqual(['IN-GJ-SUR/TEST v1']);
    expect((await seedServiceAreas(directory)).created).toEqual([]);
    expect((await seedServiceAreas(directory)).unchanged).toEqual(['IN-GJ-SUR/TEST v1 (active)']);

    writeFeature(square(72.8, 21.15, 0.12));
    expect((await seedServiceAreas(directory)).created).toEqual(['IN-GJ-SUR/TEST v2']);
    const versions = await ServiceAreaModel.find({ zoneCode: 'TEST' }).sort({ version: 1 }).lean();
    expect(versions.map((v) => [v.version, v.status])).toEqual([
      [1, 'retired'],
      [2, 'active'],
    ]);

    // Going back to the retired boundary is left alone: bringing it back is a deliberate activation.
    writeFeature(square(72.8, 21.15, 0.1));
    expect((await seedServiceAreas(directory)).unchanged).toEqual(['IN-GJ-SUR/TEST v1 (retired)']);
    expect(await ServiceAreaModel.countDocuments({ zoneCode: 'TEST' })).toBe(2);
  });

  it('copes with several seeds at once', async () => {
    await suratCity();
    writeFeature(square(72.8, 21.15, 0.1));
    await Promise.all([
      seedServiceAreas(directory),
      seedServiceAreas(directory),
      seedServiceAreas(directory),
    ]);
    expect(await ServiceAreaModel.countDocuments({ zoneCode: 'TEST' })).toBe(1);
    expect(await ServiceAreaModel.countDocuments({ zoneCode: 'TEST', status: 'active' })).toBe(1);
  });

  it('fails clearly when the city is not in the catalog', async () => {
    writeFeature(square(72.8, 21.15, 0.1)); // catalog is empty
    await expect(seedServiceAreas(directory)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await ServiceAreaModel.countDocuments()).toBe(0);
  });
});

describe('the seed:service-areas command', () => {
  const cliDb = `${testDb.name}_areas`;
  const run = (script: string, args: string[] = []) => {
    assertSafeTestDatabase(cliDb);
    return spawnSync(process.execPath, ['--use-system-ca', '--import', 'tsx', script, ...args], {
      env: { ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: cliDb },
      encoding: 'utf8',
      timeout: 120_000,
    });
  };

  afterAll(async () => {
    assertSafeTestDatabase(cliDb);
    await mongoose.connection.getClient().db(cliDb).dropDatabase();
  });

  it('refuses to run before the indexes exist', () => {
    const result = run('tools/seed-service-areas.ts');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('db:indexes');
  });

  it('loads Surat once and then leaves it unchanged', () => {
    expect(run('tools/db-indexes.ts', ['apply']).status).toBe(0);
    expect(run('tools/seed-catalog.ts').status).toBe(0);
    const first = run('tools/seed-service-areas.ts');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Created:   IN-GJ-SUR/MAIN v1');
    const second = run('tools/seed-service-areas.ts');
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('Created:   nothing');
    expect(second.stdout).toContain('IN-GJ-SUR/MAIN v1 (active)');
  });
});
