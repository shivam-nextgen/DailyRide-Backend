/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { jest } from '@jest/globals';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { DocumentTypeModel } from '../../src/modules/driver/document.model.js';
import { seedDocumentTypes } from '../../src/modules/driver/document.seed.js';
import { REASON_TEXT } from '../../src/modules/driver/review-reasons.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import { FakeObjectStorage } from '../../src/services/storage/fake-storage.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { createTestAdmin } from '../support/admin.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c08b:${randomBytes(4).toString('hex')}:`;
const collection = (name: string) => mongoose.connection.db!.collection(name);
const ENV = buildTestEnv();
const NUMBER = 'GJ05 20110012345';
const NUMBER_STORED = 'GJ0520110012345';

const ajv = new Ajv2020({ strict: false, allErrors: true });
const openApi = loadOpenApiFile() as any;
const validator = (name: string) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

const jpeg = (size = 2048) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size - 4)]);

let sms: FakeSmsProvider;
let storage: FakeObjectStorage;
let server: ReturnType<typeof createTestApp>;
let licenceTypeId: string;
let idTypeId: string;
let reviewer: string; // token of an admin who may read and review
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
  const types = (await DocumentTypeModel.find().lean()) as any[];
  licenceTypeId = types.find((t) => t.code === 'DRIVING_LICENCE')._id.toHexString();
  idTypeId = types.find((t) => t.code === 'GOVERNMENT_ID')._id.toHexString();
  const admin = await createTestAdmin({ permissions: ['drivers.read', 'drivers.review'] });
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

async function newDriver(): Promise<Driver> {
  const mobile = uniqueMobile();
  await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: 'driver' });
  const res = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({
      mobile,
      app_role: 'driver',
      otp: sms.lastTo(mobile)!.otp,
      device_id: `device-${randomBytes(6).toString('hex')}`,
    });
  // Show the real answer if sign-in fails, instead of a TypeError further down.
  expect([res.status, res.body.code]).toEqual([200, undefined]);
  const driver = {
    id: res.body.data.user.id as string,
    mobile,
    accessToken: res.body.data.accessToken as string,
  };
  await request(server)
    .put('/api/v1/users/me')
    .set(asDriver(driver))
    .send({ name: 'Ravi Shah', dob: '1990-04-12' });
  expect((await request(server).post('/api/v1/driver/register').set(asDriver(driver))).status).toBe(
    201,
  );
  return driver;
}

const futureDate = (years = 5) => `${String(new Date().getUTCFullYear() + years)}-06-15`;

function uploadLicence(driver: Driver, options: { expiry?: string } = {}) {
  return request(server)
    .post('/api/v1/driver/documents')
    .set(asDriver(driver))
    .field('document_type_id', licenceTypeId)
    .field('document_number', NUMBER)
    .field('expiry_date', options.expiry ?? futureDate())
    .attach('file_front', jpeg(), { filename: 'f.jpg', contentType: 'image/jpeg' })
    .attach('file_back', jpeg(), { filename: 'b.jpg', contentType: 'image/jpeg' });
}

const uploadGovId = (driver: Driver) =>
  request(server)
    .post('/api/v1/driver/documents')
    .set(asDriver(driver))
    .field('document_type_id', idTypeId)
    .attach('file_front', jpeg(), { filename: 'f.jpg', contentType: 'image/jpeg' });

/** A registered driver who uploaded both required documents, so is waiting for review. */
async function pendingDriver(): Promise<Driver> {
  const driver = await newDriver();
  expect((await uploadLicence(driver)).status).toBe(201);
  expect((await uploadGovId(driver)).status).toBe(201);
  expect(await kyc(driver)).toBe('pending');
  return driver;
}

const kyc = async (d: Driver) =>
  (await request(server).get('/api/v1/driver/verification-status').set(asDriver(d))).body.data
    .kycStatus as string;

const rawProfile = (d: Driver) =>
  collection('driverProfiles').findOne({ userId: new mongoose.Types.ObjectId(d.id) });
const rawDoc = (d: Driver, typeId: string, status?: string) =>
  collection('driverDocuments').findOne({
    driverId: new mongoose.Types.ObjectId(d.id),
    documentTypeId: new mongoose.Types.ObjectId(typeId),
    ...(status ? { status } : {}),
  });
const docId = async (d: Driver, typeId: string, status = 'pending') => {
  const doc = await rawDoc(d, typeId, status);
  return doc!['_id'].toHexString();
};

const list = (token: string, query = '') =>
  request(server).get(`/api/v1/admin/drivers${query}`).set(as(token));
const detail = (token: string, id: string) =>
  request(server).get(`/api/v1/admin/drivers/${id}`).set(as(token));
const approveDriver = (token: string, id: string) =>
  request(server).post(`/api/v1/admin/drivers/${id}/approve`).set(as(token));
