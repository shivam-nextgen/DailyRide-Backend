import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { redactForAudit } from '../../../src/modules/audit/audit.service.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DriverDocumentRecord,
} from '../../../src/modules/driver/document.model.js';
import { createDocumentService } from '../../../src/modules/driver/document.service.js';
import type { DriverService } from '../../../src/modules/driver/driver.service.js';
import { NoopMalwareScanner } from '../../../src/services/malware-scan.js';
import { FakeObjectStorage } from '../../../src/services/storage/index.js';
import type { VehicleService } from '../../../src/modules/vehicles/vehicle.service.js';

const USER_ID = new Types.ObjectId().toHexString();
const DOC_ID = new Types.ObjectId();
const TYPE_ID = new Types.ObjectId();

function makeDoc(overrides: Partial<DriverDocumentRecord> = {}): DriverDocumentRecord {
  return {
    _id: DOC_ID,
    driverId: new Types.ObjectId(USER_ID),
    documentTypeId: TYPE_ID,
    fileFront: {
      key: `kyc/${USER_ID}/front.jpg`,
      contentType: 'image/jpeg',
      sizeBytes: 1234,
      sha256: 'a'.repeat(64),
    },
    status: 'pending',
    scan: { status: 'skipped', scanner: 'none', scannedAt: new Date('2030-01-01T00:00:00Z') },
    ocrStatus: 'mismatch',
    ocrProvider: 'mock',
    ocrConfidence: 0.4,
    ocrMismatchFlags: ['PLATE_MISMATCH'],
    createdAt: new Date('2030-01-01T00:00:00Z'),
    updatedAt: new Date('2030-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('T6: audit redaction and driver OCR corrections', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('redacts sensitive KYC identifiers and private signed document URLs in audit logs', () => {
    const redacted = redactForAudit({
      driverId: USER_ID,
      aadhaar: '123456789012',
      panNumber: 'ABCDE1234F',
      licenceNumber: 'GJ0520110012345',
      ocrRawText: 'raw sensitive scan text',
      frontUrl: 'https://private.r2/signed?sig=xyz',
      backUrl: 'https://private.r2/signed-back?sig=abc',
      documentType: 'PAN_CARD',
    }) as Record<string, unknown>;

    expect(redacted['driverId']).toBe(USER_ID);
    expect(redacted['documentType']).toBe('PAN_CARD');
    expect(redacted['aadhaar']).toBe('[REDACTED]');
    expect(redacted['panNumber']).toBe('[REDACTED]');
    expect(redacted['licenceNumber']).toBe('[REDACTED]');
    expect(redacted['ocrRawText']).toBe('[REDACTED]');
    expect(redacted['frontUrl']).toBe('[REDACTED]');
    expect(redacted['backUrl']).toBe('[REDACTED]');
  });

  it('saves driver corrections on pending RC docs without auto-approving', async () => {
    const storage = new FakeObjectStorage({ signedUrlTtlSeconds: 300 });
    const driver = {
      getVerificationStatus: jest.fn<DriverService['getVerificationStatus']>().mockResolvedValue({
        kycStatus: 'pending',
        rejectionReason: null,
        rejectionReasonCode: null,
        approvedAt: null,
      }),
    } as unknown as DriverService;
    const vehicles = {} as VehicleService;

    jest.spyOn(DriverDocumentModel, 'findOne').mockReturnValue({
      lean: jest.fn<() => Promise<DriverDocumentRecord | null>>().mockResolvedValue(makeDoc()),
    } as never);
    jest.spyOn(DocumentTypeModel, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<{ code: string }>>().mockResolvedValue({ code: 'VEHICLE_RC' }),
      }),
    } as never);
    jest.spyOn(DriverDocumentModel, 'findOneAndUpdate').mockReturnValue({
      lean: jest.fn<() => Promise<DriverDocumentRecord>>().mockResolvedValue(
        makeDoc({
          driverCorrections: { plateNumber: 'GJ05AB1234', ownerName: 'Asha Patel' },
        }),
      ),
    } as never);

    const service = createDocumentService({
      storage,
      scanner: new NoopMalwareScanner(),
      driver,
      vehicles,
      encryptionKey: Buffer.alloc(32, 1),
      signedUrlTtlSeconds: 300,
    });

    const result = await service.saveCorrection(USER_ID, DOC_ID.toHexString(), {
      plate_number: 'GJ05AB1234',
      owner_name: 'Asha Patel',
    });

    expect(result.status).toBe('pending');
    expect(result.driverCorrections).toEqual({
      plateNumber: 'GJ05AB1234',
      ownerName: 'Asha Patel',
    });
  });

  it('refuses editing an already approved document (409 CONFLICT)', async () => {
    const storage = new FakeObjectStorage({ signedUrlTtlSeconds: 300 });
    const driver = {
      getVerificationStatus: jest.fn<DriverService['getVerificationStatus']>().mockResolvedValue({
        kycStatus: 'approved',
        rejectionReason: null,
        rejectionReasonCode: null,
        approvedAt: '2030-01-01T00:00:00Z',
      }),
    } as unknown as DriverService;
    jest.spyOn(DriverDocumentModel, 'findOne').mockReturnValue({
      lean: jest
        .fn<() => Promise<DriverDocumentRecord | null>>()
        .mockResolvedValue(makeDoc({ status: 'approved' })),
    } as never);

    const service = createDocumentService({
      storage,
      scanner: new NoopMalwareScanner(),
      driver,
      vehicles: {} as VehicleService,
      encryptionKey: Buffer.alloc(32, 1),
      signedUrlTtlSeconds: 300,
    });

    await expect(
      service.saveCorrection(USER_ID, DOC_ID.toHexString(), { holder_name: 'New Name' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });
});
