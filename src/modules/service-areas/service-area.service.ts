import type { ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { isObjectIdString } from '../../types/ids.js';
import { buildPageMeta, paginated, toSkipLimit, type PageMeta } from '../../utils/pagination.js';
import { parseInput } from '../../utils/validation.js';
import { recordAudit } from '../audit/audit.service.js';
import { CityModel } from '../catalog/catalog.model.js';
import { BoundaryError, normalizeBoundary } from './boundary.js';
import { ServiceAreaModel, type ServiceArea } from './service-area.model.js';
import {
  createServiceAreaSchema,
  listServiceAreasSchema,
  locateSchema,
  type CreateServiceAreaInput,
} from './service-area.validation.js';

/**
 * Service areas: where Daily Ride operates, as versioned GeoJSON zones per city.
 *
 * Lifecycle of one zone (identified by city + zone code):
 *   createServiceAreaDraft  ->  version N, status `draft` (not live, can be reviewed)
 *   activateServiceArea     ->  version N becomes `active`, the previous active version is `retired`
 *   retireServiceArea       ->  the zone goes out of service
 * A boundary is never edited. Changing it means a new version, so a ride keeps pointing at the exact
 * boundary it was created under. At most one version per zone is active (enforced by a unique index).
 *
 * Every write records an audit entry in the same transaction and needs an audit actor. Callers check the
 * `masterdata.manage` permission.
 */

const DUPLICATE_KEY = 11000;
const GEO_KEY_ERROR = 16755; // "Can't extract geo keys": MongoDB rejected the geometry

export type ServiceAreaSummary = Omit<ServiceArea, 'boundary' | 'cityId'> & {
  id: string;
  cityId: string;
  createdAt: Date;
  updatedAt: Date;
};
export type ServiceAreaDetail = ServiceAreaSummary & { boundary: ServiceArea['boundary'] };

function toSummary(doc: object): ServiceAreaSummary {
  const {
    _id,
    __v: _v,
    schemaVersion: _sv,
    boundary: _boundary,
    cityId,
    ...rest
  } = doc as Record<string, unknown>;
  return {
    ...rest,
    id: (_id as { toString(): string }).toString(),
    cityId: (cityId as { toString(): string }).toString(),
  } as ServiceAreaSummary;
}

function toDetail(doc: object): ServiceAreaDetail {
  return { ...toSummary(doc), boundary: (doc as { boundary: ServiceArea['boundary'] }).boundary };
}

const conflict = (message: string): AppError => new AppError('CONFLICT', message);
const notFound = (): AppError => new AppError('NOT_FOUND', 'Service area not found');

/** Pulls the short, useful part out of MongoDB's geometry error. The raw message contains the whole document. */
function geoDetail(message: string): string {
  const match =
    /(Loop \d+ is not valid: [^"\\\]}]{1,120}|Duplicate vertices[^"\\\]}]{0,80}|Secondary loops[^"\\\]}]{0,120}|Polygon [^"\\\]}]{1,120})/.exec(
      message,
    );
  return match?.[1]?.trim() ?? 'the geometry is not a valid polygon';
}

function mapStorageError(error: unknown): unknown {
  const { code, message } = error as { code?: number; message?: string };
  if (code === GEO_KEY_ERROR || /Can't extract geo keys/.test(message ?? '')) {
    const detail = geoDetail(message ?? '');
    return new AppError('VALIDATION_ERROR', 'Boundary geometry is invalid', {
      errors: [
        {
          path: 'boundary',
          message: `Invalid geometry (for example self-intersecting): ${detail}`,
        },
      ],
    });
  }
  if (code === DUPLICATE_KEY)
    return conflict('This service area was changed at the same time. Please retry.');
  return error;
}

// ---------------------------------------------------------------------------------------------
// Create, activate, retire
// ---------------------------------------------------------------------------------------------

