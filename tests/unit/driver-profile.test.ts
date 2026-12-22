/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import express from 'express';
import { Types } from 'mongoose';
import request from 'supertest';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import { DriverProfileModel } from '../../src/modules/driver/driver.model.js';
import { createDriverRouter } from '../../src/modules/driver/driver.routes.js';
import type { DriverService } from '../../src/modules/driver/driver.service.js';
import {
  allowedPredecessors,
  canTransition,
  KYC_TRANSITIONS,
  REASON_REQUIRED,
} from '../../src/modules/driver/kyc-status.js';
import type { Principal } from '../../src/types/auth.js';
import { KycStatus } from '../../src/types/enums.js';
import { fullYearsBetween } from '../../src/utils/date.js';

const ALL = [...KycStatus.values];

describe('KYC state machine', () => {
  it('defines the arrows of every state, and only known states', () => {
    expect(Object.keys(KYC_TRANSITIONS).sort()).toEqual([...ALL].sort());
    for (const targets of Object.values(KYC_TRANSITIONS)) {
      for (const target of targets) expect(ALL).toContain(target);
    }
  });

  it.each([
    ['incomplete', 'pending'],
    ['pending', 'approved'],
    ['pending', 'rejected'],
    ['rejected', 'pending'],
    ['approved', 'suspended'],
    ['suspended', 'approved'],
    ['suspended', 'pending'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });

  it.each([
    ['incomplete', 'approved'], // no review happened
    ['incomplete', 'rejected'],
    ['incomplete', 'suspended'],
    ['pending', 'incomplete'],
    ['pending', 'suspended'],
    ['rejected', 'approved'], // a rejection is answered by a new review
    ['rejected', 'suspended'],
    ['approved', 'pending'],
    ['approved', 'rejected'],
    ['approved', 'incomplete'],
    ['suspended', 'rejected'],
  ] as const)('refuses %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });

  it('never allows a state to move to itself (so a repeated decision is a conflict, not a no-op)', () => {
    for (const state of ALL) expect(canTransition(state, state)).toBe(false);
  });

  it('never goes back to incomplete', () => {
    expect(ALL.filter((from) => canTransition(from, 'incomplete'))).toEqual([]);
  });

  it('lists the states a target can be reached from', () => {
    expect(allowedPredecessors('pending').sort()).toEqual(
      ['rejected', 'suspended', 'incomplete'].sort(),
    );
    expect(allowedPredecessors('approved').sort()).toEqual(['pending', 'suspended']);
    expect(allowedPredecessors('rejected')).toEqual(['pending']);
    expect(allowedPredecessors('suspended')).toEqual(['approved']);
    expect(allowedPredecessors('incomplete')).toEqual([]);
  });

  it('every state can be reached from the start, and every state but one can be left', () => {
    const seen = new Set<string>(['incomplete']);
    const queue = ['incomplete'] as (typeof ALL)[number][];
    while (queue.length > 0) {
      const state = queue.pop()!;
      for (const next of KYC_TRANSITIONS[state]) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect([...seen].sort()).toEqual([...ALL].sort());
    expect(ALL.filter((s) => KYC_TRANSITIONS[s].length === 0)).toEqual([]);
  });

  it('needs a reason exactly for the two states that stop a driver', () => {
    expect([...REASON_REQUIRED].sort()).toEqual(['rejected', 'suspended']);
  });
});

describe('fullYearsBetween', () => {
  const at = (iso: string) => new Date(`${iso}T00:00:00Z`);

  it.each([
    ['2000-06-15', '2018-06-15', 18], // birthday itself
    ['2000-06-15', '2018-06-14', 17], // the day before
    ['2000-06-15', '2018-06-16', 18],
    ['2000-06-15', '2019-01-01', 18],
    ['2000-12-31', '2018-12-30', 17],
    ['2000-12-31', '2018-12-31', 18],
    ['2000-01-01', '2018-01-01', 18],
    ['2000-01-01', '2017-12-31', 17],
    ['2001-02-28', '2019-02-28', 18],
    ['2000-02-29', '2018-02-28', 17], // 29 Feb: turns older on 1 March in a year without one
    ['2000-02-29', '2018-03-01', 18],
    ['2000-02-29', '2020-02-29', 20],
    ['2030-01-01', '2030-01-01', 0],
    ['1994-08-17', '2030-06-15', 35],
  ])('born %s, on %s is %i', (born, today, years) => {
    expect(fullYearsBetween(at(born), at(today))).toBe(years);
  });

  it('ignores the time of day', () => {
    expect(
      fullYearsBetween(new Date('2000-06-15T23:59:59Z'), new Date('2018-06-15T00:00:01Z')),
    ).toBe(18);
  });
});

describe('driver profile model', () => {
  const userId = new Types.ObjectId();
  const errorsFor = async (input: Record<string, unknown>) => {
    try {
      await new DriverProfileModel(input).validate();
      return [];
    } catch (error) {
      return Object.keys((error as { errors?: Record<string, unknown> }).errors ?? {});
    }
  };

  it('starts as incomplete with zero counters', async () => {
    const doc = new DriverProfileModel({ userId });
    expect(await errorsFor({ userId })).toEqual([]);
    expect(doc.kycStatus).toBe('incomplete');
    expect([doc.totalRides, doc.totalEarningsPaise, doc.cancellationStrikeCount]).toEqual([
      0, 0, 0,
    ]);
  });

  it('requires an owner', async () => {
    expect(await errorsFor({})).toContain('userId');
  });

  it.each(['verified', 'APPROVED', '', 'none'])('rejects the status %j', async (kycStatus) => {
    expect(await errorsFor({ userId, kycStatus })).toContain('kycStatus');
  });

  it.each([
    ['totalRides', -1],
    ['totalRides', 1.5],
    ['cancellationStrikeCount', -1],
    ['totalEarningsPaise', -1],
    ['totalEarningsPaise', 10.5], // money is whole paise
  ])('rejects %s = %s', async (field, value) => {
    expect(await errorsFor({ userId, [field]: value })).toContain(field);
  });

  it('limits the reason to 500 characters', async () => {
    expect(await errorsFor({ userId, rejectionReason: 'a'.repeat(500) })).toEqual([]);
    expect(await errorsFor({ userId, rejectionReason: 'a'.repeat(501) })).toContain(
      'rejectionReason',
    );
  });

  it('keeps the owner immutable', () => {
    expect(DriverProfileModel.schema.path('userId').options['immutable']).toBe(true);
  });
});

describe('driver router (wiring only)', () => {
  const driverPrincipal: Principal = {
    kind: 'user',
    userId: '1'.repeat(24) as never,
    role: 'driver',
    sessionId: '2'.repeat(24),
  };

  function build(principal: Principal | undefined, service: Partial<DriverService> = {}) {
    const calls: string[] = [];
    const driver: DriverService = {
      register: (id) => {
        calls.push(`register:${id}`);
        return Promise.resolve({
          profile: {
            id: '3'.repeat(24),
            kycStatus: 'incomplete',
            rejectionReason: null,
            rejectionReasonCode: null,
            approvedAt: null,
            totalRides: 0,
            totalEarningsPaise: 0,
            cancellationStrikeCount: 0,
            createdAt: '2030-01-01T00:00:00.000Z',
          },
          created: calls.length === 1,
        });
      },
      getProfile: () => Promise.reject(new Error('unused')),
      getVerificationStatus: (id) => {
        calls.push(`status:${id}`);
        return Promise.resolve({
          kycStatus: 'pending',
          rejectionReason: null,
          rejectionReasonCode: null,
          approvedAt: null,
        });
      },
      transitionKycStatus: () => Promise.reject(new Error('unused')),
      ...service,
    };
    const app = express();
    app.use(express.json());
    app.use(
      createDriverRouter({
        driver,
        authenticate: (req, _res, next) => {
          if (principal) req.auth = principal;
          next();
        },
      }),
    );
    app.use(errorHandler);
    return { app, calls };
  }

  it('uses the id from the access token, answers 201 then 200', async () => {
    const { app, calls } = build(driverPrincipal);
    const first = await request(app).post('/driver/register');
    expect(first.status).toBe(201);
    expect(first.body.data.kycStatus).toBe('incomplete');
    const second = await request(app).post('/driver/register').send({});
    expect(second.status).toBe(200);
    expect(calls).toEqual([`register:${'1'.repeat(24)}`, `register:${'1'.repeat(24)}`]);
  });

  it('refuses a body with fields, so nothing can be smuggled into a registration', async () => {
    const { app, calls } = build(driverPrincipal);
    for (const body of [
      { kycStatus: 'approved' },
      { userId: '9'.repeat(24) },
      { role: 'driver' },
    ]) {
      expect((await request(app).post('/driver/register').send(body)).status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  it('refuses a passenger with 403 before the service runs', async () => {
    const passenger: Principal = { ...driverPrincipal, role: 'passenger' };
    const { app, calls } = build(passenger);
    expect((await request(app).post('/driver/register')).status).toBe(403);
    expect((await request(app).get('/driver/verification-status')).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('refuses a caller with no principal with 401', async () => {
    const { app, calls } = build(undefined);
    expect((await request(app).post('/driver/register')).status).toBe(401);
    expect((await request(app).get('/driver/verification-status')).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('refuses an admin principal, which is not a driver', async () => {
    const admin: Principal = {
      kind: 'admin',
      adminId: '4'.repeat(24) as never,
      roleId: '5'.repeat(24),
      permissions: new Set(),
    };
    const { app, calls } = build(admin);
    expect((await request(app).post('/driver/register')).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('has no route that takes a driver id or changes the status', async () => {
    const { app } = build(driverPrincipal);
    for (const [method, path] of [
      ['get', `/driver/${'9'.repeat(24)}`],
      ['put', '/driver/verification-status'],
      ['post', '/driver/verification-status'],
      ['patch', '/driver/register'],
      ['delete', '/driver/register'],
    ] as const) {
      expect((await request(app)[method](path).send({ kycStatus: 'approved' })).status).toBe(404);
    }
  });

  it('returns the status for the signed-in driver', async () => {
    const { app, calls } = build(driverPrincipal);
    const res = await request(app).get('/driver/verification-status');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      kycStatus: 'pending',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: null,
    });
    expect(calls).toEqual([`status:${'1'.repeat(24)}`]);
  });
});
