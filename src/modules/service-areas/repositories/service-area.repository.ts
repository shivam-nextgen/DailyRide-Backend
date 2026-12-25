import { runInTransaction } from '@/database/index.js';
import { isObjectIdString } from '@/types/ids.js';
import {
  toServiceAreaDetail,
  toServiceAreaSummary,
} from '../helpers/service-area-mapper.helper.js';
import type { ServiceAreaRepository } from '../interfaces/service-area.interface.js';
import { ServiceAreaModel } from '../models/service-area.model.js';

/** Creates the Mongoose-backed repository for versioned GeoJSON service areas. */
export function createServiceAreaRepository(): ServiceAreaRepository {
  return {
    runInTransaction,

    async findLatestVersion(cityId, zoneCode, session) {
      const latest = await ServiceAreaModel.findOne({ cityId, zoneCode })
        .sort({ version: -1 })
        .select('version')
        .session(session)
        .lean();
      return latest?.version ?? null;
    },

    async findVersionByBoundaryHash(cityId, zoneCode, boundaryHash, session) {
      const doc = await ServiceAreaModel.findOne({ cityId, zoneCode, boundaryHash })
        .select('version')
        .session(session)
        .lean();
      return doc?.version ?? null;
    },

    async findSeedVersionByHash(cityId, zoneCode, boundaryHash) {
      const doc = await ServiceAreaModel.findOne({ cityId, zoneCode, boundaryHash })
        .select('version status')
        .lean();
      return doc ? { version: doc.version, status: doc.status } : null;
    },

    async createDraft(record, session) {
      const [created] = await ServiceAreaModel.create([record], { session });
      if (!created) throw new Error('Service area was not created');
      return toServiceAreaDetail(created.toObject());
    },

    async findSummaryById(id, session) {
      if (!isObjectIdString(id)) return null;
      const query = ServiceAreaModel.findById(id).select('-boundary');
      const doc = await (session ? query.session(session) : query).lean();
      return doc ? toServiceAreaSummary(doc) : null;
    },

    async findDetailById(id) {
      if (!isObjectIdString(id)) return null;
      const doc = await ServiceAreaModel.findById(id).lean();
      return doc ? toServiceAreaDetail(doc) : null;
    },

    async findActiveZoneVersion(cityId, zoneCode, session) {
      const live = await ServiceAreaModel.findOne({ cityId, zoneCode, status: 'active' })
        .select('version')
        .session(session)
        .lean();
      return live ? { id: live._id.toString(), version: live.version } : null;
    },

    async retireById(id, retiredAt, session) {
      const updated = await ServiceAreaModel.findByIdAndUpdate(
        id,
        { $set: { status: 'retired', effectiveTo: retiredAt } },
        { returnDocument: 'after', session },
      )
        .select('-boundary')
        .lean();
      return updated ? toServiceAreaSummary(updated) : null;
    },

    async activateById(id, activatedAt, session) {
      const updated = await ServiceAreaModel.findByIdAndUpdate(
        id,
        { $set: { status: 'active', effectiveFrom: activatedAt }, $unset: { effectiveTo: 1 } },
        { returnDocument: 'after', session },
      )
        .select('-boundary')
        .lean();
      return updated ? toServiceAreaSummary(updated) : null;
    },

    async list(filter, skip, limit) {
      const [docs, total] = await Promise.all([
        ServiceAreaModel.find(filter)
          .select('-boundary')
          .sort({ cityCode: 1, zoneCode: 1, version: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        ServiceAreaModel.countDocuments(filter),
      ]);
      return { items: docs.map(toServiceAreaSummary), total };
    },

    async locateActiveContainingPoint(point, cityId) {
      const docs = await ServiceAreaModel.find({
        status: 'active',
        ...(cityId ? { cityId } : {}),
        boundary: { $geoIntersects: { $geometry: { type: 'Point', coordinates: point } } },
      })
        .select('-boundary')
        .sort({ cityCode: 1, zoneCode: 1 })
        .limit(10)
        .lean();
      return docs.map(toServiceAreaSummary);
    },
  };
}
