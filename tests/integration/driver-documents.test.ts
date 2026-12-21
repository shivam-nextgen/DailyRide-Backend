/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import { createHash, randomBytes } from 'node:crypto';
import { jest } from '@jest/globals';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { runWithActor, systemActor, type Actor } from '../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { DocumentTypeModel, DriverDocumentModel } from '../../src/modules/driver/document.model.js';
import { seedDocumentTypes } from '../../src/modules/driver/document.seed.js';
import { MAX_DOCUMENT_BYTES } from '../../src/modules/driver/document.service.js';
import { createDriverService } from '../../src/modules/driver/driver.service.js';
import type { MalwareScanner, ScanVerdict } from '../../src/services/malware-scan.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import { FakeObjectStorage } from '../../src/services/storage/fake-storage.js';
import { StorageError, type PutObjectInput } from '../../src/services/storage/object-storage.js';
import { decryptField, parseDataKey } from '../../src/utils/field-encryption.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c07:${randomBytes(4).toString('hex')}:`;
const collection = (name: string) => mongoose.connection.db!.collection(name);
const device = () => `device-${randomBytes(6).toString('hex')}`;
const ADMIN: Actor = { type: 'admin', id: '507f1f77bcf86cd799439011' };
const ENV = buildTestEnv();
const KEY = parseDataKey(ENV.DATA_ENCRYPTION_KEY);

const ajv = new Ajv2020({ strict: false, allErrors: true });
const openApi = loadOpenApiFile() as any;
const validator = (name: string) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

// Files: only the first bytes matter, because the server reads those to find the real type.
const jpeg = (size = 2048) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(size - 4)]);
const png = (size = 2048) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    randomBytes(size - 8),
  ]);
const webp = (size = 2048) =>
  Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from('WEBP'),
    randomBytes(size - 12),
  ]);

let sms: FakeSmsProvider;
let storage: FakeObjectStorage;
let scanner: MalwareScanner;
let server: ReturnType<typeof createTestApp>;
let licenceTypeId: string;
let idTypeId: string;

function buildApp(env: Record<string, string> = {}) {
  return createTestApp({
    env: {
      OTP_RESEND_SECONDS: '0',
      OTP_SEND_LIMIT_PER_HOUR: '100',
      AUTH_IP_LIMIT_PER_MINUTE: '1000',
      ...env,
    },
    smsProvider: sms,
    objectStorage: storage,
    malwareScanner: scanner,
    rateLimiter: new RedisRateLimiter(
      () => getRedis(),
      `${PREFIX}rl:${randomBytes(3).toString('hex')}:`,
    ),
  });
}

beforeAll(async () => {
  await connectRedis(ENV);
  await applyIndexMigrations(mongoose.connection.db!);
}, 120_000);

beforeEach(async () => {
  sms = new FakeSmsProvider();
  storage = new FakeObjectStorage();
  scanner = { name: 'test-scanner', scan: () => Promise.resolve({ status: 'clean' }) };
  server = buildApp();
  await seedDocumentTypes();
  const types = (await DocumentTypeModel.find().lean()) as any[];
  licenceTypeId = types.find((t) => t.code === 'DRIVING_LICENCE')._id.toHexString();
  idTypeId = types.find((t) => t.code === 'GOVERNMENT_ID')._id.toHexString();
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

interface Person {
  mobile: string;
  id: string;
  accessToken: string;
}

async function signUp(role: 'driver' | 'passenger' = 'driver'): Promise<Person> {
  const mobile = uniqueMobile();
  await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: role });
  const res = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ mobile, app_role: role, otp: sms.lastTo(mobile)!.otp, device_id: device() });
  expect(res.status).toBe(200);
  return { mobile, id: res.body.data.user.id, accessToken: res.body.data.accessToken };
}

const auth = (p: Person) => ({ Authorization: `Bearer ${p.accessToken}` });

/** A driver who has registered and can upload. */
async function registeredDriver(): Promise<Person> {
  const person = await signUp('driver');
  await request(server)
    .put('/api/v1/users/me')
    .set(auth(person))
    .send({ name: 'Ravi Shah', dob: '1990-04-12' });
  expect((await request(server).post('/api/v1/driver/register').set(auth(person))).status).toBe(
    201,
  );
  return person;
}

const futureDate = (years = 5) => `${String(new Date().getUTCFullYear() + years)}-06-15`;

interface UploadOptions {
  typeId?: string;
  front?: Buffer | null;
  back?: Buffer | null;
  frontName?: string;
  frontType?: string;
  number?: string | null;
  expiry?: string | null;
  fields?: Record<string, string>;
  extraFiles?: Record<string, Buffer>;
}

