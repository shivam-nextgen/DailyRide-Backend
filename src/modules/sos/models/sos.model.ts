import { Schema, type Types } from 'mongoose';
import { z } from 'zod';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '@/database/index.js';
import { UserRole } from '@/types/enums.js';

/** SOS lifecycle states. */
export const SosStatus = {
  values: ['triggered', 'acknowledged', 'escalated', 'resolved', 'false_alarm'] as const,
  schema: z.enum(['triggered', 'acknowledged', 'escalated', 'resolved', 'false_alarm']),
};
export type SosStatus = (typeof SosStatus.values)[number];

/** SOS alert urgency tiers. */
export const SosSeverity = {
  values: ['high', 'critical'] as const,
  schema: z.enum(['high', 'critical']),
};
export type SosSeverity = (typeof SosSeverity.values)[number];

/** State-machine transition map governing SOS escalation and closure. */
export const ALLOWED_SOS_TRANSITIONS: Readonly<Record<SosStatus, readonly SosStatus[]>> = {
  triggered: ['acknowledged', 'escalated', 'resolved', 'false_alarm'],
  acknowledged: ['escalated', 'resolved', 'false_alarm'],
  escalated: ['resolved', 'false_alarm'],
  resolved: [],
  false_alarm: [],
};

/** Checks whether transitioning an SOS alert from `from` to `to` is permitted. */
export function canTransitionSosStatus(from: SosStatus, to: SosStatus): boolean {
  return ALLOWED_SOS_TRANSITIONS[from].includes(to);
}

/** Safety-critical SOS alert document stored in `sosAlerts`. */
export interface SosAlert {
  alertCode: string;
  triggeredByUserId: Types.ObjectId;
  triggeredByRole: UserRole;
  rideId?: Types.ObjectId | undefined;
  bookingId?: Types.ObjectId | undefined;
  location: { type: 'Point'; coordinates: [number, number] };
  status: SosStatus;
  severity: SosSeverity;
  note?: string | undefined;
  emergencyContactsNotified: number;
  operationsNotified: boolean;
  escalationLevel: number;
  escalationReason?: string | undefined;
  escalatedAt?: Date | undefined;
  acknowledgedBy?: Types.ObjectId | undefined;
  acknowledgedAt?: Date | undefined;
  resolvedBy?: Types.ObjectId | undefined;
  resolvedAt?: Date | undefined;
  resolutionNote?: string | undefined;
}

/** Hydrated lean/object representation of an `SosAlert` document. */
export type SosAlertDocument = SosAlert & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const pointSchema = new Schema(
  {
    type: { type: String, enum: ['Point'], required: true },
    coordinates: { type: [Number], required: true },
  },
  { _id: false },
);

const sosAlertSchema = createSchema(
  {
    alertCode: { type: String, required: true, trim: true, maxlength: 32, immutable: true },
    triggeredByUserId: { ...refField('users'), immutable: true },
    triggeredByRole: { ...enumField(UserRole), immutable: true },
    rideId: { ...refField('rides', { required: false }), immutable: true },
    bookingId: { ...refField('bookings', { required: false }), immutable: true },
    location: { type: pointSchema, required: true },
    status: enumField(SosStatus, { default: 'triggered' }),
    severity: enumField(SosSeverity, { default: 'critical' }),
    note: { type: String, trim: true, maxlength: 500 },
    emergencyContactsNotified: countField({ default: 0 }),
    operationsNotified: { type: Boolean, required: true, default: false },
    escalationLevel: countField({ default: 0 }),
    escalationReason: { type: String, trim: true, maxlength: 500 },
    escalatedAt: { type: Date },
    acknowledgedBy: { ...refField('admins', { required: false }) },
    acknowledgedAt: { type: Date },
    resolvedBy: { ...refField('admins', { required: false }) },
    resolvedAt: { type: Date },
    resolutionNote: { type: String, trim: true, maxlength: 500 },
  },
  { collection: 'sosAlerts' },
);

lockFields(sosAlertSchema, [
  'alertCode',
  'triggeredByUserId',
  'triggeredByRole',
  'rideId',
  'bookingId',
]);

/** Mongoose model for SOS alerts. */
export const SosAlertModel = defineModel<SosAlert>('SosAlert', sosAlertSchema);
