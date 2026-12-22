/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any */
import { Ajv2020 } from 'ajv/dist/2020.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { ERROR_STATUS } from '../../src/errors/app-error.js';
import {
  BookingMode,
  BookingPaymentStatus,
  BookingStatus,
  CancelledBy,
  DocumentStatus,
  GatewayPaymentStatus,
  Gender,
  KycStatus,
  Language,
  PayoutStatus,
  ReviewReasonCode,
  RideStatus,
  UserRole,
  VehicleStatus,
  VehicleTypeCode,
  WalletStatus,
} from '../../src/types/enums.js';
import { submitReviewBodySchema } from '../../src/modules/reviews/review.validation.js';
import { createTicketBodySchema } from '../../src/modules/support/support.validation.js';
import { triggerSosBodySchema } from '../../src/modules/sos/sos.validation.js';
import { requestPayoutBodySchema } from '../../src/modules/payouts/payouts.validation.js';
import { listRoutes } from '../../src/modules/route-inventory.js';
import { createRouteRegistry } from '../../src/modules/index.js';
import { inertAuthDependencies } from '../../src/modules/auth/auth.routes.js';
import { inertAdminAuthDependencies } from '../../src/modules/admin/admin-auth.routes.js';
import { inertAdminConfigDependencies } from '../../src/modules/admin/admin-config.routes.js';
import { inertAdminOpsDependencies } from '../../src/modules/admin/admin-ops.routes.js';
import { inertDriverReviewDependencies } from '../../src/modules/driver/review.routes.js';
import { inertDriverDocumentsDependencies } from '../../src/modules/driver/document.routes.js';
import { inertDriverDependencies } from '../../src/modules/driver/driver.routes.js';
import { inertBookingsDependencies } from '../../src/modules/bookings/bookings.routes.js';
import { inertMapsDependencies } from '../../src/modules/maps/maps.routes.js';
import { inertPaymentsDependencies } from '../../src/modules/payments/payments.routes.js';
import { inertPayoutsDependencies } from '../../src/modules/payouts/payouts.routes.js';
import { inertReviewsDependencies } from '../../src/modules/reviews/review.routes.js';
import { inertRideDependencies } from '../../src/modules/rides/ride.routes.js';
import { inertSosDependencies } from '../../src/modules/sos/sos.routes.js';
import { inertSupportDependencies } from '../../src/modules/support/support.routes.js';
import { inertVehicleDependencies } from '../../src/modules/vehicles/vehicle.routes.js';
import { inertUsersDependencies } from '../../src/modules/users/users.routes.js';

type Doc = Record<string, any>;

