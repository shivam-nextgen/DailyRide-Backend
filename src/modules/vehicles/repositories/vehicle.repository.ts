import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { DocumentTypeModel } from '@/modules/driver/index.js';
import { MAX_VEHICLES_PER_DRIVER } from '../helpers/vehicle-rules.helper.js';
import type { VehicleRepository, VehicleTypeRepository } from '../interfaces/vehicles.interface.js';
import {
  VehicleModel,
  VehicleTypeModel,
  type VehicleDocument,
  type VehicleTypeDocument,
} from '../models/vehicle.model.js';

/** Creates the Mongoose-backed repository for driver vehicles and review queries. */
export function createVehicleRepository(): VehicleRepository {
  return {
    runInTransaction,

    async findVehicleTypeByCode(code, session) {
      const query = VehicleTypeModel.findOne({ code });
      return (await (
        session ? query.session(session) : query
      ).lean()) as unknown as VehicleTypeDocument | null;
    },

    async findVehicleTypeById(typeId, session) {
      const query = VehicleTypeModel.findById(typeId);
      return (await (
        session ? query.session(session) : query
      ).lean()) as unknown as VehicleTypeDocument | null;
    },

    async listActiveVehicleTypes() {
      return (await VehicleTypeModel.find({ isActive: true })
        .sort({ sortOrder: 1, code: 1 })
        .limit(100)
        .lean()) as unknown as VehicleTypeDocument[];
    },

    async listDriverSlots(driverId) {
      return VehicleModel.find({ driverId })
        .select('slot isDefault isActive vehicleTypeCode')
        .limit(MAX_VEHICLES_PER_DRIVER)
        .lean();
    },

    async createVehicle(doc) {
      const created = await VehicleModel.create(doc);
      return created.toObject() as unknown as VehicleDocument;
    },

    async findOwnedActive(driverId, vehicleId) {
      return (await VehicleModel.findOne({
        _id: vehicleId,
        driverId: new Types.ObjectId(driverId),
        isActive: true,
      }).lean()) as unknown as VehicleDocument | null;
    },

    async listOwnedActive(driverId) {
      return (await VehicleModel.find({
        driverId: new Types.ObjectId(driverId),
        isActive: true,
      })
        .sort({ createdAt: 1, _id: 1 })
        .limit(MAX_VEHICLES_PER_DRIVER)
        .lean()) as unknown as VehicleDocument[];
    },

    async clearDefaultFlagExcept(driverId, excludeVehicleId, session) {
      await VehicleModel.updateMany(
        { driverId, isDefault: true, _id: { $ne: excludeVehicleId } },
        { $set: { isDefault: false } },
        { session },
      );
    },

    async updateVehicleAtomically({
      vehicleId,
      allowedStatuses,
      set,
      unset,
      returnDocument,
      session,
    }) {
      return (await VehicleModel.findOneAndUpdate(
        {
          _id: vehicleId,
          isActive: true,
          ...(allowedStatuses ? { status: { $in: allowedStatuses } } : {}),
        },
        {
          $set: set,
          ...(unset && Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        },
        { session, returnDocument, runValidators: true },
      ).lean()) as unknown as VehicleDocument | null;
    },

    async findActiveStatusById(vehicleId, session) {
      return VehicleModel.findOne({ _id: vehicleId, isActive: true })
        .session(session)
        .select('status')
        .lean();
    },

    async findByIdLean(vehicleId, session) {
      const query = VehicleModel.findById(vehicleId);
      return (await (
        session ? query.session(session) : query
      ).lean()) as unknown as VehicleDocument | null;
    },

    async findActiveByIdLean(vehicleId, session) {
      const query = VehicleModel.findOne({ _id: vehicleId, isActive: true });
      return (await (
        session ? query.session(session) : query
      ).lean()) as unknown as VehicleDocument | null;
    },

    async listForReview({ status, skip, limit, platePattern }) {
      const filter: Record<string, unknown> = { status, isActive: true };
      if (platePattern) {
        filter['plateNumber'] = { $regex: platePattern, $options: 'i' };
      }
      const [docs, total] = await Promise.all([
        VehicleModel.find(filter)
          .sort({ updatedAt: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .lean() as unknown as Promise<VehicleDocument[]>,
        VehicleModel.countDocuments(filter),
      ]);
      return { docs, total };
    },
  };
}

/** Creates the Mongoose-backed repository for vehicle-type master data configuration. */
export function createVehicleTypeRepository(): VehicleTypeRepository {
  return {
    async runInTransaction(work) {
      return runInTransaction(work);
    },

    async upsertDefaultType(type) {
      const outcome = await VehicleTypeModel.updateOne(
        { code: type.code },
        { $setOnInsert: type },
        { upsert: true, runValidators: true },
      );
      return outcome.upsertedCount === 1;
    },

    async listAllTypes() {
      return (await VehicleTypeModel.find()
        .sort({ sortOrder: 1, code: 1 })
        .limit(100)
        .lean()) as unknown as VehicleTypeDocument[];
    },

    async findByCode(code, session) {
      return (await VehicleTypeModel.findOne({ code })
        .session(session ?? null)
        .lean()) as unknown as VehicleTypeDocument | null;
    },

    async updateActiveAtomically({ id, expectedActive, nextActive, session }) {
      return (await VehicleTypeModel.findOneAndUpdate(
        { _id: id, isActive: expectedActive },
        { $set: { isActive: nextActive } },
        { session, returnDocument: 'after', runValidators: true },
      ).lean()) as unknown as VehicleTypeDocument | null;
    },

    async updateMaxSeatsBefore({ code, seats, session }) {
      return (await VehicleTypeModel.findOneAndUpdate(
        { code },
        { $set: { maxPassengerSeats: seats } },
        { session, returnDocument: 'before', runValidators: true },
      ).lean()) as unknown as VehicleTypeDocument | null;
    },

    async findByIdLean(id, session) {
      return (await VehicleTypeModel.findById(id)
        .session(session ?? null)
        .lean()) as unknown as VehicleTypeDocument | null;
    },

    async findExistingVehicleDocCodes(codes) {
      if (codes.length === 0) return new Set();
      const found = (await DocumentTypeModel.find({
        code: { $in: [...codes] },
        appliesTo: 'vehicle',
      })
        .select('code')
        .lean()) as unknown as { code: string }[];
      return new Set(found.map((d) => d.code));
    },

    async createType(doc, session) {
      const [created] = await VehicleTypeModel.create([doc], { session });
      if (!created) throw new Error('Could not create vehicle type');
      return created.toObject() as unknown as VehicleTypeDocument;
    },

    async updateTypeById(id, set, session) {
      return (await VehicleTypeModel.findOneAndUpdate(
        { _id: id },
        { $set: set },
        { session, returnDocument: 'after', runValidators: true },
      ).lean()) as unknown as VehicleTypeDocument | null;
    },
  };
}
