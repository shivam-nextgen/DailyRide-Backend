import { runInTransaction } from '@/database/index.js';
import type { ReviewRepository } from '../interfaces/driver.interface.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DocumentTypeDocument,
  type DriverDocumentRecord,
} from '../models/document.model.js';
import { DriverProfileModel, type DriverProfileDocument } from '../models/driver.model.js';

/** Creates the Mongoose-backed repository for admin KYC and vehicle review operations. */
export function createReviewRepository(): ReviewRepository {
  return {
    async runInTransaction(work) {
      return runInTransaction(work);
    },

    async findPendingDocumentAndDecide({ id, vehicleFilter, minExpiryDate, set, session }) {
      const filter: Record<string, unknown> = {
        _id: id,
        status: 'pending',
        vehicleId: vehicleFilter,
      };
      if (minExpiryDate) {
        filter['$or'] = [
          { expiryDate: { $exists: false } },
          { expiryDate: { $gte: minExpiryDate } },
        ];
      }
      return (await DriverDocumentModel.findOneAndUpdate(
        filter,
        { $set: set },
        { session, returnDocument: 'before' },
      ).lean()) as unknown as DriverDocumentRecord | null;
    },

    async findDocumentStatus(id, vehicleFilter, session) {
      return DriverDocumentModel.findOne({
        _id: id,
        vehicleId: vehicleFilter,
      })
        .session(session)
        .select('status expiryDate')
        .lean();
    },

    async findTypeById(typeId, session) {
      return (await DocumentTypeModel.findById(typeId)
        .session(session ?? null)
        .lean()) as unknown as DocumentTypeDocument | null;
    },

    async findTypesByIds(ids) {
      if (ids.length === 0) return [];
      return (await DocumentTypeModel.find({
        _id: { $in: [...ids] },
      }).lean()) as unknown as DocumentTypeDocument[];
    },

    async listRequiredActiveTypes(appliesTo, limit, session) {
      return (await DocumentTypeModel.find({
        appliesTo,
        isRequired: true,
        isActive: true,
      })
        .session(session)
        .sort({ sortOrder: 1 })
        .limit(limit)
        .lean()) as unknown as DocumentTypeDocument[];
    },

    async listApprovedDocumentsForTypes({ driverId, vehicleId, typeIds, limit, session }) {
      return (await DriverDocumentModel.find({
        driverId,
        vehicleId,
        documentTypeId: { $in: [...typeIds] },
        status: 'approved',
      })
        .session(session)
        .limit(limit)
        .lean()) as unknown as DriverDocumentRecord[];
    },

    async listDriverProfilesForReview({ filter, skip, limit }) {
      const [profiles, total] = await Promise.all([
        DriverProfileModel.find(filter)
          .sort({ updatedAt: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .lean() as unknown as Promise<DriverProfileDocument[]>,
        DriverProfileModel.countDocuments(filter),
      ]);
      return { profiles, total };
    },

    async findDriverProfile(userId) {
      return (await DriverProfileModel.findOne({
        userId,
      }).lean()) as unknown as DriverProfileDocument | null;
    },

    async listReviewDocumentsWithNumber({ driverId, vehicleId, limit }) {
      return (await DriverDocumentModel.find({ driverId, vehicleId })
        .select('+documentNumberEncrypted')
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean()) as unknown as (DriverDocumentRecord & { documentNumberEncrypted?: string })[];
    },
  };
}
