import { jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { requirePermission } from '../../../src/middlewares/authorize.js';
import { runWithActor } from '../../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../../src/modules/audit/audit.model.js';
import {
  applyPatch,
  cityConfigPatchSchema,
  cityConfigValuesSchema,
} from '../../../src/modules/city-config/city-config.validation.js';
import { DocumentTypeModel } from '../../../src/modules/driver/document.model.js';
import {
  createVehicleType,
  createVehicleTypeSchema,
  DEFAULT_VEHICLE_TYPES,
  updateVehicleTypeConfig,
  updateVehicleTypeConfigSchema,
  vehicleTypeCodeParamsSchema,
} from '../../../src/modules/vehicles/vehicle-type.service.js';
import {
  VehicleTypeModel,
  type VehicleTypeDocument,
} from '../../../src/modules/vehicles/vehicle.model.js';
import { asId } from '../../../src/types/ids.js';

const ADMIN_ACTOR = { type: 'admin' as const, id: new Types.ObjectId().toHexString() };

function mockSession() {
  const session = {
    withTransaction: async (fn: () => Promise<unknown>) => fn(),
    endSession: () => Promise.resolve(),
  };
  jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as never);
  return session;
}

function makeVehicleTypeDoc(overrides: Partial<VehicleTypeDocument> = {}): VehicleTypeDocument {
  return {
    _id: new Types.ObjectId(),
    code: 'AUTO',
    name: 'Auto Rickshaw',
    defaultPassengerSeats: 1,
    maxPassengerSeats: 3,
    requiredDocCodes: ['VEHICLE_RC', 'VEHICLE_PHOTO'],
    optionalDocCodes: ['VEHICLE_INSURANCE', 'VEHICLE_PUC'],
    isActive: false,
    sortOrder: 3,
    createdAt: new Date('2030-01-01T00:00:00.000Z'),
    updatedAt: new Date('2030-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function mockVehicleDocTypes(codes: readonly string[]) {
  return jest.spyOn(DocumentTypeModel, 'find').mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest
        .fn<() => Promise<{ code: string }[]>>()
        .mockResolvedValue(codes.map((code) => ({ code }))),
    }),
  } as never);
}

