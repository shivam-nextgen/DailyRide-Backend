import { Schema, type Types } from 'mongoose';
import { z } from 'zod';
import { createSchema, defineModel, enumField, lockFields, refField } from '@/database/index.js';
import { UserRole } from '@/types/enums.js';

/** Maximum attachments allowed per support message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
/** Maximum size per uploaded attachment (5 MiB). */
export const MAX_ATTACHMENT_SIZE_BYTES = 5 * 1024 * 1024;
/** Allowed attachment MIME types for support tickets. */
export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;
export type AllowedAttachmentMime = (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number];

/** Support ticket category enum. */
export const SupportCategory = {
  values: ['booking', 'payment', 'wallet', 'safety', 'driver_conduct', 'app_bug', 'other'] as const,
  schema: z.enum(['booking', 'payment', 'wallet', 'safety', 'driver_conduct', 'app_bug', 'other']),
};
export type SupportCategory = (typeof SupportCategory.values)[number];

/** Support ticket urgency priority levels. */
export const SupportPriority = {
  values: ['low', 'medium', 'high', 'urgent'] as const,
  schema: z.enum(['low', 'medium', 'high', 'urgent']),
};
export type SupportPriority = (typeof SupportPriority.values)[number];

/** Support ticket workflow statuses. */
export const SupportStatus = {
  values: ['open', 'assigned', 'in_progress', 'waiting_user', 'resolved', 'closed'] as const,
  schema: z.enum(['open', 'assigned', 'in_progress', 'waiting_user', 'resolved', 'closed']),
};
export type SupportStatus = (typeof SupportStatus.values)[number];

/** Allowed workflow transitions between support ticket statuses. */
export const ALLOWED_TICKET_TRANSITIONS: Readonly<Record<SupportStatus, readonly SupportStatus[]>> =
  {
    open: ['assigned', 'in_progress', 'closed'],
    assigned: ['in_progress', 'waiting_user', 'resolved', 'closed'],
    in_progress: ['waiting_user', 'resolved', 'closed'],
    waiting_user: ['in_progress', 'resolved', 'closed'],
    resolved: ['closed', 'open'],
    closed: [],
  };

/** Checks whether transitioning a ticket from `from` to `to` is valid. */
export function canTransitionTicketStatus(from: SupportStatus, to: SupportStatus): boolean {
  return ALLOWED_TICKET_TRANSITIONS[from].includes(to);
}

/** Derives initial ticket priority from its category (`safety` -> `urgent`). */
export function deriveInitialPriority(category: SupportCategory): SupportPriority {
  if (category === 'safety') return 'urgent';
  if (category === 'payment' || category === 'wallet' || category === 'driver_conduct') {
    return 'high';
  }
  if (category === 'app_bug') return 'low';
  return 'medium';
}

/** Private object-storage attachment metadata attached to a support message. */
export interface SupportAttachment {
  objectKey: string;
  mimeType: AllowedAttachmentMime;
  sizeBytes: number;
  originalName: string;
}

/** Single message inside a bounded support ticket thread. */
export interface SupportMessage {
  senderKind: 'user' | 'admin';
  senderId: Types.ObjectId;
  body: string;
  attachments: SupportAttachment[];
  createdAt: Date;
}

/** Customer/driver support ticket document stored in `supportTickets`. */
export interface SupportTicket {
  ticketCode: string;
  userId: Types.ObjectId;
  userRole: UserRole;
  category: SupportCategory;
  priority: SupportPriority;
  status: SupportStatus;
  subject: string;
  description: string;
  bookingId?: Types.ObjectId | undefined;
  rideId?: Types.ObjectId | undefined;
  assignedAdminId?: Types.ObjectId | undefined;
  resolutionNote?: string | undefined;
  messages: SupportMessage[];
  resolvedAt?: Date | undefined;
  closedAt?: Date | undefined;
}

/** Hydrated lean/object representation of a `SupportTicket` document. */
export type SupportTicketDocument = SupportTicket & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const attachmentSchema = new Schema(
  {
    objectKey: { type: String, required: true, trim: true, maxlength: 256 },
    mimeType: { type: String, required: true, enum: ALLOWED_ATTACHMENT_MIME_TYPES },
    sizeBytes: { type: Number, required: true, min: 1, max: MAX_ATTACHMENT_SIZE_BYTES },
    originalName: { type: String, required: true, trim: true, maxlength: 120 },
  },
  { _id: false },
);

const messageSchema = new Schema(
  {
    senderKind: { type: String, required: true, enum: ['user', 'admin'] },
    senderId: { type: Schema.Types.ObjectId, required: true },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    attachments: { type: [attachmentSchema], default: [] },
    createdAt: { type: Date, required: true },
  },
  { _id: false },
);

const supportTicketSchema = createSchema(
  {
    ticketCode: { type: String, required: true, trim: true, maxlength: 32, immutable: true },
    userId: { ...refField('users'), immutable: true },
    userRole: { ...enumField(UserRole), immutable: true },
    category: enumField(SupportCategory),
    priority: enumField(SupportPriority, { default: 'medium' }),
    status: enumField(SupportStatus, { default: 'open' }),
    subject: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    bookingId: { ...refField('bookings', { required: false }) },
    rideId: { ...refField('rides', { required: false }) },
    assignedAdminId: { ...refField('admins', { required: false }) },
    resolutionNote: { type: String, trim: true, maxlength: 1000 },
    messages: { type: [messageSchema], default: [] },
    resolvedAt: { type: Date },
    closedAt: { type: Date },
  },
  { collection: 'supportTickets' },
);

lockFields(supportTicketSchema, ['ticketCode', 'userId', 'userRole']);

/** Mongoose model for support tickets. */
export const SupportTicketModel = defineModel<SupportTicket>('SupportTicket', supportTicketSchema);
