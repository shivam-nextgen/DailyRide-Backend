import type { Env } from '../../config/env.js';
import { EvolutionSmsProvider } from './evolution-sms-provider.js';
import { FakeSmsProvider } from './fake-sms-provider.js';
import {
  DEFAULT_SMS_POLICY,
  withResilience,
  type ResilienceDependencies,
  type RetryPolicy,
} from './resilient-sms-provider.js';
import type { SmsProvider } from './sms-provider.js';

export { EvolutionSmsProvider } from './evolution-sms-provider.js';
export { FakeSmsProvider } from './fake-sms-provider.js';
export { DEFAULT_SMS_POLICY, withResilience } from './resilient-sms-provider.js';
export {
  SmsProviderError,
  otpMessageSchema,
  type OtpMessage,
  type SendResult,
  type SmsProvider,
} from './sms-provider.js';

export type SmsProviderEnv = Pick<
  Env,
  | 'SMS_PROVIDER'
  | 'SMS_FAKE_PRINT'
  | 'EVOLUTION_API_URL'
  | 'EVOLUTION_API_KEY'
  | 'EVOLUTION_INSTANCE'
>;

export interface CreateSmsProviderOptions {
  policy?: RetryPolicy;
  dependencies?: ResilienceDependencies;
  /** Replaces global fetch for the Evolution API adapter. For tests. */
  fetchFn?: typeof fetch;
}

/**
 * Builds the OTP delivery provider chosen by SMS_PROVIDER, wrapped in the timeout and retry policy.
 *
 * `fake` and `evolution` (self-hosted WhatsApp Web wrapper) are for development/testing only and are
 * rejected when NODE_ENV=production. MSG91 and Twilio need account credentials and, for India, an approved
 * DLT template, so selecting them stops the server at startup with a clear message.
 */
export function createSmsProvider(
  env: SmsProviderEnv,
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
    case 'evolution':
      if (!env.EVOLUTION_API_URL || !env.EVOLUTION_API_KEY || !env.EVOLUTION_INSTANCE) {
        throw new Error(
          'EVOLUTION_API_URL, EVOLUTION_API_KEY and EVOLUTION_INSTANCE are required when SMS_PROVIDER=evolution.',
        );
      }
      provider = new EvolutionSmsProvider({
        baseUrl: env.EVOLUTION_API_URL,
        apiKey: env.EVOLUTION_API_KEY,
        instance: env.EVOLUTION_INSTANCE,
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      });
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
export function getSmsProvider(env: SmsProviderEnv): SmsProvider {
  shared ??= createSmsProvider(env);
  return shared;
}

/** Test helper: drops the cached provider. */
export function resetSmsProvider(): void {
  shared = undefined;
}
