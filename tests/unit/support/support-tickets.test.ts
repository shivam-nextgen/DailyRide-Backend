import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { requirePermission } from '../../../src/middlewares/authorize.js';
import { asId } from '../../../src/types/ids.js';
import {
  canTransitionTicketStatus,
  deriveInitialPriority,
  type SupportTicket,
  type SupportTicketDocument,
} from '../../../src/modules/support/support-ticket.model.js';
import {
  createSupportTicketService,
  type SupportTicketStore,
} from '../../../src/modules/support/support-ticket.service.js';

function cloneDoc(doc: SupportTicketDocument): SupportTicketDocument {
  return {
    ...doc,
    messages: doc.messages.map((m) => ({
      ...m,
      attachments: m.attachments.map((a) => ({ ...a })),
    })),
  };
}

function createWorld() {
  const tickets = new Map<string, SupportTicketDocument>();
  const now = new Date('2026-12-22T10:30:00.000Z');

  const store: SupportTicketStore = {
    create: (doc: SupportTicket) => {
      const created: SupportTicketDocument = {
        ...doc,
        _id: new Types.ObjectId(),
        createdAt: now,
        updatedAt: now,
      };
      tickets.set(created._id.toHexString(), created);
      return Promise.resolve(cloneDoc(created));
    },
    findById: (id) => {
      const found = tickets.get(id);
      return Promise.resolve(found ? cloneDoc(found) : null);
    },
    listByUser: (userId, skip, limit) => {
      const all = [...tickets.values()].filter((t) => t.userId.toHexString() === userId);
      return Promise.resolve({
        items: all.slice(skip, skip + limit).map(cloneDoc),
        total: all.length,
      });
    },
    listForAdmin: (filter, skip, limit) => {
      const all = [...tickets.values()].filter((t) => {
        if (filter.status && t.status !== filter.status) return false;
        if (filter.priority && t.priority !== filter.priority) return false;
        if (filter.assignedAdminId && t.assignedAdminId?.toHexString() !== filter.assignedAdminId) {
          return false;
        }
        return true;
      });
      return Promise.resolve({
        items: all.slice(skip, skip + limit).map(cloneDoc),
        total: all.length,
      });
    },
    appendMessage: (id, msg, nextStatus) => {
      const found = tickets.get(id);
      if (!found) return Promise.resolve(null);
      found.messages.push(msg);
      if (nextStatus) found.status = nextStatus;
      found.updatedAt = now;
      return Promise.resolve(cloneDoc(found));
    },
    updateFields: (id, set) => {
      const found = tickets.get(id);
      if (!found) return Promise.resolve(null);
      Object.assign(found, set, { updatedAt: now });
      return Promise.resolve(cloneDoc(found));
    },
  };

  return { tickets, store, now };
}

