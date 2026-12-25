import { Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { requireActor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import type { VehicleStatus, VehicleTypeCode } from '@/types/enums.js';
import { systemClock } from '@/utils/date.js';
import { buildPageMeta, toSkipLimit } from '@/utils/pagination.js';
import { escapeRegex } from '@/utils/validation.js';
import { toVehicleDto } from '../helpers/vehicle-mapper.helper.js';
import {
  EDITABLE_STATES,
  MAX_VEHICLES_PER_DRIVER,
  maxPassengerSeats,
  vehiclePredecessors,
} from '../helpers/vehicle-rules.helper.js';
import type {
  VehicleDto,
  VehicleService,
  VehicleServiceDependencies,
} from '../interfaces/vehicles.interface.js';
import type { VehicleDocument, VehicleTypeDocument } from '../models/vehicle.model.js';
import { createVehicleRepository } from '../repositories/vehicle.repository.js';

const MAX_REASON_LENGTH = 500;
const REASON_REQUIRED: readonly VehicleStatus[] = ['rejected', 'suspended'];

const notFound = (): AppError => new AppError('NOT_FOUND', 'Vehicle not found.');
const fieldError = (path: string, message: string): AppError =>
  new AppError('VALIDATION_ERROR', message, { errors: [{ path, message }] });

function duplicateOn(error: unknown): string | null {
  if (!isDuplicateKeyError(error)) return null;
  const keyPattern = (error as { keyPattern?: Record<string, unknown> }).keyPattern;
  const fields = Object.keys(keyPattern ?? {});
  if (fields.includes('plateNumber')) return 'plate';
  if (fields.includes('vehicleTypeCode')) return 'vehicleType';
  if (fields.includes('slot')) return 'slot';
  if (fields.includes('isDefault') || (fields.length === 1 && fields[0] === 'driverId')) {
    return 'default';
  }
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
  new AppError('CONFLICT', 'A vehicle with this registration number is already registered.', {
    errors: [{ path: 'plate_number', message: 'This registration number is already registered' }],
  });

/**
 * Creates the driver vehicle service handling slot-bounded vehicle registration, edits within
 * editable states, ride seat capacity gating, and audited admin review state transitions.
 */
export function createVehicleService(deps: VehicleServiceDependencies): VehicleService {
  const { driver } = deps;
  const repository = deps.repository ?? createVehicleRepository();
  const clock = deps.clock ?? systemClock;

  async function requireDriver(userId: string): Promise<void> {
    await driver.getVerificationStatus(userId);
  }

  async function activeType(code: VehicleTypeCode): Promise<VehicleTypeDocument> {
    const type = await repository.findVehicleTypeByCode(code);
    if (!type || !type.isActive) {
      throw fieldError(
        'vehicle_type_code',
        `${code === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not available yet`,
      );
    }
    return type;
  }

  async function owned(userId: string, vehicleId: string): Promise<VehicleDocument> {
    const doc = await repository.findOwnedActive(userId, vehicleId);
    if (!doc) throw notFound();
    return doc;
  }

  return {
    async listTypes(userId) {
      await requireDriver(userId);
      const types = await repository.listActiveVehicleTypes();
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

      for (let attempt = 0; attempt < MAX_VEHICLES_PER_DRIVER + 2; attempt += 1) {
        const existing = await repository.listDriverSlots(driverId);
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
          const created = await repository.createVehicle({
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
          return toVehicleDto(created);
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
      const docs = await repository.listOwnedActive(userId);
      return docs.map(toVehicleDto);
    },

    async get(userId, vehicleId) {
      await requireDriver(userId);
      return toVehicleDto(await owned(userId, vehicleId));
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
        const type = await repository.findVehicleTypeById(current.vehicleTypeId);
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
        const updated = await repository.runInTransaction(async (session) => {
          if (patch.is_default) {
            await repository.clearDefaultFlagExcept(current.driverId, current._id, session);
            set['isDefault'] = true;
          }
          const doc = await repository.updateVehicleAtomically({
            vehicleId: current._id,
            ...(changesKey ? { allowedStatuses: EDITABLE_STATES } : {}),
            set: { ...set, ...key },
            returnDocument: 'after',
            session,
          });
          if (!doc) {
            throw new AppError(
              'CONFLICT',
              'Make, model, year, registration number and seats cannot be changed while the vehicle is in review or approved.',
            );
          }
          return doc;
        });
        return toVehicleDto(updated);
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
      const type = await repository.findVehicleTypeById(doc.vehicleTypeId);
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
    }): Promise<VehicleDto> {
      const actor = requireActor();
      const trimmed = reason?.trim();
      if (REASON_REQUIRED.includes(to)) {
        if (!trimmed) throw fieldError('reason', `A reason is required to set the status to ${to}`);
        if (trimmed.length > MAX_REASON_LENGTH) {
          throw fieldError('reason', `Use at most ${String(MAX_REASON_LENGTH)} characters`);
        }
      }
      if (to === 'approved' && actor.type !== 'admin') {
        throw new Error('Only an admin can approve a vehicle');
      }
      const now = clock.now();
      const id = new Types.ObjectId(vehicleId);

      return repository.runInTransaction(async (session) => {
        const set: Record<string, unknown> = { status: to };
        const unset: Record<string, 1> = {};
        if (to === 'approved') {
          if (approvedSeats === undefined) {
            throw new Error('Approving a vehicle needs the verified seats');
          }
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
        const before = await repository.updateVehicleAtomically({
          vehicleId: id,
          allowedStatuses: allowed,
          set,
          unset,
          returnDocument: 'before',
          session,
        });
        if (!before) {
          const current = await repository.findActiveStatusById(id, session);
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
        const after = await repository.findByIdLean(id, session);
        if (!after) throw notFound();
        return toVehicleDto(after);
      }, outer);
    },

    async listForReview({ status, page, search }) {
      const { skip, limit } = toSkipLimit(page);
      const normalizedSearch = search?.replace(/[\s\-.]/g, '').trim();
      const platePattern = normalizedSearch ? escapeRegex(normalizedSearch) : undefined;
      const { docs, total } = await repository.listForReview({
        status,
        skip,
        limit,
        platePattern,
      });
      return {
        items: docs.map((doc) => ({ ...toVehicleDto(doc), driverId: doc.driverId.toHexString() })),
        pagination: buildPageMeta(page, total),
      };
    },

    async getForReview(vehicleId, session) {
      const doc = await repository.findActiveByIdLean(vehicleId, session);
      if (!doc) return null;
      const type = await repository.findVehicleTypeById(doc.vehicleTypeId, session);
      return {
        ...toVehicleDto(doc),
        driverId: doc.driverId.toHexString(),
        maxPassengerSeats: maxPassengerSeats(doc.vehicleTypeCode, type?.maxPassengerSeats ?? 1),
        typeIsActive: type?.isActive ?? false,
      };
    },
  };
}
