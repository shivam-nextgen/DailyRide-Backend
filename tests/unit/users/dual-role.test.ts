import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { AuditLogModel } from '../../../src/modules/audit/audit.model.js';
import { createProfileService } from '../../../src/modules/users/profile.service.js';
import { UserModel, type UserDocument } from '../../../src/modules/users/user.model.js';
import { fixedClock } from '../../../src/utils/date.js';

function makeUser(overrides: Partial<UserDocument> = {}): UserDocument {
  return {
    _id: new Types.ObjectId(),
    role: 'passenger',
    roles: ['passenger'],
    mobile: '+919876543210',
    countryCode: '+91',
    name: 'Asha Patel',
    dob: new Date('2010-01-01T00:00:00.000Z'),
    language: 'en',
    isMobileVerified: true,
    status: 'active',
    ratingAvg: 0,
    ratingCount: 0,
    createdAt: new Date('2030-01-01T00:00:00.000Z'),
    updatedAt: new Date('2030-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('D2: dual-role single-account enable & switch guards', () => {
  const clock = fixedClock('2030-06-15T10:00:00.000Z');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockFindById(doc: UserDocument | null) {
    return jest.spyOn(UserModel, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<UserDocument | null>>().mockResolvedValue(doc),
      }),
    } as never);
  }

  it('rejects enabling driver mode before profile is complete or DOB is missing', async () => {
    const service = createProfileService({ clock });
    const id = new Types.ObjectId().toHexString();

    mockFindById(makeUser({ name: undefined }));
    await expect(service.enableRole(id, 'driver')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });

    mockFindById(makeUser({ dob: undefined }));
    await expect(service.enableRole(id, 'driver')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });
  });

  it('rejects enabling driver mode when passenger is under 18 (17y)', async () => {
    const service = createProfileService({ clock });
    const id = new Types.ObjectId().toHexString();
    // On 2030-06-15, born 2012-06-16 => 17 years old
    mockFindById(makeUser({ dob: new Date('2012-06-16T00:00:00.000Z') }));

    await expect(service.enableRole(id, 'driver')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });
  });

  it('enables driver mode for an 18+ passenger on the same account and audits it', async () => {
    const service = createProfileService({ clock });
    const userId = new Types.ObjectId();
    const doc = makeUser({ _id: userId, dob: new Date('2012-06-15T00:00:00.000Z') }); // exactly 18
    mockFindById(doc);
    jest.spyOn(UserModel, 'findOneAndUpdate').mockReturnValue({
      lean: jest
        .fn<() => Promise<UserDocument>>()
        .mockResolvedValue({ ...doc, roles: ['passenger', 'driver'] }),
    } as never);
    const auditSpy = jest.spyOn(AuditLogModel, 'create').mockResolvedValue([] as never);

    const profile = await service.enableRole(userId.toHexString(), 'driver');
    expect(profile.roles).toEqual(['passenger', 'driver']);
    expect(auditSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks switching to a role not enabled yet (403 ROLE_MISMATCH)', async () => {
    const service = createProfileService({ clock });
    const doc = makeUser({ roles: ['passenger'] });
    jest.spyOn(UserModel, 'findOne').mockReturnValue({
      lean: jest.fn<() => Promise<UserDocument | null>>().mockResolvedValue(doc),
    } as never);

    await expect(service.assertRoleEnabled(doc._id.toHexString(), 'driver')).rejects.toMatchObject({
      code: 'ROLE_MISMATCH',
      statusCode: 403,
    });
  });

  it('blocks downgrading DOB below 18 or clearing DOB once driver role is enabled', async () => {
    const service = createProfileService({ clock });
    const doc = makeUser({
      role: 'passenger',
      roles: ['passenger', 'driver'],
      dob: new Date('2000-01-01T00:00:00.000Z'),
    });
    mockFindById(doc);

    await expect(
      service.update(doc._id.toHexString(), { dob: '2015-01-01' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(service.update(doc._id.toHexString(), { dob: null })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });
  });
});