/** Uploads a driving licence unless told otherwise. */
function upload(person: Person, options: UploadOptions = {}) {
  const typeId = options.typeId ?? licenceTypeId;
  const isLicence = typeId === licenceTypeId;
  let req = request(server).post('/api/v1/driver/documents').set(auth(person));
  req = req.field('document_type_id', typeId);
  const number =
    options.number === undefined ? (isLicence ? 'GJ05 20110012345' : null) : options.number;
  const expiry = options.expiry === undefined ? (isLicence ? futureDate() : null) : options.expiry;
  if (number) req = req.field('document_number', number);
  if (expiry) req = req.field('expiry_date', expiry);
  for (const [name, value] of Object.entries(options.fields ?? {})) req = req.field(name, value);
  const front = options.front === undefined ? jpeg() : options.front;
  if (front) {
    req = req.attach('file_front', front, {
      filename: options.frontName ?? 'front.jpg',
      contentType: options.frontType ?? 'image/jpeg',
    });
  }
  if (options.back)
    req = req.attach('file_back', options.back, {
      filename: 'back.jpg',
      contentType: 'image/jpeg',
    });
  for (const [name, buffer] of Object.entries(options.extraFiles ?? {})) {
    req = req.attach(name, buffer, { filename: 'x.jpg', contentType: 'image/jpeg' });
  }
  return req;
}

const uploadId = (person: Person) => upload(person, { typeId: idTypeId });
const listDocs = (p: Person) => request(server).get('/api/v1/driver/documents').set(auth(p));
const rawDocs = (p: Person) =>
  collection('driverDocuments')
    .find({ driverId: new mongoose.Types.ObjectId(p.id) })
    .toArray();
const kycStatus = async (p: Person) =>
  (await request(server).get('/api/v1/driver/verification-status').set(auth(p))).body.data
    .kycStatus;
const driverService = createDriverService();
const transition = (p: Person, to: any, reason?: string, actor: Actor = ADMIN) =>
  runWithActor(actor, () => driverService.transitionKycStatus({ userId: p.id, to, reason }));
const setKyc = (p: Person, kycStatus: string) =>
  collection('driverProfiles').updateOne(
    { userId: new mongoose.Types.ObjectId(p.id) },
    { $set: { kycStatus } },
  );

// ---------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------

