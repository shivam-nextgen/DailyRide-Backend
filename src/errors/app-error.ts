/** HTTP status for every application error code. Source: architecture doc, section 7.2. */
export const ERROR_STATUS = {
  // Generic
  BAD_REQUEST: 400,
  VALIDATION_ERROR: 422,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  // Identity
  ROLE_MISMATCH: 403,
  OTP_INVALID: 400,
  OTP_EXPIRED: 400,
  OTP_LIMIT: 429,
  // Driver onboarding
  KYC_NOT_APPROVED: 403,
  DOCUMENT_EXPIRED: 403,
  // Service area and pricing
  OUT_OF_SERVICE_AREA: 422,
  PRICE_OUT_OF_RANGE: 422,
  // Rides and capacity
  RIDE_NOT_FOUND: 404,
  RIDE_FULL: 409,
  RIDE_NOT_BOOKABLE: 409,
  SEGMENT_CAPACITY_UNAVAILABLE: 409,
  // Wallet, booking and payments
  INSUFFICIENT_WALLET_BALANCE: 409,
  WALLET_HOLD_FAILED: 409,
  BOOKING_NOT_CANCELLABLE: 409,
  PAYMENT_FAILED: 402,
  SIGNATURE_INVALID: 400,
  SETTLEMENT_EXCEPTION: 409,
  PAYOUT_BELOW_MINIMUM: 422,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** One entry of the `errors` array in an error response, for example a failed field. */
export type ErrorDetail = Readonly<Record<string, unknown>>;

export interface AppErrorOptions {
  /** Extra structured details returned to the client. Must not contain secrets or PII. */
  readonly errors?: readonly ErrorDetail[];
  /** Original error, kept for server-side logging only. Never sent to the client. */
  readonly cause?: unknown;
  /** For 429 and 503 responses: seconds the client should wait. Sent as the Retry-After header. */
  readonly retryAfterSeconds?: number;
}

/**
 * An error whose code and message are safe to return to the client.
 * Anything that is not an AppError is treated as an unexpected failure and hidden.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly errors: readonly ErrorDetail[];
  readonly retryAfterSeconds: number | undefined;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.statusCode = ERROR_STATUS[code];
    this.errors = options.errors ?? [];
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
