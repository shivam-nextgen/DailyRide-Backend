import { NotificationProviderError } from '@/services/notifications/notification-provider.js';
import { renderNotificationTemplate } from '../helpers/notification-templates.helper.js';
import type {
  ChannelDeliveryOutcome,
  DispatchNotificationInput,
  DispatchReport,
  NotificationDispatcherDeps,
} from '../interfaces/notifications.interface.js';
import { evaluateChannelPreference } from '../models/notification-preferences.model.js';

/**
 * Creates the multi-channel notification dispatcher combining localized templates (`en`/`hi`/`gu`),
 * preference + quiet-hours evaluation, per-channel error isolation, dead push-token pruning, and
 * structured delivery reporting.
 */
export function createNotificationDispatcher(deps: NotificationDispatcherDeps) {
  const now = deps.clock ?? (() => new Date());

  return {
    async dispatch(input: DispatchNotificationInput): Promise<DispatchReport> {
      const rendered = renderNotificationTemplate(input.templateId, input.variables, input.locale);
      const preference = await deps.loadPreferences(input.userId);
      const targetChannels = input.channels ?? rendered.defaultChannels;
      const currentTime = now();

      const outcomes: ChannelDeliveryOutcome[] = [];

      for (const channel of targetChannels) {
        const decision = evaluateChannelPreference(
          preference,
          rendered.category,
          channel,
          currentTime,
        );
        if (!decision.allowed) {
          outcomes.push({ channel, status: 'skipped', reason: decision.reason });
          continue;
        }

        const recipient = input.recipients[channel];
        if (!recipient) {
          outcomes.push({ channel, status: 'skipped', reason: 'missing_recipient' });
          continue;
        }

        const provider = deps.providers[channel];
        if (!provider) {
          outcomes.push({ channel, status: 'skipped', reason: 'provider_unconfigured' });
          continue;
        }

        try {
          const result = await provider.send({
            channel,
            recipient,
            title: rendered.title,
            body: rendered.body,
            templateId: rendered.templateId,
            locale: rendered.locale,
            ...(input.data ? { data: input.data } : {}),
            ...(input.idempotencyKey
              ? { idempotencyKey: `${input.idempotencyKey}:${channel}` }
              : {}),
          });

          outcomes.push({
            channel,
            status: 'delivered',
            provider: result.provider,
            ...(result.providerMessageId ? { providerMessageId: result.providerMessageId } : {}),
            ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
          });

          deps.logger.info(
            {
              userId: input.userId,
              templateId: rendered.templateId,
              locale: rendered.locale,
              channel,
              provider: result.provider,
              attempts: result.attempts ?? 1,
              ...(input.correlationId ? { correlationId: input.correlationId } : {}),
            },
            'Notification delivered',
          );
        } catch (err) {
          const code = err instanceof NotificationProviderError ? err.code : 'UNEXPECTED';
          const retryable = err instanceof NotificationProviderError ? err.retryable : false;

          if (channel === 'push' && code === 'UNREGISTERED_TOKEN' && deps.onUnregisteredToken) {
            await deps.onUnregisteredToken(input.userId, recipient).catch((pruneErr: unknown) => {
              deps.logger.warn(
                { userId: input.userId, err: pruneErr },
                'Failed to prune unregistered push token',
              );
            });
          }

          outcomes.push({
            channel,
            status: 'failed',
            provider: provider.name,
            reason: code,
            retryable,
          });

          deps.logger.warn(
            {
              userId: input.userId,
              templateId: rendered.templateId,
              channel,
              provider: provider.name,
              code,
              retryable,
              ...(input.correlationId ? { correlationId: input.correlationId } : {}),
            },
            'Notification delivery failed',
          );
        }
      }

      const deliveredCount = outcomes.filter((o) => o.status === 'delivered').length;
      const skippedCount = outcomes.filter((o) => o.status === 'skipped').length;
      const failedCount = outcomes.filter((o) => o.status === 'failed').length;
      const hasRetryableFailure = outcomes.some((o) => o.status === 'failed' && o.retryable);

      return {
        templateId: input.templateId,
        locale: rendered.locale,
        outcomes,
        deliveredCount,
        skippedCount,
        failedCount,
        hasRetryableFailure,
      };
    },
  };
}