/** Validates a boundary and stores it as the next version of a zone, in `draft` status (not live). */
export async function createServiceAreaDraft(
  input: CreateServiceAreaInput,
): Promise<ServiceAreaDetail> {
  const data = parseInput(createServiceAreaSchema, input);

  const city = await CityModel.findById(data.cityId).lean();
  if (!city) {
    throw new AppError('VALIDATION_ERROR', 'Unknown city', {
      errors: [{ path: 'cityId', message: 'Unknown city' }],
    });
  }

  let normalized;
  try {
    normalized = normalizeBoundary(data.boundary, { countryCode: city.countryCode });
  } catch (error) {
    if (error instanceof BoundaryError) {
      throw new AppError('VALIDATION_ERROR', 'Boundary is invalid', {
        errors: error.issues.map((message) => ({ path: 'boundary', message })),
      });
    }
    throw error;
  }

  try {
    return await inTransaction(async (session) => {
      const key = { cityId: city._id, zoneCode: data.zoneCode };
      const latest = await ServiceAreaModel.findOne(key)
        .sort({ version: -1 })
        .select('version boundaryHash')
        .session(session)
        .lean();
      const sameBoundary = await ServiceAreaModel.findOne({ ...key, boundaryHash: normalized.hash })
        .select('version')
        .session(session)
        .lean();
      if (sameBoundary) {
        throw conflict(
          `This boundary is identical to version ${String(sameBoundary.version)} of zone ${data.zoneCode}`,
        );
      }

      const version = (latest?.version ?? 0) + 1;
      const [created] = await ServiceAreaModel.create(
        [
          {
            cityId: city._id,
            countryCode: city.countryCode,
            stateCode: city.stateCode,
            cityCode: city.cityCode,
            zoneCode: data.zoneCode,
            name: data.name,
            version,
            status: 'draft',
            boundary: normalized.geometry,
            boundaryHash: normalized.hash,
            vertexCount: normalized.vertexCount,
            polygonCount: normalized.polygonCount,
            areaKm2: normalized.areaKm2,
            bbox: normalized.bbox,
            ...(data.source ? { source: data.source } : {}),
            ...(data.notes ? { notes: data.notes } : {}),
          },
        ],
        { session },
      );
      if (!created) throw new Error('Service area was not created');

      await recordAudit(
        {
          action: 'service_area.draft_created',
          entity: 'serviceArea',
          entityId: created._id.toString(),
          // The boundary itself is large; the audit trail keeps its fingerprint and size instead.
          newValue: {
            city: `${city.countryCode}-${city.stateCode}-${city.cityCode}`,
            zoneCode: data.zoneCode,
            version,
            boundaryHash: normalized.hash,
            polygons: normalized.polygonCount,
            vertices: normalized.vertexCount,
            areaKm2: normalized.areaKm2,
            source: data.source,
          },
        },
        { session },
      );
      return toDetail(created.toObject());
    });
  } catch (error) {
    throw mapStorageError(error);
  }
}

async function loadForUpdate(id: string, session: ClientSession) {
  if (!isObjectIdString(id)) throw notFound();
  const doc = await ServiceAreaModel.findById(id).select('-boundary').session(session).lean();
  if (!doc) throw notFound();
  return doc;
}

/**
 * Makes a draft (or a retired version, to roll back) the live version of its zone. The version that was
 * live is retired in the same transaction, so there is never a moment with two live versions or none.
 * The city must be active.
 */