describe('admin vehicle types configuration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('seeds CAR (max 6, default 1, active) and BIKE (max 1, default 1, legal-approval gated)', () => {
    const car = DEFAULT_VEHICLE_TYPES.find((t) => t.code === 'CAR');
    const bike = DEFAULT_VEHICLE_TYPES.find((t) => t.code === 'BIKE');
    expect(car).toMatchObject({
      code: 'CAR',
      defaultPassengerSeats: 1,
      maxPassengerSeats: 6,
      isActive: true,
      requiredDocCodes: ['VEHICLE_RC', 'VEHICLE_PHOTO'],
      optionalDocCodes: ['VEHICLE_INSURANCE', 'VEHICLE_PUC'],
    });
    expect(bike).toMatchObject({
      code: 'BIKE',
      defaultPassengerSeats: 1,
      maxPassengerSeats: 1,
      isActive: false,
    });
  });

  it('normalizes dynamic vehicle type path params and rejects malformed codes', () => {
    expect(vehicleTypeCodeParamsSchema.parse({ code: 'car' })).toEqual({ code: 'CAR' });
    expect(vehicleTypeCodeParamsSchema.parse({ code: 'bike' })).toEqual({ code: 'BIKE' });
    expect(vehicleTypeCodeParamsSchema.parse({ code: 'auto' })).toEqual({ code: 'AUTO' });
    expect(vehicleTypeCodeParamsSchema.parse({ code: 'ev_car' })).toEqual({ code: 'EV_CAR' });
    expect(vehicleTypeCodeParamsSchema.safeParse({ code: '1AUTO' }).success).toBe(false);
    expect(vehicleTypeCodeParamsSchema.safeParse({ code: 'A' }).success).toBe(false);
    expect(vehicleTypeCodeParamsSchema.safeParse({ code: 'AUTO-RICK' }).success).toBe(false);
    expect(vehicleTypeCodeParamsSchema.safeParse({ code: 'A'.repeat(25) }).success).toBe(false);
  });

  it('validates update payloads, requires reason, and deduplicates/uppercases doc codes', () => {
    expect(
      updateVehicleTypeConfigSchema.parse({
        default_passenger_seats: 2,
        max_passenger_seats: 6,
        required_doc_codes: ['vehicle_rc', 'VEHICLE_RC'],
        optional_doc_codes: ['vehicle_insurance', 'vehicle_puc'],
        reason: 'Policy update',
      }),
    ).toEqual({
      default_passenger_seats: 2,
      max_passenger_seats: 6,
      required_doc_codes: ['VEHICLE_RC'],
      optional_doc_codes: ['VEHICLE_INSURANCE', 'VEHICLE_PUC'],
      reason: 'Policy update',
    });

    expect(updateVehicleTypeConfigSchema.safeParse({ reason: 'Nothing changed' }).success).toBe(
      false,
    );
    expect(updateVehicleTypeConfigSchema.safeParse({ max_passenger_seats: 4 }).success).toBe(false);
  });

  it('creates a dynamic vehicle type (AUTO) and writes vehicle_type.created audit entry', async () => {
    mockSession();
    mockVehicleDocTypes(['VEHICLE_RC', 'VEHICLE_PHOTO', 'VEHICLE_INSURANCE', 'VEHICLE_PUC']);
    const createdDoc = makeVehicleTypeDoc();
    jest
      .spyOn(VehicleTypeModel, 'create')
      .mockResolvedValue([{ toObject: () => createdDoc }] as never);
    const auditSpy = jest.spyOn(AuditLogModel, 'create').mockResolvedValue([] as never);

    const parsed = createVehicleTypeSchema.parse({
      code: 'auto',
      name: 'Auto Rickshaw',
      default_passenger_seats: 1,
      max_passenger_seats: 3,
      required_doc_codes: ['VEHICLE_RC', 'VEHICLE_PHOTO'],
      optional_doc_codes: ['VEHICLE_INSURANCE', 'VEHICLE_PUC'],
      is_active: false,
      sort_order: 3,
      reason: 'Launch auto category',
    });

    const dto = await runWithActor(ADMIN_ACTOR, () => createVehicleType(parsed));
    expect(dto).toMatchObject({
      code: 'AUTO',
      name: 'Auto Rickshaw',
      defaultPassengerSeats: 1,
      maxPassengerSeats: 3,
      isActive: false,
      sortOrder: 3,
    });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const auditArg = auditSpy.mock.calls[0]?.[0] as { action: string }[];
    expect(auditArg[0]?.action).toBe('vehicle_type.created');
  });

  it('returns 409 CONFLICT when creating a duplicate vehicle type code', async () => {
    mockSession();
    mockVehicleDocTypes(['VEHICLE_RC']);
    jest.spyOn(VehicleTypeModel, 'create').mockRejectedValue({ code: 11000 });

    await expect(
      runWithActor(ADMIN_ACTOR, () =>
        createVehicleType(
          createVehicleTypeSchema.parse({
            code: 'AUTO',
            name: 'Auto Rickshaw',
            max_passenger_seats: 3,
            required_doc_codes: ['VEHICLE_RC'],
            reason: 'Duplicate attempt',
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('rejects overlapping doc codes, default > max, unknown doc codes, and BIKE > 1', async () => {
    await expect(
      createVehicleType(
        createVehicleTypeSchema.parse({
          code: 'SUV',
          name: 'SUV',
          default_passenger_seats: 6,
          max_passenger_seats: 4,
          reason: 'Bad seats',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      createVehicleType(
        createVehicleTypeSchema.parse({
          code: 'SUV',
          name: 'SUV',
          max_passenger_seats: 6,
          required_doc_codes: ['VEHICLE_RC'],
          optional_doc_codes: ['VEHICLE_RC'],
          reason: 'Overlap docs',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      createVehicleType(
        createVehicleTypeSchema.parse({
          code: 'BIKE',
          name: 'Bike',
          max_passenger_seats: 2,
          reason: 'Unsafe bike seats',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    mockVehicleDocTypes(['VEHICLE_RC']);
    await expect(
      createVehicleType(
        createVehicleTypeSchema.parse({
          code: 'SUV',
          name: 'SUV',
          max_passenger_seats: 6,
          required_doc_codes: ['VEHICLE_RC', 'NON_EXISTENT_DOC'],
          reason: 'Unknown doc code',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });
  });

  it('updates a newly created dynamic vehicle type (PUT /admin/vehicle-types/AUTO)', async () => {
    mockSession();
    const existing = makeVehicleTypeDoc();
    const updatedDoc = makeVehicleTypeDoc({
      name: 'City Auto',
      isActive: true,
      maxPassengerSeats: 4,
    });
    jest.spyOn(VehicleTypeModel, 'findOne').mockReturnValue({
      session: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<VehicleTypeDocument>>().mockResolvedValue(existing),
      }),
    } as never);
    jest.spyOn(VehicleTypeModel, 'findOneAndUpdate').mockReturnValue({
      lean: jest.fn<() => Promise<VehicleTypeDocument>>().mockResolvedValue(updatedDoc),
    } as never);
    const auditSpy = jest.spyOn(AuditLogModel, 'create').mockResolvedValue([] as never);

    const dto = await runWithActor(ADMIN_ACTOR, () =>
      updateVehicleTypeConfig('AUTO', {
        name: 'City Auto',
        max_passenger_seats: 4,
        is_active: true,
        reason: 'Enable Auto in city',
      }),
    );
    expect(dto).toMatchObject({
      code: 'AUTO',
      name: 'City Auto',
      isActive: true,
      maxPassengerSeats: 4,
    });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const auditArg = auditSpy.mock.calls[0]?.[0] as { action: string }[];
    expect(auditArg[0]?.action).toBe('vehicle_type.updated');
  });

  it('supports dynamic vehicle keys in CityConfig without breaking BIKE and CAR', () => {
    const base = {
      currency: 'INR' as const,
      timezone: 'Asia/Kolkata',
      commissionPercent: 5,
      minFarePaise: 2_000,
      maxDetourMeters: 2_000,
      vehicles: {
        BIKE: { enabled: false, minPricePerKmPaise: null, maxPricePerKmPaise: null },
        CAR: { enabled: true, minPricePerKmPaise: null, maxPricePerKmPaise: null },
      },
    };
    const patch = cityConfigPatchSchema.parse({
      vehicles: {
        AUTO: { enabled: true, minPricePerKmPaise: 100, maxPricePerKmPaise: 500 },
      },
    });
    const merged = cityConfigValuesSchema.parse(applyPatch(base, patch));
    expect(merged.vehicles['BIKE']).toEqual(base.vehicles.BIKE);
    expect(merged.vehicles['CAR']).toEqual(base.vehicles.CAR);
    expect(merged.vehicles['AUTO']).toEqual({
      enabled: true,
      minPricePerKmPaise: 100,
      maxPricePerKmPaise: 500,
    });
  });

  it('enforces 401 unauthenticated and 403 missing masterdata.manage permission', () => {
    const guard = requirePermission('masterdata.manage');
    const run = (auth: Request['auth']) => {
      let captured: unknown;
      const next: NextFunction = (err?: unknown) => {
        captured = err;
      };
      guard({ auth } as Request, {} as Response, next);
      return captured;
    };

    expect(run(undefined)).toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
    expect(
      run({
        kind: 'admin',
        adminId: asId<'Admin'>(new Types.ObjectId().toHexString()),
        roleId: new Types.ObjectId().toHexString(),
        permissions: new Set(['dashboard.view']),
      }),
    ).toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
  });
});
