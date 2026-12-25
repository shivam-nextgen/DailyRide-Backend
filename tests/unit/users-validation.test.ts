import { toProfile } from '../../src/modules/users/profile.service.js';
import type { UserDocument } from '../../src/modules/users/user.model.js';
import {
  assertDobMeetsRoleAge,
  dobSchema,
  EARLIEST_DOB,
  MIN_DRIVER_AGE,
  MIN_PASSENGER_AGE,
  minAgeForRole,
  updateLanguageBodySchema,
  updateProfileBodySchema,
} from '../../src/modules/users/users.validation.js';
import { fixedClock } from '../../src/utils/date.js';
import { Types } from 'mongoose';

const clock = fixedClock('2030-06-15T10:00:00Z');
const schema = updateProfileBodySchema(clock);
const ok = (body: unknown) => schema.safeParse(body);

describe('profile name', () => {
  it('is trimmed and runs of spaces become one', () => {
    expect(schema.parse({ name: '  Asha   Patel ' }).name).toBe('Asha Patel');
  });

  it.each(['આશા પટેલ', 'आशा शर्मा', "Ann-Marie O'Neil", 'José Núñez', '李 小龍'])(
    'accepts the real-world name %j',
    (name) => {
      expect(schema.parse({ name }).name).toBe(name);
    },
  );

  it('accepts exactly 100 characters and refuses 101', () => {
    expect(ok({ name: 'a'.repeat(100) }).success).toBe(true);
    expect(ok({ name: 'a'.repeat(101) }).success).toBe(false);
  });

  it.each([
    '',
    '   ',
    'Asha\u0000',
    'Asha\nPatel',
    'Asha\tPatel\u0007',
    'Asha\u2028Patel',
    123,
    null,
  ])('rejects %j', (name) => {
    expect(ok({ name }).success).toBe(false);
  });
});

describe('profile email', () => {
  it('is lowercased and trimmed', () => {
    expect(schema.parse({ email: '  Asha.Patel@Example.COM ' }).email).toBe(
      'asha.patel@example.com',
    );
  });

  it('can be cleared with null', () => {
    expect(schema.parse({ email: null }).email).toBeNull();
  });

  it.each([
    '',
    'asha',
    'asha@',
    '@example.com',
    'a b@example.com',
    'asha@example',
    `${'a'.repeat(250)}@x.co`,
  ])('rejects %j', (email) => {
    expect(ok({ email }).success).toBe(false);
  });
});

describe('profile gender', () => {
  it.each(['male', 'female', 'other'])('accepts %s', (gender) => {
    expect(schema.parse({ gender }).gender).toBe(gender);
  });

  it('can be cleared with null', () => {
    expect(schema.parse({ gender: null }).gender).toBeNull();
  });

  it.each(['Male', 'M', 'unknown', '', 1])('rejects %j', (gender) => {
    expect(ok({ gender }).success).toBe(false);
  });
});

describe('profile date of birth', () => {
  it.each(['1994-08-17', '2000-02-29', EARLIEST_DOB, '2030-06-15'])('accepts %s', (dob) => {
    expect(schema.parse({ dob }).dob).toBe(dob);
  });

  it('can be cleared with null', () => {
    expect(schema.parse({ dob: null }).dob).toBeNull();
  });

  it.each([
    ['tomorrow', '2030-06-16'],
    ['a year from now', '2031-06-15'],
    ['before the earliest allowed date', '1899-12-31'],
    ['not a real day (30 February)', '2001-02-30'],
    ['not a real day (month 13)', '2001-13-01'],
    ['29 February in a non-leap year', '2001-02-29'],
    ['the wrong format', '17-08-1994'],
    ['a timestamp', '1994-08-17T00:00:00Z'],
    ['an empty string', ''],
    ['a number', 19940817],
  ])('rejects %s', (_name, dob) => {
    expect(ok({ dob }).success).toBe(false);
  });

  it('judges "today" by the clock it is given', () => {
    const early = dobSchema(fixedClock('2000-01-01T00:00:00Z'));
    expect(early.safeParse('2000-01-01').success).toBe(true);
    expect(early.safeParse('2000-01-02').success).toBe(false);
  });
});

