import { getLogger } from '@/config/logger.js';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import type { VehicleTypeCode } from '@/types/enums.js';
import { toAdminVehicleTypeDto } from '../helpers/vehicle-mapper.helper.js';
import {
  BIKE_PASSENGER_SEATS,
  MAX_PASSENGER_SEATS_ANY_TYPE,
} from '../helpers/vehicle-rules.helper.js';
import type {
  AdminVehicleTypeDto,
  SeedVehicleTypesResult,
  VehicleTypeRepository,
} from '../interfaces/vehicles.interface.js';
import type { VehicleType, VehicleTypeDocument } from '../models/vehicle.model.js';
import { createVehicleTypeRepository } from '../repositories/vehicle.repository.js';
import {
  MAX_VEHICLE_TYPE_REASON_LENGTH,
  type CreateVehicleTypeInput,
  type UpdateVehicleTypeConfigInput,
} from '../validations/vehicle-type.validation.js';

const defaultRepository: VehicleTypeRepository = createVehicleTypeRepository();

/** Default initial vehicle types inserted idempotently on seed without overwriting live configuration. */
export const DEFAULT_VEHICLE_TYPES: readonly VehicleType[] = [
  {
    code: 'CAR',
    name: 'Car',
    maxPassengerSeats: 6,
    defaultPassengerSeats: 1,
    requiredDocCodes: ['VEHICLE_RC', 'VEHICLE_PHOTO'],
    optionalDocCodes: ['VEHICLE_INSURANCE', 'VEHICLE_PUC'],
    isActive: true,
    sortOrder: 1,
  },
  {
    code: 'BIKE',
    name: 'Bike',
    maxPassengerSeats: BIKE_PASSENGER_SEATS,
    defaultPassengerSeats: BIKE_PASSENGER_SEATS,
    requiredDocCodes: ['VEHICLE_RC', 'VEHICLE_PHOTO'],
    optionalDocCodes: ['VEHICLE_INSURANCE', 'VEHICLE_PUC'],
    isActive: false,
    sortOrder: 2,
  },
];

function checkReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_VEHICLE_TYPE_REASON_LENGTH) {
    throw new AppError(
      'VALIDATION_ERROR',
      `A reason of 1 to ${String(MAX_VEHICLE_TYPE_REASON_LENGTH)} characters is required.`,
    );
  }
  return trimmed;
}

function assertSeatBounds(code: string, defaultSeats: number, maxSeats: number): void {
  if (code === 'BIKE') {
    if (maxSeats !== BIKE_PASSENGER_SEATS) {
      throw new AppError('VALIDATION_ERROR', 'A bike carries exactly one passenger.', {
        errors: [{ path: 'max_passenger_seats', message: 'Bike max seats must be 1' }],
      });
    }
    if (defaultSeats !== BIKE_PASSENGER_SEATS) {
      throw new AppError('VALIDATION_ERROR', 'A bike carries exactly one passenger.', {
        errors: [{ path: 'default_passenger_seats', message: 'Bike default seats must be 1' }],
      });
    }
  }
  if (defaultSeats > maxSeats) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Default passenger seats cannot exceed max passenger seats.',
      {
        errors: [
          {
            path: 'default_passenger_seats',
            message: `Must be at most ${String(maxSeats)}`,
          },
        ],
      },
    );
  }
}

