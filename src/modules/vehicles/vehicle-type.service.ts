import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { VehicleTypeCode } from '../../types/enums.js';
import { recordAudit } from '../audit/audit.service.js';
import { VehicleTypeModel, type VehicleType, type VehicleTypeDocument } from './vehicle.model.js';
import { BIKE_PASSENGER_SEATS, MAX_PASSENGER_SEATS_ANY_TYPE } from './vehicle-rules.js';

/**
 * Car and Bike as offered by Daily Ride. A first version only: once a type exists in the database the seed never
 * changes it. Bike starts switched off because paid bike rides need a legal approval first (Gujarat). How many
 * passenger seats a car may have is still to be confirmed; 6 allows a seven-seater.
 */
export const DEFAULT_VEHICLE_TYPES: readonly VehicleType[] = [
  {
    code: 'CAR',
    name: 'Car',
    maxPassengerSeats: 6,
    isActive: true,
    requiresLegalApproval: false,
    sortOrder: 1,
  },
  {
    code: 'BIKE',
    name: 'Bike',
    maxPassengerSeats: BIKE_PASSENGER_SEATS,
    isActive: false,
    requiresLegalApproval: true,
    sortOrder: 2,
  },
];

export interface SeedVehicleTypesResult {
  created: string[];
  existing: string[];
}

export async function seedVehicleTypes(): Promise<SeedVehicleTypesResult> {
  const result: SeedVehicleTypesResult = { created: [], existing: [] };
  for (const type of DEFAULT_VEHICLE_TYPES) {
    const outcome = await VehicleTypeModel.updateOne(
      { code: type.code },
      { $setOnInsert: type },
      { upsert: true, runValidators: true },
    );
    (outcome.upsertedCount === 1 ? result.created : result.existing).push(type.code);
  }
  getLogger().info(result, 'Vehicle types seeded');
  return result;
}

export async function listVehicleTypes(): Promise<VehicleTypeDocument[]> {
  return (await VehicleTypeModel.find()
    .sort({ sortOrder: 1, code: 1 })
    .limit(10)
    .lean()) as unknown as VehicleTypeDocument[];
}

const MAX_REASON_LENGTH = 300;

function checkReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REASON_LENGTH) {
    throw new AppError(
      'VALIDATION_ERROR',
      `A reason of 1 to ${String(MAX_REASON_LENGTH)} characters is required.`,
    );
  }
  return trimmed;
}

/**
 * Switches a vehicle type on or off for new registrations and approvals. A type that needs a legal approval can
 * only be switched on together with a reference to that approval. Existing vehicles are not changed; publishing
 * rides also checks the city's own setting. Must run inside an audit actor.
 */
export async function setVehicleTypeActive(input: {
  code: VehicleTypeCode;
  active: boolean;
  reason: string;
  legalApprovalReference?: string | undefined;
}): Promise<VehicleTypeDocument> {
  const reason = checkReason(input.reason);
  const reference = input.legalApprovalReference?.trim();
  return inTransaction(async (session) => {
    const current = (await VehicleTypeModel.findOne({ code: input.code })
      .session(session)
      .lean()) as unknown as VehicleTypeDocument | null;
    if (!current)
      throw new AppError(
        'NOT_FOUND',
        `Vehicle type ${input.code} does not exist. Run the seed first.`,
      );
    if (current.isActive === input.active) {
      throw new AppError('CONFLICT', `${input.code} is already ${input.active ? 'on' : 'off'}.`);
    }
    if (input.active && current.requiresLegalApproval && !reference) {
      throw new AppError(
        'VALIDATION_ERROR',
        `${input.code} needs a legal approval reference to be switched on.`,
      );
    }
    const set: Record<string, unknown> = { isActive: input.active };
    if (input.active && reference) set['legalApprovalReference'] = reference;
    const updated = (await VehicleTypeModel.findOneAndUpdate(
      { _id: current._id, isActive: current.isActive },
      { $set: set },
      { session, returnDocument: 'after', runValidators: true },
    ).lean()) as unknown as VehicleTypeDocument | null;
    if (!updated)
      throw new AppError('CONFLICT', 'The vehicle type changed at the same moment. Try again.');
    await recordAudit(
      {
        action: input.active ? 'vehicle_type.enabled' : 'vehicle_type.disabled',
        entity: 'vehicle_type',
        entityId: current._id.toHexString(),
        oldValue: { isActive: current.isActive },
        newValue: {
          code: input.code,
          isActive: input.active,
          reason,
          ...(reference ? { legalApprovalReference: reference } : {}),
        },
      },
      { session },
    );
    return updated;
  });
}

/** Changes how many passenger seats a car may have at most. Bike stays at one, always. Must run inside an audit actor. */
export async function setVehicleTypeMaxSeats(input: {
  code: VehicleTypeCode;
  seats: number;
  reason: string;
}): Promise<VehicleTypeDocument> {
  const reason = checkReason(input.reason);
  if (input.code === 'BIKE')
    throw new AppError('VALIDATION_ERROR', 'A bike carries exactly one passenger.');
  if (
    !Number.isSafeInteger(input.seats) ||
    input.seats < 1 ||
    input.seats > MAX_PASSENGER_SEATS_ANY_TYPE
  ) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Seats must be a whole number from 1 to ${String(MAX_PASSENGER_SEATS_ANY_TYPE)}.`,
    );
  }
  return inTransaction(async (session) => {
    const before = (await VehicleTypeModel.findOneAndUpdate(
      { code: input.code },
      { $set: { maxPassengerSeats: input.seats } },
      { session, returnDocument: 'before', runValidators: true },
    ).lean()) as unknown as VehicleTypeDocument | null;
    if (!before)
      throw new AppError(
        'NOT_FOUND',
        `Vehicle type ${input.code} does not exist. Run the seed first.`,
      );
    await recordAudit(
      {
        action: 'vehicle_type.max_seats_changed',
        entity: 'vehicle_type',
        entityId: before._id.toHexString(),
        oldValue: { maxPassengerSeats: before.maxPassengerSeats },
        newValue: { code: input.code, maxPassengerSeats: input.seats, reason },
      },
      { session },
    );
    return (await VehicleTypeModel.findById(before._id)
      .session(session)
      .lean()) as unknown as VehicleTypeDocument;
  });
}