describe('API contract alignment: Passenger, Driver & Admin (H08)', () => {
  const doc = loadOpenApiFile() as Doc;
  const schemas = doc['components'].schemas as Record<string, any>;
  const ajv = new Ajv2020({ strict: false, allErrors: true });

  const validatorFor = (schemaName: string) =>
    ajv.compile({
      $ref: `#/components/schemas/${schemaName}`,
      components: doc['components'],
    });

  it('keeps runtime enums and error codes synchronized with OpenAPI 3.1', () => {
    const enumPairs: [string, readonly string[]][] = [
      ['UserRole', UserRole.values],
      ['VehicleTypeCode', VehicleTypeCode.values],
      ['BookingMode', BookingMode.values],
      ['WalletStatus', WalletStatus.values],
      ['GatewayPaymentStatus', GatewayPaymentStatus.values],
      ['RideStatus', RideStatus.values],
      ['BookingStatus', BookingStatus.values],
      ['BookingPaymentStatus', BookingPaymentStatus.values],
      ['CancelledBy', CancelledBy.values],
      ['KycStatus', KycStatus.values],
      ['DocumentStatus', DocumentStatus.values],
      ['VehicleStatus', VehicleStatus.values],
      ['Language', Language.values],
      ['Gender', Gender.values],
      ['ReviewReasonCode', ReviewReasonCode.values],
      ['PayoutStatus', PayoutStatus.values],
    ];

    for (const [name, values] of enumPairs) {
      if (schemas[name]?.enum) {
        expect({ name, enum: [...schemas[name].enum] }).toEqual({ name, enum: [...values] });
      }
    }

    expect([...schemas['ErrorCode'].enum].sort()).toEqual(Object.keys(ERROR_STATUS).sort());
  });

  it('aligns Passenger/Driver/Admin Zod request schemas with OpenAPI JSON schemas', () => {
    const sampleId = '507f1f77bcf86cd799439011';
    const cases: {
      name: string;
      schemaName: string;
      zodParse: (val: unknown) => { success: boolean };
      valid: unknown;
      invalid: unknown;
    }[] = [
      {
        name: 'SubmitReviewRequest',
        schemaName: 'SubmitReviewRequest',
        zodParse: (v) => submitReviewBodySchema.safeParse(v),
        valid: { booking_id: sampleId, rating: 5, comment: 'Great ride', tags: ['on_time'] },
        invalid: { booking_id: sampleId, rating: 6, extraField: true },
      },
      {
        name: 'CreateSupportTicketRequest',
        schemaName: 'CreateSupportTicketRequest',
        zodParse: (v) => createTicketBodySchema.safeParse(v),
        valid: {
          category: 'payment',
          subject: 'Top-up pending',
          description: 'Paid via UPI 10 minutes ago.',
        },
        invalid: { category: 'unknown_cat', subject: 'x', description: 'y' },
      },
      {
        name: 'TriggerSosRequest',
        schemaName: 'TriggerSosRequest',
        zodParse: (v) => triggerSosBodySchema.safeParse(v),
        valid: {
          lat: 21.1702,
          lng: 72.8311,
          booking_id: sampleId,
          emergency_contacts: [{ name: 'Home', phone: '+919876543210' }],
        },
        invalid: { lat: 200, lng: 72.8311 },
      },
      {
        name: 'RequestPayoutRequest',
        schemaName: 'RequestPayoutRequest',
        zodParse: (v) => requestPayoutBodySchema.safeParse(v),
        valid: { amount_paise: 50000, method: 'upi', idempotency_key: 'payout-key-001' },
        invalid: { amount_paise: 100, method: 'cash', idempotency_key: 'x' },
      },
    ];

    for (const c of cases) {
      if (!schemas[c.schemaName]) continue;
      const validateOpenApi = validatorFor(c.schemaName);
      expect({ case: c.name, validZod: c.zodParse(c.valid).success }).toEqual({
        case: c.name,
        validZod: true,
      });
      expect({ case: c.name, validOpenApi: validateOpenApi(c.valid) }).toEqual({
        case: c.name,
        validOpenApi: true,
      });
      expect({ case: c.name, invalidZod: c.zodParse(c.invalid).success }).toEqual({
        case: c.name,
        invalidZod: false,
      });
      expect({ case: c.name, invalidOpenApi: validateOpenApi(c.invalid) }).toEqual({
        case: c.name,
        invalidOpenApi: false,
      });
    }
  });

  it('registers complete Passenger, Driver, and Admin client API surfaces (100 routes)', () => {
    const routes = listRoutes(
      createRouteRegistry({
        readinessChecks: [],
        auth: inertAuthDependencies(),
        users: inertUsersDependencies(),
        driver: inertDriverDependencies(),
        driverDocuments: inertDriverDocumentsDependencies(),
        adminAuth: inertAdminAuthDependencies(),
        adminConfig: inertAdminConfigDependencies(),
        adminOps: inertAdminOpsDependencies(),
        driverReview: inertDriverReviewDependencies(),
        vehicles: inertVehicleDependencies(),
        maps: inertMapsDependencies(),
        rides: inertRideDependencies(),
        payments: inertPaymentsDependencies(),
        bookings: inertBookingsDependencies(),
        payouts: inertPayoutsDependencies(),
        reviews: inertReviewsDependencies(),
        support: inertSupportDependencies(),
        sos: inertSosDependencies(),
      }),
    );

    expect(routes).toHaveLength(100);
    const has = (method: string, path: string) =>
      routes.some((r) => r.method === method && r.path === path);

    // Passenger core journey
    expect(has('POST', '/auth/send-otp')).toBe(true);
    expect(has('POST', '/rides/search')).toBe(true);
    expect(has('POST', '/bookings/quote')).toBe(true);
    expect(has('POST', '/bookings')).toBe(true);
    expect(has('GET', '/bookings/:id/tracking')).toBe(true);
    expect(has('POST', '/reviews')).toBe(true);
    expect(has('POST', '/sos/alerts')).toBe(true);

    // Driver core journey
    expect(has('POST', '/driver/register')).toBe(true);
    expect(has('POST', '/driver/rides')).toBe(true);
    expect(has('PUT', '/driver/bookings/:id/accept')).toBe(true);
    expect(has('POST', '/driver/bookings/:id/verify-otp')).toBe(true);
    expect(has('PUT', '/driver/bookings/:id/drop')).toBe(true);
    expect(has('POST', '/driver/payouts')).toBe(true);

    // Admin core journey
    expect(has('POST', '/admin/auth/login')).toBe(true);
    expect(has('PUT', '/admin/cities/:cityId/config')).toBe(true);
    expect(has('GET', '/admin/rides')).toBe(true);
    expect(has('GET', '/admin/bookings')).toBe(true);
    expect(has('PUT', '/admin/reviews/:reviewId/moderate')).toBe(true);
    expect(has('GET', '/admin/support/tickets/:ticketId')).toBe(true);
    expect(has('PUT', '/admin/sos/alerts/:alertId/escalate')).toBe(true);
  });
});
