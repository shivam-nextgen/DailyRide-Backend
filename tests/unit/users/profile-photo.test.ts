import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { AppError } from '../../../src/errors/app-error.js';
import {
  createProfileService,
  MAX_PROFILE_PHOTO_BYTES,
} from '../../../src/modules/users/profile.service.js';
import { UserModel, type UserDocument } from '../../../src/modules/users/user.model.js';
import type { MalwareScanner } from '../../../src/services/malware-scan.js';
import {
  buildUserStorageFolder,
  FakeObjectStorage,
} from '../../../src/services/storage/index.js';
import { fixedClock } from '../../../src/utils/date.js';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function makeUserDoc(overrides: Partial<UserDocument> = {}): UserDocument {
  return {
    _id: new Types.ObjectId(),
    role: 'passenger',
    mobile: '+919876543210',
    countryCode: '+91',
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

describe('profile photo upload in ProfileService', () => {
  const clock = fixedClock('2030-06-15T10:00:00Z');
  let storage: FakeObjectStorage;

  beforeEach(() => {
    storage = new FakeObjectStorage({ signedUrlTtlSeconds: 300 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockAccountLookup(doc: {
    role: string;
    status: string;
    mobile?: string;
    name?: string;
    profilePhotoKey?: string;
  }) {
    return jest.spyOn(UserModel, 'findById').mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<typeof doc | null>>().mockResolvedValue(doc),
      }),
    } as never);
  }

  function mockUpdateReturning(doc: UserDocument) {
    return jest.spyOn(UserModel, 'findOneAndUpdate').mockReturnValue({
      lean: jest.fn<() => Promise<UserDocument | null>>().mockResolvedValue(doc),
    } as never);
  }

  it.each([
    ['png', PNG_BYTES, 'image/png'],
    ['jpg', JPEG_BYTES, 'image/jpeg'],
    ['webp', WEBP_BYTES, 'image/webp'],
  ])('uploads a valid %s photo to private storage and returns a signed URL', async (ext, bytes) => {
    const userId = new Types.ObjectId().toHexString();
    let capturedKey = '';
    mockAccountLookup({
      role: 'passenger',
      status: 'active',
      mobile: '+919876543210',
      name: 'Asha Patel',
    });
    jest.spyOn(UserModel, 'findOneAndUpdate').mockImplementation((_filter, update) => {
      const setObj = (update as { $set?: { profilePhotoKey?: string } }).$set ?? {};
      capturedKey = setObj.profilePhotoKey ?? '';
      return {
        lean: jest
          .fn<() => Promise<UserDocument>>()
          .mockResolvedValue(
            makeUserDoc({ _id: new Types.ObjectId(userId), profilePhotoKey: capturedKey }),
          ),
      } as never;
    });

    const service = createProfileService({ clock, storage, signedUrlTtlSeconds: 300 });
    const result = await service.update(userId, {}, bytes);

    expect(capturedKey).toMatch(new RegExp(`^98765_Asha/profilePic/[0-9a-f-]+\\.${ext}$`));
    expect(storage.keys()).toEqual([capturedKey]);
    expect(result.profilePhotoUrl).toContain(capturedKey);
  });

  it('deletes the previous photo key after successfully replacing the photo', async () => {
    const userId = new Types.ObjectId().toHexString();
    const oldKey = '98765_Ravi/profilePic/old-photo.png';
    await storage.put({ key: oldKey, body: PNG_BYTES, contentType: 'image/png' });

    mockAccountLookup({
      role: 'driver',
      status: 'active',
      mobile: '+919876543210',
      profilePhotoKey: oldKey,
    });
    let capturedKey = '';
    jest.spyOn(UserModel, 'findOneAndUpdate').mockImplementation((_filter, update) => {
      const setObj = (update as { $set?: { profilePhotoKey?: string } }).$set ?? {};
      capturedKey = setObj.profilePhotoKey ?? '';
      return {
        lean: jest.fn<() => Promise<UserDocument>>().mockResolvedValue(
          makeUserDoc({
            _id: new Types.ObjectId(userId),
            role: 'driver',
            name: 'Ravi',
            profilePhotoKey: capturedKey,
          }),
        ),
      } as never;
    });

    const service = createProfileService({ clock, storage });
    const result = await service.update(userId, { name: 'Ravi' }, JPEG_BYTES);

    expect(storage.keys()).toEqual([capturedKey]);
    expect(await storage.exists(oldKey)).toBe(false);
    expect(result.name).toBe('Ravi');
    expect(result.profilePhotoUrl).toContain(capturedKey);
  });

  it('rejects non-image bytes even when pretending to be an image (422)', async () => {
    const userId = new Types.ObjectId().toHexString();
    const service = createProfileService({ clock, storage });

    await expect(
      service.update(userId, {}, Buffer.from('not an image at all')),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(storage.keys()).toEqual([]);
  });

  it('rejects empty photos (422)', async () => {
    const userId = new Types.ObjectId().toHexString();
    const service = createProfileService({ clock, storage });

    await expect(service.update(userId, {}, Buffer.alloc(0))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(storage.keys()).toEqual([]);
  });

  it('rejects photos larger than 2 MB (413)', async () => {
    const userId = new Types.ObjectId().toHexString();
    const service = createProfileService({ clock, storage });
    const oversized = Buffer.alloc(MAX_PROFILE_PHOTO_BYTES + 1, 0x00);

    await expect(service.update(userId, {}, oversized)).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
    });
    expect(storage.keys()).toEqual([]);
  });

  it('rejects infected photos reported by MalwareScanner without uploading', async () => {
    const userId = new Types.ObjectId().toHexString();
    const scanner: MalwareScanner = {
      name: 'test-scanner',
      scan: () => Promise.resolve({ status: 'infected', signature: 'EICAR-TEST' }),
    };
    const service = createProfileService({ clock, storage, scanner });

    await expect(service.update(userId, {}, PNG_BYTES)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(storage.keys()).toEqual([]);
  });

  it('checks driver age rule before uploading so no orphan object lands in storage', async () => {
    const userId = new Types.ObjectId().toHexString();
    mockAccountLookup({ role: 'driver', status: 'active' });
    const service = createProfileService({ clock, storage });

    // On 2030-06-15, born 2012-06-16 means 17 years old (< 18 for drivers)
    await expect(service.update(userId, { dob: '2012-06-16' }, PNG_BYTES)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(storage.keys()).toEqual([]);
  });

  it('cleans up the newly uploaded object if the database update fails', async () => {
    const userId = new Types.ObjectId().toHexString();
    mockAccountLookup({ role: 'passenger', status: 'active' });
    jest.spyOn(UserModel, 'findOneAndUpdate').mockReturnValue({
      lean: jest
        .fn<() => Promise<UserDocument | null>>()
        .mockRejectedValue(new AppError('SERVICE_UNAVAILABLE', 'db write failed')),
    } as never);

    const service = createProfileService({ clock, storage });

    await expect(service.update(userId, {}, PNG_BYTES)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(storage.keys()).toEqual([]);
  });

  it('returns null profilePhotoUrl when no photo is set or storage is unavailable', async () => {
    const userId = new Types.ObjectId().toHexString();
    const doc = makeUserDoc({ _id: new Types.ObjectId(userId) });
    mockUpdateReturning(doc);
    const service = createProfileService({ clock, storage });

    const result = await service.update(userId, { name: 'Asha' });
    expect(result.profilePhotoUrl).toBeNull();
  });

  it('builds safe per-user storage folders as <first5mobile>_<firstName>', () => {
    expect(buildUserStorageFolder('+919876543210', 'Asha Patel')).toBe('98765_Asha');
    expect(buildUserStorageFolder('+917265876203', '  Dharmit   Shah ')).toBe('72658_Dharmit');
    expect(buildUserStorageFolder('+919876543210', 'આશા પટેલ')).toBe('98765_user');
    expect(buildUserStorageFolder('+919876543210', undefined)).toBe('98765_user');
    expect(buildUserStorageFolder('+919876543210', "Ann-Marie O'Neil")).toBe('98765_AnnMarie');
  });
});
