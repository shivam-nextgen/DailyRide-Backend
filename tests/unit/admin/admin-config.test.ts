import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { requirePermission } from '../../../src/middlewares/authorize.js';
import { asId } from '../../../src/types/ids.js';
import {
  bookingSettingsSchema,
  createBookingSettingsService,
  DEFAULT_BOOKING_SETTINGS,
  type BookingSettings,
} from '../../../src/modules/admin/app-setting.model.js';

describe('Admin booking settings & config RBAC (H01)', () => {
  const adminId = new Types.ObjectId().toHexString();
  const userId = new Types.ObjectId().toHexString();

  it('returns defaults, validates policy invariants, persists changes, and writes audit diff', async () => {
    let saved: BookingSettings | null = null;
    const audits: { action: string; oldValue: unknown; newValue: unknown }[] = [];

    const service = createBookingSettingsService({
      store: {
        get: () => Promise.resolve(saved),
        save: (value) => {
          saved = value;
          return Promise.resolve();
        },
      },
      audit: (entry) => {
        audits.push({
          action: entry.action,
          oldValue: entry.oldValue,
          newValue: entry.newValue,
        });
        return Promise.resolve();
      },
    });

    expect(await service.get()).toEqual(DEFAULT_BOOKING_SETTINGS);

    const updated = await service.update({
      patch: {
        approvalTimeoutMinutes: 10,
        lateCancelFeeBasisPoints: 1_500,
        veryLateCancelFeeBasisPoints: 3_000,
      },
      reason: 'Peak hour Surat adjustment',
      actor: { type: 'admin', id: adminId },
    });

    expect(updated.approvalTimeoutMinutes).toBe(10);
    expect(updated.lateCancelFeeBasisPoints).toBe(1_500);
    expect(updated.veryLateCancelFeeBasisPoints).toBe(3_000);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('settings.booking_updated');

    // Invalid invariant: late fee > very late fee rejected.
    await expect(
      service.update({
        patch: { lateCancelFeeBasisPoints: 4_000, veryLateCancelFeeBasisPoints: 2_000 },
        reason: 'Bad fee order',
      }),
    ).rejects.toThrow();

    // Invalid invariant: late cancel window > free cancel window rejected.
    expect(
      bookingSettingsSchema.safeParse({
        ...DEFAULT_BOOKING_SETTINGS,
        freeCancelMinutesBeforeDeparture: 15,
        lateCancelMinutesBeforeDeparture: 45,
      }).success,
    ).toBe(false);
  });

  it('enforces masterdata.manage, settings.read, and settings.manage permissions cleanly', () => {
    const masterdataGuard = requirePermission('masterdata.manage');
    const settingsReadGuard = requirePermission('settings.read');
    const settingsManageGuard = requirePermission('settings.manage');

    const call = (guard: typeof masterdataGuard, auth: Request['auth']): unknown => {
      let out: unknown;
      guard(
        { auth, method: 'PUT', path: '/admin/cities/1/config' } as unknown as Request,
        {} as Response,
        (err?: unknown) => {
          out = err;
        },
      );
      return out;
    };

    // Normal user denied on all admin config routes.
    expect(
      call(masterdataGuard, {
        kind: 'user',
        userId: asId<'User'>(userId),
        role: 'driver',
        sessionId: 's-1',
      }),
    ).toMatchObject({ statusCode: 403 });

    // masterdata admin cannot update fare/commission/booking settings.
    const masterAdmin: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-masterdata',
      permissions: new Set(['masterdata.manage']),
    };
    expect(call(masterdataGuard, masterAdmin)).toBeUndefined();
    expect(call(settingsManageGuard, masterAdmin)).toMatchObject({ statusCode: 403 });

    // Read-only settings admin can view but cannot mutate settings.
    const readOnlyAdmin: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-viewer',
      permissions: new Set(['settings.read']),
    };
    expect(call(settingsReadGuard, readOnlyAdmin)).toBeUndefined();
    expect(call(settingsManageGuard, readOnlyAdmin)).toMatchObject({ statusCode: 403 });
  });
});
