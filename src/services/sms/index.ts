import type { Env } from '../../config/env.js';
import { FakeSmsProvider } from './fake-sms-provider.js';
import {
  DEFAULT_SMS_POLICY,
  withResilience,
  type ResilienceDependencies,
  type RetryPolicy,
} from './resilient-sms-provider.js';
import type { SmsProvider } from './sms-provider.js';

export { FakeSmsProvider } from './fake-sms-provider.js';
export { DEFAULT_SMS_POLICY, withResilience } from './resilient-sms-provider.js';
export {
  SmsProviderError,
  otpMessageSchema,
  type OtpMessage,
  type SendResult,
  type SmsProvider,
} from './sms-provider.js';

export interface CreateSmsProviderOptions {
  policy?: RetryPolicy;
  dependencies?: ResilienceDependencies;
}

/**
 * Builds the SMS provider chosen by SMS_PROVIDER, wrapped in the timeout and retry policy.
 *
 * Only `fake` exists today. MSG91 and Twilio need the account credentials and, for India, the approved DLT
 * template, so selecting them stops the server at startup with a clear message instead of failing on the
 * first login attempt.
 */
export function createSmsProvider(
  env: Pick<Env, 'SMS_PROVIDER' | 'SMS_FAKE_PRINT'>,
  options: CreateSmsProviderOptions = {},
): SmsProvider {
  let provider: SmsProvider;
  switch (env.SMS_PROVIDER) {
    case 'fake':
      provider = new FakeSmsProvider(
        env.SMS_FAKE_PRINT
          ? {
              onSend: (message) => {
                // Development only. This goes to stdout, not through the application logger.
                console.info(`[DEV ONLY] OTP for ${message.mobile}: ${message.otp}`);
              },
            }
          : {},
      );
      break;
    case 'msg91':
    case 'twilio':
      throw new Error(
        `SMS provider "${env.SMS_PROVIDER}" is not implemented yet. Use SMS_PROVIDER=fake until its adapter is added.`,
      );
  }
  return withResilience(provider, options.policy ?? DEFAULT_SMS_POLICY, options.dependencies);
}

let shared: SmsProvider | undefined;

/** The process-wide provider. Created on first use from the validated environment. */
export function getSmsProvider(env: Pick<Env, 'SMS_PROVIDER' | 'SMS_FAKE_PRINT'>): SmsProvider {
  shared ??= createSmsProvider(env);
  return shared;
}

/** Test helper: drops the cached provider. */
export function resetSmsProvider(): void {
  shared = undefined;
}