describe('who can use the document endpoints', () => {
  const endpoints = [
    ['get', '/api/v1/driver/document-types'],
    ['get', '/api/v1/driver/documents'],
    ['post', '/api/v1/driver/documents'],
  ] as const;

  it.each(endpoints)('%s %s needs a valid access token', async (method, path) => {
    expect((await request(server)[method](path)).status).toBe(401);
    expect(
      (await request(server)[method](path).set({ Authorization: 'Bearer nonsense' })).status,
    ).toBe(401);
  });

  it.each(endpoints)('%s %s is refused for a passenger', async (method, path) => {
    const passenger = await signUp('passenger');
    const res = await request(server)[method](path).set(auth(passenger));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('answers an anonymous or passenger upload with 401 or 403 and keeps nothing, however large the file', async () => {
    // A real HTTP client, because it keeps sending the body while the server answers. This is what an app does
    // with an expired token: it must see the 401 (to refresh the token), not a broken connection.
    const listening = server.listen(0, '127.0.0.1');
    await new Promise((resolve) => listening.once('listening', resolve));
    const url = `http://127.0.0.1:${String((listening.address() as { port: number }).port)}/api/v1/driver/documents`;
    const form = () => {
      const body = new FormData();
      body.append('document_type_id', licenceTypeId);
      body.append(
        'file_front',
        new Blob([jpeg(MAX_DOCUMENT_BYTES)], { type: 'image/jpeg' }),
        'a.jpg',
      );
      return body;
    };
    try {
      const anonymous = await fetch(url, { method: 'POST', body: form() });
      expect(anonymous.status).toBe(401);
      const passenger = await signUp('passenger');
      const refused = await fetch(url, {
        method: 'POST',
        body: form(),
        headers: { Authorization: `Bearer ${passenger.accessToken}` },
      });
      expect(refused.status).toBe(403);
      expect(storage.keys()).toEqual([]);
    } finally {
      listening.closeAllConnections();
      await new Promise((resolve) => listening.close(resolve));
    }
  });
  it.each(endpoints)(
    '%s %s answers 404 to a driver who has not registered',
    async (method, path) => {
      const driver = await signUp('driver');
      let req = request(server)[method](path).set(auth(driver));
      if (method === 'post') {
        req = req
          .field('document_type_id', licenceTypeId)
          .attach('file_front', jpeg(), { filename: 'a.jpg', contentType: 'image/jpeg' });
      }
      const res = await req;
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
    },
  );
  it('refuses a request that announces more than any valid upload can hold', async () => {
    const driver = await registeredDriver();
    const body = randomBytes(2 * MAX_DOCUMENT_BYTES + 200 * 1024);
    const outcome = await upload(driver, { front: body })
      .then((res) => res.status)
      .catch((error: { code?: string }) => error.code); // the server may close the connection while the body is still being sent
    expect([413, 'ECONNRESET', 'EPIPE']).toContain(outcome);
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('refuses a blocked driver', async () => {
    const driver = await registeredDriver();
    await collection('users').updateOne(
      { _id: new mongoose.Types.ObjectId(driver.id) },
      { $set: { status: 'blocked' } },
    );
    expect((await upload(driver)).status).toBe(403);
    expect((await listDocs(driver)).status).toBe(403);
    expect(storage.keys()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Document types
// ---------------------------------------------------------------------------------------------

describe('GET /driver/document-types', () => {
  it('lists the active driver types in display order, matching the contract', async () => {
    const driver = await registeredDriver();
    const res = await request(server).get('/api/v1/driver/document-types').set(auth(driver));
    expect(res.status).toBe(200);
    expect(validator('DocumentTypesResponse')(res.body)).toBe(true);
    expect(res.body.data.map((t: any) => t.code)).toEqual(['DRIVING_LICENCE', 'GOVERNMENT_ID']);
    expect(res.body.data[0]).toMatchObject({
      id: licenceTypeId,
      isRequired: true,
      hasExpiry: true,
      hasNumber: true,
    });
    expect(res.body.data[1]).toMatchObject({
      isRequired: true,
      hasExpiry: false,
      hasNumber: false,
    });
  });

  it('hides inactive types and vehicle types', async () => {
    const driver = await registeredDriver();
    await DocumentTypeModel.updateOne({ code: 'GOVERNMENT_ID' }, { $set: { isActive: false } });
    await DocumentTypeModel.create({
      code: 'VEHICLE_RC',
      name: 'RC',
      appliesTo: 'vehicle',
      isRequired: true,
    });
    const res = await request(server).get('/api/v1/driver/document-types').set(auth(driver));
    expect(res.body.data.map((t: any) => t.code)).toEqual(['DRIVING_LICENCE']);
  });

  it('is seeded once: running the seed again changes nothing, not even an admin edit', async () => {
    await DocumentTypeModel.updateOne(
      { code: 'DRIVING_LICENCE' },
      { $set: { name: 'Licence (edited)', isRequired: false } },
    );
    const second = await seedDocumentTypes();
    expect(second).toEqual({ created: [], existing: ['DRIVING_LICENCE', 'GOVERNMENT_ID'] });
    expect(await DocumentTypeModel.countDocuments()).toBe(2);
    expect(await DocumentTypeModel.findOne({ code: 'DRIVING_LICENCE' }).lean()).toMatchObject({
      name: 'Licence (edited)',
      isRequired: false,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------------------------

describe('POST /driver/documents: a good upload', () => {
  it('stores the files privately, the record as pending, and answers with the contract', async () => {
    const driver = await registeredDriver();
    const front = jpeg(4096);
    const back = png(3000);
    const res = await upload(driver, { front, back });
    expect(res.status).toBe(201);
    expect(validator('UploadDriverDocumentResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      documentTypeCode: 'DRIVING_LICENCE',
      documentTypeId: licenceTypeId,
      status: 'pending',
      rejectionReason: null,
      rejectionReasonCode: null,
      documentNumberMasked: '****2345',
      expiryDate: futureDate(),
      reviewedAt: null,
      submittedForReview: false,
    });

    const [doc] = await rawDocs(driver);
    expect(doc).toMatchObject({
      status: 'pending',
      scan: { status: 'clean', scanner: 'test-scanner' },
    });
    expect(doc!['driverId'].toHexString()).toBe(driver.id);
    expect(doc!['expiryDate']).toEqual(new Date(`${futureDate()}T00:00:00.000Z`));

    // Both files are in the private storage under server-made names, with the type found from the bytes.
    expect(storage.keys()).toHaveLength(2);
    const frontKey = doc!['fileFront'].key as string;
    const backKey = doc!['fileBack'].key as string;
    expect(frontKey).toMatch(new RegExp(`^kyc/${driver.id}/[0-9a-f-]{36}\\.jpg$`));
    expect(backKey).toMatch(new RegExp(`^kyc/${driver.id}/[0-9a-f-]{36}\\.png$`));
    expect(storage.read(frontKey)).toMatchObject({ contentType: 'image/jpeg' });
    expect(storage.read(frontKey)!.body.equals(front)).toBe(true);
    expect(storage.read(backKey)!.body.equals(back)).toBe(true);
    expect(doc!['fileFront']).toMatchObject({
      contentType: 'image/jpeg',
      sizeBytes: front.length,
      sha256: createHash('sha256').update(front).digest('hex'),
    });
  });

  it('keeps the document number encrypted, bound to the driver, and never returns it', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { number: 'gj05-2011-0012345' });
    expect(res.status).toBe(201);
    const stored = (await DriverDocumentModel.findOne({ driverId: driver.id })
      .select('+documentNumberEncrypted')
      .lean()) as any;
    expect(stored.documentNumberEncrypted).toMatch(/^v1:/);
    expect(JSON.stringify(stored)).not.toContain('GJ0520110012345');
    expect(
      decryptField(
        KEY,
        stored.documentNumberEncrypted,
        `driverDocuments.documentNumber:${driver.id}`,
      ),
    ).toBe('GJ0520110012345');
    expect(stored.documentNumberLast4).toBe('2345');
    // It does not come back through the API, nor through an ordinary query.
    expect(JSON.stringify(res.body)).not.toContain('GJ0520110012345');
    expect(JSON.stringify((await listDocs(driver)).body)).not.toContain('GJ0520110012345');
    expect(await DriverDocumentModel.findOne({ driverId: driver.id }).lean()).not.toHaveProperty(
      'documentNumberEncrypted',
    );
    // Moved to another driver's record, it cannot be read.
    expect(() =>
      decryptField(
        KEY,
        stored.documentNumberEncrypted,
        `driverDocuments.documentNumber:${randomBytes(12).toString('hex')}`,
      ),
    ).toThrow();
  });

  it('accepts a government ID without number or expiry, and a WebP', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { typeId: idTypeId, front: webp() });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      documentTypeCode: 'GOVERNMENT_ID',
      expiryDate: null,
      documentNumberMasked: null,
      backUrl: null,
    });
    expect((await rawDocs(driver))[0]!['fileFront'].contentType).toBe('image/webp');
  });

  it('gives a download link that works for a short time only', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { back: jpeg() });
    const doc = res.body.data;
    expect(doc.urlExpiresInSeconds).toBe(300);
    const url = new URL(doc.frontUrl);
    expect(Number(url.searchParams.get('expires'))).toBeGreaterThan(Date.now() / 1000);
    expect(Number(url.searchParams.get('expires'))).toBeLessThanOrEqual(Date.now() / 1000 + 301);
    expect(url.searchParams.get('signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.backUrl).toBeTruthy();
    expect(doc.frontUrl).not.toBe(doc.backUrl);
  });
});

describe('POST /driver/documents: what is checked about the files', () => {
  it('trusts the bytes, not the declared type or the file name', async () => {
    const driver = await registeredDriver();
    const html = Buffer.from(
      '<html><script>alert(document.cookie)</script></html>'.padEnd(2048, ' '),
    );
    const fake = await upload(driver, {
      front: html,
      frontName: 'licence.jpg',
      frontType: 'image/jpeg',
    });
    expect(fake.status).toBe(422);
    expect(fake.body.errors).toEqual([
      { path: 'file_front', message: 'Only JPEG, PNG or WebP images are accepted' },
    ]);

    // A real image that claims to be something else is stored as what it really is.
    const honest = await upload(driver, {
      front: png(),
      frontName: 'x.txt',
      frontType: 'text/plain',
    });
    expect(honest.status).toBe(201);
    expect((await rawDocs(driver))[0]!['fileFront'].contentType).toBe('image/png');
  });

  it.each([
    ['a PDF', Buffer.from('%PDF-1.7\n'.padEnd(2048, 'x'))],
    ['a script', Buffer.from('#!/bin/sh\nrm -rf /\n'.padEnd(2048, ' '))],
    ['an executable', Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), randomBytes(2048)])],
    [
      'an SVG',
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'.padEnd(2048, ' '),
      ),
    ],
    ['a GIF', Buffer.from('GIF89a'.padEnd(2048, 'x'))],
    ['a zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(2048)])],
    ['random bytes', Buffer.alloc(2048, 0)],
  ])('refuses %s even when it is called a JPEG', async (_name, body) => {
    const driver = await registeredDriver();
    const res = await upload(driver, {
      front: body,
      frontName: 'photo.jpg',
      frontType: 'image/jpeg',
    });
    expect(res.status).toBe(422);
    expect(await rawDocs(driver)).toEqual([]);
    expect(storage.keys()).toEqual([]);
  });

  it('checks the back file the same way, and stores nothing when it fails', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, {
      front: jpeg(),
      back: Buffer.from('%PDF-1.7'.padEnd(2048, 'x')),
    });
    expect(res.status).toBe(422);
    expect(res.body.errors[0].path).toBe('file_back');
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('never uses the name the client gave the file', async () => {
    const driver = await registeredDriver();
    for (const name of [
      '../../etc/passwd',
      'evil.php.jpg',
      'a b;c.jpg',
      '..\\..\\x.jpg',
      'x'.repeat(300) + '.jpg',
    ]) {
      const res = await upload(driver, { front: jpeg(), frontName: name, typeId: idTypeId });
      expect([201, 409]).toContain(res.status);
    }
    for (const key of storage.keys()) {
      expect(key).toMatch(new RegExp(`^kyc/${driver.id}/[0-9a-f-]{36}\\.jpg$`));
    }
  });

  it('accepts a file of exactly the largest size and refuses one byte more with 413', async () => {
    const driver = await registeredDriver();
    const exact = await upload(driver, { typeId: idTypeId, front: jpeg(MAX_DOCUMENT_BYTES) });
    expect(exact.status).toBe(201);
    expect((await rawDocs(driver))[0]!['fileFront'].sizeBytes).toBe(MAX_DOCUMENT_BYTES);

    const other = await registeredDriver();
    const tooBig = await upload(other, { typeId: idTypeId, front: jpeg(MAX_DOCUMENT_BYTES + 1) });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.code).toBe('PAYLOAD_TOO_LARGE');
    expect(await rawDocs(other)).toEqual([]);
    expect(storage.keys()).toHaveLength(1); // only the first driver's file
  });

  it('refuses a too large back file, and a too large file with nothing stored', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { front: jpeg(), back: jpeg(MAX_DOCUMENT_BYTES + 10) });
    expect(res.status).toBe(413);
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('refuses an empty file', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { front: Buffer.alloc(0) });
    expect(res.status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });
});

describe('POST /driver/documents: what is checked about the request', () => {
  it('needs multipart form data', async () => {
    const driver = await registeredDriver();
    const res = await request(server)
      .post('/api/v1/driver/documents')
      .set(auth(driver))
      .send({ document_type_id: licenceTypeId });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('needs the front of the document', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { front: null });
    expect(res.status).toBe(422);
    expect(res.body.errors[0].path).toBe('file_front');
  });

  it('refuses a file under any other name, and a back file without a front', async () => {
    const driver = await registeredDriver();
    const other = await upload(driver, { extraFiles: { file_other: jpeg() } });
    expect(other.status).toBe(422);
    const photo = await upload(driver, { extraFiles: { photo: jpeg() } });
    expect(photo.status).toBe(422);
    const onlyBack = await upload(driver, { front: null, back: jpeg() });
    expect(onlyBack.status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });

  it('refuses two files under the same field name', async () => {
    const driver = await registeredDriver();
    const res = await upload(driver, { extraFiles: {} }).attach('file_front', jpeg(), {
      filename: 'b.jpg',
      contentType: 'image/jpeg',
    });
    expect(res.status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });

  it.each([
    ['driver id', { driver_id: '0'.repeat(24) }],
    ['status', { status: 'approved' }],
    ['reviewer', { reviewedBy: '0'.repeat(24) }],
    ['storage key', { key: 'kyc/other/x.jpg' }],
    ['scan result', { scan: 'clean' }],
  ])('refuses a text field that tries to set the %s', async (_name, fields) => {
    const driver = await registeredDriver();
    const res = await upload(driver, { fields });
    expect(res.status).toBe(422);
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it.each([
    ['missing', undefined],
    ['not an id', 'not-an-id'],
    ['an unknown id', 'f'.repeat(24)],
  ])('refuses a document type that is %s', async (_name, id) => {
    const driver = await registeredDriver();
    let req = request(server)
      .post('/api/v1/driver/documents')
      .set(auth(driver))
      .attach('file_front', jpeg(), { filename: 'a.jpg', contentType: 'image/jpeg' });
    if (id) req = req.field('document_type_id', id);
    const res = await req;
    expect(res.status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });

  it('refuses an inactive type and a vehicle type', async () => {
    const driver = await registeredDriver();
    await DocumentTypeModel.updateOne({ code: 'GOVERNMENT_ID' }, { $set: { isActive: false } });
    expect((await uploadId(driver)).status).toBe(422);
    const vehicle = await DocumentTypeModel.create({
      code: 'VEHICLE_RC',
      name: 'RC',
      appliesTo: 'vehicle',
      isRequired: true,
    });
    expect(
      (await upload(driver, { typeId: vehicle._id.toHexString(), number: null, expiry: null }))
        .status,
    ).toBe(422);
    expect(storage.keys()).toEqual([]);
  });

  it.each([
    ['a licence without an expiry date', { expiry: null }, 'expiry_date'],
    ['a licence without a number', { number: null }, 'document_number'],
    ['a licence that is already expired', { expiry: '2020-01-01' }, 'expiry_date'],
    ['a licence expiring today', { expiry: new Date().toISOString().slice(0, 10) }, 'expiry_date'],
    ['a licence with a date that is not real', { expiry: '2031-02-30' }, 'expiry_date'],
    ['a licence with a date in another format', { expiry: '15/06/2031' }, 'expiry_date'],
    ['a licence valid for centuries', { expiry: '2999-01-01' }, 'expiry_date'],
    ['a licence with a short number', { number: 'AB1' }, 'document_number'],
    ['a licence with symbols in the number', { number: 'GJ05<script>' }, 'document_number'],
  ])('refuses %s', async (_name, options, path) => {
    const driver = await registeredDriver();
    const res = await upload(driver, options);
    expect(res.status).toBe(422);
    expect(res.body.errors.map((e: any) => e.path)).toContain(path);
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('refuses an expiry date or a number for a type that has none', async () => {
    const driver = await registeredDriver();
    expect((await upload(driver, { typeId: idTypeId, expiry: futureDate() })).status).toBe(422);
    expect((await upload(driver, { typeId: idTypeId, number: 'ABCD1234' })).status).toBe(422);
    expect(storage.keys()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Malware scan and storage failures
// ---------------------------------------------------------------------------------------------

describe('POST /driver/documents: the malware check and the storage', () => {
  it('stores nothing when the scanner finds malware, and says only that the file was refused', async () => {
    scanner = {
      name: 'av',
      scan: () => Promise.resolve({ status: 'infected', signature: 'Eicar-Test-Signature' }),
    };
    server = buildApp();
    const driver = await registeredDriver();
    const res = await upload(driver, { back: jpeg() });
    expect(res.status).toBe(422);
    expect(res.body.errors[0].message).toBe('The file was rejected by the security check');
    expect(JSON.stringify(res.body)).not.toContain('Eicar');
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('checks the back file too: an infected back file stores nothing', async () => {
    const calls: Buffer[] = [];
    scanner = {
      name: 'av',
      scan: ({ body }) => {
        calls.push(body);
        return Promise.resolve(
          calls.length === 2 ? { status: 'infected', signature: 'X' } : { status: 'clean' },
        );
      },
    };
    server = buildApp();
    const driver = await registeredDriver();
    const res = await upload(driver, { back: jpeg() });
    expect(res.status).toBe(422);
    expect(res.body.errors[0].path).toBe('file_back');
    expect(calls).toHaveLength(2);
    expect(storage.keys()).toEqual([]);
  });

  it('refuses with 503 and stores nothing when the scanner fails (it never lets a file through unchecked)', async () => {
    scanner = { name: 'av', scan: () => Promise.reject(new Error('scanner down')) };
    server = buildApp();
    const driver = await registeredDriver();
    const res = await upload(driver);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(JSON.stringify(res.body)).not.toContain('scanner down');
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('records that no scan happened when no scanner is configured', async () => {
    scanner = { name: 'none', scan: () => Promise.resolve({ status: 'skipped' } as ScanVerdict) };
    server = buildApp();
    const driver = await registeredDriver();
    expect((await upload(driver)).status).toBe(201);
    expect((await rawDocs(driver))[0]!['scan']).toMatchObject({
      status: 'skipped',
      scanner: 'none',
    });
  });

  it('gives the scanner the real type and the whole file', async () => {
    const seen: { contentType: string; size: number }[] = [];
    scanner = {
      name: 'av',
      scan: ({ body, contentType }) => {
        seen.push({ contentType, size: body.length });
        return Promise.resolve({ status: 'clean' });
      },
    };
    server = buildApp();
    const driver = await registeredDriver();
    await upload(driver, { front: png(5000), frontType: 'application/octet-stream' });
    expect(seen).toEqual([{ contentType: 'image/png', size: 5000 }]);
  });

  it('removes the files already stored when a later step of the upload fails', async () => {
    const failing = new FakeObjectStorage();
    let puts = 0;
    const original = failing.put.bind(failing);
    failing.put = (input: PutObjectInput) => {
      puts += 1;
      return puts === 2 ? Promise.reject(new StorageError('storage down')) : original(input);
    };
    storage = failing;
    server = buildApp();
    const driver = await registeredDriver();
    const res = await upload(driver, { back: jpeg() });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    expect(failing.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('removes the stored files when the record cannot be saved', async () => {
    const driver = await registeredDriver();
    const spy = jest
      .spyOn(DriverDocumentModel, 'create')
      .mockRejectedValueOnce(new Error('database down'));
    let res;
    try {
      res = await upload(driver, { back: jpeg() });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(storage.keys()).toEqual([]);
    expect(await rawDocs(driver)).toEqual([]);
  });

  it('still succeeds when an old file cannot be removed after a replacement', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    const deleteSpy = jest
      .spyOn(storage, 'delete')
      .mockRejectedValue(new StorageError('cannot delete'));
    let res;
    try {
      res = await upload(driver);
    } finally {
      deleteSpy.mockRestore();
    }
    expect(res.status).toBe(201);
    expect(await DriverDocumentModel.countDocuments({ driverId: driver.id })).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Replacing, history and approved documents
// ---------------------------------------------------------------------------------------------

describe('replacing and re-uploading', () => {
  it('replaces a document that is still pending, and removes the old files', async () => {
    const driver = await registeredDriver();
    const first = await upload(driver, { back: jpeg() });
    const firstKeys = storage.keys();
    expect(firstKeys).toHaveLength(2);
    const second = await upload(driver);
    expect(second.status).toBe(201);
    expect(second.body.data.id).not.toBe(first.body.data.id);

    const docs = await rawDocs(driver);
    expect(docs).toHaveLength(1);
    expect(docs[0]!['_id'].toHexString()).toBe(second.body.data.id);
    expect(storage.keys()).toHaveLength(1);
    expect(storage.keys()).toEqual([docs[0]!['fileFront'].key]);
    for (const key of firstKeys) expect(storage.read(key)).toBeUndefined();
  });

  it('does not replace an approved document', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    await collection('driverDocuments').updateOne(
      { driverId: new mongoose.Types.ObjectId(driver.id) },
      { $set: { status: 'approved' } },
    );
    const keysBefore = storage.keys();
    const res = await upload(driver);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFLICT');
    expect(storage.keys()).toEqual(keysBefore);
    expect(await rawDocs(driver)).toHaveLength(1);
  });

  it.each(['rejected', 'expired'])(
    'allows a new upload after the old one was %s, and keeps the old one as history',
    async (status) => {
      const driver = await registeredDriver();
      await upload(driver);
      await collection('driverDocuments').updateOne(
        { driverId: new mongoose.Types.ObjectId(driver.id) },
        { $set: { status } },
      );
      const res = await upload(driver);
      expect(res.status).toBe(201);
      const docs = await rawDocs(driver);
      expect(docs.map((d) => d['status']).sort()).toEqual(['pending', status].sort());
      expect(storage.keys()).toHaveLength(2); // the old files stay: they are history
      const list = await listDocs(driver);
      expect(list.body.data.map((d: any) => d.status)).toEqual(['pending', status]);
    },
  );

  it('ends with one current document and no leftover files when the same upload is sent many times at once', async () => {
    const driver = await registeredDriver();
    const results = await Promise.all(Array.from({ length: 6 }, () => upload(driver)));
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    expect(statuses).toContain(201);
    const docs = await rawDocs(driver);
    expect(docs).toHaveLength(1);
    expect(docs[0]!['status']).toBe('pending');
    expect(storage.keys()).toEqual([docs[0]!['fileFront'].key]);
  });

  it('gives each type its own current document', async () => {
    const driver = await registeredDriver();
    expect((await upload(driver)).status).toBe(201);
    expect((await uploadId(driver)).status).toBe(201);
    expect(await rawDocs(driver)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
// Review starts when the documents are complete
// ---------------------------------------------------------------------------------------------

describe('submitting for review', () => {
  it('moves the driver to pending when the last required document arrives', async () => {
    const driver = await registeredDriver();
    expect(await kycStatus(driver)).toBe('incomplete');
    const first = await upload(driver);
    expect(first.body.data.submittedForReview).toBe(false);
    expect(await kycStatus(driver)).toBe('incomplete');
    const second = await uploadId(driver);
    expect(second.body.data.submittedForReview).toBe(true);
    expect(await kycStatus(driver)).toBe('pending');

    const entry = await AuditLogModel.findOne({ action: 'driver.kyc_status_changed' }).lean();
    expect(entry).toMatchObject({
      actorType: 'user',
      actorId: driver.id,
      oldValue: { kycStatus: 'incomplete' },
      newValue: { kycStatus: 'pending' },
    });
  });

  it('does not submit again when the driver replaces a document while waiting', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    await uploadId(driver);
    const again = await upload(driver);
    expect(again.body.data.submittedForReview).toBe(false);
    expect(await kycStatus(driver)).toBe('pending');
    expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_status_changed' })).toBe(1);
  });

  it('submits a rejected driver again after a new upload', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    await uploadId(driver);
    await transition(driver, 'rejected', 'Licence photo is blurry');
    expect(await kycStatus(driver)).toBe('rejected');
    const res = await upload(driver);
    expect(res.body.data.submittedForReview).toBe(true);
    const status = (
      await request(server).get('/api/v1/driver/verification-status').set(auth(driver))
    ).body.data;
    expect(status).toEqual({
      kycStatus: 'pending',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: null,
    });
  });

  it('never lets a suspended or approved driver change their own status by uploading', async () => {
    for (const state of ['suspended', 'approved']) {
      const driver = await registeredDriver();
      await upload(driver);
      await uploadId(driver);
      await setKyc(driver, state);
      const res = await upload(driver);
      expect(res.status).toBe(201);
      expect(res.body.data.submittedForReview).toBe(false);
      expect(await kycStatus(driver)).toBe(state);
    }
  });

  it('does not submit when a required document is still missing, or a required type has no active definition', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    expect(await kycStatus(driver)).toBe('incomplete');
    await DocumentTypeModel.updateMany({}, { $set: { isRequired: false } });
    const res = await uploadId(driver);
    expect(res.body.data.submittedForReview).toBe(false); // nothing is required: nothing completes the set
    expect(await kycStatus(driver)).toBe('incomplete');
  });

  it('keeps the upload even if the driver was suspended in the meantime (the guard on the status holds)', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    await setKyc(driver, 'suspended');
    await expect(
      runWithActor({ type: 'user', id: driver.id }, () =>
        driverService.transitionKycStatus({
          userId: driver.id,
          to: 'pending',
          onlyFrom: ['incomplete', 'rejected'],
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await kycStatus(driver)).toBe('suspended');
    // Without the guard the same arrow is allowed (an admin may move a suspended driver to review).
    await expect(
      transition(driver, 'pending', undefined, systemActor('admin-tool')),
    ).resolves.toMatchObject({ kycStatus: 'pending' });
  });
});

// ---------------------------------------------------------------------------------------------
// Listing and ownership
// ---------------------------------------------------------------------------------------------

describe('GET /driver/documents', () => {
  it("lists the driver's documents, newest first, matching the contract", async () => {
    const driver = await registeredDriver();
    await upload(driver);
    await uploadId(driver);
    const res = await listDocs(driver);
    expect(res.status).toBe(200);
    expect(validator('DriverDocumentsResponse')(res.body)).toBe(true);
    expect(res.body.data.map((d: any) => d.documentTypeCode)).toEqual([
      'GOVERNMENT_ID',
      'DRIVING_LICENCE',
    ]);
    expect(res.body.data[1].documentNumberMasked).toBe('****2345');
  });

  it('is empty for a driver who has uploaded nothing', async () => {
    const driver = await registeredDriver();
    expect((await listDocs(driver)).body.data).toEqual([]);
  });

  it("never shows another driver's documents, numbers or links", async () => {
    const a = await registeredDriver();
    const b = await registeredDriver();
    await upload(a, { number: 'ZZ99 88887777' });
    const seenByB = await listDocs(b);
    expect(seenByB.body.data).toEqual([]);
    expect(JSON.stringify(seenByB.body)).not.toContain('7777');
    await upload(b);
    const listB = (await listDocs(b)).body.data;
    expect(listB).toHaveLength(1);
    for (const doc of listB) expect(doc.frontUrl).toContain(`kyc/${b.id}/`);
    for (const key of (await rawDocs(a)).flatMap((d) => [d['fileFront'].key])) {
      expect(JSON.stringify(listB)).not.toContain(key);
    }
  });

  it('has no way to name another driver: there is no id in any path, and an id in the body is refused', async () => {
    const a = await registeredDriver();
    const b = await registeredDriver();
    await upload(a);
    expect(
      (await request(server).get(`/api/v1/driver/documents/${b.id}`).set(auth(a))).status,
    ).toBe(404);
    expect(
      (await request(server).get(`/api/v1/driver/${a.id}/documents`).set(auth(b))).status,
    ).toBe(404);
    expect((await upload(b, { fields: { driver_id: a.id } })).status).toBe(422);
    expect(await rawDocs(b)).toEqual([]);
  });

  it('does not allow changing or deleting a document through the API', async () => {
    const driver = await registeredDriver();
    const created = await upload(driver);
    const id = created.body.data.id;
    for (const method of ['put', 'patch', 'delete'] as const) {
      expect(
        (
          await request(server)
            [method](`/api/v1/driver/documents/${id}`)
            .set(auth(driver))
            .send({ status: 'approved' })
        ).status,
      ).toBe(404);
    }
    expect((await rawDocs(driver))[0]!['status']).toBe('pending');
  });
});

// ---------------------------------------------------------------------------------------------
// Abuse limits
// ---------------------------------------------------------------------------------------------

describe('upload limit', () => {
  it('limits uploads per driver per hour with 429, and does not touch other drivers', async () => {
    server = buildApp({ DOCUMENT_UPLOAD_LIMIT_PER_HOUR: '2' });
    const a = await registeredDriver();
    const b = await registeredDriver();
    expect((await upload(a, { typeId: idTypeId })).status).toBe(201);
    expect((await upload(a, { typeId: idTypeId })).status).toBe(201);
    const limited = await upload(a, { typeId: idTypeId });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await upload(b, { typeId: idTypeId })).status).toBe(201);
    expect(storage.keys()).toHaveLength(2); // the limited request stored nothing
  });

  it('counts failed uploads too, so a stream of bad files cannot be used to burn scanner time', async () => {
    server = buildApp({ DOCUMENT_UPLOAD_LIMIT_PER_HOUR: '2' });
    const driver = await registeredDriver();
    const bad = Buffer.from('%PDF-1.7'.padEnd(2048, 'x'));
    expect((await upload(driver, { front: bad })).status).toBe(422);
    expect((await upload(driver, { front: bad })).status).toBe(422);
    expect((await upload(driver)).status).toBe(429);
  });
});

// ---------------------------------------------------------------------------------------------
// Data rules
// ---------------------------------------------------------------------------------------------

describe('driver document data rules', () => {
  const base = (driverId: mongoose.Types.ObjectId, typeId: string, status = 'pending') => ({
    driverId,
    documentTypeId: new mongoose.Types.ObjectId(typeId),
    fileFront: {
      key: `kyc/x/${randomBytes(4).toString('hex')}.jpg`,
      contentType: 'image/jpeg',
      sizeBytes: 10,
      sha256: 'a'.repeat(64),
    },
    status,
    scan: { status: 'skipped', scanner: 'none', scannedAt: new Date() },
  });

  it('allows one current document per driver and type, enforced by the database', async () => {
    const driverId = new mongoose.Types.ObjectId();
    await collection('driverDocuments').insertOne(base(driverId, licenceTypeId));
    await expect(
      collection('driverDocuments').insertOne(base(driverId, licenceTypeId)),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      collection('driverDocuments').insertOne(base(driverId, licenceTypeId, 'approved')),
    ).rejects.toMatchObject({ code: 11000 });
    // History does not count, and other drivers and other types are free.
    await expect(
      collection('driverDocuments').insertOne(base(driverId, licenceTypeId, 'rejected')),
    ).resolves.toBeDefined();
    await expect(
      collection('driverDocuments').insertOne(base(driverId, licenceTypeId, 'expired')),
    ).resolves.toBeDefined();
    await expect(
      collection('driverDocuments').insertOne(base(driverId, idTypeId)),
    ).resolves.toBeDefined();
    await expect(
      collection('driverDocuments').insertOne(base(new mongoose.Types.ObjectId(), licenceTypeId)),
    ).resolves.toBeDefined();
  });

  it('cannot change what was uploaded, or whose it is', async () => {
    const driver = await registeredDriver();
    await upload(driver);
    const filter = { driverId: driver.id };
    for (const update of [
      { driverId: new mongoose.Types.ObjectId() },
      { documentTypeId: new mongoose.Types.ObjectId() },
      { 'fileFront.key': 'kyc/other/stolen.jpg' },
      { fileFront: { key: 'kyc/other/stolen.jpg' } },
      { expiryDate: new Date('2099-01-01') },
      { documentNumberEncrypted: 'v1:a:b:c' },
      { scan: { status: 'clean' } },
    ]) {
      await expect(DriverDocumentModel.updateOne(filter, { $set: update }).exec()).rejects.toThrow(
        /locked/,
      );
    }
    await expect(
      DriverDocumentModel.updateOne(filter, { $set: { status: 'approved' } }).exec(),
    ).resolves.toBeDefined();
  });

  it('refuses a malformed stored file', async () => {
    for (const fileFront of [
      { key: 'k', contentType: 'application/pdf', sizeBytes: 10, sha256: 'a'.repeat(64) },
      { key: 'k', contentType: 'image/png', sizeBytes: 0, sha256: 'a'.repeat(64) },
      { key: 'k', contentType: 'image/png', sizeBytes: 10, sha256: 'xyz' },
    ]) {
      await expect(
        new DriverDocumentModel({
          ...base(new mongoose.Types.ObjectId(), licenceTypeId),
          fileFront,
        }).validate(),
      ).rejects.toThrow();
    }
  });

  it('has a unique code per document type', async () => {
    await expect(
      DocumentTypeModel.create({ code: 'DRIVING_LICENCE', name: 'Again', appliesTo: 'driver' }),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      DocumentTypeModel.updateOne({ code: 'DRIVING_LICENCE' }, { $set: { code: 'OTHER' } }).exec(),
    ).rejects.toThrow(/locked/);
  });
});
