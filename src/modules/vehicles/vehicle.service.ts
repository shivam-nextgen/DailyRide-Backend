import { Types, type ClientSession } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { ReviewReasonCode, VehicleStatus, VehicleTypeCode } from '../../types/enums.js';
import {
  buildPageMeta,
  toSkipLimit,
  type PageMeta,
  type PageQuery,
} from '../../utils/pagination.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { requireActor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import type { DriverService } from '../driver/driver.service.js';
import {
  VehicleModel,
  VehicleTypeModel,
  type VehicleDocument,
  type VehicleTypeDocument,
} from './vehicle.model.js';
import {
  EDITABLE_STATES,
  MAX_VEHICLES_PER_DRIVER,
  maxPassengerSeats,
  vehiclePredecessors,
} from './vehicle-rules.js';
import type { CreateVehicleBody, UpdateVehicleBody } from './vehicle.validation.js';

const DUPLICATE_KEY = 11000;
const MAX_REASON_LENGTH = 500;
const REASON_REQUIRED: readonly VehicleStatus[] = ['rejected', 'suspended'];

export interface VehicleTypeView {
  code: VehicleTypeCode;
  name: string;
  maxPassengerSeats: number;
}

export interface VehicleView {
  id: string;
  vehicleTypeCode: VehicleTypeCode;
  make: string;
  model: string;
  color: string;
  year: number;
  fuelType: 'petrol' | 'diesel' | 'cng' | 'ev' | null;
  plateNumber: string;
  declaredPassengerSeats: number;
  /** The verified number of passenger seats. Null until the vehicle is approved. */
  passengerSeatCapacity: number | null;
  acAvailable: boolean;
  status: VehicleStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  approvedAt: string | null;
  isDefault: boolean;
  createdAt: string;
}

/** What other modules need to know about a vehicle they work with. */
export interface OwnedVehicle {
  id: string;
  driverId: string;
  vehicleTypeCode: VehicleTypeCode;
  status: VehicleStatus;
}

export interface VehicleTransitionInput {
  vehicleId: string;
  to: VehicleStatus;
  reason?: string | undefined;
  reasonCode?: ReviewReasonCode | undefined;
  /** Required when approving: the passenger seats the reviewer verified. */
  approvedSeats?: number | undefined;
  /** Only move from these states (in addition to the arrows of the state machine). */
  onlyFrom?: readonly VehicleStatus[] | undefined;
  /** Run inside the caller's transaction. */
  session?: ClientSession | undefined;
}

/** What rides needs from a vehicle when publishing a ride. */
export interface RideVehicle {
  id: string;
  driverId: string;
  vehicleTypeCode: VehicleTypeCode;
  status: VehicleStatus;
  /** Verified passenger seat capacity from the RC. Null until approved. */
  passengerSeatCapacity: number | null;
  /** Master-data switch for the vehicle type (e.g. Bike legal approval). */
  typeIsActive: boolean;
}

export interface VehicleService {
  listTypes(userId: string): Promise<VehicleTypeView[]>;
  create(userId: string, input: CreateVehicleBody): Promise<VehicleView>;
  list(userId: string): Promise<VehicleView[]>;
  get(userId: string, vehicleId: string): Promise<VehicleView>;
  update(userId: string, vehicleId: string, patch: UpdateVehicleBody): Promise<VehicleView>;
  /** The driver's own active vehicle, or 404. Another driver's vehicle is also 404, so it is not revealed. */
  requireOwned(userId: string, vehicleId: string): Promise<OwnedVehicle>;
  /** The driver's own vehicle plus verified capacity and master-type switch, or 404. */
  getForRide(userId: string, vehicleId: string): Promise<RideVehicle>;
  /** Moves a vehicle along the arrows of the state machine (vehicle-rules.ts). Needs an audit actor. */
  transitionStatus(input: VehicleTransitionInput): Promise<VehicleView>;
  /** For the admin review: vehicles in one state, the one that waited longest first. */
  listForReview(input: {
    status: VehicleStatus;
    page: PageQuery;
    search?: string | undefined;
  }): Promise<{
    items: (VehicleView & { driverId: string })[];
    pagination: PageMeta;
  }>;
  /** For the admin review. Null when the vehicle does not exist. */
  getForReview(
    vehicleId: string,
    session?: ClientSession,
  ): Promise<
    (VehicleView & { driverId: string; maxPassengerSeats: number; typeIsActive: boolean }) | null
  >;
}

