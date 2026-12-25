import { Types, type ClientSession } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import {
  MONGO_DUPLICATE_KEY_CODE,
  assertObjectId,
  insertOutboxEventIdempotent,
  isDuplicateKeyError,
  runInTransaction,
} from '@/database/mongo-helpers.js';
import {
  extractBearerToken,
  getAuthenticatedAdminId,
  getAuthenticatedUserId,
} from '@/middlewares/request-auth.js';
import {
  assertValidRetryPolicy,
  computeBackoffDelay,
  runWithAbortTimeout,
  withTimeout,
} from '@/utils/resilience.js';
import { normalizePlateNumber } from '@/utils/vehicle-plate.js';
import { asId } from '@/types/ids.js';

describe('Phase 1 shared primitives', () => {
  describe('mongo-helpers', () => {
    it('detects MongoDB E11000 duplicate key errors only', () => {
      expect(isDuplicateKeyError({ code: MONGO_DUPLICATE_KEY_CODE })).toBe(true);
      expect(isDuplicateKeyError({ code: 11001 })).toBe(false);
      expect(isDuplicateKeyError(null)).toBe(false);
      expect(isDuplicateKeyError('11000')).toBe(false);
    });

    it('validates strict 24-hex ObjectId strings', () => {
      const hex = new Types.ObjectId().toHexString();
      expect(assertObjectId(hex, 'rideId').toHexString()).toBe(hex);
      expect(() => assertObjectId('123456789012', 'rideId')).toThrow(AppError);
      expect(() => assertObjectId('not-an-id', 'rideId')).toThrow(AppError);
    });

    it('reuses an existing ClientSession in runInTransaction', async () => {
      const fakeSession = { id: 'existing' } as unknown as ClientSession;
      const result = await runInTransaction(async (session) => {
        expect(session).toBe(fakeSession);
        return Promise.resolve('ok');
      }, fakeSession);
      expect(result).toBe('ok');
    });

    it('writes idempotent outbox events via $setOnInsert', async () => {
      const calls: unknown[] = [];
      await insertOutboxEventIdempotent(
        {
          updateOne(filter, update, options) {
            calls.push({ filter, update, options });
            return Promise.resolve({ modifiedCount: 0 });
          },
        },
        {
          eventType: 'booking.confirmed',
          aggregateType: 'Booking',
          aggregateId: '507f1f77bcf86cd799439011',
          dedupeKey: 'booking:confirmed:1',
          payload: { seats: 2 },
        },
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        filter: { dedupeKey: 'booking:confirmed:1' },
        options: { upsert: true },
      });
    });
  });

  describe('request-auth & bearer parsing', () => {
    it('extracts valid bearer tokens and rejects malformed headers', () => {
      expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
      expect(extractBearerToken('bearer   token123  ')).toBe('token123');
      expect(extractBearerToken('Basic abc')).toBeNull();
      expect(extractBearerToken(undefined)).toBeNull();
    });

    it('reads userId and adminId from req.auth or throws UNAUTHORIZED', () => {
      const userId = asId<'User'>('507f1f77bcf86cd799439011');
      const adminId = asId<'Admin'>('507f1f77bcf86cd799439012');

      expect(
        getAuthenticatedUserId({
          auth: { kind: 'user', userId, role: 'passenger', sessionId: 's1' },
        }),
      ).toBe(userId);
      expect(() => getAuthenticatedUserId({})).toThrow(AppError);

      expect(
        getAuthenticatedAdminId({
          auth: { kind: 'admin', adminId, roleId: 'r1', permissions: new Set() },
        }),
      ).toBe(adminId);
      expect(() =>
        getAuthenticatedAdminId({
          auth: { kind: 'user', userId, role: 'driver', sessionId: 's1' },
        }),
      ).toThrow(AppError);
    });
  });

  describe('resilience & vehicle plate helpers', () => {
    it('validates retry policies and computes bounded jittered backoff', () => {
      expect(() =>
        assertValidRetryPolicy({
          timeoutMs: 1000,
          maxAttempts: 3,
          baseDelayMs: 200,
          maxDelayMs: 500,
          totalTimeoutMs: 5000,
        }),
      ).not.toThrow();

      expect(() =>
        assertValidRetryPolicy({
          timeoutMs: 0,
          maxAttempts: 1,
          baseDelayMs: 0,
          maxDelayMs: 100,
        }),
      ).toThrow(RangeError);

      expect(computeBackoffDelay(1, { baseDelayMs: 200, maxDelayMs: 1000 }, () => 0)).toBe(200);
      expect(computeBackoffDelay(2, { baseDelayMs: 200, maxDelayMs: 1000 }, () => 0.5)).toBe(440);
      expect(computeBackoffDelay(10, { baseDelayMs: 200, maxDelayMs: 1000 }, () => 0)).toBe(1000);
    });

    it('rejects on timeout in withTimeout and runWithAbortTimeout', async () => {
      await expect(
        withTimeout(new Promise(() => undefined), 10, (ms) => new Error(`slow:${String(ms)}`)),
      ).rejects.toThrow('slow:10');

      let aborted = false;
      await expect(
        runWithAbortTimeout(
          (signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              });
            }),
          10,
          (ms) => new Error(`abort-timeout:${String(ms)}`),
        ),
      ).rejects.toThrow('abort-timeout:10');
      expect(aborted).toBe(true);
    });

    it('normalizes Indian state and BH registration plates', () => {
      expect(normalizePlateNumber('gj 05 ab 1234')).toBe('GJ05AB1234');
      expect(normalizePlateNumber('22-bh-1234-aa')).toBe('22BH1234AA');
      expect(normalizePlateNumber('invalid!plate')).toBeNull();
    });
  });
});
