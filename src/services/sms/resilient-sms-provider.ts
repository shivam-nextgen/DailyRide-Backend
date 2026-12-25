import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { getLogger } from '@/config/logger.js';
import { AppError } from '@/errors/app-error.js';
import {
  assertValidRetryPolicy,
  computeBackoffDelay,
  runWithAbortTimeout,
  sleep as defaultSleep,
  type RetryPolicy,
} from '@/utils/resilience.js';
import {
  SmsProviderError,
  type OtpMessage,
  type SendResult,
  type SmsProvider,
} from './sms-provider.js';

export type { RetryPolicy };

export const DEFAULT_SMS_POLICY: RetryPolicy = {
  timeoutMs: 5_000,
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
  totalTimeoutMs: 12_000,
};

/** Parts that tests replace so no real time has to pass. */
export interface ResilienceDependencies {
  sleep?: (milliseconds: number) => Promise<void>;
  /** Returns a number in [0, 1). */
  random?: () => number;
  now?: () => number;
  logger?: Logger;
}

export function assertValidPolicy(policy: RetryPolicy): void {
  assertValidRetryPolicy(policy);
}

/** Wait before attempt number `attempt + 1`: base * 2^(attempt - 1), capped, plus up to 20% jitter. */
export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number): number {
  return computeBackoffDelay(attempt, policy, random);
}

function toProviderError(error: unknown): SmsProviderError {
  if (error instanceof SmsProviderError) return error;
  // Anything else is a bug in an adapter or a library. It is not retried, and its message stays server-side.
  return new SmsProviderError('UNEXPECTED', 'The SMS adapter failed unexpectedly', {
    cause: error,
  });
}

/** What the caller sees when delivery fails. The cause (with gateway detail) stays server-side. */
function toAppError(error: SmsProviderError): AppError {
  if (error.code === 'INVALID_RECIPIENT') {
    return new AppError('VALIDATION_ERROR', 'This mobile number cannot receive SMS', {
      errors: [{ path: 'mobile', message: 'This mobile number cannot receive SMS' }],
      cause: error,
    });
  }
  return new AppError(
    'SERVICE_UNAVAILABLE',
    'Could not send the verification code. Please try again.',
    {
      cause: error,
    },
  );
}

async function attemptOnce(
  provider: SmsProvider,
  message: OtpMessage,
  timeoutMs: number,
): Promise<SendResult> {
  return runWithAbortTimeout(
    (signal) => provider.sendOtp(message, { signal }),
    timeoutMs,
    (ms) =>
      new SmsProviderError('TIMEOUT', `No answer from ${provider.name} within ${String(ms)} ms`),
  );
}

/**
 * Wraps a provider with the timeout and retry policy. The wrapper is itself an SmsProvider, so callers
 * cannot tell the difference. Every attempt of one send uses the same `messageId`.
 *
 * A retry after a timeout can deliver the same SMS twice if the first attempt actually went through. The
 * code is identical both times, so the user is not misled, and the shared messageId lets gateways that
 * support idempotency drop the duplicate.
 */
export function withResilience(
  provider: SmsProvider,
  policy: RetryPolicy = DEFAULT_SMS_POLICY,
  dependencies: ResilienceDependencies = {},
): SmsProvider {
  assertValidPolicy(policy);
  const sleep = dependencies.sleep ?? defaultSleep;
  const random = dependencies.random ?? Math.random;
  const now = dependencies.now ?? Date.now;

  return {
    name: provider.name,

    async sendOtp(input: OtpMessage): Promise<SendResult> {
      const logger = dependencies.logger ?? getLogger();
      const message: OtpMessage = { ...input, messageId: input.messageId ?? randomUUID() };
      const deadline = now() + policy.totalTimeoutMs;
      let lastError: SmsProviderError | undefined;

      for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
        const remaining = deadline - now();
        if (remaining <= 0) break;

        try {
          const result = await attemptOnce(
            provider,
            message,
            Math.min(policy.timeoutMs, remaining),
          );
          return { ...result, attempts: attempt };
        } catch (error) {
          lastError = toProviderError(error);
          // Log what happened, never the OTP or the number.
          logger.warn(
            {
              provider: provider.name,
              attempt,
              maxAttempts: policy.maxAttempts,
              code: lastError.code,
              retryable: lastError.retryable,
            },
            'SMS attempt failed',
          );
          if (!lastError.retryable || attempt === policy.maxAttempts) break;

          const delay = backoffDelay(attempt, policy, random);
          if (now() + delay >= deadline) break; // no time left for another attempt
          await sleep(delay);
        }
      }

      throw toAppError(
        lastError ??
          new SmsProviderError('TIMEOUT', 'The SMS time budget ran out before the first attempt'),
      );
    },
  };
}