export function toVehicleView(doc: VehicleDocument): VehicleView {
  return {
    id: doc._id.toHexString(),
    vehicleTypeCode: doc.vehicleTypeCode,
    make: doc.make,
    model: doc.model,
    color: doc.color,
    year: doc.year,
    fuelType: doc.fuelType ?? null,
    plateNumber: doc.plateNumber,
    declaredPassengerSeats: doc.declaredPassengerSeats,
    passengerSeatCapacity: doc.passengerSeatCapacity ?? null,
    acAvailable: doc.acAvailable,
    status: doc.status,
    rejectionReason: doc.rejectionReason ?? null,
    rejectionReasonCode: doc.rejectionReasonCode ?? null,
    approvedAt: doc.approvedAt ? doc.approvedAt.toISOString() : null,
    isDefault: doc.isDefault,
    createdAt: doc.createdAt.toISOString(),
  };
}

const notFound = (): AppError => new AppError('NOT_FOUND', 'Vehicle not found.');
const fieldError = (path: string, message: string): AppError =>
  new AppError('VALIDATION_ERROR', message, { errors: [{ path, message }] });

/** Which unique index a duplicate-key error came from. */
function duplicateOn(error: unknown): string | null {
  const e = error as { code?: number; keyPattern?: Record<string, unknown> };
  if (e.code !== DUPLICATE_KEY) return null;
  const fields = Object.keys(e.keyPattern ?? {});
  if (fields.includes('plateNumber')) return 'plate';
  if (fields.includes('vehicleTypeCode')) return 'vehicleType';
  if (fields.includes('slot')) return 'slot';
  if (fields.includes('isDefault') || (fields.length === 1 && fields[0] === 'driverId'))
    return 'default';
  return 'other';
}

const duplicateType = (code: VehicleTypeCode): AppError => {
  const label = code === 'BIKE' ? 'bike' : code === 'CAR' ? 'car' : code.toLowerCase();
  return new AppError(
    'CONFLICT',
    `You have already registered a ${label}. Each driver can register at most one vehicle per type.`,
    {
      errors: [
        {
          path: 'vehicle_type_code',
          message: `Only one ${label} is allowed per driver`,
        },
      ],
    },
  );
};

const alreadyRegistered = (): AppError =>
  // The answer does not say who registered it.
  new AppError('CONFLICT', 'A vehicle with this registration number is already registered.', {
    errors: [{ path: 'plate_number', message: 'This registration number is already registered' }],
  });

