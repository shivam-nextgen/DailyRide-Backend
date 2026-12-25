import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { createDriverService } from '../../../src/modules/driver/driver.service.js';
import { DriverProfileModel } from '../../../src/modules/driver/driver.model.js';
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
    dob: new Date('2000-01-01T00:00:00.000Z'),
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

describe('D3: driver service allows dual-role upgraded passengers', () => {
  const clock = fixedClock('2030-06-15T10:00:00.000Z');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockUserLookup(doc: UserDocument) {
    return jest.spyOn(UserModel, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<UserDocument>>().mockResolvedValue(doc),
      }),
    } as never);
  }

  it('refuses a passenger-only account from registering a driver profile (403)', async () => {
    const user = makeUser({ role: 'passenger', roles: ['passenger'] });
    mockUserLookup(user);
    const service = createDriverService({ clock });

    await expect(service.register(user._id.toHexString())).rejects.toMatchObject({
      code: 'FORBIDDEN',
      statusCode: 403,
    });
  });

  it('allows a passenger who enabled driver mode to register a driver profile', async () => {
    const user = makeUser({ role: 'passenger', roles: ['passenger', 'driver'] });
    mockUserLookup(user);
    jest.spyOn(DriverProfileModel, 'findOne').mockReturnValue({
      lean: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    } as never);
    jest.spyOn(DriverProfileModel, 'create').mockResolvedValue({
      toObject: () => ({
        _id: new Types.ObjectId(),
        userId: user._id,
        kycStatus: 'incomplete',
        totalRides: 0,
        totalEarningsPaise: 0,
        cancellationStrikeCount: 0,
        createdAt: new Date('2030-06-15T10:00:00.000Z'),
        updatedAt: new Date('2030-06-15T10:00:00.000Z'),
      }),
    } as never);

    const service = createDriverService({ clock });
    const result = await service.register(user._id.toHexString());
    expect(result.created).toBe(true);
    expect(result.profile.kycStatus).toBe('incomplete');
  });
});
