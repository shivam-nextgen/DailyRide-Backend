import { z } from 'zod';

/**
 * Boundary between Daily Ride and an SMS gateway (MSG91, Twilio or the development fake).
 *
 * The rest of the application only knows this interface, so a gateway can be swapped without touching
 * the OTP logic. Adapters turn an OTP message into the gateway's own request, including the approved
 * DLT template text that Indian carriers require.
 */

export const OTP_PURPOSES = ['login'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** E.164: a plus sign, then 8 to 15 digits, not starting with 0. */
export const E164 = /^\+[1-9]\d{7,14}$/;

export const otpMessageSchema = z
  .object({
    /** Recipient in E.164 form, for example +919876543210. Normalised by the caller. */
    mobile: z.string().regex(E164, 'Mobile must be in E.164 format'),
    /** The one-time code, 4 to 8 digits. Never logged. */
    otp: z.string().regex(/^\d{4,8}$/, 'OTP must be 4 to 8 digits'),
    purpose: z.enum(OTP_PURPOSES),
    /** How long the code is valid, shown to the user in the message. */
    ttlMinutes: z.number().int().min(1).max(60),
    /**
     * Unique per send. It stays the same across retries so a gateway that supports idempotency can drop a
     * duplicate. The retry wrapper creates one when the caller does not.
     */
    messageId: z.string().min(8).max(64).optional(),
  })
  .strict();

export type OtpMessage = z.infer<typeof otpMessageSchema>;

export interface SendOtpOptions {
  /** Aborted when the attempt timed out. Adapters should pass it to their HTTP call and stop work. */
  signal?: AbortSignal;
}

export interface SendResult {
  /** Which gateway handled the message. */
  provider: string;
  /** The gateway's reference for the message, if it gave one. */
  providerMessageId?: string;
  /** How many tries it took. Filled in by the retry wrapper. */
  attempts?: number;
}

export interface SmsProvider {
  readonly name: string;
  sendOtp(message: OtpMessage, options?: SendOtpOptions): Promise<SendResult>;
}

/** Stable codes adapters use, so retry and error mapping do not depend on gateway-specific text. */
export type SmsErrorCode =
  | 'INVALID_MESSAGE' // the message itself is malformed (a bug in the caller)
  | 'INVALID_RECIPIENT' // the gateway says this number cannot receive SMS
  | 'REJECTED' // the gateway refused for a reason that retrying will not fix (credentials, template, balance)
  | 'RATE_LIMITED' // the gateway asked us to slow down
  | 'UNAVAILABLE' // gateway or network trouble that may pass
  | 'TIMEOUT' // no answer in time
  | 'UNEXPECTED'; // anything else, treated as a bug

const RETRYABLE_BY_DEFAULT: Readonly<Record<SmsErrorCode, boolean>> = {
  INVALID_MESSAGE: false,
  INVALID_RECIPIENT: false,
  REJECTED: false,
  RATE_LIMITED: true,
  UNAVAILABLE: true,
  TIMEOUT: true,
  UNEXPECTED: false,
};

/**
 * What adapters throw. `retryable` says whether trying again can help. It defaults from the code, and an
 * adapter can override it (for example a gateway 5xx versus a 4xx). The message must not contain the OTP
 * or the full mobile number, because it is logged.
 */
export class SmsProviderError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: SmsErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SmsProviderError';
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT[code];
  }
}

/** Validates a message at the adapter boundary. Throws a non-retryable INVALID_MESSAGE error. */
export function parseOtpMessage(message: unknown): OtpMessage {
  const result = otpMessageSchema.safeParse(message);
  if (!result.success) {
    // Only field names are reported: the issue text could echo the OTP or the number.
    const fields = [
      ...new Set(result.error.issues.map((issue) => issue.path.join('.') || '(message)')),
    ];
    throw new SmsProviderError('INVALID_MESSAGE', `Invalid OTP message: ${fields.join(', ')}`);
  }
  return result.data;
}
