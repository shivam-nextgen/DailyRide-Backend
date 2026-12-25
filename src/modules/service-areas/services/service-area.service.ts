import { Types } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import { findCityById } from '@/modules/catalog/index.js';
import { buildPageMeta, paginated, toSkipLimit } from '@/utils/pagination.js';
import { parseInput } from '@/utils/validation.js';
import { BoundaryError, normalizeBoundary } from '../helpers/boundary.helper.js';
import type {
  ServiceAreaRepository,
  ServiceAreaService,
} from '../interfaces/service-area.interface.js';
import { createServiceAreaRepository } from '../repositories/service-area.repository.js';
import {
  createServiceAreaSchema,
  listServiceAreasSchema,
  locateSchema,
  type CreateServiceAreaInput,
} from '../validations/service-area.validation.js';

const GEO_KEY_ERROR = 16755;

const conflict = (message: string): AppError => new AppError('CONFLICT', message);
const notFound = (): AppError => new AppError('NOT_FOUND', 'Service area not found');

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
    return new AppError('VALIDATION_ERROR', 'Boundary geometry is invalid', {
      errors: [
        {
          path: 'boundary',
          message: `Invalid geometry (for example self-intersecting): ${geoDetail(message ?? '')}`,
        },
      ],
    });
  }
  if (isDuplicateKeyError(error)) {
    return conflict('This service area was changed at the same time. Please retry.');
  }
  return error;
}

/**
 * Creates the service managing versioned GeoJSON service-area zones, activation transitions,
 * and 2dsphere containment lookups.
 */
export function createServiceAreaService(
  repository: ServiceAreaRepository = createServiceAreaRepository(),
): ServiceAreaService {
  return {
    async createServiceAreaDraft(input) {
      const data = parseInput(createServiceAreaSchema, input);

      const city = await findCityById(data.cityId);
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
        return await repository.runInTransaction(async (session) => {
          const sameVersion = await repository.findVersionByBoundaryHash(
            city.id,
            data.zoneCode,
            normalized.hash,
            session,
          );
          if (sameVersion !== null) {
            throw conflict(
              `This boundary is identical to version ${String(sameVersion)} of zone ${data.zoneCode}`,
            );
          }

          const latestVersion = await repository.findLatestVersion(city.id, data.zoneCode, session);
          const version = (latestVersion ?? 0) + 1;
          const created = await repository.createDraft(
            {
              cityId: new Types.ObjectId(city.id),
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
            session,
          );

          await recordAudit(
            {
              action: 'service_area.draft_created',
              entity: 'serviceArea',
              entityId: created.id,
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
          return created;
        });
      } catch (error) {
        throw mapStorageError(error);
      }
    },

    async activateServiceArea(id) {
      try {
        return await repository.runInTransaction(async (session) => {
          const target = await repository.findSummaryById(id, session);
          if (!target) throw notFound();
          if (target.status === 'active') return target;

          const city = await findCityById(target.cityId, session);
          if (city?.status !== 'active') {
            throw conflict('The city is not active, so its service area cannot go live');
          }

          const now = new Date();
          const live = await repository.findActiveZoneVersion(
            target.cityId,
            target.zoneCode,
            session,
          );
          if (live) {
            await repository.retireById(live.id, now, session);
          }
          const updated = await repository.activateById(id, now, session);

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
          return updated as NonNullable<typeof updated>;
        });
      } catch (error) {
        throw mapStorageError(error);
      }
    },

    async retireServiceArea(id) {
      return repository.runInTransaction(async (session) => {
        const target = await repository.findSummaryById(id, session);
        if (!target) throw notFound();
        if (target.status === 'retired') return target;
        if (target.status === 'draft') {
          throw conflict('A draft was never live. Activate or ignore it instead');
        }

        const updated = await repository.retireById(id, new Date(), session);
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
        return updated as NonNullable<typeof updated>;
      });
    },

    async getServiceArea(id, options = {}) {
      const doc = options.includeBoundary
        ? await repository.findDetailById(id)
        : await repository.findSummaryById(id);
      if (!doc) throw notFound();
      return doc;
    },

    async listServiceAreas(query) {
      const { cityId, zoneCode, status, ...page } = parseInput(listServiceAreasSchema, query);
      const { items, total } = await repository.list(
        {
          ...(cityId ? { cityId } : {}),
          ...(zoneCode ? { zoneCode } : {}),
          ...(status ? { status } : {}),
        },
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(items, buildPageMeta(page, total));
    },

    async locateServiceArea(input) {
      const { point, cityId } = parseInput(locateSchema, input);
      return repository.locateActiveContainingPoint(point, cityId);
    },
  };
}

const defaultServiceAreaService = createServiceAreaService();

/** Validates a boundary and stores it as the next `draft` version of a zone. */
export const createServiceAreaDraft = (input: CreateServiceAreaInput) =>
  defaultServiceAreaService.createServiceAreaDraft(input);

/** Atomically activates a service-area version and retires the previously live version. */
export const activateServiceArea = (id: string) =>
  defaultServiceAreaService.activateServiceArea(id);

/** Retires the active version of a service-area zone. */
export const retireServiceArea = (id: string) => defaultServiceAreaService.retireServiceArea(id);

/** Fetches a single service-area version summary or full boundary detail. */
export const getServiceArea = (id: string, options?: { includeBoundary?: boolean }) =>
  defaultServiceAreaService.getServiceArea(id, options);

/** Lists service-area versions without heavy boundary geometry payloads. */
export const listServiceAreas = (query: unknown) =>
  defaultServiceAreaService.listServiceAreas(query);

/** Finds active service-area zones containing a `[longitude, latitude]` coordinate. */
export const locateServiceArea = (input: unknown) =>
  defaultServiceAreaService.locateServiceArea(input);
