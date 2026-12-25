import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/index.js';
import { toSosAlertDto } from '../helpers/sos-mapper.helper.js';
import type {
  SosAuditWriter,
  SosNotificationDeps,
  SosService,
  SosStore,
} from '../interfaces/sos.interface.js';
import { canTransitionSosStatus, type SosStatus } from '../models/sos.model.js';
import { createSosRepository } from '../repositories/sos.repository.js';

/** Default page size for admin SOS listings. */
export const DEFAULT_SOS_PAGE_LIMIT = 20;
/** Maximum page size for admin SOS listings. */
export const MAX_SOS_ADMIN_LIMIT = 100;
/** Maximum recent SOS alerts returned to an authenticated user. */
export const MAX_SOS_USER_LIMIT = 20;

const defaultStore = createSosRepository();

const defaultNotifications: SosNotificationDeps = {
  notifyContact: () => Promise.resolve(),
  alertOperations: () => Promise.resolve(),
};

function generateAlertCode(): string {
  return `SOS-${randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * Creates the emergency SOS service. Persists alerts before dispatches so notification failures
 * never lose a safety trigger, enforces strict ownership/state transitions, and records audit logs
 * without raw contact PII.
 */
export function createSosService(
  deps: {
    store?: SosStore;
    notifications?: SosNotificationDeps;
    audit?: SosAuditWriter;
    clock?: () => Date;
  } = {},
): SosService {
  const store = deps.store ?? defaultStore;
  const notifications = deps.notifications ?? defaultNotifications;
  const writeAudit: SosAuditWriter = deps.audit ?? ((entry) => recordAudit(entry));
  const now = deps.clock ?? (() => new Date());

  return {
    async triggerSos(input) {
      let resolvedRideId = input.rideId;
      if (input.bookingId) {
        const booking = await store.findBookingParticipants(input.bookingId);
        // Uniform 404 prevents third parties from probing arbitrary booking IDs.
        if (
          !booking ||
          (booking.passengerId !== input.userId && booking.driverId !== input.userId)
        ) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        resolvedRideId = booking.rideId;
      }

      const created = await store.create({
        alertCode: generateAlertCode(),
        triggeredByUserId: new Types.ObjectId(input.userId),
        triggeredByRole: input.userRole,
        ...(resolvedRideId ? { rideId: new Types.ObjectId(resolvedRideId) } : {}),
        ...(input.bookingId ? { bookingId: new Types.ObjectId(input.bookingId) } : {}),
        location: { type: 'Point', coordinates: [input.lng, input.lat] },
        status: 'triggered',
        severity: 'critical',
        ...(input.note ? { note: input.note.trim() } : {}),
        emergencyContactsNotified: 0,
        operationsNotified: false,
        escalationLevel: 0,
      });

      const initialDto = toSosAlertDto(created);
      const contacts = input.emergencyContacts ?? [];

      const [opsOutcome, ...contactOutcomes] = await Promise.allSettled([
        notifications.alertOperations(initialDto, 'triggered'),
        ...contacts.map((contact) => notifications.notifyContact(contact, initialDto)),
      ]);

      const operationsNotified = opsOutcome.status === 'fulfilled';
      const contactsNotified = contactOutcomes.filter((o) => o.status === 'fulfilled').length;
      const contactsFailed = contacts.length - contactsNotified;

      const updated =
        (await store.updateFields(initialDto.id, {
          emergencyContactsNotified: contactsNotified,
          operationsNotified,
        })) ?? created;
      const finalDto = toSosAlertDto(updated);

      // Never store raw emergency contact phone numbers or emails in the audit trail.
      await writeAudit({
        action: 'sos.triggered',
        entity: 'sosAlerts',
        entityId: finalDto.id,
        newValue: {
          alertCode: finalDto.alertCode,
          status: finalDto.status,
          severity: finalDto.severity,
          rideId: finalDto.rideId,
          bookingId: finalDto.bookingId,
          contactsAttempted: contacts.length,
          contactsNotified,
          operationsNotified,
        },
        actor: {
          type: 'user',
          id: input.userId,
          ...(input.ip ? { ip: input.ip } : {}),
        },
      });

      return {
        alert: finalDto,
        delivery: {
          contactsAttempted: contacts.length,
          contactsNotified,
          contactsFailed,
          operationsNotified,
        },
      };
    },

    async listMyAlerts(userId, limit = MAX_SOS_USER_LIMIT) {
      const bounded = Math.min(MAX_SOS_USER_LIMIT, Math.max(1, Math.trunc(limit)));
      const docs = await store.listByUser(userId, bounded);
      return docs.map(toSosAlertDto);
    },

    async listAdminAlerts(input) {
      const page = Math.max(1, Math.trunc(input.page ?? 1));
      const limit = Math.min(
        MAX_SOS_ADMIN_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? DEFAULT_SOS_PAGE_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const filter: { status?: SosStatus } = {};
      if (input.status) filter.status = input.status;
      const { items, total } = await store.listForAdmin(filter, skip, limit);
      return {
        items: items.map(toSosAlertDto),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async escalateSos(input) {
      const existing = await store.findById(input.alertId);
      if (!existing) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const previousStatus = existing.status;
      if (previousStatus !== 'escalated' && !canTransitionSosStatus(previousStatus, 'escalated')) {
        throw new AppError('CONFLICT', `Cannot escalate SOS alert in "${previousStatus}" status`);
      }

      const nextLevel = existing.escalationLevel + 1;
      const updated = await store.updateFields(input.alertId, {
        status: 'escalated',
        escalationLevel: nextLevel,
        escalatedAt: now(),
        ...(input.reason ? { escalationReason: input.reason.trim() } : {}),
      });
      if (!updated) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const dto = toSosAlertDto(updated);

      await notifications.alertOperations(dto, 'escalated').catch(() => undefined);

      await writeAudit({
        action: 'sos.escalated',
        entity: 'sosAlerts',
        entityId: dto.id,
        oldValue: { status: previousStatus, escalationLevel: existing.escalationLevel },
        newValue: {
          status: dto.status,
          escalationLevel: dto.escalationLevel,
          escalationReason: dto.escalationReason,
        },
        actor: {
          type: 'admin',
          id: input.adminId,
          ...(input.ip ? { ip: input.ip } : {}),
        },
      });
      return dto;
    },

    async resolveSos(input) {
      const existing = await store.findById(input.alertId);
      if (!existing) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const previousStatus = existing.status;
      if (!canTransitionSosStatus(previousStatus, input.status)) {
        throw new AppError(
          'CONFLICT',
          `Cannot mark SOS alert "${input.status}" from "${previousStatus}"`,
        );
      }

      const updated = await store.updateFields(input.alertId, {
        status: input.status,
        resolvedBy: new Types.ObjectId(input.adminId),
        resolvedAt: now(),
        resolutionNote: input.resolutionNote.trim(),
      });
      if (!updated) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const dto = toSosAlertDto(updated);

      await writeAudit({
        action: input.status === 'resolved' ? 'sos.resolved' : 'sos.false_alarm',
        entity: 'sosAlerts',
        entityId: dto.id,
        oldValue: { status: previousStatus },
        newValue: { status: dto.status, resolutionNote: dto.resolutionNote },
        actor: {
          type: 'admin',
          id: input.adminId,
          ...(input.ip ? { ip: input.ip } : {}),
        },
      });
      return dto;
    },
  };
}
