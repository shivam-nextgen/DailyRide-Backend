import type { RequestHandler } from 'express';
import type { Actor } from '@/modules/audit/index.js';
import type { UserRole } from '@/types/enums.js';
import type { SosAlert, SosAlertDocument, SosSeverity, SosStatus } from '../models/sos.model.js';

/** Emergency contact provided alongside a passenger or driver SOS trigger. */
export interface EmergencyContact {
  name: string;
  phone: string;
  email?: string | undefined;
}

/** Public SOS alert representation returned to users and operations admins. */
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

/** Result returned when triggering an emergency SOS alert, including notification counts. */
export interface TriggerSosResult {
  alert: SosAlertDto;
  delivery: {
    contactsAttempted: number;
    contactsNotified: number;
    contactsFailed: number;
    operationsNotified: boolean;
  };
}

/** Command payload to trigger a safety SOS alert. */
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

/** Persistence boundary for SOS alert documents and participant ownership checks. */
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

/** Outbound notification channels invoked when an SOS alert triggers or escalates. */
export interface SosNotificationDeps {
  notifyContact: (contact: EmergencyContact, alert: SosAlertDto) => Promise<void>;
  alertOperations: (alert: SosAlertDto, reason: 'triggered' | 'escalated') => Promise<void>;
}

/** Audit writer hook injected into `createSosService`. */
export type SosAuditWriter = (input: {
  action: string;
  entity: string;
  entityId: string;
  oldValue?: unknown;
  newValue?: unknown;
  actor: Actor;
}) => Promise<void>;

/** Paginated admin list response for SOS alerts. */
export interface PaginatedSosAlerts {
  items: SosAlertDto[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

/** Safety SOS service governing emergency triggering, admin escalation, and resolution. */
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

/** Dependencies required to mount the SOS HTTP router. */
export interface SosRouterDependencies {
  sos: SosService;
  authenticate: RequestHandler;
  authenticateAdmin: RequestHandler;
}