export async function activateServiceArea(id: string): Promise<ServiceAreaSummary> {
  try {
    return await inTransaction(async (session) => {
      const target = await loadForUpdate(id, session);
      if (target.status === 'active') return toSummary(target); // already live: nothing to do

      const city = await CityModel.findById(target.cityId).select('status').session(session).lean();
      if (city?.status !== 'active')
        throw conflict('The city is not active, so its service area cannot go live');

      const now = new Date();
      const live = await ServiceAreaModel.findOne({
        cityId: target.cityId,
        zoneCode: target.zoneCode,
        status: 'active',
      })
        .select('version')
        .session(session)
        .lean();
      if (live) {
        await ServiceAreaModel.updateOne(
          { _id: live._id },
          { $set: { status: 'retired', effectiveTo: now } },
          { session },
        );
      }
      const updated = await ServiceAreaModel.findByIdAndUpdate(
        id,
        { $set: { status: 'active', effectiveFrom: now }, $unset: { effectiveTo: 1 } },
        { returnDocument: 'after', session },
      )
        .select('-boundary')
        .lean();

      await recordAudit(
        {
          action: 'service_area.activated',
          entity: 'serviceArea',
          entityId: id,
          oldValue: { status: target.status, liveVersion: live?.version ?? null },
          newValue: { status: 'active', version: target.version, zoneCode: target.zoneCode },
        },
        { session },
      );
      return toSummary(updated as NonNullable<typeof updated>);
    });
  } catch (error) {
    throw mapStorageError(error);
  }
}

/** Takes the live version out of service. The zone then has no live version until another is activated. */
export async function retireServiceArea(id: string): Promise<ServiceAreaSummary> {
  return inTransaction(async (session) => {
    const target = await loadForUpdate(id, session);
    if (target.status === 'retired') return toSummary(target);
    if (target.status === 'draft')
      throw conflict('A draft was never live. Activate or ignore it instead');

    const updated = await ServiceAreaModel.findByIdAndUpdate(
      id,
      { $set: { status: 'retired', effectiveTo: new Date() } },
      { returnDocument: 'after', session },
    )
      .select('-boundary')
      .lean();
    await recordAudit(
      {
        action: 'service_area.retired',
        entity: 'serviceArea',
        entityId: id,
        oldValue: { status: 'active' },
        newValue: { status: 'retired', version: target.version, zoneCode: target.zoneCode },
      },
      { session },
    );
    return toSummary(updated as NonNullable<typeof updated>);
  });
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

export async function getServiceArea(
  id: string,
  options: { includeBoundary?: boolean } = {},
): Promise<ServiceAreaDetail | ServiceAreaSummary> {
  if (!isObjectIdString(id)) throw notFound();
  const query = ServiceAreaModel.findById(id);
  const doc = await (options.includeBoundary ? query : query.select('-boundary')).lean();
  if (!doc) throw notFound();
  return options.includeBoundary ? toDetail(doc) : toSummary(doc);
}

/** Lists zone versions without their (large) boundaries, newest version first within each zone. */
export async function listServiceAreas(
  query: unknown,
): Promise<{ items: ServiceAreaSummary[]; pagination: PageMeta }> {
  const { cityId, zoneCode, status, ...page } = parseInput(listServiceAreasSchema, query);
  const filter = {
    ...(cityId ? { cityId } : {}),
    ...(zoneCode ? { zoneCode } : {}),
    ...(status ? { status } : {}),
  };
  const [docs, total] = await Promise.all([
    ServiceAreaModel.find(filter)
      .select('-boundary')
      .sort({ cityCode: 1, zoneCode: 1, version: -1 })
      .skip(toSkipLimit(page).skip)
      .limit(page.limit)
      .lean(),
    ServiceAreaModel.countDocuments(filter),
  ]);
  return paginated(docs.map(toSummary), buildPageMeta(page, total)) as {
    items: ServiceAreaSummary[];
    pagination: PageMeta;
  };
}

/**
 * Finds the live zones that contain a point (`[longitude, latitude]`). A point exactly on the boundary
 * counts as inside. Returns zone metadata only, never the boundary. An empty list means the point is
 * outside every live service area. Uses the 2dsphere index.
 */
export async function locateServiceArea(input: unknown): Promise<ServiceAreaSummary[]> {
  const { point, cityId } = parseInput(locateSchema, input);
  const docs = await ServiceAreaModel.find({
    status: 'active',
    ...(cityId ? { cityId } : {}),
    boundary: { $geoIntersects: { $geometry: { type: 'Point', coordinates: point } } },
  })
    .select('-boundary')
    .sort({ cityCode: 1, zoneCode: 1 })
    .limit(10)
    .lean();
  return docs.map(toSummary);
}