function assertNoDocOverlap(
  requiredCodes: readonly string[],
  optionalCodes: readonly string[],
): void {
  const requiredSet = new Set(requiredCodes);
  const overlap = optionalCodes.find((docCode) => requiredSet.has(docCode));
  if (overlap) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Document code ${overlap} cannot be both required and optional.`,
      {
        errors: [
          {
            path: 'optional_doc_codes',
            message: `${overlap} is already listed in required_doc_codes`,
          },
        ],
      },
    );
  }
}

async function assertVehicleDocCodesExist(
  requiredCodes: readonly string[],
  optionalCodes: readonly string[],
  repository: VehicleTypeRepository,
): Promise<void> {
  const allCodes = [...new Set([...requiredCodes, ...optionalCodes])];
  if (allCodes.length === 0) return;
  const existing = await repository.findExistingVehicleDocCodes(allCodes);
  const missing = allCodes.filter((c) => !existing.has(c));
  if (missing.length > 0) {
    const requiredSet = new Set(requiredCodes);
    const errors = missing.map((code) => ({
      path: requiredSet.has(code) ? 'required_doc_codes' : 'optional_doc_codes',
      message: `Unknown vehicle document type code: ${code}`,
    }));
    throw new AppError(
      'VALIDATION_ERROR',
      `Unknown vehicle document type code(s): ${missing.join(', ')}`,
      { errors },
    );
  }
}

/** Idempotently seeds `DEFAULT_VEHICLE_TYPES` into MongoDB without clobbering existing types. */
export async function seedVehicleTypes(
  repository: VehicleTypeRepository = defaultRepository,
): Promise<SeedVehicleTypesResult> {
  const result: SeedVehicleTypesResult = { created: [], existing: [] };
  for (const type of DEFAULT_VEHICLE_TYPES) {
    const inserted = await repository.upsertDefaultType(type);
    (inserted ? result.created : result.existing).push(type.code);
  }
  getLogger().info(result, 'Vehicle types seeded');
  return result;
}

/** Lists all master vehicle type documents sorted by `sortOrder` and `code`. */
export async function listVehicleTypes(
  repository: VehicleTypeRepository = defaultRepository,
): Promise<VehicleTypeDocument[]> {
  return repository.listAllTypes();
}

/** Enables or disables a vehicle type for new registrations and approvals inside an audited transaction. */
export async function setVehicleTypeActive(
  input: {
    code: VehicleTypeCode;
    active: boolean;
    reason: string;
  },
  repository: VehicleTypeRepository = defaultRepository,
): Promise<VehicleTypeDocument> {
  const reason = checkReason(input.reason);
  return repository.runInTransaction(async (session) => {
    const current = await repository.findByCode(input.code, session);
    if (!current) {
      throw new AppError(
        'NOT_FOUND',
        `Vehicle type ${input.code} does not exist. Run the seed first.`,
      );
    }
    if (current.isActive === input.active) {
      throw new AppError('CONFLICT', `${input.code} is already ${input.active ? 'on' : 'off'}.`);
    }
    const updated = await repository.updateActiveAtomically({
      id: current._id,
      expectedActive: current.isActive,
      nextActive: input.active,
      session,
    });
    if (!updated) {
      throw new AppError('CONFLICT', 'The vehicle type changed at the same moment. Try again.');
    }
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
        },
      },
      { session },
    );
    return updated;
  });
}

/** Updates maximum passenger seats on a non-bike vehicle category inside an audited transaction. */
export async function setVehicleTypeMaxSeats(
  input: {
    code: VehicleTypeCode;
    seats: number;
    reason: string;
  },
  repository: VehicleTypeRepository = defaultRepository,
): Promise<VehicleTypeDocument> {
  const reason = checkReason(input.reason);
  if (input.code === 'BIKE') {
    throw new AppError('VALIDATION_ERROR', 'A bike carries exactly one passenger.');
  }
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
  return repository.runInTransaction(async (session) => {
    const before = await repository.updateMaxSeatsBefore({
      code: input.code,
      seats: input.seats,
      session,
    });
    if (!before) {
      throw new AppError(
        'NOT_FOUND',
        `Vehicle type ${input.code} does not exist. Run the seed first.`,
      );
    }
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
    const after = await repository.findByIdLean(before._id, session);
    if (!after) {
      throw new AppError('NOT_FOUND', `Vehicle type ${input.code} not found`);
    }
    return after;
  });
}

/** Admin list of all configured vehicle types (active and inactive). */
export async function listAdminVehicleTypes(
  repository: VehicleTypeRepository = defaultRepository,
): Promise<AdminVehicleTypeDto[]> {
  const docs = await listVehicleTypes(repository);
  return docs.map(toAdminVehicleTypeDto);
}

/**
 * Creates a new dynamic vehicle type from the Admin panel while preserving Bike 1-seat lock and
 * vehicle document type existence checks.
 */
export async function createVehicleType(
  input: CreateVehicleTypeInput,
  repository: VehicleTypeRepository = defaultRepository,
): Promise<AdminVehicleTypeDto> {
  const reason = checkReason(input.reason);
  assertSeatBounds(input.code, input.default_passenger_seats, input.max_passenger_seats);
  assertNoDocOverlap(input.required_doc_codes, input.optional_doc_codes);
  await assertVehicleDocCodesExist(input.required_doc_codes, input.optional_doc_codes, repository);

  try {
    return await repository.runInTransaction(async (session) => {
      const created = await repository.createType(
        {
          code: input.code,
          name: input.name,
          defaultPassengerSeats: input.default_passenger_seats,
          maxPassengerSeats: input.max_passenger_seats,
          requiredDocCodes: input.required_doc_codes,
          optionalDocCodes: input.optional_doc_codes,
          isActive: input.is_active,
          sortOrder: input.sort_order,
        },
        session,
      );
      const dto = toAdminVehicleTypeDto(created);
      await recordAudit(
        {
          action: 'vehicle_type.created',
          entity: 'vehicle_type',
          entityId: dto.id,
          newValue: { ...dto, reason },
        },
        { session },
      );
      return dto;
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('CONFLICT', 'A vehicle type with this code already exists');
    }
    throw error;
  }
}

/**
 * Updates vehicle type configuration from the Admin panel while enforcing the immutable Bike 1-seat
 * safety invariant and non-overlapping required/optional document codes.
 */
export async function updateVehicleTypeConfig(
  code: VehicleTypeCode,
  input: UpdateVehicleTypeConfigInput,
  repository: VehicleTypeRepository = defaultRepository,
): Promise<AdminVehicleTypeDto> {
  const reason = checkReason(input.reason);
  if (code === 'BIKE') {
    if (
      input.max_passenger_seats !== undefined &&
      input.max_passenger_seats !== BIKE_PASSENGER_SEATS
    ) {
      throw new AppError('VALIDATION_ERROR', 'A bike carries exactly one passenger.', {
        errors: [{ path: 'max_passenger_seats', message: 'Bike max seats must be 1' }],
      });
    }
    if (
      input.default_passenger_seats !== undefined &&
      input.default_passenger_seats !== BIKE_PASSENGER_SEATS
    ) {
      throw new AppError('VALIDATION_ERROR', 'A bike carries exactly one passenger.', {
        errors: [{ path: 'default_passenger_seats', message: 'Bike default seats must be 1' }],
      });
    }
  }
  if (input.required_doc_codes !== undefined || input.optional_doc_codes !== undefined) {
    await assertVehicleDocCodesExist(
      input.required_doc_codes ?? [],
      input.optional_doc_codes ?? [],
      repository,
    );
  }

  return repository.runInTransaction(async (session) => {
    const current = await repository.findByCode(code, session);
    if (!current) {
      throw new AppError('NOT_FOUND', `Vehicle type ${code} does not exist. Run the seed first.`);
    }

    const nextMax = input.max_passenger_seats ?? current.maxPassengerSeats;
    const nextDefault = input.default_passenger_seats ?? current.defaultPassengerSeats ?? 1;
    assertSeatBounds(code, nextDefault, nextMax);

    const nextRequired = input.required_doc_codes ?? current.requiredDocCodes ?? [];
    const nextOptional = input.optional_doc_codes ?? current.optionalDocCodes ?? [];
    assertNoDocOverlap(nextRequired, nextOptional);

    const set: Record<string, unknown> = {};
    if (input.name !== undefined) set['name'] = input.name;
    if (input.max_passenger_seats !== undefined) {
      set['maxPassengerSeats'] = input.max_passenger_seats;
    }
    if (input.default_passenger_seats !== undefined) {
      set['defaultPassengerSeats'] = input.default_passenger_seats;
    }
    if (input.required_doc_codes !== undefined) set['requiredDocCodes'] = nextRequired;
    if (input.optional_doc_codes !== undefined) set['optionalDocCodes'] = nextOptional;
    if (input.is_active !== undefined) set['isActive'] = input.is_active;
    if (input.sort_order !== undefined) set['sortOrder'] = input.sort_order;

    const updated = await repository.updateTypeById(current._id, set, session);
    if (!updated) throw new AppError('NOT_FOUND', `Vehicle type ${code} not found`);

    const oldDto = toAdminVehicleTypeDto(current);
    const newDto = toAdminVehicleTypeDto(updated);
    await recordAudit(
      {
        action: 'vehicle_type.updated',
        entity: 'vehicle_type',
        entityId: newDto.id,
        oldValue: oldDto,
        newValue: { ...newDto, reason },
      },
      { session },
    );
    return newDto;
  });
}