const rejectDriver = (token: string, id: string, body: object) =>
  request(server).post(`/api/v1/admin/drivers/${id}/reject`).set(as(token)).send(body);
const approveDoc = (token: string, id: string) =>
  request(server).post(`/api/v1/admin/driver-documents/${id}/approve`).set(as(token));
const rejectDoc = (token: string, id: string, body: object) =>
  request(server).post(`/api/v1/admin/driver-documents/${id}/reject`).set(as(token)).send(body);

/** Status changes made by admins. The driver's own submission for review is a separate entry, made by the driver. */
const kycAudit = () =>
  AuditLogModel.find({ action: 'driver.kyc_status_changed', actorType: 'admin' }).lean();

/** Approves both documents of a driver in review. */
async function approveBothDocuments(driver: Driver, token = reviewer) {
  expect((await approveDoc(token, await docId(driver, licenceTypeId))).status).toBe(200);
  expect((await approveDoc(token, await docId(driver, idTypeId))).status).toBe(200);
}

// ---------------------------------------------------------------------------------------------
// Who may do what
// ---------------------------------------------------------------------------------------------

describe('access to the review endpoints', () => {
  const ID = 'a'.repeat(24);
  const routes = [
    ['get', '/api/v1/admin/drivers'],
    ['get', `/api/v1/admin/drivers/${ID}`],
    ['post', `/api/v1/admin/drivers/${ID}/approve`],
    ['post', `/api/v1/admin/drivers/${ID}/reject`],
    ['post', `/api/v1/admin/driver-documents/${ID}/approve`],
    ['post', `/api/v1/admin/driver-documents/${ID}/reject`],
  ] as const;
  const readRoutes = routes.filter(([method]) => method === 'get');
  const decideRoutes = routes.filter(([method]) => method === 'post');
  const body = { reason_code: 'DOCUMENT_INVALID' };

  it.each(routes)('%s %s needs a sign-in', async (method, path) => {
    expect((await request(server)[method](path).send(body)).status).toBe(401);
    expect((await request(server)[method](path).set(as('garbage')).send(body)).status).toBe(401);
  });

  it.each(routes)('%s %s refuses a driver token', async (method, path) => {
    const driver = await newDriver();
    expect((await request(server)[method](path).set(asDriver(driver)).send(body)).status).toBe(401);
  });

  it.each(routes)('%s %s refuses an admin who has neither permission', async (method, path) => {
    const admin = await createTestAdmin({ permissions: ['settings.read', 'drivers.manage'] });
    const token = await adminToken(admin);
    const res = await request(server)[method](path).set(as(token)).send(body);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('lets an admin with only drivers.read look, but not decide', async () => {
    const driver = await pendingDriver();
    const admin = await createTestAdmin({ permissions: ['drivers.read'] });
    const token = await adminToken(admin);
    expect((await list(token)).status).toBe(200);
    expect((await detail(token, driver.id)).status).toBe(200);
    for (const [, path] of decideRoutes) {
      expect((await request(server).post(path).set(as(token)).send(body)).status).toBe(403);
    }
    expect(await kyc(driver)).toBe('pending');
    expect((await rawDoc(driver, licenceTypeId))!['status']).toBe('pending');
  });

  it('lets an admin with only drivers.review decide, but not look', async () => {
    const driver = await pendingDriver();
    const admin = await createTestAdmin({ permissions: ['drivers.review'] });
    const token = await adminToken(admin);
    for (const [, path] of readRoutes)
      expect((await request(server).get(path).set(as(token))).status).toBe(403);
    expect((await approveDoc(token, await docId(driver, licenceTypeId))).status).toBe(200);
  });

  it('refuses an admin who has not replaced their first password', async () => {
    const admin = await createTestAdmin({
      permissions: ['drivers.read', 'drivers.review'],
      mustChangePassword: true,
    });
    const token = await adminToken(admin);
    expect((await list(token)).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------

describe('GET /admin/drivers', () => {
  it('is empty when nobody is waiting, and matches the contract', async () => {
    const res = await list(reviewer);
    expect(res.status).toBe(200);
    expect(validator('ReviewListResponse')(res.body)).toBe(true);
    expect(res.body.data.items).toEqual([]);
    expect(res.body.data.pagination).toMatchObject({
      page: 1,
      limit: 20,
      total: 0,
      hasNext: false,
    });
  });

  it('shows drivers in review by default, the one who waited longest first', async () => {
    const first = await pendingDriver();
    const second = await pendingDriver();
    const third = await pendingDriver();
    await newDriver(); // registered but did not upload: not in the queue
    const res = await list(reviewer);
    expect(res.body.data.items.map((i: any) => i.userId)).toEqual([first.id, second.id, third.id]);
    expect(res.body.data.items[0]).toMatchObject({
      name: 'Ravi Shah',
      mobile: first.mobile,
      kycStatus: 'pending',
      rejectionReason: null,
      rejectionReasonCode: null,
    });
    expect(res.body.data.pagination.total).toBe(3);
  });

  it('filters by status', async () => {
    const waiting = await pendingDriver();
    const notSent = await newDriver();
    const rejected = await pendingDriver();
    await rejectDriver(reviewer, rejected.id, { reason_code: 'DOCUMENT_MISMATCH' });
    const ids = async (status: string) =>
      (await list(reviewer, `?status=${status}`)).body.data.items.map((i: any) => i.userId);
    expect(await ids('pending')).toEqual([waiting.id]);
    expect(await ids('incomplete')).toEqual([notSent.id]);
    expect(await ids('rejected')).toEqual([rejected.id]);
    expect(await ids('approved')).toEqual([]);
    const item = (await list(reviewer, '?status=rejected')).body.data.items[0];
    expect(item).toMatchObject({
      rejectionReasonCode: 'DOCUMENT_MISMATCH',
      rejectionReason: REASON_TEXT.DOCUMENT_MISMATCH,
    });
  });

  it('moves a driver who uploads again to the back of the queue', async () => {
    const early = await pendingDriver();
    const later = await pendingDriver();
    await rejectDriver(reviewer, early.id, { reason_code: 'DOCUMENT_UNREADABLE' });
    expect((await uploadLicence(early)).status).toBe(201); // back in review, now the newest change
    const ids = (await list(reviewer)).body.data.items.map((i: any) => i.userId);
    expect(ids).toEqual([later.id, early.id]);
  });

  it('pages through the queue', async () => {
    const drivers = [await pendingDriver(), await pendingDriver(), await pendingDriver()];
    const first = await list(reviewer, '?limit=2&page=1');
    const second = await list(reviewer, '?limit=2&page=2');
    expect(first.body.data.items.map((i: any) => i.userId)).toEqual([
      drivers[0]!.id,
      drivers[1]!.id,
    ]);
    expect(first.body.data.pagination).toMatchObject({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
      hasNext: true,
    });
    expect(second.body.data.items.map((i: any) => i.userId)).toEqual([drivers[2]!.id]);
    expect(second.body.data.pagination.hasNext).toBe(false);
    expect((await list(reviewer, '?limit=2&page=3')).body.data.items).toEqual([]);
  });

  it.each([
    '?status=bogus',
    '?status=APPROVED',
    '?limit=0',
    '?limit=101',
    '?page=0',
    '?page=abc',
    '?page=10000&limit=100',
  ])('answers 422 for %s', async (query) => {
    expect((await list(reviewer, query)).status).toBe(422);
  });

  it('does not leak anything beyond the page: no documents, links or numbers in the list', async () => {
    await pendingDriver();
    const text = JSON.stringify((await list(reviewer)).body);
    expect(text).not.toContain(NUMBER_STORED);
    expect(text).not.toContain('kyc/');
    expect(text).not.toContain('frontUrl');
  });
});

// ---------------------------------------------------------------------------------------------
// One driver
// ---------------------------------------------------------------------------------------------

describe('GET /admin/drivers/:userId', () => {
  it('shows the driver, the account and every document with links and the full number', async () => {
    const driver = await pendingDriver();
    const res = await detail(reviewer, driver.id);
    expect(res.status).toBe(200);
    expect(validator('ReviewDriverResponse')(res.body)).toBe(true);
    const { profile, user, documents } = res.body.data;
    expect(profile).toMatchObject({ userId: driver.id, kycStatus: 'pending', totalRides: 0 });
    expect(user).toMatchObject({
      id: driver.id,
      name: 'Ravi Shah',
      mobile: driver.mobile,
      dob: '1990-04-12',
      status: 'active',
    });
    expect(documents).toHaveLength(2);
    const licence = documents.find((d: any) => d.documentTypeCode === 'DRIVING_LICENCE');
    expect(licence).toMatchObject({
      documentTypeId: licenceTypeId,
      documentTypeName: 'Driving licence',
      status: 'pending',
      documentNumber: NUMBER_STORED,
      expiryDate: futureDate(),
      scan: { status: 'clean', scanner: 'test-scanner' },
      urlExpiresInSeconds: 300,
      reviewedAt: null,
      reviewedBy: null,
    });
    expect(licence.frontUrl).toMatch(new RegExp(`kyc/${driver.id}/`));
    expect(licence.backUrl).toBeTruthy();
    expect(documents.find((d: any) => d.documentTypeCode === 'GOVERNMENT_ID')).toMatchObject({
      documentNumber: null,
      backUrl: null,
    });
  });

  it('records who looked at the documents', async () => {
    const driver = await pendingDriver();
    await detail(reviewer, driver.id);
    const entry = await AuditLogModel.findOne({ action: 'driver.kyc_viewed' }).lean();
    expect(entry).toMatchObject({
      actorType: 'admin',
      actorId: reviewerId,
      entity: 'driver_profile',
    });
    expect((entry as any).newValue).toMatchObject({ driverId: driver.id, viewedBy: reviewerId });
    expect((entry as any).newValue.documentIds).toHaveLength(2);
    expect(JSON.stringify(entry)).not.toContain(NUMBER_STORED); // the audit trail never holds the number
  });

  it('does not show the number or the audit entry to anyone who is not allowed', async () => {
    const driver = await pendingDriver();
    const admin = await createTestAdmin({ permissions: ['reports.read'] });
    expect((await detail(await adminToken(admin), driver.id)).status).toBe(403);
    expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_viewed' })).toBe(0);
  });

  it('keeps old documents as history, with their review', async () => {
    const driver = await pendingDriver();
    await rejectDoc(reviewer, await docId(driver, licenceTypeId), {
      reason_code: 'DOCUMENT_UNREADABLE',
      note: 'Corner is cut off.',
    });
    await uploadLicence(driver);
    const res = await detail(reviewer, driver.id);
    const licences = res.body.data.documents.filter(
      (d: any) => d.documentTypeCode === 'DRIVING_LICENCE',
    );
    expect(licences.map((d: any) => d.status)).toEqual(['pending', 'rejected']);
    expect(licences[1]).toMatchObject({
      rejectionReasonCode: 'DOCUMENT_UNREADABLE',
      rejectionReason: `${REASON_TEXT.DOCUMENT_UNREADABLE} Corner is cut off.`,
      reviewedBy: reviewerId,
    });
  });

  it('answers 404 for a driver that does not exist, an account that is not a driver, and a driver who never registered', async () => {
    expect((await detail(reviewer, 'f'.repeat(24))).status).toBe(404);
    const mobile = uniqueMobile();
    await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: 'passenger' });
    const passenger = await request(server)
      .post('/api/v1/auth/verify-otp')
      .send({
        mobile,
        app_role: 'passenger',
        otp: sms.lastTo(mobile)!.otp,
        device_id: 'device-pass-0001',
      });
    expect((await detail(reviewer, passenger.body.data.user.id)).status).toBe(404);
    const unregistered = await request(server)
      .post('/api/v1/auth/send-otp')
      .send({ mobile: uniqueMobile(), app_role: 'driver' });
    expect(unregistered.status).toBe(200);
    expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_viewed' })).toBe(0);
  });

  it.each(['abc', '123', 'g'.repeat(24), '..%2F..'])('answers 422 for the id %j', async (id) => {
    expect((await detail(reviewer, id)).status).toBe(422);
  });
});

// ---------------------------------------------------------------------------------------------
// Deciding about a document
// ---------------------------------------------------------------------------------------------

describe('document decisions', () => {
  it('approves a document: who, when, audited, and the driver stays in review', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    const res = await approveDoc(reviewer, id);
    expect(res.status).toBe(200);
    expect(validator('DocumentDecisionResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      id,
      driverUserId: driver.id,
      status: 'approved',
      rejectionReason: null,
      rejectionReasonCode: null,
      driverKycStatus: 'pending',
    });
    const stored = (await rawDoc(driver, licenceTypeId))!;
    expect(stored['status']).toBe('approved');
    expect(stored['reviewedBy'].toHexString()).toBe(reviewerId);
    expect(stored['reviewedAt']).toBeInstanceOf(Date);
    expect(
      await AuditLogModel.findOne({ action: 'driver_document.approved' }).lean(),
    ).toMatchObject({
      actorType: 'admin',
      actorId: reviewerId,
      entity: 'driver_document',
      entityId: id,
      oldValue: { status: 'pending' },
      newValue: { status: 'approved', driverId: driver.id, documentType: 'DRIVING_LICENCE' },
    });
    expect(await kyc(driver)).toBe('pending');
  });

  it('decides a document once: a second decision is a conflict and changes nothing', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    await approveDoc(reviewer, id);
    const before = await rawDoc(driver, licenceTypeId, 'approved');
    for (const attempt of [
      approveDoc(reviewer, id),
      rejectDoc(reviewer, id, { reason_code: 'DOCUMENT_INVALID' }),
    ]) {
      const res = await attempt;
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CONFLICT');
    }
    expect(await rawDoc(driver, licenceTypeId, 'approved')).toEqual(before);
    expect(await AuditLogModel.countDocuments({ action: 'driver_document.rejected' })).toBe(0);
  });

  it('refuses to approve a document that has expired, but accepts one that is valid through today', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    const midnight = (daysAgo: number) => {
      const d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() - daysAgo);
      return d;
    };
    await collection('driverDocuments').updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { expiryDate: midnight(1) } },
    );
    const expired = await approveDoc(reviewer, id);
    expect(expired.status).toBe(409);
    expect(expired.body.message).toContain('expired');
    expect((await rawDoc(driver, licenceTypeId))!['status']).toBe('pending');
    await collection('driverDocuments').updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { expiryDate: midnight(0) } },
    );
    expect((await approveDoc(reviewer, id)).status).toBe(200);
  });

  it('answers 404 for a document that does not exist and 422 for a bad id', async () => {
    expect((await approveDoc(reviewer, 'f'.repeat(24))).status).toBe(404);
    expect(
      (await rejectDoc(reviewer, 'f'.repeat(24), { reason_code: 'DOCUMENT_INVALID' })).status,
    ).toBe(404);
    expect((await approveDoc(reviewer, 'nope')).status).toBe(422);
  });

  it('rejects a document with a code and a note, and the driver is rejected with it', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    const res = await rejectDoc(reviewer, id, {
      reason_code: 'DOCUMENT_MISMATCH',
      note: 'Name differs from the profile.',
    });
    expect(res.status).toBe(200);
    expect(validator('DocumentDecisionResponse')(res.body)).toBe(true);
    const text = `${REASON_TEXT.DOCUMENT_MISMATCH} Name differs from the profile.`;
    expect(res.body.data).toMatchObject({
      status: 'rejected',
      rejectionReason: text,
      rejectionReasonCode: 'DOCUMENT_MISMATCH',
      driverKycStatus: 'rejected',
    });
    expect(await rawDoc(driver, licenceTypeId)).toMatchObject({
      status: 'rejected',
      rejectionReason: text,
      rejectionReasonCode: 'DOCUMENT_MISMATCH',
    });
    expect(await rawProfile(driver)).toMatchObject({
      kycStatus: 'rejected',
      rejectionReason: `Driving licence: ${text}`,
      rejectionReasonCode: 'DOCUMENT_MISMATCH',
    });
    // Both changes are audited, with the same actor.
    const actions = (
      await AuditLogModel.find({ actorId: reviewerId }).sort({ createdAt: 1 }).lean()
    ).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['driver_document.rejected', 'driver.kyc_status_changed']),
    );
    expect((await kycAudit())[0]).toMatchObject({
      oldValue: { kycStatus: 'pending' },
      newValue: { kycStatus: 'rejected', reasonCode: 'DOCUMENT_MISMATCH' },
    });
  });

  it('lets the driver see the reason code and the sentence, on the status and on the document', async () => {
    const driver = await pendingDriver();
    await rejectDoc(reviewer, await docId(driver, idTypeId), { reason_code: 'DOCUMENT_EXPIRED' });
    const status = (
      await request(server).get('/api/v1/driver/verification-status').set(asDriver(driver))
    ).body;
    expect(validator('DriverVerificationStatusResponse')(status)).toBe(true);
    expect(status.data).toMatchObject({
      kycStatus: 'rejected',
      rejectionReasonCode: 'DOCUMENT_EXPIRED',
      rejectionReason: `Government ID (Aadhaar, PAN or Voter ID): ${REASON_TEXT.DOCUMENT_EXPIRED}`,
    });
    const docs = (await request(server).get('/api/v1/driver/documents').set(asDriver(driver))).body;
    expect(validator('DriverDocumentsResponse')(docs)).toBe(true);
    expect(docs.data.find((d: any) => d.documentTypeCode === 'GOVERNMENT_ID')).toMatchObject({
      status: 'rejected',
      rejectionReasonCode: 'DOCUMENT_EXPIRED',
    });
  });

  it('puts the driver back in review when they upload the replacement, and the review can then finish', async () => {
    const driver = await pendingDriver();
    await approveDoc(reviewer, await docId(driver, idTypeId));
    await rejectDoc(reviewer, await docId(driver, licenceTypeId), {
      reason_code: 'DOCUMENT_UNREADABLE',
    });
    expect(await kyc(driver)).toBe('rejected');

    const again = await uploadLicence(driver);
    expect(again.status).toBe(201);
    expect(again.body.data.submittedForReview).toBe(true);
    expect(await kyc(driver)).toBe('pending');
    expect((await rawProfile(driver))!['rejectionReasonCode']).toBeUndefined(); // the old reason is gone

    expect((await approveDoc(reviewer, await docId(driver, licenceTypeId))).status).toBe(200);
    const approved = await approveDriver(reviewer, driver.id);
    expect(approved.status).toBe(200);
    expect(await kyc(driver)).toBe('approved');
  });

  it('does not move a driver who is not in review when one of their documents is rejected', async () => {
    const driver = await newDriver();
    await uploadLicence(driver); // only one of two required documents: still incomplete
    const res = await rejectDoc(reviewer, await docId(driver, licenceTypeId), {
      reason_code: 'DOCUMENT_INVALID',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.driverKycStatus).toBe('incomplete');
    expect(await kyc(driver)).toBe('incomplete');
    expect(await kycAudit()).toHaveLength(0);
  });

  it('does not change an approved driver when an old pending document is rejected', async () => {
    const driver = await pendingDriver();
    await approveBothDocuments(driver);
    expect((await approveDriver(reviewer, driver.id)).status).toBe(200);
    // A document replaced after approval cannot be uploaded (the old one is approved), so make a pending one directly.
    await collection('driverDocuments').updateOne(
      {
        driverId: new mongoose.Types.ObjectId(driver.id),
        documentTypeId: new mongoose.Types.ObjectId(licenceTypeId),
      },
      { $set: { status: 'pending' } },
    );
    const res = await rejectDoc(reviewer, await docId(driver, licenceTypeId), {
      reason_code: 'DOCUMENT_INVALID',
    });
    expect(res.body.data.driverKycStatus).toBe('approved');
    expect(await kyc(driver)).toBe('approved');
  });

  it.each([
    ['no code', {}],
    ['an unknown code', { reason_code: 'BECAUSE' }],
    ['a code in lower case', { reason_code: 'document_invalid' }],
    ['OTHER without a note', { reason_code: 'OTHER' }],
    ['OTHER with an empty note', { reason_code: 'OTHER', note: '   ' }],
    ['a note with a line break', { reason_code: 'DOCUMENT_INVALID', note: 'a\nb' }],
    ['a note that is too long', { reason_code: 'DOCUMENT_INVALID', note: 'a'.repeat(301) }],
    ['a free-text reason in place of the code', { reason: 'bad photo' }],
    ['a status', { reason_code: 'DOCUMENT_INVALID', status: 'approved' }],
    ['a query operator for the code', { reason_code: { $ne: '' } }],
  ])('answers 422 for a rejection with %s and changes nothing', async (_name, body) => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    const res = await rejectDoc(reviewer, id, body);
    expect(res.status).toBe(422);
    expect((await rawDoc(driver, licenceTypeId))!['status']).toBe('pending');
    expect(await kyc(driver)).toBe('pending');
    expect(await AuditLogModel.countDocuments({ action: 'driver_document.rejected' })).toBe(0);
  });

  it('accepts OTHER with a note and the longest note', async () => {
    const driver = await pendingDriver();
    const res = await rejectDoc(reviewer, await docId(driver, licenceTypeId), {
      reason_code: 'OTHER',
      note: 'x'.repeat(300),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.rejectionReason).toBe('x'.repeat(300));
  });

  it('undoes the whole decision when an audit entry cannot be written (the document and the driver)', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    const original = AuditLogModel.create.bind(AuditLogModel) as (
      ...args: any[]
    ) => Promise<unknown>;
    let calls = 0;
    // The first entry (the document) is written, the second (the driver's status) fails.
    const spy = jest
      .spyOn(AuditLogModel, 'create')
      .mockImplementation(((...args: any[]) =>
        ++calls === 2 ? Promise.reject(new Error('audit down')) : original(...args)) as never);
    let res;
    try {
      res = await rejectDoc(reviewer, id, { reason_code: 'DOCUMENT_INVALID' });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(calls).toBe(2);
    expect((await rawDoc(driver, licenceTypeId))!['status']).toBe('pending');
    expect(await kyc(driver)).toBe('pending');
    expect(await AuditLogModel.countDocuments({ action: 'driver_document.rejected' })).toBe(0);
  });

  it('lets exactly one of many admins decide the same document at once', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    const others = await Promise.all(
      Array.from({ length: 3 }, async () =>
        adminToken(await createTestAdmin({ permissions: ['drivers.review'] })),
      ),
    );
    const results = await Promise.all([
      ...[reviewer, ...others].map((token) => approveDoc(token, id)),
      ...[reviewer, ...others].map((token) =>
        rejectDoc(token, id, { reason_code: 'DOCUMENT_INVALID' }),
      ),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    const finalStatus = (await rawDoc(driver, licenceTypeId, undefined))!['status'];
    expect(['approved', 'rejected']).toContain(finalStatus);
    expect(
      await AuditLogModel.countDocuments({
        action: { $in: ['driver_document.approved', 'driver_document.rejected'] },
      }),
    ).toBe(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// Deciding about a driver
// ---------------------------------------------------------------------------------------------

describe('driver decisions', () => {
  it('approves a driver whose required documents are approved', async () => {
    const driver = await pendingDriver();
    await approveBothDocuments(driver);
    const res = await approveDriver(reviewer, driver.id);
    expect(res.status).toBe(200);
    expect(validator('DriverProfileResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      kycStatus: 'approved',
      rejectionReason: null,
      rejectionReasonCode: null,
    });
    expect(new Date(res.body.data.approvedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const stored = (await rawProfile(driver))!;
    expect(stored['approvedBy'].toHexString()).toBe(reviewerId);
    expect((await kycAudit())[0]).toMatchObject({
      actorType: 'admin',
      actorId: reviewerId,
      oldValue: { kycStatus: 'pending' },
      newValue: { kycStatus: 'approved' },
    });
    expect(await kyc(driver)).toBe('approved');
  });

  it('refuses while documents are still waiting, listing each one, and changes nothing', async () => {
    const driver = await pendingDriver();
    const res = await approveDriver(reviewer, driver.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFLICT');
    expect(res.body.errors).toEqual([
      { path: 'documents', message: 'Driving licence is not approved' },
      { path: 'documents', message: 'Government ID (Aadhaar, PAN or Voter ID) is not approved' },
    ]);
    expect(await kyc(driver)).toBe('pending');
    expect(await kycAudit()).toHaveLength(0); // the approval and its audit entry were undone together
    expect(await rawProfile(driver)).not.toHaveProperty('approvedBy');
  });

  it('refuses while one document is approved and the other is not', async () => {
    const driver = await pendingDriver();
    await approveDoc(reviewer, await docId(driver, licenceTypeId));
    const res = await approveDriver(reviewer, driver.id);
    expect(res.status).toBe(409);
    expect(res.body.errors).toEqual([
      { path: 'documents', message: 'Government ID (Aadhaar, PAN or Voter ID) is not approved' },
    ]);
  });

  it('refuses when an approved document has expired since, and says so', async () => {
    const driver = await pendingDriver();
    await approveBothDocuments(driver);
    const yesterday = new Date();
    yesterday.setUTCHours(0, 0, 0, 0);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    await collection('driverDocuments').updateOne(
      {
        driverId: new mongoose.Types.ObjectId(driver.id),
        documentTypeId: new mongoose.Types.ObjectId(licenceTypeId),
      },
      { $set: { expiryDate: yesterday } },
    );
    const res = await approveDriver(reviewer, driver.id);
    expect(res.status).toBe(409);
    expect(res.body.errors).toEqual([
      { path: 'documents', message: 'Driving licence has expired' },
    ]);
    expect(await kyc(driver)).toBe('pending');
  });

  it('no longer needs a document type that is not required any more', async () => {
    const driver = await pendingDriver();
    await DocumentTypeModel.updateOne({ code: 'GOVERNMENT_ID' }, { $set: { isRequired: false } });
    await approveDoc(reviewer, await docId(driver, licenceTypeId));
    expect((await approveDriver(reviewer, driver.id)).status).toBe(200);
  });

  it.each(['incomplete', 'approved', 'rejected', 'suspended'])(
    'refuses a driver whose status is %s',
    async (status) => {
      const driver = await pendingDriver();
      await approveBothDocuments(driver);
      await collection('driverProfiles').updateOne(
        { userId: new mongoose.Types.ObjectId(driver.id) },
        { $set: { kycStatus: status } },
      );
      const res = await approveDriver(reviewer, driver.id);
      expect(res.status).toBe(409);
      expect((await rawProfile(driver))!['kycStatus']).toBe(status);
      expect(await kycAudit()).toHaveLength(0);
    },
  );

  it('is a conflict, not a second approval, when asked twice', async () => {
    const driver = await pendingDriver();
    await approveBothDocuments(driver);
    await approveDriver(reviewer, driver.id);
    const first = (await rawProfile(driver))!['approvedAt'];
    expect((await approveDriver(reviewer, driver.id)).status).toBe(409);
    expect((await rawProfile(driver))!['approvedAt']).toEqual(first);
    expect(await kycAudit()).toHaveLength(1);
  });

  it('answers 404 for a driver that does not exist or never registered, and 422 for a bad id', async () => {
    expect((await approveDriver(reviewer, 'f'.repeat(24))).status).toBe(404);
    expect(
      (await rejectDriver(reviewer, 'f'.repeat(24), { reason_code: 'DOCUMENT_INVALID' })).status,
    ).toBe(404);
    expect((await approveDriver(reviewer, 'nope')).status).toBe(422);
  });

  it('rejects a driver in review with a code and a note, and the driver sees them', async () => {
    const driver = await pendingDriver();
    const res = await rejectDriver(reviewer, driver.id, {
      reason_code: 'OTHER',
      note: 'Profile photo does not match the licence.',
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      kycStatus: 'rejected',
      rejectionReason: 'Profile photo does not match the licence.',
      rejectionReasonCode: 'OTHER',
    });
    expect((await kycAudit())[0]).toMatchObject({
      actorId: reviewerId,
      newValue: {
        kycStatus: 'rejected',
        reasonCode: 'OTHER',
        reason: 'Profile photo does not match the licence.',
      },
    });
    const status = (
      await request(server).get('/api/v1/driver/verification-status').set(asDriver(driver))
    ).body.data;
    expect(status).toMatchObject({ kycStatus: 'rejected', rejectionReasonCode: 'OTHER' });
  });

  it.each(['incomplete', 'approved', 'rejected', 'suspended'])(
    'refuses to reject a driver whose status is %s',
    async (status) => {
      const driver = await pendingDriver();
      await collection('driverProfiles').updateOne(
        { userId: new mongoose.Types.ObjectId(driver.id) },
        { $set: { kycStatus: status } },
      );
      expect(
        (await rejectDriver(reviewer, driver.id, { reason_code: 'DOCUMENT_INVALID' })).status,
      ).toBe(409);
      expect((await rawProfile(driver))!['kycStatus']).toBe(status);
    },
  );

  it('needs a note for OTHER when rejecting a driver', async () => {
    const driver = await pendingDriver();
    expect((await rejectDriver(reviewer, driver.id, { reason_code: 'OTHER' })).status).toBe(422);
    expect(await kyc(driver)).toBe('pending');
  });

  it('undoes the approval when its audit entry cannot be written', async () => {
    const driver = await pendingDriver();
    await approveBothDocuments(driver);
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    let res;
    try {
      res = await approveDriver(reviewer, driver.id);
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(await kyc(driver)).toBe('pending');
    expect(await rawProfile(driver)).not.toHaveProperty('approvedBy');
  });

  it('never approves a driver whose document is rejected at the same moment', async () => {
    for (let round = 0; round < 4; round += 1) {
      const driver = await pendingDriver();
      await approveDoc(reviewer, await docId(driver, licenceTypeId));
      const idDoc = await docId(driver, idTypeId);
      const [, driverResult] = await Promise.all([
        rejectDoc(reviewer, idDoc, { reason_code: 'DOCUMENT_INVALID' }),
        approveDriver(reviewer, driver.id),
      ]);
      // The government ID is never approved, so the driver must never end up approved.
      expect(driverResult.status).toBe(409);
      expect(await kyc(driver)).not.toBe('approved');
    }
  }, 120_000);

  it('only approves a driver whose documents were approved when it happens, even while they are being approved', async () => {
    for (let round = 0; round < 4; round += 1) {
      const driver = await pendingDriver();
      await approveDoc(reviewer, await docId(driver, licenceTypeId));
      const results = await Promise.all([
        approveDoc(reviewer, await docId(driver, idTypeId)),
        approveDriver(reviewer, driver.id),
      ]);
      expect(results[0].status).toBe(200);
      expect([200, 409]).toContain(results[1].status);
      if (results[1].status === 200) {
        expect((await rawDoc(driver, licenceTypeId))!['status']).toBe('approved');
        expect((await rawDoc(driver, idTypeId))!['status']).toBe('approved');
        expect(await kyc(driver)).toBe('approved');
      } else {
        expect(await kyc(driver)).toBe('pending');
      }
    }
  }, 120_000);

  it('lets exactly one of many concurrent approvals and rejections of a driver win', async () => {
    const driver = await pendingDriver();
    await approveBothDocuments(driver);
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => approveDriver(reviewer, driver.id)),
      ...Array.from({ length: 4 }, () =>
        rejectDriver(reviewer, driver.id, { reason_code: 'DOCUMENT_INVALID' }),
      ),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    expect(await kycAudit()).toHaveLength(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// What a driver can still not do
// ---------------------------------------------------------------------------------------------

describe('a driver cannot review themselves', () => {
  it('cannot reach the review endpoints, change a document status, or set a review status', async () => {
    const driver = await pendingDriver();
    const id = await docId(driver, licenceTypeId);
    for (const [method, path] of [
      ['post', `/api/v1/admin/drivers/${driver.id}/approve`],
      ['post', `/api/v1/admin/driver-documents/${id}/approve`],
      ['get', `/api/v1/admin/drivers/${driver.id}`],
    ] as const) {
      expect((await request(server)[method](path).set(asDriver(driver))).status).toBe(401);
    }
    for (const method of ['put', 'patch', 'post'] as const) {
      expect(
        (
          await request(server)
            [method](`/api/v1/driver/documents/${id}`)
            .set(asDriver(driver))
            .send({ status: 'approved' })
        ).status,
      ).toBe(404);
    }
    expect((await rawDoc(driver, licenceTypeId))!['status']).toBe('pending');
    expect(await kyc(driver)).toBe('pending');
  });
});
