import { randomUUID } from 'node:crypto';
import type {
  NotificationChannel,
  NotificationMessage,
  NotificationProvider,
  NotificationSendOptions,
  NotificationSendResult,
} from './notification-provider.js';

export interface FakeProviderOptions {
  name?: string;
  onSend?: (
    message: NotificationMessage,
    options?: NotificationSendOptions,
  ) => Promise<void> | void;
}

function createFakeChannelProvider(
  channel: NotificationChannel,
  defaultName: string,
  options: FakeProviderOptions = {},
): NotificationProvider & { readonly sent: readonly NotificationMessage[] } {
  const sent: NotificationMessage[] = [];
  const name = options.name ?? defaultName;

  return {
    name,
    channel,
    get sent() {
      return sent;
    },
    async send(message, sendOptions): Promise<NotificationSendResult> {
      if (options.onSend) {
        await options.onSend(message, sendOptions);
      }
      sent.push(message);
      return {
        provider: name,
        channel,
        providerMessageId: `${defaultName}-${randomUUID()}`,
      };
    },
  };
}

/** Development/test adapter representing Firebase Cloud Messaging (FCM). */
export function createFakePushProvider(options: FakeProviderOptions = {}) {
  return createFakeChannelProvider('push', 'fcm-fake', options);
}

/** Development/test adapter representing transactional SMS notifications. */
export function createFakeSmsNotificationProvider(options: FakeProviderOptions = {}) {
  return createFakeChannelProvider('sms', 'sms-fake', options);
}

/** Development/test adapter representing transactional email notifications. */
export function createFakeEmailProvider(options: FakeProviderOptions = {}) {
  return createFakeChannelProvider('email', 'email-fake', options);
}

export type NotificationProviderMap = Partial<Record<NotificationChannel, NotificationProvider>>;
