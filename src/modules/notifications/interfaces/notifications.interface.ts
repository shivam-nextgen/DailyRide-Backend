import type { Logger } from 'pino';
import type { NotificationProviderMap } from '@/services/notifications/adapters.js';
import type { NotificationChannel } from '@/services/notifications/notification-provider.js';
import type { Language } from '@/types/enums.js';
import type { NotificationTemplateId } from '../helpers/notification-templates.helper.js';
import type { NotificationPreference } from '../models/notification-preferences.model.js';

/** Notification urgency and preference enforcement tier. */
export type NotificationCategory = 'critical' | 'transactional' | 'promotional';

/** Localized title and body text pair for a single notification locale. */
export interface LocalizedText {
  title: string;
  body: string;
}

/** Multi-locale notification template definition. */
export interface NotificationTemplate {
  readonly id: string;
  readonly category: NotificationCategory;
  readonly defaultChannels: readonly NotificationChannel[];
  readonly locales: Readonly<Record<Language, LocalizedText>>;
}

/** Per-channel recipient address map keyed by `NotificationChannel`. */
export type NotificationRecipients = Partial<Record<NotificationChannel, string>>;

/** Command payload passed to `NotificationDispatcher.dispatch`. */
export interface DispatchNotificationInput {
  userId: string;
  templateId: NotificationTemplateId;
  variables: Record<string, string | number | boolean>;
  recipients: NotificationRecipients;
  locale?: Language | undefined;
  /** Override template's default channels if needed. */
  channels?: readonly NotificationChannel[] | undefined;
  /** Optional deep-link or metadata values for push payloads. */
  data?: Record<string, string> | undefined;
  /** Stable logical event key used to construct per-channel idempotency keys. */
  idempotencyKey?: string | undefined;
  correlationId?: string | undefined;
}

/** Outcome of dispatching a notification over a single delivery channel. */
export interface ChannelDeliveryOutcome {
  channel: NotificationChannel;
  status: 'delivered' | 'skipped' | 'failed';
  provider?: string | undefined;
  providerMessageId?: string | undefined;
  attempts?: number | undefined;
  reason?: string | undefined;
  retryable?: boolean | undefined;
}

/** Aggregate multi-channel dispatch result returned by `NotificationDispatcher.dispatch`. */
export interface DispatchReport {
  templateId: NotificationTemplateId;
  locale: Language;
  outcomes: ChannelDeliveryOutcome[];
  deliveredCount: number;
  skippedCount: number;
  failedCount: number;
  /** True when at least one channel failed transiently so a BullMQ worker may retry safely. */
  hasRetryableFailure: boolean;
}

/** Dependencies required by `createNotificationDispatcher`. */
export interface NotificationDispatcherDeps {
  providers: NotificationProviderMap;
  loadPreferences: (
    userId: string,
  ) => Promise<Pick<NotificationPreference, 'channels' | 'categories' | 'quietHours'> | null>;
  logger: Logger;
  /** Called when push reports an unregistered token so the caller can prune the device token. */
  onUnregisteredToken?: (userId: string, token: string) => Promise<void>;
  clock?: () => Date;
}

/** Result produced when interpolating variables into a localized notification template. */
export interface RenderedNotification {
  templateId: string;
  category: NotificationCategory;
  locale: Language;
  title: string;
  body: string;
  defaultChannels: readonly NotificationChannel[];
}
