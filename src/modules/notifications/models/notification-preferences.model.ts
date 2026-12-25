import type { Types } from 'mongoose';
import { createSchema, defineModel, refField } from '@/database/index.js';
import type { NotificationChannel } from '@/services/notifications/notification-provider.js';
import type { NotificationCategory } from '../interfaces/notifications.interface.js';

/** User quiet-hours schedule suppressing non-critical promotional notifications. */
export interface QuietHoursConfig {
  enabled: boolean;
  /** Hour in `[0, 23]` in the configured IANA timezone. */
  startHour: number;
  /** Hour in `[0, 23]` in the configured IANA timezone (may wrap past midnight). */
  endHour: number;
  timezone: string;
}

/** Per-user channel, category, and quiet-hours notification preference document. */
export interface NotificationPreference {
  userId: Types.ObjectId;
  channels: Record<NotificationChannel, boolean>;
  categories: {
    transactional: boolean;
    promotional: boolean;
  };
  quietHours?: QuietHoursConfig | undefined;
}

/** Hydrated lean/object representation of a `NotificationPreference` document. */
export type NotificationPreferenceDocument = NotificationPreference & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const notificationPreferenceSchema = createSchema(
  {
    userId: { ...refField('users'), unique: true },
    channels: {
      push: { type: Boolean, required: true, default: true },
      sms: { type: Boolean, required: true, default: true },
      email: { type: Boolean, required: true, default: true },
    },
    categories: {
      transactional: { type: Boolean, required: true, default: true },
      promotional: { type: Boolean, required: true, default: true },
    },
    quietHours: {
      enabled: { type: Boolean, default: false },
      startHour: { type: Number, min: 0, max: 23, default: 22 },
      endHour: { type: Number, min: 0, max: 23, default: 7 },
      timezone: { type: String, trim: true, maxlength: 64, default: 'Asia/Kolkata' },
    },
  },
  { collection: 'notificationPreferences' },
);

/** Mongoose model for `notificationPreferences`. */
export const NotificationPreferenceModel = defineModel<NotificationPreference>(
  'NotificationPreference',
  notificationPreferenceSchema,
);

/** Preference gate outcome for a single notification channel. */
export type PreferenceDecision =
  | { allowed: true }
  | { allowed: false; reason: 'channel_disabled' | 'category_disabled' | 'quiet_hours' };

function getLocalHour(date: Date, timezone: string): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: timezone,
    }).format(date);
    const parsed = Number.parseInt(formatted, 10);
    return Number.isFinite(parsed) ? parsed % 24 : date.getUTCHours();
  } catch {
    return date.getUTCHours();
  }
}

/** Returns true when `now` falls inside the user's configured local quiet-hours window. */
export function isWithinQuietHours(quietHours: QuietHoursConfig | undefined, now: Date): boolean {
  if (!quietHours?.enabled) return false;
  const hour = getLocalHour(now, quietHours.timezone || 'Asia/Kolkata');
  const { startHour, endHour } = quietHours;
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

/**
 * Evaluates whether a notification may be sent on a channel.
 * `critical` always bypasses opt-outs/quiet hours; `transactional` honors channel toggles;
 * `promotional` honors category, channel, and quiet hours.
 */
export function evaluateChannelPreference(
  preference: Pick<NotificationPreference, 'channels' | 'categories' | 'quietHours'> | null,
  category: NotificationCategory,
  channel: NotificationChannel,
  now: Date = new Date(),
): PreferenceDecision {
  if (category === 'critical') return { allowed: true };
  if (!preference) return { allowed: true };
  if (category === 'promotional') {
    if (!preference.categories.promotional) {
      return { allowed: false, reason: 'category_disabled' };
    }
    if (isWithinQuietHours(preference.quietHours, now)) {
      return { allowed: false, reason: 'quiet_hours' };
    }
  }
  if (!preference.channels[channel]) {
    return { allowed: false, reason: 'channel_disabled' };
  }
  return { allowed: true };
}
