import { randomUUID } from 'node:crypto';
import type { Language } from '../../types/enums.js';

export type NotificationChannel = 'push' | 'sms' | 'email';

export type NotificationErrorCode =
  | 'INVALID_MESSAGE'
  | 'INVALID_RECIPIENT'
  | 'UNREGISTERED_TOKEN'
  | 'REJECTED'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'UNEXPECTED';

const RETRYABLE_BY_DEFAULT: Readonly<Record<NotificationErrorCode, boolean>> = {
  INVALID_MESSAGE: false,
  INVALID_RECIPIENT: false,
  UNREGISTERED_TOKEN: false,
  REJECTED: false,
  RATE_LIMITED: true,
  UNAVAILABLE: true,
  TIMEOUT: true,
  UNEXPECTED: false,
};

/**
 * Typed provider error for push/SMS/email adapters.
 * Messages must NEVER include raw phone numbers, email addresses, or push tokens.
 */
export class NotificationProviderError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: NotificationErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'NotificationProviderError';
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT[code];
  }
}

export interface NotificationMessage {
  channel: NotificationChannel;
  /** FCM token, E.164 phone number, or email address. Never log raw value. */
  recipient: string;
  title: string;
  body: string;
  templateId?: string | undefined;
  locale?: Language | undefined;
  /** Optional structured key/value payload (for push deep-links, IDs, etc.). */
  data?: Record<string, string> | undefined;
  /** Stable per-logical-send key so gateways/retries deduplicate cleanly. */
  idempotencyKey?: string | undefined;
}

export interface NotificationSendOptions {
  signal?: AbortSignal;
}

export interface NotificationSendResult {
  provider: string;
  channel: NotificationChannel;
  providerMessageId?: string | undefined;
  attempts?: number | undefined;
}

export interface NotificationProvider {
  readonly name: string;
  readonly channel: NotificationChannel;
  send(
    message: NotificationMessage,
    options?: NotificationSendOptions,
  ): Promise<NotificationSendResult>;
}

export interface NotificationRetryPolicy {
  maxAttempts: number;
  timeoutMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_NOTIFICATION_POLICY: Readonly<NotificationRetryPolicy> = Object.freeze({
  maxAttempts: 3,
  timeoutMs: 5_000,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
});

export interface NotificationResilienceDeps {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toProviderError(err: unknown, channel: NotificationChannel): NotificationProviderError {
  if (err instanceof NotificationProviderError) return err;
  return new NotificationProviderError(
    'UNEXPECTED',
    `Unexpected ${channel} notification provider error`,
    { cause: err },
  );
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  channel: NotificationChannel,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new NotificationProviderError(
          'TIMEOUT',
          `${channel} provider timed out after ${String(timeoutMs)} ms`,
        ),
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Wraps any push/SMS/email adapter with per-attempt timeout, exponential backoff + jitter,
 * stable idempotencyKey generation, and retryable-error gating.
 */
export function withNotificationResilience(
  provider: NotificationProvider,
  policy: NotificationRetryPolicy = DEFAULT_NOTIFICATION_POLICY,
  deps: NotificationResilienceDeps = {},
): NotificationProvider {
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const maxAttempts = Math.max(1, Math.trunc(policy.maxAttempts));

  return {
    name: provider.name,
    channel: provider.channel,
    async send(message) {
      const idempotencyKey = message.idempotencyKey ?? randomUUID();
      const prepared: NotificationMessage = { ...message, idempotencyKey };
      let lastError: NotificationProviderError | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const result = await runWithTimeout(
            (signal) => provider.send(prepared, { signal }),
            policy.timeoutMs,
            provider.channel,
          );
          return { ...result, attempts: attempt };
        } catch (err) {
          const typed = toProviderError(err, provider.channel);
          lastError = typed;
          if (!typed.retryable || attempt >= maxAttempts) {
            throw typed;
          }
          const exp = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
          const jittered = Math.round(exp + exp * 0.2 * random());
          await sleep(jittered);
        }
      }

      throw lastError ?? new NotificationProviderError('UNEXPECTED', 'Notification send failed');
    },
  };
}
