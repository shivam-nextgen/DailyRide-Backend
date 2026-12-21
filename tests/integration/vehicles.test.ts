/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import { spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { jest } from '@jest/globals';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { runWithActor, systemActor } from '../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { DocumentTypeModel } from '../../src/modules/driver/document.model.js';
import { seedDocumentTypes } from '../../src/modules/driver/document.seed.js';
import { REASON_TEXT } from '../../src/modules/driver/review-reasons.js';
import { VehicleModel, VehicleTypeModel } from '../../src/modules/vehicles/vehicle.model.js';
import {
  seedVehicleTypes,
  setVehicleTypeActive,
  setVehicleTypeMaxSeats,
} from '../../src/modules/vehicles/vehicle-type.service.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import { FakeObjectStorage } from '../../src/services/storage/fake-storage.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { createTestAdmin } from '../support/admin.js';
import { assertSafeTestDatabase, buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

const testDb = useTestDatabase();

const PREFIX = `dailyride:test:c09:${randomBytes(4).toString('hex')}:`;
const collection = (name: string) => mongoose.connection.db!.collection(name);
const ENV = buildTestEnv();
const YEAR = new Date().getUTCFullYear();

const ajv = new Ajv2020({ strict: false, allErrors: true });
const openApi = loadOpenApiFile() as any;
const validator = (name: string) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

const jpeg = (size = 2048) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size - 4)]);

let sms: FakeSmsProvider;
let storage: FakeObjectStorage;
let server: ReturnType<typeof createTestApp>;
let types: Record<string, string>; // document type code -> id
let reviewer: string;
let reviewerId: string;

beforeAll(async () => {
  await connectRedis(ENV);
  await applyIndexMigrations(mongoose.connection.db!);
}, 120_000);

beforeEach(async () => {
  sms = new FakeSmsProvider();
  storage = new FakeObjectStorage();
  server = createTestApp({
    env: {
      OTP_RESEND_SECONDS: '0',
      OTP_SEND_LIMIT_PER_HOUR: '100',
      AUTH_IP_LIMIT_PER_MINUTE: '1000',
      DOCUMENT_UPLOAD_LIMIT_PER_HOUR: '1000',
    },
    smsProvider: sms,
    objectStorage: storage,
    malwareScanner: { name: 'test-scanner', scan: () => Promise.resolve({ status: 'clean' }) },
    rateLimiter: new RedisRateLimiter(
      () => getRedis(),
      `${PREFIX}${randomBytes(3).toString('hex')}:`,
    ),
  });
  await seedDocumentTypes();
  await seedVehicleTypes();
  types = Object.fromEntries(
    ((await DocumentTypeModel.find().lean()) as any[]).map((t) => [t.code, t._id.toHexString()]),
  );
  const admin = await createTestAdmin({ permissions: ['vehicles.review'] });
  reviewerId = admin.id;
  reviewer = await adminToken(admin);
});

afterAll(async () => {
  const redis = getRedis();
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length > 0) await redis.del(...keys);
  await disconnectRedis();
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

interface Driver {
  id: string;
  mobile: string;
  accessToken: string;
}

async function adminToken(admin: { email: string; password: string }): Promise<string> {
  const res = await request(server)
    .post('/api/v1/admin/auth/login')
    .send({ email: admin.email, password: admin.password });
  expect(res.status).toBe(200);
  return res.body.data.accessToken as string;
}

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const asDriver = (d: Driver) => as(d.accessToken);

async function signUp(role: 'driver' | 'passenger' = 'driver'): Promise<Driver> {
  const mobile = uniqueMobile();
  await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: role });
  const res = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({
      mobile,
      app_role: role,
      otp: sms.lastTo(mobile)!.otp,
      device_id: `device-${randomBytes(6).toString('hex')}`,
    });
  expect([res.status, res.body.code]).toEqual([200, undefined]);
  return { id: res.body.data.user.id, mobile, accessToken: res.body.data.accessToken };
}

async function newDriver(): Promise<Driver> {
  const driver = await signUp('driver');
  await request(server)
    .put('/api/v1/users/me')
    .set(asDriver(driver))
    .send({ name: 'Ravi Shah', dob: '1990-04-12' });
  expect((await request(server).post('/api/v1/driver/register').set(asDriver(driver))).status).toBe(
    201,
  );
  return driver;
}

/** A registration number nobody else in this test file has. */
const plate = () =>
  `GJ${String(randomInt(1, 39)).padStart(2, '0')}${['AB', 'CD', 'EF', 'KL'][randomInt(0, 4)]}${String(randomInt(1000, 9999))}`;

const carBody = (overrides: Record<string, unknown> = {}) => ({
  vehicle_type_code: 'CAR',
  make: 'Maruti Suzuki',
  model: 'Swift',
  color: 'White',
  year: YEAR - 2,
  plate_number: plate(),
  passenger_seats: 4,
  ac_available: true,
  ...overrides,
});
const bikeBody = (overrides: Record<string, unknown> = {}) =>
  carBody({
    vehicle_type_code: 'BIKE',
    make: 'Honda',
    model: 'Activa',
    passenger_seats: 1,
    ac_available: false,
    ...overrides,
  });

const addVehicle = (d: Driver, body: object) =>
  request(server).post('/api/v1/driver/vehicles').set(asDriver(d)).send(body);
const listVehicles = (d: Driver) => request(server).get('/api/v1/driver/vehicles').set(asDriver(d));
const getVehicle = (d: Driver, id: string) =>
  request(server).get(`/api/v1/driver/vehicles/${id}`).set(asDriver(d));
const putVehicle = (d: Driver, id: string, body: object) =>
  request(server).put(`/api/v1/driver/vehicles/${id}`).set(asDriver(d)).send(body);