export function createVehicleService(deps: {
  driver: DriverService;
  clock?: Clock;
}): VehicleService {
  const { driver } = deps;
  const clock = deps.clock ?? systemClock;

  /** The caller must be a registered, active driver (404 before registering, 403 for anyone else). */
  async function requireDriver(userId: string): Promise<void> {
    await driver.getVerificationStatus(userId);
  }

  async function activeType(code: VehicleTypeCode): Promise<VehicleTypeDocument> {
    const type = (await VehicleTypeModel.findOne({
      code,
    }).lean()) as unknown as VehicleTypeDocument | null;
    if (!type || !type.isActive) {
      throw fieldError(
        'vehicle_type_code',
        `${code === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not available yet`,
      );
    }
    return type;
  }

  async function owned(userId: string, vehicleId: string): Promise<VehicleDocument> {
    const doc = (await VehicleModel.findOne({
      _id: vehicleId,
      driverId: new Types.ObjectId(userId),
      isActive: true,
    }).lean()) as unknown as VehicleDocument | null;
    if (!doc) throw notFound();
    return doc;
  }

  return {
    async listTypes(userId) {
      await requireDriver(userId);
      const types = (await VehicleTypeModel.find({ isActive: true })
        .sort({ sortOrder: 1, code: 1 })
        .limit(100)
        .lean()) as unknown as VehicleTypeDocument[];
      return types.map((type) => ({
        code: type.code,
        name: type.name,
        maxPassengerSeats: maxPassengerSeats(type.code, type.maxPassengerSeats),
      }));
    },

    async create(userId, input) {
      await requireDriver(userId);
      const type = await activeType(input.vehicle_type_code);
      const limit = maxPassengerSeats(type.code, type.maxPassengerSeats);
      if (input.passenger_seats > limit) {
        throw fieldError(
          'passenger_seats',
          type.code === 'BIKE'
            ? 'A bike carries exactly one passenger'
            : `A ${type.name.toLowerCase()} can have at most ${String(limit)} passenger seats`,
        );
      }
      const driverId = new Types.ObjectId(userId);

      // Each vehicle takes a free slot and at most one per type (unique per driver).
      // A request that loses a race for either is handled deterministically.
      for (let attempt = 0; attempt < MAX_VEHICLES_PER_DRIVER + 2; attempt += 1) {
        const existing = (await VehicleModel.find({ driverId })
          .select('slot isDefault isActive vehicleTypeCode')
          .limit(MAX_VEHICLES_PER_DRIVER)
          .lean()) as unknown as {
          slot: number;
          isDefault: boolean;
          isActive: boolean;
          vehicleTypeCode: VehicleTypeCode;
        }[];
        if (existing.some((vehicle) => vehicle.vehicleTypeCode === type.code)) {
          throw duplicateType(type.code);
        }
        const used = new Set(existing.map((vehicle) => vehicle.slot));
        const slot = Array.from({ length: MAX_VEHICLES_PER_DRIVER }, (_, i) => i).find(
          (i) => !used.has(i),
        );
        if (slot === undefined) {
          throw new AppError(
            'CONFLICT',
            `A driver can register at most ${String(MAX_VEHICLES_PER_DRIVER)} vehicles.`,
          );
        }
        const isDefault = !existing.some((vehicle) => vehicle.isActive && vehicle.isDefault);
        try {
          const created = await VehicleModel.create({
            driverId,
            vehicleTypeId: type._id,
            vehicleTypeCode: type.code,
            make: input.make,
            model: input.model,
            color: input.color,
            year: input.year,
            ...(input.fuel_type ? { fuelType: input.fuel_type } : {}),
            plateNumber: input.plate_number,
            declaredPassengerSeats: input.passenger_seats,
            acAvailable: input.ac_available ?? false,
            status: 'incomplete',
            isDefault,
            isActive: true,
            slot,
          });
          getLogger().info({ userId, vehicleType: type.code }, 'Vehicle added');
          return toVehicleView(created.toObject() as unknown as VehicleDocument);
        } catch (error) {
          const conflict = duplicateOn(error);
          if (conflict === 'plate') throw alreadyRegistered();
          if (conflict === 'vehicleType') throw duplicateType(type.code);
          if (conflict === 'slot' || conflict === 'default') continue;
          throw error;
        }
      }
      throw new AppError('CONFLICT', 'The vehicle could not be added. Try again.');
    },

    async list(userId) {
      await requireDriver(userId);
      const docs = (await VehicleModel.find({
        driverId: new Types.ObjectId(userId),
        isActive: true,
      })
        .sort({ createdAt: 1, _id: 1 })
        .limit(MAX_VEHICLES_PER_DRIVER)
        .lean()) as unknown as VehicleDocument[];
      return docs.map(toVehicleView);
    },

    async get(userId, vehicleId) {
      await requireDriver(userId);
      return toVehicleView(await owned(userId, vehicleId));
    },

    async update(userId, vehicleId, patch) {
      await requireDriver(userId);
      const current = await owned(userId, vehicleId);
      const set: Record<string, unknown> = {};
      if (patch.color !== undefined) set['color'] = patch.color;
      if (patch.ac_available !== undefined) set['acAvailable'] = patch.ac_available;
      if (patch.fuel_type !== undefined) set['fuelType'] = patch.fuel_type;
      const key: Record<string, unknown> = {};
      if (patch.make !== undefined) key['make'] = patch.make;
      if (patch.model !== undefined) key['model'] = patch.model;
      if (patch.year !== undefined) key['year'] = patch.year;
      if (patch.plate_number !== undefined) key['plateNumber'] = patch.plate_number;
      if (patch.passenger_seats !== undefined) {
        const type = (await VehicleTypeModel.findById(
          current.vehicleTypeId,
        ).lean()) as unknown as VehicleTypeDocument | null;
        const limit = maxPassengerSeats(current.vehicleTypeCode, type?.maxPassengerSeats ?? 1);
        if (patch.passenger_seats > limit) {
          throw fieldError(
            'passenger_seats',
            current.vehicleTypeCode === 'BIKE'
              ? 'A bike carries exactly one passenger'
              : `This vehicle can have at most ${String(limit)} passenger seats`,
          );
        }
        key['declaredPassengerSeats'] = patch.passenger_seats;
      }
      const changesKey = Object.keys(key).length > 0;

      try {
        const updated = await inTransaction(async (session) => {
          if (patch.is_default) {
            await VehicleModel.updateMany(
              { driverId: current.driverId, isDefault: true, _id: { $ne: current._id } },
              { $set: { isDefault: false } },
              { session },
            );
            set['isDefault'] = true;
          }
          // The state is part of the condition, so a review that started a moment ago is not overtaken.
          const doc = (await VehicleModel.findOneAndUpdate(
            {
              _id: current._id,
              isActive: true,
              ...(changesKey ? { status: { $in: EDITABLE_STATES } } : {}),
            },
            { $set: { ...set, ...key } },
            { session, returnDocument: 'after', runValidators: true },
          ).lean()) as unknown as VehicleDocument | null;
          if (!doc) {
            throw new AppError(
              'CONFLICT',
              'Make, model, year, registration number and seats cannot be changed while the vehicle is in review or approved.',
            );
          }
          return doc;
        });
        return toVehicleView(updated);
      } catch (error) {
        const conflict = duplicateOn(error);
        if (conflict === 'plate') throw alreadyRegistered();
        if (conflict === 'default') {
          throw new AppError(
            'CONFLICT',
            'Another default vehicle was chosen at the same moment. Try again.',
          );
        }
        throw error;
      }
    },

    async requireOwned(userId, vehicleId) {
      const doc = await owned(userId, vehicleId);
      return {
        id: doc._id.toHexString(),
        driverId: doc.driverId.toHexString(),
        vehicleTypeCode: doc.vehicleTypeCode,
        status: doc.status,
      };
    },

    async getForRide(userId, vehicleId) {
      const doc = await owned(userId, vehicleId);
      const type = (await VehicleTypeModel.findById(doc.vehicleTypeId)
        .select('isActive')
        .lean()) as unknown as { isActive: boolean } | null;
      return {
        id: doc._id.toHexString(),
        driverId: doc.driverId.toHexString(),
        vehicleTypeCode: doc.vehicleTypeCode,
        status: doc.status,
        passengerSeatCapacity: doc.passengerSeatCapacity ?? null,
        typeIsActive: type?.isActive ?? false,
      };
    },

    async transitionStatus({
      vehicleId,
      to,
      reason,
      reasonCode,
      approvedSeats,
      onlyFrom,
      session: outer,
    }) {
      const actor = requireActor();
      const trimmed = reason?.trim();
      if (REASON_REQUIRED.includes(to)) {
        if (!trimmed) throw fieldError('reason', `A reason is required to set the status to ${to}`);
        if (trimmed.length > MAX_REASON_LENGTH) {
          throw fieldError('reason', `Use at most ${String(MAX_REASON_LENGTH)} characters`);
        }
      }
      if (to === 'approved' && actor.type !== 'admin')
        throw new Error('Only an admin can approve a vehicle');
      const now = clock.now();
      const id = new Types.ObjectId(vehicleId);

      const run = <T>(work: (session: ClientSession) => Promise<T>): Promise<T> =>
        outer ? work(outer) : inTransaction(work);
      return run(async (session) => {
        const set: Record<string, unknown> = { status: to };
        const unset: Record<string, 1> = {};
        if (to === 'approved') {
          if (approvedSeats === undefined)
            throw new Error('Approving a vehicle needs the verified seats');
          set['passengerSeatCapacity'] = approvedSeats;
          set['approvedBy'] = new Types.ObjectId(actor.id);
          set['approvedAt'] = now;
          unset['rejectionReason'] = 1;
          unset['rejectionReasonCode'] = 1;
        } else if (to === 'pending') {
          unset['rejectionReason'] = 1;
          unset['rejectionReasonCode'] = 1;
        } else if (REASON_REQUIRED.includes(to)) {
          set['rejectionReason'] = trimmed;
          if (reasonCode) set['rejectionReasonCode'] = reasonCode;
          else unset['rejectionReasonCode'] = 1;
        }
        const allowed = vehiclePredecessors(to).filter(
          (from) => !onlyFrom || onlyFrom.includes(from),
        );
        const before = (await VehicleModel.findOneAndUpdate(
          { _id: id, isActive: true, status: { $in: allowed } },
          { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
          { session, returnDocument: 'before' },
        ).lean()) as unknown as VehicleDocument | null;
        if (!before) {
          const current = (await VehicleModel.findOne({ _id: id, isActive: true })
            .session(session)
            .select('status')
            .lean()) as { status: VehicleStatus } | null;
          if (!current) throw notFound();
          throw new AppError(
            'CONFLICT',
            `A vehicle whose status is ${current.status} cannot be moved to ${to}.`,
          );
        }
        await recordAudit(
          {
            action: 'vehicle.status_changed',
            entity: 'vehicle',
            entityId: vehicleId,
            oldValue: { status: before.status },
            newValue: {
              status: to,
              driverId: before.driverId.toHexString(),
              ...(trimmed ? { reason: trimmed } : {}),
              ...(reasonCode ? { reasonCode } : {}),
              ...(to === 'approved' ? { passengerSeatCapacity: approvedSeats } : {}),
            },
          },
          { session },
        );
        const after = (await VehicleModel.findById(id)
          .session(session)
          .lean()) as unknown as VehicleDocument;
        return toVehicleView(after);
      });
    },

    async listForReview({ status, page, search }) {
      const { skip, limit } = toSkipLimit(page);
      const filter: Record<string, unknown> = { status, isActive: true };
      const normalizedSearch = search?.replace(/[\s\-.]/g, '').trim();
      if (normalizedSearch) {
        const escaped = normalizedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter['plateNumber'] = { $regex: escaped, $options: 'i' };
      }
      const [docs, total] = await Promise.all([
        VehicleModel.find(filter)
          .sort({ updatedAt: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .lean() as unknown as Promise<VehicleDocument[]>,
        VehicleModel.countDocuments(filter),
      ]);
      return {
        items: docs.map((doc) => ({ ...toVehicleView(doc), driverId: doc.driverId.toHexString() })),
        pagination: buildPageMeta(page, total),
      };
    },

    async getForReview(vehicleId, session) {
      const doc = (await VehicleModel.findOne({
        _id: vehicleId,
        isActive: true,
      })
        .session(session ?? null)
        .lean()) as unknown as VehicleDocument | null;
      if (!doc) return null;
      const type = (await VehicleTypeModel.findById(doc.vehicleTypeId)
        .session(session ?? null)
        .lean()) as unknown as VehicleTypeDocument | null;
      return {
        ...toVehicleView(doc),
        driverId: doc.driverId.toHexString(),
        maxPassengerSeats: maxPassengerSeats(doc.vehicleTypeCode, type?.maxPassengerSeats ?? 1),
        typeIsActive: type?.isActive ?? false,
      };
    },
  };
}