describe('Support tickets lifecycle & permissions (G09)', () => {
  const userA = new Types.ObjectId().toHexString();
  const userB = new Types.ObjectId().toHexString();
  const adminId = new Types.ObjectId().toHexString();

  it('auto-prioritizes categories, enforces attachment ownership, and blocks cross-user IDOR', async () => {
    expect(deriveInitialPriority('safety')).toBe('urgent');
    expect(deriveInitialPriority('payment')).toBe('high');
    expect(deriveInitialPriority('app_bug')).toBe('low');

    const world = createWorld();
    const service = createSupportTicketService({ store: world.store, clock: () => world.now });

    // Cross-user / traversal attachment key rejected with 403.
    await expect(
      service.createTicket({
        userId: userA,
        userRole: 'passenger',
        category: 'payment',
        subject: 'Double debit',
        description: 'Charged twice on Surat trip',
        attachments: [
          {
            objectKey: `support/${userB}/secret.png`,
            mimeType: 'image/png',
            sizeBytes: 1024,
            originalName: 'secret.png',
          },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    const created = await service.createTicket({
      userId: userA,
      userRole: 'passenger',
      category: 'payment',
      subject: 'Wallet top-up missing',
      description: 'Paid Rs 500 via UPI, not credited yet.',
      attachments: [
        {
          objectKey: `support/${userA}/receipt.png`,
          mimeType: 'image/png',
          sizeBytes: 2048,
          originalName: 'receipt.png',
        },
      ],
    });
    expect(created.priority).toBe('high');
    expect(created.status).toBe('open');
    expect(created.messages).toHaveLength(1);

    // Other user cannot read or reply (uniform 404).
    await expect(service.getMyTicket(created.id, userB)).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.addUserMessage({ ticketId: created.id, senderId: userB, body: 'Hijack' }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('enforces assignment, status state machine, waiting_user auto-resume, and closed lock', async () => {
    expect(canTransitionTicketStatus('open', 'assigned')).toBe(true);
    expect(canTransitionTicketStatus('closed', 'in_progress')).toBe(false);

    const world = createWorld();
    const service = createSupportTicketService({ store: world.store, clock: () => world.now });

    const t = await service.createTicket({
      userId: userA,
      userRole: 'driver',
      category: 'booking',
      subject: 'Fare dispute',
      description: 'Actual distance was longer than quoted.',
    });

    // Cannot jump straight from open -> resolved.
    await expect(
      service.transitionStatus({ ticketId: t.id, status: 'resolved' }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const assigned = await service.assignTicket({ ticketId: t.id, assignedAdminId: adminId });
    expect(assigned.status).toBe('assigned');
    expect(assigned.assignedAdminId).toBe(adminId);

    const waiting = await service.transitionStatus({ ticketId: t.id, status: 'waiting_user' });
    expect(waiting.status).toBe('waiting_user');

    // User reply auto-transitions waiting_user -> in_progress.
    const resumed = await service.addUserMessage({
      ticketId: t.id,
      senderId: userA,
      body: 'Uploaded route screenshot.',
    });
    expect(resumed.status).toBe('in_progress');
    expect(resumed.messages).toHaveLength(2);

    const resolved = await service.transitionStatus({
      ticketId: t.id,
      status: 'resolved',
      resolutionNote: 'Fare adjusted manually.',
    });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolvedAt).not.toBeNull();

    const closed = await service.transitionStatus({ ticketId: t.id, status: 'closed' });
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).not.toBeNull();

    // Closed tickets reject new messages and re-assignment.
    await expect(
      service.addAdminReply({ ticketId: t.id, senderId: adminId, body: 'Late note' }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      service.assignTicket({ ticketId: t.id, assignedAdminId: adminId }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('enforces support.read / support.manage admin permissions cleanly', () => {
    const readGuard = requirePermission('support.read');
    const manageGuard = requirePermission('support.manage');
    const callGuard = (guard: typeof readGuard, auth: Request['auth']): unknown => {
      let captured: unknown;
      guard(
        { auth, method: 'GET', path: '/admin/support/tickets' } as unknown as Request,
        {} as Response,
        (err?: unknown) => {
          captured = err;
        },
      );
      return captured;
    };

    // Passenger denied on admin queue.
    expect(
      callGuard(readGuard, {
        kind: 'user',
        userId: asId<'User'>(userA),
        role: 'passenger',
        sessionId: 'sess-1',
      }),
    ).toMatchObject({ statusCode: 403 });

    // Admin with support.read only can read but cannot manage.
    const readOnlyAdmin: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-support',
      permissions: new Set(['support.read']),
    };
    expect(callGuard(readGuard, readOnlyAdmin)).toBeUndefined();
    expect(callGuard(manageGuard, readOnlyAdmin)).toMatchObject({ statusCode: 403 });

    // Admin with support.manage passes.
    const managerAdmin: Request['auth'] = {
      kind: 'admin',
      adminId: asId<'Admin'>(adminId),
      roleId: 'role-support',
      permissions: new Set(['support.read', 'support.manage']),
    };
    expect(callGuard(manageGuard, managerAdmin)).toBeUndefined();
  });
});
