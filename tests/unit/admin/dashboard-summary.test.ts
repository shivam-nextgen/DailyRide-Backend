import { jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { requirePermission } from '../../../src/middlewares/authorize.js';
import { createDefaultAdminOpsService } from '../../../src/modules/admin/admin-ops.routes.js';
import {
  AdminModel,
  RoleModel,
  RolePermissionModel,
} from '../../../src/modules/admin/admin.model.js';
import { PERMISSIONS, type Permission } from '../../../src/modules/admin/permissions.js';
import { loadAdminAccess } from '../../../src/modules/admin/rbac.service.js';
import { BookingModel } from '../../../src/modules/bookings/booking.model.js';
import { DocumentTypeModel } from '../../../src/modules/driver/document.model.js';
import { DriverProfileModel } from '../../../src/modules/driver/driver.model.js';
import type { ReviewService } from '../../../src/modules/reviews/review.service.js';
import { RideModel } from '../../../src/modules/rides/ride.model.js';
import { SosAlertModel } from '../../../src/modules/sos/sos.model.js';
import { SupportTicketModel } from '../../../src/modules/support/support-ticket.model.js';
import type { SupportTicketService } from '../../../src/modules/support/support-ticket.service.js';
import { VehicleModel, VehicleTypeModel } from '../../../src/modules/vehicles/vehicle.model.js';
import { asId } from '../../../src/types/ids.js';

function mockCount(value: number) {
  return { exec: jest.fn<() => Promise<number>>().mockResolvedValue(value) };
}

function makeOpsService() {
  return createDefaultAdminOpsService({
    reviews: { moderateReview: jest.fn() } as unknown as Pick<ReviewService, 'moderateReview'>,
    support: { getAdminTicket: jest.fn() } as unknown as Pick<
      SupportTicketService,
      'getAdminTicket'
    >,
  });
}

describe('Admin dashboard summary & parallel RBAC access loading', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns numeric counts for all sections when caller has full super_admin permissions', async () => {
    const driverSpy = jest
      .spyOn(DriverProfileModel, 'countDocuments')
      .mockImplementation((filter) => {
        const status = (filter as { kycStatus?: string }).kycStatus;
        return mockCount(status === 'pending' ? 4 : status === 'approved' ? 12 : 2) as never;
      });
    const vehicleSpy = jest.spyOn(VehicleModel, 'countDocuments').mockImplementation((filter) => {
      const status = (filter as { status?: string }).status;
      return mockCount(status === 'pending' ? 3 : status === 'approved' ? 9 : 1) as never;
    });
    const docTypeSpy = jest
      .spyOn(DocumentTypeModel, 'countDocuments')
      .mockReturnValue(mockCount(6) as never);
    const vehicleTypeSpy = jest
      .spyOn(VehicleTypeModel, 'countDocuments')
      .mockReturnValue(mockCount(2) as never);
    const rideSpy = jest.spyOn(RideModel, 'countDocuments').mockImplementation((filter) => {
      const status = (filter as { status?: string }).status;
      return mockCount(status === 'started' ? 5 : 14) as never;
    });
    const supportSpy = jest
      .spyOn(SupportTicketModel, 'countDocuments')
      .mockReturnValue(mockCount(7) as never);
    const sosSpy = jest
      .spyOn(SosAlertModel, 'countDocuments')
      .mockReturnValue(mockCount(1) as never);
    const bookingSpy = jest
      .spyOn(BookingModel, 'countDocuments')
      .mockReturnValue(mockCount(3) as never);

    const summary = await makeOpsService().getDashboardSummary(new Set<Permission>(PERMISSIONS));

    expect(summary).toMatchObject({
      drivers: { pending: 4, approved: 12, suspended: 2 },
      vehicles: { pending: 3, approved: 9, suspended: 1 },
      config: { activeDocumentTypes: 6, activeVehicleTypes: 2 },
      rides: { active: 5, scheduled: 14 },
      support: { open: 7 },
      sos: { active: 1 },
      bookings: { settlementExceptions: 3 },
    });
    expect(typeof summary.generatedAt).toBe('string');
    expect(Number.isNaN(Date.parse(summary.generatedAt))).toBe(false);

    expect(driverSpy).toHaveBeenCalledTimes(3);
    expect(vehicleSpy).toHaveBeenCalledTimes(3);
    expect(docTypeSpy).toHaveBeenCalledWith({ isActive: true });
    expect(vehicleTypeSpy).toHaveBeenCalledWith({ isActive: true });
    expect(rideSpy).toHaveBeenCalledTimes(2);
    expect(supportSpy).toHaveBeenCalledWith({
      status: { $in: ['open', 'assigned', 'in_progress', 'waiting_user'] },
    });
    expect(sosSpy).toHaveBeenCalledWith({
      status: { $in: ['triggered', 'acknowledged', 'escalated'] },
    });
    expect(bookingSpy).toHaveBeenCalledWith({
      $or: [{ paymentStatus: 'settlement_exception' }, { aboveHoldPaise: { $gt: 0 } }],
    });
  });

  it('returns null for unauthorized sections and skips querying them (fail closed)', async () => {
    const driverSpy = jest.spyOn(DriverProfileModel, 'countDocuments');
    const vehicleSpy = jest.spyOn(VehicleModel, 'countDocuments');
    const docTypeSpy = jest.spyOn(DocumentTypeModel, 'countDocuments');
    const vehicleTypeSpy = jest.spyOn(VehicleTypeModel, 'countDocuments');
    const rideSpy = jest.spyOn(RideModel, 'countDocuments');
    const supportSpy = jest.spyOn(SupportTicketModel, 'countDocuments');
    const bookingSpy = jest.spyOn(BookingModel, 'countDocuments');
    const sosSpy = jest
      .spyOn(SosAlertModel, 'countDocuments')
      .mockReturnValue(mockCount(2) as never);

    const summary = await makeOpsService().getDashboardSummary(
      new Set<Permission>(['dashboard.view', 'sos.read']),
    );

    expect(summary).toMatchObject({
      drivers: null,
      vehicles: null,
      config: null,
      rides: null,
      support: null,
      sos: { active: 2 },
      bookings: null,
    });
    expect(sosSpy).toHaveBeenCalledTimes(1);
    expect(driverSpy).not.toHaveBeenCalled();
    expect(vehicleSpy).not.toHaveBeenCalled();
    expect(docTypeSpy).not.toHaveBeenCalled();
    expect(vehicleTypeSpy).not.toHaveBeenCalled();
    expect(rideSpy).not.toHaveBeenCalled();
    expect(supportSpy).not.toHaveBeenCalled();
    expect(bookingSpy).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests with 401 and missing dashboard.view with 403', () => {
    const guard = requirePermission('dashboard.view');
    const run = (auth: Request['auth']) => {
      let captured: unknown;
      const next: NextFunction = (err?: unknown) => {
        captured = err;
      };
      guard({ auth } as Request, {} as Response, next);
      return captured;
    };

    expect(run(undefined)).toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
    expect(
      run({
        kind: 'admin',
        adminId: asId<'Admin'>(new Types.ObjectId().toHexString()),
        roleId: new Types.ObjectId().toHexString(),
        permissions: new Set<Permission>(['sos.read']),
      }),
    ).toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
    expect(
      run({
        kind: 'admin',
        adminId: asId<'Admin'>(new Types.ObjectId().toHexString()),
        roleId: new Types.ObjectId().toHexString(),
        permissions: new Set<Permission>(['dashboard.view']),
      }),
    ).toBeUndefined();
  });

  it('loads role and permissions in parallel inside loadAdminAccess and fails closed when missing', async () => {
    const adminId = new Types.ObjectId();
    const roleId = new Types.ObjectId();

    jest.spyOn(AdminModel, 'findOne').mockReturnValue({
      lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        _id: adminId,
        roleId,
        isActive: true,
        mustChangePassword: false,
        tokenVersion: 2,
      }),
    } as never);

    let roleStarted = false;
    let permsStarted = false;
    const roleSpy = jest.spyOn(RoleModel, 'findById').mockReturnValue({
      lean: jest.fn<() => Promise<unknown>>().mockImplementation(async () => {
        roleStarted = true;
        await Promise.resolve();
        // Both queries must be initiated concurrently before either resolves.
        expect(permsStarted).toBe(true);
        return { _id: roleId, name: 'super_admin' };
      }),
    } as never);
    const permsSpy = jest.spyOn(RolePermissionModel, 'find').mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<unknown>>().mockImplementation(async () => {
          permsStarted = true;
          await Promise.resolve();
          expect(roleStarted).toBe(true);
          return [{ permissionKey: 'dashboard.view' }, { permissionKey: 'sos.read' }];
        }),
      }),
    } as never);

    const access = await loadAdminAccess(adminId.toHexString());
    expect(roleSpy).toHaveBeenCalledWith(roleId);
    expect(permsSpy).toHaveBeenCalledWith({ roleId });
    expect(access?.principal.permissions).toEqual(new Set(['dashboard.view', 'sos.read']));
    expect(access?.tokenVersion).toBe(2);

    // Fail closed when role does not exist.
    jest.spyOn(RoleModel, 'findById').mockReturnValue({
      lean: jest.fn<() => Promise<unknown>>().mockResolvedValue(null),
    } as never);
    jest.spyOn(RolePermissionModel, 'find').mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn<() => Promise<unknown>>().mockResolvedValue([]),
      }),
    } as never);
    expect(await loadAdminAccess(adminId.toHexString())).toBeNull();
  });
});
