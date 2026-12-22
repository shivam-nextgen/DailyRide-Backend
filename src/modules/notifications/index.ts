export {
  createFakeEmailProvider,
  createFakePushProvider,
  createFakeSmsNotificationProvider,
  type FakeProviderOptions,
  type NotificationProviderMap,
} from '../../services/notifications/adapters.js';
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
} from '../../services/notifications/notification-provider.js';
export {
  createNotificationDispatcher,
  type ChannelDeliveryOutcome,
  type DispatchNotificationInput,
  type DispatchReport,
  type NotificationDispatcherDeps,
  type NotificationRecipients,
} from './notification-dispatch.service.js';
export {
  evaluateChannelPreference,
  isWithinQuietHours,
  NotificationPreferenceModel,
  type NotificationPreference,
  type NotificationPreferenceDocument,
  type PreferenceDecision,
  type QuietHoursConfig,
} from './notification-preferences.model.js';
export {
  getNotificationTemplate,
  NOTIFICATION_TEMPLATES,
  renderNotificationTemplate,
  type LocalizedText,
  type NotificationCategory,
  type NotificationTemplate,
  type NotificationTemplateId,
  type RenderedNotification,
} from './templates.js';