async function car(d: Driver, overrides: Record<string, unknown> = {}) {
  const res = await addVehicle(d, carBody(overrides));
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

const future = (years = 3) => `${String(YEAR + years)}-06-15`;

/** Uploads one vehicle document. RC and insurance have a number and an expiry, PUC an expiry, the photo neither. */
function uploadVehicleDoc(
  d: Driver,
  vehicleId: string,
  code: string,
  options: { expiry?: string } = {},
) {
  let req = request(server)
    .post(`/api/v1/driver/vehicles/${vehicleId}/documents`)
    .set(asDriver(d))
    .field('document_type_id', types[code]!);
  if (code === 'VEHICLE_RC' || code === 'VEHICLE_INSURANCE')
    req = req.field('document_number', `GJ05AB${String(randomInt(100000, 999999))}`);
  if (code !== 'VEHICLE_PHOTO') req = req.field('expiry_date', options.expiry ?? future());
  return req.attach('file_front', jpeg(), { filename: 'f.jpg', contentType: 'image/jpeg' });
}

const VEHICLE_DOCS = ['VEHICLE_RC', 'VEHICLE_INSURANCE', 'VEHICLE_PUC', 'VEHICLE_PHOTO'];

async function uploadAll(d: Driver, vehicleId: string) {
  let last;
  for (const code of VEHICLE_DOCS) {
    last = await uploadVehicleDoc(d, vehicleId, code);
    expect(last.status).toBe(201);
  }
  return last;
}

/** A car that waits for review: all four documents uploaded. */
async function pendingCar(d?: Driver, overrides: Record<string, unknown> = {}) {
  const driver = d ?? (await newDriver());
  const vehicleId = await car(driver, overrides);
  await uploadAll(driver, vehicleId);
  return { driver, vehicleId };
}

const rawVehicle = (id: string) =>
  collection('vehicles').findOne({ _id: new mongoose.Types.ObjectId(id) });
const vehicleDocId = async (vehicleId: string, code: string, status = 'pending') =>
  (await collection('driverDocuments').findOne({
    vehicleId: new mongoose.Types.ObjectId(vehicleId),
    documentTypeId: new mongoose.Types.ObjectId(types[code]),
    status,
  }))!['_id'].toHexString();

const approveVehicle = (token: string, id: string, seats: unknown) =>
  request(server)
    .post(`/api/v1/admin/vehicles/${id}/approve`)
    .set(as(token))
    .send({ passenger_seats: seats });
const rejectVehicle = (token: string, id: string, body: object) =>
  request(server).post(`/api/v1/admin/vehicles/${id}/reject`).set(as(token)).send(body);
const approveVehicleDoc = (token: string, id: string) =>
  request(server).post(`/api/v1/admin/vehicle-documents/${id}/approve`).set(as(token));
const rejectVehicleDoc = (token: string, id: string, body: object) =>
  request(server).post(`/api/v1/admin/vehicle-documents/${id}/reject`).set(as(token)).send(body);

async function approveAllDocs(vehicleId: string) {
  for (const code of VEHICLE_DOCS) {
    expect((await approveVehicleDoc(reviewer, await vehicleDocId(vehicleId, code))).status).toBe(
      200,
    );
  }
}

const enableBike = () =>
  runWithActor(systemActor('test'), () =>
    setVehicleTypeActive({
      code: 'BIKE',
      active: true,
      reason: 'Legal approval received',
      legalApprovalReference: 'GJ/RTO/2030/17',
    }),
  );

const vehicleAudit = () =>
  AuditLogModel.find({ action: 'vehicle.status_changed', actorType: 'admin' }).lean();

// ---------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------

describe('access to the driver vehicle endpoints', () => {
  const ID = 'a'.repeat(24);
  const routes = [
    ['get', '/api/v1/driver/vehicle-types'],
    ['get', '/api/v1/driver/vehicles'],
    ['post', '/api/v1/driver/vehicles'],
    ['get', `/api/v1/driver/vehicles/${ID}`],
    ['put', `/api/v1/driver/vehicles/${ID}`],
  ] as const;

  it.each(routes)('%s %s needs a sign-in', async (method, path) => {
    expect((await request(server)[method](path).send(carBody())).status).toBe(401);
  });

  it.each(routes)('%s %s is refused for a passenger', async (method, path) => {
    const passenger = await signUp('passenger');
    expect(
      (await request(server)[method](path).set(asDriver(passenger)).send(carBody())).status,
    ).toBe(403);
  });

  it.each(routes)('%s %s answers 404 to a driver who has not registered', async (method, path) => {
    const driver = await signUp('driver');
    expect(
      (
        await request(server)
          [method](path)
          .set(asDriver(driver))
          .send(method === 'put' ? { color: 'Red' } : carBody())
      ).status,
    ).toBe(404);
  });

  it('refuses an admin token', async () => {
    expect((await request(server).get('/api/v1/driver/vehicles').set(as(reviewer))).status).toBe(
      401,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Vehicle types and the legal switch for bikes
// ---------------------------------------------------------------------------------------------

describe('vehicle types and the legal switch', () => {
  it('offers only cars while bikes are switched off, and matches the contract', async () => {
    const driver = await newDriver();
    const res = await request(server).get('/api/v1/driver/vehicle-types').set(asDriver(driver));
    expect(res.status).toBe(200);
    expect(validator('VehicleTypesResponse')(res.body)).toBe(true);
    expect(res.body.data).toEqual([{ code: 'CAR', name: 'Car', maxPassengerSeats: 6 }]);
  });

  it('refuses to register a bike while bikes are switched off', async () => {
    const driver = await newDriver();
    const res = await addVehicle(driver, bikeBody());
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([
      { path: 'vehicle_type_code', message: 'Bikes are not available yet' },
    ]);
    expect(await collection('vehicles').countDocuments()).toBe(0);
  });

  it('needs a legal approval reference to switch bikes on, and records the change', async () => {
    await expect(
      runWithActor(systemActor('test'), () =>
        setVehicleTypeActive({ code: 'BIKE', active: true, reason: 'Go live' }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await VehicleTypeModel.findOne({ code: 'BIKE' }).lean())!.isActive).toBe(false);

    await enableBike();
    const bike = (await VehicleTypeModel.findOne({ code: 'BIKE' }).lean())!;
    expect(bike).toMatchObject({ isActive: true, legalApprovalReference: 'GJ/RTO/2030/17' });
    expect(await AuditLogModel.findOne({ action: 'vehicle_type.enabled' }).lean()).toMatchObject({
      actorType: 'system',
      actorId: 'test',
      newValue: {
        code: 'BIKE',
        isActive: true,
        legalApprovalReference: 'GJ/RTO/2030/17',
        reason: 'Legal approval received',
      },
    });
    await expect(enableBike()).rejects.toMatchObject({ code: 'CONFLICT' }); // already on
  });

  it('offers bikes with exactly one seat once they are switched on', async () => {
    await enableBike();
    const driver = await newDriver();
    const res = await request(server).get('/api/v1/driver/vehicle-types').set(asDriver(driver));
    expect(res.body.data).toEqual([
      { code: 'CAR', name: 'Car', maxPassengerSeats: 6 },
      { code: 'BIKE', name: 'Bike', maxPassengerSeats: 1 },
    ]);
  });

  it('switching bikes off again stops new bikes but leaves existing ones alone', async () => {
    await enableBike();
    const driver = await newDriver();
    const existing = await addVehicle(driver, bikeBody());
    expect(existing.status).toBe(201);
    await runWithActor(systemActor('test'), () =>
      setVehicleTypeActive({ code: 'BIKE', active: false, reason: 'Order suspended' }),
    );
    expect((await addVehicle(driver, bikeBody())).status).toBe(422);
    expect((await getVehicle(driver, existing.body.data.id)).status).toBe(200);
  });

  it('never lets the bike type allow more than one seat, nor a car type more than eight', async () => {
    await expect(
      runWithActor(systemActor('test'), () =>
        setVehicleTypeMaxSeats({ code: 'BIKE', seats: 2, reason: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      VehicleTypeModel.updateOne(
        { code: 'BIKE' },
        { $set: { maxPassengerSeats: 2 } },
        { runValidators: true },
      ).exec(),
    ).rejects.toThrow();
    await expect(
      runWithActor(systemActor('test'), () =>
        setVehicleTypeMaxSeats({ code: 'CAR', seats: 9, reason: 'x' }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await runWithActor(systemActor('test'), () =>
      setVehicleTypeMaxSeats({ code: 'CAR', seats: 4, reason: 'Policy' }),
    );
    const driver = await newDriver();
    expect((await addVehicle(driver, carBody({ passenger_seats: 5 }))).status).toBe(422);
    expect((await addVehicle(driver, carBody({ passenger_seats: 4 }))).status).toBe(201);
  });

  it('runs the seed once: running it again changes nothing, not even an edit', async () => {
    await VehicleTypeModel.updateOne({ code: 'CAR' }, { $set: { name: 'Car (edited)' } });
    expect(await seedVehicleTypes()).toEqual({ created: [], existing: ['CAR', 'BIKE'] });
    expect((await VehicleTypeModel.findOne({ code: 'CAR' }).lean())!.name).toBe('Car (edited)');
  });
});

// ---------------------------------------------------------------------------------------------
// The one-passenger rule of bikes, from every side
// ---------------------------------------------------------------------------------------------

describe('a bike carries exactly one passenger', () => {
  beforeEach(enableBike);

  it('registers a bike with one seat', async () => {
    const driver = await newDriver();
    const res = await addVehicle(driver, bikeBody());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      vehicleTypeCode: 'BIKE',
      declaredPassengerSeats: 1,
      passengerSeatCapacity: null,
    });
  });

  it.each([2, 3, 8])('refuses a bike with %i seats', async (seats) => {
    const driver = await newDriver();
    const res = await addVehicle(driver, bikeBody({ passenger_seats: seats }));
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([
      { path: 'passenger_seats', message: 'A bike carries exactly one passenger' },
    ]);
  });

  it('refuses to change a bike to two seats', async () => {
    const driver = await newDriver();
    const id = (await addVehicle(driver, bikeBody())).body.data.id;
    const res = await putVehicle(driver, id, { passenger_seats: 2 });
    expect(res.status).toBe(422);
    expect((await rawVehicle(id))!['declaredPassengerSeats']).toBe(1);
  });

  it('refuses to approve a bike with two seats, and approves it with one', async () => {
    const driver = await newDriver();
    const id = (await addVehicle(driver, bikeBody())).body.data.id;
    await uploadAll(driver, id);
    await approveAllDocs(id);
    const two = await approveVehicle(reviewer, id, 2);
    expect(two.status).toBe(422);
    expect(two.body.errors).toEqual([
      { path: 'passenger_seats', message: 'A bike carries exactly one passenger' },
    ]);
    expect((await rawVehicle(id))!['status']).toBe('pending');
    const one = await approveVehicle(reviewer, id, 1);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({ status: 'approved', passengerSeatCapacity: 1 });
  });

  it('holds even if the bike type in the database were changed to allow more seats', async () => {
    // Raw driver access, past every application check: the rule in code still decides.
    await collection('vehicleTypes').updateOne(
      { code: 'BIKE' },
      { $set: { maxPassengerSeats: 3 } },
    );
    const driver = await newDriver();
    const types = await request(server).get('/api/v1/driver/vehicle-types').set(asDriver(driver));
    expect(types.body.data.find((t: any) => t.code === 'BIKE').maxPassengerSeats).toBe(1);
    expect((await addVehicle(driver, bikeBody({ passenger_seats: 2 }))).status).toBe(422);
    const id = (await addVehicle(driver, bikeBody())).body.data.id;
    await uploadAll(driver, id);
    await approveAllDocs(id);
    expect((await approveVehicle(reviewer, id, 3)).status).toBe(422);
    expect((await approveVehicle(reviewer, id, 1)).status).toBe(200);
  });

  it('is enforced by the model too, for code that writes vehicles directly', async () => {
    const driver = await newDriver();
    const id = (await addVehicle(driver, bikeBody())).body.data.id;
    const doc = await VehicleModel.findById(id);
    doc!.passengerSeatCapacity = 2;
    await expect(doc!.save()).rejects.toThrow(/exactly one passenger/);
    doc!.passengerSeatCapacity = undefined;
    doc!.declaredPassengerSeats = 2;
    await expect(doc!.save()).rejects.toThrow(/exactly one passenger/);
    // Update queries too, inside or outside a transaction.
    await expect(
      VehicleModel.updateOne({ _id: id }, { $set: { passengerSeatCapacity: 2 } }).exec(),
    ).rejects.toThrow(/exactly one passenger/);
    await expect(
      VehicleModel.findOneAndUpdate({ _id: id }, { $set: { declaredPassengerSeats: 3 } }).exec(),
    ).rejects.toThrow(/exactly one passenger/);
    expect((await rawVehicle(id))!['declaredPassengerSeats']).toBe(1);
    // A car is not affected.
    const carId = await car(driver);
    await expect(
      VehicleModel.updateOne({ _id: carId }, { $set: { declaredPassengerSeats: 3 } }).exec(),
    ).resolves.toBeDefined();
  });

  it('refuses to approve a bike while bikes are switched off', async () => {
    const driver = await newDriver();
    const id = (await addVehicle(driver, bikeBody())).body.data.id;
    await uploadAll(driver, id);
    await approveAllDocs(id);
    await runWithActor(systemActor('test'), () =>
      setVehicleTypeActive({ code: 'BIKE', active: false, reason: 'Order suspended' }),
    );
    const res = await approveVehicle(reviewer, id, 1);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('Bikes are not enabled');
    expect((await rawVehicle(id))!['status']).toBe('pending');
  });
});

// ---------------------------------------------------------------------------------------------
// Adding vehicles
// ---------------------------------------------------------------------------------------------

describe('POST /driver/vehicles', () => {
  it('adds a car as incomplete, with a clean registration number, matching the contract', async () => {
    const driver = await newDriver();
    const res = await addVehicle(
      driver,
      carBody({ plate_number: 'gj 05 xy 4321', make: '  Tata ', passenger_seats: 5 }),
    );
    expect(res.status).toBe(201);
    expect(validator('VehicleResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      vehicleTypeCode: 'CAR',
      make: 'Tata',
      plateNumber: 'GJ05XY4321',
      declaredPassengerSeats: 5,
      passengerSeatCapacity: null,
      status: 'incomplete',
      isDefault: true,
      acAvailable: true,
    });
    const stored = (await rawVehicle(res.body.data.id))!;
    expect(stored['driverId'].toHexString()).toBe(driver.id);
    expect(stored['slot']).toBe(0);
  });

  it('makes only the first vehicle the default', async () => {
    const driver = await newDriver();
    await car(driver);
    const second = await addVehicle(driver, carBody());
    expect(second.body.data.isDefault).toBe(false);
    const list = (await listVehicles(driver)).body;
    expect(validator('VehiclesResponse')(list)).toBe(true);
    expect(list.data.map((v: any) => v.isDefault)).toEqual([true, false]);
  });

  it('refuses a registration number that another driver has, without saying who', async () => {
    const owner = await newDriver();
    const other = await newDriver();
    const number = plate();
    await car(owner, { plate_number: number });
    const res = await addVehicle(
      other,
      carBody({ plate_number: number.toLowerCase().replace(/(\d+)$/, ' $1') }),
    );
    expect(res.status).toBe(409);
    expect(res.body.errors).toEqual([
      { path: 'plate_number', message: 'This registration number is already registered' },
    ]);
    expect(JSON.stringify(res.body)).not.toContain(owner.id);
    expect(JSON.stringify(res.body)).not.toContain(owner.mobile);
    // The same driver cannot add it twice either.
    expect((await addVehicle(owner, carBody({ plate_number: number }))).status).toBe(409);
  });

  it('lets exactly one of two drivers who register the same number at once have it', async () => {
    const a = await newDriver();
    const b = await newDriver();
    const number = plate();
    const results = await Promise.all([
      addVehicle(a, carBody({ plate_number: number })),
      addVehicle(b, carBody({ plate_number: number })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await collection('vehicles').countDocuments({ plateNumber: number })).toBe(1);
  });

  it('caps a driver at five vehicles, even when they are added at the same moment', async () => {
    const driver = await newDriver();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => addVehicle(driver, carBody())),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    const refused = results.filter((r) => r.status !== 201);
    expect(refused).toHaveLength(3);
    for (const r of refused) expect(r.status).toBe(409);
    const stored = await collection('vehicles')
      .find({ driverId: new mongoose.Types.ObjectId(driver.id) })
      .toArray();
    expect(stored.map((v) => v['slot']).sort()).toEqual([0, 1, 2, 3, 4]);
    expect(stored.filter((v) => v['isDefault'])).toHaveLength(1);
    expect((await addVehicle(driver, carBody())).body.message).toContain('at most 5 vehicles');
  }, 60_000);

  it.each([
    ['too many seats for a car', { passenger_seats: 7 }, 'passenger_seats'],
    ['a bad registration number', { plate_number: 'ABC' }, 'plate_number'],
    ['a model year in the future', { year: YEAR + 2 }, 'year'],
    ['an unknown type', { vehicle_type_code: 'AUTO' }, 'vehicle_type_code'],
    ['a status', { status: 'approved' }, ''],
    ['a verified seat count', { passenger_seat_capacity: 4 }, ''],
    ['an owner', { driver_id: 'a'.repeat(24) }, ''],
  ])('answers 422 for %s and stores nothing', async (_name, change, path) => {
    const driver = await newDriver();
    const res = await addVehicle(driver, carBody(change));
    expect(res.status).toBe(422);
    if (path) expect(res.body.errors.map((e: any) => e.path)).toContain(path);
    expect(await collection('vehicles').countDocuments()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Ownership and changes
// ---------------------------------------------------------------------------------------------

describe('ownership of vehicles', () => {
  it("answers 404 for another driver's vehicle, everywhere, like for one that does not exist", async () => {
    const owner = await newDriver();
    const other = await newDriver();
    const id = await car(owner);
    const missing = 'f'.repeat(24);
    for (const target of [id, missing]) {
      expect((await getVehicle(other, target)).status).toBe(404);
      expect((await putVehicle(other, target, { color: 'Black' })).status).toBe(404);
      expect((await uploadVehicleDoc(other, target, 'VEHICLE_PHOTO')).status).toBe(404);
    }
    expect((await listVehicles(other)).body.data).toEqual([]);
    expect((await rawVehicle(id))!['color']).toBe('White');
    expect(storage.keys()).toEqual([]);
  });

  it.each(['abc', '123', 'g'.repeat(24)])('answers 422 for the id %j', async (id) => {
    const driver = await newDriver();
    expect((await getVehicle(driver, id)).status).toBe(422);
    expect((await putVehicle(driver, id, { color: 'Red' })).status).toBe(422);
  });
});

describe('PUT /driver/vehicles/:vehicleId', () => {
  it('changes colour and air conditioning at any time', async () => {
    const { driver, vehicleId } = await pendingCar();
    const res = await putVehicle(driver, vehicleId, { color: 'Silver', ac_available: false });
    expect(res.status).toBe(200);
    expect(validator('VehicleResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({ color: 'Silver', acAvailable: false, status: 'pending' });
  });

  it('changes the key fields while the vehicle is incomplete', async () => {
    const driver = await newDriver();
    const id = await car(driver);
    const number = plate();
    const res = await putVehicle(driver, id, {
      make: 'Hyundai',
      model: 'i20',
      year: YEAR - 1,
      plate_number: number,
      passenger_seats: 3,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      make: 'Hyundai',
      model: 'i20',
      plateNumber: number,
      declaredPassengerSeats: 3,
    });
  });

  it('refuses the key fields once the vehicle is in review or approved, and changes nothing', async () => {
    const { driver, vehicleId } = await pendingCar();
    const before = await rawVehicle(vehicleId);
    for (const change of [
      { make: 'Other' },
      { plate_number: plate() },
      { passenger_seats: 2 },
      { year: YEAR - 5 },
      { color: 'Red', model: 'X' },
    ]) {
      const res = await putVehicle(driver, vehicleId, change);
      expect(res.status).toBe(409);
    }
    expect(await rawVehicle(vehicleId)).toEqual(before);
    await approveAllDocs(vehicleId);
    await approveVehicle(reviewer, vehicleId, 4);
    expect((await putVehicle(driver, vehicleId, { passenger_seats: 6 })).status).toBe(409);
    expect((await rawVehicle(vehicleId))!['passengerSeatCapacity']).toBe(4);
  });

  it('refuses a registration number that is already registered', async () => {
    const a = await newDriver();
    const b = await newDriver();
    const taken = plate();
    await car(a, { plate_number: taken });
    const id = await car(b);
    expect((await putVehicle(b, id, { plate_number: taken })).status).toBe(409);
  });

  it('moves the default to another vehicle', async () => {
    const driver = await newDriver();
    const first = await car(driver);
    const second = await car(driver);
    const res = await putVehicle(driver, second, { is_default: true });
    expect(res.body.data.isDefault).toBe(true);
    expect((await rawVehicle(first))!['isDefault']).toBe(false);
    // Choosing the default at the same moment from two sides leaves exactly one default.
    await Promise.all([
      putVehicle(driver, first, { is_default: true }),
      putVehicle(driver, second, { is_default: true }),
    ]);
    expect(
      await collection('vehicles').countDocuments({
        driverId: new mongoose.Types.ObjectId(driver.id),
        isDefault: true,
      }),
    ).toBe(1);
  });

  it.each([
    ['nothing', {}],
    ['a status', { status: 'approved' }],
    ['the type', { vehicle_type_code: 'BIKE' }],
    ['unsetting the default', { is_default: false }],
    ['the verified seats', { passenger_seat_capacity: 6 }],
  ])('answers 422 for %s', async (_name, body) => {
    const driver = await newDriver();
    const id = await car(driver);
    expect((await putVehicle(driver, id, body)).status).toBe(422);
  });
});

// ---------------------------------------------------------------------------------------------
// Documents of a vehicle
// ---------------------------------------------------------------------------------------------

describe('documents of a vehicle', () => {
  it('lists the vehicle document types', async () => {
    const driver = await newDriver();
    const res = await request(server)
      .get('/api/v1/driver/document-types?applies_to=vehicle')
      .set(asDriver(driver));
    expect(res.status).toBe(200);
    expect(validator('DocumentTypesResponse')(res.body)).toBe(true);
    expect(res.body.data.map((t: any) => t.code)).toEqual(VEHICLE_DOCS);
    const driverTypes = await request(server)
      .get('/api/v1/driver/document-types')
      .set(asDriver(driver));
    expect(driverTypes.body.data.map((t: any) => t.code)).toEqual([
      'DRIVING_LICENCE',
      'GOVERNMENT_ID',
    ]);
    expect(
      (
        await request(server)
          .get('/api/v1/driver/document-types?applies_to=bus')
          .set(asDriver(driver))
      ).status,
    ).toBe(422);
  });

  it('sends the vehicle to review when the last required document arrives', async () => {
    const driver = await newDriver();
    const id = await car(driver);
    for (const code of VEHICLE_DOCS.slice(0, 3)) {
      const res = await uploadVehicleDoc(driver, id, code);
      expect(res.status).toBe(201);
      expect(res.body.data.submittedForReview).toBe(false);
      expect(res.body.data.vehicleId).toBe(id);
    }
    expect((await rawVehicle(id))!['status']).toBe('incomplete');
    const last = await uploadVehicleDoc(driver, id, 'VEHICLE_PHOTO');
    expect(validator('UploadDriverDocumentResponse')(last.body)).toBe(true);
    expect(last.body.data.submittedForReview).toBe(true);
    expect((await getVehicle(driver, id)).body.data.status).toBe('pending');
    expect(await AuditLogModel.findOne({ action: 'vehicle.status_changed' }).lean()).toMatchObject({
      actorType: 'user',
      actorId: driver.id,
      oldValue: { status: 'incomplete' },
      newValue: { status: 'pending' },
    });
  });

  it("does not count a vehicle's documents for the driver's own review, nor the reverse", async () => {
    const { driver, vehicleId } = await pendingCar();
    const status = await request(server)
      .get('/api/v1/driver/verification-status')
      .set(asDriver(driver));
    expect(status.body.data.kycStatus).toBe('incomplete');
    const docs = (await request(server).get('/api/v1/driver/documents').set(asDriver(driver))).body;
    expect(validator('DriverDocumentsResponse')(docs)).toBe(true);
    expect(docs.data).toHaveLength(4);
    for (const doc of docs.data) expect(doc.vehicleId).toBe(vehicleId);
    for (const key of storage.keys())
      expect(key).toMatch(new RegExp(`^kyc/${driver.id}/vehicles/${vehicleId}/`));
  });

  it('keeps the documents of two vehicles apart', async () => {
    const driver = await newDriver();
    const one = await car(driver);
    const two = await car(driver);
    expect((await uploadVehicleDoc(driver, one, 'VEHICLE_RC')).status).toBe(201);
    expect((await uploadVehicleDoc(driver, two, 'VEHICLE_RC')).status).toBe(201);
    // A second upload replaces only the pending RC of its own vehicle.
    expect((await uploadVehicleDoc(driver, one, 'VEHICLE_RC')).status).toBe(201);
    const rc = await collection('driverDocuments')
      .find({ documentTypeId: new mongoose.Types.ObjectId(types['VEHICLE_RC']) })
      .toArray();
    expect(rc.map((d) => d['vehicleId'].toHexString()).sort()).toEqual([one, two].sort());
  });

  it('refuses a driver document type on a vehicle, and a vehicle type for the driver', async () => {
    const driver = await newDriver();
    const id = await car(driver);
    const wrong = await request(server)
      .post(`/api/v1/driver/vehicles/${id}/documents`)
      .set(asDriver(driver))
      .field('document_type_id', types['GOVERNMENT_ID']!)
      .attach('file_front', jpeg(), { filename: 'f.jpg', contentType: 'image/jpeg' });
    expect(wrong.status).toBe(422);
    const reverse = await request(server)
      .post('/api/v1/driver/documents')
      .set(asDriver(driver))
      .field('document_type_id', types['VEHICLE_PHOTO']!)
      .attach('file_front', jpeg(), { filename: 'f.jpg', contentType: 'image/jpeg' });
    expect(reverse.status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });

  it('applies the same file checks as driver documents', async () => {
    const driver = await newDriver();
    const id = await car(driver);
    const pdf = await request(server)
      .post(`/api/v1/driver/vehicles/${id}/documents`)
      .set(asDriver(driver))
      .field('document_type_id', types['VEHICLE_PHOTO']!)
      .attach('file_front', Buffer.from('%PDF-1.7'.padEnd(2048, 'x')), {
        filename: 'car.jpg',
        contentType: 'image/jpeg',
      });
    expect(pdf.status).toBe(422);
    const expired = await uploadVehicleDoc(driver, id, 'VEHICLE_INSURANCE', {
      expiry: '2020-01-01',
    });
    expect(expired.status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });

  it('never moves an approved or suspended vehicle by an upload', async () => {
    const { driver, vehicleId } = await pendingCar();
    await approveAllDocs(vehicleId);
    await approveVehicle(reviewer, vehicleId, 4);
    expect((await uploadVehicleDoc(driver, vehicleId, 'VEHICLE_RC')).status).toBe(409); // already approved
    await collection('vehicles').updateOne(
      { _id: new mongoose.Types.ObjectId(vehicleId) },
      { $set: { status: 'suspended' } },
    );
    await collection('driverDocuments').updateOne(
      {
        vehicleId: new mongoose.Types.ObjectId(vehicleId),
        documentTypeId: new mongoose.Types.ObjectId(types['VEHICLE_PUC']),
      },
      { $set: { status: 'expired' } },
    );
    const res = await uploadVehicleDoc(driver, vehicleId, 'VEHICLE_PUC');
    expect(res.status).toBe(201);
    expect(res.body.data.submittedForReview).toBe(false);
    expect((await rawVehicle(vehicleId))!['status']).toBe('suspended');
  });
});

// ---------------------------------------------------------------------------------------------
// Admin review of vehicles
// ---------------------------------------------------------------------------------------------

describe('admin review of vehicles', () => {
  const ID = 'a'.repeat(24);
  const adminRoutes = [
    ['get', '/api/v1/admin/vehicles'],
    ['get', `/api/v1/admin/vehicles/${ID}`],
    ['post', `/api/v1/admin/vehicles/${ID}/approve`],
    ['post', `/api/v1/admin/vehicles/${ID}/reject`],
    ['post', `/api/v1/admin/vehicle-documents/${ID}/approve`],
    ['post', `/api/v1/admin/vehicle-documents/${ID}/reject`],
  ] as const;

  it.each(adminRoutes)('%s %s needs an admin with vehicles.review', async (method, path) => {
    const body = { passenger_seats: 4, reason_code: 'DOCUMENT_INVALID' };
    expect((await request(server)[method](path).send(body)).status).toBe(401);
    const driver = await newDriver();
    expect((await request(server)[method](path).set(asDriver(driver)).send(body)).status).toBe(401);
    const driverReviewer = await adminToken(
      await createTestAdmin({ permissions: ['drivers.read', 'drivers.review'] }),
    );
    expect((await request(server)[method](path).set(as(driverReviewer)).send(body)).status).toBe(
      403,
    );
  });

  it('lists vehicles waiting for review, oldest first, with their owner', async () => {
    const first = await pendingCar();
    const second = await pendingCar();
    await car(await newDriver()); // incomplete: not in the queue
    const res = await request(server).get('/api/v1/admin/vehicles').set(as(reviewer));
    expect(res.status).toBe(200);
    expect(validator('ReviewVehicleListResponse')(res.body)).toBe(true);
    expect(res.body.data.items.map((v: any) => v.id)).toEqual([first.vehicleId, second.vehicleId]);
    expect(res.body.data.items[0]).toMatchObject({
      driverId: first.driver.id,
      driverName: 'Ravi Shah',
      driverMobile: first.driver.mobile,
    });
    const incomplete = await request(server)
      .get('/api/v1/admin/vehicles?status=incomplete')
      .set(as(reviewer));
    expect(incomplete.body.data.items).toHaveLength(1);
    expect(
      (await request(server).get('/api/v1/admin/vehicles?status=bogus').set(as(reviewer))).status,
    ).toBe(422);
  });

  it('shows a vehicle with its documents and full numbers, and records the look', async () => {
    const { driver, vehicleId } = await pendingCar();
    const res = await request(server).get(`/api/v1/admin/vehicles/${vehicleId}`).set(as(reviewer));
    expect(res.status).toBe(200);
    expect(validator('ReviewVehicleDetailResponse')(res.body)).toBe(true);
    expect(res.body.data.vehicle).toMatchObject({
      id: vehicleId,
      driverId: driver.id,
      maxPassengerSeats: 6,
      typeIsActive: true,
    });
    expect(res.body.data.driver).toMatchObject({ id: driver.id, mobile: driver.mobile });
    expect(res.body.data.documents.map((d: any) => d.documentTypeCode).sort()).toEqual(
      [...VEHICLE_DOCS].sort(),
    );
    const rc = res.body.data.documents.find((d: any) => d.documentTypeCode === 'VEHICLE_RC');
    expect(rc.documentNumber).toMatch(/^GJ05AB\d{6}$/);
    const entry = await AuditLogModel.findOne({ action: 'vehicle.documents_viewed' }).lean();
    expect(entry).toMatchObject({ actorType: 'admin', actorId: reviewerId, entityId: vehicleId });
    expect(JSON.stringify(entry)).not.toContain(rc.documentNumber);
    expect(
      (
        await request(server)
          .get(`/api/v1/admin/vehicles/${'f'.repeat(24)}`)
          .set(as(reviewer))
      ).status,
    ).toBe(404);
  });

  it('approves a car with the seats the reviewer verified, which may differ from what was declared', async () => {
    const { driver, vehicleId } = await pendingCar(undefined, { passenger_seats: 5 });
    await approveAllDocs(vehicleId);
    const res = await approveVehicle(reviewer, vehicleId, 4);
    expect(res.status).toBe(200);
    expect(validator('VehicleResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      status: 'approved',
      declaredPassengerSeats: 5,
      passengerSeatCapacity: 4,
    });
    expect((await rawVehicle(vehicleId))!['approvedBy'].toHexString()).toBe(reviewerId);
    expect((await vehicleAudit())[0]).toMatchObject({
      actorId: reviewerId,
      oldValue: { status: 'pending' },
      newValue: { status: 'approved', passengerSeatCapacity: 4, driverId: driver.id },
    });
    expect((await getVehicle(driver, vehicleId)).body.data).toMatchObject({
      status: 'approved',
      passengerSeatCapacity: 4,
    });
  });

  it('refuses more seats than the type allows', async () => {
    const { vehicleId } = await pendingCar();
    await approveAllDocs(vehicleId);
    const res = await approveVehicle(reviewer, vehicleId, 7);
    expect(res.status).toBe(422);
    expect((await rawVehicle(vehicleId))!['status']).toBe('pending');
  });

  it.each([0, -1, 1.5, '4', null])('answers 422 for the seats %j', async (seats) => {
    const { vehicleId } = await pendingCar();
    expect((await approveVehicle(reviewer, vehicleId, seats)).status).toBe(422);
  });

  it('refuses while documents are not approved, listing each, and undoes everything', async () => {
    const { vehicleId } = await pendingCar();
    await approveVehicleDoc(reviewer, await vehicleDocId(vehicleId, 'VEHICLE_RC'));
    const res = await approveVehicle(reviewer, vehicleId, 4);
    expect(res.status).toBe(409);
    expect(res.body.errors.map((e: any) => e.message)).toEqual([
      'Insurance certificate is not approved',
      'Pollution under control (PUC) certificate is not approved',
      'Photo of the vehicle with the number plate visible is not approved',
    ]);
    const stored = (await rawVehicle(vehicleId))!;
    expect(stored['status']).toBe('pending');
    expect(stored).not.toHaveProperty('passengerSeatCapacity');
    expect(await vehicleAudit()).toHaveLength(0);
  });

  it('refuses when an approved document has expired since', async () => {
    const { vehicleId } = await pendingCar();
    await approveAllDocs(vehicleId);
    const yesterday = new Date();
    yesterday.setUTCHours(0, 0, 0, 0);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    await collection('driverDocuments').updateOne(
      {
        vehicleId: new mongoose.Types.ObjectId(vehicleId),
        documentTypeId: new mongoose.Types.ObjectId(types['VEHICLE_INSURANCE']),
      },
      { $set: { expiryDate: yesterday } },
    );
    const res = await approveVehicle(reviewer, vehicleId, 4);
    expect(res.status).toBe(409);
    expect(res.body.errors).toEqual([
      { path: 'documents', message: 'Insurance certificate has expired' },
    ]);
  });

  it.each(['incomplete', 'approved', 'rejected', 'suspended'])(
    'refuses to approve or reject a vehicle whose status is %s',
    async (status) => {
      const { vehicleId } = await pendingCar();
      await approveAllDocs(vehicleId);
      await collection('vehicles').updateOne(
        { _id: new mongoose.Types.ObjectId(vehicleId) },
        { $set: { status } },
      );
      expect((await approveVehicle(reviewer, vehicleId, 4)).status).toBe(409);
      expect(
        (await rejectVehicle(reviewer, vehicleId, { reason_code: 'DOCUMENT_INVALID' })).status,
      ).toBe(409);
      expect((await rawVehicle(vehicleId))!['status']).toBe(status);
    },
  );

  it('rejects a vehicle with a reason the driver sees', async () => {
    const { driver, vehicleId } = await pendingCar();
    const res = await rejectVehicle(reviewer, vehicleId, {
      reason_code: 'DOCUMENT_MISMATCH',
      note: 'Plate differs from the RC.',
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'rejected',
      rejectionReasonCode: 'DOCUMENT_MISMATCH',
      rejectionReason: `${REASON_TEXT.DOCUMENT_MISMATCH} Plate differs from the RC.`,
    });
    expect((await getVehicle(driver, vehicleId)).body.data.rejectionReasonCode).toBe(
      'DOCUMENT_MISMATCH',
    );
    expect((await rejectVehicle(reviewer, vehicleId, { reason_code: 'OTHER' })).status).toBe(422); // OTHER needs a note
  });

  it('rejecting a document of a vehicle in review rejects the vehicle; the replacement puts it back', async () => {
    const { driver, vehicleId } = await pendingCar();
    const res = await rejectVehicleDoc(reviewer, await vehicleDocId(vehicleId, 'VEHICLE_PHOTO'), {
      reason_code: 'DOCUMENT_UNREADABLE',
    });
    expect(res.status).toBe(200);
    expect(validator('DocumentDecisionResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      status: 'rejected',
      vehicleId,
      vehicleStatus: 'rejected',
    });
    expect(await rawVehicle(vehicleId)).toMatchObject({
      status: 'rejected',
      rejectionReasonCode: 'DOCUMENT_UNREADABLE',
      rejectionReason: `Photo of the vehicle with the number plate visible: ${REASON_TEXT.DOCUMENT_UNREADABLE}`,
    });
    // The driver's own status is not touched by a vehicle's document.
    expect(
      (await request(server).get('/api/v1/driver/verification-status').set(asDriver(driver))).body
        .data.kycStatus,
    ).toBe('incomplete');

    const again = await uploadVehicleDoc(driver, vehicleId, 'VEHICLE_PHOTO');
    expect(again.body.data.submittedForReview).toBe(true);
    expect((await rawVehicle(vehicleId))!['status']).toBe('pending');
    await approveAllDocs(vehicleId);
    expect((await approveVehicle(reviewer, vehicleId, 4)).status).toBe(200);
  });

  it('keeps driver documents and vehicle documents on their own routes and permissions', async () => {
    const { driver, vehicleId } = await pendingCar();
    const vehicleDoc = await vehicleDocId(vehicleId, 'VEHICLE_RC');
    const driverReviewer = await adminToken(
      await createTestAdmin({ permissions: ['drivers.read', 'drivers.review'] }),
    );
    // A vehicle document is not found through the driver-document route, even for a driver reviewer.
    expect(
      (
        await request(server)
          .post(`/api/v1/admin/driver-documents/${vehicleDoc}/approve`)
          .set(as(driverReviewer))
      ).status,
    ).toBe(404);
    // And a driver document is not found through the vehicle-document route.
    await request(server)
      .post('/api/v1/driver/documents')
      .set(asDriver(driver))
      .field('document_type_id', types['GOVERNMENT_ID']!)
      .attach('file_front', jpeg(), { filename: 'f.jpg', contentType: 'image/jpeg' });
    const driverDoc = (await collection('driverDocuments').findOne({
      vehicleId: null,
      driverId: new mongoose.Types.ObjectId(driver.id),
    }))!['_id'].toHexString();
    expect((await approveVehicleDoc(reviewer, driverDoc)).status).toBe(404);
    expect(
      (await collection('driverDocuments').findOne({
        _id: new mongoose.Types.ObjectId(driverDoc),
      }))!['status'],
    ).toBe('pending');
    // The driver review shows only the driver's own documents.
    const detail = await request(server)
      .get(`/api/v1/admin/drivers/${driver.id}`)
      .set(as(driverReviewer));
    expect(detail.body.data.documents.map((d: any) => d.documentTypeCode)).toEqual([
      'GOVERNMENT_ID',
    ]);
  });

  it('lets exactly one of many concurrent decisions about a vehicle win', async () => {
    const { vehicleId } = await pendingCar();
    await approveAllDocs(vehicleId);
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => approveVehicle(reviewer, vehicleId, 4)),
      ...Array.from({ length: 4 }, () =>
        rejectVehicle(reviewer, vehicleId, { reason_code: 'DOCUMENT_INVALID' }),
      ),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    expect(await vehicleAudit()).toHaveLength(1);
  }, 60_000);

  it('undoes an approval whose audit entry cannot be written', async () => {
    const { vehicleId } = await pendingCar();
    await approveAllDocs(vehicleId);
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    let res;
    try {
      res = await approveVehicle(reviewer, vehicleId, 4);
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    const stored = (await rawVehicle(vehicleId))!;
    expect(stored['status']).toBe('pending');
    expect(stored).not.toHaveProperty('passengerSeatCapacity');
  });
});

// ---------------------------------------------------------------------------------------------
// Data rules and the command-line tool
// ---------------------------------------------------------------------------------------------

describe('vehicle data rules', () => {
  it('cannot hand a vehicle to another driver or change its type', async () => {
    const driver = await newDriver();
    const id = await car(driver);
    for (const change of [
      { driverId: new mongoose.Types.ObjectId() },
      { vehicleTypeCode: 'BIKE' },
      { slot: 3 },
    ]) {
      await expect(VehicleModel.updateOne({ _id: id }, { $set: change }).exec()).rejects.toThrow(
        /locked/,
      );
    }
  });

  it('keeps registration numbers unique and one default per driver in the database itself', async () => {
    const driver = await newDriver();
    const id = await car(driver);
    const stored = (await rawVehicle(id))!;
    const copy = { ...stored, _id: new mongoose.Types.ObjectId(), slot: 1, isDefault: false };
    await expect(collection('vehicles').insertOne(copy)).rejects.toMatchObject({ code: 11000 }); // same plate
    await expect(
      collection('vehicles').insertOne({ ...copy, plateNumber: plate(), isDefault: true }),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      collection('vehicles').insertOne({ ...copy, plateNumber: plate(), slot: 0 }),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      collection('vehicles').insertOne({ ...copy, plateNumber: plate() }),
    ).resolves.toBeDefined();
  });
});

describe('the vehicle-types command', () => {
  it('shows, refuses to switch bikes on without a legal reference, and switches them on with one', async () => {
    const cliDb = `${testDb.name}_vt`;
    assertSafeTestDatabase(cliDb);
    const run = (script: string, args: string[] = []) =>
      spawnSync(process.execPath, ['--use-system-ca', '--import', 'tsx', script, ...args], {
        env: { ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: cliDb },
        encoding: 'utf8',
        timeout: 120_000,
      });
    try {
      expect(run('tools/db-indexes.ts', ['apply']).status).toBe(0);
      const seeded = run('tools/vehicle-types.ts', ['seed']);
      expect(seeded.status).toBe(0);
      expect(seeded.stdout).toContain('Created:  CAR, BIKE');
      expect(seeded.stdout).toMatch(/BIKE\s+off/);
      const noRef = run('tools/vehicle-types.ts', [
        'enable',
        '--type',
        'BIKE',
        '--reason',
        'go live',
      ]);
      expect(noRef.status).toBe(1);
      expect(noRef.stderr).toContain('legal approval reference');
      const on = run('tools/vehicle-types.ts', [
        'enable',
        '--type',
        'BIKE',
        '--legal-ref',
        'GJ/RTO/2030/17',
        '--reason',
        'go live',
      ]);
      expect(on.status).toBe(0);
      expect(on.stdout).toMatch(
        /BIKE\s+on\s+max passenger seats 1\s+legal approval: GJ\/RTO\/2030\/17/,
      );
      expect(
        run('tools/vehicle-types.ts', [
          'set-max-seats',
          '--type',
          'BIKE',
          '--seats',
          '2',
          '--reason',
          'x',
        ]).status,
      ).toBe(1);
      expect(run('tools/vehicle-types.ts', ['enable']).status).toBe(2);
    } finally {
      await mongoose.connection.getClient().db(cliDb).dropDatabase();
    }
  }, 300_000);
});
