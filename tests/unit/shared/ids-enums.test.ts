import * as enums from '@/types/enums.js';
import {
  asId,
  idSchema,
  isObjectIdString,
  OBJECT_ID_PATTERN,
  sameId,
  type BookingId,
  type RideId,
} from '@/types/ids.js';

const ID = '507f1f77bcf86cd799439011';

describe('ids', () => {
  it('recognises 24-character hex strings only', () => {
    expect(isObjectIdString(ID)).toBe(true);
    expect(isObjectIdString(ID.toUpperCase())).toBe(true);
    for (const bad of [
      '',
      'abc',
      ID + '0',
      ID.slice(1),
      'g'.repeat(24),
      ` ${ID}`,
      123,
      null,
      undefined,
      {},
    ]) {
      expect(isObjectIdString(bad)).toBe(false);
    }
  });

  it('asId normalises to lowercase and rejects invalid values', () => {
    expect(asId<'Ride'>(ID.toUpperCase())).toBe(ID);
    expect(() => asId('nope')).toThrow(TypeError);
    expect(() => asId(undefined)).toThrow(TypeError);
  });

  it('idSchema parses, normalises and rejects like asId', () => {
    const schema = idSchema<'Booking'>();
    expect(schema.parse(ID.toUpperCase())).toBe(ID);
    expect(schema.safeParse('nope').success).toBe(false);
    expect(schema.safeParse(ID + ' ').success).toBe(false);
    expect(schema.safeParse(42).success).toBe(false);
    // NoSQL operator objects must never pass as ids.
    expect(schema.safeParse({ $gt: '' }).success).toBe(false);
  });

  it('compares ids case-insensitively', () => {
    expect(sameId(ID, ID.toUpperCase())).toBe(true);
    expect(sameId(ID, '507f1f77bcf86cd799439012')).toBe(false);
  });

  it('keeps entity ids apart at compile time', () => {
    const ride = asId<'Ride'>(ID) satisfies RideId;
    // @ts-expect-error a RideId cannot be used where a BookingId is expected
    const booking: BookingId = ride;
    expect(booking).toBe(ID);
  });

  it('exposes the pattern published in the OpenAPI contract', () => {
    expect(new RegExp(OBJECT_ID_PATTERN).test(ID)).toBe(true);
  });
});

type EnumLike = {
  values: readonly string[];
  schema: { safeParse: (v: unknown) => { success: boolean } };
  is: (v: unknown) => boolean;
};

const allEnums = Object.entries(enums as Record<string, unknown>).filter(
  (entry): entry is [string, EnumLike] =>
    typeof entry[1] === 'object' && entry[1] !== null && 'values' in entry[1],
);

describe('enums', () => {
  it('exports every expected enum', () => {
    expect(allEnums.map(([name]) => name).sort()).toEqual(
      [
        'ActivationStatus',
        'BookingMode',
        'BookingPaymentStatus',
        'BookingStatus',
        'CancelledBy',
        'CapacityReservationStatus',
        'ConfigVersionStatus',
        'Currency',
        'DocumentStatus',
        'GatewayPaymentStatus',
        'Gender',
        'KycStatus',
        'Language',
        'OutboxEventStatus',
        'PaymentGatewayName',
        'PaymentPurpose',
        'PayoutMethod',
        'PayoutStatus',
        'ReviewDirection',
        'ReviewModerationStatus',
        'ReviewReasonCode',
        'RideStatus',
        'ServiceAreaStatus',
        'SosSeverity',
        'SosStatus',
        'SupportCategory',
        'SupportPriority',
        'SupportStatus',
        'UserRole',
        'UserStatus',
        'VehicleStatus',
        'VehicleTypeCode',
        'WalletHoldStatus',
        'WalletReferenceType',
        'WalletStatus',
        'WalletTransactionSource',
        'WalletTransactionType',
        'WebhookProcessingStatus',
      ].sort(),
    );
  });

  it.each(allEnums.filter(([name]) => name !== 'VehicleTypeCode'))(
    '%s has unique, non-empty values and a working schema and guard',
    (_name, definition) => {
      expect(definition.values.length).toBeGreaterThan(0);
      expect(new Set(definition.values).size).toBe(definition.values.length);
      for (const value of definition.values) {
        expect(definition.schema.safeParse(value).success).toBe(true);
        expect(definition.is(value)).toBe(true);
      }
      for (const bad of ['', 'NOPE', 'Passenger', null, undefined, 1, {}, ['x']]) {
        expect(definition.schema.safeParse(bad).success).toBe(false);
        expect(definition.is(bad)).toBe(false);
      }
    },
  );

  it('matches the confirmed business values', () => {
    expect(enums.UserRole.values).toEqual(['passenger', 'driver']);
    expect(enums.VehicleTypeCode.values).toEqual(['BIKE', 'CAR']);
    expect(enums.VehicleTypeCode.is('AUTO')).toBe(true);
    expect(enums.VehicleTypeCode.is('EV_CAR')).toBe(true);
    expect(enums.VehicleTypeCode.is('car')).toBe(false);
    expect(enums.VehicleTypeCode.is('AUTO-1')).toBe(false);
    expect(enums.BookingMode.values).toEqual(['instant', 'approval']);
    expect(enums.Language.values).toEqual(['en', 'hi', 'gu']);
    expect(enums.Currency.values).toEqual(['INR']);
    expect(enums.BookingStatus.values).toContain('cancelled_by_driver');
    expect(enums.BookingPaymentStatus.values).toContain('settlement_exception');
    expect(enums.WalletHoldStatus.values).toContain('exception');
  });
});
