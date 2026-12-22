import { Schema, type Types } from 'mongoose';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';
import { UserRole } from '../../types/enums.js';
import { z } from 'zod';

export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_ATTACHMENT_SIZE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;
export type AllowedAttachmentMime = (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number];

export const SupportCategory = {
  values: ['booking', 'payment', 'wallet', 'safety', 'driver_conduct', 'app_bug', 'other'] as const,
  schema: z.enum(['booking', 'payment', 'wallet', 'safety', 'driver_conduct', 'app_bug', 'other']),
};
export type SupportCategory = (typeof SupportCategory.values)[number];

export const SupportPriority = {
  values: ['low', 'medium', 'high', 'urgent'] as const,
  schema: z.enum(['low', 'medium', 'high', 'urgent']),
};
export type SupportPriority = (typeof SupportPriority.values)[number];

export const SupportStatus = {
  values: ['open', 'assigned', 'in_progress', 'waiting_user', 'resolved', 'closed'] as const,
  schema: z.enum(['open', 'assigned', 'in_progress', 'waiting_user', 'resolved', 'closed']),
};
export type SupportStatus = (typeof SupportStatus.values)[number];

export const ALLOWED_TICKET_TRANSITIONS: Readonly<Record<SupportStatus, readonly SupportStatus[]>> =
  {
    open: ['assigned', 'in_progress', 'closed'],
    assigned: ['in_progress', 'waiting_user', 'resolved', 'closed'],
    in_progress: ['waiting_user', 'resolved', 'closed'],
    waiting_user: ['in_progress', 'resolved', 'closed'],
    resolved: ['closed', 'open'],
    closed: [],
  };

export function canTransitionTicketStatus(from: SupportStatus, to: SupportStatus): boolean {
  return ALLOWED_TICKET_TRANSITIONS[from].includes(to);
}

export function deriveInitialPriority(category: SupportCategory): SupportPriority {
  if (category === 'safety') return 'urgent';
  if (category === 'payment' || category === 'wallet' || category === 'driver_conduct') {
    return 'high';
  }
  if (category === 'app_bug') return 'low';
  return 'medium';
}

export interface SupportAttachment {
  objectKey: string;
  mimeType: AllowedAttachmentMime;
  sizeBytes: number;
  originalName: string;
}

export interface SupportMessage {
  senderKind: 'user' | 'admin';
  senderId: Types.ObjectId;
  body: string;
  attachments: SupportAttachment[];
  createdAt: Date;
}

/**
 * Customer/driver support ticket with bounded message thread, validated private attachment
 * references, assignment, and strict status lifecycle (v18 indexes).
 */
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

export const SupportTicketModel = defineModel<SupportTicket>('SupportTicket', supportTicketSchema);
