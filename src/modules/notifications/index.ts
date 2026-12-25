export {
  createFakeEmailProvider,
  createFakePushProvider,
  createFakeSmsNotificationProvider,
  type FakeProviderOptions,
  type NotificationProviderMap,
} from '@/services/notifications/adapters.js';
export {
  DEFAULT_NOTIFICATION_POLICY,
  NotificationProviderError,
  withNotificationResilience,
  type NotificationChannel,
  type NotificationErrorCode,
  type NotificationMessage,
  type NotificationProvider,
  type NotificationResilienceDeps,
  type NotificationRetryPolicy,
  type NotificationSendOptions,
  type NotificationSendResult,
} from '@/services/notifications/notification-provider.js';
export {
  getNotificationTemplate,
  NOTIFICATION_TEMPLATES,
  renderNotificationTemplate,
  type NotificationTemplateId,
} from './helpers/notification-templates.helper.js';
export type {
  ChannelDeliveryOutcome,
  DispatchNotificationInput,
  DispatchReport,
  LocalizedText,
  NotificationCategory,
  NotificationDispatcherDeps,
  NotificationRecipients,
  NotificationTemplate,
  RenderedNotification,
} from './interfaces/notifications.interface.js';
export {
  evaluateChannelPreference,
  isWithinQuietHours,
  NotificationPreferenceModel,
  type NotificationPreference,
  type NotificationPreferenceDocument,
  type PreferenceDecision,
  type QuietHoursConfig,
} from './models/notification-preferences.model.js';
export { createNotificationDispatcher } from './services/notification-dispatch.service.js';
