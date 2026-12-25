/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any */
import { loadOpenApiFile, lintOpenApi } from '../../../tools/openapi-lint.js';
import {
  BookingMode,
  BookingPaymentStatus,
  BookingStatus,
  Gender,
  KycStatus,
  ReviewReasonCode,
  Language,
  RideStatus,
  UserRole,
  VehicleTypeCode,
} from '../../../src/types/enums.js';
import { OBJECT_ID_PATTERN } from '../../../src/types/ids.js';
import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  buildPageMeta,
} from '../../../src/utils/pagination.js';

const doc = loadOpenApiFile() as Record<string, any>;
const schemas = doc['components'].schemas;
const parameters = doc['components'].parameters;

describe('shared primitives match openapi.yaml', () => {
  it('the contract still passes lint with the shared components', async () => {
    expect(await lintOpenApi(doc)).toEqual([]);
  });

  it('VehicleTypeCode uses the dynamic uppercase code pattern in code and contract', () => {
    expect(schemas['VehicleTypeCode'].pattern).toBe('^[A-Z][A-Z0-9_]{1,23}$');
    expect(VehicleTypeCode.is('BIKE')).toBe(true);
    expect(VehicleTypeCode.is('AUTO')).toBe(true);
    expect(VehicleTypeCode.is('auto')).toBe(false);
  });

  it.each([
    ['UserRole', UserRole],
    ['BookingMode', BookingMode],
    ['RideStatus', RideStatus],
    ['BookingStatus', BookingStatus],
    ['BookingPaymentStatus', BookingPaymentStatus],
    ['Gender', Gender],
    ['KycStatus', KycStatus],
    ['ReviewReasonCode', ReviewReasonCode],
    ['Language', Language],
  ])('%s enum values are identical in code and contract', (name, definition) => {
    expect(schemas[name].enum).toEqual([...definition.values]);
  });

  it('ObjectId uses the same pattern as the code', () => {
    expect(schemas.ObjectId.pattern).toBe(OBJECT_ID_PATTERN);
  });

  it('Paise is a non-negative integer', () => {
    expect(schemas.Paise).toMatchObject({ type: 'integer', minimum: 0 });
  });

  it('pagination parameters use the same defaults and bounds as the code', () => {
    expect(parameters.PageParam.schema).toMatchObject({ minimum: 1, default: DEFAULT_PAGE });
    expect(parameters.LimitParam.schema).toMatchObject({
      minimum: 1,
      maximum: MAX_PAGE_SIZE,
      default: DEFAULT_PAGE_SIZE,
    });
    expect(parameters.CursorParam.schema.maxLength).toBe(512);
  });

  it('PaginationMeta lists exactly the fields buildPageMeta returns', () => {
    const fields = Object.keys(buildPageMeta({ page: 1, limit: 20 }, 0)).sort();
    expect(Object.keys(schemas.PaginationMeta.properties).sort()).toEqual(fields);
    expect([...schemas.PaginationMeta.required].sort()).toEqual(fields);
  });
});
