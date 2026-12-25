import { jest } from '@jest/globals';
import { ocrJobId, QUEUE_NAMES } from '../../../src/jobs/queues.js';
import type { WorkerManager } from '../../../src/jobs/worker-runtime.js';
import {
  evaluateOcrResult,
  MockOcrProvider,
  sanitizeAadhaarFields,
} from '../../../src/services/ocr/index.js';
import { registerCoreWorkers, type CoreWorkerHandlers } from '../../../src/worker.js';

describe('OCR provider adapter and evaluation', () => {
  it('routes MockOcrProvider output to manual review without pretending live OCR works', async () => {
    const provider = new MockOcrProvider();
    const result = await provider.extract({
      documentKind: 'DRIVING_LICENCE',
      contentType: 'image/jpeg',
      bytes: Buffer.from('stub'),
    });
    expect(result.provider).toBe('mock');
    expect(result.confidence).toBe(0);

    const evaluated = evaluateOcrResult({
      result,
      documentKind: 'DRIVING_LICENCE',
      today: new Date('2030-06-15T00:00:00.000Z'),
    });
    expect(evaluated.needsManualReview).toBe(true);
    expect(evaluated.mismatchFlags).toContain('LOW_CONFIDENCE');
  });

  it('strips full 12-digit Aadhaar numbers and stores masked last-4 only', () => {
    const sanitized = sanitizeAadhaarFields({
      documentNumber: '2345 6789 0123',
      holderName: 'Asha Patel',
      dob: '1995-04-10',
    });
    expect(sanitized.documentNumber).toBeUndefined();
    expect(sanitized.maskedIdNumber).toBe('XXXX-XXXX-0123');
    expect(sanitized.holderName).toBe('Asha Patel');
  });

  it('flags RC registration plate mismatches and unreadable plates', () => {
    const mismatch = evaluateOcrResult({
      result: {
        provider: 'mock',
        confidence: 0.95,
        fields: { plateNumber: 'gj 05 zz 9999' },
      },
      documentKind: 'VEHICLE_RC',
      submittedPlateNumber: 'GJ05AB1234',
    });
    expect(mismatch.needsManualReview).toBe(true);
    expect(mismatch.mismatchFlags).toContain('PLATE_MISMATCH');
    expect(mismatch.sanitizedFields.plateNumber).toBe('GJ05ZZ9999');

    const unreadable = evaluateOcrResult({
      result: { provider: 'mock', confidence: 0.9, fields: {} },
      documentKind: 'VEHICLE_RC',
      submittedPlateNumber: 'GJ05AB1234',
    });
    expect(unreadable.mismatchFlags).toContain('PLATE_UNREADABLE');
  });

  it('flags expired documents and malformed PAN numbers', () => {
    const expired = evaluateOcrResult({
      result: {
        provider: 'mock',
        confidence: 0.95,
        fields: { plateNumber: 'GJ05AB1234', expiryDate: '2029-12-31' },
      },
      documentKind: 'VEHICLE_RC',
      submittedPlateNumber: 'GJ05AB1234',
      today: new Date('2030-01-01T00:00:00.000Z'),
    });
    expect(expired.mismatchFlags).toContain('DOCUMENT_EXPIRED');

    const badPan = evaluateOcrResult({
      result: {
        provider: 'mock',
        confidence: 0.95,
        fields: { documentNumber: 'INVALID123' },
      },
      documentKind: 'PAN_CARD',
    });
    expect(badPan.mismatchFlags).toContain('INVALID_PAN_FORMAT');
  });

  it('produces deterministic OCR BullMQ job IDs for deduplication', () => {
    expect(ocrJobId('507f1f77bcf86cd799439011')).toBe('ocr-507f1f77bcf86cd799439011');
  });

  it('registers OCR_PROCESSING queue worker in registerCoreWorkers', async () => {
    const registered: { queueName: string; processor: (data: unknown) => Promise<unknown> }[] = [];
    const workers = {
      register: jest.fn(
        (spec: { queueName: string; processor: (data: unknown) => Promise<unknown> }) => {
          registered.push(spec);
        },
      ),
    } as unknown as WorkerManager;

    const processOcrDocument = jest
      .fn<CoreWorkerHandlers['processOcrDocument']>()
      .mockResolvedValue({ ok: true });

    registerCoreWorkers(workers, {
      expirePendingBookings: jest.fn<CoreWorkerHandlers['expirePendingBookings']>(),
      releaseExpiredHolds: jest.fn<CoreWorkerHandlers['releaseExpiredHolds']>(),
      settleCompletedBooking: jest.fn<CoreWorkerHandlers['settleCompletedBooking']>(),
      dispatchOutboxBatch: jest.fn<CoreWorkerHandlers['dispatchOutboxBatch']>(),
      dispatchNotification: jest.fn<CoreWorkerHandlers['dispatchNotification']>(),
      generateRecurringRides: jest.fn<CoreWorkerHandlers['generateRecurringRides']>(),
      processOcrDocument,
    });

    const ocrWorker = registered.find((w) => w.queueName === QUEUE_NAMES.OCR_PROCESSING);
    expect(ocrWorker).toBeDefined();

    await expect(ocrWorker?.processor({})).rejects.toThrow('Missing documentId');
    await ocrWorker?.processor({ documentId: 'doc-123' });
    expect(processOcrDocument).toHaveBeenCalledWith({ documentId: 'doc-123' });
  });
});
