import { randomBytes } from 'node:crypto';
import {
  documentNumberSchema,
  expiryDateSchema,
  MAX_EXPIRY_YEARS,
  uploadDocumentFieldsSchema,
} from '../../src/modules/driver/document.validation.js';
import { fixedClock } from '../../src/utils/date.js';
import { decryptField, encryptField, parseDataKey } from '../../src/utils/field-encryption.js';
import { DEFAULT_DRIVER_DOCUMENT_TYPES } from '../../src/modules/driver/document.seed.js';
import {
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_IMAGE_TYPES,
  detectDocumentType,
  detectImageType,
  DOCUMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
} from '../../src/utils/image-type.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
]);

describe('detectImageType', () => {
  it('recognises JPEG, PNG and WebP by their first bytes', () => {
    expect(detectImageType(JPEG)).toBe('image/jpeg');
    expect(detectImageType(PNG)).toBe('image/png');
    expect(detectImageType(WEBP)).toBe('image/webp');
  });

  it.each([
    ['a PDF', Buffer.from('%PDF-1.7\n%....')],
    ['a GIF', Buffer.from('GIF89a......')],
    ['an HTML page named .jpg', Buffer.from('<html><script>alert(1)</script></html>')],
    ['a script', Buffer.from('#!/bin/sh\nrm -rf /\n')],
    ['an executable', Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])],
    ['a zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])],
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    [
      'a RIFF file that is not WebP (a WAV)',
      Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]),
    ],
    ['a PNG header cut short', PNG.subarray(0, 5)],
    ['a JPEG header cut short', JPEG.subarray(0, 2)],
    ['an empty file', Buffer.alloc(0)],
    ['zeros', Buffer.alloc(64)],
  ])('refuses %s', (_name, bytes) => {
    expect(detectImageType(bytes)).toBeNull();
  });

  it('knows an extension for every accepted type', () => {
    for (const type of ALLOWED_IMAGE_TYPES) expect(IMAGE_EXTENSIONS[type]).toMatch(/^[a-z]+$/);
  });
});

describe('detectDocumentType', () => {
  it('recognises JPEG, PNG, WebP and PDF by magic bytes', () => {
    expect(detectDocumentType(JPEG)).toBe('image/jpeg');
    expect(detectDocumentType(PNG)).toBe('image/png');
    expect(detectDocumentType(WEBP)).toBe('image/webp');
    expect(detectDocumentType(Buffer.from('%PDF-1.7\n%....'))).toBe('application/pdf');
  });

  it('rejects malformed PDF header and non-document bytes', () => {
    expect(detectDocumentType(Buffer.from('%PDF'))).toBeNull();
    expect(detectDocumentType(Buffer.from('<html>not a pdf</html>'))).toBeNull();
    for (const type of ALLOWED_DOCUMENT_TYPES) {
      expect(DOCUMENT_EXTENSIONS[type]).toMatch(/^[a-z]+$/);
    }
  });
});

describe('DEFAULT_DRIVER_DOCUMENT_TYPES seed rules', () => {
  it('separates Aadhaar (no stored full number) and PAN (encrypted number)', () => {
    const aadhaar = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'AADHAAR_CARD');
    const pan = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'PAN_CARD');
    const dl = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'DRIVING_LICENCE');
    expect(dl).toMatchObject({ appliesTo: 'driver', isRequired: true, hasExpiry: true });
    expect(aadhaar).toMatchObject({ appliesTo: 'driver', isRequired: true, hasNumber: false });
    expect(pan).toMatchObject({ appliesTo: 'driver', isRequired: true, hasNumber: true });
  });

  it('keeps RC mandatory and marks Insurance and PUC optional for onboarding', () => {
    const rc = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'VEHICLE_RC');
    const insurance = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'VEHICLE_INSURANCE');
    const puc = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'VEHICLE_PUC');
    expect(rc).toMatchObject({ appliesTo: 'vehicle', isRequired: true });
    expect(insurance).toMatchObject({ appliesTo: 'vehicle', isRequired: false });
    expect(puc).toMatchObject({ appliesTo: 'vehicle', isRequired: false });
  });
});

