import type { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import type { DocumentRepository, DocumentTypeRepository } from '../interfaces/driver.interface.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DocumentTypeDocument,
  type DriverDocumentRecord,
} from '../models/document.model.js';

const LIST_LIMIT = 100;

/** Creates the Mongoose-backed repository for uploaded driver and vehicle KYC documents. */
export function createDocumentRepository(): DocumentRepository {
  return {
    async runInTransaction(work) {
      return runInTransaction(work);
    },

    async listAllActiveTypes() {
      return (await DocumentTypeModel.find({ isActive: true })
        .sort({ appliesTo: 1, sortOrder: 1, code: 1 })
        .limit(LIST_LIMIT)
        .lean()) as unknown as DocumentTypeDocument[];
    },

    async listActiveTypesByScope(appliesTo) {
      return (await DocumentTypeModel.find({ appliesTo, isActive: true })
        .sort({ sortOrder: 1, code: 1 })
        .limit(LIST_LIMIT)
        .lean()) as unknown as DocumentTypeDocument[];
    },

    async findActiveTypeForUpload(typeId, appliesTo) {
      return (await DocumentTypeModel.findOne({
        _id: typeId,
        appliesTo,
        isActive: true,
      }).lean()) as unknown as DocumentTypeDocument | null;
    },

    async existsApprovedDocument(driverId, vehicleId, documentTypeId) {
      const exists = await DriverDocumentModel.exists({
        driverId,
        vehicleId,
        documentTypeId,
        status: 'approved',
      });
      return exists !== null;
    },

    async replacePendingDocumentTransactionally({ driverId, vehicleId, documentTypeId, newDoc }) {
      return runInTransaction(async (session) => {
        let replacedKeys: string[] = [];
        const previous = (await DriverDocumentModel.findOne({
          driverId,
          vehicleId,
          documentTypeId,
          status: 'pending',
        })
          .session(session)
          .lean()) as unknown as DriverDocumentRecord | null;
        if (previous) {
          const removed = await DriverDocumentModel.deleteOne(
            { _id: previous._id, status: 'pending' },
            { session },
          );
          if (removed.deletedCount !== 1) {
            throw new AppError('CONFLICT', 'This document was just reviewed. Try again.');
          }
          replacedKeys = [
            previous.fileFront.key,
            ...(previous.fileBack ? [previous.fileBack.key] : []),
            ...(previous.fileSide ? [previous.fileSide.key] : []),
            ...(previous.fileInterior ? [previous.fileInterior.key] : []),
          ];
        }

        const [doc] = await DriverDocumentModel.create([newDoc], { session });
        if (!doc) throw new Error('The document was not created');
        return {
          created: doc.toObject() as unknown as DriverDocumentRecord,
          replacedKeys,
        };
      });
    },

    async listRequiredActiveTypeIds(appliesTo) {
      const required = (await DocumentTypeModel.find({
        appliesTo,
        isRequired: true,
        isActive: true,
      })
        .select('_id')
        .lean()) as unknown as { _id: Types.ObjectId }[];
      return required.map((t) => t._id);
    },

    async listCurrentDocumentTypeIds(driverId, vehicleId) {
      const current = (await DriverDocumentModel.find({
        driverId,
        vehicleId,
        status: { $in: ['pending', 'approved'] },
      })
        .select('documentTypeId')
        .limit(LIST_LIMIT)
        .lean()) as unknown as { documentTypeId: Types.ObjectId }[];
      return current.map((d) => d.documentTypeId);
    },

    async listByDriver(driverId, limit) {
      return (await DriverDocumentModel.find({ driverId })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean()) as unknown as DriverDocumentRecord[];
    },

    async findTypesByIds(ids) {
      if (ids.length === 0) return [];
      return (await DocumentTypeModel.find({
        _id: { $in: [...ids] },
      })
        .limit(LIST_LIMIT)
        .lean()) as unknown as DocumentTypeDocument[];
    },

    async findByIdAndDriver(documentId, driverId) {
      return (await DriverDocumentModel.findOne({
        _id: documentId,
        driverId,
      }).lean()) as unknown as DriverDocumentRecord | null;
    },

    async findTypeCodeById(typeId) {
      const type = (await DocumentTypeModel.findById(typeId).select('code').lean()) as unknown as {
        code: string;
      } | null;
      return type?.code ?? 'UNKNOWN';
    },

    async saveCorrectionsIfEditable(docId, driverId, sanitized) {
      return (await DriverDocumentModel.findOneAndUpdate(
        {
          _id: docId,
          driverId,
          status: { $ne: 'approved' },
        },
        { $set: { driverCorrections: sanitized } },
        { returnDocument: 'after' },
      ).lean()) as unknown as DriverDocumentRecord | null;
    },
  };
}

/** Creates the Mongoose-backed repository for admin `DocumentType` configuration and seeding. */
export function createDocumentTypeRepository(): DocumentTypeRepository {
  return {
    async runInTransaction(work) {
      return runInTransaction(work);
    },

    async upsertDefaultType(type) {
      const outcome = await DocumentTypeModel.updateOne(
        { code: type.code },
        { $setOnInsert: type },
        { upsert: true },
      );
      return outcome.upsertedCount === 1;
    },

    async list(filter, limit) {
      return (await DocumentTypeModel.find(filter)
        .sort({ appliesTo: 1, sortOrder: 1, code: 1 })
        .limit(limit)
        .lean()) as unknown as DocumentTypeDocument[];
    },

    async create(doc, session) {
      const [created] = await DocumentTypeModel.create([doc], { session });
      if (!created) throw new AppError('INTERNAL_ERROR', 'Could not create document type');
      return created.toObject() as unknown as DocumentTypeDocument;
    },

    async findByIdLean(id, session) {
      return (await DocumentTypeModel.findById(id)
        .session(session ?? null)
        .lean()) as unknown as DocumentTypeDocument | null;
    },

    async updateById(id, set, session) {
      return (await DocumentTypeModel.findOneAndUpdate(
        { _id: id },
        { $set: set },
        { returnDocument: 'after', session },
      ).lean()) as unknown as DocumentTypeDocument | null;
    },
  };
}
