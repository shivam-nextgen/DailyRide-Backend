import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { UserRole } from '../../types/enums.js';
import type { Actor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import { BookingModel } from '../bookings/booking.model.js';
import {
  canTransitionSosStatus,
  SosAlertModel,
  type SosAlert,
  type SosAlertDocument,
  type SosSeverity,
  type SosStatus,
} from './sos.model.js';

export const DEFAULT_SOS_PAGE_LIMIT = 20;
export const MAX_SOS_ADMIN_LIMIT = 100;
export const MAX_SOS_USER_LIMIT = 20;

export interface EmergencyContact {
  name: string;
  phone: string;
  email?: string | undefined;
}

export interface SosAlertDto {
  id: string;
  alertCode: string;
  triggeredByUserId: string;
  triggeredByRole: UserRole;
  rideId: string | null;
  bookingId: string | null;
  location: { lat: number; lng: number };
  status: SosStatus;
  severity: SosSeverity;
  note: string | null;
  emergencyContactsNotified: number;
  operationsNotified: boolean;
  escalationLevel: number;
  escalationReason: string | null;
  escalatedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerSosResult {
  alert: SosAlertDto;
  delivery: {
    contactsAttempted: number;
    contactsNotified: number;
    contactsFailed: number;
    operationsNotified: boolean;
  };
}

export interface TriggerSosInput {
  userId: string;
  userRole: UserRole;
  lat: number;
  lng: number;
  bookingId?: string | undefined;
  rideId?: string | undefined;
  note?: string | undefined;
  emergencyContacts?: EmergencyContact[] | undefined;
  ip?: string | undefined;
}

export interface SosStore {
  create(doc: SosAlert): Promise<SosAlertDocument>;
  findById(alertId: string): Promise<SosAlertDocument | null>;
  listByUser(userId: string, limit: number): Promise<SosAlertDocument[]>;
  listForAdmin(
    filter: { status?: SosStatus },
    skip: number,
    limit: number,
  ): Promise<{ items: SosAlertDocument[]; total: number }>;
  updateFields(alertId: string, set: Record<string, unknown>): Promise<SosAlertDocument | null>;
  findBookingParticipants(
    bookingId: string,
  ): Promise<{ rideId: string; passengerId: string; driverId: string } | null>;
}

const defaultStore: SosStore = {
  async create(doc) {
    const created = await SosAlertModel.create(doc);
    return created.toObject() as unknown as SosAlertDocument;
  },
  async findById(alertId) {
    if (!Types.ObjectId.isValid(alertId)) return null;
    return SosAlertModel.findById(alertId).lean<SosAlertDocument>().exec();
  },
  async listByUser(userId, limit) {
    return SosAlertModel.find({ triggeredByUserId: new Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean<SosAlertDocument[]>()
      .exec();
  },
  async listForAdmin(filter, skip, limit) {
    const query: Record<string, unknown> = {};
    if (filter.status) query.status = filter.status;
    const [items, total] = await Promise.all([
      SosAlertModel.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean<SosAlertDocument[]>()
        .exec(),
      SosAlertModel.countDocuments(query).exec(),
    ]);
    return { items, total };
  },
  async updateFields(alertId, set) {
    return SosAlertModel.findByIdAndUpdate(alertId, { $set: set }, { returnDocument: 'after' })
      .lean<SosAlertDocument>()
      .exec();
  },
  async findBookingParticipants(bookingId) {
    if (!Types.ObjectId.isValid(bookingId)) return null;
    const doc = await BookingModel.findById(bookingId)
      .select({ rideId: 1, passengerId: 1, driverId: 1 })
      .lean()
      .exec();
    if (!doc) return null;
    return {
      rideId: doc.rideId.toHexString(),
      passengerId: doc.passengerId.toHexString(),
      driverId: doc.driverId.toHexString(),
    };
  },
};

export interface SosNotificationDeps {
  notifyContact: (contact: EmergencyContact, alert: SosAlertDto) => Promise<void>;
  alertOperations: (alert: SosAlertDto, reason: 'triggered' | 'escalated') => Promise<void>;
}

const defaultNotifications: SosNotificationDeps = {
  notifyContact: () => Promise.resolve(),
  alertOperations: () => Promise.resolve(),
};

export type SosAuditWriter = (input: {
  action: string;
  entity: string;
  entityId: string;
  oldValue?: unknown;
  newValue?: unknown;
  actor: Actor;
}) => Promise<void>;

function generateAlertCode(): string {
  return `SOS-${randomBytes(4).toString('hex').toUpperCase()}`;
}

function toDto(doc: SosAlertDocument): SosAlertDto {
  const [lng, lat] = doc.location.coordinates;
  return {
    id: doc._id.toHexString(),
    alertCode: doc.alertCode,
    triggeredByUserId: doc.triggeredByUserId.toHexString(),
    triggeredByRole: doc.triggeredByRole,
    rideId: doc.rideId?.toHexString() ?? null,
    bookingId: doc.bookingId?.toHexString() ?? null,
    location: { lat, lng },
    status: doc.status,
    severity: doc.severity,
    note: doc.note ?? null,
    emergencyContactsNotified: doc.emergencyContactsNotified,
    operationsNotified: doc.operationsNotified,
    escalationLevel: doc.escalationLevel,
    escalationReason: doc.escalationReason ?? null,
    escalatedAt: doc.escalatedAt?.toISOString() ?? null,
    resolvedBy: doc.resolvedBy?.toHexString() ?? null,
    resolvedAt: doc.resolvedAt?.toISOString() ?? null,
    resolutionNote: doc.resolutionNote ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export interface PaginatedSosAlerts {
  items: SosAlertDto[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

export interface SosService {
  triggerSos(input: TriggerSosInput): Promise<TriggerSosResult>;
  listMyAlerts(userId: string, limit?: number): Promise<SosAlertDto[]>;
  listAdminAlerts(input: {
    status?: SosStatus;
    page?: number;
    limit?: number;
  }): Promise<PaginatedSosAlerts>;
  escalateSos(input: {
    alertId: string;
    adminId: string;
    reason?: string | undefined;
    ip?: string | undefined;
  }): Promise<SosAlertDto>;
  resolveSos(input: {
    alertId: string;
    adminId: string;
    status: 'resolved' | 'false_alarm';
    resolutionNote: string;
    ip?: string | undefined;
  }): Promise<SosAlertDto>;
}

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

      // Persist alert FIRST so downstream notification outages never lose an emergency SOS.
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

      const initialDto = toDto(created);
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
      const finalDto = toDto(updated);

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
      return docs.map(toDto);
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
      return { items: items.map(toDto), page, limit, total, hasNext: skip + items.length < total };
    },

    async escalateSos(input) {
      const existing = await store.findById(input.alertId);
      if (!existing) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const previousStatus = existing.status;
      if (previousStatus !== 'escalated' && !canTransitionSosStatus(previousStatus, 'escalated')) {
        throw new AppError('CONFLICT', `Cannot escalate SOS alert in "${previousStatus}" status`);
      }

      const nextLevel = existing.escalationLevel + 1;
      const timestamp = now();
      const updated = await store.updateFields(input.alertId, {
        status: 'escalated',
        escalationLevel: nextLevel,
        escalatedAt: timestamp,
        ...(input.reason ? { escalationReason: input.reason.trim() } : {}),
      });
      if (!updated) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const dto = toDto(updated);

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

      const timestamp = now();
      const updated = await store.updateFields(input.alertId, {
        status: input.status,
        resolvedBy: new Types.ObjectId(input.adminId),
        resolvedAt: timestamp,
        resolutionNote: input.resolutionNote.trim(),
      });
      if (!updated) throw new AppError('NOT_FOUND', 'SOS alert not found');
      const dto = toDto(updated);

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