describe('profile update body', () => {
  it('needs at least one field', () => {
    expect(ok({}).success).toBe(false);
    expect(ok({ name: undefined }).success).toBe(false);
  });

  it('accepts a single field or all of them', () => {
    expect(ok({ name: 'Asha' }).success).toBe(true);
    expect(ok({ name: 'Asha', email: 'a@b.co', gender: 'female', dob: '1994-08-17' }).success).toBe(
      true,
    );
  });

  it.each([
    'role',
    'mobile',
    'status',
    'id',
    'user_id',
    'userId',
    'language',
    'ratingAvg',
    'rating_avg',
    'isMobileVerified',
    '_id',
    '$set',
    '__proto__',
  ])('refuses the field %s, so it can never be set through this endpoint', (field) => {
    const body = JSON.parse(`{"name":"Asha","${field}":"driver"}`) as unknown;
    expect(ok(body).success).toBe(false);
  });

  it('refuses a body that is not an object', () => {
    for (const body of [null, 'name', 5, ['name']]) expect(ok(body).success).toBe(false);
  });
});

describe('language body', () => {
  it.each(['en', 'hi', 'gu'])('accepts %s', (language) => {
    expect(updateLanguageBodySchema.parse({ language }).language).toBe(language);
  });

  it.each(['fr', 'EN', '', null, undefined, 1])('rejects %j', (language) => {
    expect(updateLanguageBodySchema.safeParse({ language }).success).toBe(false);
  });

  it('refuses extra fields', () => {
    expect(updateLanguageBodySchema.safeParse({ language: 'en', name: 'x' }).success).toBe(false);
  });
});

describe('toProfile', () => {
  const base = {
    _id: new Types.ObjectId(),
    role: 'passenger',
    mobile: '+919876543210',
    language: 'gu',
    status: 'active',
    ratingAvg: 4.5,
    ratingCount: 2,
    createdAt: new Date('2030-01-02T03:04:05Z'),
    updatedAt: new Date('2030-01-02T03:04:05Z'),
  } as unknown as UserDocument;

  it('shows missing optional fields as null and the profile as incomplete', () => {
    expect(toProfile(base)).toEqual({
      id: base._id.toHexString(),
      role: 'passenger',
      roles: ['passenger'],
      mobile: '+919876543210',
      name: null,
      email: null,
      gender: null,
      dob: null,
      address: null,
      city: null,
      pincode: null,
      emergencyContact: null,
      profilePhotoUrl: null,
      language: 'gu',
      profileComplete: false,
      ratingAvg: 4.5,
      ratingCount: 2,
      createdAt: '2030-01-02T03:04:05.000Z',
    });
  });

  it('formats the date of birth as YYYY-MM-DD and marks a named profile as complete', () => {
    const profile = toProfile({
      ...base,
      name: 'Asha',
      email: 'a@b.co',
      gender: 'female',
      dob: new Date('1994-08-17T00:00:00Z'),
    });
    expect(profile).toMatchObject({
      name: 'Asha',
      email: 'a@b.co',
      gender: 'female',
      dob: '1994-08-17',
      profileComplete: true,
    });
  });

  it('uses roles[] when present on a dual-role account', () => {
    expect(toProfile({ ...base, roles: ['passenger', 'driver'] }).roles).toEqual([
      'passenger',
      'driver',
    ]);
  });

  it('never exposes internal fields', () => {
    const keys = Object.keys(toProfile(base));
    expect(keys).not.toContain('status');
    expect(keys).not.toContain('schemaVersion');
    expect(keys).not.toContain('_id');
    expect(keys).not.toContain('isMobileVerified');
  });
});

describe('role-based minimum DOB age rules', () => {
  const now = new Date('2030-06-15T10:00:00Z');

  it('requires drivers to be 18+ and passengers to be 14+', () => {
    expect(minAgeForRole('driver')).toBe(MIN_DRIVER_AGE);
    expect(minAgeForRole('passenger')).toBe(MIN_PASSENGER_AGE);
    expect(MIN_DRIVER_AGE).toBe(18);
    expect(MIN_PASSENGER_AGE).toBe(14);

    // Exact 18th birthday allowed for driver; 1 day younger rejected.
    expect(() => assertDobMeetsRoleAge('2012-06-15', 'driver', now)).not.toThrow();
    expect(() => assertDobMeetsRoleAge('2012-06-16', 'driver', now)).toThrow(
      /Drivers must be at least 18 years old/,
    );

    // 16-year-old allowed for passenger, rejected for driver.
    expect(() => assertDobMeetsRoleAge('2014-01-01', 'passenger', now)).not.toThrow();
    expect(() => assertDobMeetsRoleAge('2014-01-01', 'driver', now)).toThrow(
      /Drivers must be at least 18 years old/,
    );

    // Exact 14th birthday allowed for passenger; 1 day younger rejected.
    expect(() => assertDobMeetsRoleAge('2016-06-15', 'passenger', now)).not.toThrow();
    expect(() => assertDobMeetsRoleAge('2016-06-16', 'passenger', now)).toThrow(
      /Passengers must be at least 14 years old/,
    );
  });
});
