import { jest } from '@jest/globals';
import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { requirePermission } from '../../../src/middlewares/authorize.js';
import { asId } from '../../../src/types/ids.js';
import type { SosAlert, SosAlertDocument } from '../../../src/modules/sos/sos.model.js';
import {
  createSosService,
  type SosAuditWriter,
  type SosStore,
} from '../../../src/modules/sos/sos.service.js';

function cloneAlert(doc: SosAlertDocument): SosAlertDocument {
  return {
    ...doc,
    location: { type: 'Point', coordinates: [...doc.location.coordinates] },
  };
}

function createWorld() {
  const alerts = new Map<string, SosAlertDocument>();
  const bookings = new Map<string, { rideId: string; passengerId: string; driverId: string }>();
  const auditLogs: Parameters<SosAuditWriter>[0][] = [];
  const now = new Date('2026-12-22T11:00:00.000Z');

  const store: SosStore = {
    create: (doc: SosAlert) => {
      const created: SosAlertDocument = {
        ...doc,
        _id: new Types.ObjectId(),
        createdAt: now,
        updatedAt: now,
      };
      alerts.set(created._id.toHexString(), created);
      return Promise.resolve(cloneAlert(created));
    },
    findById: (id) => {
      const found = alerts.get(id);
      return Promise.resolve(found ? cloneAlert(found) : null);
    },
    listByUser: (userId, limit) =>
      Promise.resolve(
        [...alerts.values()]
          .filter((a) => a.triggeredByUserId.toHexString() === userId)
          .slice(0, limit)
          .map(cloneAlert),
      ),
    listForAdmin: (filter, skip, limit) => {
      const all = [...alerts.values()].filter((a) => !filter.status || a.status === filter.status);
      return Promise.resolve({
        items: all.slice(skip, skip + limit).map(cloneAlert),
        total: all.length,
      });
    },
    updateFields: (id, set) => {
      const found = alerts.get(id);
      if (!found) return Promise.resolve(null);
      Object.assign(found, set, { updatedAt: now });
      return Promise.resolve(cloneAlert(found));
    },
    findBookingParticipants: (bookingId) => Promise.resolve(bookings.get(bookingId) ?? null),
  };

  return { alerts, bookings, auditLogs, store, now };
}

describe('SOS workflows, delivery isolation & audit (G10)', () => {
  const passengerId = new Types.ObjectId().toHexString();
  const driverId = new Types.ObjectId().toHexString();
  const strangerId = new Types.ObjectId().toHexString();
  const bookingId = new Types.ObjectId().toHexString();
  const rideId = new Types.ObjectId().toHexString();
  const adminId = new Types.ObjectId().toHexString();

  it('persists SOS even when one contact fails, alerts ops, and omits raw contact PII from audit', async () => {
    const world = createWorld();
    world.bookings.set(bookingId, { rideId, passengerId, driverId });

    const alertOperations = jest.fn(() => Promise.resolve());
    const notifyContact = jest.fn((contact: { name: string }) =>
      contact.name === 'Fail Contact'
        ? Promise.reject(new Error('SMS timeout'))
        : Promise.resolve(),
    );

    const service = createSosService({
      store: world.store,
      clock: () => world.now,
      notifications: { alertOperations, notifyContact },
      audit: (entry) => {
        world.auditLogs.push(entry);
        return Promise.resolve();
      },
    });

    // Unrelated user cannot attach someone else's bookingId (uniform 404).
    await expect(
      service.triggerSos({
        userId: strangerId,
        userRole: 'passenger',
        lat: 21.1702,
        lng: 72.8311,
        bookingId,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    const result = await service.triggerSos({
      userId: passengerId,
      userRole: 'passenger',
      lat: 21.1702,
      lng: 72.8311,
      bookingId,
      note: 'Route changed unexpectedly',
      emergencyContacts: [
        { name: 'Family', phone: '+919876500011', email: 'family@example.com' },
        { name: 'Fail Contact', phone: '+919876500022' },
      ],
    });

    expect(result.alert.status).toBe('triggered');
    expect(result.alert.rideId).toBe(rideId);
    expect(result.delivery).toEqual({
      contactsAttempted: 2,
      contactsNotified: 1,
      contactsFailed: 1,
      operationsNotified: true,
    });
    expect(alertOperations).toHaveBeenCalledTimes(1);

    const auditJson = JSON.stringify(world.auditLogs);
    expect(auditJson).toContain('sos.triggered');
    expect(auditJson).not.toContain('+919876500011');
    expect(auditJson).not.toContain('+919876500022');
    expect(auditJson).not.toContain('family@example.com');
  });

  it('supports escalation and resolution with audit trail and locks terminal alerts', async () => {
    const world = createWorld();
    const alertOperations = jest.fn(() => Promise.resolve());
    const service = createSosService({
      store: world.store,
      clock: () => world.now,
      notifications: { alertOperations, notifyContact: () => Promise.resolve() },
      audit: (entry) => {
        world.auditLogs.push(entry);
        return Promise.resolve();
      },
    });

    const { alert } = await service.triggerSos({
      userId: driverId,
      userRole: 'driver',
      lat: 21.17,
      lng: 72.83,
    });

    const escalated = await service.escalateSos({
      alertId: alert.id,
      adminId,
      reason: 'No phone response after 2 minutes',
    });
    expect(escalated.status).toBe('escalated');
    expect(escalated.escalationLevel).toBe(1);
    expect(alertOperations).toHaveBeenCalledTimes(2);

    const resolved = await service.resolveSos({
      alertId: alert.id,
      adminId,
      status: 'resolved',
      resolutionNote: 'Confirmed passenger and driver safe.',
    });
    expect(resolved.status).toBe('resolved');

    // Terminal state rejects re-escalation and re-resolution.
    await expect(service.escalateSos({ alertId: alert.id, adminId })).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      service.resolveSos({
        alertId: alert.id,
        adminId,
        status: 'false_alarm',
        resolutionNote: 'Change attempt',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(world.auditLogs.map((a) => a.action)).toEqual([
      'sos.triggered',
      'sos.escalated',
      'sos.resolved',
    ]);
  });

  it('enforces sos.read / sos.manage RBAC permissions on admin SOS operations', () => {
    const readGuard = requirePermission('sos.read');
    const manageGuard = requirePermission('sos.manage');
    const invoke = (guard: typeof readGuard, auth: Request['auth']): unknown => {
      let errOut: unknown;
      guard(
        { auth, method: 'GET', path: '/admin/sos/alerts' } as unknown as Request,
        {} as Response,
        (err?: unknown) => {
          errOut = err;
        },
      );
      return errOut;
    };

    expect(
      invoke(readGuard, {
        kind: 'user',
        userId: asId<'User'>(passengerId),
        role: 'passenger',
        sessionId: 's1',
      }),
    ).toMatchObject({ statusCode: 403 });

    const readOnlyAdmin: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-ops',
      permissions: new Set(['sos.read']),
    };
    expect(invoke(readGuard, readOnlyAdmin)).toBeUndefined();
    expect(invoke(manageGuard, readOnlyAdmin)).toMatchObject({ statusCode: 403 });

    const managerAdmin: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-ops',
      permissions: new Set(['sos.read', 'sos.manage']),
    };
    expect(invoke(manageGuard, managerAdmin)).toBeUndefined();
  });
});
