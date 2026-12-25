import { z } from 'zod';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { VEHICLE_TYPE_CODE_PATTERN, type VehicleTypeCode } from '../../types/enums.js';
import { recordAudit } from '../audit/audit.service.js';
import { DocumentTypeModel } from '../driver/document.model.js';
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
    .limit(100)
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
 * Switches a vehicle type on or off for new registrations and approvals. Existing vehicles are not changed;
 * publishing rides also checks the city's own setting. Must run inside an audit actor.
 */
export async function setVehicleTypeActive(input: {
  code: VehicleTypeCode;
  active: boolean;
  reason: string;
}): Promise<VehicleTypeDocument> {
  const reason = checkReason(input.reason);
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
    const updated = (await VehicleTypeModel.findOneAndUpdate(
      { _id: current._id, isActive: current.isActive },
      { $set: { isActive: input.active } },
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

const DUPLICATE_KEY = 11000;
const DOC_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,49}$/;
const vehicleTypeCodeInputSchema = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .pipe(
    z
      .string()
      .regex(
        VEHICLE_TYPE_CODE_PATTERN,
        'Use uppercase letters, digits and underscores (2-24 chars), starting with a letter',
      ),
  );
const docCodeListSchema = z
  .array(
    z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(DOC_CODE_PATTERN, 'Invalid document type code')),
  )
  .max(20)
  .transform((codes) => [...new Set(codes)]);

export interface AdminVehicleTypeDto {
  id: string;
  code: VehicleTypeCode;
  name: string;
  defaultPassengerSeats: number;
  maxPassengerSeats: number;
  requiredDocCodes: string[];
  optionalDocCodes: string[];
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export function toAdminVehicleTypeDto(doc: VehicleTypeDocument): AdminVehicleTypeDto {
  return {
    id: doc._id.toHexString(),
    code: doc.code,
    name: doc.name,
    defaultPassengerSeats: doc.defaultPassengerSeats ?? 1,
    maxPassengerSeats: doc.maxPassengerSeats,
    requiredDocCodes: [...(doc.requiredDocCodes ?? [])],
    optionalDocCodes: [...(doc.optionalDocCodes ?? [])],
    isActive: doc.isActive,
    sortOrder: doc.sortOrder,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export const vehicleTypeCodeParamsSchema = z.object({
  code: vehicleTypeCodeInputSchema,
});

export const createVehicleTypeSchema = z
  .object({
    code: vehicleTypeCodeInputSchema,
    name: z.string().trim().min(1, 'Name is required').max(50, 'Name is too long'),
    default_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).default(1),
    max_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE),
    required_doc_codes: docCodeListSchema.default([]),
    optional_doc_codes: docCodeListSchema.default([]),
    is_active: z.boolean().default(false),
    sort_order: z.number().int().min(0).max(1000).default(0),
    reason: z.string().trim().min(1).max(MAX_REASON_LENGTH),
  })
  .strict();

export type CreateVehicleTypeInput = z.output<typeof createVehicleTypeSchema>;

export const updateVehicleTypeConfigSchema = z
  .object({
    name: z.string().trim().min(1).max(50).optional(),
    max_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).optional(),
    default_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).optional(),
    required_doc_codes: docCodeListSchema.optional(),
    optional_doc_codes: docCodeListSchema.optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(1000).optional(),
    reason: z.string().trim().min(1).max(MAX_REASON_LENGTH),
  })
  .strict()
  .refine(
    (body) => {
      const { reason: _reason, ...rest } = body;
      return Object.values(rest).some((value) => value !== undefined);
    },
    { message: 'Send at least one field to update' },
  );

export type UpdateVehicleTypeConfigInput = z.output<typeof updateVehicleTypeConfigSchema>;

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

function assertNoDocOverlap(requiredCodes: readonly string[], optionalCodes: readonly string[]) {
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
): Promise<void> {
  const allCodes = [...new Set([...requiredCodes, ...optionalCodes])];
  if (allCodes.length === 0) return;
  const found = (await DocumentTypeModel.find({
    code: { $in: allCodes },
    appliesTo: 'vehicle',
  })
    .select('code')
    .lean()) as unknown as { code: string }[];
  const existing = new Set(found.map((d) => d.code));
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

/** Admin list of all vehicle types (active + inactive). */
export async function listAdminVehicleTypes(): Promise<AdminVehicleTypeDto[]> {
  const docs = await listVehicleTypes();
  return docs.map(toAdminVehicleTypeDto);
}

/**
 * Creates a new dynamic vehicle type (e.g. AUTO, SUV, EV_CAR) from the Admin panel.
 * Preserves Bike 1-seat lock, doc code existence checks, legal-approval gates, and audit logging.
 */
export async function createVehicleType(
  input: CreateVehicleTypeInput,
): Promise<AdminVehicleTypeDto> {
  const reason = checkReason(input.reason);
  assertSeatBounds(input.code, input.default_passenger_seats, input.max_passenger_seats);
  assertNoDocOverlap(input.required_doc_codes, input.optional_doc_codes);
  await assertVehicleDocCodesExist(input.required_doc_codes, input.optional_doc_codes);

  try {
    return await inTransaction(async (session) => {
      const [created] = await VehicleTypeModel.create(
        [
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
        ],
        { session },
      );
      if (!created) throw new AppError('INTERNAL_ERROR', 'Could not create vehicle type');
      const dto = toAdminVehicleTypeDto(created.toObject() as unknown as VehicleTypeDocument);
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
    if ((error as { code?: number }).code === DUPLICATE_KEY) {
      throw new AppError('CONFLICT', 'A vehicle type with this code already exists');
    }
    throw error;
  }
}

/**
 * Updates vehicle type configuration from the Admin panel while preserving hard platform safety
 * invariants: Bike is always locked to 1 passenger seat.
 */
export async function updateVehicleTypeConfig(
  code: VehicleTypeCode,
  input: UpdateVehicleTypeConfigInput,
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
    );
  }

  return inTransaction(async (session) => {
    const current = (await VehicleTypeModel.findOne({ code })
      .session(session)
      .lean()) as unknown as VehicleTypeDocument | null;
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

    const updated = (await VehicleTypeModel.findOneAndUpdate(
      { _id: current._id },
      { $set: set },
      { session, returnDocument: 'after', runValidators: true },
    ).lean()) as unknown as VehicleTypeDocument | null;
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