describe('field encryption', () => {
  const key = randomBytes(32);

  it('round-trips a value, also with unusual characters', () => {
    for (const value of ['GJ05 20110012345', 'ગુજરાત-123', '', 'a'.repeat(1000)]) {
      expect(decryptField(key, encryptField(key, value, 'ctx'), 'ctx')).toBe(value);
    }
  });

  it('hides the value and never encrypts the same way twice', () => {
    const a = encryptField(key, 'GJ0520110012345', 'ctx');
    const b = encryptField(key, 'GJ0520110012345', 'ctx');
    expect(a).not.toBe(b);
    expect(a).not.toContain('GJ05');
    expect(a).toMatch(/^v1:[\w-]+:[\w-]+:[\w-]*$/);
  });

  it('refuses a wrong key', () => {
    expect(() => decryptField(randomBytes(32), encryptField(key, 'x', 'ctx'), 'ctx')).toThrow();
  });

  it('refuses a value moved to another owner or field', () => {
    const stored = encryptField(key, 'x', 'driverDocuments.documentNumber:driver-1');
    expect(() => decryptField(key, stored, 'driverDocuments.documentNumber:driver-2')).toThrow();
    expect(() => decryptField(key, stored, 'other.field:driver-1')).toThrow();
  });

  it('notices any change to the stored text', () => {
    const [v, iv, tag, data] = encryptField(key, 'secret value', 'ctx').split(':') as [
      string,
      string,
      string,
      string,
    ];
    const flip = (text: string) =>
      text.startsWith('A') ? `B${text.slice(1)}` : `A${text.slice(1)}`;
    for (const changed of [
      `${v}:${flip(iv)}:${tag}:${data}`,
      `${v}:${iv}:${flip(tag)}:${data}`,
      `${v}:${iv}:${tag}:${flip(data)}`,
    ]) {
      expect(() => decryptField(key, changed, 'ctx')).toThrow();
    }
  });

  it.each(['', 'plain text', 'v2:a:b:c', 'v1:a:b', 'v1:a:b:c:d'])(
    'refuses the malformed value %j',
    (stored) => {
      expect(() => decryptField(key, stored, 'ctx')).toThrow();
    },
  );

  it('accepts exactly 32 bytes as a key', () => {
    expect(parseDataKey(randomBytes(32).toString('base64'))).toHaveLength(32);
    expect(() => parseDataKey(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(() => parseDataKey('')).toThrow();
  });
});

describe('document number', () => {
  it.each([
    ['GJ05 20110012345', 'GJ0520110012345'],
    ['gj05-2011-0012345', 'GJ0520110012345'],
    ['  mh/12/2015.0001 ', 'MH1220150001'],
    ['AB12', 'AB12'],
  ])('writes %j as %s', (input, expected) => {
    expect(documentNumberSchema.parse(input)).toBe(expected);
  });

  it.each(['', 'AB1', 'A'.repeat(33), 'AB12$%', 'AB12\u0000', '<script>', '12 3'])(
    'refuses %j',
    (input) => {
      expect(documentNumberSchema.safeParse(input).success).toBe(false);
    },
  );
});

describe('expiry date', () => {
  const clock = fixedClock('2030-06-15T10:00:00Z');
  const schema = expiryDateSchema(clock);

  it.each(['2030-06-16', '2040-01-01', '2080-06-15'])('accepts %s', (value) => {
    expect(schema.safeParse(value).success).toBe(true);
  });

  it.each([
    ['today (it expires at the end of today, so it is not valid for the review)', '2030-06-15'],
    ['yesterday', '2030-06-14'],
    ['long ago', '1999-01-01'],
    ['too far ahead', `${String(2030 + MAX_EXPIRY_YEARS + 1)}-06-15`],
    ['not a real day', '2031-02-30'],
    ['the wrong format', '15/06/2031'],
    ['a timestamp', '2031-06-15T00:00:00Z'],
    ['empty', ''],
  ])('refuses %s', (_name, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });
});

describe('upload fields', () => {
  const schema = uploadDocumentFieldsSchema(fixedClock('2030-06-15T10:00:00Z'));
  const id = 'a'.repeat(24);

  it('accepts only the three text fields', () => {
    expect(schema.parse({ document_type_id: id })).toEqual({ document_type_id: id });
    expect(
      schema.parse({
        document_type_id: id.toUpperCase(),
        document_number: 'ab 12',
        expiry_date: '2031-01-01',
      }),
    ).toEqual({ document_type_id: id, document_number: 'AB12', expiry_date: '2031-01-01' });
  });

  it.each([
    'status',
    'driverId',
    'driver_id',
    'reviewedBy',
    'rejectionReason',
    'scan',
    'key',
    'file_key',
  ])('refuses the field %s', (field) => {
    expect(schema.safeParse({ document_type_id: id, [field]: 'x' }).success).toBe(false);
  });

  it('needs a real document type id', () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ document_type_id: 'not-an-id' }).success).toBe(false);
    expect(schema.safeParse({ document_type_id: { $ne: null } }).success).toBe(false);
  });

  it('refuses a field sent twice', () => {
    expect(schema.safeParse({ document_type_id: [id, id] }).success).toBe(false);
  });
});
